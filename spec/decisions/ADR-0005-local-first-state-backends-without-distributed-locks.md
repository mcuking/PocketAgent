---
id: ADR-0005
type: adr
title: 本地优先状态后端接口，不承诺分布式锁或事务
status: accepted
date: 2026-12-27
summary: 以原子文件为默认、可选 HTTP 状态后端承载任务快照；不提供跨进程锁、分布式事务或历史/记忆远端迁移。
related: [SPEC-0003, IDEA-0001, VER-0003]
---

# ADR-0005：本地优先状态后端接口，不承诺分布式锁或事务

> **回溯建档**：本决定依现存源码 `src/state.ts`、`src/tasks.ts`、CLI/serve 接线、`test/state.test.ts`、`test/tasks.test.ts` 与迁移前 `docs/IMPLEMENTATION.md` 第十一章/第十二章及 `docs/ROADMAP.md` P7.6 重建，不是历史评审或批准记录。迁移前文档未记录精确提交与拍板日期，本文不补造。

## 背景、驱动因素与边界

PocketAgent 是单机、本地优先的个人助理：CLI 与 serve 在运行期把任务快照、会话历史、个人记忆、日程、审计等写入 `~/.pocketagent`（`POCKETAGENT_HOME` 可覆盖）。迁移前所有状态都与进程同生共死；计算短命可重启，而状态长命且理应能跟着人走。

`src/state.ts` 之前没有"状态放哪儿"的抽象。引入一个可替换状态后端，是为了解决一个具体问题而不改变产品形态：**不把计算变成云上的无状态服务，也让任务快照不必只能落在本机磁盘**——换一台机器起来时能读到同一份未完成的任务。约束如下：

- 生产依赖保持仅 `zod`，优先 Node 内置模块；不能为状态接口引入数据库驱动、消息队列、etcd/Redis 或常驻基础设施。
- 项目仍是单进程本地优先形态；没有多租户、高可用、生产分布式协调的承诺。
- 用户或运维显式配置才切远端，**不做自动发现**——状态误写到别人机器的代价不可接受。
- 密钥与个人数据不进仓库；远端地址与可选 Bearer 只来自运行期环境（`POCKETAGENT_STATE_URL`、`POCKETAGENT_STATE_TOKEN`）。

当前源码事实：`StateBackend` 只有 `get`/`put`/`delete`/`list(prefix)`；`FileBackend`、`HttpBackend`、`MemoryBackend` 三个实现；`StateTaskStore` 把任务快照放到后端上并做写回；CLI 与 serve 在配置远端 URL 时使用它，否则继续 `FileTaskStore(tasks.json)`；会话、个人记忆、日程等未接入该接口。

## 备选方案及取舍

### 备选 A：保持纯本地文件，不抽状态后端

做法：所有状态继续直接写 `~/.pocketagent`，任务快照就用 `tasks.json`。

优点：零新增抽象、路径最短、单一真相就是本机文件；原子写与 `interrupted` 保留已在 `FileTaskStore` 中。若产品永远单机单人，这一方案完全够用。

未选为**唯一**方案的原因：它把「任务记录在哪台机器」与「进程在哪台机器」绑死；一旦希望云端/另一台机器接着看同一份任务表，就必须在业务层到处改读写路径（Router、CLI、serve、测试）。保留 `FileTaskStore` 为默认路径、同时抽象出可替换后端，成本只是一个 4 动作接口与一层适配，却能在不承诺平台化的前提下验证"存算分离"最薄的一块。注意：本决定不淘汰备选 A 作为默认运行形态——默认仍是本地文件。

### 备选 B：直接引入分布式数据库、消息队列或锁服务

做法：任务/状态直接落 Redis、Postgres、SQLite 集群或消息队列，用租约/事务解决并发。

优点：若目标是多实例并发调度、高可用与强一致查询，这是成熟方向。

淘汰原因：与当前单机本地优先、极简依赖红线直接冲突；引入常驻基础设施会改变部署形态（Docker 里多一个依赖、本地要额外进程）、增加凭据/迁移/备份/运维面，而当前产品并没有多实例并发调度的真实需求。为了"看起来像分布式系统"付这些成本不划算。未来若真需要并发调度与查询，应另立 ADR 重新评估，而不是让任务快照接口悄悄长成数据库。

### 备选 C：四动作状态后端接口 + File/Http/Memory 可替换实现（选中）

