---
id: VER-0003
type: verification
title: P0–P23 历史阶段验收与未验收边界汇总
status: inconclusive
date: 2026-12-27
summary: 合并自已删除的 ROADMAP 等历史文档：离线与模拟器范围有实测记录，真实云、真机、第三方送达与安全边界未验收；含“本轮未运行”措辞冲突的追加勘误。
related: [SPEC-0001, SPEC-0002, SPEC-0003, SPEC-0004, SPEC-0005, SPEC-0006, ADR-0006, ADR-0007, IDEA-0002, IDEA-0003, IDEA-0004, VER-0002, VER-0004, VER-0005]
---

# VER-0003：P0–P23 历史阶段验收与未验收边界汇总

> **历史证据，非本轮执行；迁移自已删除的 `docs/ROADMAP.md` 等文档；数字/日期/环境均来自原记录，本轮未复跑。**

本记录把迁移前 `docs/ROADMAP.md` 的 P0–P23 阶段状态与验收叙述，以及 `docs/IMPLEMENTATION.md` 附录 D/E、P22/P23 节、`docs/P20-DEPLOYMENT.md`、`docs/BATCH.md` 中重复或补充的证据合并到一处，只保留原文档明确写出的状态、证据方式、数字、日期、版本与未验收边界。它是**历史汇总**，不是 2026-12-27 的执行报告；`date: 2026-12-27` 是迁移建档日期。现行行为契约见 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0002](../../specs/SPEC-0002-worker-jobs-and-supervision.md)、[SPEC-0003](../../specs/SPEC-0003-context-memory-models-and-persistence.md)、[SPEC-0004](../../specs/SPEC-0004-proactive-butler-and-external-integrations.md)、[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md)、[SPEC-0006](../../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)；本轮迁移的实际验证见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)，批处理探针历史数字见 [VER-0004](VER-0004-batch-probe-historical-evidence.md)。

## 问题与验收判据

- **本记录要回答的问题**：迁移前各阶段各自声称完成了什么、依据是什么、哪些真实环境/第三方路径明确未验收；这些历史声明能否当作当前系统的验收结论？
- **转录口径（判据）**：
  - 只把原文档明确写出的状态、验收方式、数字、日期、版本记为该阶段的**历史声明**；原文档没写的执行日期、命令输出、环境与提交哈希一律写「原记录未记录」，不补造。
  - 「已完成」只是当时的阶段声明，不等于本轮或当前代码的全量回归通过；即使写有数字，也只属于当时基线、环境与范围。
  - 下列未验收边界即使其它阶段全绿也不能推出；各阶段「未做/未验收」是历史缺口，不是已实现承诺。
  - 本记录 `status: inconclusive`：历史汇总既不是本轮执行，也不足以对当前系统作整体通过裁定；原文档没有记录与本汇总相矛盾的失败结论，故也不判 `failed`。
- **本记录不能推出的结论**：当前仓库全量测试通过、真实云主机/Docker/Cloudflare 可用、macOS 原生 `osascript` 或休眠唤醒可用、Android 真机可用、真实公网订阅源或第三方推送可送达、公网 SSRF/DNS rebinding 已防护、真实 embedding 供应商召回质量达标。

## 范围与非目标

- **范围**：迁移前 `docs/ROADMAP.md` 的 P0–P18（第一、二阶段）与 P19–P23（第三阶段）状态和验收叙述；交叉来源为 `docs/IMPLEMENTATION.md`（第五章 P3 压缩数字、附录 D/E、P22/P23 节）、`docs/P20-DEPLOYMENT.md`、`docs/BATCH.md` 与 `docs/ALIGNMENT.md`（仅作未做/部分边界输入，不作测试证据）。
- **非目标**：不重跑任何单元测试、类型检查、构建、批处理探针、浏览器回归、Android 模拟器/真机、Docker 或 Cloudflare；不验证外部网络、第三方收件端、真实模型/embedding 质量；不把当前仓库源码或测试文件的存在当作历史运行证据；不把本轮迁移回归（[VER-0002](VER-0002-spec-model-migration-and-regression.md)）的数字混入历史基线。

## 运行时与起点（历史记录，非本轮）

- 本记录没有本轮「运行前填写」的起点。迁移前文档未给出统一的 OS、Node、pnpm/npm、提交哈希或工作区基线；只有个别阶段写出下列片段：
  - `v0.8.0`：第一、二阶段完成声明；P19、P22 阶段性基线；P22 收尾。
  - `2026-12-08`：P2 补做常驻 `RouterSession`。
  - `2026-12-09T02:31:47.308Z`：迁移前 `docs/BATCH.md` 生成时间（批处理探针）。
  - `2026-12-25`：P22 Android 收尾，仅本机 Android 模拟器 `emulator-5554`；P18 另提及模拟器 `Medium_Phone_API_37.0`。
  - `e9f501a`：P22 浏览器回归 `scripts/mobile-share-browser.mjs` 的迁移前记录短哈希，仅作历史锚点。
  - P22 产物 `dist/PocketAgent-v0.8.0-android.apk` 约 37KB，初次 `versionCode 14`，重建后 `versionCode=15`、`versionName=0.8.0`、minSdk 26、targetSdk 35。
