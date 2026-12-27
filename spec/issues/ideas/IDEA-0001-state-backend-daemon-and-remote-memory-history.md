---
id: IDEA-0001
type: idea
title: 端侧 daemon 与历史/记忆迁入远端状态后端
status: inbox
date: 2026-12-27
summary: 评估把状态后端扩展为端侧常驻与历史/记忆远端化的收益、成本与信任边界；当前仅 inbox，未推进。
related: [ADR-0005, SPEC-0003]
---

# IDEA-0001：端侧 daemon 与历史/记忆迁入远端状态后端

> 这是尚待验证的方向，不是规格、已批准 ADR 或排期承诺。当前状态 `inbox`：只有迁移前文档的缺口陈述与源码核对，**没有任何真实实验、真实云端或跨机验收**。

## 触发背景与已观察事实

迁移前 `docs/ALIGNMENT.md` 的「还没做的，按值不值得做排序」第 1 项是「端侧 daemon 与历史/记忆也搬上状态后端——会改产品形态（不再单进程），要拍板才动」；`docs/IMPLEMENTATION.md` 第十二章与 `docs/ROADMAP.md` P7.6 也把它列为「部分完成」之后的未做项。它们描述的是同一个缺口：当前系统已有一个最小的状态后端接口，但只承载任务快照，离"计算短命可随意重启、状态长命跟着人走"的完整形态还很远。

对照当前源码可核对的已知事实（非本轮实跑验证）：

- `src/state.ts` 定义了 `StateBackend` 四动作 `get`/`put`/`delete`/`list(prefix)`，以及 `FileBackend`（原子 `.tmp` + `rename`、路径逃逸清洗）、`HttpBackend`（`GET/PUT/DELETE /state?key=` 与 `GET ?prefix=`，可选 Bearer，默认 10 秒超时）、`MemoryBackend`（进程内）。
- `src/tasks.ts` 的 `StateTaskStore` 把任务快照写到后端 key `tasks/snapshot.json`；`save()` 是写回（write-behind），`flush()` 才等待刷写完成，`hydrate()` 必须在 Router 构造前 `await` 完。
- `src/cli.ts` 与 `src/serve.ts` 只在 `POCKETAGENT_STATE_URL` 非空时使用 `StateTaskStore`；否则任务快照继续用本地 `FileTaskStore(tasks.json)`。是否走远端只由这一个环境变量决定（`config.stateUrl` 由它填充，`openBackend()` 按其结果选择后端），**不做自动发现**。
- 会话（`sessions/<thread>.json`）、个人记忆（`memory.db`）、日程、待办、审计等仍直接读写本地状态目录，**没有**接状态后端；远端只存任务快照。`state.ts` 顶部"够存快照与记忆"只是接口能力描述，没有记忆接线。
- 端侧 daemon、云端无状态 + DB 那一半均不存在；当前产品是单个 Node 进程内模块化系统，CLI 与 serve 各是一入口。
- 迁移前 `docs/ALIGNMENT.md` 的「存算分离」一行状态为「部分」；`docs/ROADMAP.md` P7.6 记为「部分完成」。这些都是历史文档陈述，不是当前功能的验收证据。

已知边界来自 [ADR-0005](../../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md) 与 [SPEC-0003](../../specs/SPEC-0003-context-memory-models-and-persistence.md)：状态后端不提供跨进程锁、分布式事务、快照合并、查询或版本比较；多个实例写同一 key 后写覆盖先写；`FileBackend` 与 `StateTaskStore` 都是单文件原子/写回，不保证跨文件一致。

## 可证伪假设与问题

1. **快照丢失窗口假设**：在隔离环境中执行任务并在「状态变化后、`flush()` 完成前」强杀进程，重启并 `hydrate()` 后应观察到最近一次未刷写的快照丢失（任务可能回到较早状态或缺失），且系统不会自动续跑正在执行的任务。若每次强杀都能精确恢复到最后一次状态变化，或系统实际存在同步落库/自动恢复，则本假设被证伪并应修正 ADR-0005 的边界描述。
2. **多实例冲突假设**：两个独立进程（或两个 `StateTaskStore`）先后或并发写同一 `tasks/snapshot.json`，后写覆盖先写且没有报错或合并；若观察到版本冲突检测、租约或合并，则假设被证伪并需更新接口说明。
3. **协议不足假设**：只靠 `get/put/delete/list` 四动作，任务快照可以工作，但一旦要求"列出所有未完成任务并查询/筛选/分页/条件写"，就必须新增协议或另上数据库；若四动作能被证明足以支撑这些需求而不在客户端重建索引与锁，则假设被证伪。
4. **历史/记忆远端化假设**：把会话历史与个人记忆迁到同一状态后端后，换一台机器应能接着聊并召回画像；但在此之前需要先量化本地形态的真实痛点（跨设备频率、丢失代价、单机备份需求）。若用户只单机使用且本地备份已足够，则远端化的收益不足以抵消信任边界与迁移复杂度——方向应 parked 或 rejected，而不是默认推进。
5. **daemon 形态假设**：端侧常驻 daemon 能带来"服务常驻、CLI/客户端多次附着、后台作业不随终端退出"等收益；若单进程 CLI/serve 已满足使用场景，或 daemon 带来的权限/启动/升级/安全成本超过收益，则不应推进。该假设需要真实使用观察，当前无数据。

