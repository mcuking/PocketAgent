# PocketAgent 实现原理

这份文档回答的是「为什么这么写」，不是 API 手册。每一章都从一个最朴素的做法出发，看它撞上什么问题，再引出代码里真正的解法；涉及的文件与函数名都写在正文里，方便对照源码。

先看整体形状，后面逐层拆开：

```
                 ┌──────────────────────────────────────┐
  终端 / HTTP /  │            Router（常驻进程）          │
  webhook  ────► │  接单 → 判断几件事 → 派活 → 收口       │
                 │  └ 常驻会话：判意图 / 判归属 / 汇总     │
                 └───────────┬──────────────────────────┘
                             │ 每个任务一个空闲 Worker
              ┌──────────────┼──────────────┐
              ▼              ▼              ▼
          Worker 1       Worker 2       Worker N     （互不共享上下文）
              │
              └─ ReAct 循环：想 → 调工具 → 看结果 → 再想
                             │
        run_shell → 后台作业（JobManager，立即返回，结束再投回会话）
                             │
        长期记忆 / 工作记忆 / 权限闸门 / Watchdog（外部盯着）
```

## 第一章 一句话进来，落到谁手上

最朴素的做法是「一问一答」：`readline` 收到一行，`await llm.complete(line)`，打印结果。单次问答这样没问题，一旦要求它「接着上次那个话题」就崩了——进程退出，上下文跟着消失。

第二个朴素做法是「一个全局会话数组，来了就追加」。这样能连续对话，但接着撞上第二堵墙：用户切去问别的事，原来那件事的通知和上下文就混进同一条历史里，两件不相干的事互相污染。

第三个做法是「按会话名分桶 + 程序分发」：用户自己切 thread，程序按 `threadId` 找空闲 Worker，用词表判断要不要拆。这一版能跑、零成本，但撞上第三堵墙——**它读不懂用户在说什么**。三句真实的话它就废了：

- 「刚才那个结果再算一遍」——哪个结果？程序不知道。
- 「算了，改成只要数字」——这是给在跑的那件事追加要求，程序只会当成新任务。
- 「今天有什么要处理的」——得先看清全局（哪些任务在跑、哪些排着），才谈得上回答。

这三件事都不是「按名字找槽位」能解决的，它们是语义判断。于是 `src/router.ts` 的 `Router` 有了两种形态，由 `RouterOptions.mode` 决定：

- `program`：上面那套程序分发。零成本、可预测，脚本与测试用它。
- `llm`（默认，`config.router`）：一个**常驻模型会话**，就是 `src/router-session.ts` 的 `RouterSession`。每轮看着积压的事件自己决定：直接回答、派 Worker、给在跑的任务追加要求、查状态。

程序形态的 `submit()` 仍然在，`llm` 形态下它是 Router 派活的底座；两种形态共用同一套 Worker 池、任务表、会话存储。

- 进程活着，它就在；所有入口（终端、HTTP、webhook、定时器）都往它这里投任务，没有「绑定到某一次会话」的概念。
- 它持有会话历史 `histories: Map<threadId, ChatMessage[]>`，每个会话名（`default`、`work`、`ci`……）一条独立历史。
- 它持有 Worker 池 `workers: WorkerHandle[]`，并保存每个任务的派发参数（`taskOpts`），因为同一会话的后续任务要沿用同一套工具与权限。
- 真正的活永远不在它身上：Worker 干活，Router 只做判新、分派与收口。

一句话进来先变成 `Task`，进 `tasks` 表，状态 `queued`，然后 `pump()` 找空闲 Worker 派出去。`submit()` 立刻返回 `Task`，不等结果——这是「前台不阻塞」的根，终端能一边跑一边继续输入。

这里有个容易忽略的取舍：`Router` 有 `maxActiveThreads`（默认 5，`cli.ts` 里设成 6）。不是性能限制，是**人的注意力上限**——同时跟进十几个会话，人自己也记不住谁在等什么，所以宁可提前拒绝并让用户先收敛。

### 常驻会话长什么样

`RouterSession` 手里只有一个模型、一份自己的历史、一张任务表。它的全部能力就是一个提示词加一组工具（`MANAGEMENT_TOOLS`，本机可用时再并上 `LOCAL_TOOL_NAMES`）：

