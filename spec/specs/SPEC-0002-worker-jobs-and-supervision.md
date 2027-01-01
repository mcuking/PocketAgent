---
id: SPEC-0002
type: spec
title: 隔离 Worker、全双工后台作业与模型化监督
status: current
date: 2026-12-29
summary: ReAct 执行、延迟审批检查点与恢复、步数与输出预算、后台作业等待与归属、阶段视图、Watchdog 判官与硬阈值兜底。
related: [ADR-0003, ADR-0004, ADR-0009, VER-0003]
---

# 隔离 Worker、全双工后台作业与模型化监督

本文规定 PocketAgent 中**Worker 执行、后台作业、阶段视图与 Watchdog 监督**的现行行为契约。`current` 表示约定有效，不表示所有条款已无差距或通过全环境验收；源码与实际运行用来检验实现是否满足约定，发现差距应修复代码或明确提出需求变更，不按缺陷现状降低要求。本领域兼容演进原地更新本文件，不另建新 SPEC 编号。系统模块关系见[架构蓝图](../architecture/overview.md)，长期取舍见 [ADR-0004](../decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md)，调度侧准入/串行/投机见 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)，工具权限与沙箱见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)。

## 范围与目标用户结果

目标用户与场景：

- **派发长任务的用户**：一次任务里需要跑构建、测试、抓取或等待；期望会话不被三分钟的命令按住，期间还能继续读文件、补充说明或回复“已开始”，命令结束后结果自动回注并收尾。
- **同时跟进多个任务的用户**：并行任务各自的命令结束只能唤醒自己的执行者，不能把别人的任务叫醒后误判“命令没结束”；任务收尾时仍未读完的作业结果也不能失踪。
- **需要知道“现在在等谁”的用户**：`/tasks` 不只有 `done/running`，还要区分叫停、失败、排队、主体已完成但后台命令仍在收尾、在跑、可续待命与隐藏子任务；`/cancel`、`/steer` 的序号与面板一致。
- **无人值守时的操作者**：任务长时间没有**实质进展**时，由一个只做取证的模型判官决定 `continue`/`steer`/`abort`；硬阈值兜底，判官不可用或输出不可解析时不误杀任务；纠偏要抢在下一步决策前生效。
- **调度层自己动手的场景**：Router 的 `run_shell` 也只能“看一眼”——拒绝明确长时间等待、预算 30 秒、同样过权限闸门、同样作为后台作业不阻塞调度轮。

非目标与前置条件：

- **Worker 隔离是进程内执行单元隔离，不是操作系统或安全沙箱**：每个 Worker 是一次 `ReActWorker.run()` 调用，每次运行有独立的消息数组与 `AbortController`；`registry`、`permissions`、`toolContext` 由 Router 注入并由多个任务共享（`PermissionManager` 的会话级 `always` 在共享实例内生效，不是每任务独立授权域）。工具权限、危险命令筛选、文件沙箱与审计归 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)。`JobManager` 子进程以当前用户权限运行 `/bin/bash`，不是受限 shell。
- **作业是内存态**：`JobManager` 的作业、输出、等待者、`orphanJobs`、`traces` 均不落盘；进程重启后不恢复、不补投，运行中的子进程是否存活取决于操作系统与父进程退出行为，不在本规格保证内。任务/会话持久化见 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)。
- **不提供强杀/抢占**：中止是协作式的（`AbortSignal` 在步与步之间检查）；`SIGKILL` 在 POSIX 下发给 `spawn` 子进程所在的整个进程组（`detached` 启动，可连带清理其派生的子孙进程），Windows 只发给直接子进程、不保证后代被清理；也不保证崩溃后临时资源全部回收。
- **模型判官需要模型**：判官的判决质量、延迟与成本未在本规格中验收；本规格保证的是判官可见材料、可用工具、结论解析、限频限量与失败降级路径。
- CLI 与 `serve` 各创建 3 个 `ReActWorker`（`w1`–`w3`），共享同一个 `JobManager`；`serve` 的 Worker 池与 `maxActiveThreads` 等构造见 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md) 与 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)。

| 模块 | 当前职责 | 源码锚点 |
| --- | --- | --- |
| Worker 执行单元 | 有工具时走 `runAgent`，无工具时退化纯文本；`RunOptions.resume` 透传给 `runAgent`（缺工具/权限/工作区配置时带 `resume` 直接抛错）；写 `WorkingMemory` | [`src/worker.ts`](../../src/worker.ts) |
| ReAct 循环 | 步数/迭代上限、工具调用、权限检查、输出截断、循环内工具输出折叠、重复调用拦截、等待自身作业、收尾；`DeferredToolCallError`、`DeferredResumeState` 与恢复续跑 | [`src/agent.ts`](../../src/agent.ts) |
| 延迟审批检查点 | `DeferredCheckpointStore` 保存/加载 ReAct 恢复状态与任务快照（`deferred.json`）；Router 按票据挂起与恢复 | [`src/deferred-checkpoints.ts`](../../src/deferred-checkpoints.ts)、[`src/router.ts`](../../src/router.ts) |
| 后台作业 | `start`/`stop`/超时/输出累计/等待者匹配/结束订阅 | [`src/jobs.ts`](../../src/jobs.ts) |
| 阶段视图 | `deriveStage()` 从任务与作业事实现场推导“在等谁”，含 `waiting_approval`（待授权）；收尾期常量 | [`src/stage.ts`](../../src/stage.ts) |
| 进展留痕 | `TaskTrace` 区分 `lastAt` 与 `lastProgressAt`，判重复动作 | [`src/trace.ts`](../../src/trace.ts) |
| 立即纠偏 | `GuidanceQueue` 与 `GUIDANCE_HEADER` | [`src/guidance.ts`](../../src/guidance.ts) |
| 巡检与判官 | 阈值/模型形态、限频限量、判决解析、取证执行 | [`src/watchdog.ts`](../../src/watchdog.ts)、[`src/watchdog-judge.ts`](../../src/watchdog-judge.ts) |
| 归属与收尾期接管 | `handOffJobs`、`orphanJobs`、`reapBackground`、`guideTask`/`steerTask` | [`src/router.ts`](../../src/router.ts) |
| Router 自用工具 | 拒绝长时间等待、30 秒预算、权限闸门、后台作业 | [`src/router-session.ts`](../../src/router-session.ts) |

## 可观察行为契约

### 1. Worker 与 ReAct 循环

#### 1.1 一次运行的输入与输出

`ReActWorker.run(task, llm, memory, opts)` 分两条路：

- 传入 `registry`、`permissions`、`toolContext` 三者时走完整 `runAgent(task.goal, { llm, registry, permissions, toolContext: { ...toolContext, threadId: task.threadId, scope }, maxSteps: opts.maxSteps ?? 12 }, runOpts)`；`runOpts` 透传 `onDelta`、`onReasoningDelta`、`onToolEvent`、`history`、`notes`、`signal`、`jobs`、`guidance`、`ownerId`、`resume`。
- 三者不齐时退化为纯文本：系统提示 `PLAIN_PROMPT`、可选 history、user 目标；有 `llm.stream` 就流式，否则 `llm.complete`。这条路径不调用任何工具，也不注册作业工具。**若带 `opts.resume` 则直接抛错**“恢复等待审批的任务需要工具、权限与工作区配置，当前运行缺少这些参数”，不会退化为纯文本把目标重做一遍。
- 两条路结束后都写 `memory.set(task.threadId, "lastGoal", task.goal)` 与 `lastAnswer`。`WorkingMemory` 的会话收敛清理见 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)。

`runAgent` 组装的消息顺序：系统提示 `BASE_PROMPT`（说明工具方式、被拒绝不要重试、中文简洁、`run_shell` 是后台作业）；若有 `notes` 追加一条 `已知上下文：...` 系统消息；随后是 `history` 与 `user` 角色的任务目标。**带 `opts.resume` 时不重新拼 system/history/goal/notes**：直接沿用检查点里的 `messages`、`interim`、`steps`、`iterations`、`attempts`、`myJobs`、`pollOnly`（见 1.5 与 3.1）；`opts.history`/`opts.notes` 在恢复路径不参与消息组装。`onDelta` 缺省为空函数，`onToolEvent` 缺省为空函数；`ToolEvent` 的 `phase` 为 `request`、`allowed`、`denied`、`deferred`、`done`、`error`，`tool` 与 `summary` 供 CLI/前端呈现，`output` 在 denied/deferred/done/error 时给出理由或输出（`deferred` 的 `output` 为“等待用户确认”等说明）。

若 LLM 既没有 `streamChat` 也没有 `chat`（都不支持工具调用），`runAgent` 直接退化为纯文本：有 `stream` 用 `stream(messages, onDelta)`，否则 `complete(messages)`；它不会进入下面的循环，也不会伪造工具执行。模型调用若支持 `streamChat` 则优先流式（带 `tools`、`signal`、`onReasoningDelta`、`onDelta`），否则用 `chat`。任务期间模型说出的中间文本（带工具调用的 assistant 内容、以及让出前台等作业时说的话）收集在 `interim`，最终由 `settle(final)` 用空行连接返回；只有工具调用、没有文本的轮次不产生 interim。

#### 1.2 循环、步数与三道刹车

循环条件是 `while (steps < maxSteps && iterations < maxSteps * 3 + 6)`；每轮 `iterations++` 后先 `ensureAlive()`，再 `guidance.drain()`（见第 5 节），然后调用模型。

**无工具调用分支**（模型给出最终文本或“我要先等结果”）：

- 若启用了 `jobs`，且手上已有已结束未消费的结果（`settled`）或自己的作业仍在跑（`hasRunningMine()`）：把本轮文本收进 `interim` 并写入 assistant 消息；若没有已结束结果，则 `await jobs.waitNext(opts.jobWaitMs ?? 10min, job => myJobs.has(job.id), signal)` 只等自己的作业（任务中止时立即返回 `undefined`，见第 2 节）；随后 `drainSettled()` 注入结果；注入数大于 0 就 `continue` 回到模型；否则（等到上限仍无结果）返回 `settle("<本轮文本>\n\n（后台作业仍在运行：<仍在跑的 job id，或“无”>）")`，作业继续在后台跑。
- 否则直接 `return settle(response.content)`。

**有工具调用分支**：把 assistant 消息（`content` + `tool_calls`）压入历史；本轮文本若有则进 `interim`。`pollOnly` 为“启用了 jobs 且本轮所有工具调用都在 `JOB_MGMT_TOOLS`（`job_output`、`list_jobs`、`stop_job`）中”。逐个处理调用：