判定方式：成功=观察到明确、可量化且不可接受的丢失/冲突/跨设备需求，并据此形成新的 ADR 与最小实现范围；失败（证伪）=现有写回/本地形态已足够或问题无法复现；无结论=只证明局部行为、样本不足或环境受限，不得写成"已验证"。

## 范围、非目标与成本上限

**范围**：只探索状态后端接口的延伸——任务快照丢失窗口、失败语义、并发写冲突、历史/记忆接入所需的协议与迁移路径，以及端侧 daemon 的产品形态取舍。

**非目标**：

- 不在本 Idea 内实现 daemon、云端服务、数据库、消息队列、锁服务或认证体系；
- 不引入任何新的运行时/开发依赖，不改变生产依赖仅 `zod` 的红线；
- 不把真实用户会话、记忆、Token 搬到任何远端；不写入宿主机真实 `~/.pocketagent`；
- 不调用付费云服务、域名或外部 API；若需要真实云主机/对象存储，必须另行获得明确授权与预算；
- 不把任务快照扩展与 P20/P21 的隧道/端云节点（见 [ADR-0006](../../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)）混为一谈：后者是工具代理通道，不是把状态或执行迁到云端。

**成本上限**：仅本地隔离目录、临时 HTTP 桩、Mock 时钟或注入故障；预计最多 1–2 个本地工作日即可回答假设 1–3（未排期、未承诺）。假设 4–5 涉及产品形态与真实使用观察，不进本次 spike，先以讨论/样本收集决定是否值得立项。

## 最小 Spike 与证据计划

阶段 0（只读盘点，0.5 小时内）：列出 CLI/serve 中所有直接读写状态目录的模块（`src/tasks.ts`、`sessions.ts`、`memory-store.ts`、`scheduler.ts`、`config.ts`、`proactive-admin.ts` 等）及其写入时机；确认哪些已是原子写、哪些是写回、哪些跨文件。产出一张表，不修改源码。

阶段 1（隔离任务快照丢失窗口）：在临时目录用最小 harness 构造 `FileTaskStore` 与 `StateTaskStore(FileBackend / MemoryBackend / 本地回环 HttpBackend)`；用可控的假任务驱动 `queued → running → done/interrupted`，在状态变化后、`flush()` 前终止子进程（或丢弃 flush 调用），重启后 `hydrate()`，记录读回的任务列表、丢失条数与是否重复。再用本地 HTTP 桩注入 404/500/超时/非 JSON 响应，记录 `save()`/`flush()`/`hydrate()` 的实际行为与错误是否被吞掉。

阶段 2（并发写与冲突语义）：两个 writer 先后/并发写同一 key，记录最终内容、是否报错、是否可察觉冲突；若需要多实例，记录目前缺失的协议（版本号、CAS、租约或单写者假设）。

阶段 3（协议与需求判断）：基于阶段 1–2 的结果，写清若要支撑"多设备可见的任务列表/历史/记忆"，四动作协议缺什么、需要哪些新动作、鉴权与冲突语义如何定；对照真实痛点决定是否值得进入 ADR 阶段。此阶段只写分析与最小 prototype 建议，不改产品。

停止条件：任一阶段出现真实数据风险、需要付费/真实用户环境、或证据已足以判定方向明显不成立/成本超上限，即停止并记录。

## 验收、淘汰与去向

- **晋升（graduated）门槛**：阶段 1–3 得出可复现的丢失窗口/冲突/需求证据，且方案在依赖、部署、安全与成本上可接受；随后新开 ADR（协议、认证、冲突语义、迁移与回滚）与 VER（实跑证据），再进入实现。涉及分布式锁/事务/daemon 形态时不得沿用 ADR-0005 的边界默认值，必须重新拍板。
- **parked 条件**：证据显示单机本地形态的丢失窗口与运维成本可接受，跨设备需求只是假设；保留接口与边界说明，等待真实痛点出现再评估。
- **rejected 条件**：证明远端化/daemon 的信任边界、运维成本或安全风险超过收益，或产品明确保持单进程本地优先；保留否定证据与结论，不把 Idea 改成空壳承诺。
- **当前去向**：保持 `inbox`，未进入 `assessing`，无新 ADR/VER。任何真实结果应回填到本记录（日期、环境、观察）并更新状态；不得以本记录替代 [ADR-0005](../../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)、[SPEC-0003](../../specs/SPEC-0003-context-memory-models-and-persistence.md) 或真实测试。

## 当前状态与限制

- 本记录只汇总迁移前 `docs/ALIGNMENT.md`、`docs/IMPLEMENTATION.md` 第十二章、`docs/ROADMAP.md` P7.6 的未做项，并与当前 `src/state.ts`、`src/tasks.ts`、`src/cli.ts`、`src/serve.ts` 做了只读核对；**未执行**任何阶段 1–3 的实验，未改源码，未做真实 HTTP/云端/跨机验证。
- 现有 `test/state.test.ts` 与 `test/tasks.test.ts` 证明的是文件/内存后端与远端写回的基本契约（见 [SPEC-0003](../../specs/SPEC-0003-context-memory-models-and-persistence.md) 的验收节），不证明真实远端服务、强杀恢复或并发安全；[VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 也只汇总历史阶段验收，未验收边界仍在。
- 本 Idea 的结论只能是方向判断或待验证假设，不能替代真实环境验收；落地前需新 ADR 与 VER。
