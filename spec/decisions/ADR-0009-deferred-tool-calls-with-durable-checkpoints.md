---
id: ADR-0009
type: adr
title: 用持久检查点与审批事件实现延迟工具调用
status: accepted
date: 2026-12-29
summary: 让 Worker 的 ask 级工具挂起为持久 deferred 票据并保存 ReAct 检查点，结束本轮 Run 释放 Worker；审批结果经 ApprovalBroker 事件回到持久 Inbox，由 Router 确定性恢复同一任务/会话。恢复为至少一次，不承诺恰好一次、跨重启保留 JobManager 或跨进程锁。
related: [SPEC-0001, SPEC-0002, SPEC-0005, ADR-0004, ADR-0008, ADR-0010]
---

# ADR-0009：用持久检查点与审批事件实现延迟工具调用

> 本决定参考 Anthropic 文章《Building always-on agents》的 deferred tool call / 持久 Event Inbox 原语，结合 PocketAgent 的本地优先、单进程与零新增依赖约束，由本轮实现与验证沉淀，不是历史评审记录；日期取决定落地日。文章只是架构参照，不构成外部规范或验收证据。

## 背景、驱动因素与边界

在 [ADR-0008](ADR-0008-durable-run-inbox-and-outbox-at-least-once.md) 之后，常驻运行时的持久 Event Inbox / Outbox 已落地，但 `serve` 下 Worker 的 `ask` 级工具仍然走 `ApprovalBroker.request()` 的阻塞路径：调用方得到一个 Promise 并一直等到用户作答。后果是：

1. **一次审批占住一个 Worker。** Worker 池只有 3 个；三张未决票据就能把池占满，其它会话的任务只能排队，违背“审批等待期间其它会话仍可推进”的 always-on 目标。
2. **Run 没有在等待点结束。** 等待期间 Worker 的 ReAct 消息、步数与未执行并行调用都悬在内存里；进程重启后票据、当前调用与已完成调用之间的关系全部消失，任务只能按失败或 `interrupted` 处理。
3. **审批结果没有进入持久事件流。** 阻塞式 Promise 兑现只发生在当前进程内，无法复用 ADR-0008 已建立的 `RouterSession` 持久 Inbox 与确定性处理路径。

目标形态来自文章原语：`ask` 级工具命中时保存一份 ReAct 检查点 → 结束本轮 Run → 释放 Worker → 用户答复（允许/拒绝/超时/取消）作为事件回到持久 Inbox → 按票据找到检查点，确定性恢复同一个任务与会话继续执行。

已经成立、本决定不改变或只做扩充的边界：

- **权限闸门不削弱。** 工具仍先过 `PermissionManager` 的三态、危险命令黑名单、路径沙箱与 `audit.jsonl`；无审批通道、拒绝、超时、取消、服务关闭一律失败关闭。恢复执行前还必须重新复核（见决定第 6 条），不能凭检查点直接执行。
- **阻塞式审批契约保留。** CLI 交互审批仍由终端 `readline` 钩子当场作答；`ApprovalBroker.request()` 返回 Promise 的阻塞语义对旧调用点与既有 `client-p12` 等用例保持不变；`serve` 下 Router 调度层自己调用的本地工具没有 ReAct 检查点可保存，仍强制走 `blockingApproval`（`request()`）的阻塞审批。
- **单机单进程、本地文件优先。** 不引入外部队列、数据库服务、分布式锁或新运行时依赖；仍只依赖 `zod` 与 Node 内置模块。
- **审批事件不是模型内容。** `approval_decision` 事件只用于确定性恢复，不进模型批次、不写会话主干、不触发 `onUserExchange`。
- **JobManager 仍是内存态。** 同一进程内恢复可重新挂接已结束未消费与仍在跑的后台作业；跨进程重启后作业表丢失，检查点里的 `myJobs` 无法恢复出结果（见残余风险）。
- **恢复语义是至少一次。** 不承诺 exactly-once、跨进程锁或强杀/断电后的文件系统保证。

## 备选方案及取舍

