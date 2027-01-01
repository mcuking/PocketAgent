---
id: IDEA-0005
type: idea
title: Agent 运行时隔离加固、常驻治理与上下文扩展推演
status: graduated
date: 2026-12-30
summary: 盘点源码走查发现的会话授权串域、调度层阻塞审批、serve 缺巡检、内存无界等缺口及按会话隔离与循环内压缩的分阶段演进方案；13 张施工单已全部按单落地（P2-4 可选第 2 步标记 parked），2026-12-30 结项 graduated。
related: [SPEC-0001, SPEC-0002, SPEC-0003, SPEC-0005, ADR-0003, ADR-0004, ADR-0009, ADR-0010]
---

# IDEA-0005：Agent 运行时隔离加固、常驻治理与上下文扩展推演

> 本记录是针对 Agent 核心架构源码走查后的**缺口盘点与原子级施工蓝图**。2026-12-30 当天 13 张施工单已全部按单落地并独立提交（进度见文末「当前状态与限制」），已实现行为已原地并入 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)～[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md) 及 [ADR-0011](../../decisions/ADR-0011-per-thread-router-trunks-and-nonblocking-router-tools.md)、[ADR-0012](../../decisions/ADR-0012-intra-run-tool-output-compaction.md)，本记录状态随之结项为 `graduated`。下方施工单正文保留作施工档案，不再代表待办。

## 触发背景与已观察事实

在延迟审批检查点（[ADR-0009](../../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)）与跨 Run 记忆文件层（[ADR-0010](../../decisions/ADR-0010-run-memory-markdown-file-layer.md)）落地后，双层常驻架构（`RouterSession` + 隔离 `ReActWorker` + 全双工 `JobManager` + 双轨同步）的主链路已经成型。对照源码与测试集逐模块核查，当前实现存在以下四类可核实的缺口与扩展瓶颈：

### 1. 权限与投机隔离护栏缺口

- **`sessionAllow`（「本会话总是允许」）跨会话全局共享。** [`serve.ts`](../../../src/serve.ts) 与 [`cli.ts`](../../../src/cli.ts) 中全局所有会话及全部 Worker 共享同一个 `PermissionManager` 实例；而 [`permissions.ts`](../../../src/permissions.ts) 的 `private sessionAllow = new Set<string>()` 仅记录工具名、不区分 `ctx.threadId`。用户在某一会话对敏感工具选择 `always` 后，其他会话（含外部 Webhook 会话及投机草稿任务）均会自动免审放行。
- **投机执行（Speculative Execution）缺程序级只读隔离、污染内存历史且超期未中止任务。**（背景已在 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) `DRAFT-01` 标注）
  - [`router.ts`](../../../src/router.ts) 的 `speculate()` 未收窄 `registry` 或 `permissions`，投机任务继承完整 `agentDefaults`；
  - `runTaskExclusive()` 在 `task.speculative` 成功结束时仍将 `goal` 与 `result` 推入该 `threadId` 的共享内存 `histories`，同会话后续正式任务落盘时会把未采用/已丢弃的草稿一并写入磁盘；
  - `expireDrafts()` 调用 [`speculative.ts`](../../../src/speculative.ts) 的 `DraftStore.expire()` 后检查 `draft.status === "running"`，但 `expire()` 返回前已将状态改写为 `"dropped"`，导致超期仍在运行的投机任务永远不会触发 `abortTask()`。
- **危险命令筛选覆盖面有限。** [`permissions.ts`](../../../src/permissions.ts) 的 `screenCommand()` 仅匹配少量字面正则（如 `rm -rf`、`sudo`、`curl | sh`），绝对路径调用（如 `/bin/rm`）、`find -delete`、`git clean -fdx` 或解释器内联删除（`node -e` / `python3 -c`）不命中黑名单，依赖 `run_shell` 的 `ask` 审批兜底。

### 2. 常驻协调层（`Router` / `RouterSession`）阻塞、工具失配与上下文割裂