- 各阶段记录来自不同时间点的不同基线，测试文件数/条数（26/238、28/246、35/330、37/349，见下）不可相加，也不代表同一次全量回归。
- 以下全部是迁移前文档的转录；2026-12-27 本轮只做读取、核对与合并，未复跑任何产品测试或外部环境验收。

## 历史执行记录（转录原记录，非本轮执行）

### 第一、二阶段 P0–P18：原文档声明已完成（`v0.8.0`）

迁移前 `docs/ROADMAP.md` 进度段写：第一阶段（P0–P7 运行时内核）与第二阶段（P8–P18 全场景个人助理、可视化配置及 macOS / Android 双端系统级体验）均已完成（`v0.8.0`，**26 个测试文件 / 238 条单测全绿**）。下表逐阶段保留原文档明确写出的验证方式与边界；「已完成」均为当时的阶段声明，不把原验收句自动视为已实际执行，也不把未记录的命令/数字补出来。

| 阶段 | 原文档写出的验证方式 / 证据（历史） | 边界或漂移提示 |
| --- | --- | --- |
| P0 工具系统与权限 | 声明已完成；`src/permissions.ts` + `src/tools.ts` + `src/agent.ts`，**17 个单测**覆盖沙箱、三态、危险命令、工具循环；验收句为 workspace 下建 `hello.txt` 写读并经过两次审批。 | 原记录未附该手工验收的独立执行日期/命令输出；不把 17 个单测扩写为真实工具/审批端到端认证。 |
| P1 交互体验 | 声明已完成；历史落 `~/.pocketagent/history` 跨进程保留、`Ctrl+C` 清行、行尾 `\` 续行。 | 原记录未写独立命令、测试数或执行日期。 |
| P2 Router 智能化 | 声明已完成；`src/planner.ts` 启发式（并列标记）与可选 `llm` 规划，`looksSequential()`/`acceptable()` 拒拆；**2026-12-08** 补做 `src/router-session.ts` 常驻会话；原记录称经**真实模型验收**：Router 派 Worker 统计 `src` 下 ts 文件数得 24、紧接着「刚才那个数字乘以 2」直接答 48 未派活。 | 数字与日期来自原记录；未记录模型/网关版本、请求日志或本轮复跑。 |
| P3 记忆持久化 | 声明已完成；`sessions/<thread>.json`（`.tmp` + rename，只存 user/assistant）、`ScopedMemory` 三层、`src/context.ts` Inline & Spill；`docs/IMPLEMENTATION.md` 记**真实模型验收**中一段 26946 字符对话压到 4206 字符后，五条关键信息保留、噪声（天气、会议室）被丢（历史数字）。 | 压缩用例是一次历史验收的结果，不是任意会话的质量保证；未记录该次执行日期。 |
| P4 主动触发 | 声明已完成；`/remind`（相对/绝对/`明天 HH:MM`/`每天 HH:MM`）、`/reminders`、`/unremind`、`/watch`（`fs.watch`、按文件名去抖 400ms）、Watchdog 每 5 秒巡检。 | P4 章节写于早期，当时记「cron 表达式、递归监听、事件限频配额未做」；P10/P23 后续已扩展，这是阶段快照而非当前缺口（见 SPEC-0004）。 |
| P5 持久在线与自愈 | 声明已完成（核心部分）；`tasks.json` 原子快照、启动把残留 `queued`/`running` 标 `interrupted`、`/retry` 沿用原会话与原目标、ReAct 循环检查 `AbortSignal`、Watchdog 5s 巡检与 10 分钟中止。 | 验收句为 `kill -9` 后重启可在 `/tasks` 看到并续做；原记录未附该演练的独立命令输出/日期。当时写「外部事件源断线退避重连未做」。 |
| P6 多入口 | 声明已完成；`pocketagent serve`（`src/server.ts`，零依赖 `node:http`）：`POST /ingest`、`POST /webhook/:thread`、`POST /retry`、`GET /events`（SSE，15s 心跳）、`GET /tasks` `/threads` `/health`，`POCKETAGENT_TOKEN` Bearer（亦支持 `?token=`）；明确未做 WebSocket。 | 验收句为 `curl` webhook 投递；原记录未附独立输出/日期。 |
| P7.1 全双工异步 ReAct | 声明已完成；`src/jobs.ts` 的 `JobManager`（`start()` 立即返回 `Started`）、`runAgent` 的 `myJobs` + `settled`、`jobWaitMs` 10 分钟、`list_jobs`/`job_output`（`offset`/`limit`）/`stop_job`、Router 作业结束 callback。 | 原记录无单独测试数、日期或日志。 |
| P7.2 真订阅 + Router 观测 | 声明已完成；`EventBus` 多对多订阅直投、`record()` 观测环、`noteBypassed()`、下一轮 `renderIncoming()` 概要、`read_events` 取原文；程序层 `admit` 与 `defaultAdmission`。 | 同上。 |
| P7.3 Router 基础干活 | 声明已完成；`LOCAL_TOOL_NAMES = ["read_file", "list_dir", "run_shell"]`，提示词要求多步/写文件/试错派 Worker；Router 的 `run_shell` 走 `jobs.start()`。 | 同上。 |
| P7.1 补丁：只等自己的作业 | 声明已完成；`waitNext(timeoutMs, match)` 带谓词、`orphanJobs` 结束回投 callback；同名同参工具调用最多真执行 3 次（`maxIdenticalCalls`）。 | 同上。 |
| P7.4 Watchdog 模型化 | 声明已完成；`src/watchdog-judge.ts` 独立会话只回 `continue`/`steer`/`abort`；`src/trace.ts` 区分 `lastAt`/`lastProgressAt`；`src/guidance.ts` 立即注入；`abortMs` 硬阈值不交模型；复审限频 120s、限量 3 次、并发 2；判官异常退回阈值提醒。 | 同上。 |
| P7.8 阶段视图与收尾期作业 | 声明已完成；`src/stage.ts` 的 `deriveStage()` 顺序判据（叫停→失败→排队→收尾→在跑→待续→内部子任务）、`reapBackground()` 的 30 分钟上限、`/tasks` 序号与 `/cancel`/`/steer` 对齐；Router `run_shell` 拒长等待、预算 30 秒。 | 同上。 |
| P7.5 投机执行 | 声明已完成；`src/speculative.ts` 的 `DraftStore`（`draft_N`）、`adopt_draft` 转正、`drop_draft` 连带 abort、TTL 2 小时、仅 `readOnly` + `speculative: true`、`hidden: true` 不进 `/tasks`、仅 `intake.mode === "auto"`；`/drafts` `/adopt` `/drop`。 | 原文档称只对 `readOnly` 规则开放；当前源码核对见 SPEC-0001 的「源码核对边界」——并无 `readOnly` 字段/工具白名单，投机任务成功会写内存历史（不落盘）；不把旧保证当现行事实。 |
| P7.7 准入与授权 | 声明已完成；`gate()` 三档、`triggerId` 幂等（`post` 与 `ingest` 两入口）、`Mandate` 快照、`policyVersion()`、`revalidate()` 续做复核、`findResumable()`、`extractPayload()`、`renderReminder()`、`renderPolicy()`、`matchRules` 机械判据 vs `instruction` 自评、`validateRules()` 拒四种坏规则。 | 原文档当时列出未做：每条规则都能机械化、Eval 超时与 `unavailable` 记账、按平台配置不同准入表。当前源码核对另见 SPEC-0001：准入拦截只在 `post()` 路径强制，默认运行时未接入策略配置；现行契约以 SPEC-0001 为准。 |
| P7.6 计算/状态/环境分离 | 声明为**部分完成**；`src/state.ts` 四动作（`get`/`put`/`delete`/`list`）与 `FileBackend`/`HttpBackend`/`MemoryBackend`、`StateTaskStore` 写回、`POCKETAGENT_STATE_URL` 不自动发现。 | 当时明确未做：端侧 daemon、云端无状态 + DB、历史与记忆上后端（仅任务快照）；后续评估见 [IDEA-0001](../ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)，本轮未执行任何 spike。 |
| P7.9 同一会话串行 | 声明已完成；`scripts/batch-probe.mjs` 实测抓出并发覆盖，修在 `src/router.ts` 的 `runTask`；回归 `test/serial.test.ts` 看时间线；修后数字与多次运行的差异见 [VER-0004](VER-0004-batch-probe-historical-evidence.md)。 | 失败根因、修复与残余见 [INC-0001](../incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)；探针使用假模型；本轮迁移的全量测试与一次探针复跑见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)，历史数字仍以 VER-0004 为准。 |
| P8 多模型中枢 | 声明已完成；`src/llm.ts` 三协议、`src/models.ts` 的 `ModelHub` 五档角色/主备容灾/Token 统计；[test/models.test.ts](../../../test/models.test.ts) 离线单测，并称在**真实网关**下完成多模型协同端到端验收。 | 未记录供应商/模型/日期；「已完成」不外推为真实供应商长期质量、费用或当前可用性。 |
| P9 三层个人记忆 | 声明已完成；`src/memory-store.ts`（`node:sqlite`：L1/L2/L3、FTS5 + 本地哈希向量、`superseded_by`、旧 JSON 迁移）、`src/memory-extractor.ts`、`memory_search`/`memory_upsert`/`memory_forget`、`/persona` `/memory`；[test/persona-memory.test.ts](../../../test/persona-memory.test.ts) 单测与**真实多轮跨重启**端到端验收通过。 | 同上；真实模型质量与召回不是本轮结果。 |
| P10 生活工作工具 + MCP | 声明已完成；`src/scheduler.ts`（`schedules.json`、离线补报、工作日/每周/每月/5 段 Cron、20 天分段延时）、`src/todos.ts`、`src/web-tools.ts`、`src/vaults.ts`、`src/skills.ts`、`src/mcp.ts`；[test/life-work-p10.test.ts](../../../test/life-work-p10.test.ts) 与**真实模型自然语言排程/记账/待办**端到端验收通过。 | 同上。 |
| P11 主动式管家 | 声明已完成；`src/proactive.ts` 的 `AttentionGate` + `ProactiveButler`；`/briefing` `/review` `/quiet`；[test/proactive-p11.test.ts](../../../test/proactive-p11.test.ts) 覆盖验收场景。 | 同上；P23 的扩展见后文。 |
| P12 自有双端与远程审批 | 声明已完成；`src/approvals.ts` 的 `ApprovalBroker`、`src/macos-tools.ts`、`apps/macos` Swift 壳、`apps/android` Kotlin 壳；[test/client-p12.test.ts](../../../test/client-p12.test.ts) 与本机 `/Applications/PocketAgent.app` 实装冒烟验收通过。 | 原叙述提到 `src/web-ui.ts`；该文件现已不存在，当前前端入口是 `apps/web`（原 P22 节已注明）。`/Applications/PocketAgent.app` 冒烟是当时本机结果。 |
| P13 双端流式/思考/会话管理 | 声明已完成；`streamChat`/`onReasoningDelta`（35ms 合并）、SSE + `/sync` 450ms、推理折叠与落盘、归档/重命名/删除；[test/client-p12.test.ts](../../../test/client-p12.test.ts) 与真机浏览器端到端验收通过。 | 同上；原叙述中的 `src/web-ui.ts` 已移除。 |
| P14 模型提供商与 API Key 热配置 | 声明已完成；`/providers`、`/providers/test`、`.env` 0600、`config.json` 仅存变量名、脱敏掩码；[test/client-p12.test.ts](../../../test/client-p12.test.ts) 覆盖脱敏与热生效单测。 | 同上。 |
| P15–P17 知识库/MCP、Office/PDF、语音/导出 | 声明已完成；[test/tier1-p15-p17.test.ts](../../../test/tier1-p15-p17.test.ts) 与真机浏览器端到端验收通过；`src/doc-reader.ts` 的 docx/xlsx/pptx/pdf 提取、知识库/MCP 管理、语音/朗读/导出见 SPEC-0005。 | 同上。 |
| P18 macOS/Android 原生体验 | 声明已完成；macOS 真机进程（`⌥Space`、LaunchAgent 开机自启）与 Android 模拟器（`Medium_Phone_API_37.0`）实机安装、系统分享与锁屏通知实测全部通过。 | 这里 Android 是**模拟器**，不是真机；原记录未给出更完整环境清单。 |

### 第三阶段 P19–P23：原文档逐项状态与未验收边界

> 以下 P19–P23 同样全部转录自迁移前文档，均为历史证据、非本轮执行；数字、日期与版本以原记录为限。

#### P19 真实神经网络 Embedding 语义向量

- **原文档状态**：P19 节标「已完成」；进度段把 P19 与 P22 并列称为「已完成模拟器 release 验证（`v0.8.0`，阶段性基线 28 个测试文件 / 246 条单测全绿；真机未验证）」。
- **原记录证据**：[test/p19-embeddings.test.ts](../../../test/p19-embeddings.test.ts) 用本地 Mock HTTP `/embeddings` 验证四点——未配置 `embedding` 槽位返回 `null`（不回退 `smart`）；字面零重合（`spicy hotpot` vs 「饮食控制」）时本地哈希抓不到、远程向量可召回；`reindex` 后 `embedding_spec`/维度对齐；维度不等时现场降级不抛错。另记 `hub.embed()`、`POST /memories/reindex`、`GET /memories/embedding-status`、`reindexEmbeddings()` 等落地。
- **未验收边界**：原 P19 节只记录本地 Mock 证据；真实 embedding 供应商（OpenAI、硅基流动 `bge-m3`、通义、本地 Ollama 等）的网络调用、召回质量、维度切换与费用未验收。「模拟器 release 验证」的表述不归到 P19 的 embedding 能力上。→ [IDEA-0003](../ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)。

#### P20 固定公网域名与 Docker 常驻部署

- **原文档状态**：源码已实现、离线验证；**真实云/Docker 验收待完成**。
- **原记录证据**：离线定向测试覆盖固定 Token 启动参数、Token 脱敏、健康探针、配置保存/回滚与热重启失败语义；`docs/P20-DEPLOYMENT.md` 记静态校验为入口 `sh -n` 与隔离的 `docker compose config`。ROADMAP 与部署文档未记录这些测试文件的条数、执行日期或机器环境。
- **未验收边界**：镜像构建/下载、容器启动、卷迁移、健康检查、SIGTERM 停止、断电重启、真实 Cloudflare Named/Quick 隧道与固定域名、真实浏览器均未执行；部署文档中的 `docker compose up -d --build` 等是步骤，不代表已成功运行。`/health` 只证明 Node HTTP 存活，不代表隧道已连接或模型可用；`restart`/桌面 Docker 休眠不保证常驻。→ [IDEA-0002](../ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)；部署与限制由 [SPEC-0006](../../specs/SPEC-0006-tunnel-docker-and-cloud-node.md) 承载。

#### P21 端云协同执行节点协议

- **原文档状态**：源码已实现、同进程真实回环 HTTP 自动化验证通过；真实 Cloudflare/Docker/家用 Mac 原生验收未执行。
- **原记录证据**：[test/node-bridge-p21.test.ts](../../../test/node-bridge-p21.test.ts) **21 条**、[test/node-bridge-cli-p21.test.ts](../../../test/node-bridge-cli-p21.test.ts) **9 条**（历史数字）；`docs/IMPLEMENTATION.md` 附录 E 记当时全套 `npx vitest run` 为 **35 个文件、330 条通过、2 条跳过**，`npx tsc -p tsconfig.json --noEmit` 通过。覆盖同进程真实 `startServer` + `NodeConnector` 的回环 HTTP 注册/SSE 派发/结果回传、断线重连、短命 SSE 指数退避、超时、重复调用幂等、恶意权限返回拒绝、真实 `PermissionManager` 审计、真实 `VaultManager` 读取与符号链接逃逸拦截、离线精确中文提示；测试里的原生 osascript 适配器为本地替身。
- **未验收边界**：真实 Cloudflare 固定域名/隧道上的长连接与代理超时、Docker 镜像及容器重启后的节点重连、家用 Mac 与云主机跨公网 NAT/休眠唤醒、真实 macOS 日历/提醒 `osascript` 授权与写入；真实 `cloudflared` 行为、进程清理边界与跨机恢复。→ [IDEA-0002](../ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)、[ADR-0006](../../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)。

#### P22 Android 富媒体分享与弱网缓存

- **原文档状态**：「已完成当前源码的浏览器四视口回归与重建 APK 的 Android 模拟器验证（真机未验证；非全场景/非全分支通过）」。
- **历史证据（2026-12-25，`v0.8.0`，仅本机 Android 模拟器 `emulator-5554`）**：
  - 构建与静态：`pnpm app:android` 退出 0，产物 `dist/PocketAgent-v0.8.0-android.apk`（约 37KB；初次构建 `versionCode 14` / `versionName 0.8.0`，minSdk 26 / targetSdk 35）；`apksigner` 校验 v2/v3 通过，包内无 `application-debuggable` 与 P22TRACE/WebView 调试痕迹；`pnpm typecheck` 退出 0；`pnpm test` 退出 0，**28 个测试文件全部通过、246 passed / 2 skipped**。
  - 正式 release 包：模拟器 `adb install -r` 成功；冷启 normal `TotalTime 1280ms`、5s 截图 OCR 为真实聊天页；弱根（代理对 `GET /` 延迟 8000ms）冷启 `TotalTime 530ms`，约 2.6s 顶部横幅 OCR 为「弱网缓存页面•正在重连服务器⋯」、下方为缓存只读壳，约 15.1s 横幅消失并恢复真实页面；损坏图片热分享显示完整错误提示。相关 logcat 未见 FATAL EXCEPTION / AndroidRuntime / SecurityException / Permission Denial。
  - 浏览器回归：`npm run test:mobile-share`（[scripts/mobile-share-browser.mjs](../../../scripts/mobile-share-browser.mjs)，迁移前记录短哈希 `e9f501a`）用真实 `startServer`（port 0）、隔离临时状态目录与无头 Chrome CDP，在 360×800、375×812、390×844、411×866 四视口经 Android 分享桥注入 64×48 JPEG，实测 **124 PASS / 0 FAIL**；覆盖无文档横向溢出、关闭态侧栏移出视口、缩略图可见可命中、删除钮可点、遮罩可关闭、删除/重分享/发送清空待发并出现 optimistic 用户气泡；每视口含强制显示遮罩的负控制（测试注入，非产品 CSS 改动）；另修正两处 harness 点击坐标/亚像素等待，属测试代码而非页面修复。
  - 重建 APK 与真实系统分享：以当前源码重建并签名对齐（`dumpsys package` 为 `versionCode=15`、`versionName=0.8.0`、minSdk 26 / targetSdk 35）；模拟器经真实 `ACTION_SEND` + `EXTRA_STREAM` + `ClipData` 分享有效 PNG，1080×2400 截图 OCR 可见「已接收系统分享图片 ✓」；Pillow 逐像素取样见与 fixture 一致的饱和红 `#DC2625`（9,332 像素）、蓝 `#2563EA`（8,663 像素）、黄 `#FED227`（3,910 像素）区域，与发送按钮 teal `#2DD4BF` 可区分。
  - 缓存有效性直接证据**仅来自调试副本**（带 P22TRACE，非正式包）：normal 单组 `beginRealLoad gen=1`、约 1.5s 重写有效 HTML；慢根 8s 约 3.3s 为横幅只读壳（`banner:true, scripts:0, rootChildren:1, textareas:1`）、约 13.8s 恢复真页；调试副本慢根曾出现两组 `gen=1 beginRealLoad`（来源未确认）；另一次自动恢复观测约 43.1s 壳 → 46.1s retry → 54.2s ACCEPT → 55.7s 重写有效缓存。正式包不可调试（`run-as` 拒绝、未导出 prefs），无法直接核验正式包运行时 `cached_html` 内容/脚本数/重复节点；历史弱网缓存证据均来自当时调试副本，不能当作正式包已验证。
