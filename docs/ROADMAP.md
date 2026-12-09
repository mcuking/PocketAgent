# PocketAgent 功能开发计划

依据：《Super-agent 设计探索》（DeepSeek Harness）与《Super Agent 产品形态》（annelywu）。
所有功能都必须能回答一个问题：它支撑了统一性、连续性、机动性、统筹性、主动性中的哪一个。

## 一、现状盘点

已有骨架能跑通「多会话 + 流式回复」，但只能在聊天里说话。

| 模块 | 已有 | 缺口 |
|---|---|---|
| 前端交互 | readline 输入、流式打印、`/new` `/use` `/threads` | 无历史回溯、无审批交互、无多行输入 |
| 事件分发 | 单级事件总线 | 无程序层/语义层两级过滤 |
| 路由调度 | Router/Worker 分层 + 常驻 LLM Session + 订阅直通 | 投机执行未做 |
| 任务执行 | 只会调 LLM，**没有工具** | 不能读写文件、不能执行命令，等于什么都做不了 |
| 记忆 | 内存版长短期记忆 | 不落盘，重启即失忆 |
| 主动触发 | 定时/监听/巡检 + 模型化 Watchdog | 投机执行、外部事件源断线重连未做 |
| 安全 | 无 | 无权限模型、无审计、无路径沙箱 |

结论：**P0 必须先补工具与权限**，否则「个人助理」只是一个聊天窗。

## 二、参考项目与取舍

| 项目 | 可借鉴 | 不照搬的原因 |
|---|---|---|
| Claude Code | 逐次工具审批、会话内 allowlist、`settings.json` 白名单 | 单会话模型，没有 Router/Worker 双层 |
| OpenAI Codex CLI | 审批分档（建议 / 自动编辑 / 全自动）+ 系统级沙箱 | 同上；沙箱依赖宿主能力，跨平台成本高 |
| Cline | 每个工具调用可视化、plan/act 分离 | 绑 IDE，CLI 场景用不上 |
| Aider | REPL 斜杠命令、自动 git 提交 | 只面向代码编辑 |
| OpenHands | 事件流驱动、AgentController 与 Runtime 分离 | 重（Docker 沙箱），本地个人助理过重 |

统一采用：**默认询问、可升权、可白名单**的三态权限，并把审批做成 CLI 里的一次交互，而不是配置文件里的开关。

## 三、分期计划

进度：P0–P5 已全部完成，P6 已完成（HTTP/SSE/webhook 入口，未做 WebSocket）。

### P0 工具系统与权限（阻塞项，最先做）

解决的问题：Agent 没有手，也没有刹车。

- 工具注册表：`read_file` / `write_file` / `list_dir` / `run_shell` / `update_memory`。
- 权限三态：`allow` / `ask` / `deny`，按工具名配置，默认 `ask`。
- 交互审批：`y` 本次允许、`a` 本会话永久允许、`n` 拒绝并回灌给模型。
- 路径沙箱：文件工具限制在工作区内，`..` 与符号链接逃逸一律拒绝。
- 命令护栏：`rm -rf /`、`sudo`、`shutdown` 等直接 deny，不进审批。
- 审计日志：每次调用落 `~/.pocketagent/audit.jsonl`（工具、参数摘要、决策、耗时）。

验收：让 Agent「在 workspace 下建一个 hello.txt 写入内容再读回来」，全程可见两次审批。

**状态：已完成**。`src/permissions.ts` + `src/tools.ts` + `src/agent.ts`，17 个单测覆盖沙箱/三态/危险命令/工具循环。

### P1 交互体验（对应「机动性」）