### 备选 A：继续阻塞 Worker

实现与既有行为完全一致，改动最小；但三张未决票据占满 Worker 池、等待期间 ReAct 状态只在内存、重启即丢。个人助理的审批可能跨越用户离开、换端或重启，不能把“Worker 被挂住”当作默认。保留为 CLI 交互审批、Router 本地工具与 `--deny-ask` 的阻塞/拒绝路径，不作为 `serve` Worker 的默认。

### 备选 B：仅做内存 deferred，不持久票据与检查点

可以复用 `ApprovalBroker` 的事件与 `Router` 状态实现进程内“挂起 → 释放 → 恢复”，成本低于文件持久化；但 `serve` 重启/崩溃后未决审批与检查点全部消失，无法做到“用户离线批准后恢复同一任务”，也无法在重启后让票据仍可决定。作为未注入持久存储时的回退形态保留（`Router` 不传 `deferredApprovals` 时退回纯内存 `DeferredCheckpointStore`；`ApprovalBroker` 不传 `persistPath` 时不落盘），不作为 `serve` 默认。

### 备选 C：引入外部工作流/任务队列或数据库表

外部队列（Redis、Temporal 等）或为检查点新增 SQLite 表能提供更成熟的持久化/调度，但违背本地优先、零常驻基础设施与极简依赖；单进程个人助理的并发与状态量也不需要分布式编排。更关键的是外部队列不能自动给出“工具副作用恰好一次”或“跨进程审批去重”，仍要显式边界说明。淘汰。

### 备选 D：持久检查点 + 持久票据 + 审批事件回持久 Inbox + Router 协调恢复（选中）

- 挂起时只保存“待审批/已审批但尚未恢复”的状态，不保存长期放行凭据；
- 审批结果经既有 `ApprovalBroker` 的 `resolved` 事件回到 `Router`，在 `llm` 形态下复用 `DurableEventInbox` 与 `RouterSession` 的确定性处理，在 `program` 形态直接恢复；
- 恢复仍经过唯一执行入口 `runTask` 与 Worker 池，同会话串行、跨会话并行；
- 不新增运行时依赖，文件格式与损坏备份风格与 `event-inbox` / `outbox` 一致。

## 决定