1. `ensureAlive()`；
2. 以 `工具名:原始 arguments 字符串` 为键在 `attempts` 里计数；`times > MAX_IDENTICAL_CALLS`（3）时**在权限检查与执行之前**拦下，写入一条 tool 消息：“同一次调用已经重复 3 次，已阻止再次执行。原样重试不会改变结果：换一种做法（改参数、缩小范围、分批），或者基于现有信息直接给出结论并说明卡在哪。”——即同名同参调用最多真执行 3 次，第 4 次起不再执行；
3. 否则 `executeToolCall()`；执行前后对比 `jobs.list()` 的 id 集合，新出现的作业加入本次运行的 `myJobs`；
4. 把返回文本作为 `role: "tool"` 消息压回历史。

一轮工具调用处理完后，若 `pollOnly` 为假则 `steps++`；纯管理作业的轮次不消耗步数，只消耗 `iterations`（宽松上限 `maxSteps * 3 + 6`）。

第 2–4 步由 `runOneCall()` 执行。`executeToolCall()` 抛出 `DeferredToolCallError` 时，本轮循环立即中止：`runAgent` 把 `pendingCalls` 截到“当前调用及之后还没执行的并行调用”（含当前调用），附上此刻的完整恢复状态再抛出；当前调用不写 tool 结果、后续调用不执行、`steps` 不在本轮递增，交给上层保存检查点（1.5 与 3.1）。恢复 Run 的第一个 pending call 不走 `attempts` 重复计数，其余调用照常计数。

**循环退出后的收尾**（步数耗尽或迭代上限到达）：若启用了 `jobs` 且自己的作业仍在跑，先等最多 `Math.min(jobWaitMs ?? 10min, 120_000)`（即最多 2 分钟），循环里每次最多等 15 秒并 `drainSettled()`，到时后再 `drainSettled()` 一次把已有结果收进上下文；随后无论如何追加一条 user 消息“工具调用步数已达上限。请基于目前掌握的信息直接给出结论，不要再调用工具。”，并以 `toolChoice: "none"` 再调一次模型（`streamChat` 优先，否则 `chat`），返回 `settle(final.content)`。这是“到顶不是硬切断，而是让它把已知信息说出来”；若 2 分钟内作业尚未结束，收尾只基于已收进的结果与已知信息，不等待无限长。

**三个上限/刹车的关系**：`maxSteps`（默认 12，来自 `config.maxToolSteps`，经 Router 的 `RunOptions.maxSteps` 传入）限制“真动手”的轮次；`iterations` 上限限制含等待/查作业在内的总模型调用轮次；`MAX_TOOL_OUTPUT = 8000` 限制单次非作业工具结果长度；`MAX_IDENTICAL_CALLS = 3` 限制同名同参重复。`ensureAlive()` 在每轮循环开始与每个工具调用之前检查 `signal.aborted`，命中即抛“任务已被中止（可能是长时间无进展，或你手动取消）”。它不在工具执行中途强制打断；但 `waitNext` 等待会响应 `signal` 立即返回 `undefined`（见第 2 节），协作式中止在下一个检查点生效，不再空等本次等待超时。

**循环内工具输出折叠（Intra-Run Compaction）**：`MAX_TOOL_OUTPUT` 只截单次结果，循环内累积仍需一道总闸门。每轮调用模型之前，`compactIntraRunToolOutputs(messages, intraRunMaxChars ?? 48_000, keepRecentToolRounds ?? 2)` 用 `estimateChars()` 粗估总字符，超过预算才动手：找出所有带 `tool_calls` 的 assistant 轮，最近 `keepRecentToolRounds` 轮（默认 2）及其后消息属“近期活跃轮”完全不动；从最早向后扫描保护区之前的 `role: "tool"` 消息，对超过 1,200 字符且未带折叠标记的 `content` 原地替换为「`【早期工具输出已折叠（原长 N 字符，需要细节请按偏移量重新读取）】`＋头 400 字＋`…`＋尾 300 字」，每折一条重新估算，降到 `maxChars * 0.8` 以下即停。**生死线**：绝不删除 `messages` 中的任何元素，绝不改写 `assistant.tool_calls` 或 `tool.tool_call_id`——否则 OpenAI/Anthropic 协议立即报 HTTP 400，且延迟审批检查点（1.5、3.1）恢复会崩溃；折叠只原地缩短旧 tool 消息的 `content` 字符串，因此挂起前/后的检查点仍是合法消息序列。长期取舍见 [ADR-0012](../decisions/ADR-0012-intra-run-tool-output-compaction.md)；跨任务的会话历史压缩归 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md) 的 `compactHistory()`，两者作用时机与阈值互相独立。

#### 1.3 工具执行与权限闸门

`executeToolCall()` 的顺序：

- `job_output`、`list_jobs`、`stop_job` 是运行循环内置的作业管理工具，直接走 `runJobTool()`，**不经过**注册表与 `PermissionManager`（它们只能读写本进程作业表，不能执行命令或改文件）。
- 其他调用先在 `registry.get(name)` 查工具；未知工具返回“错误：没有名为 X 的工具”。参数不是合法 JSON 返回“错误：工具参数不是合法 JSON，请重新生成”。`summarize()` 失败时用 `工具名 + 参数前 80 字` 兜底。
- 先 `emit({ phase: "request" })`，再走权限闸门：普通调用 `await permissions.check({ tool, summary, args }, { signal, taskId: ownerId, threadId })`；恢复 Run 中已获审批的第一个 pending call 改为 `await permissions.checkResolved(req, approved.decision, ctx, approved.reason)`（见 1.5 与 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) `DEFER-01`）。若 `outcome.deferred` 存在，`emit({ phase: "deferred" })` 并抛 `DeferredToolCallError`，**不执行**工具、不写 tool 结果；`decision === "deny"` 时 `emit denied` 并返回“已被拒绝：<原因>。请不要重复调用，改用其他方式或直接说明。”，**不执行**工具。
- `allow` 后 `emit allowed`。启用了 `jobs` 且工具名为 `run_shell` 时走 `startShellJob()`（后台作业）；否则 `await spec.run(args, toolContext)`，结果超过 `MAX_TOOL_OUTPUT = 8000` 截断并附“输出过长，已截断，共 N 字符”；空输出返回“（无输出）”。抛错时 `emit error` 并返回“工具执行失败：<message>”。

**权限闸门在 Worker 与 Router 共用。** Worker 的每个非作业管理工具调用都过 `PermissionManager.check()`；Router 的本地工具（`router-session.ts::runLocalTool`）也先 `permissions.check()`，被拒时返回“已被拒绝：…不要重复调用…”，且 Router 的 `run_shell` 先 `check()` 再 `jobs.start()`；**不存在“Router 自己动手就绕过权限”的旁路**。默认策略、危险命令黑名单 `screenCommand()`、文件沙箱 `resolveInsideWorkspace()`、TTY/非 TTY 审批差异、`audit.jsonl` 记录等细节见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)。CLI 下判官取证也传入并复用同一 `PermissionManager`（见第 5 节）。

`startShellJob()` 的契约：`args.command` 为空返回“错误：command 不能为空”；`cwd` 为 `args.cwd`（缺省 `.`）经 `resolveInsideWorkspace(toolContext.workspace, ...)` 解析，越界抛错并作为工具失败回灌；`cap = toolContext.jobTimeoutMs ?? 10min`，`asked = Number(args.timeoutMs)`，`timeoutMs = Number.isFinite(asked) && asked > 0 ? Math.min(asked, cap) : cap`（模型可声明更短，但不能超过 `jobTimeoutMs`）；`jobs.start(command, { cwd, owner: ownerId ?? "worker", timeoutMs })`；返回文本以 `已启动（Started）：<job id>` 开头，附命令、`超时上限：Ns`（若请求被收敛会注明“你要求的 Ns 已按上限收敛”），并说明可以继续读文件/回复、结束后会有“后台作业结果”消息、可用 `job_output`/`stop_job`。

没有启用 `jobs` 时（例如模型判官、或无作业依赖的调用方），`run_shell` 走 `src/tools.ts` 的同步实现：`exec(command, { cwd, timeout: commandTimeoutMs, maxBuffer: 4MiB, shell: "/bin/bash" })`；被超时杀死（`killed`）时抛“命令超时（Nms）已终止。不要原样重试：缩小范围、分批执行，或换一条更快的命令；也可以先给出目前掌握的部分结论。”；非零退出抛“命令退出码 N”并附截断到 2000 字的输出。这是“同步工具等人”的等待，不是后台作业预算。

#### 1.4 作业管理工具的行为（`runJobTool`）

- `list_jobs`：输出所有作业的 `id status command前80字`，每行一条；无作业时“当前没有后台作业”。`emit` 为 `allowed`→`done`。
- `stop_job`：`jobs.stop(id)` 成功返回“已终止 <id>”，否则“没有在跑的作业 <id>”。
- `job_output`：
  - 找不到作业返回“没有找到作业 <id>”。
  - 作业仍在跑时：`waitMs = Number(args.waitMs ?? 30_000)`；有限值夹到 `[0, 300_000]`，非有限值用默认 `30_000`；为 0 表示立刻返回。`waitMs > 0` 时 `await jobs.waitNext(waitMs, j => j.id === jobId, signal)`（任务中止时立即返回，见第 2 节），等待期间 `emit allowed`（摘要标注“等待中”）。等到结束就继续读输出；仍未结束则返回“作业 <id> 仍在运行（已等 Ns）。命令本身没出错，只是还没结束；不要反复轮询，稍后再读或用 stop_job 终止。”并以 `\n` 附 `job.output` 最后 1200 字（没有则“（暂无输出）”）。这段“命令没出错、只是还没结束”的文案是为了防止模型误判“命令挂了”另起一条。
  - 读取输出：`offset = Math.max(0, Number(args.offset ?? 0))`；`limit = Math.max(1, Math.min(20_000, Number(args.limit ?? 4000)))`；`slice = output.slice(offset, offset + limit)`；若 `offset + limit < output.length` 附“还有 N 字，用 offset 继续读”；返回 `作业 <id> 状态=<status> 退出码=<code 或“运行中”>\n<slice 或“（无输出）”><续读提示>`。
  - 因此默认一次读 4000 字、最多 20,000 字；一次调用等到终态/超时，而不是让模型逐轮轮询。`job_output` 按 id 读取进程内任意已知作业；归属限定只发生在 `runAgent` 的等待分支（`myJobs` 谓词），不在读取时校验。

#### 1.5 延迟审批：Worker 侧挂起与恢复（`DeferredToolCallError` / `RunOptions.resume`）

