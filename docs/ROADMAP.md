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

## 三、第一阶段分期计划：Super-agent 运行时内核（P0–P7）

进度：第一阶段（P0–P7 运行时内核）与第二阶段（P8–P18 全场景个人助理、可视化配置及 macOS / Android 双端系统级体验）均已完成（`v0.8.0`，26 个测试文件 / 238 条单测全绿）；第三阶段中 P19 语义向量接入与 P22 Android 富媒体分享+弱网缓存已完成模拟器 release 验证（`v0.8.0`，阶段性基线 28 个测试文件 / 246 条单测全绿；真机未验证，P22 预览的后续实测见该章），Web 前端构建位于 `apps/web/`（当前由 `apps/web/src/legacy/` 单页提供界面），P20 固定域名隧道与 Docker 部署已完成源码实现及离线验证、待真实云端/Docker 验收，P21 端云协同执行节点协议已完成源码实现与同进程真实回环 HTTP 自动化验证，**真实 Cloudflare/Docker/家用 Mac 原生验收尚未执行**；P23 ICS/RSS 订阅、外部推送与主动管家设置已完成源码实现和离线自动化验证，**真实公网订阅源/第三方推送通道与双端真机尚未验收**（详见 P23 章节）。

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
[第一阶段：Super-agent 运行时内核（已完成）]
P0 工具+权限 → P1 交互 → P3 记忆持久化 → P2 Router 智能 → P4 主动 → P5 自愈 → P6 多入口 → P7 全双工/模型化监督/投机/准入