1. **挂起成 deferred 票据，不占 Worker。** `serve` 为 `PermissionManager` 注入主审批钩子 `(req, ctx) => approvals.defer(req, ctx)`；Worker 的 `ask` 级工具经 `check()` 得到 `{ decision: "deny", deferred: { ticketId } }`——本次不执行、不写 `sessionAllow`、审计记录 `deferred: true` 与票据 id。`executeToolCall()` 发出 `phase: "deferred"` 的 `ToolEvent` 并抛出专用 `DeferredToolCallError`（不会被普通工具失败的 catch 吞掉）；`runAgent` 捕获后附上完整 `DeferredResumeState`（截止挂起时刻的 messages、从被挂起调用开始的 `pendingCalls`、`approval` 占位 `deny`、`interim`、`steps`、`iterations`、`attempts`、`myJobs`、`pollOnly`）。`Router.runTaskExclusive()` 捕获该错误后保存检查点、把任务置为 `blocked` 并维护 `waitingFor`，Worker 与 `threadBusy` 在 `finally` 中释放；本次 Run 不走 `handOffJobs`、`settleGroup`、草稿收尾或 `notifyRouter`，避免把“等待审批”误报成任务完成或失败。
2. **票据持久化。** `ApprovalBroker.defer()` 登记 `deferred: true` 的 pending 票据（`taskId`/`threadId` 归属、`expiresAt`），只把 pending 的 deferred 票据原子写入 `approvals.json`（0600，同目录 tmp + fsync + rename；损坏文件按空启动并记 `loadWarning`，下次写入前备份 `.corrupt`），并挂超时/中止监听。blocking 票据不落盘。`decide()` 对 restored 票据（无内存等待者）同样生效；超时、`cancelDeferred()` 或任务中止信号让票据进入 `expired`/`deny` 并带 `closedBy`（`timeout`/`cancelled`），迟到 decide 返回 `null`（HTTP 404）。`closeAll({ keepDeferred: true })` 在 `serve` 优雅关闭时只清本进程定时器/监听、保留 pending 与磁盘记录；默认 `closeAll()`（旧脚本/测试）把 deferred 也按 `expired`/`deny`/`shutdown` 结算。启动加载时离线期间已过期的票据不落盘，进入 `takeStartupExpired()` 队列，由 `serve` 交给 Router 按 `timeout/deny` 收尾。
3. **检查点存储。** 新增 `src/deferred-checkpoints.ts` 的 `DeferredCheckpointStore`：文件 `deferred.json`（`{ version: 1, records: [...] }`，也接受裸数组），每条记录含 `ticketId`、`tool`、`summary`、`args`、`argsHash`、`callId`、`task` 快照、`resume`、`status`（`pending`/`decided`）、`decision`/`closedBy`/`decidedAt`、`createdAt`/`updatedAt`。`argsHash` 用键排序的规范序列化（`stableStringify`）做 SHA-256，用于校验“票据只对原调用/原参数生效”。`save()` 必须落盘成功，否则回滚内存并抛错——存不下检查点就不让任务进入 `blocked`；`update()`/`remove()` 为 best-effort，失败记 `lastPersistError`，已 `blocked` 的任务不因磁盘抖动丢弃用户刚作出的决定。默认最多 100 条，超限优先淘汰最旧的已决定记录，再淘汰最旧的 pending（保守上限）。落盘与损坏备份约定同 `approvals.json`。
4. **审批结果回到 Router。** `serve` 订阅 `ApprovalBroker.onEvent`，把 `resolved` 且 `deferred` 的票据交给 `Router.notifyApprovalResolved(ticket)`。Router 以 `ticketId` 找检查点：不存在时若任务仍在跑且未被取消，把整张票据暂存到有界 `earlyApprovalResolutions`（上限 100），等检查点保存后补通知；已 `decided` 的检查点幂等返回；`tool` 或 `argsHash` 不匹配时按 `deny` 处理并记 `closedBy: "invalid"`。匹配后把检查点更新为 `decided`，再分发：`llm` 形态构造 `source: "callback"`、`meta.kind: "approval_decision"`、`triggerId: "approval_<ticketId>"`、带 `ticketId`/`taskId`/`decision`/`closedBy` 的事件，经 `RouterSession.offer()` 进入（注入 `eventInbox` 时先落盘的）待处理队列；`program` 形态直接调用 `resumeDeferredApproval()`。`approvalReasonFor()` 把 `timeout`/`cancelled`/`shutdown`/`invalid`/`orphan` 转成给模型与审计的拒绝原因，用户拒绝保持“用户拒绝执行该操作”。
5. **审批事件确定性处理。** `RouterSession` 新增 `isApprovalDecisionEvent()` 与 `onApprovalDecision` 依赖：`runBatch` 先逐条 `await onApprovalDecision(event)`，纯审批批次不调用模型、不写会话主干、不触发 `onUserExchange`，只标 done 并触发 `onTurn`；混合批次只把普通事件交给模型，成功后整批（含审批事件）一起 `markDone`；未配置处理器时抛错使批次保持 pending，避免静默丢掉审批结果。Router 注入的处理器只负责把恢复排进调度器并立即返回（不等待整个恢复 Run 结束），否则一条长任务会再次堵住 `RouterSession` 的全局事件队列；审批事件完成排程后即可标 done，崩溃后的重放由已持久化的 `decided` 检查点与持久 Inbox 的 pending `approval_<ticketId>` 事件共同兜底（`startRecoveryFromRecord`：Inbox 已 done 则直接恢复，pending 则 `replayPending()`，否则重新 `offer`）。`program` 形态不创建常驻会话，直接恢复。
6. **恢复执行前的权限复核。** 审批结果从检查点/事件回来不等于凭旧结果直接执行：`PermissionManager.checkResolved(req, answer, ctx, reason)` 在真正执行前重新过闸——任务已中止 → 拒绝；策略已改为 `deny` → 拒绝；`run_shell` 危险命令黑名单命中 → 拒绝（即使审批端点了允许）；`always` 把工具名加入**同一 `PermissionManager` 实例**的 `sessionAllow`；`allow` 仅本次生效、不写 `sessionAllow`；`deny` 返回可回灌模型的原因。`check()` 收到 deferred 时永远不会写入 `sessionAllow`。CLI 交互审批与此前的阻塞式 `request()` 不在恢复路径内。
7. **恢复同一个任务/会话。** `Router.resumeDeferredApproval(ticketId, decision?)` 公开且幂等：检查点不存在（已恢复/已清理/未知票据）→ no-op；任务被本人叫停或已结束 → 清理残留记录后 no-op；任务已在运行/排队或已有恢复在跑 → 不重复启动。恢复时复用原 `blocked` 任务；跨重启则从 `record.task` 快照重建同一个 `id`/`threadId`/`goal`/`modelTier` 等（删去旧 `workerId`，恢复该 thread 历史，并从 `interrupted` 待重跑列表移除同 id，避免 `/retry` 再建一份）。恢复 Run 的 `RunOptions` 以当前 `agentDefaults` 为底并叠加检查点里的 `resume` 状态，`scopeFor(threadId)` 现算；不重放原 `submit()` 的 per-task 回调/参数，不重新拼 system/history/goal/notes（检查点 `messages` 已是挂起时刻的完整上下文）。任务先置 `queued`、`emit`、更新思考态文案（拒绝路径为“审批未通过，正在收尾任务…”，允许路径为“正在恢复执行任务…”），再经 `pump()` 走唯一执行入口 `runTask`；抢不到 Worker 时留在 `queued` 等释放。`resumeDeferredApproval()` 返回的 Promise 在本次恢复 Run 结束（done/failed/再次 `blocked`）后兑现。
8. **恢复后的 ReAct 语义。** 恢复时按序执行 `pendingCalls`：第一个（被挂起的调用）用审批结果走 `checkResolved`；其余并行调用正常走权限闸门，可能再次 defer 生成新票据/新检查点（`blockTaskOnDeferred` 会移除同任务/同会话的旧检查点，避免旧记录成为另一个恢复入口）。已完成的前序调用不在 `pendingCalls` 中，不会重复执行；被挂起调用不计入 `attempts` 的重复次数，后续调用照常计数。被挂起那一轮的步数在非 `pollOnly` 时补记一次。`myJobs` 中的后台作业：同进程恢复时，已结束未消费的作业结果补投，仍在跑的重新挂 `onSettled`/等待；跨进程重启后 `JobManager` 内存丢失，不存在的作业直接跳过，结果无法补投。
9. **同会话串行、跨会话并行。** 任务 `blocked` 已结束本轮 Run、不在 `threadBusy` 中，因此串行保护另设 `deferredThreads`（thread → 票据）与 `resumingThreads`/`resumingTasks`：`pump()` 跳过等待审批或正在恢复的会话（只放行恢复任务自身），同会话排队的任务与 Fast Path 新事件继续排队；`hasActiveTask`、`hasActiveTaskForUiThread`、`countActiveThreads`、`listThreads`、`isBusy()` 均把 `blocked` 计入活跃；`steerTask()` 允许对 `blocked` 任务排后续任务；等待审批期间不覆盖“等待授权”的思考态提示。`abortTask()` 对 `blocked`（以及已决定恢复但仍在 `queued` 的任务）走 `cancelBlockedTask()`：先清检查点/`deferredThreads` 与恢复标记，再撤销票据，使迟到审批无法恢复已取消任务；删除会话、重命名会话分别清理/迁移检查点与 thread 标记。其它会话的 Worker 与 `RouterSession` 事件处理不受等待审批或恢复中的长任务阻塞（审批事件只做排程，不等待恢复 Run）。
10. **启动恢复与失败关闭。** `serve` 启动顺序：加载票据/检查点 → 注册 `resolved` 监听 → 启动 HTTP/SSE → `resumePendingEvents()` → 处理 `takeStartupExpired()` 过期票据（按 deny 通知 Router）→ `recoverDeferredApprovals({ pendingTicketIds: approvals.listPending().map(...) })`。恢复流程按任务只信最新一条检查点，清掉被新检查点取代的旧记录；仍 pending 的票据重建 `blocked` 任务、`waitingFor`、思考态并等待答复；`decided` 未恢复的走持久 Inbox 事件或直接恢复；找不到 pending 票据的孤儿记录按 `deny`/`closedBy: "orphan"` 恢复收尾，工具不执行、任务不永久 `blocked`；已取消/已结束任务的残留记录清理。失败关闭路径：票据持久化失败则 `defer()` 回滚并抛错（任务失败而非假装在等审批）；检查点保存失败则任务 `failed` 并撤销票据；取消恰落在 defer 返回与检查点保存之间时清理检查点/票据并把任务置 `failed`；恢复 Run 失败则任务 `failed`、检查点与 blocked 标记清理、同会话后续任务可继续；账单与检查点不匹配、孤儿、超时、取消、关闭都按 `deny` 收尾且不执行被挂起调用。
11. **可见性与双轨。** `Task.waitingFor` 是瞬态展示字段（不写入 `tasks.json`），`/sync` 与 `GET /tasks` 在存在时输出；`deriveStage()` 对 `blocked` 返回 `stage: "waiting_approval"`、`label: "待授权"`、`needsPerson: true`、`waitingFor` 取任务字段或“等待你确认工具调用”。`/sync.pendingApprovals` 与 `GET /approvals` 可见 restored pending 票据；**restored 票据不重发 SSE `approval_requested` 与 `/notifications` 的 `approval` 推送**（加载过程不触发 `requested` 事件），只在用户决定/超时/取消后照常广播 `approval_resolved`，客户端需靠 `/sync` 或 `GET /approvals` 发现重启后仍待批的票据。
12. **作用范围。** `serve` 是唯一把主审批钩子接到 `defer()` 的默认入口；CLI 仍是终端交互阻塞审批；`RouterSession` 调度层的本地工具显式传 `approvalMode: "blocking"`，没有检查点时若仍收到 deferred 结果则回给模型“需要用户授权，请派给 Worker”。未注入 `deferredApprovals` 的嵌入调用退回纯内存检查点，不跨重启；未订阅 `resolved` 事件或不调用 `recoverDeferredApprovals()` 的嵌入方不会自动恢复。`--deny-ask` 下主钩子与 `blockingApproval` 都直接返回 `deny`。