- 上下键翻历史，历史落 `~/.pocketagent/history`，跨进程保留。
- 多行输入（`\` 续行 / `Ctrl+J`），`Ctrl+C` 清空当前行而非退出。
- 斜杠命令补全（Tab）、`/model` `/perm` `/clear` `/compact`。
- 工具调用可视化：一行摘要 + 折叠结果，不刷屏。

验收：新开终端按上键能翻到上次会话的输入。

**状态：已完成**。历史落 `~/.pocketagent/history`，跨进程保留；`Ctrl+C` 清行、行尾 `\` 续行。

### P2 Router 智能化（对应「统筹性」）

- Router 接轻量模型：判断「直接答 / 派 Worker / 拆分多任务」。
- 两级过滤：程序层按来源与白名单先筛，语义层再判是否需要行动。
- Worker 订阅 Thread：同一 thread 的后续事件直通 Worker，不经 Router 再判。

验收：一句「先查一下天气，再帮我写个周报模板」被拆成两个任务并发执行。

**状态：已完成**。`src/planner.ts` 两级规划：默认启发式（按并列标记切分，零成本），`llm` 模式下启发式拿不准才调一次模型；两者结果都要过「独立性检查」——含「然后 / 接着 / 先…再…」这类顺序表达、或后一句引用「结果 / 上述 / 刚才」时一律不拆，避免两个 Worker 重复干同一件事。拆出的子任务各占独立会话名，由 Router 聚合成一条回答；同一会话内串行、不同会话并行。`/planner off|heuristic|llm` 运行时可切，`config.json` 的 `planner` 字段持久化。

注：原验收句「先查一下天气，再帮我写个周报模板」按顺序表达处理为**单任务**。这是实现后对原计划的修正：有依赖关系的一句话拆给两个 Worker，只会让后一个重做前一个的工作，更慢也更贵。真正的并行拆分场景是「查明天天气，另外帮我写个周报模板」。

**补做（2026-12-08）：常驻 LLM Session**。此前 P2 只落到「程序分发 + 词表拆分」，Router 从不调模型，读不懂意图与归属（「刚才那个结果再算一遍」不知道指哪件事、「算了，改成只要数字」被当成新任务）。现补上 Super-agent 文章里 Router 的真形：`src/router-session.ts` 的 `RouterSession`，一个常驻模型会话，带 `dispatch_worker` / `list_tasks` / `read_task` / `steer_task` / `cancel_task` 五个工具，每轮决定「直接回答 / 派 Worker / 追加要求 / 查状态」。三个形状约束：落盘只留主干（`trunkOnly`，工具往返全丢，细节靠 `read_task` 链式召回）；事件积压合并成一批（`renderBatch`，`lastBatchSize` 可观测）；同会话已有任务在跑时后续事件直通不回模型。`RouterOptions.mode` 选 `llm`（默认，`config.router`）/ `program`（旧行为，脚本与测试用；关闭常驻会话），`/router [llm|program]` 运行时可切。真实模型验收：Router 把「统计 src 下 ts 文件数」派给 Worker（`thread=work-ts-count`），Worker 回 24，Router 汇总「24」；紧接着「刚才那个数字乘以 2」直接答 48，未派活。

### P3 记忆持久化（对应「连续性」）

- 长期记忆落 `~/.pocketagent/memory/<ns>.json`，启动加载。
- 会话历史落盘，重启后 `--resume <thread>` 接着聊。
- Inline & Spill：近期对话内联，超阈值摘要压缩后溢出到长期记忆。

验收：重启进程后问「我上次让你记的那件事是什么」，能答对。

**状态：已完成**。长期记忆 `~/.pocketagent/memory/<ns>.json` 启动加载、每次提交注入上下文；会话历史落 `~/.pocketagent/sessions/<thread>.json`（一会话一文件，先写 `.tmp` 再 rename，进程被杀不会留半截 JSON），只存 user/assistant 双边，工具中间态不落盘；子任务会话不落盘，避免污染列表。CLI 侧 `/sessions` 列历史、`/resume <名字>` 恢复并接着聊。

**记忆分层已完成**（`src/memory.ts` 的 `ScopedMemory`）。原来所有事实都写进 `user` 一个命名空间，撞的墙很具体：「用 pnpm 不要用 npm」在 A 项目成立、在 B 项目就是错的，而「回复用中文」跟项目无关，混在一起只能越长越不敢信。现在按 项目 → 角色 → 全局 分三层（`project:<name>/<ns>`、`role:<name>/<ns>`、`<ns>`）：读从近到远取第一个有值的就是答案，写**只写最具体那一层**——写穿三层看着保险，实际会让「这条约定属于谁」永久说不清。`Router.setScope()` 在事件带 `meta.project` 时登记，没登记就是全局，不凭会话名猜项目（猜错比不知道更坏）。

**Inline & Spill 已完成**（`src/context.ts`）。原实现是 `history.slice(-24)`，按**条数**硬截：24 条都很长时照样可能爆窗口，24 条之前的约定又被静默丢掉。改为按**字符体积**判断（默认 24000 字符，未超则不调模型、零成本），超了把早已聊完的段落交给模型压成不超过 300 字的摘要，**内联**回上下文头部，最近 12 条原文保留。摘要消息带固定前缀，再次压缩时会连同上一份摘要一起重写，所以摘要恒为一条、不会越滚越长；压缩结果立刻回写磁盘，重启不会重复摘一遍。模型不可用或返回空摘要时退化为保守截断（只留最近若干条），绝不让压缩把任务搞挂；保留段自身超预算还会继续往前砍，宁可只剩最近一轮也不爆窗口。

### P4 主动触发（对应「主动性」）

- Watchdog：定时触发（cron 表达式）、文件变化监听、任务超时回收。
- 主动汇报：后台任务完成或失败时，在下一个空闲提示符处插入通知。
- 冷却与配额：同一事件源限频，避免刷屏。

验收：设定「每天 9 点提醒我看板」，到点在 CLI 里主动出现。

**状态：已完成**。`/remind` 支持相对时间、绝对时刻、`明天 HH:MM` 与 `每天 HH:MM`（触发后自动排下一次，`timer.unref()` 不拖住进程退出）；`/reminders` 带序号，`/unremind <序号>` 可取消。`/watch <路径>` 用 `fs.watch` 监听文件或目录，按文件名去抖 400ms，区分「已修改 / 有变化 / 已删除」，`/watches`、`/unwatch <序号>` 管理。Watchdog 每 5 秒巡检，任务 2 分钟无进展主动提示（P7.4 起先由模型判官判断，阈值兜底）。cron 表达式、递归监听、事件限频配额未做。

### P5 持久在线与自愈（对应「持久」）

- 进程守护：崩溃后状态可恢复，未完成任务标记为 `interrupted` 并可重试。
- 心跳与超时：Worker 卡死超过阈值则中止并回报。
- 断线重连：外部事件源（webhook / IM）重连退避。

验收：`kill -9` 后重启，未完成任务出现在 `/tasks` 中可继续。

**状态：已完成（核心部分）**。每次任务状态变化都写 `~/.pocketagent/tasks.json` 快照（原子写）；启动时把所有残留任务标为 `interrupted` 并主动播报，`/retry <序号>` 沿用原会话与原目标重跑，未重跑的中断项会继续保留在快照里（不因为退了一次就丢待办）。ReAct 循环每步入口和每次工具调用后检查 `AbortSignal`。Watchdog 每 5 秒巡检，2 分钟无进展时请模型判官看一眼（判「在推进 / 方向偏了 / 卡死」），10 分钟仍未动则强制中止并告知可用 `/retry` 重来——详见 P7.4；`/cancel` 支持随时手动中止。未做：外部事件源的断线退避重连（P6 才有外部事件源）。

### P6 多入口（可选）

- 本地 HTTP / WebSocket 服务，供手机端或其他客户端接入。
- Webhook 回调入口，接 IM 与 GitHub 事件。

验收：`curl` 一个 webhook 能把事件投进指定 thread。

**状态：已完成**。`pocketagent serve` 起 `src/server.ts`（零依赖，只用 `node:http`）：`POST /ingest` 投递、`POST /webhook/:thread` 接外部事件（纯文本/JSON，含 `{issue:{title,body}}` 嵌套）、`POST /retry` 按序号重跑中断任务（`POST /ingest` 是重发新任务，`/retry` 才是「接着上次干」，且沿用本进程的工具与权限）、`GET /events` 用 SSE 推任务状态（带 15s 心跳）、`GET /tasks` 与 `/threads` 查状态、`GET /health` 探活不受口令限制。`POCKETAGENT_TOKEN` 启用 Bearer 口令（也支持 `?token=`，方便浏览器打开）。**未做 WebSocket**：当前只有服务端单向推送需求，SSE 足够且是 Node 内置能力；双向实时协作等真有场景再加。

## 四、执行顺序与理由

```
P0 工具+权限  →  P1 交互  →  P3 记忆持久化  →  P2 Router 智能  →  P4 主动  →  P5 自愈  →  P6 多入口
                                                              └→ P7 全双工 → Watchdog 模型化 → 投机 → 云端/端侧