| 工具 | 做什么 |
| --- | --- |
| `dispatch_worker` | 派一个新任务，立刻返回 `taskId`，不等结果 |
| `list_tasks` | 看清全局：哪些在跑、哪些排着、各自结果 |
| `read_task` | 按 id 取单个任务的完整信息 |
| `steer_task` | 给在跑的任务追加要求或改方向 |
| `cancel_task` | 中止跑偏的任务 |
| `read_events` | 读取被程序直通给 Worker 的事件的原文（见下文「真订阅」） |
| `read_file` / `list_dir` / `run_shell` | Router 自己动手，只用来处理「看一眼就够」的小事 |

关于最后一类：两篇参考文章在这点上互相矛盾——一篇说 Router「甚至可以不配 Bash」，另一篇的消融实验结论是「完全禁止 Router 干活偏激进，现有落地是保留基础干活能力」。取后者：只挂只读工具加 `run_shell`，提示词里写死「需要多步、需要写东西、需要试错的一律派给 Worker」。理由是 Router 被打断的代价比 Worker 高，但让一句「看下 version.txt」也走一轮派发同样不值。

「说话」不是一个工具。模型输出文本就是对用户说话（`deps.reply`），工具调用就是动作，同一轮里可以混着来——「好，我去查」这句话和 `dispatch_worker` 在同一条 assistant 消息里发出。

有三个形状约束值得单独说，它们都是为了这条常驻会话别越跑越慢：

**一、只留主干。** 落盘（`sessions.save`）的不是完整对话，而是 `trunkOnly()` 过滤后的结果：`system` 与 `tool` 消息全丢，带 `tool_calls` 的 assistant 消息只留文字。中间的调度细节对后续判断没有价值，留着只是让每轮 prefill 更长。要找回某次派活的细节，用 `read_task` 顺着 id 取——文章里叫「链式召回」，这里就是一张任务表加一个工具。

**二、积压即批处理。** 上一轮推理还没结束时到达的事件不会各触发一次调用，而是攒在队列里（`offer()` 只入队），下一轮 `loop()` 一次性 `splice` 出来，用 `renderBatch()` 合并成一条消息注入。模型在 prefill 阶段并行吃下这一批，单次耗时增长远慢于批量数——这是文章里 batch 概念的实现处。队列深度可以直接看 `pendingCount` 与 `lastBatchSize`。

**三、程序先过一道快路径。** `post()` 先过 `admit`（默认规则在 `defaultAdmission`：空文本 `ignore`、`meta.mute` 只 `observe`、其余 `admit`），再交给 `EventBus` 找订阅者：

- 该 Thread 有 Worker 在跑（`ensureThreadSubscription` 在 `runTask` 里建订阅，`maybeConvergeThread` 在会话收敛时退订）→ 程序直接 `deliverToSubscribers`，**不唤醒 Router**；
- 没有订阅者才 `offer()` 给常驻会话。

第一版只做了「有任务在跑就 `submit()`」，问题正是文章点名的那处：绕开 Router 等于让总调度变成瞎子。现在是**直通但不隐身**——`record()` 把事件写进 `observed` 观测环，`RouterSession.noteBypassed()` 记一笔，下一轮 `renderIncoming()` 把它作为概要挂在注入消息尾部（`已投给 N 个 Worker`），要原文用 `read_events` 取。事件照旧走快路径（省掉一次模型调用），全局状态却不丢。

订阅是**多对多**的：`EventBus.subscriptionsFor(threadId)` 返回该 Thread 上所有订阅，一个 Thread 可以被多个订阅者关心，一个订阅也能关心多个 Thread。单个订阅者抛错只影响它自己。

## 第二章 一个 Worker 怎么把活干完

有了调度者，Worker 拿到的是一句目标（`task.goal`），比如「统计 src 下有多少个 ts 文件」。最朴素的做法是把这句话丢给模型，拿回一段文本。问题很直接：模型不知道目录里有什么，只能编。

要有手。`src/tools.ts` 里每个工具回答三件事：给模型看的 JSON Schema、给用户看的一句摘要（审批时用）、真正的执行逻辑。目前有 `read_file`、`write_file`、`edit_file`、`list_dir`、`run_shell`、`update_memory`。

于是 Worker 的核心不是「一次调用」，而是**循环**——`src/agent.ts` 的 `runAgent()`：

```
while (step < maxSteps):
    调模型（带 tools）
    如果它没要求调工具 → 这段文本就是答案，结束
    否则：逐个执行工具，把结果作为 role:"tool" 消息塞回历史，继续下一轮
```

这就是 ReAct 的「观察 → 思考 → 行动」。它能先 `list_dir` 看有什么，再 `run_shell` 数一遍，最后给结论——而不是猜。

