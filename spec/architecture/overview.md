# 架构蓝图：本地优先的个人助理运行时

> 本图从基线 `b7d102c` 回溯建立，按模块、数据流和信任边界维护；它提供实现入口，不承担逐条行为契约或验证结论。各领域契约见 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)～[SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)，任务入口与记录流程统一见 [工程上下文指南](../README.md#task-navigation)。正式记录 schema 不作用于本图，但本地链接参与校验。

当前实现的手绘风格总览图（五原语视角；延迟审批检查点恢复与 Run Memory 文件层已落地，见 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 与 [ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)）：[pocketagent-always-on.png](pocketagent-always-on.png) · 矢量源 [pocketagent-always-on.svg](pocketagent-always-on.svg)。

## 定位与系统边界

PocketAgent 是本地优先的个人助理。它把来自聊天、主动触发和本机能力的输入交给常驻协调者，由协调者保持会话、控制上下文与预算，并把实际行动交给隔离的 Worker；Worker 通过受权限约束的工具完成任务，长任务可异步等待并回注结果，最终由协调者统一对外回复或通知。

- **主形态是单个 Node.js ESM/TypeScript 服务进程内的模块化系统。** 不要求独立消息队列、微服务集群或外部数据库才能运行；SQLite（`memory.db`、`todos.db` 等）、JSON 文件与内存/磁盘状态后端承担持久化。Docker、隧道与端云节点是部署/连接形态，不改变核心职责划分。
- **生产依赖以极简为红线。** 根 `package.json` 运行时依赖只有 `zod`，其余尽量使用 Node.js 原生能力（`node:sqlite`、`node:zlib`、`node:http`、`fetch`）；前端与原生应用是独立构建的薄客户端。
- **本地优先，不等于纯本地。** 模型调用和可选的公网访问会到达外部服务；端云节点允许云端代理 Mac 本机能力，但真实执行仍在 Mac 本地。系统不是云优先或无状态分布式架构，端侧 daemon、历史/记忆远端化等仍有明确未做边界（[IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)）。
- **程序护栏是安全边界。** 准入、幂等、授权、审批、工具权限、步数/时间/输出预算、沙箱与出站预检是架构的一等公民；提示词和模型自评只能作为语义判断，不能当作已经强制成立的硬保证（[ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)、[ADR-0004](../decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md)、[ADR-0007](../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)）。

## 运行拓扑与代码地图

```text
用户 / 外部事件
  │ CLI · Web · macOS · Android · 定时/订阅/主动触发
  ▼
HTTP / SSE / Sync（可选经受限鉴权的 Tunnel）
  │
  ▼
┌──────────────────────── PocketAgent Node 进程（src/）───────────────────────┐
│ 服务入口与连接层 → 准入/事件/收件账本 → Router 与常驻会话（RouterSession）    │
│                                           │ 派单、追改、统一对外              │
│                                           ▼                                  │
│                         隔离 Worker 池 / ReAct / 异步 Job / Watchdog          │
│       延迟审批检查点 ↔ 持久票据/审批事件 ↔ 持久 Run Inbox（同任务恢复）        │
│                                           │                                  │
│       PermissionManager + ApprovalBroker → 受控工具（本机/知识/网络/MCP）      │
│                                           │                                  │
│  ModelHub 模型路由  个人记忆 + Run Memory 文件层  持久任务/会话/审计           │
└──────────────────────────────────────────────────────────────────────────────┘
  │                                      │
  ├─ 模型提供方（快/强/推理/视觉/本地与 embedding 角色）      └─ 可选端云节点（Mac）
  └─ 可选外推通知（Bark / 飞书 / 企业微信 / Telegram）

代码仓（受 Git 管理）          ≠          运行期状态（默认 ~/.pocketagent，可 POCKETAGENT_HOME 覆盖）
源码、测试、规格、README                  配置、凭据、会话、记忆、任务、审计、隧道状态
```

仓库目录：`src/` 是核心 TypeScript 源码，`apps/web/` 是共享 Web UI 的当前源码入口，`apps/macos/` 与 `apps/android/` 是原生薄壳与构建脚本，`scripts/` 放探针/运维/治理脚本，`test/` 放 Vitest 离线回归，`spec/` 是工程上下文（本图与 [记录索引](../INDEX.md)）；构建产物在 `dist/`（不入库）。运行期状态必须与源码树、构建产物和发布包隔离；状态目录的默认位置与文件清单以 `src/config.ts`、`src/cli.ts`、`src/serve.ts`、`src/scheduler.ts`、`src/memory-store.ts` 等源码为准（当前包括 `config.json`、`.env`、`sessions/`、`tasks.json`、`schedules.json`、`archived-sessions.json`、`memory.db`、`todos.db`、`router-inbox.json`、`outbox.json`、`approvals.json`、`deferred.json`、`run-memory/`、`tunnel.json`/`tunnel.log`、`audit.jsonl`、按需的 `state/` 等；各文件语义以 [SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md) 与对应领域 SPEC 为准）。

## 职责域

以下七层沿用公开架构全景的职责分类。它们是逻辑边界，不要求每个目录与层一一对应；跨层协作必须通过明确的入口和契约，行为细节见各 SPEC。

| 职责域 | 代表源码锚点 | 当前职责与边界 |
| --- | --- | --- |
| **1. 多端交互与连接** | [`server.ts`](../../src/server.ts)、[`serve.ts`](../../src/serve.ts)、[`cli.ts`](../../src/cli.ts)、[`tunnel.ts`](../../src/tunnel.ts)、[`apps/`](../../apps) | HTTP API、SSE 实时帧、`GET /sync` 快照、静态前端/原生薄壳访问与可选公网隧道。共享 UI 的当前源码是 `apps/web`。隧道只改变可达性，不替代应用鉴权、权限或同步双轨（[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)、[SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)）。 |
| **2. 准入、事件与引用账本** | [`intake.ts`](../../src/intake.ts)、[`events.ts`](../../src/events.ts)、[`event-inbox.ts`](../../src/event-inbox.ts)、[`inbox.ts`](../../src/inbox.ts)、[`speculative.ts`](../../src/speculative.ts) | IntakeGate 决定事件是放行、只观察还是忽略并留下依据；EventBus 以 `triggerId` 幂等并保留可追溯事件；DurableEventInbox 把 RouterSession 待处理事件（含延迟审批的 `approval_<ticketId>` 结果事件）落盘为 pending/done，启动时重放并做有界跨重启去重（至少一次，非恰好一次）；Inbox 限制消息引用账本容量、显式记录缺口、保留原文读取入口；只读投机草稿与正式动作隔离。Router 的观察订阅不能被直通 Worker 的快速路径绕过（[SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[ADR-0008](../decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)）。 |
| **3. 常驻协调与上下文调度** | [`router.ts`](../../src/router.ts)、[`router-session.ts`](../../src/router-session.ts)、[`planner.ts`](../../src/planner.ts)、[`context.ts`](../../src/context.ts)、[`stage.ts`](../../src/stage.ts) | 合并输入、理解意图、维持长期会话、计划/派单/追改，并在有限预算内处理轻量步骤或快答。重活交 Worker。上下文按体积压缩；同会话串行由唯一入口保证。常驻会话的入队事件可经持久收件箱跨重启重放，`serve` 在 SSE 就绪后、CLI 在回调就绪后调用 `resumePendingEvents()`。`RouterSession` 对 `source: "callback"`、`meta.kind: "approval_decision"` 的审批结果事件走确定性恢复（不进模型、不写主干；纯审批批次不调模型），Router 负责保存/恢复延迟审批检查点、`blocked`/恢复中的同会话串行，并在每轮 `resolveNotes` 中合并个人记忆、技能目录与 Run Memory 段（[SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)、[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md)、[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)）。 |
| **4. 隔离执行与监督** | [`worker.ts`](../../src/worker.ts)、[`agent.ts`](../../src/agent.ts)、[`deferred-checkpoints.ts`](../../src/deferred-checkpoints.ts)、[`jobs.ts`](../../src/jobs.ts)、[`guidance.ts`](../../src/guidance.ts)、[`trace.ts`](../../src/trace.ts)、[`watchdog.ts`](../../src/watchdog.ts)、[`watchdog-judge.ts`](../../src/watchdog-judge.ts) | Worker ReAct 循环在步数/时间预算内调用工具；长 shell 命令等成为全双工 Job，可异步等待并回注结果；`steer` 立即注入，`guide` 排队下一步；CLI 与 `serve` 均已启用 Watchdog 独立观察并以继续/纠偏/中止兜底，硬阈值不交给模型；模型判官强制走无交互失败关闭权限（继承用户策略表、`ask` 级取证立即静默拒绝、绝不产生审批票据），`serve` 在无模型密钥时退为零成本纯阈值形态。ask 工具挂起时保存 ReAct 检查点（`deferred.json`）、任务转 `blocked` 并释放 Worker，审批结果回来后按 `pendingCalls` 恢复同一任务（[SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)、[ADR-0004](../decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md)、[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)）。 |
| **5. 主动管家与环境触发** | [`proactive.ts`](../../src/proactive.ts)、[`proactive-reminders.ts`](../../src/proactive-reminders.ts)、[`proactive-admin.ts`](../../src/proactive-admin.ts)、[`scheduler.ts`](../../src/scheduler.ts)、[`watcher.ts`](../../src/watcher.ts)、[`feed-sources.ts`](../../src/feed-sources.ts)、[`outbound-notifier.ts`](../../src/outbound-notifier.ts)、[`outbox.ts`](../../src/outbox.ts) | 定时/周期提醒、环境观察、外部日程与订阅输入经注意门控进入主动流程；外推通知是独立通道，可经 DurableOutbox 按 `dedupeKey` 入队、按通道记录结果并有界重试（至少一次、免打扰期不发送）；站内回复仍由 SSE/`/sync` 承担。主动能力必须有触发依据与预算/频率边界；订阅输入和实际外送不是同一件事（[SPEC-0004](../specs/SPEC-0004-proactive-butler-and-external-integrations.md)、[ADR-0007](../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)、[ADR-0008](../decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)）。 |
| **6. 安全护栏与工具能力** | [`permissions.ts`](../../src/permissions.ts)、[`approvals.ts`](../../src/approvals.ts)、[`tools.ts`](../../src/tools.ts)、[`personal-tools.ts`](../../src/personal-tools.ts)、[`web-tools.ts`](../../src/web-tools.ts)、[`vaults.ts`](../../src/vaults.ts)、[`mcp.ts`](../../src/mcp.ts)、[`doc-reader.ts`](../../src/doc-reader.ts)、[`network-safety.ts`](../../src/network-safety.ts)、[`output-safety.ts`](../../src/output-safety.ts) | 工具调用经过权限管理；需要人工确认时通过审批票据挂起与恢复，票据绑定任务/会话。`serve` 下 Worker 的 ask 工具走 `ApprovalBroker.defer()` 延迟票据：pending deferred 票据写 `approvals.json`，审批结果经事件恢复同一任务，恢复执行前由 `checkResolved()` 重新过 abort/策略/危险命令黑名单；CLI 与调度层本地工具仍走阻塞式 `request()`/`blockingApproval`。任务中止会立即撤销未决票据并保证迟到的允许不再执行；restored 票据只经 `/sync` 与 `GET /approvals` 可见。本机、知识库、网络、MCP、技能与平台工具提供能力；`run_memory` 默认 `allow` 但仍经同一权限闸门与审计。预检/输出检查降低风险但不是对所有外网与提示注入的绝对证明（[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)、[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)）。 |
| **7. 模型、记忆与持久化基础** | [`models.ts`](../../src/models.ts)、[`llm.ts`](../../src/llm.ts)、[`config.ts`](../../src/config.ts)、[`memory.ts`](../../src/memory.ts)、[`memory-store.ts`](../../src/memory-store.ts)、[`memory-extractor.ts`](../../src/memory-extractor.ts)、[`run-memory.ts`](../../src/run-memory.ts)、[`state.ts`](../../src/state.ts)、[`sessions.ts`](../../src/sessions.ts)、[`tasks.ts`](../../src/tasks.ts) | ModelHub 按角色路由模型与 fallback；本地 embedding 是未配置外部能力时的兜底路径。个人长期记忆落 SQLite，三层（persona / episodic / semantic）带演化链；任务、会话、队列等落状态后端。Run Memory 在 `<stateDir>/run-memory/` 以 `instructions.md`、`reported.md`、`progress/<thread>.md`、`index.md` 承载跨 Run 指令/进度/已报告，每轮注入并自动记录（同步原子写 0600、有界裁剪、启发式脱敏、可手改，无跨进程锁）。审批票据、检查点、收件箱与发件箱均为本地文件；文件/远端状态写入与失败恢复不能宣传成跨文件事务或分布式锁（[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md)、[ADR-0005](../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)、[ADR-0008](../decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)、[ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)）。 |

**连接扩展：** [`node-bridge.ts`](../../src/node-bridge.ts) 提供端云连接、认证、超时/重连与相关错误类型，使部分本机能力可在另一端执行。它是受控远程工具通道，不是把整个服务改成无状态云的证明（[SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)、[ADR-0006](../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)）。

## 关键运行流

### 一条消息进入、执行并返回

1. **入口与观察。** 客户端经 CLI 或 HTTP 入口提交输入；事件同时进入 Router 的观察面和订阅派发路径。默认 `llm` 部署路径经 `Router.post()`，准入层先判定身份/来源与放行策略（`explicit` / `inferred` / `none`），程序规则与语义判断的强度不同，并留下准入凭据；不能把“模型认为可以”写成程序授权。`program` 形态的 `post()`/`ingest()`/`planAndSubmit()` 不保证同等拦截，见下文已知缺口第 3 条。
2. **幂等与账本。** 事件携带来源系统的稳定 `triggerId`；同一 `triggerId` 的重投应映射到原任务而不是重复执行。消息进入有界 Inbox（默认 500 条），被挤出/截断的部分显式表现 `gap`，后续可按 ID 读原文；回复的引用关系是显式元数据，不靠猜。进入 RouterSession 待处理队列的事件会被写入持久 `router-inbox.json`：先 pending、批次成功才 done，重启时重放 pending 并在 done 保留期内跨重启去重；`Fast Path` 直通 Worker 的事件与批次中已发生的副作用不在 exactly-once 保证内（`EVENT-INBOX-01`）。
3. **协调与派单。** Router 有两种形态：`program` 程序分发与 `llm` 常驻 `RouterSession`。简单或程序可判定的请求走快路径，复杂请求由语义层规划并派给 Worker；后续用户消息可能补充、更正或取消既有任务。Router 是任务最终状态与用户可见答复的汇合点；输入合并只发生在既有批处理机制内，不额外增加拖延窗口。
4. **串行执行。** Worker 在隔离上下文中推进任务并在需要时调用工具。同一会话的任务串行由 `router.ts` 的 `runTask` 唯一执行入口保证；不同会话可以并行。等待审批的 `blocked` 任务虽然释放了 Worker，仍通过 `deferredThreads`/`resumingThreads` 让同会话的后续任务与 Fast Path 事件排队，恢复中的任务也经 `runTask` 启动；任何调度、续跑或回调修复都必须经过或尊重这个入口，不能从队列泵或旁路另起同一会话执行（[INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)）。
5. **异步等待与回注。** 长命令成为 Job 后，Worker 可在步数预算内等待自己的作业；结果异步回到任务上下文。全双工的意义是会话不被长时间外部操作按住，而不是跳过权限、归属或回复汇聚。
6. **审批与工具执行。** 需要确认的工具调用发起审批，票据记录 `taskId`/`threadId`。`serve` 下 Worker 的 ask 工具走延迟审批：`ApprovalBroker.defer()` 登记 `deferred: true` 票据并把 pending 票据写入 `approvals.json`；`PermissionManager.check()` 返回 deferred、不执行也不写 `sessionAllow`；`executeToolCall()` 抛出 `DeferredToolCallError`，Router 把完整 ReAct 状态（`messages`/`pendingCalls`/`attempts`/`myJobs` 等）保存到 `deferred.json` 检查点、任务置 `blocked`（`waitingFor` 可见、阶段“待授权”）并释放 Worker。审批结果（`decide()`/超时/取消/关闭）经 `ApprovalBroker` 的 `resolved` 事件回到 Router：检查点按 `tool`+`argsHash` 校验后置 `decided`，`llm` 形态把 `approval_<ticketId>` 事件写入持久 Inbox 并由 `RouterSession` 确定性处理（不进模型、不写主干），`program` 形态直接恢复；恢复前由 `PermissionManager.checkResolved()` 重新复核 abort/策略 deny/危险命令黑名单，`always` 写同一实例 `sessionAllow`、`allow` 仅本次，被挂起调用与后续 `pendingCalls` 按序继续，已完成调用不重放。拒绝、超时、取消、票据不匹配或服务关闭都不得执行，取消后迟到的允许返回 404；`serve` 优雅关闭用 `closeAll({ keepDeferred: true })` 保留 pending 票据与检查点，离线过期票据按 deny 收尾，孤儿检查点按 deny 收尾。CLI 交互审批与调度层本地工具仍走阻塞式 `request()`/`blockingApproval`，非 TTY 或无审批通道按拒绝处理；`always` 等授权仍受既有规则与审计约束（[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md) `DEFER-01`、[SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md) 3.1、[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)）。
7. **输出与同步。** 文本流通过 SSE 增量推送，状态/历史以 `GET /sync` 快照对齐；异步 Job 或审批恢复也会推进任务状态并最终产生统一回复。`blocked` 任务的 `waitingFor` 出现在 `/tasks` 与 `/sync`；待批 deferred 票据出现在 `/sync.pendingApprovals` 与 `GET /approvals`，其中**重启恢复的 pending 票据不重发 SSE `approval_requested`/通知**，只经 `/sync` 或 `GET /approvals` 发现；决定/超时/取消后照常广播 `approval_resolved`。`waitingFor` 是瞬态字段、不写入 `tasks.json`。主动外推（提醒/简报/目标心跳）在注入 DurableOutbox 时另走持久发件队列：入队后立即尝试，瞬时失败由 15 秒 dispatcher 退避重试、跨重启续发；站内回复仍以会话 transcript 与 SSE/`/sync` 双轨为准，外推通道不替代这两条状态同步路径。
8. **记忆沉淀与跨 Run 接续。** 有长期价值的信息由异步提炼进入个人记忆；记忆读写受作用域（项目 → 角色 → 全局）约束，不把整段未经筛选的聊天或凭据永久保存。Run Memory 另把“无法重新查到”的信息写到状态目录 `run-memory/` 的四类人类可读文件：`instructions.md`（用户明确要求长期遵守的指令，独立于 persona/自动提炼，每次 Run 必加载）、`reported.md`（按 thread 分节的已报告摘要，避免后续 Run 重复告知）、`progress/<thread>.md`（当前目标/状态/结果摘要/已完成/下一步/备注/历史任务）与自动生成的 `index.md`。每轮 `Router.resolveNotes()` 在个人记忆/技能之后追加 `buildContext(threadId)`（总预算 2800 字符，顺序：指令 → 索引 → 当前进度 → 已报告；只注入当前 thread 的正文）；`Router.emit()` 对非隐藏任务自动 `recordTask`，`emitReply()` 对终态回复自动 `recordReported`（写入失败不阻断任务/回复）。模型可经 `run_memory` 工具（默认 `allow`、仍过权限闸门与审计）维护指令、进度与已报告；文件同步原子写 0600、有界裁剪、启发式脱敏、损坏先备份 `.corrupt`，可手改但重写会规范化；无跨进程锁，多进程写为 last-writer-wins（[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md) 第 3 节、[ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)）。

### 延迟审批与跨 Run 记忆（当前实现补充流）

- **挂起 → 释放 → 恢复。** `ask` 工具被 `defer` 成票据后，Worker 结束本轮 Run；检查点按 `ticketId` 保存（`deferred.json`），任务 `blocked`、Worker 空闲给其它会话，审批事件只做排程、不等待恢复 Run，因此等待审批/恢复中的长任务都不会堵住 `RouterSession`。审批结果作为 `approval_<ticketId>` 事件进入（注入时先落盘的）持久 Inbox，`RouterSession.runBatch` 把它从模型批次摘出、逐条 `await onApprovalDecision`；纯审批批次不调模型、不写会话主干，混合批次只把普通事件交给模型。实际恢复由 Router 在 Worker 池中执行：校验票据 `tool`/`argsHash`、写 `decided`、重建或复用同一任务、按 `pendingCalls` 顺序执行、被挂起调用用 `checkResolved` 复核。崩溃后由 `decided` 检查点 + 持久 Inbox pending 事件 / 启动恢复接管；恢复为至少一次，`JobManager` 跨重启丢失（[SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md) 3.1、[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md) `DEFER-01`）。
- **跨 Run 记忆。** 每轮注入发生在 `RouterSession` 批次组装与 Worker `runTaskExclusive` 组 `notes` 时；自动记录挂在 `Router.emit` 与 `Router.emitReply` 两个统一出口，不需要模型主动调用；`run_memory` 工具补齐显式指令/手动进度/已报告维护。`instructions.md` 只是模型指令层，不改变权限/预算/准入，不保证模型遵守；`reported.md` 是助理已发出摘要而非已读回执；无跨进程锁、脱敏启发式、时间分钟精度（[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md) 第 3 节、[ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)）。

### 主动触发

提醒与周期规则由调度器计算下一次触发并持久化到 `schedules.json`；外部订阅/环境输入被规范化为事件，再由 `AttentionGate` 决定是否打扰及如何进入 Router/早报。主动结果既可能回到会话/任务流，也可能经外推通道送达。主动触发必须可追溯，重复触发不得造成重复任务；外推失败不能被伪装成本地状态丢失。

### 进程重启与外部纠偏

任务、会话、账本、作业、审批与记忆等状态持久化到运行期目录/可配置后端。进程被 kill 或模型跑偏后，恢复路径要基于这些显式状态对账：任务未被错误标成成功，Job 未被假定已送达，恢复操作仍遵守幂等、归属与串行入口。`tasks.json` 保留 `interrupted` 项等待 `/retry` 或 `POST /retry`；会话与快照先写 `.tmp` 再 rename；Watchdog 只做独立的 continue/steer/abort 裁决，不成为与用户自然对话的第二个大脑。延迟审批额外由 `approvals.json`（pending deferred 票据）与 `deferred.json`（检查点）在启动时重建 `blocked` 任务、恢复已决定记录或按孤儿/离线过期失败关闭；恢复仍至少一次，`JobManager` 作业表不落盘、跨重启无法补投结果。Run Memory 每次现读盘、单文件原子写，重启与手改天然兼容，但无跨进程锁，`index.md` 在崩溃窗口可能短暂过期。

## 不变量与改动影响图

下表是改动前必须核对的稳定约束。具体实现可重构，但不能在无 ADR、无回归证据的情况下改变这些外部可见性质。

| 不变量 | 当前锚点 | 改动时必须守住的证据 |
| --- | --- | --- |
| **同会话串行、跨会话并行** | `router.ts::runTask` 是唯一执行入口；`deferredThreads`/`resumingThreads`/`resumingTasks` 保护 `blocked`/恢复中的同会话排队；稳定条款 [SERIAL-01～02](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract) | 新调度/回调不能绕过入口；等待审批的 `blocked` 任务与恢复中的任务不得让同会话并发，也不得阻塞其它会话；用时间线/并发回归证明无同会话重叠且不双开 Worker（`test/serial.test.ts`、`test/deferred-approval.test.ts`）。调度改动构建 `dist` 后加跑 `node scripts/batch-probe.mjs`。 |
| **事件幂等、归属明确、账本可追** | IntakeGate、EventBus、Inbox、任务/会话/消息 ID；稳定条款 [INTAKE-01～03](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract) | 重投不重复执行；规则命中与准入留凭据；不隐式猜测回复引用；被挤出账本显式 `gap` 且原文仍可按 ID 读取。 |
| **待处理事件可恢复、外推失败不即丢** | DurableEventInbox、DurableOutbox、CLI/`serve` 接线；审批结果事件 `approval_<ticketId>` 也经持久 Inbox；稳定条款 [EVENT-INBOX-01](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md#event-inbox-contract)、SPEC-0004 `OUTBOX-01`（[ADR-0008](../decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)） | 入队先落盘、批次成功才 done；重启只重放 pending；跨重启按 key 有界去重，同 key 重投不重复唤醒模型；审批事件不交给模型、纯审批批次不调模型，处理器缺失/抛错时保持 pending；外推按通道记录成功、只补发失败通道、免打扰期不发送；两者都不承诺 exactly-once、跨进程锁或第三方展示。 |
| **无授权不执行，审批不阻塞全局** | PermissionManager、ApprovalBroker、工具包装与审计；稳定条款 [PERM-01～03](../specs/SPEC-0005-clients-sync-and-tools.md#guardrail-contract)、`DEFER-01` | 每个工具入口都受控；allow/ask/deny 语义及会话级授权不因旁路失效；`serve` 下 Worker 的 ask 工具以 `defer()` 挂起、释放 Worker，审批结果经事件恢复，恢复前由 `checkResolved()` 复核 abort/策略/黑名单，`always` 写同一实例 `sessionAllow`、`allow` 仅本次；挂起/恢复期间其它会话与事件仍可推进；无审批通道、超时、任务取消、票据不匹配或服务关闭按拒绝处理，取消后迟到的 allow 不执行；CLI/调度层本地工具仍保持阻塞式 `request()` 契约。 |
| **延迟审批可跨 Run 恢复且不占 Worker** | `ApprovalBroker.defer`/`cancelDeferred`/`takeStartupExpired`/`closeAll({ keepDeferred })`、`DeferredCheckpointStore`、`Router.blockTaskOnDeferred`/`notifyApprovalResolved`/`resumeDeferredApproval`/`recoverDeferredApprovals`；`approvals.json`/`deferred.json`（[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)） | 挂起不执行工具、检查点保存失败/票据持久化失败/取消/超时/孤儿/参数不匹配/恢复失败都失败关闭且清理；重启后 pending 票据可决定、`decided` 记录可恢复、孤儿/离线过期按 deny 收尾；恢复同一任务/会话且已完成调用不重放；恢复为至少一次，`JobManager` 跨重启不恢复结果；restored 票据不重发 SSE `approval_requested`，仅 `/sync` 与 `GET /approvals` 可见（`test/deferred-approval.test.ts` 21 例、`test/deferred-liveness.test.ts` 1 例；假模型/临时目录/回环 HTTP，真实进程强杀与真机审批未验收）。 |
| **跨 Run 记忆可接续、有界且人类可读** | `RunMemoryStore`、`Router.resolveNotes`/`emit`/`emitReply`、`run_memory` 工具；`run-memory/` 四类 Markdown（[ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)、[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md) 第 3 节） | 每次 Run 现读盘并注入指令/索引/当前进度/最近已报告；非隐藏任务 `emit` 自动记进度、终态回复 `emitReply` 自动记已报告，写入失败不阻断任务/回复；同步原子写 0600、文件 ≤8 KiB、注入总预算 2800 字符、损坏先备份 `.corrupt`、读取失败降级不抛错；指令仅为模型指令层；无跨进程锁（last-writer-wins）、脱敏启发式、时间分钟精度、手改重写会规范化（`test/run-memory.test.ts` 42 例、`test/run-memory-wiring.test.ts` 2 例；临时目录/假模型，真实模型与真实环境未验收）。 |
| **预算限制思考与动手，不错误限制等待** | Router 的工具预算、Worker 步数、Job 超时、SSE/上下文窗口 | 限制外呼/长驻操作有明确归还；等待自己拥有的 Job 不无限消耗推理步数，也不接受别人的作业结果；超时、取消、断线都有确定终态和清理。 |
| **投机草稿隔离由程序强制** | `speculative.ts` 与规则元数据；稳定条款 [DRAFT-01](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract) | `speculative: true` 候选进入草稿区，`adopt_draft` 才转正（转正时补写历史并落盘）；`speculate()` 下发只读工具白名单（`SPECULATIVE_READONLY_TOOLS`）与「ask 立即拒绝」权限包装，成功收尾不进会话历史（内存与磁盘都不留），超期与容量淘汰中止仍在跑的关联任务；改动时须保持这些强制不被绕过的回归（`test/speculative.test.ts`）。 |
| **模型是能力提供者，不是授权或记忆所有者** | ModelHub/角色路由、prompt 组装、长期记忆存储 | 不因切主备模型改变权限/预算；密钥只在运行期；sentinel 输出与外部输入不被当作更高优先级指令；embedding 未配置时按设计使用本地兜底而不是偷偷外发。 |
| **双轨同步保持兼容** | `server.ts` SSE 与 `/sync`；稳定条款 [SYNC-01～02](../specs/SPEC-0005-clients-sync-and-tools.md#guardrail-contract) | 新状态与流式片段两条路径都能收敛；断线/反代缓冲后可从快照恢复；客户端变更须做真实构建与浏览器/模拟器验证。 |
| **状态隔离、可备份、不夸大事务性** | `state.ts`、`sessions.ts`、`tasks.ts`、`memory-store.ts`、`run-memory.ts`、`deferred-checkpoints.ts`、`approvals.ts`、[SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md) | 测试不碰真实用户目录；迁移/恢复有幂等与备份路径；`approvals.json`/`deferred.json`/`run-memory/` 均为单文件原子写与损坏备份，接受多文件非原子写入窗口（检查点与票据、数据文件与 `index.md` 无跨文件事务）；不把“有恢复机制”宣传为数据库级 ACID；无跨进程锁、多进程写同一状态目录为 last-writer-wins；不把个人数据或 Token 写入仓库与发布包。 |
| **云端不直接执行本机能力** | `node-bridge.ts`、`tools.ts` 的四项代理、`serve.ts`、`cli.ts` 的 `node` 子命令 | 云端只保留代理；真实执行经 Mac 出站 SSE，在本地真实权限与知识库沙箱内进行；离线立即失败不排队；不被认证/口令泄漏或绕过权限（[ADR-0006](../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)）。 |

## 已知缺口与未验收边界

以下是迁移前 `docs/ALIGNMENT.md`、`docs/ROADMAP.md`、`docs/IMPLEMENTATION.md` 与现行源码/测试核对后的已知边界；**不是功能承诺**。历史文档较早的条目（如“目标驱动未做”）可能已被后续阶段补齐，判断当前状态以源码、测试与现行 SPEC 为准。

1. **真实环境未验收**：P20 的真实 Docker 构建/启动/卷迁移/健康检查/SIGTERM/断电重启、真实 Cloudflare Named Tunnel、真实浏览器端到端；P21 的跨公网 Mac 节点、休眠唤醒、真实 `osascript` 日历/提醒；P22 的 Android 真机、完整分享/缓存分支与真实坐标点按；P23 的真实公网 ICS/RSS、真实 Bark/飞书/企微/Telegram 收件端、真实公网 SSRF/DNS rebinding；P19 的真实 embedding 供应商召回质量。证据边界见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)，待验证项见 [IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)、[IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)、[IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)。本轮新增的延迟审批与 Run Memory 同样只有离线/假模型/临时目录/回环 HTTP 证据：真实进程强杀或断电后的票据/检查点恢复、真实 5 分钟等待与真机跨网审批、真实长任务、真实 `JobManager` 跨重启恢复、真实模型遵守跨 Run 指令/避免重复告知、真实多进程并发写均未验收（[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)、[ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)）。
2. **语义规则仍有模型自评**：写了 `match` 的准入规则有机械判据，但只写 `instruction` 的规则仍由模型自评；`validateRules()` 只挡四种明显坏规则，不等于所有条件都能机械验证。准入策略表仍为全局一张，尚无按平台分别配置的准入表。
3. **投机执行与准入闸的落地边界**：投机侧的程序强制已落地——`speculate()` 下发只读工具白名单与「ask 立即拒绝」权限包装，成功结果不进会话历史（采用时补写并落盘），超期与容量淘汰会中止仍在跑的关联任务；残余边界是这套强制只在 `agentDefaults` 挂有 `registry`/`permissions` 时生效（未挂工具的纯文本 Worker 本就无工具可用），且验证基于假模型与临时目录。准入方面，`gate()` 的 `none` 拒绝、`mode` 的 `off`/`observe` 分流与投机分支都只在 `Router.post()` 路径生效（CLI/serve 默认 `config.router = "llm"` 走这条路径）；同步入口 `ingest()` 与 `planAndSubmit()` 虽调用 `gate()`，但无论强度是否为 `none` 都会建任务/规划提交，`planAndSubmit` 的 `none` 甚至不写 mandate（`createTask` 退回线程旧 mandate 或终端兜底）。CLI 与 serve 当前未传 `intake` 配置，默认策略（`auto`、无名单、无规则）是实际形态，定制策略仅经 `RouterOptions.intake`/`setIntake()` 注入。`Mandate` 只在任务对象与 `read_task` 返回中可见，CLI `/tasks` 与 HTTP `GET /tasks` 不输出它。详见 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 与 [SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)。
4. **尚未收口的可观测/账务项**：自评规则执行记录、Eval 超时与 `unavailable` 记账、按信道格式化渲染、turn 细粒度账目、端侧 daemon、历史/记忆迁入远端状态后端；见 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 与 [SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md)。
5. **明确不自动推导回复引用**：来源系统未提供 `meta.replyToMessageId` 时，不由时间线猜测“谁在回谁”；账本按显式来源 ID 记录并显式报 `gap`（[ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)）。
6. **安全预检不是绝对防护**：网络地址检查/输出过滤不等于完整 SSRF、DNS rebinding、提示注入或所有数据外泄的终结证明；权限审批与隔离仍是必要多层防线（[ADR-0007](../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)）。
7. **恢复不是事务**：多文件/状态后端写入存在非原子窗口；`tasks.json` 与 `sessions/` 先写 `.tmp` 再 rename，但不保证跨文件原子提交；状态后端只承载任务快照，不提供跨进程锁、查询或分布式事务（[ADR-0005](../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)）。`approvals.json`（pending deferred 票据）、`deferred.json`（检查点）与 `run-memory/` 下各 Markdown 文件同样只有单文件原子写与损坏备份：检查点与票据之间、数据文件与 `index.md` 之间、以及它们与 `tasks.json`/`sessions/`/`memory.db` 之间无跨文件事务，崩溃窗口可能产生“票据在而检查点缺”、索引短暂过期或任务/记忆处于不同步时点；多进程同时写同一状态目录是 last-writer-wins。
8. **本地优先不是生产平台**：当前为单机本地优先 SQLite、本机文件与远程 URL、单服务实例；没有证据支持生产多租户、分布式队列、高可用或通用下载鉴权。Docker/隧道/节点只改变部署与连接形态。
9. **客户端验收边界**：共享 Web/原生客户端的浏览器/模拟器验收是历史证据（[VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)），本轮迁移未重跑真实浏览器/真机；`375×812` 无横向溢出、原生弹窗禁用等仍是改动红线。
10. **与公开参考文章的对齐**：Fast Path/Slow Path、订阅直通但 Router 仍观测、批处理不增设窗口、唯一入口串行、replyTo 不猜等取舍由 [ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 与 [ADR-0004](../decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md) 沉淀；参考 Anthropic《Building always-on agents》的 Event Inbox/Outbox 原语引入持久 Run Inbox 与主动外推 Outbox 的取舍见 [ADR-0008](../decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)。文章的 deferred tool call（结束 Run、保存检查点、审批答复事件恢复同一 Session）与 memory 文件原语（每 run 指令、任务进度、已报告清单）已分别按 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 与 [ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md) 落地；`serve` 下 Worker 的 ask 工具走延迟审批，CLI/调度层本地工具仍走阻塞审批，Run Memory 为四类 Markdown 文件并每轮注入。原逐条对照表的结论已并入这些记录与本节，原 `docs/ALIGNMENT.md` 删除。旧文档把投机任务描述为“只读规则才可预执行”，**以当前源码为准**：只读约束已由程序强制（只读工具白名单 + ask 立即拒绝 + 历史隔离 + 超期/淘汰中止），见本节第 3 条。
11. **Always-on 原语已落地，但仍有明确残余边界**：持久 Run Inbox/Outbox 已落地（[ADR-0008](../decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)），deferred tool call 的「挂起成持久票据 → 保存 ReAct 检查点 → 结束 Run/释放 Worker → 审批结果经持久事件恢复同一任务/会话」已落地（[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)），Run Memory 的 `instructions.md`/`reported.md`/`progress/<thread>.md`/`index.md` 已落地（[ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)）。仍不承诺或未验收的边界包括：① Inbox/Deferred 均为**至少一次**，批次/恢复崩溃或 `pendingCalls` 已执行但检查点未清时可能重复派活、重复工具副作用，无恰好一次；② `JobManager` 仍是内存态，跨进程重启后延迟审批恢复的 `myJobs` 结果无法补投；③ 全部本地文件无跨进程锁，同一状态目录多进程写为 last-writer-wins，不提供分布式协调；④ 延迟审批只在 `serve` 的 Worker 主审批路径启用，CLI 交互审批与调度层本地工具仍阻塞，`--deny-ask` 拒绝；⑤ restored pending 票据不重发 SSE `approval_requested`/通知，只经 `/sync` 与 `GET /approvals` 发现；`keepDeferred` 仅覆盖 `serve` 正常关闭，强杀/断电窗口仍可能留下“票据在而检查点缺”或反之的孤儿，按 3.1/`DEFER-01` 的失败关闭处理；⑥ Run Memory 无跨进程锁、写入 best-effort（失败被吞只记 `lastError`）、脱敏仅为启发式、时间只到分钟、手改重写会丢弃未识别内容、指令只是模型指令层不保证遵守、`reported.md` 不是已读回执，索引在崩溃窗口可能短暂过期；⑦ 真实进程强杀/断电、真实长任务、真实 5 分钟等待与真机跨网审批、真实模型遵守跨 Run 指令/避免重复告知、真实多进程并发写均未验收。它们的契约与验证边界分别见 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md) 3.1、[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md) 第 3 节、[SPEC-0004](../specs/SPEC-0004-proactive-butler-and-external-integrations.md)、[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md) `DEFER-01` 与三份 ADR。

## 验证矩阵

| 验证对象 | 最低证据要求 | 不能由什么替代 |
| --- | --- | --- |
| 常规源码/行为 | `pnpm typecheck`、`pnpm test`；另跑与改动直接相关的定向回归，报告实际通过/失败/跳过数量 | 只读源码、历史 README 中的通过数字或只跑一个文件就称全量通过 |
| 调度/批处理/并发 | 除常规基线外按仓库既有要求运行 `node scripts/batch-probe.mjs`，并检查会话时间线与等待状态 | 单元测试通过就推断真实模型下不会抢跑或死锁；历史 BATCH 数字视为历史证据（[VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)） |
| 持久收件箱/Outbox/阻塞审批取消 | 临时目录 + 假模型/回环 HTTP + 损坏文件/中止信号注入，核对落盘状态、重放与迟到 allow；`pnpm typecheck`、全量 `pnpm test` | 单测/回环通过不等于真实进程强杀/断电恢复、真实第三方收件端送达或真机跨网审批；文件型队列无跨进程锁 |
| 延迟审批/检查点恢复 | 临时目录 + 假模型/回环 HTTP + 注入短超时/时钟 + 损坏文件注入；核对待批票据与检查点落盘、跨重启恢复同一任务、取消/超时/孤儿/参数不匹配失败关闭、同会话串行与恢复不阻塞 RouterSession；`test/deferred-approval.test.ts` 21 例、`test/deferred-liveness.test.ts` 1 例；`pnpm typecheck`、全量 `pnpm test` | 假模型/回环通过不等于真实进程强杀/断电恢复、真实 5 分钟等待与真机跨网审批、真实长任务、真实 `JobManager` 跨重启恢复或恰好一次；恢复至少一次、无跨进程锁，restored 票据不重发 SSE `approval_requested` |
| 跨 Run 记忆文件层 | 临时目录 + 假模型/假 LLM + 注入权限；核对四类 Markdown 格式/权限/原子写/损坏备份/上限与预算/注入顺序/自动记录与 `run_memory` 权限拒绝；`test/run-memory.test.ts` 42 例（含 1 例按平台条件跳过）、`test/run-memory-wiring.test.ts` 2 例；`pnpm typecheck`、全量 `pnpm test` | 不证明真实模型遵守指令/避免重复告知、真实多进程并发写、真实 `~/.pocketagent`/崩溃断电/磁盘满、Windows 权限或所有脱敏形态；无跨进程锁、指令非程序护栏 |
| 共享 Web/原生客户端 | 重编受影响端，在真实浏览器/模拟器按改动范围做端到端验证与窄屏检查；发布包扫描无敏感信息 | `tsc`、构建成功、仅静态 HTML 或只看桌面宽屏 |
| 治理文档/规格工具 | `pnpm spec:test`（零依赖隔离回归）、`pnpm spec:index` 可重现、`pnpm spec:check` 通过、`git diff --check`；独立验收结果按运行批次写进 VER | 手写 `INDEX.md`、模板存在、或把旧报告当作本次实跑 |
| P20 隧道/Docker 部署 | 真实部署环境验证与备份/恢复演练，见 [SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md) 与 [IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md) | 离线单测、类型检查、静态文件或 `/health` 免鉴权响应 |
| P21 端云协同 | 真实跨网/端云环境的鉴权、重连、超时与工具执行验收 | 回环自动化、注入连接或错误类型单元测试 |
| P23 外部订阅与主动外推 | 真实来源解析与各通知渠道实际送达证据、凭证脱敏与故障观察 | ICS/RSS/Webhook 测试注入/回环；本地生成草稿不等于已外送 |
| P22 Android 分享/缓存 | 真机 Gradle 构建、系统分享与缓存失效路径、真实坐标点按 | 模拟器/四视口浏览器回归或调试副本证据（[IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)） |

## 扩展时从哪里下手

- **新增工具/技能/MCP 能力：** 沿用注册与描述方式，明确输入输出和副作用级别；接入现有权限判定与审批，考虑输出大小、网络/文件边界及失败行为。至少补正向、拒绝/审批与超时回归，再更新蓝图相关边界（若改变安全模型，先写 ADR）。
- **新增主动来源、通知渠道或调度规则：** 先区分“产生事件”“准入决策”“任务执行”“送达用户”四层；复用幂等与调度持久化，不在渠道里直接跑工具或偷偷绕过 Router。真实第三方可达性必须用对应环境证据标注。
- **新增模型提供方或角色：** 接入 ModelHub 的配置/角色路由与 fallback 规则，不把厂商/密钥硬编码进业务模块；记录能力差异、失败转移与数据出境影响；`embedding` 未配置时返回 `null` 走本地哈希兜底，不回退到聊天模型。
- **修改 Worker/Job/等待/恢复：** 先画清状态归属、取消传播与重入路径，核对 `runTask`、Job 归属、步数预算与回复汇聚；以确定性时间线或注入时钟验证，避免依赖真实等待碰运气。
- **修改客户端：** 保持共享 UI 与原生薄壳的接口一致，同时消费 SSE 与 `/sync`；遵守无原生对话控件、无裸选择器、`375×812` 无横向溢出等 UI 红线，并遵守各阶段真实构建/设备验收要求。
- **修改权限/审批/端云或外部出站：** 先核对权限默认值、无审批通道的失败关闭、密钥存储与脱敏、节点本地沙箱和出站预检边界；相关变化通常需要 ADR 与真实环境验证计划。
- **演进规格体系本身：** 保持内核轻量、源记录可离线读写、生成物可重现。新增校验规则先用正反例证明有效；需要站点/索引服务/更多流程时，先评估成本与失效模式并写 ADR，不让工具替代内容质量。

**应触发 ADR 的典型变化：** 新增或移除生产依赖/基础设施；改变服务间/端云职责或数据所有权；改变同会话并发模型、事件幂等/回复归属语义；削弱或重排权限、审批、沙箱、网络/输出检查；改变持久化、备份、同步协议或其兼容承诺；大规模调整规格/发布流程本身。局部修复、补测试、文案与不改变契约的重构通常只需对应 INC/VER 与实际验证，不要制造空洞决策。

## 验证入口与维护

- 验证按对应记录的版本、环境与范围阅读：[VER-0005](../issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md) 记录本轮工作流优化、校验器跨 Node 版本回归及核心条款/批处理复核；[VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md) 是五类记录迁移时的全量离线基线；[VER-0001](../issues/verifications/VER-0001-spec-anchored-governance-baseline.md)、[VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)（含追加勘误）与 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md) 为历史记录。它们不证明真实浏览器/真机、真实供应商或生产全面通过。
- 已观察缺陷及有界关闭条件：[INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) 记录单进程同会话重叠的根因、修复提交锚点、有界关闭条件及范围外残余边界。
- 未验收与待演进项：[IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)（状态后端延伸）、[IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)（P20/P21 真实环境）、[IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)（真实外部集成与出站安全）、[IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)（Android 真机与 P22 分支）、[IDEA-0005](../issues/ideas/IDEA-0005-agent-runtime-hardening-and-evolution.md)（Agent 运行时隔离加固、常驻治理与上下文扩展推演）都是 `inbox`，不是已承诺或已实现。
- 维护方式：只有模块职责、数据流、执行/审批/存储边界变化时才更新本图；逐条契约演进与记录选择规则统一见 [工程上下文指南](../README.md)。