- **未验收/未解决**：真机 Gradle 构建与真机系统分享；PDF/Word/多图/其他冷热分享分支；EXIF 5/7 镜像方向完整性；`/events` 401 既有噪声；`cached_html_url` 运行时仍带 token；`rootStatus:401`、`dropAll` 离线冷启重试、503、无缓存 `dropRoot`、URL/token 不匹配不展示旧缓存；Android 真机/模拟器的 DOM 几何、真实坐标点按及完整发送回复；不能据当前源码四视口结果反推旧发行包根因。→ [IDEA-0004](../ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)。

#### P23 外部信息源订阅与多渠道推送

- **原文档状态**：源码实现与离线自动化验证完成；**真实公网订阅源/第三方推送通道与双端真机尚未验收**。
- **原记录证据**：[test/proactive-p23.test.ts](../../../test/proactive-p23.test.ts) **4**、[test/proactive-p23-output.test.ts](../../../test/proactive-p23-output.test.ts) **14**、[test/proactive-p23-security.test.ts](../../../test/proactive-p23-security.test.ts) **10**、[test/proactive-p23-reliability.test.ts](../../../test/proactive-p23-reliability.test.ts) **9**（历史条数）；覆盖真实 `ProactiveButler`、真实 `:memory:` SQLite、真实回环 HTTP 假 ICS/RSS/Webhook 与服务 API、安全拒绝、重入锁、故障隔离、deferred 确认时机，以及 gate 异常后同周期重试、巡检时间写失败重试、模型不可用降级早报、慢外推期间 `tick` 保持 pending、精确 64 KiB 分块边界、损坏配置修复后再次保存。故障、慢服务、模型失败与损坏文件均为测试注入，不是生产事故或真实第三方收件证据。
- **全套历史基线**：迁移前 `npm test` 为 **37 个文件、349 条通过、2 条跳过**（当时；与 P21 的 35/330、P22 的 28/246 不是同一基线）；根与 Web 类型检查、`apps/web` 构建、控制器语法检查、`scripts/batch-probe.mjs` 与 `npm run test:mobile-share`（124 PASS / 0 FAIL）均通过。前端交互为本地无头 Chrome 假接口验证；保存慢/失败用 dummy HTTP 500 模拟；`dispatched`、成功 HTTP 或队列完成只表示流程推进，不证明真实送达。
- **未验收边界**：真实公网 ICS/RSS 订阅源、真实 Bark/飞书/企微/Telegram 收件端、真实公网 SSRF/DNS rebinding、macOS/Android 真机与休眠唤醒后的投递均未验收；真实代理环境与特殊地址分类也可能产生差异。→ [IDEA-0003](../ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)、[ADR-0007](../../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)。