```

P0 是所有能力的前提。P1 决定日常可用性，且成本低，紧随其后。P3 提前到 P2 之前，因为 Router 的语义判断需要跨会话记忆才有意义。P0–P6 已全部落地：P5 是「跑不丢」，P6 是「换入口不重写逻辑」。

### P7 对齐 Super-agent 的机制缺口（进行中）

依据两篇参考文章逐条比对后剩下的、确实做不到的机制。顺序按依赖排：全双工是地基（决定 Worker 能不能被中途打断、结果能不能异步回投），Watchdog 模型化依赖它，投机执行再往上，云端/端侧分离会改产品形态放最后。

**P7.1 全双工异步 ReAct（已完成）**。此前 `run_shell` 是同步 `await`，跑三分钟就三分钟听不进话。`src/jobs.ts` 的 `JobManager` 把工具调用变成作业：`start()` 立刻返回 `job_` id，进程后台跑、输出累积，结束由上层投回会话。`runAgent` 在「模型这轮没要工具」时检查手上作业（`myJobs` + `settled` 两个集合，只判断「在跑的」会漏掉说最后一句话之前就结束的作业），有结果就注入「后台作业结果」继续循环，等到 `jobWaitMs`（10 分钟）还没结束就先收尾、作业继续跑。配套三工具 `list_jobs` / `job_output`（带 `offset`/`limit`）/ `stop_job`。Router 也接同一套：它起的命令 `owner: "router"`，结束经 `jobs.onSettled` 变成一条 `callback` 事件回到调度会话，不会拖住调度轮。

**P7.2 真订阅 + Router 仍观测（已完成）**。原来「同会话有任务在跑就 `submit()`」正是文章批评的绕开 Router 会丢全局状态。现在 `EventBus` 真正接进 `post()`：`runTask` 时 `ensureThreadSubscription` 订阅该 Thread，同 Thread 后续事件由 `deliverToSubscribers` 直投（多对多，一个 Thread 可被多个订阅者关心），会话收敛时 `maybeConvergeThread` 退订。直通不唤醒模型，但 `record()` 把事件写进观测环、`noteBypassed()` 记一笔，下一轮 `renderIncoming()` 以「已投给 N 个 Worker」的概要带出来，`read_events` 可取原文。同时补上程序层准入 `admit`（`defaultAdmission`：空文本丢弃、`meta.mute` 只记录）。

**P7.3 Router 保留基础干活能力（已完成）**。两篇文章在这一点上互相矛盾（一篇说 Router 可不配 Bash，另一篇消融结论是「完全禁止偏激进」），取后者：`LOCAL_TOOL_NAMES = ["read_file", "list_dir", "run_shell"]`，提示词写死「一句话的小事自己干，多步/写文件/试错一律派 Worker」。Router 的 `run_shell` 同样走 `jobs.start()`，不阻塞调度轮。

**P7.1 补丁：等结果只能等自己的作业（已完成）**。`JobManager.waitNext` 原本是全局唤醒表，任何作业结束都会把所有等待者叫醒并清空。多任务并行时，别人的命令结束会把当前任务叫醒，醒来发现没有自己的结果，于是走「等到上限」分支：任务标成完成、写一句「后台作业仍在运行」，自己的命令还在跑，输出再也没人收——这就是「派了活、没有结果」。现在 `waitNext(timeoutMs, match)` 带谓词，只摘走匹配的等待者；任务收尾时仍在跑的作业登记进 `orphanJobs`，结束时由 Router 补一条 callback 回来。另外同一次工具调用（名字 + 参数完全相同）最多执行 3 次，超时错误明说「不要原样重试」。

**P7.4 Watchdog 模型化（已完成）**。阈值降级为「什么时候值得看一眼」，判决交给 `src/watchdog-judge.ts` 的独立会话：拿任务目标、已跑时长、距上次动作、当前产出、在跑作业、最近动作留痕，必要时自己用只读工具核实产物，只回答 `continue` / `steer` / `abort`。三条配套设计：① `src/trace.ts` 把「最后一次动作」和「最后一次**新**动作」分开记，判「多久没进展」而不是「多久没动」，否则死循环会一直显得很忙；② `src/guidance.ts` 的立即注入通道，让 `steer` 抢在下一次模型决策前生效，而不是排队等这一轮结束；③ 硬阈值 `abortMs` 不交给模型，久到离谱一律中止。复审限频 120s、限量 3 次、限并发 2，判官自己出错退回阈值提醒，绝不凭猜疑杀任务。

**P7.8 阶段视图与收尾期作业（已完成）**。`/tasks` 原来只写 `done` / `running`，交界处会骗人：任务标成 done、它起的命令还在跑，屏幕写「已完成」，用户以为结果到手，实际上执行者已经退出、没人再去读那份输出。`src/stage.ts` 的 `deriveStage()` 补第二种真话——不是新状态机，是从任务状态、是否被本人叫停、名下作业是否在跑推出来的视图，判据按顺序首行匹配（叫停 → 失败 → 排队 → 收尾 → 在跑 → 待续 → 内部子任务），每次读时重算所以不可能与真实状态不一致。配套 `Router.reapBackground()`：收尾期作业 30 分钟上限（`BACKGROUND_GRACE_MS`），超时终止并把「收尾期后台命令超过时间上限」写进输出；它挂在每次 `pump()` 里顺带跑，不另造定时器。`/tasks` 的序号只给正在跑的任务，与 `/cancel <序号>`、`/steer <序号>` 对齐。另：Router 自己的 `run_shell` 拒明确的长时间等待（`sleep ≥5s`、`watch`、`tail -f`、`until`），预算收窄到 30 秒（`ROUTER_SHELL_BUDGET_MS`）——调度层卡一秒，这期间进来的新事件就全在排队。

**P7.5 投机执行（已完成）**。文章里的形态：后台先按猜测动手，用户真提了就直接交付，没提就丢弃。`src/speculative.ts` 的 `DraftStore` 是关键那一层——**没被采用的活不许产生副作用**，所以结果先进草稿区（`draft_N`），`adopt_draft` 才转正、`drop_draft` 连带 abort 任务，超 `DRAFT_TTL_MS`（2 小时）自动丢弃。只给 `readOnly` 的规则（`speculative: true`）开这个口子：回滚逻辑永远比干活逻辑长且一定会漏，别指望事后撤销。投机任务 `hidden: true`，不进 `/tasks`。只在 `intake.mode === "auto"` 下发生，`observe` 模式不能真干。工具侧 `list_drafts` / `adopt_draft` / `drop_draft`，CLI 侧 `/drafts`、`/adopt`、`/drop`。

**P7.7 准入与授权（已完成）**。依据参考实现（`dsh-superagent-prototype` 的 002-authorization）补上「谁能让它动手」这一层。三档强度 `explicit` / `inferred` / `none` 由 `src/intake.ts` 的纯函数 `gate()` 判出，零模型调用；候选另有 `off` / `observe` / `auto` 三态，`observe` 记录「本会接受」但不派活（否则这个模式和关闭没有区别）。幂等靠 `AgentEvent.triggerId`（来源系统的原始消息 id）而不是 `event.id`，重投只处理一次——交给模型判断不可靠，它每次都认为这是新请求。放行留 `Mandate` 凭据（谁、凭什么、按哪个策略版本），`policyVersion()` 给策略打指纹，`revalidate()` 在**续做**前按今天的规则复核：候选要求仍是 `auto` 且命中的规则仍启用，任何凭据都要求发件人仍在名单内。`Router.findResumable()` 让已结束的任务能被同会话的一句人话叫起来（bot/CI 不行、本人叫停过的不行、凭据失效的不行），判定依据写进 `IntakeLedger`，`/intake` 可查。HTTP 入口 `extractPayload()` 归一 `user`/`sender.login`/`source`/`groupName`/`bot`/`mention`/`messageId`，事件信封带上发件人与信道，回复长度按信道自适应；`RouterSession.renderReminder()` 每批事件前注入现场信息（本机时间与星期、信道、发件人、该会话最近三个任务），模型不必再猜"今天几号"、也不必反问"刚才那个是哪个"。`RouterSession.renderPolicy()` 每轮把策略段（版本、处置、明确请求豁免、允许发起的人、启用规则、observe/off 下的克制约束）拼在系统提示词末尾，改配置下一轮即生效、不必重启。规则分两档落地：写了 `match` 的（关键词/正则/信道/发件人/来源）由 `matchRules` 给机械判据，推断型候选配了判据却一条不命中会被降级并写明「机械判据未通过」；只写 `instruction` 的仍由模型自评。`validateRules()` 在 `setIntake()` 落地前拒掉四种坏规则——正则写错、`match` 无条件、关键词全空串、id 缺失或重复，因为 `matchRules` 对写错的条件是静默跳过，写坏的规则要么恒不命中、要么恒放行。未做：每条规则都能机械化（`instruction` 型仍靠自评）、Eval 超时与 `unavailable` 记账、按平台配置不同准入表（现在全局一张）。

**P7.6 计算/状态/环境分离（部分完成）**。`src/state.ts` 先补上「状态放哪儿」的接口：`get`/`put`/`delete`/`list` 四个动作，`FileBackend`（原子写，崩在写一半也不会读到半截 JSON）、`HttpBackend`（GET/PUT/DELETE + `?prefix=` 列表，协议故意做到最笨，远端可以是十行服务）、`MemoryBackend`（测试用）。`StateTaskStore` 把任务快照放到后端上并做写回：`save()` 只更新内存快照、排队刷远端，`hydrate()` 必须在 Router 构造前 `await` 完（构造时就要把上次没完成的活捞出来问用户）。一个环境变量 `POCKETAGENT_STATE_URL` 决定走远端还是本地，**不做自动发现**——算错一次状态就写到别人机器上了。未做：端侧 daemon、云端无状态 + DB 那一半、历史与记忆也搬上后端（现在只有任务快照）。

**P7.9 同一会话串行（已完成）**。这不是设计，是实测抓出来的 bug。`scripts/batch-probe.mjs` 用假模型（固定耗时，锁调度器行为而不是服务端延迟）测三种批处理形态，第一次跑就红了：单会话 8 条连发，3 个任务同时在同一个会话里跑，各自读同一份历史又各自写回去，最后只剩最后一份——用户看到的就是「发了六条，回得乱、还丢了四条」。根因是队列路径（`pump`）会跳过忙着的会话，但阻塞式入口 `ingest` 直接调 `runTask`，没有那道闸。修法是把串行放到唯一入口 `runTask` 里：每个会话一条 promise 链，先把队尾换成「我在前一个之后跑」再等它（如果各调用点各自 `await` 同一个 prev，六条同时到了会一起放行——第一版就是这么错的）；排队期间 Worker 名额可能已被别人拿走，所以 `preset` 只在还空着时才算数。修后实测：单会话 8 条约 190ms、按序、零重叠；6 会话 × 4 条并发峰值正好 3/3（3 个 Worker 跑满且不超）；60 条突发零丢弃、约 500 条/秒。另补分摊曲线（同一脚本场景 D，llm 模式）：投 N 条消息的模型调用次数 N=1 为 1、N=2 为 2、N≥4 稳定为 2，即每条分摊 ≈2/N——一次调用覆盖多条，这是批处理真正要证明的那条性质。数据见 `docs/BATCH.md`，回归见 `test/serial.test.ts`（看时间线不看内部标志）。

## 五、验收基线

每期合并前必须：`pnpm typecheck` 通过、`pnpm test` 全绿、真实终端手工走一遍对应验收场景、README 同步更新。调度相关的改动另跑 `node scripts/batch-probe.mjs`，三个场景必须全绿（单会话不重叠且按序、并发峰值等于 Worker 数、突发零丢弃）。