延迟审批（deferred tool call）把“等用户点允许”从挂住的 Worker 里拿出来：`ask` 级工具被挂起时保存一份 ReAct 检查点、结束本轮 Run、释放 Worker，审批结果回来后再从原处继续同一个任务/会话。本节只规定 Worker/ReAct 侧；检查点存储、路由、持久票据与审批事件见 3.1 与 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) `DEFER-01`，取舍见 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)。

- **`DeferredToolCallError`。** 携带 `ticketId`、`tool`、`summary`、`args`、`callId`，以及仅由 `runAgent` 抛出的完整可恢复状态 `state?: DeferredResumeState`。`executeToolCall()` 遇到 `outcome.deferred` 时发出 `deferred` 事件并抛出无 `state` 的错误；`runAgent` 捕获后用 `withResumeState(err, remaining)` 生成带 `state` 的新错误再上抛——不能被普通工具执行的 catch-all 当成失败吞掉。错误文案为“工具 <name> 等待用户确认（票据 <id>）”。
- **`DeferredResumeState` 字段。** `messages`（截止挂起时刻的完整模型上下文，已含 assistant 的 `tool_calls` 与挂起调用之前已完成的前序工具结果）、`pendingCalls`（从被挂起调用开始、含同一 assistant message 中排在它后面的并行调用）、`ticketId`、`approval`（保存检查点时占位为 `deny`，恢复前由审批结果覆盖，失败关闭）、可选 `approvalReason`、`interim`、`steps`、`iterations`、`attempts`、`myJobs`、`pollOnly`（被挂起那一轮是否只调用作业管理工具）。
- **恢复循环。** `runAgent` 收到 `opts.resume` 时不重建 system/history/goal：先按序执行 `resume.pendingCalls`：第 0 个调用以 `{ decision: resume.approval, reason: resume.approvalReason }` 走 `checkResolved` 复核后执行；第 1..n 个正常走权限闸门，可能在同意前再次触发 deferred（此时再次抛出带新状态的 `DeferredToolCallError`，`pendingCalls` 截到新的挂起调用）。已完成的调用不在 `pendingCalls` 中，不会重放。`pendingCalls` 全部处理完后，若 `pollOnly` 为假则 `steps++`（补记被挂起那一轮），然后进入正常 ReAct 循环；`iterations`、`attempts` 从检查点继续。若当前 LLM 既无 `streamChat` 也无 `chat`，恢复直接抛错“当前模型不支持工具调用，无法恢复等待审批的任务”，不退化成纯文本。
- **作业与恢复。** 同进程恢复时，`resume.myJobs` 中的后台作业若已结束且未 `consumed` 会被放回 `settled` 补投；仍在跑的通过 `onSettled` 与 `waitNext` 重新等待；`myJobs` 之外的新作业照常加入。**跨进程重启后 `JobManager` 是空的内存表**：检查点里的 `myJobs` 找不到作业对象，直接跳过，作业输出与结果无法补投（见“失败、并发与恢复语义”）。`pollOnly` 沿用检查点值，决定恢复后第一轮是否补记步数。
- **恢复的两种入口。** Router 在恢复 `decided` 检查点时把 `DeferredResumeState` 放进 `RunOptions.resume`（经 `ReActWorker.run` 透传）；`approval` 为 `allow`/`always` 时第 0 个调用执行，`deny` 时 `checkResolved` 按拒绝返回原因，模型收到拒绝/超时/取消说明后正常收尾。恢复仍要求完整的工具、权限与工作区配置；缺配置时 `ReActWorker.run` 在进入纯文本退化前抛错。
- **验证边界。** `test/deferred-approval.test.ts` 以假 LLM 覆盖挂起/恢复/并行调用/再次 defer/作业补投/恢复失败；`test/deferred-liveness.test.ts` 覆盖恢复中的长任务不阻塞 RouterSession。均为进程内与临时目录，不证明真实进程强杀/断电、真实长任务或真实模型行为。

### 2. 后台作业管理器 `JobManager`

`JobManager` 是 Router 与所有 Worker 共享的进程内作业表；它只做执行、状态与等待，不决定投递方式（投递归 Router/`runAgent`）。

**启动。** `start(command, { cwd, owner?, threadId?, timeoutMs?, maxOutput?, onOutput? })` 立即返回 `JobInfo`，id 为 `job_<Date.now()>_<递增序号>`。用 `spawn(command, { cwd, shell: "/bin/bash", stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" })` 启动：POSIX 下子进程自成进程组首领，终止时可整组 `SIGKILL`（见下）；Windows 无进程组语义，退化为只杀直接子进程。`stdout`/`stderr` 的 chunk 以 UTF-8 写入 `output`（交错累计），普通输出累计到 `maxOutput`（默认 **20,000** 字符）后不再追加（`onOutput` 仍收到原始 chunk；超时/停止/启动失败的说明会继续追加到输出尾部）；`timeoutMs` 缺省 `DEFAULT_JOB_TIMEOUT_MS = 10min`；初始 `status: "running"`、`code: null`、`consumed: false`。

**状态与终止。** 状态取 `running`、`done`、`failed`、`stopped`：

| 事件 | 状态 | 输出/副作用 |
| --- | --- | --- |
| 子进程 `error` | `failed` | 追加“启动失败：<message>”，`code = null` |
| 子进程 `close(code)` | `code === 0` 为 `done`，否则 `failed` | `code` 记录退出码；`endedAt` 记录结束时间 |
| 超时定时器（`timeoutMs > 0`） | `failed`，`timedOut: true` | 追加“（超时 Nms，已终止）”，经 `killChild()` 终止子进程；定时器 `unref()` 不拖住退出 |
| `stop(id, reason = "已手动终止")` | `stopped` | 仅对 `running` 生效；追加“（<reason>）”，经 `killChild()` 终止子进程；返回 true/false |

`finish()` 只对 `running` 生效一次，避免 `close`/超时/`stop` 重复结算；结算时调用 `settle(record)`：先快照，再逐个通知 `onSettled` 监听器（每个 `try/catch`，订阅方异常不影响收尾），最后唤醒匹配的等待者。终止统一走私有 `killChild(child)`：POSIX 下先 `process.kill(-child.pid, "SIGKILL")` 整组强杀——shell 之后派生的子孙进程一并带走（子进程刚退出时进程组可能已不存在，`kill(-pid)` 抛 `ESRCH` 属正常竞态，忽略）；随后兜底 `child.kill("SIGKILL")`（Windows 与进程组失败时的路径）。超时定时器、`stop()`、`dispose()` 三处共用此入口。

**等待。** `waitNext(timeoutMs?, match?, signal?)` 的语义是“等下一个**匹配**的作业结束”：

- 如果没有在跑的作业（`runningCount === 0`），立即 `resolve(undefined)`；不会挂住。
- 传入 `match` 时，`settle()` 只唤醒 `match(snapshot)` 为真的等待者，其余原样保留；`match` 缺省则匹配所有。
- 到点只摘掉自己并 `resolve(undefined)`，不影响其他等待；定时器 `unref()`。
- 传入 `signal` 时：信号已中止立即 `resolve(undefined)`；等待期间信号触发（任务被取消）同样只摘掉自己并 `resolve(undefined)`，正常结算或超时时摘除 `abort` 监听防止泄漏。`runAgent` 的三处等待（让出前台等结果、步数耗尽收尾等待、`job_output` 等到终态）都透传任务级 `signal`。
- 这是“只等自己的作业”的基础：`runAgent` 传 `(job) => myJobs.has(job.id)`；`job_output` 传 `(j) => j.id === jobId`。历史事故中曾用全局等待表导致“别人的命令结束把我叫醒、醒来没有自己的结果就提前收尾”，修复与此契约的回归见 `test/jobs.test.ts` 与 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md) 的归属说明。

**其他接口。** `list()`/`get(id)` 返回 `JobInfo` 快照（含输出；每次读取构造新对象）；`claim(id)` 置 `consumed = true`（表示结果已被发起方消费，避免重复汇报）；`runningCount` 统计 running；`prune(keep = 50)` 清理已结束作业、保留最近 N 条；`dispose()` 对仍在跑的作业经 `killChild()` 终止并标 `stopped`、清定时器、清空作业表与等待者。**作业表自动有界**：`settle()` 在通知完监听器与等待者之后，若刚结束的作业已被消费（`consumed`）或已结束总数超过 100，自动 `prune(100)`——常驻进程的作业表不会无限增长（回归锚点：`test/jobs.test.ts` 的自动封顶用例）；`dispose()` 由 `Router.dispose()` 在 `serve` 停机 `finally` 与 CLI 退出收尾中调用（见第 3 节），退出路径会终止仍在跑的后台作业及其进程组，而不再依赖操作系统收养。`writeJobLog()` 目前仍是未被主路径调用的导出 API。`renderJobEvent(job, clip = 1200)` 生成注入会话的简讯：标题按状态/`timedOut` 区分“后台命令已完成 / 已终止 / 超时被终止（超过时间预算）/ 失败（退出码 N）”，附 `作业=<id> 目录=<cwd 的 basename>` 与正文（超过 `clip` 截断并注明“共 N 字，用 job_output 取全文”）。因此作业原始输出最多约 2 万字，注入模型的事件只带 1200 字，细节用 `job_output(offset/limit)` 分段取。

### 3. 作业归属、等待与收尾期

**`runAgent` 只消费自己的作业。** 进入循环前注册 `jobs.onSettled(job => { if (myJobs.has(job.id)) settled.push(job); })`，`finally` 注销；`myJobs` 只记本次运行内新启动的作业 id（每次工具执行前后对比 `jobs.list()` 的集合差）；`drainSettled()` 每次取出一条 `settled`，`jobs.claim(id)` 标已消费，并向 `messages` 注入 `user` 消息 `【后台作业结果】\n${renderJobEvent(job)}`。`settled` 与“仍在跑”两个状态都要看：作业可能在模型说最后一句话之前就结束，只判断“还有没有在跑”会丢掉已结束的结果；`drainSettled()` 返回注入条数，>0 时继续下一轮推理，否则按第 1.2 节返回“仍在运行”。

**任务收尾后的作业交接（`handOffJobs`）。** 仅在 `Router` 的 `mode === "llm"` 时生效；`program` 形态直接返回，没有 orphan 接管与补投。在任务 `finally` 中，遍历 `jobs.list()`，对 `owner === task.id` 且 `!consumed` 的作业：

- 仍在跑的：登记到 `orphanJobs`（`{ taskId, threadId: originThreadId ?? threadId, since: Date.now() }`）；`onSettled` 收到其结束事件时删除登记并 `deliverJobResult(job, taskId, threadId)` 补投。
- 已经结束但没被消费的：汇总走 `deliverJobResults(done, taskId, replyThread)`。