## 后果

### 正面与获得的能力

- `ask` 工具等待不再占住 Worker：任务转 `blocked` 后 Worker 立即服务其它会话，三张未决票据不会把池占满；审批等待期间 `RouterSession` 仍能处理其它会话事件（`test/deferred-liveness.test.ts` 覆盖恢复中长任务与其它会话并行）。
- 检查点、票据、审批事件与持久 Inbox 使 `serve` 正常重启后仍能看到待批票据、批准后恢复同一任务/会话，工具在测试路径中恰好执行一次；离线过期、取消、孤儿与参数不匹配都按失败关闭收尾。
- 审批事件不进入模型上下文与会话主干；审批只对原工具/原参数生效；恢复前重新过权限策略、危险命令黑名单与中止闸门；`always`/`allow` 语义与旧阻塞路径一致但不会在挂起时误写 `sessionAllow`。
- 旧阻塞式 `request()`/`closeAll()`、CLI 终端审批与 `client-p12` 用例保持兼容；`--deny-ask` 无审批通道语义不变；不新增运行时依赖。

### 负面、成本与残余风险

- **至少一次而非恰好一次。** 恢复 Run 中已执行挂起调用/后续调用，但在检查点删除或审批事件标 done 前崩溃，重启恢复可能再次执行 `pendingCalls`，产生重复工具副作用；`decided` 检查点重放同样可能重跑。没有幂等工具协议、去重账本或 exactly-once 声明。
- **JobManager 跨重启丢失。** 检查点只保存 `myJobs` id；跨进程重启后作业表为空，运行中/已结束未消费的后台作业结果无法补投，恢复任务可能在没有这些结果的情况下收尾。同进程恢复才能补投；30 分钟收尾期上限、进程退出不主动 `dispose()` 等既有限制不变。
- **恢复不是原 Run 的逐字重放。** 恢复使用当前 `agentDefaults`、当前 `PermissionManager` 实例与当前 `scopeFor(threadId)`，不保留原 `submit()` 的 per-task 选项/回调；工具集、模型配置或策略可能在等待期间变化。`sessionAllow` 仍是内存态：重启前的 `always` 不延续，restored 票据上的 `always` 只写当前实例；`allow` 仅本次。`notes` 不在恢复时重新解析（模型上下文来自检查点；Run Memory 等新信息不会在本轮重新注入）。
- **重启后的审批不推送。** restored 票据只在 `/sync.pendingApprovals` 与 `GET /approvals` 可见，不重发 SSE `approval_requested`/通知；只依赖推送的客户端在重启后可能晚发现待批票据。`waitingFor` 不落盘，重启重建后才由 `recoverDeferredApprovals()` 补写。
- **强杀/断电窗口与孤儿。** `FileTaskStore` 只保留 `queued`/`running`/`interrupted`，`blocked` 任务不在 `tasks.json`（`waitingFor` 也是瞬态字段），跨重启的恢复完全依赖 `deferred.json` 的任务快照；若检查点文件损坏/被淘汰而票据仍在，任务无法重建。票据已落盘但检查点尚未落盘时崩溃：重启后票据仍 pending，但决定/超时后因无检查点被忽略，任务只能按 `interrupted` 处理或人工重试；检查点存在而票据不存在时按 `orphan` deny 收尾。`update()`/`remove()` 落盘失败只记 `lastPersistError`，崩溃后可能看到旧的 pending/decided 状态；`closeAll({ keepDeferred: true })` 只覆盖正常关闭路径，硬杀不会执行它。启动恢复不等待恢复 Run 完成，多个待恢复任务会排队等 Worker。
- **有界保留与并发。** 检查点默认最多 100 条，极端情况下 pending 也会被淘汰而失去恢复入口；票据/检查点无跨进程锁，同一状态目录被多个进程同时写是 last-writer-wins，可能互相覆盖；`approvals.json`/`deferred.json` 为 0600 但不是加密，检查点含完整工具参数与模型消息，敏感内容仍受状态目录权限保护。
- **`blocked` 的代价。** 等待审批的任务计入活跃会话数、`listThreads()` 与 `isBusy()`，持续未决会占着 `maxActiveThreads` 名额并让 UI 保持等待态；默认票据 5 分钟超时后会自动失败关闭，但自定义长超时或跨重启保留会让等待更久。`deny` 恢复仍会调用一次模型让任务正常收尾（会消耗 Worker 与模型调用），模型是否按拒绝原因收尾不被程序保证。
- **假模型/临时目录证据的边界。** 见下文“证据与验证边界”；真实进程强杀、断电、真实手机/桌面跨网审批、真实长任务与真实 `JobManager` 跨重启恢复均未验收。