[第二阶段：懂我的全场景个人助理（当前主线）]
P8 多模型网关与分层路由  →  P9 三层个人记忆与画像  →  P10 生活工作工具与 MCP  →  P11 主动式管家  →  P12 macOS 桌面端 + Android 端
```

P0–P7 把「可靠的并发异步运行时内核」立住了，但此时的 Agent 仍偏科在「本地终端改代码」：单模型硬编码、记忆只截前 12 条 JSON、工具锁在单一工作区、交互困在命令行。

第二阶段按依赖顺序破局：
1. **P8 先换与厂商解耦的多核大脑**：后面记忆后台提炼、日常问答、复杂方案推演、拍照识图需要不同档位和能力的模型协同，先把标准多协议 Provider 注册表与角色分层路由打通（绝不绑死单一网关，换任何厂商或自建代理只改配置不改代码），成本和延迟才可控。
2. **P9 再装「懂我」的记忆底座**：有了轻量模型槽位，才能低成本做对话后的隐式画像提炼与检索召回，让后续所有工具执行都建立在「认识用户」的前提上。
3. **P10 补齐生活与工作手脚**：把持久化日程提醒、待办目标、联网检索、本地多知识库挂载与 MCP 生态接进来，Agent 才真正能处理代码之外的日常事务。
4. **P11 建立主动管家节律**：在记忆、日程、待办齐备后，补上「目标驱动」的主动简报、复盘与免打扰配额。
5. **P12 交付自有双端（macOS + Android）**：不走第三方 IM 机器人弯路，直接在 `pocketagent serve` 之上补齐客户端协议与远程审批，交付原生桌面端与移动端。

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

## 五、第二阶段分期计划：懂我的全场景个人助理（P8–P12）

核心目标：基于已成型的 Super-agent 双层并发内核，构建一个**真正懂我、覆盖生活与工作全场景、可自由接入并分层调度任意大模型厂商/网关、且拥有 macOS 桌面端与 Android 移动端原生体验**的个人助理。

### 三项关键产品与架构取舍

1. **与特定厂商/网关彻底解耦，做「多协议 Provider 注册表 + 角色分层路由」**：代码层绝不硬编码绑定任何单一网关（开发期可临时挂载本地网关，后续随时无感切换至 DeepSeek 官方、OpenRouter、Anthropic Claude、OpenAI、Gemini 或本地 Ollama，只需改配置不改一行代码）。原生实现 `openai-completions`、`openai-responses`、`anthropic-messages` 三大通用协议与 `/v1/models` 动态发现，按职责把模型分成快/强/推理/视觉/本地隐私几档协同调度。
2. **优先做自有双端（macOS 桌面端 + Android 端），暂不做第三方 IM 机器人**：日常交互不依赖飞书/Telegram 等消息软件，直接围绕 `src/server.ts` 扩展标准 Client API 与远程授权协议，交付桌面菜单栏常驻 + 全局快捷键唤起 + Android 随身端，避免受制于第三方 IM 的富文本限制与回调链路。
3. **无感记忆沉淀 + 100% 透明可控**：记忆层用 Node.js 内置 `node:sqlite`（零原生编译依赖）支撑全文 + 语义混合检索与后台自动提炼，但每一条画像与偏好对用户可读、可改、可一键遗忘，不做黑盒猜忌。

---

### P8 多提供商大模型中枢与分层智能路由（对应「统筹性」与「机动性」）

解决的问题：`src/llm.ts` 绑死单一 OpenAI Chat Completions 实例，Router 分发、摘要压缩、Watchdog 巡检与复杂推理全部挤在同一个模型上，既无法自由混搭不同厂商/协议的大模型，也无法做快慢分层、思考展示、多模态输入与故障降级。

- **多协议 Provider 适配与动态发现**（重构扩展 `src/llm.ts` + 新增 `src/models.ts`，保持原生 `fetch` 零第三方 SDK）：
  - 支持在配置中声明任意多个 `providers`（每个 Provider 指定 `protocol`、`baseUrl`、`apiKey` 或 `apiKeyEnv` 及可选静态/动态模型列表），切换模型源只需改 `~/.pocketagent/config.json` 或环境变量；
  - 原生兼容三大主流协议：**OpenAI Chat Completions**（`/chat/completions`，覆盖 DeepSeek、OpenRouter、Qwen、Moonshot、Ollama 等）、**OpenAI Responses API**（`/responses`，覆盖新一代推理与聚合网关）、**Anthropic Messages API**（`/messages`，覆盖 Claude 原生接口）；
  - 支持 `GET /models` 动态拉取并缓存远端可用模型目录；
  - 扩展 `ChatMessage` 支持多模态内容块（文本 + 图片 Base64/URL）与 `reasoning`（`reasoning_content` / reasoning summary / thinking block）流式回调。
- **按职责槽位分层路由（Role-based Model Hub）**：
  - 在 `~/.pocketagent/config.json` 配置逻辑角色槽位（写 `<provider>/<model>`，解耦业务代码与具体模型名）：
    - `fast`：常驻 Router 意图判断、`compactHistory` 摘要压缩、后台记忆提炼、Watchdog 巡检（低延迟、低成本）；
    - `smart`：日常对话与常规 Worker 工具执行（默认主模型）；
    - `reasoning`：复杂任务拆解、深度调研、工作方案推演、长文写作；
    - `vision`：桌面截图理解、手机拍照识图（账单、白板、证件/日程海报）；
    - `local`（可选）：标记为 `private` 的隐私会话强制走本机 Ollama 模型。
  - `dispatch_worker` 增加可选 `modelTier`（`fast` / `smart` / `reasoning` / `vision` / `local` 或显式 `provider/model`），Router 可按任务性质自动选档派发。
- **自动容灾（Fallback）与用量记账**：
  - 每个槽位支持配置 `[主模型, 备选模型1, 备选模型2]` 降级链：遇 429 限流、5xx 或网络超时自动无感切备选模型重试，避免单点网关抖动把整轮对话搞挂；
  - 记录每次调用的 `provider/model`、耗时与输入/输出 Token，支持 CLI `/models` 查看可用模型、`/model` 会话级或全局热切换、`/usage` 查看累计用量，并在 HTTP Server 暴露对应查询与切换端点。

验收：通过配置文件挂载任意网关或多家 Provider 后，`/models` 可列出可用模型；Router 调度与摘要走 `fast` 槽位，复杂派单走 `reasoning` 槽位并透出思考过程；主模型返回 503/超时时自动降级到备选模型跑完任务；更换底层 Provider 无需修改任何源码。

**状态：已完成**。`src/llm.ts` 扩展支持 `openai-completions` / `openai-responses` / `anthropic-messages` 三协议、图片输入与思考流；`src/models.ts` 实现 `ModelHub`（多 Provider 注册、远端 `/models` 动态发现、`fast`/`smart`/`reasoning`/`vision`/`local` 五档分层、主备容灾切换与 Token 用量统计）；`Router` 自动将常驻调度/历史压缩/拆单路由到 `fast` 槽位，`dispatch_worker` 支持 `modelTier` 分档派发；CLI 新增 `/models` `/model` `/usage`，HTTP Server 新增 `GET /models`、`POST /model`、`GET /usage`。`test/models.test.ts` 覆盖离线单测，并在真实网关下完成多模型协同端到端验收。

---

### P9 「懂我」的三层个人记忆与画像引擎（对应「连续性」）

解决的问题：当前 `FileLongTerm` 是扁平 JSON KV，且 `buildNotes()` 只截取前 12 条硬塞进上下文；模型不主动调 `update_memory` 就什么都留不下，聊得再久也记不住用户的脾气、作息、人际背景与演进中的习惯。

- **内置 SQLite 混合检索底座**（`src/memory-store.ts`，基于 Node 22+ 内置 `node:sqlite`）：
  - 落盘 `~/.pocketagent/memory.db`，结合 FTS5 全文检索 + 轻量向量相似度 + 时间衰减与访问频次加权，每次按当前话题动态召回最相关的 Top-K 记忆，替代“前 12 条硬截”。
- **三层个人记忆模型**：
  1. **L1 核心画像（Core Persona，精炼 ≤800 字常驻注入）**：用户身份与职业背景、作息习惯、沟通与输出偏好（如结论先行、讨厌客套、偏好结构化对比）、禁忌项、当前阶段主线目标。
  2. **L2 情景时间轴（Episodic Memory，按时间段 + 语义混合召回）**：重要的生活与工作事件、历史决策、会议结论、某次出行或复盘，记录发生时间与来源 `threadId` 以便顺藤摸瓜。
  3. **L3 实体与关系网络（Semantic & Entity Memory）**：身边关键人物档案（家人、同事、合作伙伴的称呼与协作习惯）、长期项目约定、生活偏好；引入 **`supersede` 演化链**——习惯变化时将旧条目指向新条目而非直接抹掉，既防新旧冲突，又保留变化脉络。
- **后台无感沉淀与纠偏学习**（`src/memory-extractor.ts`）：
  - **隐式提炼**：会话收敛空闲或触发 `compactHistory` 压缩时，异步调用 `fast` 槽位模型从对话中提取新事实、偏好与承诺事项归档入库；
  - **纠偏转规则（Steer-to-Preference）**：当用户调用 `steer` 中途纠偏，或明确表达“以后别这么写 / 记住按这个口径”，自动提炼为长期行为准则。
- **模型检索工具与用户透明管控**：
  - 给模型配齐 `memory_search` / `memory_upsert` / `memory_forget`；
  - 提供 `/persona`、`/memory` 命令及 HTTP 管理接口，用户可随时检视、手动修正或彻底擦除任意记忆条目。

验收：在日常对话中自然提及个人作息、偏好文风与某位合作同事的背景（全程不显式要求“记住”），重启并在新会话中让 Agent 准备与该同事的沟通材料时，能自动贴合用户风格与对方背景产出；改口新习惯后不再沿用过期偏好。

**状态：已完成**。`src/memory-store.ts` 基于内置 `node:sqlite` 实现三层个人记忆库（L1 `persona` 核心画像常驻注入 + L2 `episodic` 情景时间轴 + L3 `semantic` 人物与偏好网），结合中英双字 FTS5 全文检索、本地特征哈希余弦相似度、时间衰减与作用域加成突破“前 12 条硬截”，并内置 `superseded_by` 演化链与旧版 JSON 自动迁移；`src/memory-extractor.ts` 在每轮对话后用 `fast` 模型异步无感提炼个人事实、在 `steer` 纠偏时自动沉淀长期规则；新增 `memory_search` / `memory_upsert` / `memory_forget` 工具、CLI `/persona` `/memory` 命令以及 HTTP `/persona` `/memories` 接口。同时修复了 `RouterSession.drain()` 在 `.finally` 微任务间隙收到回调时的潜在漏排竞态。`test/persona-memory.test.ts` 单测与真实多轮跨重启端到端验收均通过。

---

### P10 生活与工作工具链 + MCP 生态接入（对应「机动性」与「主动性」）

解决的问题：现有工具只有面向单一代码目录的文件读写与 `run_shell`，`Scheduler` 重启即丢且对模型不可见，缺少处理日常日程、待办、资讯检索与个人知识库的手脚。

- **持久化日程提醒与模型级调度工具**（升级 `src/scheduler.ts`）：
  - 提醒与周期任务原子落盘至 `~/.pocketagent/schedules.json`，启动自动恢复；进程离线期间错过的提醒在恢复启动时合并补报说明，不静默吞掉；
  - 扩展支持工作日、每周几、每月及标准 Cron；
  - 将 `schedule_create` / `schedule_list` / `schedule_cancel` 注册进 `ToolRegistry`，让模型能直接把用户的一句「每周五下午四点半提醒我汇总周报」落成真实定时任务。
- **个人事务与生活记录中枢**（`src/todos.ts`）：
  - 内置结构化待办与长期目标管理（优先级、截止时间、生活/工作标签、关联目标、子步骤）及随手记（开销账目、运动健康、灵感闪念），同时向模型工具与客户端界面开放。
- **联网感知与本地多知识库挂载（Vault Mounts）**：
  - 内置 `web_search`（支持可配搜索源）与 `web_fetch`（正文净化提取为 Markdown，用于查资料、追动态、总结外部文章）；
  - 突破单一 `workspace` 限制：支持在配置中按白名单挂载多个本地目录（如个人笔记库、常用文稿夹、资料归档目录，分目录控制 `readonly` / `readwrite`）并提供跨库检索工具。
- **MCP（Model Context Protocol）客户端接入**（`src/mcp.ts`）：
  - 支持连接标准 `stdio` 与 `HTTP/SSE` MCP Server，外部能力统一收口到 `ToolRegistry`，复用同一套 `PermissionManager` 三态审批与审计日志。
- **场景技能包（Skills / Playbooks）**：
  - 支持在 `~/.pocketagent/skills/` 下用 Markdown 定义个人标准工作流（如周报整理、出行清单、账单汇总、读书笔记、面试复盘），Worker 按需加载，不撑爆常驻提示词。

验收：用自然语言让 Agent 设定一条每周重复提醒并重启进程，提醒依然有效；挂载本地文档目录并结合联网搜索，能融合个人既有笔记与最新外部信息产出一份完整的工作/生活方案。

**状态：已完成**。`src/scheduler.ts` 支持 `schedules.json` 原子落盘、离线错过提醒补报、工作日/每周/每月/5 段 Cron 及 20 天安全分段延时；`src/todos.ts` 基于 `node:sqlite` 实现 GTD 待办、长期目标（Goal）与生活随手记（记账/健康/闪念）及统计；`src/web-tools.ts` 实现带内网 SSRF 拦截的 `web_fetch`（HTML→可读 Markdown）与多源 `web_search`；`src/vaults.ts` 与 `src/skills.ts` 支持多知识库目录只读/读写白名单挂载与个人工作流技能包；`src/mcp.ts` 零依赖实现标准 `stdio` 与 `Streamable HTTP` MCP 客户端并接入 `ToolRegistry` 与 `PermissionManager`。CLI 新增 `/todos` `/goals` `/log` `/vaults` `/mcp`，HTTP Server 新增 `/schedules` `/todos` `/goals` `/logs` 接口。`test/life-work-p10.test.ts` 与真实模型自然语言排程/记账/待办端到端验收均通过。

---

### P11 主动式管家闭环与目标驱动（对应「主动性」与「统筹性」）

解决的问题：补齐 `docs/ALIGNMENT.md` 中标注未做的「主动执行第三层：目标驱动」，让个人助理在有边界、不扰民的前提下主动替用户盯住重要目标与日常节律。

- **早晚例行管家（Morning Briefing & Evening Review）**：
  - 早间简报：按用户作息自动汇总今日日程、逾期与今日待办、长期目标下一步动作及关注领域动态；
  - 晚间轻复盘：梳理当日完成情况与顺延项，顺带触发当日对话记忆归档。
- **长期目标看护心跳（Goal Heartbeat）**：
  - 对跨周/跨月个人目标定期巡检进展，在关键节点前主动准备参考资料或给出拆解建议，而不是设完目标就石沉大海。
- **注意力保护与免打扰配额（Quiet Hours & Cooldown）**：
  - 支持免打扰时段（如 23:00–08:00 静默入收件箱）、同源事件冷却限频与紧急度分级——非紧急事项合并进下一次简报，绝不刷屏打扰。

验收：设定跨周目标与夜间免打扰时段后，夜间产生的非紧急触发静默入盒，次日早上与当日待办、目标推进建议合并为一份清晰的早间简报主动送达。

**状态：已完成**。`src/proactive.ts` 实现 `AttentionGate`（跨零点/同日免打扰时段、同源冷却限频、深夜非紧急通知静默入盒）与 `ProactiveButler`（早间简报汇总主线画像+隔夜收件箱+日程+高优待办+长期目标、晚间复盘汇总今日已完成与记账、长期目标按 `checkEveryDays` 自动心跳巡检）；CLI 新增 `/briefing` `/review` `/quiet`，HTTP Server 新增 `GET /briefing`、`GET/POST /proactive`。`test/proactive-p11.test.ts` 覆盖验收场景。

---

### P12 自有双端（macOS 桌面端 + Android 端）与远程审批闭环（对应「统一性」与「机动性」）

解决的问题：脱离终端命令行，提供桌面随手唤起与手机随身使用的原生体验，并解决非终端环境下敏感操作无法交互审批的阻塞点。

- **标准 Client API 与远程审批票据**（扩展 `src/server.ts`）：
  - 补齐面向客户端的完整接口：会话列表与流式对话（含思考流、工具调用状态、阶段透出）、网关模型列表与热切换、个人画像与记忆管理、待办与日程接口；
  - **异步审批中心（`ApprovalBroker`）**：解除 `serve` 模式下 `ask` 权限只能一刀切拒绝的限制——Worker 触发 `ask` 工具时生成待批票据挂起等待，通过事件流向在线的 macOS / Android 客户端推送授权卡片，双端任一处点击「本次允许 / 本会话允许 / 拒绝」即可立刻放行或驳回。
- **macOS 桌面端（`apps/macos`）**：
  - 基于 macOS 原生轻量壳（Swift AppKit + WKWebView，无臃肿打包依赖，秒开低内存）+ 响应式共享前端：提供菜单栏常驻图标（Menu Bar Tray）与全局快捷键（`⌥Space`）一键呼出悬浮/主窗口（随手提问、记待办、贴图识图）；
  - 内置本地 `pocketagent` 守护进程生命周期管理、开机自启与 macOS 系统级原生通知；
  - 本机原生桥接：按授权读写 macOS 系统日历（Calendar）与提醒事项（Reminders），与个人日程无缝打通。
- **Android 移动端（`apps/android`）**：
  - 复用核心前端交互并封装 Android 原生壳，通过局域网 / Tailscale / 自建网关连接同一套 PocketAgent 服务（电脑上派出的长任务，出门在手机上实时看进度、批权限、中途 `steer` 追加指令）；
  - 移动场景专项体验：单手流畅布局、语音输入直投、相机拍照直传 `vision` 模型（随手拍账单/白板/日程）、弱网待发队列与 Android 本地/推送通知。

验收：在 macOS 上通过全局快捷键呼出悬浮窗派发任务后合盖/离开工位，在 Android 端实时查看执行阶段、点击通过一次敏感工具审批，任务完成后双端会话、待办与个人记忆完全同步。

**状态：已完成**。`src/approvals.ts` 实现异步审批中心 `ApprovalBroker`（挂起 `ask` 工具并经 SSE 推送授权卡片，支持双端回填 `allow`/`always`/`deny`，超时安全拒绝）；`src/macos-tools.ts` 提供 macOS 原生系统日历与提醒事项安全桥接工具；`src/web-ui.ts` 与 `src/server.ts` 补齐响应式双端共享界面、多模态截图/拍照上传自动切 `vision` 模型、会话历史同步（`/sessions`）及任务实时操控（`/tasks/:id/steer`、`/cancel`）；`apps/macos` 基于原生 Swift（AppKit + WKWebView + Carbon `⌥Space` 全局热键 + 系统通知 + 守护进程托管）产出轻量独立应用 `PocketAgent.app` 并修复非 TTY 后台守护 stdin 秒退问题；`apps/android` 提供原生 Kotlin 客户端工程（相册/拍照上传、原生通知通道、局域网/Tailscale 连接配置）。`test/client-p12.test.ts` 与本机 `/Applications/PocketAgent.app` 实装冒烟验收全部通过。

---

### P13 双端逐字流式吐字、深度思考折叠与完整会话管理（对应「连续性」与「可解释性」）

解决的问题：消除长回答生成期间的白屏等待焦虑，透出推理模型的思考脉络，并补齐多会话日常整理闭环。

- **双通道实时流式输出（`SSE stream_delta` + `GET /sync` 流式草稿）**：
  - `RouterSession` 优先启用 `streamChat` 与 `onReasoningDelta`（35ms 帧合并防抖），同时通过 SSE 零延迟推送与 `/sync` 450ms 轮询兜底（兼容 Cloudflare 临时隧道缓冲 SSE 的移动场景）；
  - **推理思考折叠框（`💭 深度思考过程`）**：思考阶段自动展开实时滚动推理流，正文吐字后自动收起为精炼折叠栏，且将 `reasoning` 随会话 JSON 持久化落盘，刷新或跨端切换仍可随时展开查阅。
- **完整会话生命周期管理（新建 / 重命名 / 归档与恢复 / 彻底删除）**：
  - 支持一键归档闲置会话（`~/.pocketagent/archived-sessions.json` 落盘，底部可折叠归档抽屉，发新消息自动恢复）；
  - 支持会话重命名（`POST /sessions/:thread/rename`，自动迁移聊天记录、模型绑定与归档状态）与带二次确认的物理删除（`DELETE /sessions/:thread`），全操作双端实时同步。

**状态：已完成**。由 `src/router-session.ts`、`src/router.ts`、`src/server.ts`、`src/web-ui.ts` 落地，`test/client-p12.test.ts` 与真机浏览器端到端验收全部通过。

---

### P14 界面可视化模型提供商与个人 API Key 热配置中心（对应「零摩擦迁移」）

解决的问题：切换大模型厂商或更换个人 API Key 时无需手改 JSON / `.env` 或重启服务，界面内一键完成配置、探活与热切换。

- **安全分离开箱配置（`GET/POST/DELETE /providers`、`POST /providers/test`）**：
  - 内置 **DeepSeek 官方、Anthropic Claude、OpenAI、硅基流动、本地 Ollama** 五大常用厂商一键预设模板；
  - **密钥物理隔离**：前端输入的 API Key 以 `0600` 权限独立写入 `~/.pocketagent/.env` 并热注入内存，`~/.pocketagent/config.json` 仅保存 `apiKeyEnv` 变量名引用（零明文密钥），查询接口仅回显脱敏掩码（如 `sk-••••8899`）；
  - 支持保存前点击「⚡ 测试连通性」实测延迟与响应，并支持勾选一键绑定 `smart` / `fast` / `reasoning` 主力槽位立即热生效。

**状态：已完成**。由 `src/config.ts`、`src/models.ts`、`src/server.ts`、`src/web-ui.ts` 落地，`test/client-p12.test.ts` 覆盖脱敏与热生效单测。

---

### P15–P17 可视化知识库/MCP 管理、零依赖 Office/PDF 文档解析与语音/导出增强

解决的问题：彻底消除手动编辑 `config.json` 的配置门槛，打通本地非纯文本资料（简历、账单表、PDF 手册）直读检索，并补齐随身单手语音输入、朗读与会话导出。

- **P15 可视化知识库挂载与 MCP 服务热插拔**（`GET/POST/DELETE /vaults`、`GET/POST/DELETE /mcp`）：
  - 设置页新增「📂 本地知识库挂载」与「🔌 MCP 外部工具服务管理」卡片，在线挂载/解绑本地目录（支持 `readonly`/`readwrite`）与接入/启停 `stdio` 或 `Streamable HTTP` MCP 服务，动态同步 `ToolRegistry` 与 `PermissionManager` 并持久化落盘。
- **P16 零外部依赖 Office / PDF 文档提取引擎**（`src/doc-reader.ts`）：
  - 基于内置 `node:zlib` 纯 TS 解析 ZIP 中央目录提取 Word (`.docx`) 段落与表格、Excel (`.xlsx`) 多工作表 Markdown 表格、PowerPoint (`.pptx`) 幻灯片正文；
  - PDF (`.pdf`) 双引擎提取：macOS 优先走系统原生 `Quartz.PDFDocument` 完美还原中英文字体，跨平台自动回退纯 TS `FlateDecode` + `ToUnicode` CMap 流解析，并内置 `(mtimeMs, size)` LRU 缓存供 `vault_search`、`vault_read` 与 `read_file` 共用。
- **P17 双端语音输入、语音朗读与会话 Markdown 导出**：
  - 输入框新增 `🎤` 语音转文字（Web Speech API + Android 原生 `RecognizerIntent` 双桥接）；
  - 早晚简报与助理消息气泡新增 `🔊 朗读`（Web `speechSynthesis` + Android 原生 `TextToSpeech`）；
  - 顶栏新增 `📥` 一键将会话（含折叠思考过程）导出为标准 `.md` 文件（`GET /sessions/:thread/export` + Android 系统分享面板桥接）。

**状态：已完成**。`test/tier1-p15-p17.test.ts` 与真机浏览器端到端验收全部通过。

---

### P18 原生双端体验打磨：macOS Spotlight 悬浮条 / 开机自启 & Android 锁屏后台守护 / 系统分享

解决的问题：消除桌面端频繁切大窗口的打断感与开机手动拉起服务的繁琐，解决手机锁屏切后台后收不到定时提醒与远程审批的断连问题。

- **macOS 原生桌面端进阶**（`apps/macos/Sources/main.swift`）：
  - **`⌥Space` Spotlight 式极简毛玻璃悬浮条（`QuickLauncherPanel`）**：跨全屏空间一键浮出，按 `Enter` 发送并展开主窗看流式回答、按 `⇧Enter` 零打断静默转入后台执行并由系统通知回报、内置 `📸` 框选屏幕任意区域一键附带截图提问；同时保留 `⌘⇧Space` 直接呼出完整主窗口；
  - **菜单栏一键开关「开机自动启动」**：自动写入/移除 `~/Library/LaunchAgents/com.mcuking.pocketagent.plist` 并支持 `--hidden` 静默驻留菜单栏启动，开机不弹窗扰人。
- **Android 原生移动端进阶**（`PocketKeepAliveService.java` + `MainActivity.java` + `GET /notifications`）：
  - **锁屏后台常驻守护服务（`PocketKeepAliveService`）**：基于 `IMPORTANCE_LOW` 静默常驻通道防系统杀后台，每 12 秒百字节增量轮询 `GET /notifications?since=...`，手机锁屏或切微信时一旦产生定时提醒、早晚简报、远程审批或后台回复，立即走 `IMPORTANCE_HIGH`（`VISIBILITY_PUBLIC`）震动唤醒锁屏通知栏，设置页与下拉栏均支持一键开关；
  - **系统级「发给 PocketAgent」分享面板（`ACTION_SEND`）**：在浏览器、微信或备忘录选中任意文章链接或文字点系统「分享」即可一键投进 PocketAgent 对话框总结归档。

**状态：已完成**。macOS 真机进程与 Android 模拟器（`Medium_Phone_API_37.0`）实机安装、系统分享与锁屏通知实测全部通过。

---

## 六、第三阶段分期计划：语义向量深化与 7×24h 端云协同（P19–P23，部分已实现；P20/P21 待真实环境验收）

以下里程碑按推荐实施顺序编排，供后续接手开发的 AI 或开发者逐期推进：

### P19 真实神经网络 Embedding 语义向量接入与一键重索引（对应「连续性」）

解决的问题：当前 `src/memory-store.ts` 的 `computeLocalEmbedding()` 采用零依赖的 `128` 维本地字符 N-gram 特征哈希向量，擅长应对词序颠倒与拼写变形，但无法识别**零字面重合的跨词语义关联**（例如记忆存了 `"肠胃炎忌辛辣"`，提问 `"今晚能吃重庆红油火锅吗"` 时余弦相似度为 `0`）。

- **协议适配层**（扩展 `src/llm.ts`）：
  - 新增原生 `fetch` 实现的 `OpenAIEmbeddingsClient`（调用 `POST {baseUrl}/embeddings`，入参 `{ model, input: string[] }`），兼容 OpenAI `text-embedding-3-small`、硅基流动 `BAAI/bge-m3`、通义千问及本地 Ollama `/v1/embeddings`，输出统一做 L2 归一化转为 `Float32Array[]`。
- **模型中枢槽位**（扩展 `src/models.ts`）：
  - 在 `MODEL_ROLES` 中扩展可选角色 `"embedding"`（注意：未显式配置 `"embedding"` 槽位时**切勿回退到 `smart` 聊天模型**，应返回 `null` 代表走本地特征哈希兜底）；
  - 暴露 `hub.embed(texts: string[]): Promise<{ vectors: Float32Array[]; model: string } | null>`。
- **维度防混与一键重索引**（扩展 `src/memory-store.ts`、`src/server.ts`、`src/web-ui.ts`）：
  - 在 `memory_meta` 表记录当前索引使用的向量标识 `embedding_spec`（默认 `"local-hash-128"`）与维度 `embedding_dims`；
  - 检索时若某行存储的向量维度与当前查询向量长度不一致（`rowVec.length !== qVec.length`），或远端 Embedding 瞬时不可达，自动安全退化为现场调用 `computeLocalEmbedding()` 计算，绝不因切换向量模型导致报错或分值乱码；
  - 新增 `reindexEmbeddings(embedBatch, specName)`（每批 32 条扫描 `memories` 表重算覆盖 `embedding` 列）与 `POST /memories/reindex` 接口，并在前端「🧠 懂我的画像」页顶部展示当前向量引擎标签与 **「🔄 重建语义索引」** 按钮。

验收：通过本地 Mock HTTP `/embeddings` 服务构造「忌辛辣」与「红油火锅」同向高维向量，单测验证零字面重合场景下 `search()` 精准召回，且切换向量模型前后 `reindex` 与维度不等降级 100% 正常。

**状态：已完成**。`src/llm.ts` 新增原生 `OpenAIEmbeddingsClient`（`POST /embeddings`，入参批量、L2 归一化、32 条一批），兼容 OpenAI / 硅基流动 / 通义 / Ollama；`src/models.ts` 新增独立 `embedding` 槽位（与 MODEL_ROLES 同级但**不回退 smart**），`hub.embed()` 未配置返回 `null`、配置后主备链降级；`src/memory-store.ts` 记录 `embedding_spec` 与 `embedding_dims`、检索遇维度不匹配或缺失现场降级本地哈希、新增 `reindexEmbeddings()` 全量重建；`src/router.ts` 把 `hub.embed` 注入 store 并同步 `primeQueryVector`（`memory_search` 工具、`/memories` HTTP、`buildContextNotes` 均覆盖）；`src/server.ts` 新增 `POST /memories/reindex` 与 `GET /memories/embedding-status`；`src/web-ui.ts` 画像页顶部展示当前引擎标签与「🔄 重建语义索引」按钮。`test/p19-embeddings.test.ts` 用本地 Mock 验证：① 未配置槽位返回 null；② 字面零重合（`spicy hotpot` vs 「饮食控制」）时本地哈希抓不到、远程向量精准召回；③ reindex 后 spec/dims 全对齐；④ 维度不等现场降级不抛错。

---

### P20 固定公网域名（Named Tunnel Token）与 Docker 7×24h 云端常驻部署（对应「机动性」与「连续性」）

解决的问题：免费临时 Quick Tunnel（`*.trycloudflare.com`）在机器重启后会更换随机域名需手机重新配网；仅跑在个人笔记本上时合盖休眠会导致外网断联。

- **固定域名隧道模式**（扩展 `src/tunnel.ts`、`src/server.ts`、`src/web-ui.ts`）：
  - 检测 `~/.pocketagent/.env` 中的 `CLOUDFLARE_TUNNEL_TOKEN` 与配置中的 `publicDomain`（如 `https://pa.example.com`）；
  - 配置存在时改为启动 `cloudflared tunnel --no-autoupdate --metrics 127.0.0.1:0 run --token <TOKEN>`，继续复用现有 `/ready` 边缘连接探针与 30s 自愈循环，`publicUrl` 固定返回 `publicDomain`；未配时完全保留现有零配置随机隧道逻辑；
  - 「⚡ 模型与连接」页支持填入固定域名与 `CLOUDFLARE_TUNNEL_TOKEN`（`0600` 权限落入 `.env`，接口仅回显掩码）并在线热重启隧道。