`deliverJobResults()` 先把这些作业 `claim()`（避免下一次交接重复投），用 `renderJobEvent` 拼正文，向常驻会话 `offer` 一条 `callback` 事件：“任务 `<id>` 收尾时仍有作业在跑，现已结束（共 N 个）：\n<正文>”，`meta` 带 `jobIds`/`taskId`。这样“任务标成 done、命令还在跑”的窗口里结果不会丢，用户也会在后续回调中看到结论。历史/回归锚点：`test/duplex.test.ts` 的“任务收尾了但命令还在跑：结果补投回来，不会凭空消失”。

**收尾期上限 `BACKGROUND_GRACE_MS = 30min`。** `Router.reapBackground(capMs = 30min)` 在每次 `pump()` 开头被调用，同时由 Router 的低频维护定时器周期触发（见下）：遍历 `orphanJobs`，若 `now - since >= capMs`：作业仍在跑 → `jobs.stop(jobId, "收尾期后台命令超过时间上限")`（`stopped`，输出含该原因，`onSettled` 随后补投 callback）；作业已结束 → 只删除 orphan 记录（结束事件已由 `onSettled` 处理）。返回被终止的 job id 列表。`test/tasks.test.ts` 以 `reapBackground(0)` 断言“收尾”阶段后超期被掐掉并留下原因。注意：30 分钟是检查时的口径而非独立定时器；维护定时器把最坏延迟收敛到约一个维护间隔，但定时器关闭（`maintenanceIntervalMs: 0`）且没有 `pump()` 的安静进程里，终止时机会晚于 30 分钟。

**Router 的低频维护定时器与任务表有界淘汰。** `RouterOptions.maintenanceIntervalMs`（默认 `60_000`，传 `0` 关闭）为真时构造即启动 `setInterval(() => { reapBackground(); expireDrafts(); }, interval)` 并 `unref()`——定时器不拖住进程退出，未调 `dispose()` 的嵌入方/测试也不会因此挂住；它让长时间没有任务动静的安静进程也能回收超期收尾作业与超期草稿。`RouterOptions.maxFinishedTasks`（默认 `200`）给任务表封顶：`runTaskExclusive()` 的 `finally` 顺带调用 `pruneFinishedTasks()`，统计 `done`/`failed` 任务，超出上限时按 `updatedAt` 从旧到新删除 `tasks`/`traces`/`taskOpts` 条目；两类任务受保护不淘汰——仍在活跃 `TaskGroup` 内的子任务（聚合未完成），以及 `DraftStore` 未删除草稿（含 `ready` 待采用）的关联任务（删了 `adoptDraft` 会找不到原任务转正）。`Router.dispose()` 负责退出收尾：`clearInterval` 维护定时器并调用 `jobs.dispose()`（终止仍在跑的后台作业及其进程组）；`serve` 停机 `finally` 与 CLI 的 `/exit` 与 `rl close` 退出收尾均已接线，`dispose()` 幂等可重复调用。

**Router 自己的作业。** Router 的 `run_shell` 以 `owner: "router"`、`threadId: 当前批次 Thread ?? 工具上下文 threadId` 启动。其 `onSettled` 回调（`mode === "llm"` 且非 orphan）不进入 `orphanJobs`，而是直接 `offer` 一条 `callback` 事件（正文 `renderJobEvent(job)`，`meta.jobId`/`status`）给常驻会话，让它决定如何转述；因此 Router 自己起的命令也不会拖住调度轮。`program` 形态没有常驻会话，Router 的 `run_shell` 通常也不会被调用（`RouterSession` 才暴露该路径）。

### 3.1 延迟审批：`blocked` 任务、Worker 释放、同会话串行与 `runTaskExclusive` 收尾边界

- **捕获与保存检查点。** `runTaskExclusive()` 在 `catch` 中识别 `DeferredToolCallError` 且 `err.state` 存在，调用 `blockTaskOnDeferred(task, err)`：以 `{ ticketId, tool, summary, args, callId, task: snapshot, resume }` 调用 `DeferredCheckpointStore.save()`，其中 `task` 快照为 `{ ...task, status: "blocked", result: undefined, waitingFor: "等待你确认 <tool>（<summary>）", updatedAt }` 且 `resume` 的 `approval` 强制为 `deny`。保存成功后登记 `deferredThreads`（threadId → ticketId）与 `deferredTaskTickets`（taskId → ticketId），设置 `task.status = "blocked"`、`task.result = undefined`、`task.waitingFor`，并把 UI 思考态置为“等待授权：<summary 或 tool>”。同一任务/线程若已有旧检查点（恢复后再次 defer），新检查点落盘后会移除旧记录。保存失败返回 `false`：任务按 `failed` 收尾、`result` 说明“无法保存延迟审批检查点，未进入等待审批：…”，并调用 `onCancelDeferred(ticketId)` 撤销票据，绝不停在“看似在等审批”的状态。若 `abortTask()` 恰在 defer 返回与检查点保存之间把 `task.stoppedByPerson` 置位，则补做清理：删检查点/`deferredThreads`/票据标记、任务 `failed`（“任务被中止”）、撤销票据。
- **释放与收尾边界。** `runTaskExclusive()` 的 `finally` 照常释放 `workerBusy`/`threadBusy`、清理 `AbortController`/`GuidanceQueue`/`RunOptions`、删除 `taskOpts`/`guidance` 并 `emit`，并无条件调用 `pruneFinishedTasks()` 做任务表有界淘汰（见第 3 节）。若 `task.status === "blocked"`，本次 Run **不执行** `handOffJobs`、`maybeConvergeThread`、`settleGroup`、投机草稿收尾、`notifyRouter`、program 模式的 `emitReply`/思考态关闭；也不删除刚保存的检查点。它仍执行 `finishRecovery(task)`（若是恢复 Run）与 `pump()`，随后回调 `onDeferred?.(task, ticketId)`（`serve` 用来打印“等待授权”日志）并消费极窄竞态下早到的审批决定（`earlyApprovalResolutions`，保存检查点前就已被同步 decide 的票据）。非 `blocked` 的收尾（含恢复 Run 正常完成或失败）会清理 `deferredTaskTickets` 对应检查点后再执行既有的作业交接、聚合、草稿、通知与 `emitReply`。恢复中的任务以 `done`/`failed`/取消收场后，检查点与票据标记一并清理。
- **同会话串行、跨会话并行。** `blocked` 任务已结束本轮 Run、不在 `threadBusy` 中，因此额外用 `deferredThreads`/`resumingThreads` 保护同会话串行：`pump()` 跳过仍等待审批或正在恢复的会话（只放行“恢复任务自己”，即 `resumingTasks.has(task.id)`），同会话排队的任务与 Fast Path 新事件继续等待；`hasActiveTask`、`hasActiveTaskForUiThread`、`countActiveThreads`、`listThreads`、`isBusy()` 都把 `blocked` 计入活跃；`steerTask()` 允许对 `blocked` 任务排后续任务；等待审批/恢复期间不覆盖“等待授权”的思考态提示。`abortTask(id, reason)` 对 `blocked` 任务（以及已决定恢复但仍在 `queued` 的任务）走 `cancelBlockedTask()`：清除 `deferredThreads`/`deferredTaskTickets`、移除检查点与恢复标记、删除 `taskOpts`/`guidance`、任务置 `failed`（`stoppedByPerson`，`result = reason`，`waitingFor` 清空）、`emit`、`handOffJobs`、`maybeConvergeThread`、调用 `onCancelDeferred(ticketId)` 撤销票据、清思考态并 `pump()`；先清检查点再撤销票据，保证 `cancelDeferred` 同步广播 `resolved` 时迟到决定也不会恢复已取消任务。删除会话会中止其 `running`/`queued`/`blocked` 任务并清理该会话的检查点与票据；重命名会话会同步迁移 `deferredThreads`/`resumingThreads` 与检查点中的任务快照 threadId。其它会话的 Worker 与 `RouterSession` 事件处理不受等待审批或恢复中的长任务阻塞。
- **恢复入口与等待。** `resumeDeferredApproval(ticketId, decision?)` 对检查点不存在、任务已取消/已结束、任务正在运行/排队、已有恢复在跑都做幂等 no-op；需要时从检查点快照重建同一 `id`/`threadId`/`goal` 的任务（删旧 `workerId`、恢复 thread 历史、从 `interrupted` 列表移除同 id），把任务置 `queued`、`emit`、更新思考态，再 `pump()` 走唯一执行入口 `runTask` 启动恢复 Run；抢不到 Worker 时留在 `queued` 等下一次 `pump()`。`resumeDeferredApproval()` 的 Promise 由 `recoveryWaiters` 在 `finishRecovery(task)`（恢复 Run 结束或再次 `blocked`/取消时调用）兑现。
- **启动恢复。** `recoverDeferredApprovals({ pendingTicketIds? })` 读取全部检查点：同一任务多条只信最新（`updatedAt` 最大，等时取较新 `createdAt`），其余清掉；`FileTaskStore.save()` 只保留 `queued`/`running`/`interrupted`，`blocked` 任务不在 `tasks.json` 中，跨重启的 `blocked` 任务由 `deferred.json` 的任务快照重建（`Task.waitingFor` 也是瞬态字段，不落盘）；已取消/已结束任务的残留记录清理；`running`/`queued` 任务不重复启动；其余按检查点重建或复用 `blocked` 任务、`waitingFor` 与思考态。`decided` 记录经持久 Inbox 事件（Inbox 已 done 则直接恢复、pending 则 `replayPending()`、否则 `offer`）或 program 直接恢复；若调用方传入 `pendingTicketIds` 而某 pending 记录不在其中，按孤儿处理：`decision: deny`、`closedBy: "orphan"`，恢复收尾但不执行工具；不传 `pendingTicketIds` 时 pending 记录保持 `blocked` 等答复。启动恢复只摆回状态并启动恢复，不等待恢复 Run 跑完，不会拖住服务启动。`serve` 先处理 `takeStartupExpired()` 的离线过期票据，再调用本方法。
- **验证边界。** `test/deferred-approval.test.ts` 的挂起不占 Worker、重启恢复、同会话串行/跨会话并行、取消/超时、恢复失败、再次 defer、早到审批与损坏备份用例覆盖上述边界；均为临时目录、假 LLM、注入时钟/短超时与回环 HTTP，不证明真实进程强杀/断电、真实长任务或 `JobManager` 跨重启恢复；恢复为至少一次。

### 4. 阶段视图、`/tasks` 与序号

