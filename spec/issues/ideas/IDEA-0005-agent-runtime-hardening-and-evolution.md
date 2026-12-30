---
id: IDEA-0005
type: idea
title: Agent 运行时隔离加固、常驻治理与上下文扩展推演
status: inbox
date: 2026-12-30
summary: 盘点源码走查发现的会话授权串域、调度层阻塞审批、serve 缺巡检、内存无界等缺口及按会话隔离与循环内压缩的分阶段演进方案；当前仅 inbox。
related: [SPEC-0001, SPEC-0002, SPEC-0003, SPEC-0005, ADR-0003, ADR-0004, ADR-0009, ADR-0010]
---

# IDEA-0005：Agent 运行时隔离加固、常驻治理与上下文扩展推演

> 本记录是针对当前 Agent 核心架构源码走查后的**未开发缺口盘点与分阶段演进推演**，不是已生效的行为契约（`SPEC`）、已批准架构决定（`ADR`）或排期承诺。当前 `status: inbox`：截至 2026-12-30 仅完成源码静态核对，**尚未修改任何产品源码**；已上线/已生效的行为契约仍以 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)～[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md) 为准，避免未开发项混入现行规格。

## 触发背景与已观察事实

在延迟审批检查点（[ADR-0009](../../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)）与跨 Run 记忆文件层（[ADR-0010](../../decisions/ADR-0010-run-memory-markdown-file-layer.md)）落地后，双层常驻架构（`RouterSession` + 隔离 `ReActWorker` + 全双工 `JobManager` + 双轨同步）的主链路已经成型。但对照源码逐模块核查，当前实现仍存在以下四类可核实的缺口与扩展瓶颈：

### 1. 权限与投机隔离护栏缺口

- **`sessionAllow`（「本会话总是允许」）跨会话全局共享。** [`serve.ts`](../../../src/serve.ts) 与 [`cli.ts`](../../../src/cli.ts) 中全局所有会话及全部 Worker 共享同一个 `PermissionManager` 实例；而 [`permissions.ts`](../../../src/permissions.ts) 的 `private sessionAllow = new Set<string>()` 仅记录工具名、不区分 `ctx.threadId`。用户在某一会话对敏感工具选择 `always` 后，其他会话（含外部 Webhook 会话及投机草稿任务）均会自动免审放行。
- **投机执行（Speculative Execution）缺程序级只读隔离、污染内存历史且超期未中止任务。**（部分背景已在 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) `DRAFT-01` 标注）
  - [`router.ts`](../../../src/router.ts) 的 `speculate()` 未收窄 `registry` 或 `permissions`，投机任务继承完整 `agentDefaults`；
  - `runTaskExclusive()` 在 `task.speculative` 成功结束时仍将 `goal` 与 `result` 推入该 `threadId` 的共享内存 `histories`，同会话后续正式任务落盘时会把未采用/已丢弃的草稿一并写入磁盘；
  - `expireDrafts()` 调用 [`speculative.ts`](../../../src/speculative.ts) 的 `DraftStore.expire()` 后检查 `draft.status === "running"`，但 `expire()` 返回前已将状态改写为 `"dropped"`，导致超期仍在运行的投机任务永远不会触发 `abortTask()`。
- **危险命令筛选覆盖面有限。** [`permissions.ts`](../../../src/permissions.ts) 的 `screenCommand()` 仅匹配少量字面正则（如 `rm -rf`、`sudo`、`curl | sh`），绝对路径调用（如 `/bin/rm`）、`find -delete`、`git clean -fdx` 或解释器内联删除（`node -e` / `python3 -c`）不命中黑名单，完全依赖 `run_shell` 的 `ask` 审批把关。

### 2. 常驻协调层（`Router` / `RouterSession`）阻塞、工具失配与上下文割裂