循环必须有刹车，否则模型会来回打转烧钱。`runAgent` 里有三道闸门：

1. **步数上限**：`maxSteps`（默认 12，来自 `config.maxToolSteps`）。到顶不是硬切断，而是追加一句「步数已达上限，请直接给结论」并用 `toolChoice: "none"` 收尾，让它把已知信息说出来。
2. **权限闸门**：每次调工具前先过 `permissions.check()`，见第八章。
3. **输出截断**：`MAX_TOOL_OUTPUT = 8000`，超了截断并注明总长。一条 `cat` 整个日志就能把上下文撑爆，截断比省钱更重要。

还有一处细节：模型若不支持工具调用（`llm.streamChat` 和 `llm.chat` 都没有），`runAgent` 直接退化成纯文本，保证换任何 LLM 实现都能跑通。

### 全双工：命令不该把会话按住

上面这条循环是**同步**的：`run_shell` 一调，`await` 就卡在那里，`npm install` 跑三分钟，这三分钟里会话什么都听不进去。这就是「高效」和「连续」打架的地方。

`src/jobs.ts` 的 `JobManager` 把「一次工具调用」拆成「一次作业」：`start()` 立刻返回一个 `job_` id，进程 `spawn` 出去在后台跑，输出持续累积；`runAgent` 拿到的是 `已启动（Started）：<id>` 而不是命令输出。于是同一次 ReAct 循环里，模型起完命令还能继续 `read_file`、还能先对用户说一句「已经开始跑了」。

三个配套工具：`list_jobs`（看还有谁在跑）、`job_output`（按 id 读全文，带 `offset`/`limit` 分段读）、`stop_job`（跑偏了掐掉）。作业输出上限 20k 字符，注入会话时再截到 1200 字（`renderJobEvent`），细节留在作业里按需取。

### 「等结果」只能等自己的作业

这里有一个只在多任务并行时才显形的 bug，值得单列。`JobManager` 原本用一张全局等待表：任何作业结束，就把所有等待者唤醒并清空。单任务时看不出问题；一旦两个任务同时在跑（一个查磁盘、一个抓网页），A 的命令结束会把 B 叫醒。B 醒来检查自己的已结束队列，发现是空的，于是走进「等到上限还没结束」的分支——任务标成完成、写下一句「后台作业仍在运行」，而它自己的命令还在后台跑。用户看到的就是「派了活，没有结果」。

两处一起改才成立：

- `waitNext(timeoutMs, match)` 带谓词，`settle()` 只摘走匹配的等待者，其余原样留下；到点超时也只摘自己。`runAgent` 传的是 `(job) => myJobs.has(job.id)`。
- 任务收尾时把仍在跑、`owner === task.id` 的作业登记到 `orphanJobs`；这些作业结束时由 Router 直接投一条 callback（带 `taskId`）回来。**任务可以结束，结果不能失踪。**

收尾那一分支最容易写错。写法是「模型这一轮没要工具 → 看手上还有没有我的作业」：`myJobs` 只记本次运行起的作业（`onSettled` 时按 id 过滤，别的运行串不进来），`settled` 记已结束但还没消费的结果。**两个都要看**——作业可能在模型还没说完话时就结束了，只判断「还有没有在跑的」会把这条结果漏掉，然后模型对着一个它从没见过的结果收尾。真结束不了就对用户说一句「仍在运行：job_x」，作业继续在后台跑。

## 第三章 同时来三件事

有了 Worker 池，直觉做法是「任务来了就派一个 Worker」，全都并发。立刻撞上两个问题。

**问题一：同一会话自我踩踏。** 用户在同一个会话里连发两句，两个任务同时读写同一条 `histories.get(threadId)` 数组——后跑的会把先跑的结果覆盖掉，模型看到的历史前后矛盾。

**问题二：Worker 池是有限资源。** 不说话就派活，池子被占满后新任务无声排队，用户看不到任何反馈。

`Router` 用两个集合把这两件事分开管：

- `workerBusy: Set<workerId>` —— 谁在忙，决定还能不能派活。
- `threadBusy: Set<threadId>` —— 哪个会话在跑，决定这个会话能不能再派。

`pump()` 的规则只有两句：**不同会话可以并行；同一会话必须串行**。前者是 Worker 池存在的意义，后者是历史一致性的底线。

还有个边界：`runTask` 抢不到 Worker 时把任务退回 `queued` 并 `emit` 一次状态，而不是悄悄挂着——用户至少能看到「排队中」。

## 第四章 一句话其实是三件事