- **容器化一键常驻部署**（新增 `Dockerfile`、`docker-compose.yml`、`.dockerignore`）：
  - 基于 `node:22-bookworm-slim` 构建轻量生产镜像，默认 `ENV POCKETAGENT_HOME=/data/.pocketagent`；
  - `docker-compose.yml` 挂载持久化卷 `./pocketagent-data:/data/.pocketagent`、配置 `restart: unless-stopped` 与 `/health` 健康探针，确保云服务器重启或升级镜像后会话、`memory.db`、`todos.db` 零丢失。

验收：单测覆盖固定 Token 启动参数、掩码脱敏与健康探针；容器重启后所有持久化状态完整保留。

**状态：源码已实现、离线验证；真实云/Docker 验收待完成。** 已落地 Named Tunnel Token 配置与掩码、固定域名热应用、设置页「固定域名隧道」配置卡、`Dockerfile` / `docker-compose.yml` / `docker-entrypoint.sh` 与健康探针；不改变未配置时的 Quick Tunnel 逻辑。离线定向测试覆盖启动参数、Token 脱敏、健康探针、配置保存/回滚与热重启失败语义；**镜像构建、真实 Cloudflare 外连、容器重启后的状态持久化和移动端真机验证尚未执行**，不能把本状态理解为已验收。部署与安全限制见 [P20 部署说明](P20-DEPLOYMENT.md)。