- **`serve` 模式下调度层本地工具存在最长 5 分钟的全局队头阻塞风险。** 所有前端会话共享单个串行 `RouterSession.loop()`（[`router-session.ts`](../../../src/router-session.ts)）。其中 `runLocalTool()` 显式传入 `approvalMode: "blocking"`，在 [`serve.ts`](../../../src/serve.ts) 中映射到 `approvals.request()` 阻塞等待（默认超时 5 分钟）。一旦 Router 自行调用了策略为 `ask` 的本地工具（如默认的 `run_shell`），整个全局 `RouterSession` 会被挂起，期间其他任何会话的新消息都无法被调度。
- **多会话共用单一 `sessions/router.json` 主干历史。** `RouterSession` 按 `targetThread` 分批避免当轮回复串台，但所有会话的用户输入与 Router 回复都保存在同一份 `this.messages`（`threadId = "router"`）并共同参与 [`context.ts`](../../../src/context.ts) 的 `compactHistory()` 摘要压缩：跨话题长聊容易在摘要中串味，且调用 [`router.ts`](../../../src/router.ts) 的 `deleteSession()` 删除某个前端会话时，无法剥离 `router.json` 中残留的该会话内容。
- **技能提示词与调度层本地工具白名单不一致。** [`router.ts`](../../../src/router.ts) 的 `resolveNotes()` 将 [`skills.ts`](../../../src/skills.ts) 生成的 `【可用个人技能包（匹配场景时先调用 load_skill 读取流程细则）】` 注入 `RouterSession` 系统提示，但 [`router-session.ts`](../../../src/router-session.ts) 的 `LOCAL_TOOL_NAMES` 未列入 [`personal-tools.ts`](../../../src/personal-tools.ts) 中的只读工具 `load_skill`，导致用户一旦配置技能包，Router 按提示调用 `load_skill` 必报未知工具错误。
- **Router 直答记录与 Worker 执行历史双轨割裂。** `llm` 模式下用户与 Router 的对话写入 `ui__<threadId>`（`transcripts`），而 Worker 执行时读取的是独立的 `<threadId>`（`histories`）。多轮直答沟通后再触发 `dispatch_worker` 时，Worker 看不到前序对话背景，完全依赖 `fast` 模型在 `goal` 参数中无损转述。
- **流式草稿与准入前置副作用细节。**
  - [`router-session.ts`](../../../src/router-session.ts) 的 `DISPATCH-01` 拦截未落地派单声明后，未立即发空帧清除此前 `onStream` 已推送给前端的错误流式草稿（`streamingDrafts`）；
  - [`router.ts`](../../../src/router.ts) 的 `post()` 在 `gate()` 准入判定和 `ledger.claim()` 幂等去重**之前**即对非空 `user` 事件执行了取消会话归档、追加 `transcripts` 与广播 `emitThinking(true)`；
  - `program` 形态入口 `ingest()` 与 `planAndSubmit()` 未拦截 `strength === "none"` 或 `mode === "off" | "observe"`，且 [`config.ts`](../../../src/config.ts) / [`server.ts`](../../../src/server.ts) 尚未接通 `intake` 策略配置面。

### 3. 常驻服务治理、监督闭环与 Worker 执行引擎短板

- **`pocketagent serve` 未挂载 `Watchdog`，且模型判官与延迟审批未解耦。** [`cli.ts`](../../../src/cli.ts) 装配并启动了 `Watchdog` + `createModelJudge`，但常驻守护入口 [`serve.ts`](../../../src/serve.ts) 未创建 `Watchdog`，导致 Web / macOS / Android / Docker 形态下缺少无进展纠偏与 `abortMs` 硬超时兜底。同时 [`watchdog-judge.ts`](../../../src/watchdog-judge.ts) 的 `createModelJudge` 直接复用传入的 `permissions` 并开放 `run_shell`：若在 `serve` 下直接传入主 `PermissionManager`，遇到 `ask` 工具会抛 `DeferredToolCallError` 中断复审；在 CLI 下则会弹出终端审批打断用户。
- **长驻进程内存结构无淘汰上限，子进程退出清理不完整。**
  - [`router.ts`](../../../src/router.ts) 的 `tasks`（含历史完成项、隐藏子任务、`task_agg_*`）、`traces`、`histories`、`transcripts` 以及 [`jobs.ts`](../../../src/jobs.ts) 的 `jobs`（`prune()` 未在生产路径调用）在常驻运行期间只增不减；
  - [`serve.ts`](../../../src/serve.ts) 与 [`cli.ts`](../../../src/cli.ts) 退出时未调用 `router.jobs.dispose()`，`JobManager` 超时/停止只对直接 `/bin/bash` 子进程发 `SIGKILL` 而未清理后代进程组；`reapBackground()` 与 `expireDrafts()` 仅在 `pump()` 时顺带调用，空闲期无低频定时器兜底。