### 历史基线数字一览（不同时间点，不可相加）

| 时间/版本（原记录） | 范围 | 原记录写出的数字 |
| --- | --- | --- |
| `v0.8.0`（P0–P18 完成声明） | 第一、二阶段 | 26 个测试文件 / 238 条单测全绿 |
| `v0.8.0` 阶段性基线（P19、P22 模拟器 release 验证） | 第三阶段局部 | 28 个测试文件 / 246 条单测全绿 |
| 2026-12-25（P22 收尾） | `pnpm test` | 28 个测试文件、246 passed / 2 skipped；`pnpm typecheck` 退出 0 |
| P21 完成后（原记录未写日期） | `npx vitest run`、`tsc --noEmit` | 35 个文件、330 passed / 2 skipped；类型检查通过 |
| P23 后（原记录未写日期） | 全套 `npm test` 及配套 | 37 个文件、349 passed / 2 skipped；typecheck、构建、控制器语法、batch-probe、mobile-share 124 PASS 均通过 |
| 2026-12-09T02:31:47.308Z | 批处理探针 `docs/BATCH.md` | A 189ms、B 374ms、C 127ms、D 分摊、排队延迟；详见 [VER-0004](VER-0004-batch-probe-historical-evidence.md) |
| P22 浏览器回归（`e9f501a`；原记录未单列日期） | `npm run test:mobile-share` | 124 PASS / 0 FAIL |