---

### P21 端云协同执行节点协议：Cloud Brain + Local Mac Node（对应「统一性」与「统筹性」）

解决的问题：将核心大脑部署到 7×24h 云端（P20）后，手机随时秒连不断线；但当用户需要读取家里 Mac 本地文档或写入苹果系统日历/提醒事项时，云端容器无法直接触达本机。

- **云端节点桥接中心**（新增 `src/node-bridge.ts`，扩展 `src/server.ts`、`src/tools.ts`）：
  - 在 `server.ts` 增加受同一 `Bearer Token` 鉴权的节点通道：`POST /nodes/register`（上报端侧专有工具如 `macos_calendar`、`macos_reminders`、`mac_vault_search`、`mac_vault_read`）、`GET /nodes/stream?nodeId=...`（SSE 下行派发工具调用 `{ callId, tool, args }`）、`POST /nodes/result`（上行回传执行结果）。
- **Mac 出站连接代理**（扩展 `src/cli.ts`）：
  - 新增 `pocketagent node --connect https://pa.example.com --token ...` 命令：Mac 无需公网 IP，开盖后主动出站长连接挂载回云端大脑，断网指数退避重连，本机工具仍在本地 `PermissionManager` 与路径沙箱保护下执行。
- **离线优雅降级**：
  - Mac 合盖离线时，云端日常对话、长期记忆、待办日程、联网搜索 100% 正常工作；仅在触发本机专属工具时立即返回清晰提示（`"Mac 本地节点当前离线/合盖，请开盖后再读取本机文件"`），绝不挂起卡死。