上一章假设「一句话 = 一个任务」。真实输入经常是「查一下明天天气，另外帮我写个周报模板」。如果整句丢给一个 Worker，它会串行做完两件事，本来可以并行的时间白白浪费。

于是要判断：这句话是一件还是几件？`program` 形态下由 `src/planner.ts` 判断，两级策略，理由很实际——**不能为每句话都付一次模型调用**。

（`llm` 形态下不再走 planner：拆不拆本身就是语义判断，交给常驻会话——想并行就派两个 `dispatch_worker`、给不同 `threadId`，想串行就派一个。）

**启发式（默认，`mode: "heuristic"`）**：认并列标记 `另外 / 还有就是 / 还有一件事 / 顺便 / 再帮我 / 同时帮我 / 第二件事 / 最后帮我`，按标记切段，逐段检查是否各自成立。零成本、毫秒级。

**模型规划（可选，`mode: "llm"`）**：启发式拿不准时才调一次轻量模型。`llmSplit()` 的输出同样要过同一套检查，防止模型过度拆分。

这里最关键的不是怎么切，而是**什么时候不许切**。`looksSequential()` 和 `acceptable()` 是硬约束：

- 含顺序表达（`然后`、`接着`、`先…再…`）→ 一律单任务。因为后一件事依赖前一件的产物，拆给两个 Worker 会让后一个把前一个的活重做一遍，更慢也更贵。
- 后一句引用前文结果（`上述`、`上面`、`刚才`、`之前`、`结果`）→ 一律单任务。
- 切出来的段少于 `MIN_SEGMENT = 4` 个实字 → 视为误拆。

所以「先查一下天气，再帮我写个周报模板」是**单任务**，而「查明天天气，另外帮我写个周报模板」才是并行的。

拆分成功后，`submitPlan()` 给每个子任务分配独立会话名 `${threadId}·${i+1}` 并标 `hidden: true`（不落盘、不占会话名额）。全部跑完由 `settleGroup()` 聚合成一条回答写回父会话——用户在父会话里看到的是「1. … 2. …」的一段完整答复，而不是两条各说各话的消息。

上限 `MAX_TASKS = 4`：再多的「顺便」通常说明用户没想清楚，拆成八个并行任务只会让结果更难读。

## 第五章 聊到第 80 轮，上下文爆了

会话连续了，新问题来了：历史只增不减，迟早超过模型窗口。最朴素的做法是 `history.slice(-24)`——按**条数**截。它有两种翻车方式：

1. 24 条都很长时，照样爆窗口（条数和体积不是一回事）。
2. 24 条之前的约定被静默丢掉。用户说「接着刚才那个方案」，它直接失忆，还理直气壮地编一个新方案。

`src/context.ts` 改成按**字符体积**判断（`DEFAULT_BUDGET.maxChars = 24_000`），并且**动手不是删，是压**：

- 没超预算 → 原样返回，一次模型都不调（零成本，绝大多数情况走这条）。
- 超了 → 把早已聊完的那段交给模型压成 ≤300 字摘要，**内联**回上下文头部；最近 12 条原文照旧保留（`keepRecent`）。

摘要有固定前缀 `【早期对话摘要（自动压缩，当作已发生的事实）】`，这个前缀不是为了好看，而是为了**幂等**：压缩前先用 `isSummaryMessage()` 把旧摘要摘出来，与新卸载的段落合并重写。于是无论压多少次，摘要恒为一条，不会越滚越长。

摘要提示词里明确要求保留四类信息：用户目标与明确偏好、已得出的结论与关键数据、未完成的待办与下一步、用户纠正过的错误；可以丢的只有客套话、被推翻的中间尝试和无结论的过程细节。这不是修辞——真实模型验收里，一段 26946 字符的对话压到 4206 字符后，「三段式结构 / 800→200ms / token 兼容问题 / 下周监控告警 / 别用表格」五条关键信息全在，噪声（天气、会议室）全丢。

两条健壮性底线：

- **模型失败不能让任务挂掉**。抛错或返回空摘要时退化成保守截断（只留最近若干条），`summarized: false` 让 UI 能如实说明「只是截断了」。
- **保留段自身超预算时继续往前砍**（`while keep.length > 1`）。极端情况宁可只剩最近一轮，也不能把一条必然超窗的上下文递给模型。

压缩结果立刻回写磁盘（`sessions.save`），下次启动不会重复摘一遍。`Router` 在每次任务开始前调用 `compactThread()`，并把 `onCompact` 回调抛给 CLI 打一行灰字提示——用户应该知道自己的历史被压过，而不是某天发现早期细节不见了。