- **单次长任务循环内缺少中途上下文压缩（Intra-Run Compaction）与快速取消传播。**
  - [`agent.ts`](../../../src/agent.ts) 的 `runAgent()` 在多步循环内持续累积 `role: "tool"` 输出（单次 8,000 字符、`job_output` 单次 20,000 字符），长任务中途易超出小窗口模型上下文上限；
  - `jobs.waitNext()` 与 [`tools.ts`](../../../src/tools.ts) 的 `ToolContext` 未接入 `AbortSignal`，等待慢后台作业或慢外部请求时取消任务无法立即中断等待；同轮多个独立只读工具调用仍串行执行；
  - [`server.ts`](../../../src/server.ts) 的 `GET /sync` 未下发 `TaskTrace` 步骤摘要，客户端缺少长任务中间步骤可见性；`abortTask()` 无条件置 `stoppedByPerson = true` 且 `retry()` 不支持重跑运行期失败/超时任务。

### 4. 双层记忆并发与 MCP 工具规模扩展

- **`PersonalMemoryStore.primeQueryVector()` 存在单槽位并发覆盖竞态。** [`memory-store.ts`](../../../src/memory-store.ts) 用单一实例属性 `private remoteQueryVector` 暂存异步预取向量供同步 `buildContextNotes()` / `search()` 读取。跨会话多 Worker 并发启动或并发请求 `GET /memories?q=` 时，后返回的预取会覆盖或清空前序查询向量，导致无声退化为本地哈希检索。
- **双层长期指令职责重叠。** 用户表达长期输出约束时，既可能经 `run_memory` 工具写入 [`run-memory.ts`](../../../src/run-memory.ts) 的 `instructions.md`，又会被 [`memory-extractor.ts`](../../../src/memory-extractor.ts) 异步提炼进 SQLite L1 `persona`（`style` / `boundary`），每轮重复注入且单边删除后旧约束仍残留。
- **MCP 全量工具常驻注入与 HTTP 会话恢复。** [`serve.ts`](../../../src/serve.ts) 启动时将全部 MCP 工具一次性注册进 `ToolRegistry`，挂载多服务后每轮模型调用均需携带全量 Schema；[`mcp.ts`](../../../src/mcp.ts) 的 `HttpMcpConnection` 在远端重启导致 `Mcp-Session-Id` 失效时缺少自动重新握手恢复。

## 可证伪假设与问题

1. **权限与调度非阻塞加固假设（P0）**：若将 `PermissionManager.sessionAllow` 改为按 `threadId` 键控（删会话同步回收），并在 `RouterSession.runLocalTool` 中取消阻塞式审批等待（遇到需要人工确认的工具立即快速失败并引导模型调用 `dispatch_worker`），则在单测与回环并发压测下：① 会话 A 的 `always` 授权绝不会放行会话 B 的同名工具；② `serve` 下任意会话触发 `ask` 级动作时，`RouterSession` 对其他会话的平均调度响应延迟不被审批等待拉长。
2. **常驻守护巡检与有界内存假设（P1）**：若为 `createModelJudge` 注入独立的无交互只读权限实例（仅允许只读取证工具，`ask` 一律立即返回 `deny`）并在 `serve.ts` 启用 `Watchdog`，同时为已完成任务/轨迹/作业引入固定容量淘汰与进程组清理，则：① `serve` 下的死循环或挂起任务能在 `stuckMs` / `abortMs` 内被自动纠偏或中止，且绝不产生未决审批票据；② 连续派发数千个短任务后内存任务表与作业表大小稳定在配置上限内。
3. **`RouterSession` 按会话隔离主干假设（P2）**：若把单一 `sessions/router.json` 拆分为按前端 `threadId` 隔离的调度主干（跨会话全局态势仍通过 `list_tasks` / `read_events` 与 `System Reminder` 提供），能否在不削弱跨会话任务查询能力的前提下消除跨话题摘要串味与单队列队头阻塞？若拆分后发现用户经常在会话 A 直接追问会话 B 的隐式上下文而工具召回不足，则需保留轻量全局摘要层而非完全隔离。
4. **Intra-Run 循环内工具输出折叠假设（P2）**：在 `runAgent` 单次循环消息体积接近预算阈值时，将早先轮次超长的 `role: "tool"` 原文落盘至临时/运行期引用并替换为结构化摘要，能否在不破坏 `DeferredResumeState` 检查点恢复语义（`tool_call_id` 配对完整性）的前提下避免长任务爆窗口？
5. **MCP 按需挂载与双层指令去重假设（P2）**：当 MCP 工具总数超过阈值（如 >20 个）时，仅在提示词中暴露服务/工具目录摘要并由元工具按需激活 Schema，能否显著降低单轮输入 Token 且不明显增加简单工具调用轮次？同时明确“显式行为准则归 `run-memory/instructions.md`、客观事实/人物偏好归 `memory.db`”能否消除双写冲突？