## 结论与限制

- **结论：`inconclusive`（历史汇总不足以对当前或全系统作通过裁定）**。迁移前文档确实记录了不少离线、回环、模拟器与部分真实模型的验收结果，但这些记录：(1) 来自不同日期、不同基线、不同范围，没有统一环境与原始日志；(2) 是当时的自我记录，本轮未复跑；(3) 明确留下真实云/Docker/Cloudflare、Mac 原生 `osascript` 与休眠、Android 真机与多分享/缓存分支、真实公网订阅源与第三方收件端、真实 embedding 供应商、DNS rebinding/代理环境等未验收路径。即使所有写出的数字在其范围内为绿，也推不出上述路径可用或当前代码全部通过。
- **为什么不是 `passed`**：`passed` 只适用于已执行且满足的范围；本记录不是本轮执行，范围本身不完整。**为什么不是 `failed`**：原文档没有记录与这些声明相反的失败结论，已写出的通过数字在其声明范围内原样保留；`inconclusive` 不是宣称某条已记录测试失败，而是拒绝把历史声明升级为当前/全系统认证。
- **当前事实以什么为准**：现行 SPEC-0001…SPEC-0006、[架构蓝图](../../architecture/overview.md)、当前源码与可运行测试；本轮迁移回归见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)，批处理历史证据见 [VER-0004](VER-0004-batch-probe-historical-evidence.md)。旧 `docs/` 中的阶段状态、通过数字与旧路径不得直接当当前事实。
- **未验收项去向**：[IDEA-0002](../ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)（P20/P21 真实云、隧道、Docker、Mac 原生）、[IDEA-0003](../ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)（真实订阅源、第三方推送、embedding、出站安全）、[IDEA-0004](../ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)（Android 真机、P22 其余分支）。三者均为 `inbox`，未执行，不当作承诺。