## 第六章 进程被 kill 之后

前面假设进程一直活着。现实是笔记本合盖、终端被关、`kill -9`。最朴素的做法是「重启就重启，反正任务重新说一遍」——但用户交代的长任务可能已经跑了十分钟。

`src/tasks.ts` 的 `FileTaskStore` 做一件事：**任务状态一变就写快照**（原子写，先写 `.tmp` 再 `rename`）。启动时 `loadInterrupted()` 把残留的 `queued`/`running` 全部标成 `interrupted`，CLI 主动播报：

```
⚠ 上次有 1 个任务没跑完：
   1. [default] 统计 src 下 ts 文件数
  /retry <序号> 重跑，/tasks 查看全部
```

这里踩过一个真 bug，值得记下来：最初 `persist()` 只写内存里的活跃任务，于是「中断了但用户没 `/retry` 就退出」的那条会被快照写没——待办无声消失。修法是 `persist()` 同时写 `interrupted` 列表，`FileTaskStore.save` 也保留 `interrupted` 状态。**没被处理的中断项必须一直留着**，否则「崩溃恢复」只是看起来有。

另一半是「跑着跑着卡住」。ReAct 循环接受 `AbortSignal`，`ensureAlive()` 在每一步开始前和每次工具调用后检查，命中就抛错退出。谁来决定该中止？`src/watchdog.ts` 每 5 秒巡检：

- `stuckMs`（CLI 设 120s）无进展 → 要么请判官看一眼（见下节），要么 `onStuck` 提醒一次（`warned` 集合去重，不刷屏）。
- `abortMs`（CLI 设 600s）仍未动 → `abortTask()` 下发 abort，任务以 `failed` 收场，并提示可 `/retry`。

`abortTask()` 只是 `controller.abort()`，真正的退出发生在下一次 `ensureAlive()`——这就是「协作式中止」，不需要硬杀线程。

### 数秒表看不出「在动但方向错了」

只有阈值时，监工分不清两件完全不同的事：一个任务在反复重试同一条失败命令（一直在动，但没有任何进展），另一个在等一个真的要跑十分钟的构建（也是「没动」，却完全正常）。前者该纠偏，后者不该打扰。

所以阈值降级为「什么时候值得看一眼」，判决交给 `src/watchdog-judge.ts` 的独立会话。它拿到的材料（`renderReviewContext`）是事实而不是描述：任务目标、已跑多久、距上次动作多久、当前产出、在跑的后台作业、最近动作留痕。必要时它自己用 `read_file` / `list_dir` / `run_shell` 核实产物在不在，然后只回答三种结论：

| 结论 | 含义 | 落地动作 |
| --- | --- | --- |
| `continue` | 在推进，或这个慢是正常的 | 什么都不做 |
| `steer` | 方向偏了 / 陷在重复失败里 | 把 `note` 注入任务下一步（见下） |
| `abort` | 确实卡死 | `abortTask()` |

四条纪律写死在实现里：判官只允许取证类工具（不给 `write_file` / `edit_file`，它不该改东西）；`steer` 必须带一句能直接执行的动作，只写「请更仔细一点」被解析器直接拒收（`parseVerdict` 返回 null）；判官自己抛错或输出不可解析时一律按 `continue` 处理，宁可回到阈值兜底，也不凭一句猜疑杀任务；复审限频（`reviewCooldownMs` 120s）、限量（`maxReviews` 3）、限并发（`maxConcurrentReviews` 2），一个慢任务不会被反复叫去审、也不会一夜烧掉额度。

**硬阈值不交给模型**：超过 `abortMs` 一律中止，判官连被调用都不会。模型可以判断「这个慢是正常的」，但不能替用户把一个真挂死的任务养到天荒地老。

**复审用尽不等于无进展**：审满 `maxReviews` 次仍是 `continue`，说明任务在动、只是我们不再花钱看它了。早期实现让这种情况回落到阈值提醒，于是 CLI 打出「已 122s 无进展，可 /cancel 中止后 /retry」——用户被引导去杀一个正在正常爬网页的任务。现在走单独的 `onReviewExhausted`：只说一次「已复核 N 次，判为仍在推进，不再重复巡检」，不提供取消暗示。

### 「多久没进展」不是「多久没动作」

这一条是最容易写错的地方，而且错了会让整套监督失效。如果按「最后一次工具调用」算闲，一个死循环会一直显得很忙——每 5 秒都在调 `npm test`，`idleMs` 永远接近 0，Watchdog 永远不响，判官永远不会被叫。