## 落地状态、迁移与复审触发条件

已落地：`src/deferred-checkpoints.ts`；`src/approvals.ts`（`defer`/`cancelDeferred`/`takeStartupExpired`/`closeAll({ keepDeferred })`/`persistPath` 与损坏备份）；`src/permissions.ts`（`approvalMode`、`ApprovalDecision` 的 deferred、`check` 挂起分支、`checkResolved`）；`src/agent.ts`（`DeferredToolCallError`、`DeferredResumeState`、`resume`、`deferred` phase）；`src/worker.ts`（`RunOptions.resume`）；`src/router.ts`（`blockTaskOnDeferred`、`notifyApprovalResolved`、`resumeDeferredApproval`、`recoverDeferredApprovals`、`cancelBlockedTask`、`cleanupDeferredRecord`、`deferredThreads`/`resumingThreads`、`approvalReasonFor`）；`src/router-session.ts`（`isApprovalDecisionEvent`、`onApprovalDecision`、`runBatch` 确定性处理）；`src/serve.ts`（票据/检查点持久化、`defer` 接线、`blockingApproval`、启动恢复、`keepDeferred` 关闭）；`src/stage.ts`（`waiting_approval`）；`src/types.ts`（`waitingFor`）；`src/server.ts`（`/sync`、`/tasks` 输出 `waitingFor`）。