## 范围、非目标与成本上限

### 建议分阶段推进范围（待立项清单）

为便于后续按模块独立开发与验收，将上述问题按风险和收益分为三档（仅作规划分层，开发完成一项再同步更新对应 `SPEC`）：

| 阶段 | 涉及源码模块 | 待开发 / 修复内容 | 完成后应同步的权威文档 |
| --- | --- | --- | --- |
| **P0：安全隔离与确定性缺陷修复** | [`permissions.ts`](../../../src/permissions.ts)、[`router.ts`](../../../src/router.ts)、[`speculative.ts`](../../../src/speculative.ts)、[`router-session.ts`](../../../src/router-session.ts)、[`memory-store.ts`](../../../src/memory-store.ts) | ① `sessionAllow` 按 `threadId` 隔离；② `RouterSession` 补齐 `load_skill`，并在 `serve` 下禁止本地工具阻塞等审批；③ `post()` 移到准入与幂等通过后再写 `transcripts`/`thinking`，`DISPATCH-01` 拦截时清空流式草稿；④ 修复 `expireDrafts()` 状态顺序、隔离投机任务只读工具集与内存历史；⑤ 消除 `primeQueryVector` 单槽位并发竞态。 | [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0003](../../specs/SPEC-0003-context-memory-models-and-persistence.md)、[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md) |
| **P1：常驻可靠性、取消响应与可观测性** | [`serve.ts`](../../../src/serve.ts)、[`watchdog-judge.ts`](../../../src/watchdog-judge.ts)、[`agent.ts`](../../../src/agent.ts)、[`jobs.ts`](../../../src/jobs.ts)、[`server.ts`](../../../src/server.ts) | ① 判官无交互只读权限解耦 + `serve.ts` 接入 `Watchdog`；② 已结束 `tasks`/`traces`/`jobs` 有界淘汰、低频收尾定时器、退出 `jobs.dispose()` 与进程组清理；③ `waitNext` 与 `ToolContext` 透传 `AbortSignal`，区分人为取消与系统超时以收口 `stoppedByPerson` 与 `/retry`；④ 向 Worker 注入原前端会话近期对话背景，并在 `/sync` 暴露轻量步骤轨迹。 | [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0002](../../specs/SPEC-0002-worker-jobs-and-supervision.md)、[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md)、[架构蓝图](../../architecture/overview.md) |
| **P2：上下文扩展与协议演进（需先做 Spike / ADR）** | [`router-session.ts`](../../../src/router-session.ts)、[`context.ts`](../../../src/context.ts)、[`agent.ts`](../../../src/agent.ts)、[`mcp.ts`](../../../src/mcp.ts)、[`config.ts`](../../../src/config.ts) | ① `RouterSession` 按会话隔离主干与并发调度；② `runAgent` 循环内大工具输出折叠/落盘（兼容延迟审批检查点）；③ 双层记忆指令去重边界；④ `config.json` 准入策略暴露与 `program` 入口对齐；⑤ MCP 按需挂载与 HTTP Session 断线重握手。 | 先立新 `ADR`（`ADR-0011+`），拍板后再更新对应 `SPEC` |

### 非目标与红线约束

- 保持单进程本地优先定位，不引入 Redis、外部消息队列或跨进程分布式锁（跨机状态延伸仍归 [IDEA-0001](IDEA-0001-state-backend-daemon-and-remote-memory-history.md)）；
- 严守生产运行时依赖仅 `zod` 的工程红线，进程管理、LRU 淘汰与流式协议均使用 Node.js 内置能力实现；
- 测试与 Spike 全程使用临时目录、注入时钟与假模型/本地回环桩，绝不读写宿主机真实 `~/.pocketagent` 或消耗未授权线上配额。