`src/trace.ts` 的 `TaskTrace` 因此记两种时间：`lastAt`（最后一次动作）和 `lastProgressAt`（最后一次**新**动作）。判据是「这个动作最近 8 条里没出现过」——同一条失败命令重试多少次都不推进 `lastProgressAt`。Watchdog 用后者算 `idleMs`，于是「原地打转」终于会显形。`looksRepetitive()` 再给一个粗判（窗口内动作一半以上重复），作为判官提示词里的一句附加事实。

### 纠偏要抢在下一步，不能排队

`steerTask()` 的语义是「排一个新任务在同一会话后面」，适合用户补充新需求；但用来纠偏就太晚了——它在等这一轮结束，而这一轮正是要跑偏的那一轮。

`src/guidance.ts` 的 `GuidanceQueue` 是另一条通道：`push()` 只入队，Agent 循环**每一步开始前** `drain()` 一次，把它作为一条带 `GUIDANCE_HEADER` 抬头的 user 消息塞进上下文。不打断正在跑的这一步（那需要打断工具执行，收益不抵成本），但一定抢在下一步决策之前生效。`Router.guideTask()` 把它接到 Watchdog 的 `steer` 上，同时往留痕里记一条 `note`，事后能看出「这句纠正是谁在什么时候加的」。CLI 也直接暴露这条通道：`/steer <序号> <一句话>`（`guideTask` 优先，任务没在跑才回退到排队语义的 `steerTask`）。

## 第七章 没人看着的时候

终端是主要入口，但手机、脚本、CI 也需要投任务。最容易走歪的做法是「为每种客户端写一份 Agent 逻辑」——三份代码，三处 bug。

`src/server.ts` 的做法是**同一个 Router 换一层皮**，零依赖（只用 `node:http`，不引 express/ws）：

| 接口 | 用途 |
| --- | --- |
| `POST /ingest` | 投递任务，立刻 202 返回 taskId，不等跑完 |
| `POST /webhook/:thread` | 外部事件入口，纯文本或 JSON 都收 |
| `POST /retry` | `{"index":1}` 重跑中断任务 |
| `GET /events` | SSE 推任务状态，15s 心跳 |
| `GET /tasks` `/threads` `/health` | 状态查询；`/health` 不校验口令 |

三个刻意决定：

- **`/retry` 必须存在**。`/ingest` 是「重发一个新任务」，`/retry` 才是「接着上次干」；无人值守时没有终端可以敲 `/retry`，缺了它自愈闭环就断了。它还要透传本进程的 `runOptions`，否则重跑出来的任务连工具都调不了。
- **SSE 而不是 WebSocket**。这里只有服务端单向推送状态的需求，SSE 是 Node 内置能力；真需要双向再加，不为「看起来完整」手写握手与分帧。
- **无人值守默认更保守**。没有终端弹审批，`ask` 级工具一律落到拒绝一侧；要放行得在 `config.json` 里显式写 `allow`。

`/ingest` 的会话名可以从三处取：路径（`/webhook/ci`）、query（`?thread=ci`）、body（`thread`/`threadId`/`channel`）。请求体限制 1MB，防止误把大文件打进来。

## 第八章 谁在按刹车

Agent 接的是真实文件和真实命令，这是它区别于聊天机器人的地方，也是危险所在。`src/permissions.ts` 用三态模型：

- `allow` 直接执行（默认只有 `read_file`、`list_dir`、`update_memory`）。
- `ask` 每次问，用户可选「本次允许 / 本会话总是允许 / 拒绝」（默认 `write_file`、`edit_file`、`run_shell`）。
- `deny` 拒绝，并把原因回灌给模型，让它换个做法而不是反复重试。

**默认 `ask` 而不是 `allow`**，理由很直白：一次误删的代价远高于多按一次 y。

`ask` 之上还有一层不进审批的**危险命令黑名单**（`screenCommand()`）：`rm -rf`、`mkfs`、`dd of=/dev/`、`sudo`、`shutdown/reboot`、fork 炸弹、`chmod 777 /`、覆盖磁盘设备、`curl … | sh`。这些直接拒绝——让用户在一个明显要出事的命令上点「允许」，等于把责任推给手滑。

再往下一层是**文件沙箱**：所有文件工具都过 `resolveInsideWorkspace()`（`src/config.ts`），`..` 和绝对路径都解析后比对，越界即拒。命令工作目录同样固定在 `workspace`。