`deriveStage(task, jobs)` 是**从已有事实现场推导的视图，不是新状态机**：不新增持久字段、不引入新赋值点，每次读取重算，所以不会与任务真实状态漂移。`blocked` 任务的 `waitingFor` 是 `Task` 上的瞬态展示字段（`Router` 在挂起/恢复/取消时维护，不写入 `tasks.json`），阶段视图优先用它；`/tasks` 与 `/sync` 的任务项在存在时也输出 `waitingFor`。判据按固定优先级从上到下，第一行匹配即赢；`jobs` 由调用方按 `owner === task.id` 过滤（`Router.stages()` 与 `read_task` 都这样做）：

| 顺序 | 条件 | `stage` | 显示标签 `label` | `waitingFor` | `needsPerson` |
| --- | --- | --- | --- | --- | --- |
| 1 | `task.stoppedByPerson === true` | `stopped` | 已停 | 你叫停了它 | false |
| 2 | `task.status === "failed"` | `failed` | 失败 | 需要你看一眼失败原因 | true |
| 3 | `task.status === "queued"` | `queued` | 排队 | 等一个空闲的执行者 | false |
| 4 | `task.status === "blocked"` | `waiting_approval` | 待授权 | `task.waitingFor?.trim()`，空则“等待你确认工具调用” | true |
| 5 | 有运行中作业且 `task.status === "done"` | `background` | 收尾 | 主体已结束，后台命令 `<ids>` 还在跑 | false |
| 6 | 有运行中作业（非 done，且未命中 1–4） | `working` | 在跑 | 后台命令 `<ids>` 还在跑 | false |
| 7 | `task.status === "running"` | `working` | 在跑 | 执行者正在处理 | false |
| 8 | `task.hidden === true` | `internal` | 内部 | 子任务的中间过程 | false |
| 9 | 其他（结束且非隐藏、非失败/叫停） | `idle` | 待续 | 已结束，可以在这条会话里接着说 | false |

`renderStageLine(index, task, jobs?)` 输出 `<index>. [<label>] <目标前48字> — <waitingFor>`。`read_task` 在返回中带 `stage: { stage, label, waitingFor }`（作业同样按 `owner === task.id` 过滤）。阶段用于 `/tasks`、`read_task` 与后续 UI；它不改写 `TaskStatus`（`queued`/`running`/`blocked`/`done`/`failed`/`interrupted`）。延迟审批下 `blocked` 显示为“待授权”并 `needsPerson: true`，`/tasks` 的序号仍只给 `running` 任务（`blocked` 显示 `·`）；`/cancel` 仍只匹配 `running` 列表，取消 `blocked` 任务由 `abortTask()`/常驻会话 `cancel_task`/删除会话等调用方触发（见 3.1 与 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)）。

**`/tasks` 的序号只给正在跑的任务。** CLI 中：

- 展示 `router.stages()` 中 `!task.hidden` 的条目；`runningIds = router.listTasks().filter(t => t.status === "running" && !t.hidden).map(t => t.id)`；在 `runningIds` 里的任务显示 `idx + 1`，其他（排队、失败、待续等）显示 `·`。因此面板上 1、2、3 与 `/cancel <序号>`、`/steer <序号>` 使用同一组候选。
- `/cancel`：在 `status === "running" && !hidden` 的任务中按任务 id 或 1-based 序号匹配，缺省取第一个；调用 `router.abortTask(pick.id, "用户手动取消")`；成功“已取消 …”，否则“该任务已结束，无需取消”。
- `/steer`：在同样列表中按 id 或序号匹配，缺省取最后一个；调用 `router.guideTask(pick.id, note)`；成功“已注入给 …（下一步生效）”，失败“该任务已结束，没赶上”。注意 `/steer` 只对正在跑的任务生效（列表不含排队任务，`guideTask` 也要求 `running`）；需要给排队任务排后续指令时使用常驻会话的 `steer_task`/`steerTask` 排队语义（见第 5 节）。
- `/tasks` 的 `interrupted` 列表来自任务快照，与阶段无关，索引用于 `/retry`，见 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)。

`abortTask(id, reason, opts?)` 的当前语义：`opts.byPerson` 缺省为 `true`（人叫停），仅 `byPerson === true` 时置 `task.stoppedByPerson = true`；系统中止（Watchdog 硬阈值与判官 `abort`、草稿容量淘汰与超期清理）显式传 `{ byPerson: false }`，不置 `stoppedByPerson`。若任务在跑（有 `AbortController`），（按 `byPerson` 置位后）`controller.abort(reason)`；若任务在排队（无 controller），（按 `byPerson` 置位）、标 `failed`、写原因、`emit`、`handOffJobs`、`maybeConvergeThread`、`pump()`；若任务是 `blocked`（或已决定恢复但仍在 `queued`），走 3.1 的 `cancelBlockedTask()`：清理检查点/线程标记、撤销票据、置 `failed` 并 `pump()`；都没有返回 false。人叫停的任务（`/cancel`、`POST /tasks/:id/cancel`、常驻会话 `cancel_task`、`deleteSession` 等默认路径）带上 `stoppedByPerson`：在跑任务收到 abort 后由 `runAgent` 抛错、`runTaskExclusive` 置 `failed`，阶段视图按第 1 行优先显示“已停”，`findResumable()` 也不会自动续接（[SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)）；系统中止的任务按普通失败处理，阶段显示“失败”，之后人话仍可触发 `findResumable()` 续接。

### 5. 进展留痕、立即纠偏与 Watchdog

#### 5.1 `TaskTrace`：多久没进展 ≠ 多久没动作

`TaskTrace` 每个任务一份，由 Router 的 `traceFor(id)` 懒创建：

- 条目字段：`at`、`kind`（`tool` / `job` / `note`）、`name`、`summary`（截到 200 字）、`output?`（截到 400 字）、`failed?`。最多保留 200 条，超出丢最早。
- `push(entry)` 时用 `kind:name:summary` 生成 key，检查 push 之前最近 **8 条**是否出现过同 key；未出现才把 `newAt` 更新为本次 `at`。这区分了 `lastAt`（最后一条条目的时间）与 `lastProgressAt`（最后一次“新”动作的时间）：连续重试同一条失败命令不会推进 `lastProgressAt`。
- `looksRepetitive(window = 6)`：取最近 `window` 条中的 `tool` 条目；若不足 3 条返回 false；否则把它们映射为 `name:summary`，去重数 `<= ceil(条数 / 2)` 即为“原地打转”的粗判。
- 当前 Router 的写入点：`runTaskExclusive` 包装 `onToolEvent`，在 `done`/`error` 阶段把工具动作写成 `kind: "tool"`；`guideTask` 写入 `kind: "note"`、`name: "steer"`。`TraceKind` 的 `job` 是预留类型，当前源码未见写入点；作业的开始/结束通过工具事件与结果注入间接体现。
- `renderTrace(trace, limit = 24)` 渲染最近条目，含失败标记、摘要与最多 200 字输出；空留痕返回“（这一轮还没有任何工具动作）”。

#### 5.2 立即纠偏 `GuidanceQueue`

`GuidanceQueue` 只有 `push(text)`（trim 后为空则丢弃）、`drain()`（取走全部并清空）、`pending`。`GUIDANCE_HEADER` 的固定文案为：“【中途指示（在你执行期间提出，不是新任务）】请据此调整做法；如果与已做的事冲突，以这里为准。”

`runAgent` 在**每轮循环开始、调用模型之前** `guidance.drain()`，若非空则压入一条 `user` 消息 `${GUIDANCE_HEADER}\n${notes.join("\n")}`——不打断正在进行的模型调用或工具执行，但抢在下一次模型决策之前生效。`Router` 为每个在跑任务建一个 `GuidanceQueue` 存于 `guidance` Map（`runTaskExclusive` 中创建，`finally` 删除）。

两种“追加要求”语义必须分清：

| 方法 | 适用 | 行为 |
| --- | --- | --- |
| `guideTask(id, note)` | 任务正在跑、且已有 `guidance` 队列 | 把 note 压入立即指示队列；写一条 `kind: "note"` 的留痕；必要时 `memoryExtractor.scheduleSteer`；返回是否成功。不新建任务。任务已结束或不存在返回 false。 |
| `steerTask(id, note)` | 任务 `running`、`queued` 或 `blocked` | 在同一 Thread 新建一个后续任务，目标为 `补充要求（在上一件事的基础上调整）：<note>`，继承原 `taskOpts`，`pump()`；返回是否成功。适合“又想到一件事”，但要等当前任务这一轮结束；对 `blocked` 任务排出的任务在本会话保持 `queued`，等原任务恢复/取消后再轮到（见 3.1）。 |

调用关系：Watchdog 的 `steer` 判决 → `Router.guideTask()`（立即注入）；CLI `/steer` → `guideTask()`（只针对在跑列表）；常驻会话 `steer_task` → `deps.steer`，Router 注入为 `guideTask(id, note) || steerTask(id, note)`（在跑就立即注入，排队或未命中就排后续任务）；`steerTask` 不是丢弃需求——即使目标 `queued` 或 `blocked` 也能排。`guideTask` 只改下一步的上下文与留痕，不改变任务状态，也不保证模型一定服从。

#### 5.3 Watchdog：阈值形态与模型形态

`Watchdog` 有两种形态：不传 `judge` 时是纯阈值秒表；传了 `judge` 时阈值只决定“什么时候值得看一眼”，判决交给独立会话。构造默认值：`intervalMs = 5000`、`stuckMs = 60_000`、`abortMs = undefined`（未设则无硬中止）、`reviewCooldownMs = 120_000`、`maxReviews = 3`、`maxConcurrentReviews = 2`。CLI 与 `serve` 两个入口均已启用 Watchdog，接线参数一致：`intervalMs: 5000`、`stuckMs: 120_000`、`abortMs: 600_000`、`reviewCooldownMs: 120_000`、`maxReviews: 3`，`judge = createModelJudge({ llm: modelHub.forRole("fast"), registry: toolRegistry, permissions, toolContext: { ...toolContext, commandTimeoutMs: 20_000 } })`；`maxConcurrentReviews` 未显式覆盖，取默认 2。`serve` 在 `modelHub.isMock`（无 API Key 离线模式）时不传 `judge`，走零成本纯阈值形态，不拿 `MockFallbackLLM` 输出当判官结论；两个入口在停机收尾时都调用 `watchdog.stop()` 清理 `setInterval` 句柄。

`start()` 用 `setInterval(() => tick(), intervalMs)`（`unref()`）；`stop()` 清定时器。`tick()` 遍历 `router.listTasks()`：