无存量状态迁移：`approvals.json`/`deferred.json` 不存在视为空；损坏文件按空启动并在下次写入前备份 `.corrupt`；旧状态目录无需转换。回滚到阻塞审批并停止注入票据/检查点时，新文件被忽略，任务不会自动恢复（进程重启后按既有 `interrupted` 边界处理），可手工清理 `approvals.json`/`deferred.json`；旧阻塞路径与测试保持兼容。

复审触发条件：需要 exactly-once/幂等工具或跨进程协调时；需要 JobManager 跨重启补投、或出现恢复后丢作业结果的事故时；需要重启后向客户端推送待批票据时；需要保留原 `submit()` 选项/回调或重新注入最新 Run Memory 时；真实长任务/真实跨重启/真机审批验收暴露与假模型不同的行为时；检查点保留上限、超时或 `blocked` 占位影响用户体验时。

## 证据与验证边界

- 源码锚点：`src/deferred-checkpoints.ts`、`src/approvals.ts`、`src/permissions.ts`、`src/agent.ts`、`src/worker.ts`、`src/router.ts`、`src/router-session.ts`、`src/serve.ts`、`src/stage.ts`、`src/types.ts`、`src/server.ts`（符号见上）。
- 回归：`test/deferred-approval.test.ts`（21 例）覆盖挂起不占 Worker、llm 模式经持久 Inbox 恢复、always/deny、并行工具调用、超时/取消、跨重启未决票据/离线过期/已决定未恢复/孤儿检查点、旧 `request()` 与 `closeAll` 语义、`check`/`checkResolved` 复核、同会话串行/跨会话并行、损坏备份、参数不匹配、同步早到审批、后台作业跨 defer、恢复后再次 defer、恢复失败；`test/deferred-liveness.test.ts`（1 例）覆盖审批事件排程后释放 `RouterSession`、恢复中的长任务不阻塞其它会话事件。均为临时目录、假 LLM、注入时钟/短超时与回环 HTTP，不触碰真实 `~/.pocketagent`。
- 本轮集成验证记录（2026-12-29，集成人实跑，本 ADR 作者未独立重跑产品测试）：`pnpm typecheck` 退出 0；`pnpm test` 45 文件、498 通过 / 2 跳过；`pnpm build:core` 退出 0；`node scripts/batch-probe.mjs` 退出 0（假模型探针）。
- 未验收/不可由上述证据证明：真实进程强杀/断电/文件系统崩溃后的票据与检查点恢复、真实 5 分钟等待与真实手机/桌面跨网点击审批、真实模型在拒绝/恢复后的收尾质量、真实长任务与真实 `JobManager` 跨重启恢复、跨进程锁或 exactly-once、真实 `~/.pocketagent` 状态目录行为；`test/deferred-approval.test.ts` 中“恰好执行一次”的断言只证明所构造的假模型/临时目录场景，不构成系统级恰好一次承诺。

## 取代关系与追加勘误

无整体取代。本 ADR 落地 [ADR-0008](ADR-0008-durable-run-inbox-and-outbox-at-least-once.md) 中“尚未实现 deferred 工具调用与检查点持久化”的边界，ADR-0008 的持久 Inbox/Outbox 决定继续有效；[ADR-0004](ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md) 的全双工作业与内存 `JobManager` 边界不变。ADR-0008 原文保留，并在该文追加 2026-12-29 说明。