超时分两层，混在一起会互相打架：`commandTimeoutMs`（默认 60s）是**同步工具调用**等人的上限，模型在这一步里干等，只能短；`jobTimeoutMs`（默认 10 分钟）是**后台作业**的时间预算，后台的意义本来就是跑长命令。早先两者共用一个值，于是 `sleep 90` 这类正常长任务会在 60 秒被杀，模型还拿到一句自相矛盾的「超时已终止」。`run_shell` 接受 `timeoutMs` 让模型按活的长短自己声明，但一律按 `jobTimeoutMs` 收敛；作业被超时终止时，事件文案明确写「超时被终止」而不是「退出码未知」。

所有决策落 `~/.pocketagent/audit.jsonl`，一行一条，包含工具名、摘要、判定结果。出问题能查，是这类工具的最低要求。

**监督者也在这一层之下**：模型化的 Watchdog 虽然自己有工具，但它拿到的是过滤后的注册表——只有 `read_file` / `list_dir` / `run_shell`，没有写文件能力。它可以查「产物在不在」，不能「顺手把它改好」。这是刻意划的界：一旦监督者能改东西，它的判断就从「观察」变成「介入」，出问题时你分不清是 Worker 做坏的还是 Watchdog 补坏的。

**Router 自己动手也得过同一道闸门**：Router 的 `run_shell` 是后台作业（`jobs.start()`），早期实现直接起进程，绕开了 `PermissionManager`——危险命令黑名单和用户审批都被跳过，同一个工具在 Router 手里和 Worker 手里是两套规则。现在先 `check()` 再 `start()`，被拒就回一句「不要重复调用，换个方式」。跨层的工具不该有跨层的豁免。

**读作业要等，不要轮询**：`job_output` 在作业仍在跑时会等最多 30 秒（`waitMs` 可调，上限 5 分钟），等到结束就一次返回终态和输出。模型最常犯的错是每轮都 `job_output` 查一下，既浪费工具调用又拿不到结果；一次等到终态，这个错误就无从发生。真等不到时回复里明确写「命令没出错、只是还没结束」，避免模型据此判断「命令挂了」并另起一条。

**纯管理等作业的轮次不消耗步数**：`run_shell` 转后台后，模型常常连着几轮只是 `job_output` / `list_jobs`。早先用 `for (step < maxSteps)` 计数，一条 20 秒的命令就能把 10 步耗光，任务以「结束状态未知」收尾——真正跑着的作业还在后台。现在只有含实际动作的轮次才 `steps++`（纯管理轮另有 `maxSteps * 3 + 6` 的宽松上限），并且步数耗尽时若自己的命令还在跑，先等最多 2 分钟把结果收进上下文再收尾。**步数是用来限制动手次数的，不是用来限制等待的。**

**循环里的刹车**：同一次工具调用（工具名 + 参数完全相同）最多真的执行 3 次，第 4 次起在权限检查之前就拦下，回给模型一句「原样重试不会改变结果，换做法或直接收尾」。日志里出现过一条命令超时后原样重发十几次、最后去 `rm -rf` 的情况——步数是稀缺资源，不能被重复调用吃掉。超时错误本身也补了半句「不要原样重试，缩小范围或分批」。

## 附录 A 一次任务的完整时序

```
用户输入
  └─ CLI → router.post(event)
       ├─ admit(event)          空文本 ignore / meta.mute observe / 其余放行
       ├─ deliverToSubscribers  该 Thread 有 Worker 订阅 → 直投，不叫模型
       │    └─ record()         进观测环，下一轮以概要出现在 Router 上下文里
       ├─ llm 形态：交给 RouterSession
       │    ├─ 入队（上一轮未结束则积压，下一轮合并）
       │    ├─ 调模型（带 dispatch_worker / list_tasks / read_task …）
       │    ├─ 模型输出文字 → 直接对用户说
       │    └─ 模型调 dispatch_worker → submit()
       └─ program 形态：router.planAndSubmit(text, thread)
            ├─ planTasks()           启发式判断 1 件还是 N 件
            ├─ submitPlan()          建 Task（groupId/hidden 视情况）
            └─ pump()                找空闲 Worker
                 └─ runTask()
                      ├─ compactThread()     超预算才压成摘要
                      ├─ AbortController     登记，供 /cancel 与 Watchdog
                      ├─ worker.run()
                      │    └─ runAgent()     ReAct：想→调工具→看结果
                      │         ├─ permissions.check() → 工具执行
                      │         └─ run_shell → jobs.start() 立即返回 Started
                      │              └─ 作业结束 → 「后台作业结果」消息注入 → 继续循环
                      ├─ 成功：历史追加 user/assistant，sessions.save()
                      ├─ 失败：status=failed，result=错误文本
                      └─ 结束：llm 形态下结果作为 callback 事件回 RouterSession
                 └─ finally：释放 workerBusy/threadBusy，persist()，pump()
```