1. 只处理 `status === "running"`；其他状态的任务清掉 `warned`/`reviews`/`reviewing` 记录（任务换了一轮或结束时重置）。
2. `progressAt = Math.max(task.updatedAt, router.lastProgressAt(task.id))`；`idleMs = now - progressAt`。
3. **硬阈值优先**：若 `abortMs !== undefined && idleMs > abortMs` → `router.abortTask(task.id, "卡住 Ns 无进展", { byPerson: false })`；成功则 `onAbort(task)` 并 `continue`（本 tick 不再请判官）。硬阈值不交给模型：判官连被调用都不会；即使判官之前一直说在推进，到点一律中止。硬阈值是系统行为，不置 `stoppedByPerson`（见第 4 节）。`test/watchdog.test.ts` 用 `idleMs` 大于 `abortMs` 的夹具断言 `judgeCalls === 0`。
4. 若 `idleMs <= stuckMs` → `continue`（只有严格超过 `stuckMs` 才触发）。
5. 没有判官（阈值形态）：`remindOnce(task, idleMs)`——`warned` 集合去重，同一任务只提醒一次；有 `onStuck` 调它，否则 `console.warn` 诊断日志；**不修改任务状态**，不与 Router 的 Worker 记账冲突。
6. 有判官：`maybeReview(task, idleMs, now)`。

`maybeReview()` 的限频、限量、限并发与降级：

- 若 `reviewing` 已含该任务 → 跳过（同时只审一次）。
- 记录 `{ count, lastAt }`（缺省 `{ count: 0, lastAt: 0 }`）。若 `count >= maxReviews`：同一任务只处理一次（`warned` 去重）；有 `onReviewExhausted` 则调用 `onReviewExhausted(task, count, idleMs)` 并返回；没有则退回 `onStuck`（旧行为，不静默），再退回 `console.warn`。**`onReviewExhausted` 与 `onStuck` 必须分开**：审满次数仍是 `continue` 只说明任务在动、只是不再花钱复审，不该谎报“无进展”或诱导用户取消。CLI 的 `onReviewExhausted` 文案是“任务 <id> 已连续复核 N 次，判为仍在推进；不再重复巡检，有结果或真卡死会再提示（/tasks 可看状态）”，不含取消暗示；`test/watchdog.test.ts` 断言该分支只触发 `onReviewExhausted`、不触发 `onStuck`。
- 若 `now - lastAt < reviewCooldownMs` → 跳过；若 `reviewing.size >= maxConcurrentReviews` → 跳过。
- 通过后：加入 `reviewing`，写入 `{ count: count + 1, lastAt: now }`（**先计数再调用判官**；抛错也消耗一次复审名额），构造 `WatchdogReviewContext`：`task`、`idleMs`、`elapsedMs = now - task.createdAt`、`trace = router.getTrace(task.id)`、`jobs = router.jobs.list().filter(j => j.status === "running" && j.owner === task.id)`（只报该任务自己的在跑作业）、`repetitive = router.looksStuck(task.id)`。随后 `void judge(ctx).then(apply).catch(...)`，`finally` 中从 `reviewing` 删除。
- **判官抛错**：不中止任务；调用 `remindOnce(task, idleMs)` 退回阈值提醒，再 `onVerdict(task, { verdict: "continue", reason: "监督者不可用：<message>" })`；不额外重试本次复审。
- **判官返回不可解析结论**：由 `createModelJudge` 直接归一为 `{ verdict: "continue", reason: "监督者未给出可解析结论，按无异常处理" }`，不中止任务。因此“判官异常按 continue 处理”包含抛错与不可解析两条路径。

`apply(task, verdict)`：先重查 `router.getTask(task.id)`，任务已结束或不再是 `running` 就忽略（判决出来时对空气下手无意义）；`abort` → `router.abortTask(task.id, verdict.reason, { byPerson: false })`（判官中止是系统行为，不置 `stoppedByPerson`），成功才 `onAbort` 与 `onVerdict`；`steer` 且带 `note` → `router.guideTask(task.id, verdict.note)`，并 `onVerdict`；其余（`continue`，或没有 note 的 `steer`）→ 仅 `onVerdict`。CLI 的 `onVerdict` 对 `continue` 直接返回不打扰，对 `steer`/`abort` 打印黄色提示（含判官理由与注入指示）；`onAbort` 打印红色中止提示；`onStuck` 打印阈值提醒“可 /cancel 中止后用 /retry <taskId> 重跑”（`/retry` 已支持按任务 id 重跑失败任务，见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)）。`serve` 以 `line()` 打印等价日志：`onVerdict` 同样跳过 `continue`，`onStuck` 文案指向 `POST /tasks/:id/cancel`（不含重跑暗示），`onReviewExhausted` 说明不再重复巡检，`onAbort` 指向 `GET /tasks` 查看。

#### 5.4 判官 `createModelJudge` 与 `parseVerdict`

`createModelJudge({ llm, registry?, permissions?, toolContext?, maxSteps? })` 返回 `WatchdogJudge`：

- **只给取证类工具**：把源 `registry`（缺省为空 `ToolRegistry`）过滤为 `read_file`、`list_dir`、`run_shell`，重新装进新的 `ToolRegistry`；没有 `write_file`、`edit_file` 及任何其他写工具。`run_shell` 是取证手段，但**不是只读沙箱**：它在判官路径里同步执行（`runAgent` 不传 `jobs`），仍经 `PermissionManager` 的 `screenCommand` 危险命令筛选与审批策略；`run_shell` 本身可以产生文件系统副作用。因此“只读取证”是工具集约定与权限闸门的组合，不是内核级只读隔离。
- `permissions` **绝不直接使用传入实例**：判官以 `permissions.getPolicies()` 的策略浅拷贝派生无交互副本 `new PermissionManager(policies, async () => "deny")`——完整保留用户的 `deny`/`allow` 配置与 `screenCommand` 危险命令黑名单，但任何 `ask` 级取证工具立即静默拒绝，**绝不产生 `ApprovalTicket`、绝不抛 `DeferredToolCallError`、绝不打断终端用户**（CLI 的交互审批框与 `serve` 的 `approvals.defer()` 都不会被复审触发）。未传 `permissions` 时构造 `new PermissionManager({}, async () => "allow")` 的宽松兜底（缺省 ask 由该回调放行，但危险命令仍被 `screenCommand` 拒绝），只适用于测试/自担风险的嵌入调用。回归锚点：`test/watchdog.test.ts` 的“判官强制走无交互失败关闭权限”用例——绑定 `approvals.defer()` 的主权限器（`read_file: "allow"`、`run_shell: "ask"`）传入后，假判官先调 `run_shell` 被静默拒绝且 `approvals.listPending()` 保持为空，再调 `read_file` 取证并返回 steer 判决，Watchdog 正常完成注入而不抛错。
- `toolContext` 缺省 `{ workspace: process.cwd(), commandTimeoutMs: 30_000 }`；CLI 与 `serve` 均传 `commandTimeoutMs: 20_000`（同步取证要立刻拿到结果，不在后台挂着等）。`maxSteps` 缺省 4（“监督者不该比被监督者还费钱”）。`runAgent` 的 `opts` 不传 `jobs`，所以判官的 `run_shell` 是同步的，不会产生后台作业。
- 判官提示词 `JUDGE_PROMPT` 说明判断依据只能是事实（最近动作、产物、在跑作业），区分“在等慢构建 → continue / 重复失败或偏离 → steer 给具体纠正 / 没动作没作业产物没变 → abort”；要求只输出一行 JSON `{"verdict":"continue|steer|abort","reason":"...","note":"..."}`，`steer` 的 note 必须能直接执行（如“改用 rg 而不是 grep -r”）。`renderReviewContext(ctx, clip = 1600)` 把任务目标、会话/状态/已跑秒数、标签为“距上次动作”的秒数（数值来自 `idleMs`/`lastProgressAt`，见边界 11；含“最近动作高度重复”标记）、当前产出（截到 1600 字）、该任务在跑作业列表、最近动作留痕（`renderTrace` 默认最近 24 条）拼成“待判断的任务”上下文。
- `parseVerdict(text)`：去掉 ```json / ``` 代码围栏，按 `/\{[\s\S]*?\}/g` 找出所有 JSON 片段，**从后往前**尝试解析；`verdict` 必须是 `continue`/`steer`/`abort` 之一，`reason` 不是字符串则用“（模型未给理由）”，`note` trim 后作为可选纠正；`steer` 缺少非空 `note` 直接跳过该片段（“steer 不给具体动作等于没纠”）。全部失败返回 `null`。回归锚点：`test/watchdog.test.ts` 的“判官输出解析”与“判官取证材料”。

**硬阈值与判官的边界**：模型可以判断“这个慢是正常的”并给 `continue`，但不能豁免 `abortMs`；`abortMs` 到点先于判官执行。反过来，合法的长作业也可能因为“没有新动作”在 `abortMs` 被硬中止（默认 `abortMs` 600s 与 `jobTimeoutMs` 10min 同量级；`task.updatedAt` 不随后台作业心跳更新，`lastProgressAt` 只由新的留痕动作推进）——这是硬阈值的已知代价，不把它写成“只杀真卡死”。

### 6. Router 自己动手的约束

常驻会话的 `runLocalTool(name, args)` 对 `LOCAL_TOOL_NAMES` 中工具生效；`run_shell` 单独处理：

- **拒绝明确的长时间等待**（`refuseWaiting(command)`）：解析 `\bsleep\s+(\d+(?:\.\d+)?)\s*([smhd])?`，换算成秒（缺省 s；m/h/d 换算）后 `>= 5` 即拒（“不要在这里等：命令里有 sleep N… 调度层一卡住，这期间进来的新事件全在排队。”）；以 `watch` 开头拒绝；`tail` 带 `-f`/`-F`（如 `tail -f`）拒绝；以 `until` 开头拒绝。返回给模型的文本追加以“要做的事派给 Worker（它有独立预算、不挡新消息），或者直接告诉用户稍等、稍后再来查。”短 `sleep 0.2 && echo ok` 照常放行（只拒明确等待形态，不一刀切）。`test/duplex.test.ts` 断言 `sleep 60` 被挡回且不产生作业、短 sleep 照跑。
- 若没有挂载 `jobs`，退回 `spec.run(args, local.context)` 同步执行（不是生产常驻会话路径）；有 `jobs` 时：先 `local.permissions?.check(...)`，被拒返回“已被拒绝：…”，不启动；再用 `resolveInsideWorkspace(local.context.workspace, args.cwd ?? ".")` 解析 cwd；预算 `budget = Math.min(local.context.jobTimeoutMs ?? local.context.commandTimeoutMs, ROUTER_SHELL_BUDGET_MS = 30_000)`；`jobs.start(command, { cwd, owner: "router", threadId: batchThreadIds[0] ?? local.context.threadId, timeoutMs: budget })`；返回 `已启动（Started）：<id>`、命令、`预算 Ns（调度层只跑短命令）` 与“结束时会有结果事件，细节用 job_output 取，跑偏了用 stop_job”。作业结束时由 Router 的 `onSettled` 作为 `callback` 事件回到常驻会话（第 3 节）。
- 其他本地工具（`read_file`、`list_dir`、记忆/提醒/待办/知识库只读等）：先 `local.permissions?.check`，被拒返回拒绝文案；否则 `spec.run({ ...local.context, threadId: batchThreadIds[0] ?? local.context.threadId })` 同步执行。这些工具在常驻会话里没有后台化，慢工具（如网络检索）应由模型派给 Worker；提示词亦要求“需要联网多步调研、深入检索多篇知识库文档或耗时外部 MCP 工具时派给后台 Worker”。
- 常驻会话对 `job_output`/`list_jobs`/`stop_job` 的 `execTool` 分支直接读 `deps.jobs`：`job_output` 返回 `clip(job.output || "（无输出）", 4000)`（**直接截到 4000 字、不等待也不支持 offset/limit**，与 Worker 的 `job_output` 不同）；`list_jobs` 列全部作业；`stop_job` 调 `jobs.stop`。这是因为 Router 的作业结果主要通过结束 `callback` 回来，细节可用 `read_task` 或再次读取；差异如实记录，不混同为 Worker 作业工具行为。