- **`serve` 模式下调度层本地工具存在最长 5 分钟的全局队头阻塞风险。** 所有前端会话共享单个串行 `RouterSession.loop()`（[`router-session.ts`](../../../src/router-session.ts)）。其中 `runLocalTool()` 按 [ADR-0009](../../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 第 12 条显式传入 `approvalMode: "blocking"`，在 [`serve.ts`](../../../src/serve.ts) 中映射到 `approvals.request()` 阻塞等待（默认超时 5 分钟）。一旦 Router 自行调用了策略为 `ask` 的本地工具（如默认的 `run_shell`），整个全局 `RouterSession` 会被挂起，期间其他任何会话的新消息都无法被调度。
- **多会话共用单一 `sessions/router.json` 主干历史。** `RouterSession` 按 `targetThread` 分批避免当轮回复串台，但所有会话的用户输入与 Router 回复都保存在同一份 `this.messages`（`threadId = "router"`）并共同参与 [`context.ts`](../../../src/context.ts) 的 `compactHistory()` 摘要压缩：跨话题长聊容易在摘要中串味，且调用 [`router.ts`](../../../src/router.ts) 的 `deleteSession()` 删除某个前端会话时，无法剥离 `router.json` 中残留的该会话内容。
- **技能提示词与调度层本地工具白名单不一致。** [`router.ts`](../../../src/router.ts) 的 `resolveNotes()` 将 [`skills.ts`](../../../src/skills.ts) 生成的 `【可用个人技能包（匹配场景时先调用 load_skill 读取流程细则）】` 注入 `RouterSession` 系统提示，但 [`router-session.ts`](../../../src/router-session.ts) 的 `LOCAL_TOOL_NAMES` 未列入 [`personal-tools.ts`](../../../src/personal-tools.ts) 中的只读工具 `load_skill`，导致用户配置技能包后 Router 调用 `load_skill` 必报未知工具错误。
- **Router 直答记录与 Worker 执行历史双轨割裂。** `llm` 模式下用户与 Router 的对话写入 `ui__<threadId>`（`transcripts`），而 Worker 执行时读取独立的 `<threadId>`（`histories`）。多轮直答沟通后再触发 `dispatch_worker` 时，Worker 看不到前序对话背景，完全依赖 `fast` 模型在 `goal` 参数中无损转述。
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

---

## 可证伪假设与问题

1. **权限会话隔离与无副作用投机假设（P0）**：将 `PermissionManager.sessionAllow` 按 `threadId` 键控，为投机任务注入只读工具子集与 `ask -> deny` 权限包装、隔离内存历史并按任务真实状态中止超期草稿后，在确定性单测下：① 会话 A 的 `always` 授权不会放行会话 B 的同名工具；② 投机草稿运行期间无法写文件或产生审批票据，丢弃/超期后原会话历史零残留且运行中任务被立即中止。
2. **记忆并发预取确定性假设（P0）**：把 `primeQueryVector()` 改为返回向量并结合有界键值缓存后，两个不同查询慢/快交错并发调用（含其一报错）时，各自随后的 `search()` 均稳定命中自身远程向量，不会错配或互相清空。
3. **常驻守护无交互巡检与有界内存假设（P1）**：为 `createModelJudge` 配备独立无交互只读权限并在 `serve.ts` 启动 `Watchdog`，同时加入已完成任务/轨迹/作业上限淘汰与进程组清理后：① `serve` 下的卡死任务可在 `stuckMs`/`abortMs` 内被自动纠偏或中止，且绝不生成未决 `ApprovalTicket`；② 连续完成超过上限的任务后内存 Map 条目数稳定封顶，且保留未过期草稿关联任务不丢失。
4. **`RouterSession` 按会话拆分主干与非阻塞本地审批假设（P2）**：将单一 `router.json` 拆分为 `router__<threadId>` 并在 `serve` 下把调度层 `ask` 工具改为即时引导 `dispatch_worker` 后，跨话题长对话摘要不再串味、单会话本地工具不再阻塞全局事件队列，且通过 `list_tasks` / `System Reminder` 仍能回答跨会话进度问题。
5. **Intra-Run 工具输出折叠与 MCP 按需挂载假设（P2）**：在 `runAgent` 循环内仅原地缩短早期超长 `role: "tool"` 消息的 `content`（严格保持 `tool_call_id` 配对不变），可在兼容 OpenAI/Anthropic 协议与延迟审批检查点恢复的前提下防止单任务爆窗口；MCP 工具超阈值时按需搜索挂载可降低常驻 Schema 体积且 HTTP 404/会话失效可自动单次重握手恢复。

---

## 范围、非目标与成本上限

### 非目标与全局工程红线（所有编码模型必须遵守）

1. **严禁新增生产依赖**：`package.json` 的 `dependencies` 只能保留 `zod`，所有 LRU 缓存、进程组信号、文件读写均使用 Node.js 原生内置模块。
2. **严禁污染真实运行目录**：所有测试与验证必须使用 `os.tmpdir()` 下的临时目录及 Mock 模型，绝不读写宿主机真实 `~/.pocketagent`，绝不在仓库中写入本机绝对路径或任何 Token。
3. **严禁绕过唯一串行入口**：任何新增或修改的任务派发、重试、恢复路径都必须经过 [`src/router.ts`](../../../src/router.ts) 的 `runTask()`，不得直接调 `runTaskExclusive()` 或 `worker.run()`。
4. **一次只做一个编号任务**：每次开发只取下方 **1 张施工单**（例如只做 `P0-1`），跑通对应测试与门禁并独立提交推送后，再开始下一张，严禁把多个施工单混成一次大改。

**成本上限**：P0 与 P1 每张施工单均为模块内局部改动（单张约 50～180 行代码 + 单测）；P2 每张施工单先按要求新建简短 `ADR` 再实施，全程使用本地离线单测与假模型探针验证，零外部 API 费用。

---

## 最小 Spike 与证据计划（轻量模型单任务施工手册）

> **使用方式（给轻量编码模型的标准提示词模板）**
>
> 每次开启新对话，直接复制以下提示词（把 `P0-1` 换成当前要做的施工单编号）：
>
> ```text
> 请先阅读 AGENTS.md、spec/README.md，以及 spec/issues/ideas/IDEA-0005-agent-runtime-hardening-and-evolution.md 中【施工单 P0-1】的完整说明，再读取该施工单列出的全部源码与测试文件。
> 严格按施工单中的「精确修改步骤」「防呆红线」「必补单测」与「文档同步与验收命令」执行，只修改本施工单范围内的文件，不要顺手改其他施工单。完成后运行全部验收命令，确认全绿后按建议的 commit message 提交并推送。
> ```

---

### 阶段 P0：安全隔离与确定性缺陷修复（无需新 ADR，直接按单落地）

#### 【施工单 P0-1】`PermissionManager.sessionAllow` 按 `threadId` 隔离与生命周期回收

- **涉及文件**：
  - 源码：[`src/permissions.ts`](../../../src/permissions.ts)、[`src/router.ts`](../../../src/router.ts)、[`src/cli.ts`](../../../src/cli.ts)
  - 测试：[`test/approval-hardening.test.ts`](../../../test/approval-hardening.test.ts)
  - 规格同步：[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md)（第 2 节与 `DEFER-01` 中的 `sessionAllow` 描述）
- **精确修改步骤**：
  1. 在 [`src/permissions.ts`](../../../src/permissions.ts) 的 `PermissionManager` 中：
     - 将 `private sessionAllow = new Set<string>()` 改为 `private sessionAllow = new Map<string, Set<string>>()`；
     - 新增私有方法：`private threadKey(threadId?: string): string { return threadId?.trim() || "default"; }`；
     - 新增私有写入方法：`private grantSessionAllow(tool: string, threadId?: string): void`，按 `this.threadKey(threadId)` 获取或创建 `Set<string>` 并 `add(tool)`；
     - 在 `check(req, ctx)` 中：将 `this.sessionAllow.has(req.tool)` 改为 `this.sessionAllow.get(this.threadKey(ctx.threadId))?.has(req.tool) === true`；将 `answer === "always"` 时的 `this.sessionAllow.add(req.tool)` 改为 `this.grantSessionAllow(req.tool, ctx.threadId)`；
     - 在 `checkResolved(req, answer, ctx, reason)` 中：将 `answer === "always"` 时的 `this.sessionAllow.add(req.tool)` 改为 `this.grantSessionAllow(req.tool, ctx.threadId)`；
     - 扩展公开方法签名：`listSessionAllowed(threadId?: string): string[]`。当 `threadId !== undefined` 时返回 `[...(this.sessionAllow.get(this.threadKey(threadId)) ?? [])]`；**当 `threadId === undefined`（无参调用）时，返回所有会话已放行工具的去重并集** `[...new Set([...this.sessionAllow.values()].flatMap((s) => [...s]))]`；
     - 新增公开方法 `clearSessionAllowed(threadId: string): void`（删除 `this.threadKey(threadId)` 键）与 `renameSessionAllowed(fromThreadId: string, toThreadId: string): void`（把旧键的 `Set` 合并迁移到新键并删除旧键）。
  2. 在 [`src/router.ts`](../../../src/router.ts) 中：
     - `deleteSession(threadId)` 内增加：`this.agentDefaults.permissions?.clearSessionAllowed(clean);`
     - `renameSession(oldThreadId, newThreadId)` 内增加：`this.agentDefaults.permissions?.renameSessionAllowed(from, to);`
  3. 在 [`src/cli.ts`](../../../src/cli.ts) 的 `/perm` 命令输出处：将 `permissions.listSessionAllowed()` 改为传入当前活跃会话变量 `permissions.listSessionAllowed(currentThread)`。
- **防呆红线（切勿踩坑）**：
  - **无参 `listSessionAllowed()` 必须返回所有线程的并集**！因为既有单测 [`test/deferred-approval.test.ts`](../../../test/deferred-approval.test.ts) 在 `threadId = "work"` 下点 `always` 后调用的是无参 `expect(permissions.listSessionAllowed()).toContain("write_file")`，若无参只查 `"default"` 会导致既有单测失败。
  - 当测试直接调 `pm.check(req)` 不传 `ctx.threadId` 时，必须稳定落入 `"default"` 桶。
- **必补单测**：在 [`test/approval-hardening.test.ts`](../../../test/approval-hardening.test.ts) 新增用例：
  1. 会话 `work` 对 `write_file` 返回 `always` 后，`work` 后续免审放行，但会话 `life` 与 `webhook` 调用 `write_file` 仍进入审批回调；`listSessionAllowed("work")` 含 `write_file`、`listSessionAllowed("life")` 为空、无参 `listSessionAllowed()` 含 `write_file`；
  2. `Router.renameSession("work", "work2")` 后 `work2` 继承放行而 `work` 清空；`Router.deleteSession("work2")` 后 `work2` 放行被清除。
- **文档同步与验收命令**：
  - 更新 [SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md) 中 `sessionAllow` 为“实例内按 `threadId` 隔离的内存集合（重命名迁移、删会话清除、重启清空）”。
  - 运行：`pnpm typecheck && pnpm test && pnpm spec:check && git diff --check`
  - 建议提交：`fix(permissions): isolate session-always tool grants by threadId`

---

#### 【施工单 P0-2】补齐 `RouterSession` 本地只读工具 `load_skill` 白名单

- **涉及文件**：
  - 源码：[`src/router-session.ts`](../../../src/router-session.ts)
  - 测试：[`test/router-session.test.ts`](../../../test/router-session.test.ts)
  - 规格同步：[SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)（第 4 节 `LOCAL_TOOL_NAMES` 列表）
- **精确修改步骤**：
  1. 在 [`src/router-session.ts`](../../../src/router-session.ts) 的 `LOCAL_TOOL_NAMES` 数组中追加 `"load_skill"`。
  2. 在 `ROUTER_PROMPT` 工具说明段补充一句：当系统提醒列出「可用个人技能包」且匹配用户意图时，可先调 `load_skill` 读取标准流程；简单问答直接按流程回复，需要多步读写或耗时操作时把关键步骤写进 `dispatch_worker` 的 `goal`。
- **防呆红线（切勿踩坑）**：
  - **不要在本施工单修改 `runLocalTool` 中的 `approvalMode: "blocking"`**！那是 [ADR-0009](../../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 第 12 条的生效决定，改动它属于 `P2-1`（需先立新 ADR）。
  - `load_skill` 在 [`src/config.ts`](../../../src/config.ts) `DEFAULT_CONFIG.permissions` 中已经是 `"allow"`，无需改默认权限表。
- **必补单测**：在 [`test/router-session.test.ts`](../../../test/router-session.test.ts) 新增用例：临时目录创建技能文件并通过 `SkillRegistry` + `ToolRegistry` 挂载给 `Router`，验证 `RouterSession` 收到模型发出的 `load_skill` 工具调用时能成功返回技能 Markdown 正文，而非返回“没有名为 load_skill 的工具”。
- **文档同步与验收命令**：
  - 在 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 第 4 节 `LOCAL_TOOL_NAMES` 中补入 `load_skill`。
  - 运行：`pnpm typecheck && pnpm test && pnpm build:core && node scripts/batch-probe.mjs && pnpm spec:check && git diff --check`
  - 建议提交：`fix(router): expose load_skill in router session local tools`

---

#### 【施工单 P0-3】修复投机执行（Speculative Execution）超期漏杀、只读工具隔离与内存历史污染

- **涉及文件**：
  - 源码：[`src/router.ts`](../../../src/router.ts)、[`src/speculative.ts`](../../../src/speculative.ts)
  - 测试：[`test/speculative.test.ts`](../../../test/speculative.test.ts)
  - 规格同步：[SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)（第 7 节、`DRAFT-01` 条款与源码核对边界）、[架构蓝图](../../architecture/overview.md)（已知缺口第 3 条与不变量表 `DRAFT-01`）
- **精确修改步骤**：
  1. **修复超期与容量淘汰漏杀任务**：
     - 在 [`src/speculative.ts`](../../../src/speculative.ts) 的 `DraftStore` 构造函数增加可选回调 `private readonly onEvict?: (draft: Draft) => void`，当 `evict()` 因超出 20 条上限挤出最老草稿时，在改状态前或后调用 `this.onEvict?.(oldest)`；
     - 在 [`src/router.ts`](../../../src/router.ts) 构造 `this.drafts` 时传入淘汰回调中止仍在跑的关联任务；同时修改 `Router.expireDrafts()`：不再判断已被 `expire()` 改成 `"dropped"` 的 `draft.status`，改为直接查任务表：
       ```ts
       const task = this.tasks.get(draft.taskId);
       if (task && (task.status === "running" || task.status === "queued" || task.status === "blocked")) {
         this.abortTask(task.id, "投机草稿超期丢弃");
       }
       ```
  2. **强制投机任务只读工具白名单与无交互拒绝**：
     - 在 [`src/router.ts`](../../../src/router.ts) 定义只读工具白名单常量：
       `const SPECULATIVE_READONLY_TOOLS = new Set(["read_file", "list_dir", "memory_search", "vault_list", "vault_search", "vault_read", "load_skill", "web_search", "web_fetch"]);`
     - 在 `Router.speculate()` 中：若 `this.agentDefaults.registry` 存在，用 `new ToolRegistry(this.agentDefaults.registry.list().filter((t) => SPECULATIVE_READONLY_TOOLS.has(t.name)))` 构造只读注册表；若 `this.agentDefaults.permissions` 存在，构造一个包装 `PermissionManager`（或代理对象：只读转发 `check()`，但强制注入审批回调 `async () => "deny"`，使任何被配置为 `ask` 的工具立即按拒绝返回，绝不弹窗或产生 deferred 票据），存入 `this.taskOpts.set(task.id, { registry: readonlyRegistry, permissions: speculativePerms })`。
  3. **隔离投机任务的会话历史**：
     - 在 `Router.runTaskExclusive()` 任务成功收尾处：将向 `history`（`this.histories`）`push` 用户目标与结果的逻辑加上守卫 `if (!task.speculative)`，使未采用的草稿绝不进入会话内存历史；
     - 在 `Router.adoptDraft(draftId)` 将任务转正（`task.hidden = false; task.speculative = false;`）时，补齐历史写入：取出 `const hist = this.historyFor(task.threadId)`，推入 `{ role: "user", content: task.goal }` 与 `{ role: "assistant", content: task.result ?? "" }`，更新 `this.histories.set(task.threadId, hist)` 并调 `this.sessions?.save(task.threadId, hist)`。
- **防呆红线（切勿踩坑）**：
  - **保持 `DraftStore.expire(now)` 返回类型 `Draft[]` 及 `draft.status === "dropped"` 不变**，确保 [`test/speculative.test.ts`](../../../test/speculative.test.ts) 既有断言全部兼容。
  - 若嵌入测试构造 `Router` 时未传 `agentDefaults.registry`（走无工具纯文本 Worker），`speculate()` 保持原样传 `{}`，不要因 `registry` 为空报错。
- **必补单测**：在 [`test/speculative.test.ts`](../../../test/speculative.test.ts) 新增 3 个用例：
  1. `expireDrafts` 超期清理时，正在后台运行的慢投机任务被立即 `abortTask` 终止（状态变为 `failed`）；
  2. 挂载含 `write_file` / `run_shell` 与 `read_file` 的完整工具表后，投机任务只能看到并调用 `read_file`，尝试调用 `write_file` 返回未知工具，且若 `read_file` 策略被设为 `ask` 则立即拒绝、不生成 `ApprovalTicket`；
  3. 投机任务跑完但未 `adopt`（或被 `drop`）时，`router.getHistory(threadId)` 不含草稿问答，且后续同会话跑正式任务落盘也不会带入草稿；调用 `adoptDraft` 后 `getHistory(threadId)` 与磁盘会话文件正确包含该轮问答。
- **文档同步与验收命令**：
  - 更新 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 第 7 节、`DRAFT-01` 实现差距列及 [架构蓝图](../../architecture/overview.md) 已知缺口第 3 条，如实反映只读白名单、历史隔离与超期中止已由程序强制。
  - 运行：`pnpm typecheck && pnpm test && pnpm build:core && node scripts/batch-probe.mjs && pnpm spec:check && git diff --check`
  - 建议提交：`fix(router): enforce readonly isolation and expiry abort for speculative tasks`

---

#### 【施工单 P0-4】修复 `Router.post()` 准入前抢写副作用、`program` 入口旁路与流式幻觉草稿残留

- **涉及文件**：
  - 源码：[`src/router.ts`](../../../src/router.ts)、[`src/router-session.ts`](../../../src/router-session.ts)
  - 测试：[`test/intake.test.ts`](../../../test/intake.test.ts)、[`test/router-session.test.ts`](../../../test/router-session.test.ts)
  - 规格同步：[SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)（第 1、3、4 节及源码核对边界第 1、9 条）
- **精确修改步骤**：
  1. **延后 `Router.post()` 的 UI/归档副作用**：
     - 在 [`src/router.ts`](../../../src/router.ts) 的 `post(event)` 中：**保持第 1 行 `const messageId = this.inbox.record(event);` 在最前面不变**；
     - 将 `if (event.source === "user" && event.text.trim()) { ... setSessionArchived ... appendTranscript ... emitThinking ... }` 整段移到：① `verdict.strength === "none"` 返回之后、② `inferred && mode === "off"` 返回之后、③ `!this.ledger.claim(...)` 重复投递返回之后、④ `admission === "ignore"` 返回之后、⑤ `inferred && mode === "observe"` 返回之后（即确认该消息真的被受理执行时才取消归档、写 `transcripts` 并置 `thinking = true`；若进入 `speculate` 投机草稿分支，草稿是静默后台试做，也不应提前置 `thinking = true`）。
  2. **清空被 `DISPATCH-01` 拦截的流式幻觉草稿**：
     - 在 [`src/router-session.ts`](../../../src/router-session.ts) 的 `runBatch()` 中，当 `claimsUnlandedDispatch(...)` 返回 `true` 拦截回复时，立即调用 `this.deps.onStream?.({ threadId: this.batchThreadIds[0] ?? "default", content: "", reasoning: "" })`；
     - 在 [`src/router.ts`](../../../src/router.ts) 的 `emitStreamDelta(threadId, content, reasoning)` 中：当 `!content && !reasoning` 时执行 `this.streamingDrafts.delete(threadId)`（仍向 `activityListeners` 广播该空帧以便 SSE 客户端清掉屏幕上的半截假 `taskId`）。
  3. **收口 `ingest()` 与 `planAndSubmit()` 的 `none` / `off` / `observe` 准入拦截**：
     - 在 `Router.planAndSubmit(text, threadId, opts, origin)` 中：当传入了 `origin` 事件时，调用 `gate(origin, this.intake, ...)` 后，若 `verdict.strength === "none"`，或 `verdict.strength === "inferred" && this.intake.mode !== "auto"`，记录对应的 `this.ledger.record(...)`（与 `post()` 口径一致）并直接返回 `{ tasks: [], plan: { goals: [], from: "single" } }`，不再继续拆单建任务；
     - 在 `Router.ingest(event)` 中：若 `verdict.strength === "none"`（例如空文本、`mute: true`、未授权 `bot` 或不在 `allowedSenders` 名单），记录 `this.ledger.record(...)` 后返回一个不入队执行的状态说明或抛明确拒绝？**注意兼容现有测试**：先搜索 `test/` 中所有 `.ingest(` 调用点！若无测试期待 `ingest` 放行 `none` 事件，可返回合成的未执行 `Task`（`status: "failed"`, `result: "未通过准入策略：" + verdict.reason`，不写 `this.tasks`、不调 `runTask`），或先核对 [`test/intake.test.ts`](../../../test/intake.test.ts) 与 [`test/duplex.test.ts`](../../../test/duplex.test.ts) 的断言再决定。
- **防呆红线（切勿踩坑）**：
  - **`this.inbox.record(event)` 必须留在 `post()` 第一行（在 `gate()` 之前）**！因为 `meta.mute === true` 的群消息在 `gate()` 会判 `none`，但 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 明确规定静默消息必须进入 `Inbox` 供后续消息通过 `replyToMessageId` 追溯引用链（见 [`test/inbox.test.ts`](../../../test/inbox.test.ts)）。
- **必补单测**：
  1. 在 [`test/intake.test.ts`](../../../test/intake.test.ts) 验证：未授权 `bot` 消息、白名单外被拒消息及重复 `triggerId` 消息经 `post()` 投递后，`router.getConversation(thread)` 为空、`router.isThreadBusy(thread)` 为 `false`、归档会话不会被意外解封；同时 `planAndSubmit` 传入未授权 `origin` 事件时返回 `tasks: []` 不建单。
  2. 在 [`test/router-session.test.ts`](../../../test/router-session.test.ts) 验证：流式模型先吐出编造 `task_123_abc` 触发 `DISPATCH-01` 拦截后，`router.getThreadStreaming(thread)` 被清为 `null`。
- **文档同步与验收命令**：
  - 更新 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 对应描述。
  - 运行：`pnpm typecheck && pnpm test && pnpm build:core && node scripts/batch-probe.mjs && pnpm spec:check && git diff --check`
  - 建议提交：`fix(router): guard post side effects behind intake and clear rejected stream drafts`

---

#### 【施工单 P0-5】消除 `PersonalMemoryStore.primeQueryVector` 跨会话并发覆盖竞态

- **涉及文件**：
  - 源码：[`src/memory-store.ts`](../../../src/memory-store.ts)、[`src/router.ts`](../../../src/router.ts)、[`src/tools.ts`](../../../src/tools.ts)、[`src/server.ts`](../../../src/server.ts)
  - 测试：[`test/p19-embeddings.test.ts`](../../../test/p19-embeddings.test.ts)
  - 规格同步：[SPEC-0003](../../specs/SPEC-0003-context-memory-models-and-persistence.md)（第 2 节 P19 远程 embedding 段）
- **精确修改步骤**：
  1. 在 [`src/memory-store.ts`](../../../src/memory-store.ts) 中：
     - 在 `MemorySearchOptions` 与 `MemoryContextBudget` 接口中各增加可选字段 `queryVector?: Float32Array | null`；
     - 将单槽位 `private remoteQueryVector: { query: string; vector: Float32Array } | null = null` 替换为容量封顶（如 `MAX_PRIMED_VECTORS = 32`）的 `private readonly primedQueryVectors = new Map<string, Float32Array>()`；
     - 修改 `async primeQueryVector(query: string): Promise<Float32Array | null>`：
       - `const q = query.trim(); if (!q || !this.queryEmbedder) return null;`
       - 调用 `const r = await this.queryEmbedder([q])`；成功拿到 `r?.vectors[0]` 时，将其存入 `this.primedQueryVectors`（若 `size >= 32` 先删 `keys().next().value` 最早项）并 `return r.vectors[0]`；
       - 若返回空或抛错：**只删除当前 `q` 在 `primedQueryVectors` 中的旧项（若存在），绝不清空其他并发查询的缓存**，然后 `return null`；
     - 修改 `private resolveQueryVector(query: string, explicit?: Float32Array | null): Float32Array`：若传入了 `explicit`（非 null/undefined）直接返回 `explicit`；否则查 `this.primedQueryVectors.get(query)`，命中则返回；否则返回 `computeLocalEmbedding(query)`；
     - 在 `search(opts)` 中传 `this.resolveQueryVector(q, opts.queryVector)`；在 `buildContextNotes(query, scope, budget)` 中把 `budget.queryVector` 透传给 `this.search({ query, scope, limit: recallLimit, queryVector: budget.queryVector })`。
  2. 在调用点显式传递向量（彻底免状态依赖）：
     - [`src/router.ts`](../../../src/router.ts) `resolveNotes()`：`const queryVector = query.trim() ? await this.memoryStore.primeQueryVector(query) : null;` → `this.memoryStore.buildContextNotes(query, scope, { queryVector })`；
     - [`src/tools.ts`](../../../src/tools.ts) `memory_search`：`const queryVector = await ctx.memoryStore.primeQueryVector(query);` → `ctx.memoryStore.search({ ..., queryVector })`；
     - [`src/server.ts`](../../../src/server.ts) `GET /memories`：`const queryVector = q ? await store.primeQueryVector(q) : null;` → `store.search({ ..., queryVector })`。
- **防呆红线（切勿踩坑）**：
  - 既有单测 [`test/p19-embeddings.test.ts`](../../../test/p19-embeddings.test.ts) 的第 200、244、268 行采用的是旧写法：`await store.primeQueryVector(q); const hits = store.search({ query: q });`（未传 `queryVector` 参数）。由于我们保留了 `primedQueryVectors` Map 并在 `primeQueryVector` 中按 `q` 写入，这些旧单测无需改动即可 100% 原样通过！
- **必补单测**：在 [`test/p19-embeddings.test.ts`](../../../test/p19-embeddings.test.ts) 新增并发用例：用可控延迟的假 `queryEmbedder` 同时发起查询 A（慢，50ms 返回有效向量）与查询 B（快，10ms 返回有效向量或抛错），验证两者完成后各自执行 `search` 均命中正确的预期结果，互不覆盖或清空。
- **文档同步与验收命令**：
  - 更新 [SPEC-0003](../../specs/SPEC-0003-context-memory-models-and-persistence.md) 第 2 节查询向量传递说明。
  - 运行：`pnpm typecheck && pnpm test && pnpm spec:check && git diff --check`
  - 建议提交：`fix(memory): eliminate single-slot race in remote query vector priming`

---

### 阶段 P1：常驻可靠性、取消响应与可观测性（无需新 ADR，按单独立交付）

#### 【施工单 P1-1】解耦 `createModelJudge` 无交互只读权限，并在 `serve.ts` 接入 `Watchdog`

- **涉及文件**：
  - 源码：[`src/watchdog-judge.ts`](../../../src/watchdog-judge.ts)、[`src/serve.ts`](../../../src/serve.ts)
  - 测试：[`test/watchdog.test.ts`](../../../test/watchdog.test.ts)
  - 规格同步：[SPEC-0002](../../specs/SPEC-0002-worker-jobs-and-supervision.md)（第 5.3、5.4 节及源码核对边界）、[架构蓝图](../../architecture/overview.md)
- **精确修改步骤**：
  1. 在 [`src/watchdog-judge.ts`](../../../src/watchdog-judge.ts) 的 `createModelJudge(opts)` 中：
     - 构造判官专用无交互权限器：不再直接把外部 `opts.permissions`（在 CLI 会弹终端交互框、在 `serve` 会触发 `approvals.defer()` 抛 `DeferredToolCallError`）原样塞给 `runAgent`；
     - 在 `PermissionManager`（[`src/permissions.ts`](../../../src/permissions.ts)）若需要可增加只读方法 `getPolicies(): Record<string, PermissionAction>`（返回 `{ ...this.policies }` 浅拷贝），判官据此新建 `new PermissionManager(basePolicies, async () => "deny")`——这样既完整保留用户的 `deny`/`allow` 配置与 `screenCommand` 危险命令黑名单，又保证任何 `ask` 级工具在判官取证时立即静默返回拒绝，**绝不产生 `ApprovalTicket`、绝不抛 `DeferredToolCallError`、绝不打断终端用户**！
  2. 在 [`src/serve.ts`](../../../src/serve.ts) 中：
     - 引入 `Watchdog` 与 `createModelJudge`；
     - 在 `router` 创建之后，构造 `judge = modelHub.isMock ? undefined : createModelJudge({ llm: modelHub.forRole("fast"), registry: toolRegistry, permissions, toolContext: { ...toolContext, commandTimeoutMs: 20_000 } })`；
     - 创建 `watchdog = new Watchdog({ router, intervalMs: 5000, stuckMs: 120_000, abortMs: 600_000, judge, reviewCooldownMs: 120_000, maxReviews: 3, onVerdict: ..., onAbort: ... })` 并调用 `watchdog.start()`；
     - **关键清理**：在 `serve.ts` 停机收尾块（`butler.stop()` 旁）及 `finally` 中确保调用 `watchdog.stop()`！
- **防呆红线（切勿踩坑）**：
  - `serve.ts` 停机时必须调用 `watchdog.stop()` 清理 `setInterval`，否则测试或优雅退出会残留句柄。
  - `modelHub.isMock` 为真（无 API Key 离线模式）时不传 `judge`，让 `Watchdog` 走零成本纯阈值模式，避免拿 `MockFallbackLLM` 输出当判官结论。
- **必补单测**：在 [`test/watchdog.test.ts`](../../../test/watchdog.test.ts) 新增用例：将绑定了 `approvals.defer()` 的 `PermissionManager`（`read_file: "allow"`, `run_shell: "ask"`）传给 `createModelJudge`，当假判官模型先调 `run_shell`（被静默拒绝且 `approvals.listPending()` 仍为空）再调 `read_file` 并返回 `{"verdict":"steer","reason":"卡住","note":"换方案"}` 时，`Watchdog` 正常完成 `steer` 注入而不抛错。
- **文档同步与验收命令**：
  - 更新 [SPEC-0002](../../specs/SPEC-0002-worker-jobs-and-supervision.md) 第 5.3、5.4 节，说明 `serve` 与 CLI 均已启用 `Watchdog` 且判官强制走无交互失败关闭权限。
  - 运行：`pnpm typecheck && pnpm test && pnpm spec:check && git diff --check`
  - 建议提交：`feat(watchdog): enable non-interactive watchdog supervision in serve mode`

---

#### 【施工单 P1-2】长驻进程内存有界淘汰（Tasks / Traces / Jobs）、子进程组清理与退出回收

- **涉及文件**：
  - 源码：[`src/jobs.ts`](../../../src/jobs.ts)、[`src/router.ts`](../../../src/router.ts)、[`src/serve.ts`](../../../src/serve.ts)、[`src/cli.ts`](../../../src/cli.ts)
  - 测试：[`test/jobs.test.ts`](../../../test/jobs.test.ts)、[`test/tasks.test.ts`](../../../test/tasks.test.ts)
  - 规格同步：[SPEC-0002](../../specs/SPEC-0002-worker-jobs-and-supervision.md)（第 2、3 节与恢复边界）
- **精确修改步骤**：
  1. **POSIX 进程组清理与作业自动裁剪（[`src/jobs.ts`](../../../src/jobs.ts)）**：
     - 在 `start()` 中：`const useProcessGroup = process.platform !== "win32";`，`spawn(command, { cwd: opts.cwd, shell: "/bin/bash", stdio: ["ignore", "pipe", "pipe"], detached: useProcessGroup })`；
     - 抽取私有方法 `private killChild(child?: ChildProcess): void`：若 `useProcessGroup && child?.pid`，先 `try { process.kill(-child.pid, "SIGKILL"); return; } catch {}`，再兜底 `try { child?.kill("SIGKILL"); } catch {}`；在超时定时器、`stop()`、`dispose()` 三处统一调用 `this.killChild(record.child)`；
     - 在 `settle()` 通知完所有监听器和 `waiters` 之后，若已结束且 `consumed`（或总已结束数 > 100），调用 `this.prune(100)` 防止常驻内存无限增长。
  2. **任务表与轨迹表有界淘汰 + 低频维护定时器 + `Router.dispose()`（[`src/router.ts`](../../../src/router.ts)）**：
     - 在 `RouterOptions` 增加可选 `maxFinishedTasks?: number`（默认 `200`）与 `maintenanceIntervalMs?: number`（默认 `60_000`，传 `0` 关闭）；
     - 构造时若 `maintenanceIntervalMs > 0`，启动 `this.maintenanceTimer = setInterval(() => { this.reapBackground(); this.expireDrafts(); }, maintenanceIntervalMs); this.maintenanceTimer.unref?.();`；
     - 新增私有方法 `pruneFinishedTasks()`：统计 `status === "done" || status === "failed"` 的任务；收集保护集合 `protectedIds`（包含所有活跃 `TaskGroup` 内的任务 ID，以及 `this.drafts.list()` 中所有未删除草稿的 `draft.taskId`）；若可淘汰的已结束任务数超过 `maxFinishedTasks`，按 `updatedAt` 升序删掉最旧条目（`this.tasks.delete(id)`、`this.traces.delete(id)`、`this.taskOpts.delete(id)`）；在 `runTaskExclusive` 的 `finally` 中调用 `this.pruneFinishedTasks()`；
     - 新增公开方法 `dispose(): void`：`clearInterval(this.maintenanceTimer)` 并调用 `this.jobs.dispose()`。
  3. **入口退出接线**：在 [`src/serve.ts`](../../../src/serve.ts) 的 `finally` 块与 [`src/cli.ts`](../../../src/cli.ts) 的退出收尾处调用 `router.dispose()`。
- **防呆红线（切勿踩坑）**：
  - **`maintenanceTimer` 必须调用 `.unref?.()`**，否则所有创建 `Router` 但未调 `dispose()` 的现有单测会导致 Vitest 挂住无法退出！
  - **`pruneFinishedTasks()` 绝不能删除 `DraftStore` 中仍处于 `ready` 待采用状态的 `draft.taskId`**，否则用户随后调用 `adoptDraft` 会找不到原任务转正！
  - `process.kill(-pid, "SIGKILL")` 在子进程刚退出时可能抛 `ESRCH`，必须包在 `try / catch` 中忽略。
- **必补单测**：
  1. 在 [`test/jobs.test.ts`](../../../test/jobs.test.ts) 验证（`process.platform !== "win32"` 时）：启动派生后台孙进程的命令（如 `bash -c 'sleep 30 & wait'`），`jobs.stop(id)` 后孙进程一并终止，且超过 100 条已完成作业后 `jobs.list()` 自动封顶；
  2. 在 [`test/tasks.test.ts`](../../../test/tasks.test.ts) 验证：`maxFinishedTasks: 5` 时连续跑完 10 个任务后，`router.listTasks()` 只保留最近 5 个（及对应 `getTrace` 被清理），但未过期的投机草稿关联任务不受淘汰影响。
- **文档同步与验收命令**：
  - 更新 [SPEC-0002](../../specs/SPEC-0002-worker-jobs-and-supervision.md) 第 2、3 节关于进程组终止、作业/任务上限淘汰与 `dispose()` 接线说明。
  - 运行：`pnpm typecheck && pnpm test && pnpm build:core && node scripts/batch-probe.mjs && pnpm spec:check && git diff --check`
  - 建议提交：`fix(runtime): bound finished tasks and jobs and clean up child process groups`

---

#### 【施工单 P1-3】全链路 `AbortSignal` 快速唤醒，区分人为叫停与系统超时并扩展 `/retry`

- **涉及文件**：
  - 源码：[`src/jobs.ts`](../../../src/jobs.ts)、[`src/tools.ts`](../../../src/tools.ts)、[`src/web-tools.ts`](../../../src/web-tools.ts)、[`src/agent.ts`](../../../src/agent.ts)、[`src/router.ts`](../../../src/router.ts)、[`src/watchdog.ts`](../../../src/watchdog.ts)、[`src/cli.ts`](../../../src/cli.ts)
  - 测试：[`test/jobs.test.ts`](../../../test/jobs.test.ts)、[`test/watchdog.test.ts`](../../../test/watchdog.test.ts)、[`test/tasks.test.ts`](../../../test/tasks.test.ts)
  - 规格同步：[SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)（`INTAKE-03`）、[SPEC-0002](../../specs/SPEC-0002-worker-jobs-and-supervision.md)（第 1.2、2、4、5.3 节）、[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md)（`/retry` 语义）
- **精确修改步骤**：
  1. **`JobManager.waitNext` 响应 `AbortSignal`（[`src/jobs.ts`](../../../src/jobs.ts)）**：
     - 签名扩充为 `waitNext(timeoutMs?: number, match?: (job: JobInfo) => boolean, signal?: AbortSignal): Promise<JobInfo | undefined>`；
     - 若 `signal?.aborted` 立即返回 `Promise.resolve(undefined)`；在 `Promise` 内注册 `signal?.addEventListener("abort", onAbort, { once: true })`：触发时从 `this.waiters` 移除当前 `waiter`、`clearTimeout(timer)` 并 `resolve(undefined)`；正常结算或超时时执行 `signal?.removeEventListener("abort", onAbort)` 防内存泄漏。
     - 在 [`src/agent.ts`](../../../src/agent.ts) 的三处 `jobs.waitNext(...)`（包括 `runJobTool` 中的 `job_output` 等待，传入 `signal` 参数）全部透传 `signal`；并在 [`src/tools.ts`](../../../src/tools.ts) 的 `ToolContext` 增加可选 `signal?: AbortSignal`，在 `executeToolCall` 调用 `spec.run(args, { ...deps.toolContext, signal })` 时传入（`web_fetch` / `web_search` 可用 `AbortSignal.any([timeoutCtrl.signal, ...(ctx.signal ? [ctx.signal] : [])])` 合并取消）。
  2. **区分 `byPerson` 人为取消与系统自动中止（[`src/router.ts`](../../../src/router.ts)、[`src/watchdog.ts`](../../../src/watchdog.ts)）**：
     - 将 `abortTask` 签名扩展为：`abortTask(id: string, reason = "任务被中止", opts: { byPerson?: boolean } = {}): boolean`；
     - **默认 `const byPerson = opts.byPerson ?? true;`**，仅当 `byPerson === true` 时才设置 `task.stoppedByPerson = true`（若 `byPerson === false` 不置 `stoppedByPerson`）；
     - 在系统自动中止调用点显式传 `{ byPerson: false }`：[`src/watchdog.ts`](../../../src/watchdog.ts) 的两处 `this.router.abortTask(..., { byPerson: false })`，以及 [`src/router.ts`](../../../src/router.ts) 的 `dropDraft` / `expireDrafts` 中止投机任务处。用户手动 `/cancel`、`POST /tasks/:id/cancel`、`cancel_task`、`deleteSession` 保持默认 `{ byPerson: true }`。
  3. **扩展 `Router.retry(target, opts)` 支持按任务 ID 重跑本进程失败任务**：
     - 先保持原有逻辑在 `this.interrupted` 中按 `id` 或数字序号查找（完全兼容旧契约）；
     - 若 `this.interrupted` 未命中且 `target` 不是纯数字（即显式传了 `task_xxx`），在 `this.tasks` 中查找 `id === target && status === "failed" && !hidden` 的任务：命中则沿用其 `goal`、`threadId`、`modelTier`（及 `originThreadId`）新建任务入队并返回，修正 [`src/cli.ts`](../../../src/cli.ts) `onStuck` 文案为“可 `/cancel` 中止后用 `/retry <taskId>` 重跑”。
- **防呆红线（切勿踩坑）**：
  - **`abortTask(id, reason)` 省略第 3 个参数时必须默认 `byPerson = true`**！否则 [`test/intake.test.ts`](../../../test/intake.test.ts) 与 [`test/stage.test.ts`](../../../test/stage.test.ts) 中直接调 `router.abortTask(id)` 测试“用户叫停”的既有断言会失败。
- **必补单测**：
  1. [`test/jobs.test.ts`](../../../test/jobs.test.ts)：启动 `sleep 10` 作业并 `waitNext(10_000, undefined, ctrl.signal)`，50ms 后 `ctrl.abort()`，断言 `waitNext` 在 200ms 内立即返回 `undefined`；
  2. [`test/watchdog.test.ts`](../../../test/watchdog.test.ts)：Watchdog `abortMs` 或判官 `abort` 中止的任务 `task.stoppedByPerson` 为 `undefined`/`false`，`deriveStage` 为 `failed`（而非 `stopped`），且后续人话可触发 `findResumable` 续接；
  3. [`test/tasks.test.ts`](../../../test/tasks.test.ts)：运行期失败或被取消的任务可通过 `router.retry(task.id)` 重新创建任务执行。
- **文档同步与验收命令**：
  - 更新 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0002](../../specs/SPEC-0002-worker-jobs-and-supervision.md)、[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md) 中关于 `stoppedByPerson`、`waitNext` 信号与 `/retry` 的说明。
  - 运行：`pnpm typecheck && pnpm test && pnpm build:core && node scripts/batch-probe.mjs && pnpm spec:check && git diff --check`
  - 建议提交：`feat(agent): propagate abort signal to waits and separate system aborts from user cancels`

---

#### 【施工单 P1-4】向 Worker 注入来源会话近期对话背景，并在 `GET /sync` 暴露轻量步骤轨迹

- **涉及文件**：
  - 源码：[`src/router.ts`](../../../src/router.ts)、[`src/server.ts`](../../../src/server.ts)
  - 测试：[`test/router-session.test.ts`](../../../test/router-session.test.ts)、[`test/client-p12.test.ts`](../../../test/client-p12.test.ts)
  - 规格同步：[SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md)（第 1 节 `/sync` 字段）
- **精确修改步骤**：
  1. **注入来源会话前序对话背景（[`src/router.ts`](../../../src/router.ts)）**：
     - 新增私有方法 `private buildOriginConversationNote(task: Task): string | undefined`：仅当 `this.mode === "llm"` 时，取 `const uiThread = task.originThreadId ?? task.threadId`；从 `this.loadTranscript(uiThread)` 取最近最多 6 条 `user`/`assistant` 消息（过滤空文本，每条压平空白并截断到 200 字，总长不超过 1,200 字）；若非空则返回：
       `【来源会话近期对话背景（仅供参考上下文，具体执行目标以当前 user 指令为准）】\n...`；
     - 在 `runTaskExclusive()` 解析 `runOpts.notes` 之后（且 `!resume && !task.speculative` 时），若有返回值则追加到 `runOpts.notes` 数组。
  2. **`GET /sync` 增加运行中任务的轻量轨迹（[`src/server.ts`](../../../src/server.ts)）**：
     - 在 `GET /sync` 的 `tasks` 数组映射中，当 `t.status === "running" || t.status === "blocked"` 时，附加可选字段：
       ```ts
       recentSteps: router.getTrace(t.id, 5).map((s) => ({
         at: s.at,
         kind: s.kind,
         name: s.name,
         summary: s.summary,
         ...(s.failed ? { failed: true } : {}),
       })),
       ```
       已完成任务不带 `recentSteps`（或省去），保持 `/sync` 载荷精简。
- **防呆红线（切勿踩坑）**：
  - **当 `Boolean(resume)` 为真（延迟审批恢复）时，严禁修改 `notes` 或检查点 `messages`**（恢复路径不重新拼 `notes`，遵守 [ADR-0009](../../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)）。
  - `recentSteps` 不要包含 `TraceEntry.output` 原文，防止 `/sync` 每 450ms 轮询传输大量文本。
- **必补单测**：
  1. [`test/router-session.test.ts`](../../../test/router-session.test.ts)：用户先与 `RouterSession` 直答两轮交代背景约束，第 3 轮触发 `dispatch_worker` 派到新子线程 `th_1`（`originThreadId = "work"`），验证 Worker 模型收到的 `system` 消息中包含前两轮对话背景；
  2. [`test/client-p12.test.ts`](../../../test/client-p12.test.ts)：Worker 正在执行多步工具调用或处于 `blocked` 时，请求 `GET /sync` 可读到 `tasks[0].recentSteps` 数组及工具摘要。
- **文档同步与验收命令**：
  - 更新 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 与 [SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md) 的 `/sync` 字段说明。
  - 运行：`pnpm typecheck && pnpm test && pnpm build:core && node scripts/batch-probe.mjs && pnpm spec:check && git diff --check`
  - 建议提交：`feat(router): inject origin conversation context into workers and expose trace steps in sync`

---

### 阶段 P2：上下文扩展与协议演进（每张施工单须按说明先写 ADR 或按兼容门控落地）

#### 【施工单 P2-1】`RouterSession` 按会话隔离主干历史与 `serve` 非阻塞本地工具护栏

- **前置治理要求**：本任务改变 `RouterSession` 持久化文件布局及 [ADR-0009](../../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 第 12 条的 `serve` 调度层审批策略，动手改代码前须先在 `spec/decisions/` 新建 `ADR-0011-per-thread-router-trunks-and-nonblocking-router-tools.md`（状态 `accepted`，不取代整个 `ADR-0009`，只作为扩展决定引用 `related: [ADR-0009, SPEC-0001, SPEC-0005]`）。
- **涉及文件**：[`src/router-session.ts`](../../../src/router-session.ts)、[`src/router.ts`](../../../src/router.ts)、[`src/serve.ts`](../../../src/serve.ts)、[`test/router-session.test.ts`](../../../test/router-session.test.ts)
- **精确修改步骤**：
  1. **按会话隔离调度主干**：
     - 在 `RouterSession` 中将单一 `private messages: ChatMessage[] | null = null` 改为 `private trunks = new Map<string, ChatMessage[]>()`；
     - 新增 `private trunkKey(targetThread?: string): string`：当 `this.threadId !== "router"`（兼容单测自定义 `threadId`）时沿用 `this.threadId`；否则对 `"default"` 会话优先读 `"router__default"`，若磁盘不存在但存在历史遗留 `"router"` 文件则一次性读取迁移，其他会话使用 `"router__" + targetThread`；
     - `loadMessages(query, targetThread)` 与 `runBatch` 末尾的 `sessions.save(...)` 均按 `trunkKey(targetThread)` 读写，使 `#work` 与 `#life` 的主干历史与 `compactHistory` 摘要彻底物理隔离；
     - 新增 `RouterSession.deleteThreadTrunk(threadId)` 与 `renameThreadTrunk(from, to)`，由 `Router.deleteSession()` 和 `Router.renameSession()` 同步调用；
     - **关键过滤**：在 `Router.listSessionSummaries()` 中（现已有 `if (meta.threadId === "router") continue;`），增加 `if (meta.threadId.startsWith("router__")) continue;`，防止内部调度主干出现在 Web/移动端会话侧栏！
  2. **`serve` 模式下消除调度层本地工具 5 分钟阻塞**：
     - 在 `RouterSessionDeps.tools` 增加可选布尔配置 `nonBlockingAsk?: boolean`（[`src/serve.ts`](../../../src/serve.ts) 设为 `true`，[`src/cli.ts`](../../../src/cli.ts) 保持 `false` 以保留终端原地 `y/n` 审批）；
     - 当 `nonBlockingAsk === true` 时，`runLocalTool()` 调用 `local.permissions.check(...)` **不传** `approvalMode: "blocking"`（而是传专门的不挂起探测或使用无副作用预判：若工具既非 `"allow"` 策略又不在 `listSessionAllowed(threadId)` 内，**不调用 `approvals.defer()` 产生孤儿票据**，直接返回文本：“需要用户授权：调度层不直接阻塞等待审批，请调用 `dispatch_worker` 将该操作派给后台 Worker 发起授权并执行”）。
- **防呆红线**：
  - 绝不能让 `runLocalTool` 真的调用 `approvals.defer()` 留下一张没有检查点的孤儿 pending 票据！必须在产生票据前识别需要 `ask` 并直接返回引导文案。
  - 必须过滤 `router__` 前缀，否则 `GET /sessions` 会多出一堆 `router__work` 脏会话。
- **验收命令**：`pnpm typecheck && pnpm test && pnpm build:core && node scripts/batch-probe.mjs && pnpm spec:index && pnpm spec:check && git diff --check`
- **建议提交**：`feat(router): isolate router session trunks per thread and avoid blocking ask stalls`

---

#### 【施工单 P2-2】`runAgent` 单次循环内工具大输出滚动折叠（Intra-Run Compaction）

- **前置治理要求**：新建 `ADR-0012-intra-run-tool-output-compaction.md`（`related: [SPEC-0002, SPEC-0003, ADR-0009]`），明确循环内消息折叠阈值与检查点兼容约束。
- **涉及文件**：[`src/agent.ts`](../../../src/agent.ts)、[`src/context.ts`](../../../src/context.ts)、[`test/agent.test.ts`](../../../test/agent.test.ts)、[`test/deferred-approval.test.ts`](../../../test/deferred-approval.test.ts)
- **精确修改步骤**：
  1. 在 [`src/agent.ts`](../../../src/agent.ts) 的 `AgentDeps` 或 `AgentRunOptions` 增加可选 `intraRunMaxChars?: number`（默认 `48_000`）与 `keepRecentToolRounds?: number`（默认 `2`）。
  2. 新增纯函数 `compactIntraRunToolOutputs(messages: ChatMessage[], maxChars = 48_000, keepRecentAssistantTurns = 2): number`：
     - 用 [`src/context.ts`](../../../src/context.ts) 的 `estimateChars(messages)` 计算总字符；未超过 `maxChars` 直接返回 `0`；
     - 找出所有带 `tool_calls?.length` 的 `assistant` 消息下标，最后 `keepRecentAssistantTurns` 轮及其后的消息属于“近期活跃轮”，完全不动；
     - 从最早的消息向后扫描保护区之前的 `role === "tool"` 消息：若 `typeof m.content === "string" && m.content.length > 1200 && !m.content.startsWith("【早期工具输出已折叠")`：
       保留头 400 字与尾 300 字，原地替换为：
       `【早期工具输出已折叠（原长 ${m.content.length} 字符，需要细节请按偏移量重新读取）】\n${head}\n…\n${tail}`；
       每折叠一条重新判断总字符，降到 `maxChars * 0.8` 以下即停止。
  3. 在 `runAgent()` 主循环每轮调用 `llm.streamChat` / `llm.chat` 之前调用该函数。
- **防呆红线（生死线，切勿违反）**：
  - **严禁删除 `messages` 数组中的任何元素！严禁删除或修改 `assistant.tool_calls` 或 `tool.tool_call_id`！只能修改旧 `role: "tool"` 对象的 `content` 字符串！** 一旦删掉任何一条 `tool` 消息或破坏 `tool_call_id` 一一对应，OpenAI 与 Anthropic 接口会立即返回 HTTP 400 协议错误，且延迟审批检查点（`DeferredResumeState.messages`）恢复时会彻底崩溃！
- **必补单测**：在 [`test/agent.test.ts`](../../../test/agent.test.ts) 验证连续 8 轮返回 7,500 字工具输出时，早期 `tool` 消息被折叠在预算内且所有 `tool_call_id` 配对完整；在 [`test/deferred-approval.test.ts`](../../../test/deferred-approval.test.ts) 验证折叠发生后触发 `ask` 延迟审批挂起并恢复，上下文与 `tool_call_id` 完好无损。
- **验收命令**：`pnpm typecheck && pnpm test && pnpm spec:index && pnpm spec:check && git diff --check`
- **建议提交**：`feat(agent): compact oversized historical tool outputs within long react runs`

---

#### 【施工单 P2-3】双层长期指令去重与 `config.json` 准入策略打通

- **涉及文件**：[`src/memory-extractor.ts`](../../../src/memory-extractor.ts)、[`src/router.ts`](../../../src/router.ts)、[`src/config.ts`](../../../src/config.ts)、[`src/serve.ts`](../../../src/serve.ts)、[`src/cli.ts`](../../../src/cli.ts)、[`src/server.ts`](../../../src/server.ts)
- **精确修改步骤**：
  1. **双层长期指令去重**：
     - 在 [`src/memory-extractor.ts`](../../../src/memory-extractor.ts) 的 `MemoryExtractorOptions` 增加可选 `listInstructions?: () => string[]`（在 `cli.ts` / `serve.ts` 中接入 `() => runMemory.listInstructions().map((i) => i.text)`）；提炼提示中附上已有 `run_memory` 指令列表，要求模型对已被 `instructions.md` 覆盖的沟通规则输出 `[]` 不再重复写入 L1 `persona`；
     - 在 [`src/router.ts`](../../../src/router.ts) 的 `resolveNotes()` 中，若同时存在 `memoryStore` 与 `runMemory`，把 `runMemory.listInstructions()` 的规范化文本集合作为过滤条件，避免完全相同的句子在「用户核心画像」和「用户指令」两节重复出现。
  2. **打通 `config.json` 与 HTTP `/intake` 准入配置面**：
     - 在 [`src/config.ts`](../../../src/config.ts) 为 `PocketAgentConfig` 增加可选 `intake?: IntakePolicy` 并用 `zod` 校验结构（同时调用 `validateRules` 校验规则合法性）；
     - 在 [`src/cli.ts`](../../../src/cli.ts) 与 [`src/serve.ts`](../../../src/serve.ts) 构造 `Router` 时传入 `intake: config.intake`，并在 `Router` 增加 `getIntake(): IntakePolicy`；
     - 在 [`src/server.ts`](../../../src/server.ts) 增加需鉴权的 `GET /intake`（返回 `{ policy: router.getIntake(), recent: router.recentIntake(50) }`）与 `POST /intake`（调用 `router.setIntake(body)` 校验生效后写回 `config.json`，坏规则捕获异常返回 HTTP 400）。
- **防呆红线**：未配置 `config.intake` 时必须保持 `DEFAULT_INTAKE`（`mode: "auto"`，无名单无规则），确保现有单机无感开箱体验零变化。
- **验收命令**：`pnpm typecheck && pnpm test && pnpm build:core && node scripts/batch-probe.mjs && pnpm spec:check && git diff --check`
- **建议提交**：`feat(intake): wire intake policy config endpoints and deduplicate cross-layer instructions`

---

#### 【施工单 P2-4】`HttpMcpConnection` 会话失效自愈与多服务 MCP 工具按需激活

- **涉及文件**：[`src/mcp.ts`](../../../src/mcp.ts)、[`src/tools.ts`](../../../src/tools.ts)、[`test/life-work-p10.test.ts`](../../../test/life-work-p10.test.ts)
- **精确修改步骤**：
  1. **Streamable HTTP 会话失效自动重握手（[`src/mcp.ts`](../../../src/mcp.ts)）**：
     - 在 `HttpMcpConnection` 中抽取低层单次请求，当 `this.initialized === true && Boolean(this.sessionId)` 时，若 `listTools()` 或 `callTool()` 捕获到 HTTP `404`（MCP 规范中远端重启使 `Mcp-Session-Id` 失效的标准状态码）或明确含 `session` 失效字样的 `400`：重置 `this.initialized = false; this.sessionId = undefined;`，重新执行一次 `await this.ensureInitialized()` 并**仅重试一次**原 RPC 请求。
  2. **多服务工具超阈值按需激活（可选，建议先完成第 1 步或通过 `lazyThreshold = 24` 门控）**：
     - 当 `McpHub` 发现的工具总数 `<= 24` 时保持现有全量注册完全不变（所有既有测试零改动）；
     - 当工具总数 `> 24` 时，将超出的低频服务工具放入 `McpHub` 待激活池，仅向 `ToolRegistry` 默认注册一个 `allow` 级的元工具 `mcp_search_tools({ query })`：模型搜索命中后动态将该工具 `register` 进当前 `ToolRegistry`（同步设置对应 `trust` 权限）并返回其参数说明，下一轮即可直接调用。
- **防呆红线**：重握手重试**最多只允许 1 次**（用布尔参数 `allowReinit = true` 递归时传 `false`），严禁在远端端点本身路径写错恒返 404 时陷入死循环！
- **必补单测**：在 [`test/life-work-p10.test.ts`](../../../test/life-work-p10.test.ts)（或新建 `test/mcp-resilience.test.ts`）用本地 `node:http` 桩模拟远端 MCP 服务重启后对旧 `Mcp-Session-Id` 返回 404，验证 `callTool` 自动完成重新 `initialize` 换取新 `Mcp-Session-Id` 并成功返回工具结果；同时验证永久 404 端点只重试一次即正常报错退出。
- **验收命令**：`pnpm typecheck && pnpm test && pnpm spec:check && git diff --check`
- **建议提交**：`feat(mcp): auto-reinitialize expired http mcp sessions`

---

## 验收、淘汰与去向

- **如何与现行 `SPEC` 保持清晰区分（防混淆原则）**：
  - **未开发前**：所有待办与施工单统一留在本文件（`IDEA-0005`，`status: inbox` / `assessing`），**不提前写进 `current` 状态的 `SPEC-0001`～`SPEC-0006` 正文**，确保阅读 `SPEC` 时看到的始终是当前已生效、可对照代码核验的契约。
  - **逐单开发落地后**：每完成一张施工单并通过全部门禁命令后，在同一次提交中：① 把已实现的真实行为原地同步更新到该施工单指定的 `SPEC` 章节；② 在本文件下方「当前状态与限制」登记已完成施工单编号与提交短哈希。
- **晋升与结项门槛**：
  - `P2-1` 与 `P2-2` 在实施前先按单内说明建立对应 `ADR`；
  - 当 P0 与 P1 全部完成、P2 各子项均已落地或明确标记 `parked`/`rejected` 依据后，将本记录 `status` 更新为 `graduated`，运行 `pnpm spec:index` 与 `pnpm spec:check` 收口。

## 当前状态与限制

- **当前状态**：`graduated`（2026-12-30 建档当天完成全部施工并结项）。
- **已完成施工单进度**：13 / 13。每张施工单均独立通过 `pnpm typecheck && pnpm test`（及施工单要求的 `build:core` / `batch-probe` / `spec:check`）门禁后单独提交并推送 `origin/main`：

  | 施工单 | 提交 | 说明 |
  | --- | --- | --- |
  | P0-1 | `0aba64c` | `sessionAllow` 按 `threadId` 隔离，重命名迁移、删会话回收 |
  | P0-2 | `cafb668` | `RouterSession` 本地工具白名单补入 `load_skill` |
  | P0-3 | `de70ffe` | 投机任务只读白名单 + 审批拒绝包装、超期/淘汰中止、历史隔离与采用回补 |
  | P0-4 | `fafbe5a` | `post()` 副作用延后至准入后、`ingest`/`planAndSubmit` 收口 `none`/`off`/`observe`、DISPATCH-01 拦截清空流式草稿 |
  | P0-5 | `e3d4948` | `primeQueryVector` 单槽竞态改为容量封顶键值缓存 + 显式向量透传 |
  | P1-1 | `b47c733` | 判官无交互失败关闭权限副本；`serve` 接入 `Watchdog` 并在停机时清理 |
  | P1-2 | `cbf80c9` | 任务/轨迹/作业有界淘汰、POSIX 进程组清理、维护定时器与 `Router.dispose()` |
  | P1-3 | `c827151` | `waitNext`/工具层 `AbortSignal` 传播、`byPerson` 区分、`retry` 支持失败任务 ID |
  | P1-4 | `f67c14e` | Worker 注入来源会话近期对话背景、`GET /sync` 运行中任务 `recentSteps` |
  | P2-1 | `39e8b72` | 按会话 `router__<threadId>` 主干隔离（含旧文件迁移与侧栏过滤）、`serve` 非阻塞本地工具护栏；前置 [ADR-0011](../../decisions/ADR-0011-per-thread-router-trunks-and-nonblocking-router-tools.md) |
  | P2-2 | `07d2da8` | `runAgent` 循环内早期超长工具输出原地折叠（48k/保 2 轮/降至 80%）；前置 [ADR-0012](../../decisions/ADR-0012-intra-run-tool-output-compaction.md) |
  | P2-3 | `67f887f` | 双层长期指令去重、`config.intake` 与 `GET/POST /intake` 配置面 |
  | P2-4 | `b8e09d8` | `HttpMcpConnection` 会话失效自动重握手（仅重试一次）；可选第 2 步「超阈值按需激活」**parked** |

- **parked 项与依据**：P2-4 第 2 步（MCP 工具 >24 时按需激活）经源码核实暂不实施——`runAgent`/`runBatch` 在运行开始处一次性快照工具 Schema，中途注册不会进入当轮；`McpHub.connectAll()` 调用时序早于 `ToolRegistry`/`PermissionManager` 构造，元工具闭包无法同时持有两者；热插拔路径与权限覆盖合并顺序需重新设计；动态激活还会引入延迟审批检查点恢复一致性风险。如需推进应先就工具快照/注册时序新建 ADR 再实施。
- **结项证据**：结项时 `pnpm test` 547 passed / 2 skipped（基线 498 起逐单累加），`pnpm spec:check` 30 records 通过；各单偏差点与测试名见对应提交说明。已实现行为的现行契约以 SPEC-0001～SPEC-0005 正文为准，本记录仅作施工档案保留。