## 附录 B 状态文件都在哪

目录 `~/.pocketagent/`（可用 `POCKETAGENT_HOME` 覆盖）：

| 文件 | 内容 | 写时机 |
| --- | --- | --- |
| `config.json` | 工作区、工具权限、步数/超时 | 用户手改 |
| `memory/<ns>.json` | 长期记忆（跨会话稳定事实） | `update_memory` 工具 |
| `sessions/<thread>.json` | 会话历史（只存 user/assistant） | 每次任务结束、压缩后 |
| `tasks.json` | 未完成任务快照（含 `interrupted`） | 每次状态变化 |
| `audit.jsonl` | 权限决策流水 | 每次工具审批 |

会话与快照都是**先写 `.tmp` 再 `rename`**：这样即使写盘中途被杀，也不会留下半截 JSON 把下次启动炸掉。

## 附录 C 关键常量

| 常量 | 值 | 位置 | 为什么是这个数 |
| --- | --- | --- | --- |
| `maxSteps` | 12 | `config.ts` | 再多的工具轮次通常是模型在打转 |
| `MAX_TOOL_OUTPUT` | 8000 字符 | `agent.ts` | 够看清结果，又不至于一条命令撑爆上下文 |
| `MAX_TASKS` | 4 | `planner.ts` | 超过四个「顺便」说明需求本身没想清 |
| `MIN_SEGMENT` | 4 实字 | `planner.ts` | 少于这个长度多半是误拆 |
| `maxChars` | 24000 字符 | `context.ts` | 保守阈值，不依赖具体分词器 |
| `keepRecent` | 12 条 | `context.ts` | 保留最近几轮的原文，摘要只覆盖早已聊完的部分 |
| `stuckMs` / `abortMs` | 120s / 600s | `cli.ts` | 两分钟提醒、十分钟中止，给长任务留足余量 |
| `reviewCooldownMs` | 120s | `watchdog.ts` | 同一任务两次复审的最小间隔，防止慢任务被反复叫去审 |
| `maxReviews` | 3 | `watchdog.ts` | 审过几次都判「继续」就不再花钱，回到阈值提醒 |
| `maxConcurrentReviews` | 2 | `watchdog.ts` | 并发复审上限，防止峰值把额度烧光 |
| 判官取证工具 | 只读 + run_shell | `watchdog-judge.ts` | 监督者只取证，不给它写文件的能力 |
| `commandTimeoutMs` | 60s | `config.ts` | 同步工具调用等人上限；不是给长命令用的 |
| `jobTimeoutMs` | 10min | `config.ts` | 后台作业时间预算，`run_shell` 的 `timeoutMs` 按它收敛 |
| `job_output` 等待 | 30s（上限 5min） | `agent.ts` | 读作业时一次等到终态，而不是让模型轮询 |
| `maxIdenticalCalls` | 3 | `agent.ts` | 同名同参调用最多真执行 3 次，之后拦下并劝换路 |
| `maxActiveThreads` | 5（CLI 6） | `router.ts` | 人的注意力上限，不是性能限制 |
| `routerMaxSteps` | 6 | `router-session.ts` | 正常一轮 1–2 次调用，给多步派活留余量 |
| 作业输出上限 | 20000 字符 | `jobs.ts` | 够长命令跑完，又不至于一次读回整份构建日志 |
| `renderJobEvent` 截断 | 1200 字符 | `jobs.ts` | 注入会话只带概要，细节用 `job_output` 分段取 |
| `jobWaitMs` | 10 分钟 | `agent.ts` | 模型让出前台等结果的上限，到点先收尾、作业继续跑 |
| `CALLBACK_CLIP` | 1200 字符 | `router-session.ts` | 回调结果太长时只给摘要，细节用 `read_task` 取 |
| SSE 心跳 | 15s | `server.ts` | 低于常见代理的 60s 空闲断连阈值 |

## 延伸阅读

- 路线与阶段取舍：[ROADMAP.md](ROADMAP.md)
- 使用方式与命令表：[README.zh-CN.md](../README.zh-CN.md) / [README.md](../README.md)