**成本上限**：P0 与 P1 各子项均为模块内有界改动（单项约 0.5～1 个工作日即可完成复现单测、最小实现与回归）；P2 每项先做不超过 1 个工作日的隔离夹具 Spike，产出数据后再决定是否立 ADR。

## 最小 Spike 与证据计划

1. **P0 复现先行（先红后绿）**：
   - 在 `test/` 中构造跨 `threadId` 的 `PermissionManager` 用例，复现会话 A `always` 导致会话 B 免审的现状；
   - 构造 `serve` 下 `RouterSession` 调 `ask` 本地工具时阻塞另一会话事件处理的回归用例，以及配置 `SkillRegistry` 后 Router 调 `load_skill` 的用例；
   - 构造投机草稿超期未杀任务、草稿结果残留内存历史、重复 `triggerId` 污染 `transcripts`、以及双协程并发调用 `primeQueryVector` 互相覆盖的确定性单测。
2. **P1 常驻守护与取消验证**：
   - 用注入时钟与假模型验证 `serve` 装配 `Watchdog` 后对无进展任务的 `steer` / `abortMs` 处置，断言判官调用工具不产生 `ApprovalTicket`；
   - 验证 `AbortController.abort()` 能立即唤醒 `jobs.waitNext()` 并清理子进程组，且内存任务/轨迹/作业数在批量完成后收敛在上限内。
3. **P2 架构 Spike 对比**：
   - 对比 `RouterSession` 单主干与按 `threadId` 拆分主干在多话题交替对话 + 跨会话查询场景下的提示词体积与准确率；
   - 验证 `runAgent` 循环内折叠旧 `tool` 输出后触发延迟审批挂起并跨重启恢复，OpenAI / Anthropic 协议均不报 `tool_call_id` 缺失错误。
4. **必跑门禁**：每次代码改动均须通过 `pnpm typecheck` 与 `pnpm test`；凡触及 `router.ts`、`router-session.ts` 或任务调度的改动，须在 `pnpm build:core` 后加跑 `node scripts/batch-probe.mjs` 确认同会话零重叠与跨会话并发峰值不被破坏。

## 验收、淘汰与去向

- **如何与现行 `SPEC` 保持清晰区分（防混淆原则）**：
  - **未开发前**：所有待办与推演统一留在本文件（`IDEA-0005`，`status: inbox` / `assessing`），**不提前写进 `current` 状态的 `SPEC-0001`～`SPEC-0006` 正文**，确保阅读 `SPEC` 时看到的始终是当前已生效、可对照代码核验的契约。
  - **逐项开发落地后**：每完成一个独立模块修复并通过单测/探针回归，立即在同一次提交中把已实现的真实行为原地更新到对应领域 `SPEC`（及 [架构蓝图](../../architecture/overview.md) 的已知缺口表），并在本记录勾选/注明对应提交哈希。
- **晋升为 ADR 的门槛**：P2 中凡涉及改变 `RouterSession` 会话存储拓扑、改变 `DeferredResumeState` 消息裁剪契约、改变双层记忆职责边界或引入 MCP 懒加载元工具的方案，须在 Spike 验证假设成立后新建独立 `ADR`（`accepted`）记录备选方案与代价，再进入正式实现。
- **淘汰或暂缓（`parked` / `rejected`）条件**：若实验表明按会话拆分 `RouterSession` 导致严重的全局协调退化，或 MCP 懒加载额外增加一轮模型往返得不偿失，则将该子方向标为 `parked` / `rejected` 并保留实验依据，不强推过度设计。

## 当前状态与限制

- **当前状态**：`inbox`（2026-12-30 初次建档）。
- **已完成工作**：完成对 `src/` 下调度、执行、权限、审批、作业、监督、双层记忆、工具与 MCP 模块的静态走查及与 `SPEC-0001`～`SPEC-0006` 的逐项核对。
- **限制**：本轮未修改任何业务源码，未运行新的产品回归测试或线上真实模型压测；文中列出的改进方案与分阶段表格仅作为后续迭代的工作入口，不能当作已实现功能或验收结论引用。