## 历史证据与核对修正（与本轮分开）

### 来源与转录边界

- 主来源：迁移前 `docs/ROADMAP.md`（P0–P23）。交叉来源：迁移前 `docs/IMPLEMENTATION.md`（第五章 P3 压缩数字、附录 D/E、P22/P23 节）、`docs/P20-DEPLOYMENT.md`、`docs/BATCH.md`、`docs/ALIGNMENT.md`（仅作未做/部分边界对照，不是测试证据）。这些文档已随 `docs/` 删除，原文仅见 Git 历史。
- 重复叙述只取一次，不累加计数；同一组测试在两份文档都出现时不重复计为两轮。每个数字都标了来源文档口径与范围；未执行日期、环境、提交、退出码均写「原记录未记录」。

### 核对修正与漂移提示

1. **P19 的「模拟器 release 验证」**：进度段把 P19 与 P22 并列写入「已完成模拟器 release 验证」；P19 节自身只写本地 Mock `/embeddings` 验证，没有模拟器或真实供应商证据。本记录不把模拟器验收归给 P19。
2. **`src/web-ui.ts` 已移除**：P12–P18 的历史叙述仍提 `src/web-ui.ts`；同文档 P22 节已注明该文件不再存在、现役前端为 `apps/web/src/legacy/`。本记录保留历史语境，但不把它当现存源码；当前入口以 [SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md) 为准。
3. **P4 的「未做」是阶段快照**：P4 当时写 cron、递归监听、事件限频未做；后续 P10/P23 已实现部分能力（`scheduler.ts` 的 Cron/周期等）。既不能拿 P4 旧句当当前缺口，也不能拿后续实现回填为 P4 当时已验收。
4. **P7.9 数字有多组**：ROADMAP P7.9、IMPLEMENTATION 第九章与 `docs/BATCH.md` 记录的绝对值不同，是不同历史运行；以 `docs/BATCH.md` 为权威，差异在 [VER-0004](VER-0004-batch-probe-historical-evidence.md) 并列保留，本记录不混用、不改写。
5. **测试基线数字不可相加**：26/238、28/246、35/330、37/349 分别对应不同时间点与不同范围；P22 的 246 passed/2 skipped 与 P23 的 349 passed/2 skipped 都是其当时的全套结果，不是本轮结果，也不彼此包含或可加总。
6. **P22 版本号 14 与 15 不矛盾**：初次 `pnpm app:android` 产物为 `versionCode 14`；后续以当前源码重建并签名对齐后 `dumpsys package` 为 `versionCode=15`。两者都是 2026-12-25 记录的历史节点，原文档说明「本轮未改版号或 Android 源码」。
7. **缺失日期/环境不补造**：除已列出的 `2026-12-08`、`2026-12-09T02:31:47.308Z`、`2026-12-25`、`v0.8.0`、`e9f501a`、`emulator-5554`、`Medium_Phone_API_37.0` 等外，原记录未给出各阶段统一执行日期与提交，本记录不虚构。
8. **静态对照（本轮只读，不是运行）**：当前仓库仍存在原记录提到的测试文件；[test/node-bridge-p21.test.ts](../../../test/node-bridge-p21.test.ts) / [test/node-bridge-cli-p21.test.ts](../../../test/node-bridge-cli-p21.test.ts) 的 `it`/`test` 行静态计数为 21/9，四个 `proactive-p23*.test.ts` 为 4/14/10/9，与原记录条数一致；[test/server-p20.test.ts](../../../test/server-p20.test.ts)、[test/tunnel-p20.test.ts](../../../test/tunnel-p20.test.ts) 当前静态计数为 12/16，但原文档未记 P20 条数，不反填为历史数字。静态存在与计数都不证明当前通过。
9. **旧文档对机制的部分断言已被当前源码核对修正**：迁移前 P7.5 称投机只对 `readOnly` 规则开放、不产生副作用；P7.7 的准入拦截、P7.4 的「只读取证」与复审阈值/审满行为、P7.8 的收尾期回收时机等，当前源码与旧文档并不完全一致。具体差异与当前残余风险分别记在 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 与 [SPEC-0002](../../specs/SPEC-0002-worker-jobs-and-supervision.md) 的「源码核对边界」；本表只保留原文档的阶段声明，不把旧保证当现行事实。
10. **P20/P21 的源码核对以 SPEC-0006 为准**：迁移前 `docs/P20-DEPLOYMENT.md` 的个别断言（如固定域名「无端口」等）与当前源码不一致，[SPEC-0006](../../specs/SPEC-0006-tunnel-docker-and-cloud-node.md) 已按源码修正；本记录只保留 P20/P21 的历史状态、历史测试条数与未验收清单，不复述全部部署细节。

