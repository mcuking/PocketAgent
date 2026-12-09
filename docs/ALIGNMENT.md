# 与两篇公开文章的对齐

对着两篇文章逐条核了一遍代码，把「文章说的」与「这里实际怎么做的」摆在一起，顺便标出没做的地方。文章指：

- A1：DeepSeek Harness《Super-agent 设计探索：迈向更自主的 Agent 系统》
- A2：腾讯技术工程《Super Agent 到底「超级」在哪？一文拆解核心能力与架构》

写这份东西不是为了显得像，而是因为两篇文章有几处**互相矛盾**，还有几处只有结论没有机制。逐条落表，才能看清哪一条是真照做、哪一条只是碰巧同名。

## 逐条对照

| 机制 | 文章里的说法 | 这里的实现 | 状态 |
| --- | --- | --- | --- |
| 双层架构 | Router 管交互与分派，Worker 隔离并发执行 | `src/router.ts` + `src/worker.ts`，Router 一个常驻会话、Worker 每任务独立上下文 | 对齐 |
| Router 不干重活 | A1 建议 Router 不配 Bash；A2 认为完全禁止偏激进 | 取 A2：`LOCAL_TOOL_NAMES` 只留读文件/列目录/跑短命令，提示词要求多步活派 Worker | 对齐（有取舍） |
| Router 的命令预算 | 未提 | `ROUTER_SHELL_BUDGET_MS` 30 秒 + 拒 `sleep ≥5s`、`watch`、`tail -f`、`until` | 自加 |
| 事件批处理 | 上一轮推理期间积压的事件合并进下一次调用 | `RouterSession` 的排队队列按批注入，一轮一次模型调用；实测见 `docs/BATCH.md`（60 条突发零丢弃、约 400 条/秒，且单会话零重叠） | 对齐 |
| 两级过滤 | 程序层 Fast Path + 语义层 Slow Path | `intake.gate()` 纯函数判三档强度；写了 `match` 的规则有机械判据（`matchRules`）并会硬拦"配了却没命中"的候选，只写 `instruction` 的由模型按 `renderPolicy()` 自评；`validateRules()` 在落地前拒掉"恒不命中/恒命中"的坏规则 | 对齐（`instruction` 型仍是自评） |
| 准入策略可配置 | 按来源设「仅明确请求 / 候选 / 忽略」 | `DEFAULT_ADMISSION` 四格 + `IntakePolicy.mode`（off/observe/auto） | 对齐 |
| 幂等 | 未提（A1 只说要连续） | `AgentEvent.triggerId` 去重，重投返回原任务 | 自加 |
| 订阅直通 | Worker 订阅 Thread，后续事件程序直投 | `EventBus.deliverToSubscribers`，多对多；Router 只留概要进观测环 | 对齐 |
| Inline & Spill | 近期可能要用的内联，长的留外面只给引用 | 事件原文进窗口、工具输出截断 + `read_events` / `read_task` / `job_output(offset)` 续读 | 对齐 |
| 链式召回 | 每个对象有 ID，注入时内联下一跳 ID | 任务/会话/事件/job/消息都可按 ID 取；注入时带会话 ID、最近任务与账本里的消息 id | 部分 |
| 投机执行 | 后台先按猜测动手，没被采用就丢 | `src/speculative.ts`：结果先入草稿区，`adopt_draft` 才转正、`drop_draft` 连带中止、超 TTL 丢弃；只对 `readOnly` 且标了 `speculative` 的规则开放，只在 `auto` 下发生 | 对齐 |
| 异步 ReAct | start() 立即返回 Started，结果作为新事件回投 | `src/jobs.ts` 的 `JobManager`；`job_output` 一次等到终态，避免逐轮轮询 | 对齐 |
| 多信道输出 | IM 简短（≤100 词），GitHub/邮件结构化 | 提示词按信道限长；没有按信道的格式化渲染器 | 部分 |
| 存算分离 | 计算无状态上云，状态入 DB，端侧只留轻量 daemon | `src/state.ts` 给出状态后端接口（file / http / memory）+ `StateTaskStore` 远端快照，`POCKETAGENT_STATE_URL` 一个变量切换；端侧 daemon 与历史/记忆上远端未做 | 部分 |
| 外部 Watchdog | 主系统之外的独立 Control Loop，用模型判进展 | `src/watchdog.ts` 每 5 秒巡检 + `watchdog-judge.ts` 独立会话只回 continue/steer/abort；硬阈值兜底 | 对齐 |
| 向 Watchdog 提问 | 维护者可用自然语言问它故障原因 | 判决与留痕可查，但没有对话入口 | 未做 |
| 五特性（统一/连续/机动/统筹/主动） | A2 的产品框架 | 结构上分别对应：单入口、会话可续、异步不阻塞、任务表与阶段、准入闸 + 定时与事件触发 | 对齐 |
| 进入 Router 前的上下文编排 | 定时任务要说明「这是例行的、先看历史」；群聊要交代发送者与「不需要就别出声」 | `renderReminder()`：时间/信道/发件人/触发来源/群聊静默许可/该会话最近任务 | 本轮补齐 |
| 定时任务的两种处置 | 「先执行再汇报」或「直接交给调度」 | 统一交给调度：CLI 定时器触发时 `router.post(createEvent("timer", ...))` | 对齐（口径统一，未做成按任务可配） |
| Worker 管理工具异步 | 创建/派发立即返回 threadId、turnId | `router.submit()` 立刻返回 `Task`（含 id / threadId），执行在后台 | 对齐（无 turn 粒度，用 step） |
| 读取 Worker 历史 | Router 可随时读某个 Worker 的会话 | `read_task` 返回目标、状态、阶段、最近事件、同会话兄弟任务 | 对齐 |
| 中途纠偏 steer / queue | 立刻打断转向，还是排队等当前步走完 | `steerTask()` 立即注入；`guideTask()` 排队到下一步 | 对齐 |
| Router 只留主干 | 只保留用户消息与最终回复，中间 Agent Loop 忽略 | `trunkOnly()` 落盘时只留主干，超出预算再压缩 | 对齐 |
| Router 的消息模型 | 每条消息有 messageId，回复记 replyToMessageId，可沿引用链追溯 | `src/inbox.ts` 用来源 `triggerId` 当 id，自己发出的也入账（否则别人的回复指不回来）；被挤出账本的显式返回 `gap`，`read_message` 按 id 取原文 | 部分（有 id 与引用骨架，没有 replyTo 链的自动推导） |
| 持久化任务清单 | Router 维护一份任务清单，可选是否展示 | `tasks.json` 快照 + `/tasks`（带阶段与「在等谁」） | 对齐 |
| 记忆按角色或项目划分 | 按 Bot 隔离，或按 Project 共享 | `src/memory.ts` 的 `ScopedMemory`：项目 → 角色 → 全局三层，写只写最具体那层、读从近到远覆盖 | 对齐 |
| 主动执行三层 | 时间触发、事件触发、目标驱动 | 定时（`src/scheduler.ts`）、事件（HTTP 入口 / 文件监听 / webhook）、目标驱动未做 | 部分 |
| 关键状态透出 | 让人一眼看出在忙、在等人、还是完成 | `src/stage.ts`：叫停/失败/排队/收尾/在跑/待续，附「在等谁」 | 本轮补齐 |
| 授权与接管 | 敏感操作要授权卡片，能接管 | `PermissionManager` 三态（allow/ask/deny）+ 会话内 `always`；`/cancel`、`/steer` 接管 | 对齐 |
| 云端优先 + 本地按需 | 默认云上跑，按需连本地机器 | 只有本地一种形态 | 未做 |