验收：单测在同一进程内拉起 Cloud Server 与 Node Client，验证跨节点远程工具调用闭环与断线毫秒级优雅降级。

**状态：源码已实现、同进程真实回环 HTTP 自动化验证通过；真实 Cloudflare/Docker/家用 Mac 原生验收未执行。** 已落地 `NodeBridgeHub`、`NodeConnector`、`node` CLI 子命令、云端四个远程代理与本机工具映射。节点接口只接受与 API 相同的 `Authorization: Bearer` 口令（未配置口令时禁用，不接受 URL 查询串口令）；Mac 仅上报并执行 `macos_calendar`、`macos_reminders`、`mac_vault_search`、`mac_vault_read`，执行前经过真实本地 `PermissionManager` 与知识库路径/符号链接沙箱。离线调用立即返回固定提示 `Mac 本地节点当前离线/合盖，请开盖后再读取本机文件`，不影响云端其他功能；重复失败按带抖动的指数退避重连，刚建连即断开不会清零失败计数。自动化测试覆盖同进程回环 HTTP 的注册/SSE 派发/结果回传、权限拒绝、沙箱逃逸拦截、断连/超时、脱敏与离线降级；**原生 macOS 日历/提醒的真实 `osascript`、真实 Cloudflare 隧道、Docker 部署及家用 Mac 休眠/唤醒环境未验证**，原生适配器在测试中为替身。实现细节与限制见 [IMPLEMENTATION.md 附录 E](IMPLEMENTATION.md#附录-ep21-端云协同执行节点协议)。

---

### P22 Android 富媒体系统分享（图片 / PDF / Word 直投）与弱网秒开缓存（对应「机动性」）

解决的问题：目前 Android 系统分享（`ACTION_SEND`）仅接收 `text/*` 文本和链接；在微信或相册拿到发票截图、PDF 资料或 Word 简历点「分享 / 用其他应用打开」时，希望一键投进 PocketAgent 识图记账或解析总结。

- **图片与文档分享直投**（扩展 `AndroidManifest.xml`、`MainActivity.java`、`src/server.ts`、`src/web-ui.ts`）：
  - `AndroidManifest.xml` 增加 `ACTION_SEND` 的 `image/*` 与常用文档类型过滤；`MainActivity` 通过 `ContentResolver.openInputStream` 读取图片流（大图按长边 `1600px` 压缩防 OOM）转为 Base64 注入待发图片栏；
  - `server.ts` 新增 `POST /upload-doc`（接收 Base64 文档字节流，落地临时文件调用 `src/doc-reader.ts` 提取全文后立即清理临时文件），同时让桌面端与手机端输入框支持直接上传 `.pdf`/`.docx`/`.xlsx` 附件提问。
- **弱网本地壳缓存**：
  - `MainActivity` 在首次成功加载后缓存首页 HTML 快照，弱网启动超 2.5s 未响应时先渲染本地缓存壳与重连状态条，消除弱网白屏等待。

验收：单测验证 `POST /upload-doc` 解析 `.docx`/`.xlsx`/`.pdf` 准确且零临时文件残留；Android 模拟器通过 `adb` 发送 `image/png` 分享 Intent 验证自动进入输入框预览栏。

**状态：已完成当前源码的浏览器四视口回归与重建 APK 的 Android 模拟器验证（缩略图可见性见下方后续收尾；真机未验证；非全场景/非全分支通过）**。`src/server.ts` 新增 `POST /upload-doc`（接收 base64 + filename，复用 `doc-reader` 的 docx/xlsx/pptx/pdf 解析，临时文件用唯一 `pa-upload-*` 目录并 `fs.rmSync` 强删，单文档 8MB 上限，readBody 超限返回 413）；附件按钮扩展到 `.pdf/.docx/.xlsx/.pptx`，新增文档上传与 Android 分享接收桥（当前前端位于 `apps/web/src/legacy/`，由后端托管其构建产物；原 `src/web-ui.ts` 不再存在）；`AndroidManifest` 增加 `image/*` 与 `application/pdf` / `msword` / `vnd.openxmlformats-*` MIME；`MainActivity.java` 处理 `EXTRA_STREAM`（图片按 EXIF 摆正、压缩至长边 1600px、文档限 8MB）+ `PREF_CACHED_HTML` 弱网快照（`onPageFinished` 后 1.5s 快照顶层 HTML，启动 2.5s 未响应先渲染缓存并置顶「弱网缓存页面」横条）；`readBody` 改为超限 reject + `req.resume()` 吞数据避免 ECONNRESET。`test/p22-upload-doc.test.ts` 手工构造最小 docx/xlsx 验证提取、类型拒绝、空文件拒绝、超大文件拒绝、临时目录零残留。

**本轮收尾（v0.8.0，2026-12-25，仅本机 Android 模拟器 `emulator-5554`，未做真机验证）**：
- **构建与静态校验**：`pnpm app:android` 退出码 0，产物 `dist/PocketAgent-v0.8.0-android.apk`（约 37KB，versionCode 14 / versionName 0.8.0，minSdk 26 / targetSdk 35）；`apksigner` 校验 v2/v3 通过，证书 SHA-256 `65f0df4a8ead6f77f63e277eb5924090c0e9349b086a40b47d26a9867c37943f`；包内无 `application-debuggable`、无 `P22TRACE`/`setWebContentsDebuggingEnabled`/`webview_devtools_remote` 调试痕迹。`pnpm typecheck` 退出码 0；`pnpm test` 退出码 0：28 个测试文件全部通过，246 passed / 2 skipped。
- **本轮修复的代码问题**：缓存壳渲染 `renderCachedShell` 先去 `<script>` 再注入重连横幅，避免 SPA 二次挂载，只呈现只读静态壳；`unescapeJsString`（`JSONTokener`）修复缓存 HTML 中 `\u003C` 字面量损坏；热分享竞态用 `pendingSharedError` / `pendingShareLock` / `postShareError` 与 `flushPendingNativeDispatch` 处理；图片 EXIF 方向摆正与长边缩放；损坏/超限文档错误提示；`readBody` 超限处理；Web 侧 `native.ts` / `index.tsx` 补 `registerToast`（在 `installAndroidBridge` 前注册）及 `__onAndroidShareError` 错误 toast。
- **正式 release 包实测（可观测部分）**：模拟器 `adb install -r` 成功，冷启 normal `TotalTime 1280ms`，5s 截图 OCR 为真实聊天页而非空壳/错误面板；隔离后端代理日志该次有 3 次 `/connection`、2 次 `/`、`/notifications`（具体原因未细查，未清点失败次数）。弱根（代理对 `GET /` 延迟 8000ms）冷启 `TotalTime 530ms`，约 2.6s 截图顶部横幅 OCR 为「弱网缓存页面•正在重连服务器⋯」，下方为缓存只读壳（OCR 可见「发送」等缓存 DOM 文本）；约 15.1s 截图横幅消失并恢复真实页面。代理日志两次 `REQ GET / … delay=8000`（`09:50:34.866Z`、`09:50:39.873Z`）后 `09:50:47.878Z UPSTREAM GET / -> 200`，首个请求至上游成功约 13.0s；两次 `/` 的原因未确认，不表述为「壳零请求」。相关 logcat 未见 FATAL EXCEPTION / AndroidRuntime / SecurityException / Permission Denial。
- **损坏图片热分享**：对正式包发送 MIME `image/png` 的损坏图片 URI，1.8s 截图 OCR 明确显示完整错误提示「分享处理失败：图片读取或解码失败，请换一张图片重试」。仅验证该错误提示路径。
- **有效图片分享（历史记录：早期 release 包与临时调试副本，当时未完成可见预览验收）**：早期正式包热分享有效 PNG 后，截图 OCR 可见「已接收系统分享图片 ✓」，发送按钮由暗蓝变亮蓝（可用态），但截图中无 fixture 的红/黄/蓝色缩略图图案，也无移除圆钮/预览文字；随后 `am force-stop` 冷启再发 SEND（`TotalTime 765ms`）在约 4s、6.5s 截图同样只看到真实聊天页与发送按钮，未观察到预览或 toast（冷启截图可能已错过约 3s 的 toast，不能据此断言 toast 未出现）。当时临时安装带诊断桥的调试副本（非正式包）用 CDP 检查：`pendingImages` 对应的 `<img src="data:image/jpeg;base64,…">` 确实存在于 DOM，`complete=true`、`naturalWidth×naturalHeight=640×480`、布局 60×60 CSS px，绘到 canvas 可采样到红/蓝/黄 fixture 像素；但该节点位于 CSS `(16,700)`，`document.elementFromPoint(38,705)` 命中固定侧栏 `.sidebar`（`position:fixed; width:240px`，视图 411×866），调试副本的 adb 截图同一区域也只有输入区背景色。这只证明当时调试副本的 DOM 数据可解码而窄视口呈现受阻，不能将当时的几何或根因直接套用到旧安装包或当前源码。
- **后续收尾：当前源码的浏览器回归**：新增 `npm run test:mobile-share`（`scripts/mobile-share-browser.mjs`，`e9f501a`），用真实 `startServer` port 0、隔离临时状态目录与无头 Chrome CDP，在 360×800、375×812、390×844、411×866 四个视口经 Android 分享桥注入 64×48 JPEG。实测 **124 PASS / 0 FAIL**：四视口均无文档横向溢出；关闭态侧栏 `right=0`、`transform=translateX(-268px)`、无遮挡，缩略图可见且 `naturalWidth×naturalHeight=64×48`（例 411×866：图片约 71.33×54 CSS px，`imageHits=139`、仅叠加删除钮的 1 个采样点例外、`blocked=0`，删除钮五点均命中其子节点）。通过真实 CDP 鼠标事件完成侧栏打开/点遮罩关闭、删除预览（待发清空、图像子节点归零、预览行隐藏）、重新分享、点击发送（待发与输入清空、出现 optimistic 用户气泡）。每个视口还做一次遮罩负控制：仅临时注入 `!important` 强制侧栏显示，必须采到 140 个受阻采样点且 `imageHits=0` 才证明检测器能发现遮挡；这是测试注入，不是产品 CSS 改动。本轮另修正了两处 harness 代码（删除钮点击坐标误中顶栏、关闭后 0.01px 舍入等待），属测试代码而非产品 CSS 修复。
- **后续收尾：重建 APK 与真实 Android 系统分享**：`npm run app:android` 以当前 `MainActivity.java`/资源重建并签名对齐 `dist/PocketAgent-v0.8.0-android.apk`（约 37KB；本轮未改版号或 Android 源码）；`adb install -r` 成功，`dumpsys package` 为 `versionCode=15`、`versionName=0.8.0`、minSdk 26 / targetSdk 35。隔离服务 `http://10.0.2.2:60072` 下经真实 `ACTION_SEND` + `EXTRA_STREAM` + `ClipData` 授权分享有效 PNG；1080×2400 模拟器截图 OCR 可见「已接收系统分享图片 ✓」；Pillow 逐像素取样，缩略图区域可见与 fixture 一致的饱和红 `#DC2625`（9,332 像素，x 34–124 / y 1881–2018）、蓝 `#2563EA`（8,663 像素，x 126–216 / y 1881–2018）、黄 `#FED227`（3,910 像素，x 89–161 / y 1917–1982），与发送按钮 teal `#2DD4BF` 可区分，输入/发送区与底部导航完整，相关 logcat 未见 FATAL/SecurityException/Permission Denial。与 Chrome 的 DOM/命中测试互补：Android release WebView 未取得 DOM/CSS 几何，未做真实坐标点按。**当前源码四视口未复现历史遮挡；不能据此反推旧发行包的精确根因，也没有真机、完整模型回复或全部分享分支的验收。**
- **缓存有效性的直接证据仅来自调试副本**：正式包不可调试（`run-as` 拒绝，未导出 prefs，无法直接核验正式包运行时 `cached_html` 内容/脚本数/重复节点）。调试副本（带 P22TRACE，非正式包）上观察到 normal 单组 `beginRealLoad gen=1`、约 1.5s 重写有效 HTML（`decoded len=3994 valid=true; raw len=4667`）；慢根 8s 约 3.3s 为横幅只读壳（`banner:true, scripts:0, rootChildren:1, textareas:1`，按钮各一份），约 13.8s 恢复真页并约 18.3s 重写有效缓存。调试副本慢根出现过两组 `gen=1 beginRealLoad`（先 ACCEPT 后 `renderShell pageReady=false`，来源未确认，normal 未复现）；另一次调试副本自动恢复观测为约 43.1s 壳 → 46.1s retry → 54.2s ACCEPT `pageReady=true` → 55.7s 重写有效缓存。旧调试副本还记录了修复前基线：壳字面 `\u003Chtml>` 损坏、热分享图片 ready 但 UI 不消费、EXIF6 未转正、坏/超限文档静默等。
- **仍未实测/未解决**：真机 Gradle 构建与真机系统分享路径；PDF/Word/多图/其他冷热分享分支；EXIF 5/7 镜像方向完整性；`/events` 401 既有噪声；`cached_html_url` 运行时仍带 token；`rootStatus:401`、`dropAll` 离线冷启重试、503、无缓存 `dropRoot`、URL/token 不匹配不展示旧缓存等场景；Android 真机/模拟器的 DOM 几何、真实坐标点按及完整发送回复。历史弱网缓存证据仍仅来自当时调试副本，本轮没有把全部旧缓存分支重验一遍。

---

### P23 主动式管家外部信息源订阅（ICS 日历 / RSS）与多渠道 Webhook 推送（对应「主动性」）

解决的问题：让每日早间简报能够一并聚合用户的外部工作/个人日历（只读 ICS 链接）和关注的技术/行业资讯源（RSS/Atom），并支持将重要提醒同步推送到 iOS Bark、飞书、企微或 Telegram。

- **外部信息源**：`src/proactive.ts` 零依赖解析 `.ics` 的 `VEVENT` 与 RSS/Atom 条目；`src/feed-sources.ts` 并发拉取并设超时与 3 MiB 响应上限，坏源、HTTP 错误或超时跳过该源，不阻断其他源与早报。配置支持数量/条数上限及 `normal | high | critical` 最低推送级别。
- **外部推送**：`src/outbound-notifier.ts` 支持 Bark、飞书、企微机器人与 Telegram Bot；`src/proactive.ts` 的 `dispatchExternal` 对所有级别执行夜间免打扰，先于任何网络调用静默返回。单个通道失败只记录该通道失败，不阻断其他通道；`dispatched`、已排队或测试回环成功都不等于真实第三方收件端送达。
- **设置与凭据**：`src/proactive-admin.ts` 对 GET 状态和接口回执脱敏，只暴露掩码地址与不透明通道 ID；PATCH 严格校验，保留省略的旧 secret、拒绝掩码回写，支持显式替换/删除。`src/config.ts` 以 `0600` 原子写保存配置；损坏的磁盘配置不被覆盖，POST 保存失败保留磁盘损坏字节并回滚内存快照；人工修复为合法 JSON 后可正常再次保存，新设置同时生效于运行实例与磁盘。POST 小请求体上限 64 KiB（按 UTF-8 字节流累计）：精确 65,536 字节可进入 JSON 解析（超长字段由 schema 返回 400）；仅 1 字节超出上限的 65,537 字节分块请求（无 `Content-Length`）即返回固定 413，随后正常请求可继续成功。
- **调度与可靠性**：`src/proactive-reminders.ts`、`src/serve.ts` 与 `src/cli.ts` 接通定时/周期提醒；`AttentionGate` 负责静默与冷却。`tick` 运行中跳过重叠周期并等待正在执行的周期（包括慢速外部推送）落定后才解锁；早间/晚间节律与逐目标心跳相互隔离，通知回调或单通道外推失败不阻断其他目标。早报生成成功后才确认本次快照中的 deferred 通知，生成失败保留待下次早报；模型建议阶段异常或空返回时早报降级为本地正文，仍视为生成成功并确认该快照。逐目标心跳在判定回调抛错时撤销本轮 `lastCheckedAt` 占位（恢复为原值，无原值用 `createdAt`），使同一周期后续扫描可重试并送达；写回巡检时间本身失败也保留未检查状态供下轮重试。撤销与写回均非事务，若恢复写回自身也失败不保证重试，也不宣称生产环境的 gate 曾发生该故障。
- **出站安全基线**：`src/network-safety.ts` 仅允许 http(s)、拒绝内嵌凭据、私网/回环/链路本地/组播字面量与解析到这些地址的域名，并拒绝 NAT64、6to4、Teredo 等嵌入式转换前缀；重定向不自动跟随，响应大小有界。这只是预检：不固定 DNS 解析后的连接 IP，未覆盖 DNS rebinding、全部特殊地址段或真实代理环境，不能视为完整 SSRF 防护。并发早报共享同一 deferred 快照时未做跨请求去重，可能重复纳入同一条通知。

自动化验证（本轮实测）：`test/proactive-p23.test.ts`（4）、`proactive-p23-output.test.ts`（14）、`proactive-p23-security.test.ts`（10）、`proactive-p23-reliability.test.ts`（9）覆盖真实 `ProactiveButler`、真实 `:memory:` SQLite、真实回环 HTTP 假 ICS/RSS/Webhook 与 API、安全拒绝、重入锁、故障隔离和 deferred 确认时机。新增回归覆盖：gate 抛异常后的同周期重试与不重复、巡检时间写失败重试、模型不可用降级早报仍 ack、慢外推期间 `tick` 保持 pending 且重叠调用返回空、分块超限请求体的精确边界，以及损坏配置修复后的再次保存。故障均为测试注入（替换 gate/store 方法、假模型抛错、本地慢服务），不是生产事故或真实第三方收件证据；`dispatchScheduledReminder` 的 `dispatched` 只表示流程已走过，不包装为真实送达。全套 `npm test` 为 **37 个文件、349 条通过、2 条跳过**；根与 Web 类型检查、`apps/web` 构建、控制器语法检查、`scripts/batch-probe.mjs` 与 `npm run test:mobile-share`（124 PASS / 0 FAIL）均通过。前端交互仍为本地无头 Chrome 假接口验证；保存慢/失败使用 dummy HTTP 500 模拟，不是慢保存成功或真实送达。**真实公网订阅源、真实 Bark/飞书/企微/Telegram 收件端、真实公网 SSRF、macOS/Android 真机与休眠唤醒后的投递均未验收。**

---

## 七、AI 接力开发规范与验收基线

后续 AI 智能体或开发者接手推进 P19–P23 时，必须严格遵守以下工程约束：

1. **极简依赖红线**：生产 `dependencies` 保持仅依赖 `zod`。优先使用 Node.js 22+ 原生模块（`node:sqlite`、`node:zlib`、`fetch`、`node:http`），禁止引入几十 MB 的重型原生/第三方包导致桌面端打包体积膨胀或编译失败。
2. **密钥与个人隐私物理隔离**：任何 API Key、Bearer Token、隧道 Token 与个人本机路径只能存放在运行期 `~/.pocketagent/.env`（权限 `0600`）和 `~/.pocketagent/config.json` 中，**严禁提交进 Git 或打进 `dist/*.zip` / `dist/*.apk` 发布包**。切换个人环境时直接在界面「⚡ 模型与连接 → 🔑 模型提供商与 API Key」一键填入个人密钥即可。
3. **双端 UI 组件规范**：在 `src/web-ui.ts` 中**严禁使用原生 `window.prompt()`、`window.alert()`、`window.confirm()` 及裸露的原生 `<select>`**（macOS `WKWebView` 默认拦截原生弹窗，Android `WebView` 原生 `<select>` 会弹出超大系统字体框），一律使用内置的 `uiPrompt()`、`uiAlert()`、`uiConfirm()` 与自动升级的 `.select-sm`（`upgradeAllSelects()`）；所有页面在 `375×812` 手机视口下必须满足 `document.documentElement.scrollWidth === 375` 零横向溢出。
4. **公网穿透双轨同步**：考虑到免费 Cloudflare 隧道等反代会缓冲长连接 SSE，凡涉及流式输出或任务/会话状态变更，必须同时维护 **SSE 实时帧推送** 与 **`GET /sync` 轮询快照**。
5. **合入与发版验收基线**：
   - 每期完成必须跑通 `npm run typecheck` 与 `npm test`（单测使用临时目录隔离，不读写宿主机真实 `~/.pocketagent`，无外网 Key 亦可 100% 离线复现）；
   - 调度相关改动须额外跑通 `node scripts/batch-probe.mjs`；
   - 涉及客户端改动须重编双端产物（`bash apps/macos/build-macos-app.sh` 与 `bash apps/android/build-android-apk.sh`），完成真实浏览器/模拟器端到端验证并扫描发布包确认零敏感词残留，最后同步将本文档对应条目的状态更新为「已完成」。