## 失败、并发与恢复语义

- **失败与终态。** 子进程启动失败、非零退出、超时、手动停止都有确定终态（`failed`/`stopped`），`timedOut`/`code`/输出后缀说明原因；`waitNext` 到点返回 `undefined` 而非报错；`job_output` 对运行中作业的等待到期返回“只是还没结束”。Worker 的模型调用或工具异常会由 `runTaskExclusive` 捕获为任务 `failed`（`result` 为错误文本），随后释放 `workerBusy`/`threadBusy`、交接作业、收敛 Thread 并 `pump()`；不会自动重试任务。Watchdog 的 `abort`/硬阈值使任务进入中止路径；判官抛错或不可解析不中止任务。**延迟审批的失败关闭**：检查点保存失败、票据持久化失败（`defer()` 抛错使本次工具调用异常并按失败处理）、取消与挂起竞态、恢复 Run 抛错、票据与检查点不匹配、孤儿检查点、超时、取消、关闭都不会执行被挂起调用；任务以 `failed` 或按 `deny` 恢复收尾，检查点/票据标记清理，不永久 `blocked`。`deny` 恢复仍会调用模型一次以生成收尾说明。
- **并发。** 一个任务可同时启动多个后台作业；多个任务/会话的作业共享 `JobManager`，靠 `owner` 与 `myJobs`/`waitNext(match)` 隔离等待，靠 `settle` 的监听器逐个 `try/catch` 隔离回调异常。`onSettled` 的监听器按注册顺序执行，但任一抛错不影响其他监听器与等待者唤醒。`orphanJobs` 以 job id 为键，重复接管同一作业不会发生（交接前检查 `consumed` 并 `claim`）。
- **恢复边界。** 作业、输出、`orphanJobs`、`traces`、`guidance` 全在内存；进程重启/崩溃后不会恢复作业或补投结果，`JobManager.dispose()` 只在显式调用时终止运行中作业——已由 `Router.dispose()` 接进 `serve` 停机 `finally` 与 CLI 退出收尾，正常退出会终止仍在跑的作业及其进程组，但崩溃/强杀路径仍依赖操作系统收养；`tasks.json` 只负责任务状态与 `interrupted`（[SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)），不保存作业输出。30 分钟收尾期上限在 `pump()` 与维护定时器（默认 60s、`unref`、可关）中检查，不是独立的高精度定时器；定时器关闭且没有 `pump()` 的安静进程可能更晚才回收。任务表/轨迹表由 `pruneFinishedTasks()` 封顶（默认保留最近 200 个已结束任务，活跃任务组子任务与未删除草稿关联任务受保护），被淘汰任务的留痕一并删除。`program` 形态没有 orphan 接管/补投。Router 队列在模型或工具慢时积压，无请求超时/优先级抢占。**延迟审批的恢复边界**：检查点（`deferred.json`，含完整 `messages`/`pendingCalls`/`myJobs` 与任务快照）与 pending 票据（`approvals.json`）落盘，重启后由 `recoverDeferredApprovals()` 重建 `blocked` 任务、恢复 `decided` 记录或按孤儿/过期失败关闭；但 `JobManager` 不落盘，检查点里的 `myJobs` 跨重启找不到作业对象，已结束未消费/仍在跑的后台作业结果无法补投，恢复任务可能在没有这些结果的情况下收尾。恢复是至少一次：挂起调用或后续 `pendingCalls` 已执行但检查点删除/审批事件标 done 前崩溃，重启重放可能重复执行工具副作用，不承诺恰好一次。`deferredThreads`/`resumingThreads`/`recoveryWaiters`/`earlyApprovalResolutions` 均为 Router 内存态，由启动恢复重建或自然清空；无跨进程锁，同一状态目录多进程写为 last-writer-wins。
- **中止是协作式的。** `abortTask` 对运行中任务只 `controller.abort()`；`ensureAlive()` 在每轮循环开始与每个工具调用之前抛错。正在执行的同步工具（含未启用 jobs 的 `run_shell`、判官取证）不会被信号立即打断；正在等待 `waitNext` 的循环因 `waitNext` 自身响应 `signal` 而立即返回 `undefined`，再在下一轮 `ensureAlive()` 抛错；模型调用是否响应 signal 取决于 `LLM` 实现。后台作业不随任务 abort 自动终止——任务失败/结束后，未被消费且仍在跑的作业会由 `handOffJobs` 接管（仅 llm），30 分钟后由 `reapBackground` 终止；`program` 形态无人接管。要立即停掉某个后台作业，用 `stop_job`/`jobs.stop`（或 `dropDraft` 的连带中止路径）。等待审批的 `blocked` 任务没有运行中的 Worker/controller：`abortTask()` 走 `cancelBlockedTask()`，清检查点、撤销票据、置 `failed` 并 `handOffJobs`（见 3.1）；其后台作业仍按同一交接/30 分钟规则处理。
- **`stoppedByPerson` 的人/系统区分。** `abortTask(id, reason, opts?)` 的 `opts.byPerson` 缺省为 `true`：`/cancel`、`POST /tasks/:id/cancel`、常驻会话 `cancel_task`、`deleteSession` 等显式人叫停路径置 `stoppedByPerson = true`，阶段显示“已停”且 `findResumable()` 不会自动续接（[SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)）；Watchdog 硬阈值、Watchdog 判官 `abort`、草稿容量淘汰与超期清理等系统中止显式传 `{ byPerson: false }`，不置 `stoppedByPerson`，任务按普通失败处理、之后人话仍可续接（回归锚点：`test/watchdog.test.ts` 的系统中止用例）。取消 `blocked` 任务经 `cancelBlockedTask()` 按调用方 `byPerson` 置位、置 `failed` 与原因，并阻止迟到审批恢复；恢复 Run 取消同样进入该语义。`/retry` 的候选除 `interrupted` 任务（[SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)）外，还包括本进程任务表里 `status === "failed"` 且非 `hidden` 的任务（按显式任务 id，含被叫停的任务；见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) 的 `/retry` 语义与 `test/tasks.test.ts` 的重跑用例）。
- **硬阈值的误杀面。** “无新动作”按 `Math.max(task.updatedAt, lastProgressAt)` 计；后台作业运行期间不会持续刷新 `task.updatedAt`，`lastProgressAt` 只由新的留痕动作（工具收尾/错误或 `guideTask` 的 `note`）推进，所以一个合法跑满十分钟的构建可能恰在 `abortMs`（CLI 600s）附近被硬中止；判官不能豁免硬阈值。反过来，纯管理轮与等待同样推进 `iterations` 而不推进 `steps`，长时间只查作业也会被 Watchdog 视为无新动作（`lastProgressAt` 停在最后一次工具动作/纠偏）。这些是当前已知边界，调参或改判据前需新验证。

### 源码核对边界（与迁移前 docs 的差异）

1. **“只读取证”不是只读隔离**：判官可用 `run_shell`，它在判官路径同步执行、能产生副作用；只是没有 `write_file`/`edit_file` 与权限闸门仍在。CLI 与 `serve` 传入的真实权限管理器只提供策略表（`getPolicies()`），判官据此派生无交互失败关闭副本：`deny`/`allow` 配置与危险命令黑名单原样生效，`ask` 级工具一律立即静默拒绝——不挂审批票据、不抛 `DeferredToolCallError`、不打扰终端用户；未传 `permissions` 的嵌入构造会用宽松允许回调。不要把判官描述成无法改文件的安全监督者。
2. **`stoppedByPerson` 只由人叫停置位**：`abortTask()` 的 `byPerson` 缺省 `true`（人叫停），Watchdog 等系统路径显式传 `false` 不置位；被 Watchdog 中止的任务阶段显示“失败”，且之后人话可触发 `findResumable()` 自动续接（见第 4 节与上文恢复语义）。
3. **`maxReviews` 用尽后的行为**：CLI 提供 `onReviewExhausted`，故只发“判为仍在推进、不再重复巡检”；若嵌入方未提供该回调，Watchdog 仍退回 `onStuck` 阈值提醒（旧行为）。“审满后绝不触发 onStuck”只在提供 `onReviewExhausted` 时成立。
4. **`stuckMs`/`abortMs` 默认值分层**：`Watchdog` 构造默认 `stuckMs = 60s`、`abortMs` 未设；CLI 与 `serve` 接线均显式设 `120s`/`600s`；`maxConcurrentReviews` 默认 2，两个入口均未覆盖；`intervalMs` 两个入口均显式传 5000（与默认一致）。`serve` 在 `modelHub.isMock` 时不传判官，同参数下走纯阈值形态。迁移前附录把 120s/600s 写成通用常量，现按入口区分。
5. **`onVerdict` 对 `continue` 也会触发**：CLI 与 `serve` 均选择不打印；嵌入方若把 `onVerdict` 当作“异常事件”会收到正常推进的 `continue`。`steer` 无 note 时 `apply()` 只调用 `onVerdict`，不注入（`parseVerdict` 已在解析层拒收无 note 的 steer）。
6. **`job_output` 的归属与分段**：Worker 的 `job_output` 按 id 读任意已知作业并可等待/分段；`runAgent` 的自动等待只等 `myJobs`；常驻会话的 `job_output` 直接裁剪到 4000 字、不等待。迁移前文档统称“`job_output` 等 30s、上限 5min”只对 Worker 的 `runJobTool` 成立。
7. **CLI `onStuck` 文案与 `/retry` 范围已对齐**：`retry()` 除 `interrupted` 外，还接受本进程任务表里 `failed` 且非 `hidden` 的任务 id（含被 `/cancel` 叫停的任务）；`onStuck` 文案为“可 /cancel 中止后用 /retry <taskId> 重跑”。
8. **`reapBackground` 触发时机**：只在 `pump()`；不是定时器；quiet 进程可能超过 30 分钟才回收；仅在 llm 形态登记 orphan。
9. **`traces` 的 `kind: "job"` 预留**：类型定义含 `job`，当前 Router 只写 `tool`（工具 done/error）与 `note`（`guideTask`），没有 job 留痕写入点；判官的“在跑作业”来自 `jobs.list()` 实时过滤。
10. **`Worker` 纯文本退化**：当 `llm` 没有 `streamChat` 与 `chat` 时 `runAgent` 直接纯文本返回，不执行任何工具循环；常驻会话 `RouterSession.chat` 的降级不同（见 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)）。不把两者混为同一退化路径。
11. **判官上下文标签与数值**：`renderReviewContext` 的可读标签是“距上次动作：Ns”，实际传入的是 Watchdog 按 `lastProgressAt` 算出的无进展 `idleMs`（任务 `updatedAt` 与最后一次新动作的较晚者）；别把它当作“距最后一次工具调用”的时间。
12. **延迟审批只在 `serve` 的 Worker 主审批路径启用**：CLI 交互审批仍走终端阻塞式审批，Router 调度层本地工具在 `serve` 下走 `blockingApproval` 的阻塞式 `request()`；`blocked` 任务不占 Worker 但计入活跃会话/`isBusy()` 并保持同会话排队；恢复 Run 使用当前 `agentDefaults` 与 `scopeFor()`、不重放原 `submit()` 选项/回调、不重新注入 notes；`JobManager` 跨重启不恢复；恢复为至少一次而非恰好一次。详见 1.5、3.1 与 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)。

