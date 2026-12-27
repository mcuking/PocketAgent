---
id: ADR-0004
type: adr
title: 全双工后台作业配模型判官与硬阈值兜底
status: accepted
date: 2026-12-27
summary: 长命令后台化并异步回注；Watchdog 只在有界取证下给出 continue/steer/abort，硬超时不交给模型。
related: [SPEC-0002, VER-0003]
---

# ADR-0004：全双工后台作业配模型判官与硬阈值兜底

> **基线回溯建档**：本文件依迁移前基线（`b7d102c`，见 [架构蓝图](../architecture/overview.md) 与迁移决策 [ADR-0002](ADR-0002-align-spec-governance-with-interactive-studio.md)）的现存源码、测试，以及已并入 SPEC/VER 的迁移前 `docs/IMPLEMENTATION.md` 第二、六章、`docs/ROADMAP.md` P7.1/P7.4/P7.8、`docs/ALIGNMENT.md` 重建，**不是历史评审、会议或批准记录**。`accepted` 表示该取舍在现行源码中已经生效；未在源码中成立或未验收的部分在“后果”与“证据边界”中明确列出，不写成保证。

## 背景、驱动因素与边界

Worker 用 ReAct 循环调用工具（`read_file`、`write_file`、`run_shell` 等）完成任务。迁移前 `docs/IMPLEMENTATION.md` 第二、六章与 `docs/ROADMAP.md` P7 记录了四类互相纠缠、只在真实运行里才暴露的问题：