做法：定义 `StateBackend { kind; get; put; delete; list }`；`FileBackend` 保持原行为（原子写、不可逃逸路径）；`HttpBackend` 用最笨的 `GET/PUT/DELETE /state?key=` 与 `GET /state?prefix=` 协议，远端可以是任意十行服务；`MemoryBackend` 供测试与"这次不落盘"；`StateTaskStore` 在 `TaskStore` 接口下写回快照；`POCKETAGENT_STATE_URL` 一个变量切换，未设置即本地文件。

收益：默认行为零变化；远端协议简单到可自证与易实现；测试不需要外部服务；只把真正需要跨机共享的**任务快照**放到后端，会话/记忆等仍本地，爆炸半径小。代价：多一层抽象与两类存储路径的认知成本；写回是最终一致而非同步；只有任务快照上后端，离"状态全跟着人走"还有明显距离（见 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)）。综合收益与风险，采用本方案。

### 备选 D：端侧 daemon + 云端无状态 + DB，历史/记忆一并远端化

做法：端侧只留轻量 daemon，计算无状态上云，任务、会话、记忆统一进远端数据库。

优点：最接近"状态跟着人走、计算随意重启"的完整形态。

未采用原因：会改变产品形态（不再单进程本地优先）、需要真正的基础设施与运维、引入多实例并发与数据出境/加密/迁移问题；当前只需验证最薄的任务快照跨机恢复，不需要一步到位。保留为 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 的探索方向，未推进、无真实实验。

## 决定

1. **接口最小化**：状态后端只有 `get`、`put`、`delete`、`list(prefix)` 四个动作，传输字符串；不提供事务、比较并交换（CAS）、租约、锁、游标查询或订阅。
2. **默认本地**：未设置 `POCKETAGENT_STATE_URL` 时，任务快照继续用 `FileTaskStore(tasks.json)` 的原子 `.tmp` + `rename`；`FileBackend` 仍是"今天的行为"，构造时准备根目录，路径清洗拒绝绝对路径与 `..` 逃逸，写入 `.tmp` + `rename`。
3. **可选远端**：设置 `POCKETAGENT_STATE_URL` 时 `openBackend()` 返回 `HttpBackend`，以 `GET/PUT/DELETE {baseUrl}/state?key=`、`GET {baseUrl}/state?prefix=`（响应 `{ keys }`）访问；可选 `POCKETAGENT_STATE_TOKEN` 作为 `Authorization: Bearer`；默认 10 秒超时；404 视为不存在，其他非 2xx 抛错。`list` 返回 `keys`，不返回值。
4. **不做自动发现**：只读这一个环境变量（`config.stateUrl` 由该环境变量填充），不从配置文件、DNS、服务发现或其他约定推断远端地址；`POCKETAGENT_STATE_URL` 配错就会把状态写到对应位置。
5. **写回语义**：`StateTaskStore.save()` 同步更新内存快照、标脏并排一次后台刷写；`flush()` 等待后台写完成，CLI 的 `/exit`/`/quit` 退出流程会调用它；serve 停机、Ctrl+C 关闭与强杀路径没有显式等待最后一次刷写（`src/serve.ts` 的停机流程未含 `flush()`，`src/cli.ts` 的 `rl.on("close")`/SIGINT 分支也未含）。远端读失败视为无快照（空），写失败被吞掉、下次状态变化再试。`loadInterrupted()` 返回最近内存快照并统一标 `interrupted`；`clear()` 删除远端 key。
6. **启动顺序**：使用 `StateTaskStore` 时必须在构造 Router 之前 `await hydrate()`，否则构造时捞不到上次未完成的活，任务表会看起来是空的。
7. **只承载任务快照**：当前只有 `StateTaskStore` 接入后端；会话、个人记忆（`memory.db`）、日程、待办、审计等仍直接写本地状态目录。历史与记忆不迁入远端。
8. **不承诺分布式语义**：不提供跨进程锁、分布式事务、跨文件原子提交、快照合并或查询能力；多实例同时写同一 key 的冲突语义不由本层定义（后写覆盖先写）。

## 后果

### 正面与获得的能力

- 默认本地行为不变，零新依赖；任务快照仍能原子写、重启后保留 `interrupted`，不因抽象引入回归面。
- 用最小协议解耦「任务记录在哪儿」与「进程在哪儿」：任何实现 `GET/PUT/DELETE/?prefix=` 的服务都能当远端，`test/state.test.ts` 可用 `MemoryBackend` 离线验证 hydrate/flush。
- 明确区分了"本地文件后端"与"未使用的本地 state 目录"：未设 URL 时不会把快照悄悄写到 `state/`；设了 URL 时也不会再写 `tasks.json` 快照。
- 为将来评估端侧 daemon 或历史/记忆远端化提供了可证伪的最小接口，而不提前把产品改成云优先。