## 两篇文章打架的地方，我们怎么选

**Router 要不要会干活。** A1 说「甚至可以不配备 Bash」，A2 说「完全禁止可能有些激进」，而 A1 自己的消融数据支持 A2：单 Session + Subagent 在低负载前段并不慢，慢的是模型判断失误那次。所以保留基础能力，用提示词与预算约束它别陷进去。

**直通会不会让调度丢全局状态。** A2 担心绕开 Router 直投会让总调度失明。这里的做法是两条都要：直投走快路径，但 `record()` 把事件写进观测环，下一轮以「已投给 N 个 Worker」的概要回到 Router——不参与判断，但不是不知道。

**批量到底切多细。** A2 把「按条数还是按时间窗」列为开放问题。这里没有引入窗口：上一轮没结束就继续积压，结束了立刻处理，天然在「有积压就合并、没积压就单条」之间摆动，不需要一个额外的参数去调。

**「同一会话串行」写在哪里。** 文章把并行和隔离讲在一起，但没说串行该由谁保证。这里的教训是实测算出来的：规则只写在队列路径（`pump`）里，绕过队列的入口就没有它，8 条连发实测三个任务同跑一个会话。所以串行放在唯一执行入口 `runTask` 上，并且回归测试只看时间线不看内部标志——标志当时也是「有」的，只是有人绕过了它。

## 还没做的，按值不值得做排序

1. 端侧 daemon 与历史/记忆也搬上状态后端——会改产品形态（不再单进程），要拍板才动。
2. 只写 `instruction` 的规则仍然靠模型自评，写错条件没人拦（能写成 `match` 的已经能硬拦）。
3. 按平台的准入表（现在全局一张，多入口接不同 IM 时需要分开）。
4. Eval 超时与 `unavailable` 记账：模型不可用时现在只当「这轮没做判断」。

**明确不做的一项：`replyTo` 自动推导。** 来源系统给了 `meta.replyToMessageId` 就照用，账本 `chain()` 能沿引用链翻、`repliesTo()` 能反查、断链显式报 `gap`；但来源没给时**不由我们从时间线猜**。猜错的代价不对称：没有引用，模型最多多问一句；猜错了，引用链就把「谁在回谁」永久记错，而后面所有追溯都建立在这条错链上。宁可缺，不可错。