### 现有回归锚点（仅供复跑定位，本轮全部未运行）

迁移前文档未必逐条把这些文件列为对应阶段的证据；以下只是当前仓库中与各主题相关的现存测试/脚本，供后续复跑时定位，不构成历史运行结果，也不替代各阶段的真实环境验收：

- 运行时、调度与监督：[test/core.test.ts](../../../test/core.test.ts)、[test/agent.test.ts](../../../test/agent.test.ts)、[test/duplex.test.ts](../../../test/duplex.test.ts)、[test/jobs.test.ts](../../../test/jobs.test.ts)、[test/watchdog.test.ts](../../../test/watchdog.test.ts)、[test/stage.test.ts](../../../test/stage.test.ts)、[test/intake.test.ts](../../../test/intake.test.ts)、[test/router-session.test.ts](../../../test/router-session.test.ts)、[test/planner.test.ts](../../../test/planner.test.ts)、[test/speculative.test.ts](../../../test/speculative.test.ts)、[test/serial.test.ts](../../../test/serial.test.ts)、[test/inbox.test.ts](../../../test/inbox.test.ts)、[test/tasks.test.ts](../../../test/tasks.test.ts)、[test/state.test.ts](../../../test/state.test.ts)。
- 上下文、记忆与模型：[test/context.test.ts](../../../test/context.test.ts)、[test/memory-scope.test.ts](../../../test/memory-scope.test.ts)、[test/persona-memory.test.ts](../../../test/persona-memory.test.ts)、[test/p19-embeddings.test.ts](../../../test/p19-embeddings.test.ts)、[test/models.test.ts](../../../test/models.test.ts)、[test/compact-live.test.ts](../../../test/compact-live.test.ts)、[test/model-routing-receipts.test.ts](../../../test/model-routing-receipts.test.ts)。
- 工具、主动管家与客户端：[test/scheduler.test.ts](../../../test/scheduler.test.ts)、[test/watcher.test.ts](../../../test/watcher.test.ts)、[test/proactive-p11.test.ts](../../../test/proactive-p11.test.ts)、[test/life-work-p10.test.ts](../../../test/life-work-p10.test.ts)、[test/client-p12.test.ts](../../../test/client-p12.test.ts)、[test/tier1-p15-p17.test.ts](../../../test/tier1-p15-p17.test.ts)、[test/server.test.ts](../../../test/server.test.ts)、[test/p22-upload-doc.test.ts](../../../test/p22-upload-doc.test.ts)；浏览器回归脚本 [scripts/mobile-share-browser.mjs](../../../scripts/mobile-share-browser.mjs)；批处理探针 [scripts/batch-probe.mjs](../../../scripts/batch-probe.mjs)（历史数据见 [VER-0004](VER-0004-batch-probe-historical-evidence.md)）。
- 部署、端云与 P23：[test/server-p20.test.ts](../../../test/server-p20.test.ts)、[test/tunnel-p20.test.ts](../../../test/tunnel-p20.test.ts)、[test/node-bridge-p21.test.ts](../../../test/node-bridge-p21.test.ts)、[test/node-bridge-cli-p21.test.ts](../../../test/node-bridge-cli-p21.test.ts)、[test/proactive-p23.test.ts](../../../test/proactive-p23.test.ts)、[test/proactive-p23-output.test.ts](../../../test/proactive-p23-output.test.ts)、[test/proactive-p23-security.test.ts](../../../test/proactive-p23-security.test.ts)、[test/proactive-p23-reliability.test.ts](../../../test/proactive-p23-reliability.test.ts)。

## 追加勘误：2026-12-27（Asia/Shanghai）

- 本记录第 42 行（“2026-12-27 本轮只做读取、核对与合并，未复跑任何产品测试”）及第 158 行小标题（“本轮全部未运行”），与同文件第 68 行（“本轮迁移的全量测试与一次探针复跑见 VER-0002”）存在“本轮”指代冲突。
- 核对基线 `05736a6` 的事实：本记录（VER-0003）本身仅转录迁移前 `docs/` 的历史阶段声明，未在真实云端、模拟器、真机或第三方通道复跑那些阶段验收；而 `05736a6` 交付当轮确实在离线环境下运行了全量 `pnpm test` 与一次批处理探针，结果记录在 [VER-0002](VER-0002-spec-model-migration-and-regression.md)。保留上文原始文本不追改；阅读时将第 42/158 行的“未运行”严格理解为“VER-0003 自身不产出运行证据”，离线实跑以 [VER-0002](VER-0002-spec-model-migration-and-regression.md) 与后续 [VER-0005](VER-0005-spec-workflow-and-clause-evidence.md) 为准。本记录整体状态继续保持 `inconclusive`。