## 验收与未覆盖

下列测试文件是**回归锚点**，按文件名列出覆盖范围；本次迁移实际运行了全量 `pnpm test`（含下表所列回归），逐条命令、退出码、计数与未覆盖边界见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)；历史阶段验收、未验收边界与历史数字见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。本轮（2026-12-29）新增延迟审批检查点恢复的定向回归见下表；集成人实跑 `pnpm typecheck` 退出 0、`pnpm test` 45 文件 498 通过 / 2 跳过、`pnpm build:core` 退出 0、`node scripts/batch-probe.mjs` 退出 0（假模型探针），本规格文档更新未重跑产品测试。

| 验证入口 | 覆盖的契约点（按测试标题/断言范围归纳） |
| --- | --- |
| [`test/agent.test.ts`](../../test/agent.test.ts) | 路径沙箱与符号链接逃逸；权限三态、`always`、无审批通道拒绝、危险命令即使 allow 也拦；ReAct 写文件再读回；工具被拒原因回灌后仍收敛；同步 shell 真执行；同名命令第 3 次之后被拦；`job_output` 等到终态；后台作业不继承 60s 同步超时；纯等作业轮次不耗步数 |
| [`test/duplex.test.ts`](../../test/duplex.test.ts) | `JobManager` 启动即返回 id、`stop` 保留输出、超时标 `timedOut`、结束事件不被别的运行串味；异步 ReAct：`run_shell` 立即 `Started`、作业结果注入后收尾；Router 一句话小事自己读文件不派 Worker；Router `run_shell` 走后台作业不阻塞；`sleep 60` 被拒且不建作业、短 sleep 照跑；30 秒预算收窄；直通事件以概要进下一轮、原文用 `read_events`；空文本/mute 不唤醒模型不建任务；订阅直投且 Router 留观测；任务收尾后仍在跑的作业结果补投回来 |
| [`test/jobs.test.ts`](../../test/jobs.test.ts) | `waitNext` 只唤醒关心该作业的人：别人的作业结束不叫醒我；不匹配的等待者保留；超时只摘自己；没有在跑作业立即返回；`waitNext` 响应 `AbortSignal`：触发立即返回 `undefined`、信号已中止直接返回；POSIX 进程组：`stop` 整组 `SIGKILL`，派生的后台孙进程一并终止（`win32` 跳过）；已结束作业超过 100 条后 `list()` 自动封顶 |
| [`test/watchdog.test.ts`](../../test/watchdog.test.ts) | `parseVerdict` 三种结论、代码块/解释中抠 JSON、steer 无 note 拒收、乱码/非法结论返回 null；`TaskTrace` 重复动作不推进 `lastProgressAt`、换做法算进展、`looksRepetitive`；`renderTrace` 空/含输出；`GuidanceQueue` 丢弃空白与 `GUIDANCE_HEADER`；模型化 Watchdog：`continue` 不动、`steer` 立即注入、`abort` 中止、判官抛错退回阈值提醒、复审次数封顶、复审用尽不触发 `onStuck`、硬阈值先于判官（`judgeCalls === 0`）、无判官只提醒一次且不篡改状态；判官无交互失败关闭权限：绑定 `approvals.defer()` 的主权限器传入时 `run_shell`（ask）静默拒绝、`approvals.listPending()` 为空、命令未执行、`steer` 正常注入不抛错；系统中止（判官 `abort` 与硬阈值 `abortMs`，真实 Router）不置 `stoppedByPerson`、阶段为 `failed`、后续人话触发 `findResumable` 续接；`renderReviewContext` 含任务/留痕/在跑作业 |
| [`test/deferred-approval.test.ts`](../../test/deferred-approval.test.ts) | 延迟审批挂起不占 Worker（任务 `blocked`、Worker 给其它会话）；llm 模式审批事件经持久 Inbox 确定性恢复；always/deny；并行调用 `pendingCalls` 顺序与已完成调用不重复；超时/取消/重启（未决、离线过期、已 decided 未恢复、孤儿）与损坏文件；旧 `request()`/`closeAll({ keepDeferred })`；`checkResolved` 复核策略/黑名单/abort；同会话串行/跨会话并行；参数不匹配；早到审批；后台作业跨 defer；再次 defer；恢复失败 |
| [`test/deferred-liveness.test.ts`](../../test/deferred-liveness.test.ts) | 审批事件完成排程后释放 `RouterSession`；恢复中的长任务运行期间其它会话事件仍被处理 |
| [`test/stage.test.ts`](../../test/stage.test.ts) | `deriveStage` 优先级：叫停优先于一切、失败排在在跑前、done 且有命令在跑为“收尾”、结束可续为“待续”、隐藏子任务为“内部”；`renderStageLine` 含标签与 `waitingFor`；`BACKGROUND_GRACE_MS` 为具体数值（30 分钟）；延迟审批 `blocked` → `waiting_approval`/“待授权”/`needsPerson` 的用例见 `test/deferred-approval.test.ts` |
| [`test/tasks.test.ts`](../../test/tasks.test.ts) | 收尾期：任务结束后命令还在跑 → 阶段“收尾”，`reapBackground(0)` 掐掉并写入原因；Watchdog 硬超时：`abortMs` 到点中止真实 Router 的挂住任务，状态 `failed`、触发 `onAbort`；任务表有界淘汰：`maxFinishedTasks: 5` 跑完 10 个任务只保留最近 5 个且留痕一并清理，未采用草稿关联任务受保护且 `adoptDraft` 正常转正；按任务 id 重跑：运行期失败与被叫停的 `failed` 任务可 `retry(task.id)` 重跑（沿用目标/会话/档位），`done` 任务与纯数字 target 不误命中 |
| [`test/core.test.ts`](../../test/core.test.ts) | Router + Worker 最小闭环（与 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md) 共用）；不覆盖新的作业/监督分支 |

`test/deferred-approval.test.ts` 与 `test/deferred-liveness.test.ts` 使用**假 LLM、临时目录、注入时钟/短超时与回环 HTTP** 验证延迟审批的挂起、恢复、重启与调度边界；不证明真实进程强杀/断电、真实 5 分钟等待、真实长任务或 `JobManager` 跨重启恢复，测试中“恰好执行一次”只属于所构造的假模型场景。`test/watchdog.test.ts` 的模型化用例使用**假 Router 与假 `WatchdogJudge`** 验证 Watchdog 的控制流；`parseVerdict`/`renderReviewContext` 是纯函数测试；无交互权限用例经**脚本化假模型**走通了 `createModelJudge` 的真实 `runAgent` 取证链路（含权限派生与工具执行），但真实模型的判决质量仍没有端到端回归，`test/duplex.test.ts` 中真实模型分支为可选（`LIVE` 条件跳过）。`test/agent.test.ts`、`test/duplex.test.ts` 使用真实本地子进程执行 `sleep`/`echo` 等短命令，但不覆盖真实长构建、真实模型长时间挂起、系统休眠或跨机器行为。

**未覆盖与未验收：**

- 未在本次迁移中执行真实模型下的判官决策、真实长时间任务（十分钟级构建）与硬阈值误杀/豁免边界、真实 TTY 审批与判官 `run_shell` 审批交互；这些需专门真实验收，不能用假判官单测替代。
- 未验证进程崩溃/强杀（非优雅退出）后的资源清理；Windows 上 `SIGKILL` 只到直接子进程、后代进程清理未覆盖；不保证作业结果的 exactly-once 投递——进程在作业结束前后崩溃都可能丢结果。
- 延迟审批只以假 LLM、临时目录、注入短超时与回环 HTTP 验证；未验证真实进程强杀/断电后的票据与检查点恢复、真实 5 分钟等待与真机跨网审批、真实长任务、真实 `JobManager` 跨重启恢复、真实模型在拒绝/恢复后的收尾质量；恢复为至少一次，可能重复执行挂起调用之后的 `pendingCalls`；`blocked` 任务计入活跃会话与 `isBusy()`，极长等待会占用活跃名额；checkpoint/票据无跨进程锁。详见 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)。
- `program` 形态不提供作业收尾/补投（`handOffJobs` 直接返回、无 orphan），该形态也未单独验收；未验证多实例/跨进程共享作业表（当前仅进程内）。
- 未验证 `createModelJudge` 在默认宽松 `permissions` 构造（未传真实权限管理器）下的安全边界；生产应传入真实 `PermissionManager`。
- 硬阈值与 `jobTimeoutMs` 同量级导致的“合法长作业被中止”、常驻会话 `job_output` 与 Worker 行为差异，均为当前已知边界；改动前应补回归或新 ADR。
- 历史阶段验收中与全双工/Watchdog/阶段视图相关的“已完成”结论只作历史背景，见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)；本文件自身未覆盖项以本段为准。

相关决定见 [ADR-0004](../decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md) 与 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)；调度侧串行与准入见 [ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 与 [SPEC-0001](SPEC-0001-intake-routing-and-session-serial-execution.md)。