- **同步 `run_shell` 把会话按住**。最朴素的 ReAct 是“调模型 → 调工具 → 等结果 → 再调模型”；`run_shell` 一旦 `await`，`npm install` 跑三分钟，这三分钟里会话既不能说“已开始”，也不能继续读文件或接收用户新消息。迁移前文档把它概括为“高效”与“连续”打架（P7.1）。
- **步数被“等待”吃掉**。初版循环每轮模型调用都 `steps++`；一条 20 秒命令加上几轮 `job_output` 就能把 10 步预算耗光，任务以“结束状态未知”收尾，而它自己的命令还在后台跑。步数本应限制“动手”，不是限制“等待”。
- **三种“等”混成一个数值**。同步工具等人（`commandTimeoutMs`）、后台作业预算（`jobTimeoutMs`）、读作业等待（`job_output` 的 `waitMs`）性质不同；迁移前附录记载曾共用 60 秒，导致 `sleep 90` 这类正常长任务在 60 秒被杀，模型还收到含糊的“超时已终止”。
- **多任务并行时“等错人”**。早期 `JobManager` 用全局等待表，任何作业结束就唤醒并清空所有等待者；A 的命令结束把 B 叫醒，B 发现没有自己的结果，走进“等到上限”分支，任务标成完成并写下“后台作业仍在运行”，自己的命令结果从此没人收（P7.1 补丁与 `test/jobs.test.ts`）。
- **数秒表分不清“原地打转”和“正常慢”**。纯阈值 Watchdog 只看“多久没动作”：反复重试同一条失败命令会让 `idleMs` 一直很小、永不告警；而一个要跑十分钟的构建看起来同样“没动作”，却完全正常。更糟的是按“最后一次工具调用”算闲会奖励死循环（P7.4）。
- **纠偏排队太晚**。`steerTask()` 的语义是在同一会话排一个新任务，适合补充新需求，但要等当前这一轮结束；对“正在跑偏的那一轮”来说太晚（P7.4）。
- **监督者自己出错的代价**：判官若被授予写工具，就可能“顺手改好”，让事故归因无法区分是 Worker 做坏还是 Watchdog 补坏；判官若无限复审或并发复审，会在一夜之间烧掉额度；若模型判“继续”就能无限延长任务，硬闸门形同虚设。
- **Router 自己动手也可能卡住调度**。Router 是唯一入口，它卡一秒，这一秒进来的新事件就全在排队；因此 Router 的 `run_shell` 要像 Worker 一样后台化，但预算必须更短、等待形态必须被拒（P7.8）。
- **约束与规模假设**：单进程、本地优先；CLI/`serve` 3 个 Worker；Watchdog 每 5 秒巡检（CLI），任务 2 分钟无进展提醒、10 分钟硬中止；作业与等待状态全在内存。不假设多实例、跨进程作业队列或持久化作业恢复；权限/审批/沙箱、持久化、准入与串行分别由 [SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)、[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md)、[ADR-0003](ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 与 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 负责。
- **未证实的假设**：“带事实取证的模型判官在模糊场景比固定阈值更准”“模型会在没有硬上限时自行停掉异常任务”“判官只拿只读工具就等于只读”——前两条是设计取舍而非已验收事实，第三条被当前实现中的 `run_shell` 与权限策略削弱（见“后果”）；本决定不依赖这些假设来保证硬边界。

## 备选方案及取舍

### 备选 A：同步 `await`，命令跑完整轮才继续

实现最简单，状态最少；但长命令期间会话不能接收新消息、不能先回复、不能继续读文件；用户只能等或中断；错误与输出全部回来才可判断；多任务时一个慢构建让整个会话停摆。给同步工具加超时只是把“按多久杀”换了个常量，不能解决“连续”与“多条命令并行等待”。淘汰。

### 备选 B：纯阈值提醒/中止，不引入模型判官

零模型成本、完全确定、易测试；作为**无判官形态与硬兜底保留**（`Watchdog` 构造不传 `judge` 时即此形态）。但单独使用无法区分“原地打转”与“正常慢”：

- 若按最后动作计时，死循环每 5 秒都在调 `npm test`，永远显得很忙，判官永远不会被叫，阈值形同虚设；
- 若调大阈值或加重复检测，会误伤等构建、等网络、等外部审批的正常任务；
- 没有“朝哪个方向纠”的能力，只有“提醒 / 杀”两种动作。

因此保留为降级与底线，不作为默认监督策略。

### 备选 C：完全交给模型判断“是否卡住/是否继续/是否中止”

给判官最大权限与无限轮次，由模型自行决定一切。看似最灵活，但风险与成本不可接受：

- 模型可能误判、被任务产出中的内容影响或给出无法执行的理由，从而杀掉正常任务或放过真死循环；
- 没有硬上限时，任务可以被“再等等”养到天荒地老，额度与时间不可控；
- 判官每轮都读上下文、调工具会显著增加成本和延迟，且干扰主任务的步数/进度；
- 若判官能改文件或执行任意命令，“监督”变成“第二个不受约束的执行者”，事故归因与权限边界都失控。

淘汰“完全交给模型”；采纳“模型只在有界材料上判三种结论，且硬阈值优先”。

### 备选 D：只后台化 shell，其他不改（不区分三种等待、步数照旧、全局等待表）

这是历史上已经出现过的部分实现：`run_shell` 异步了，但步数每轮都扣、`job_output` 仍靠轮询、任何作业结束唤醒所有等待者、没有收尾期接管、没有阶段视图，也没有纠偏通道。结果是“命令起来了，任务却因步数耗尽/等错人被标完成、结果没人取”。它没有解决全双工真正依赖的归属、预算与收尾问题，淘汰。

### 备选 E（选中）：全双工后台作业 + 只等自己的作业 + 真进展留痕 + 立即纠偏 + 有界模型判官 + 硬阈值兜底

把“执行”与“等待”拆开，把“谁的作业/谁在等/什么时候值得看/谁有最终否决权”分别用结构保证：

- `run_shell` 在启用 `jobs` 时变成 `JobManager.start()`，立即返回 `Started(job_)`；作业输出持续累积、结束投回；三种等待各自成参数，不再混用；`job_output` 一次等到终态（默认 30 秒、上限 5 分钟），消灭轮询；`runAgent` 的等待分支传 `myJobs` 谓词，只等自己的作业；任务收尾后仍在跑的作业登记为 orphan，由 Router 在结束时补投，收尾期上限 30 分钟。
- 步数只计含实际动作的轮次；纯管理轮另有 `maxSteps * 3 + 6` 的迭代上限；步数耗尽时若自己的作业仍在跑，先最多等 2 分钟再以 `toolChoice: "none"` 让模型基于已有信息收尾；同名同参调用最多真执行 3 次。
- `TaskTrace` 记 `lastProgressAt`：最近 8 条内没出现过的动作才算新进展；Watchdog 用 `Math.max(task.updatedAt, lastProgressAt)` 算 `idleMs`；`looksRepetitive()` 作为判官提示中的附加事实。
- Watchdog 每 5 秒巡检：超过 `abortMs` 无条件中止（不请判官、模型不能豁免）；超过 `stuckMs` 才值得看一眼；模型形态下请求 `watchdog-judge.ts` 的独立会话，在任务目标、已跑时长、距上次动作、当前产出、本任务在跑作业与最近动作留痕上，用 `read_file`/`list_dir`/`run_shell` 自行取证，只回答 `continue`/`steer`/`abort`；`steer` 必须带可直接执行的 `note`，否则解析器拒收；判官抛错或输出不可解析按 `continue`/阈值降级；复审限频 120 秒、同一任务最多 3 次、同时最多 2 个；复审用尽走单独的 `onReviewExhausted`，不谎报“无进展”、不诱导取消。
- `GuidanceQueue` 让 `steer` 抢在下一步之前注入（固定 `GUIDANCE_HEADER`），不打断当前步；`/steer` 立即注入；`steer_task` 保留“排到当前任务之后”的排队语义用于补充需求。
- 阶段视图 `deriveStage()` 从任务、停止标记与名下作业实时推导“叫停→失败→排队→收尾→在跑→内部子任务→待续”；`/tasks` 只给正在跑的非隐藏任务编号，与 `/cancel`、`/steer` 对齐；`reapBackground` 在 `pump()` 中回收超过 `BACKGROUND_GRACE_MS = 30min` 的收尾期作业并写入原因。
- Router 的 `run_shell` 同样后台化并过权限闸门，但拒绝明确的长时间等待（`sleep ≥5s`、`watch`、`tail -f`、`until`），预算收窄到 30 秒，预算来自 `jobTimeoutMs` 与 `ROUTER_SHELL_BUDGET_MS` 的较小值。

## 决定

1. **长命令后台化、结果异步回注。** 启用 `jobs` 的 `runAgent` 把 `run_shell` 变成 `jobs.start()`；工具返回 `已启动（Started）：<job id>` 与超时上限，不返回命令输出；结束的作业通过 `onSettled` 进入本次运行的 `settled`，以 `【后台作业结果】\n${renderJobEvent(job)}` 注入上下文继续循环。作业管理工具为 `job_output`、`list_jobs`、`stop_job`，它们不经过注册表与权限检查（不能执行命令或改文件），管理轮不消耗 `steps`。作业是进程内内存态，不持久化、不跨重启恢复；`JobManager.dispose()` 提供显式终止，但当前 `src/` 主路径未调用（仓库内仅测试调用），生产入口退出时不主动回收在跑子进程。
2. **三种等待 + 等待上限各自独立，不得混用。** 同步工具等人 `commandTimeoutMs = 60s`（`exec` 的 `timeout`；未启用 jobs 的 `run_shell`、判官同步取证）；后台作业预算 `jobTimeoutMs = 10min`；`run_shell` 的 `timeoutMs` 按 `jobTimeoutMs` 收敛（`min(asked, cap)`）；`job_output` 默认等 30 秒、`waitMs` 上限 5 分钟；`runAgent` 让出前台的 `jobWaitMs = 10min`；步数耗尽收尾等待最多 2 分钟；Router shell 预算 30 秒；收尾期作业上限 30 分钟。超时作业以 `（超时 Nms，已终止）` 写入输出并标 `timedOut`/`failed`；`job_output` 等不到时明确说“命令本身没出错，只是还没结束”，避免模型误判后另起一条；作业输出最多累计 20,000 字符，注入事件截断 1,200 字符，细节用 `job_output(offset/limit)` 分段取。
3. **步数限制动手，不限制等待。** `maxSteps`（默认 12，来自 `config.maxToolSteps`）只在含实际动作（至少一个非 `JOB_MGMT_TOOLS` 调用）的轮次 `steps++`；纯管理轮只消耗 `iterations`，总迭代上限 `maxSteps * 3 + 6`；步数耗尽时若自己的作业仍在跑，先最多等 2 分钟收进已有结果，再追加“步数已达上限”提示并以 `toolChoice: "none"` 让模型收尾。不得把步数改成每轮调用计数，否则本决定要解决的问题会复发。
4. **只等自己的作业，结果不失踪。** `JobManager.waitNext(timeoutMs, match)` 只唤醒匹配的等待者；`runAgent` 传 `myJobs.has(job.id)`，`job_output` 传 `j.id === jobId`；`settled`（已结束未消费）与 `hasRunningMine()`（仍在跑）两个条件都要看；`drainSettled()` 消费时 `claim(id)`。无工具调用、等待 `jobWaitMs` 到上限仍无结果的分支返回带“后台作业仍在运行”的收尾，不假装成功；步数耗尽的 2 分钟等待则转入 `toolChoice: "none"` 收尾（第 3 条）。任务结束时 `handOffJobs()` 接管 `owner === task.id` 且未消费的作业（仅 `mode === "llm"`）：仍在跑的登记 `orphanJobs`，结束时由 `onSettled` 以 `callback` 补投；已结束的汇总成一条 `callback`；`reapBackground()` 在 `pump()` 中终止超过 30 分钟的 orphan 并把“收尾期后台命令超过时间上限”写入输出。`program` 形态不登记 orphan、不补投。
5. **重复调用与输出有界。** 同名同参调用以 `工具名:原始 arguments` 计数，最多真执行 3 次；第 4 次起在权限检查之前拦下并回一句“原样重试不会改变结果：换做法或直接收尾”。非作业工具输出超过 `MAX_TOOL_OUTPUT = 8000` 截断并注明总长；`run_shell` 的超时错误提示“不要原样重试：缩小范围、分批执行…”。权限闸门对 Worker 与 Router 一视同仁：每个非作业管理工具先 `permissions.check()`，拒绝原因回灌，禁止执行；Router 自己动手也必须先 `check()`；细节归 [SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)。
6. **阶段视图是事实推导，不是新状态机。** `deriveStage(task, jobs)` 按“被叫停（`stoppedByPerson`）→ 失败 → 排队 → 有本任务在跑作业且任务 done（收尾）→ 有本任务在跑作业（在跑）→ 任务 running（在跑）→ 隐藏子任务（内部）→ 其他结束（待续）”的顺序首行匹配，每次读取重算；不改写 `TaskStatus`。`/tasks` 只给正在跑的非隐藏任务编号，`/cancel`、`/steer` 用同一组候选；`steer` 立即注入用 `guideTask`，排队语义用 `steerTask`；`/steer` 只针对在跑任务，`RouterSession.steer_task` 为 `guideTask || steerTask`。`reapBackground` 与 30 分钟上限见第 4 条。
7. **Watchdog 的硬阈值不交给模型。** Watchdog 每 5 秒巡检（CLI），`stuckMs = 120s`、`abortMs = 600s`（构造函数缺省为 `stuckMs = 60s`、`abortMs` 未设，CLI 显式覆盖）；`idleMs = now - Math.max(task.updatedAt, lastProgressAt)`；超过 `abortMs` 直接 `abortTask` 并通知，不调用判官；只有超过 `stuckMs` 且未超 `abortMs` 才进入提醒或复审。`TaskTrace` 以“最近 8 条内未出现过的 `kind:name:summary`”推进 `lastProgressAt`，并用 `looksRepetitive()` 给粗判；不按“最后一次工具调用”计算无进展时间。
8. **判官只在有界取证下给三种结论。** `createModelJudge` 把工具注册表过滤为 `read_file`、`list_dir`、`run_shell`，不授予 `write_file`/`edit_file`；`runAgent` 不传 `jobs`（同步取证），`maxSteps` 缺省 4；CLI 用 `fast` 角色模型、真实 `PermissionManager`、`commandTimeoutMs = 20_000`。`WatchdogReviewContext` 由该任务的 `task`、`trace`、`idleMs`、`elapsedMs`、`repetitive` 与 `owner === task.id` 的在跑作业组成；`renderReviewContext` 把上述事实写入提示词（当前产出截 1600 字，`renderTrace` 默认最近 24 条）；`parseVerdict` 从后往前解析最后一个合法 JSON，只接受 `continue`/`steer`/`abort`，`steer` 必须带非空 `note`，否则拒收；全部失败归为 `continue`。判官抛错时退回 `remindOnce` 并 `onVerdict(continue, "监督者不可用：…")`，不中止任务。`onVerdict` 对 `continue` 也会触发，CLI 选择不打印。
9. **复审限频、限量、限并发，耗尽不误导。** `reviewCooldownMs = 120s`、`maxReviews = 3`、`maxConcurrentReviews = 2`（CLI 显式设前两者，并发取默认）；`reviewing` 集合保证同一任务同时只审一次；每次复审开始即递增 `count`（判官失败也消耗名额）；`count >= maxReviews` 后只处理一次：有 `onReviewExhausted` 时输出“已连续复核 N 次，判为仍在推进；不再重复巡检…”，否则退回 `onStuck`（旧行为）；`onReviewExhausted` 不得用“无进展/可取消”文案。`apply()` 在判决回来时重查任务状态，已结束或不再 running 就忽略；`abort` 仅在 `abortTask` 成功时回调；`steer` 仅在带 `note` 时调用 `guideTask`。
10. **纠偏要抢在下一步。** `GuidanceQueue` 在每轮循环开始、模型调用之前 `drain()`；`GUIDANCE_HEADER` 固定为“【中途指示（在你执行期间提出，不是新任务）】请据此调整做法；如果与已做的事冲突，以这里为准。”，作为 user 消息注入；不打断正在跑的模型调用/工具。`Router.guideTask(id, note)` 仅在任务 running 且已有 guidance 队列时生效，写 `note/steer` 留痕并转记忆提炼；`Router.steerTask(id, note)` 是“同一 Thread 排一个补充要求任务”；Watchdog 的 `steer` 走 `guideTask`；CLI `/steer` 走 `guideTask`；常驻会话 `steer_task` 先 `guideTask`，未命中（如排队中）再 `steerTask`。不得把 `steer` 判决改回 `steerTask`，否则正在跑偏的那一轮已经结束，纠偏失去意义。
11. **Router 的 `run_shell` 同样受约束。** 常驻会话的 `run_shell` 拒绝明确的长时间等待：`sleep` 换算后 `>= 5s`、`watch` 开头、`tail -f`/`-F`、`until` 开头；错误提示以“不要在这里等”开头并建议派给 Worker 或稍后再查；短 `sleep 0.2` 等探活照常放行。它同样先 `permissions.check()`，再 `resolveInsideWorkspace()`，以 `owner: "router"`、`threadId` 为当前批次 Thread、预算 `min(jobTimeoutMs ?? commandTimeoutMs, 30_000)` 启动后台作业；结束后以 `callback` 事件回到常驻会话，不阻塞调度轮。其他本地工具（文件/知识库只读、记忆、提醒、待办等）仍先过权限检查并同步执行；Router 没有 `write_file`/`edit_file`，需要写文件/试错的活派给 Worker。
12. **范围排除。** 本决定不改变权限/审批/沙箱策略（[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)）、准入/串行/投机（[ADR-0003](ADR-0003-programmatic-guardrails-for-intake-and-execution.md)）、状态持久化与状态后端（[ADR-0005](ADR-0005-local-first-state-backends-without-distributed-locks.md)）；不实现强杀进程组、持久化作业队列、跨进程监督或“向 Watchdog 提问”的对话入口（迁移前 `docs/ALIGNMENT.md` 列为未做，当前源码仍无）。

## 后果

### 正面与获得的能力

- **会话不再被长命令按住**：`run_shell` 立即返回 `Started`，模型可先回复“已开始”或继续读文件/做别的；命令结束异步回注，用户随时能补充、纠偏或取消；Router 的短命令同样不挡调度轮。
- **“派了活、没有结果”类缺陷被结构性堵住**：`waitNext` 谓词只唤醒自己的等待者；`myJobs` + `settled` 两个集合不漏“说最后一句话前就结束”的结果；orphan 接管与 `callback` 补投覆盖“任务已 done、命令还在跑”的收尾窗口；收尾期 30 分钟上限把 `tail -f` 这类挂死作业终止并留下可见原因。
- **等待不被误当打转、打转不再伪装忙碌**：`lastProgressAt` 以“最近 8 条内的新动作”推进，重复失败命令不再刷新进展；判官拿到的是任务目标、产出、在跑作业与留痕等事实，而不是一段转述；`looksRepetitive()` 提供程序粗判。
- **监督有边界、有成本上限**：受限取证工具集（`read_file`/`list_dir`/`run_shell`）、4 步取证、120 秒冷却、3 次上限、2 个并发、硬阈值优先；判官失败/不可解析不误杀；复审用尽单独提示，不诱导取消正常任务；用户能通过阶段视图、`/cancel`、`/steer` 取得可理解的控制权。
- **三种等待的关系清晰可核对**：常量、默认值、覆盖入口与错误文案都能在源码与测试中找到；`run_shell` 超时不再与作业预算混用；`job_output` 一次等到终态，减少无意义轮询。
- **权限没有因后台化被绕过**：Router 与 Worker 共享 `PermissionManager`；后台命令同样过危险命令筛选与审批；被拒绝时明确告知模型不要重复调用。

### 负面、成本与残余风险

- **复杂度明显上升**：作业表、等待者谓词、`settled`/`myJobs`/`orphanJobs`、收尾期回收、阶段视图、留痕、指示队列、判官与解析器、Router shell 限制——任何一处回归都会让“命令跑完但结果丢失/重复/错误终止”重现。`test/jobs.test.ts`、`test/duplex.test.ts`、`test/agent.test.ts`、`test/watchdog.test.ts` 等只是当前锚点，不证明新组合天然正确。
- **硬阈值有误杀面，判官不能豁免**：`idleMs` 依赖 `task.updatedAt` 与 `lastProgressAt`，后台作业运行期间不刷新它们；默认 CLI `abortMs = 600s` 与 `jobTimeoutMs = 10min` 同量级，合法跑满十分钟的构建可能恰在硬阈值附近被中止。若任务等的是外部审批或长网络请求，同样会被判为无新动作。这是“给长任务留足余量 + 必须有硬上限”的取舍，不是已验证无副作用；调参或改判据需真实长任务证据。
- **“只读取证”不是只读隔离**：判官拥有 `run_shell`，它同步执行且能产生副作用；判官只缺 `write_file`/`edit_file`。CLI 传真实权限管理器（`ask` 级会走审批，可能在无人值守时被拒），未传 `permissions` 的嵌入构造会退化为宽松允许回调（危险命令仍被筛）。不能把判官宣传成无法改文件的监督者。
- **中止是协作式的，清理由边界决定**：`abortTask()` 只 `controller.abort()`；`ensureAlive()` 只在每轮循环开始与每个工具调用前检查，正在进行的同步工具/模型调用不会被立即打断，`waitNext` 期间也不监听信号，退出发生在下一次检查点。任务中止不会自动终止其后台作业；作业只在 `handOffJobs`（仅 `llm`）接管与 `reapBackground` 时被回收。`SIGKILL` 只发给 shell 子进程，不保证后代进程或临时资源被清理；进程崩溃后的作业、输出与等待者全部丢失，不承诺恢复或 exactly-once 补投。
- **收尾期上限不是定时器**：`reapBackground` 只在 `pump()` 调用时执行，安静进程可能超过 30 分钟才回收；`program` 形态没有 orphan 接管/补投。Router 队列在模型或本地工具慢时积压，没有请求超时或优先级抢占。
- **判官质量与成本未知**：没有真实模型判官的端到端回归；`test/watchdog.test.ts` 的模型化用例用假 Router 与假判官验证控制流，`createModelJudge` 的真实 `runAgent` 取证链路、解析器与模型提示词在真实任务上的准确率、误杀率与费用未验收。判官失败也消耗一次复审名额；复审用尽若调用方未提供 `onReviewExhausted`，仍会回退到 `onStuck` 阈值提醒（旧行为），只有 CLI 的接线避免了误导文案。
- **`stoppedByPerson` 的宽语义**：`abortTask()` 被 `/cancel`、Watchdog 硬阈值、判官 `abort`、常驻会话 `cancel_task`、`dropDraft` 等路径共用，且无条件置 `stoppedByPerson = true`；因此被系统/判官中止的任务阶段显示“已停”而非“失败”，`findResumable()` 不会自动续接，且不在 `/retry` 的 `interrupted` 候选里（CLI `onStuck` 的“可 /cancel 中止后 /retry”文案与实际范围不一致）。这属于实现与文档口径的已知差异，按源码记录。
- **其它源码核对差异**：常驻会话的 `job_output` 直接裁剪到 4000 字、不等待也不分段，与 Worker 的 `job_output` 不同；`TaskTrace` 的 `kind: "job"` 是预留，当前无 job 留痕写入点；`maxConcurrentReviews` 默认 2 但 CLI 未显式覆盖；`stuckMs`、`abortMs` 的构造默认与 CLI 值不同。细节与原文对照见 [SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md) 的“源码核对边界”。
- **证据等级有限**：本地子进程短命令测试证明控制流与部分真实进程行为，不证明真实长构建、真实模型、系统休眠、跨公网或生产负载；迁移前 P7.1/P7.4/P7.8 的“已完成”声明属于历史验收（[VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 汇总，历史证据，非本轮执行）。

## 落地状态、迁移与复审触发条件

**落地状态。** 已实现于 `src/jobs.ts`、`src/agent.ts`、`src/watchdog.ts`、`src/watchdog-judge.ts`、`src/trace.ts`、`src/guidance.ts`、`src/stage.ts`、`src/worker.ts`、`src/router.ts`（`handOffJobs`/`orphanJobs`/`reapBackground`/`guideTask`/`steerTask`/`runTaskExclusive`）与 `src/router-session.ts`（`refuseWaiting`、`ROUTER_SHELL_BUDGET_MS`、`runLocalTool`、作业工具分支）；回归锚点为 `test/agent.test.ts`、`test/duplex.test.ts`、`test/jobs.test.ts`、`test/watchdog.test.ts`、`test/stage.test.ts`、`test/tasks.test.ts`、`test/core.test.ts`。本 ADR 是迁移时回溯建档，**不改变运行时行为**；迁移前 `docs/IMPLEMENTATION.md` 第二、六章与 `docs/ROADMAP.md` P7.1/P7.4/P7.8 的正文已并入 [SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)、本 ADR 与 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。本次迁移实际执行的统一验证见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)。

**回滚/迁移考虑。** 本决定无数据迁移；回退到同步阻塞或纯阈值会重新引入长命令卡会话、结果丢失与误杀/漏检。若未来改动作业持久化、强杀进程组、把判官改成可写或去掉硬阈值，必须新建 ADR 说明证据与替代方案，保留本记录原文，同步补回归与阶段视图。

**复审触发条件（出现任一即重新评估并可能新建 ADR）：**

1. 真实模型判官在真实长任务上的误杀/漏检/费用不可接受，或判官抛错/解析失败造成用户可见伤害；需要更换判官材料、限制或模型角色。
2. 合法长作业被 `abortMs`/`jobTimeoutMs` 误杀达到业务不可接受，或需要按任务类型配置不同预算/心跳式进展——这会改变“硬阈值优先、不作豁免”的决定。
3. 需要强杀进程组/后代、任务中止时自动终止全部作业、崩溃后恢复作业或跨进程监督/投递——会触碰进程/持久化/状态后端边界（[ADR-0005](ADR-0005-local-first-state-backends-without-distributed-locks.md)、[IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)）。
4. 发现新的“结果丢失/等错人/同会话重叠/阶段与真实状态不一致”路径，或新入口绕过 `JobManager`/`runTask`/`guideTask`；或 `program` 形态被要求支持 orphan 接管与补投。
5. 收尾期作业需要独立定时回收而非依赖 `pump()`；或 Router 的 `job_output`/`steer_task` 行为差异造成实际误用。
6. Watchdog 的 `stoppedByPerson` 宽语义、`/retry` 候选范围与 CLI 提示文案被证明造成用户误解或无法恢复的任务；需要拆分“人工叫停”与“系统中止”的标记。

## 证据与验证边界

- **源码与契约**：`src/agent.ts`（`runAgent`、循环、`executeToolCall`、`startShellJob`、`runJobTool`）、`src/jobs.ts`（`JobManager`、`waitNext`、`renderJobEvent`）、`src/watchdog.ts`、`src/watchdog-judge.ts`（`parseVerdict`、`renderReviewContext`、`createModelJudge`）、`src/trace.ts`、`src/guidance.ts`、`src/stage.ts`、`src/worker.ts`、`src/router.ts`（`handOffJobs`、`deliverJobResults`、`reapBackground`、`guideTask`、`steerTask`、`runTaskExclusive`、`pump`）、`src/router-session.ts`（`refuseWaiting`、`ROUTER_SHELL_BUDGET_MS`、`runLocalTool`、作业工具分支）；行为与常量细节见 [SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)，调度侧串行/归属的互补约束见 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)，地图见[架构蓝图](../architecture/overview.md)。
- **回归锚点**：`test/agent.test.ts`（ReAct/权限/重复调用/`job_output` 等待/长命令预算/纯等待不耗步）、`test/duplex.test.ts`（`JobManager` 启停超时、异步 ReAct、Router shell 拒绝等待与 30 秒预算、收尾期补投）、`test/jobs.test.ts`（`waitNext` 谓词）、`test/watchdog.test.ts`（解析、留痕、指示队列、模型化控制流、硬阈值）、`test/stage.test.ts`、`test/tasks.test.ts`（收尾期回收、硬超时）、`test/core.test.ts`。这些是现有测试锚点；本轮迁移运行了全量 `pnpm test`（含上述回归，总计数见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)），但仍不声称执行过真实模型判官或真实长任务验收。
- **历史证据**：迁移前 `docs/ROADMAP.md` P7.1/P7.4/P7.8 与 `docs/IMPLEMENTATION.md` 第二、六章的“已完成”与机制叙述属于历史文档；合并后的阶段验收与未验收边界见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)，**历史证据，非本轮执行**。`docs/IMPLEMENTATION.md` 中关于真模型“先说要做什么再收尾”的可选用例不属于默认离线回归。本次迁移实际执行的命令、退出码与计数只在 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)。
- **验证边界**：假模型/假判官/注入时钟只证明控制流；本地真实子进程只证明短命令下的作业启停、超时与回注；不证明真实模型判官准确率与成本、十分钟级任务、TTY 审批交互、进程崩溃/强杀后的清理、跨机器/跨公网或生产可用性。以上未验收项与回访触发条件已登记在本文件与 SPEC-0002 的“未覆盖与未验收”中，不当作已承诺能力。

## 取代关系

无。本 ADR 未被任何更晚的 ADR 取代，也不取代任何更早 ADR；front matter 未声明 `supersedes`/`supersededBy`（视为空）。它与 [ADR-0003](ADR-0003-programmatic-guardrails-for-intake-and-execution.md)（准入/幂等/串行/投机）互补、范围不同；[ADR-0001](ADR-0001-adopt-spec-anchored-governance.md) / [ADR-0002](ADR-0002-align-spec-governance-with-interactive-studio.md) 只涉及记录治理。未来若改变全双工/监督的根本取舍，应新建 ADR，在新记录中写 `supersedes: [ADR-0004]` 并把本文件改为 `superseded`、回填 `supersededBy`，保留本决定与历史代价。