### 负面、成本与残余风险

- 写回是最终一致：崩在刷写前可能丢最后一次快照；`flush()` 只有显式调用才等待——当前仅 CLI 的 `/exit`/`/quit` 流程会等待，serve 停机、Ctrl+C 关闭、强杀与断电均不保证。功能上比同步写多一个"何时落定"的心智负担。
- 没有锁、版本比较或合并：多实例同时写同一快照会互相覆盖；`list` 只给 key；远端服务没有鉴权、TLS、限流要求时安全完全取决于部署者。
- 只承载任务快照，会话/记忆/日程仍在本地：换机器只能看到未完成任务，不能"接着上次聊"或带走画像；这不是完整存算分离。`state.ts` 顶部注释提到"够存快照与记忆"是接口能力描述，当前没有对应接线，不应读成已实现。
- `FileBackend` 构造会在默认本地路径也创建空的 `state/` 目录；这是接线现状，不代表本地文件后端被用于持久化任务。
- 远端地址与 token 由环境变量提供；误配或泄露的风险由运维承担，系统不做自动发现或校验。远端 HTTP 服务的行为（500、超时、返回非 JSON）只有最小错误语义，没有重试或离线队列。
- 不提供备份恢复、压缩、加密或快照版本；`tasks.json` 与远端快照之间不存在迁移工具，切回本地时旧 `tasks.json` 可能已过期。

## 落地状态、迁移与复审触发条件

已落地：`src/state.ts`（三后端与 `openBackend`）、`src/tasks.ts`（`StateTaskStore`）、`src/config.ts`（`stateUrl` 读环境变量）、`src/cli.ts` 与 `src/serve.ts`（选择后端、构造前 `hydrate()`、退出前 `flush()` 或清理）、`test/state.test.ts` 与 `test/tasks.test.ts`。

迁移：无需数据迁移；默认路径不变。从本地切到远端时，本地 `tasks.json` 中残留的 `interrupted` 任务不会自动搬到远端，需要人工按需重跑或接受这段快照不连续；从远端切回本地同理。这是显式的运维边界，不是自动同步。

复审触发条件（出现任一即应以新 ADR 重新评估，而非在本决定上静默扩展）：

- 需要多实例/多进程并发调度同一任务表，或需要快照查询、条件写（CAS）、租约/锁、版本历史；
- 需要会话历史、个人记忆、审计或日程也跨机共享，或需要端侧 daemon 形态；
- 真实远程后端暴露超时、丢写、重试或安全缺口，现有写回语义不足；
- 状态后端协议需要鉴权方案、TLS 终止、批量或订阅等超出四个动作的能力；
- 运维发现把地址误配或 token 泄露的不可接受风险，需要更强约束或自动发现策略。

## 证据与验证边界

- 源码：`src/state.ts`（接口、三实现、`safeRel`、`openBackend`）、`src/tasks.ts`（`StateTaskStore` 写回、`hydrate`、`flush`、`loadInterrupted`）、`src/cli.ts` 与 `src/serve.ts` 的接线、`src/config.ts` 的 `stateUrl` 读取。
- 测试：`test/state.test.ts` 覆盖文件后端读写删与目录 key、`..` 不逃出根、未设 URL 走文件 / 设 URL 走远端、远端快照 hydrate 后读到别的机器留下的活并标 `interrupted`、只存活着的任务、不 `flush` 的最后一次写入可被刷出；`test/tasks.test.ts` 覆盖快照只落未完成、重启读回标 `interrupted`、损坏文件返回空、全完成后清空、中断未重跑不被写没、retry 与 abort。上述为离线单测与 `MemoryBackend` 注入，**不证明**真实远端 HTTP 服务、跨机器网络、并发实例、断电恢复或安全部署。
- 历史背景：迁移前 `docs/IMPLEMENTATION.md` 第十二章与 `docs/ROADMAP.md` P7.6 记录了"部分完成"的范围与未做项（端侧 daemon、云端无状态 + DB、历史/记忆上后端）；这些是迁移前文档的陈述；本轮迁移运行了全量 `pnpm test`（含 `test/state.test.ts`、`test/tasks.test.ts` 等，见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)），但没有新增或重做真实远端状态后端实验。当前行为契约见 [SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md)；历史阶段验收与未覆盖见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)；后续探索见 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)。

## 取代关系

无。本 ADR 没有取代任何既有决定，也未被取代。若未来引入分布式协调、把历史/记忆迁上后端或改变默认本地行为，应新建 ADR 并在其中说明与此决定的关系；被替代时按校验器规则回填 `supersedes` / `supersededBy`，不原地改写本文。
