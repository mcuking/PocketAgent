---
id: SPEC-0001
type: spec
title: 准入、协调调度与同会话串行
status: current
date: 2026-12-29
summary: 准入、调度、同会话串行、投机草稿、持久事件收件箱与审批结果事件确定性恢复的现行契约，覆盖 INTAKE-01～03、SERIAL-01～02、DRAFT-01、DISPATCH-01、EVENT-INBOX-01 稳定条款及实现与证据边界。
related: [ADR-0003, ADR-0008, ADR-0009, ADR-0010, INC-0001, INC-0002, VER-0002, VER-0003, VER-0004, VER-0005]
---

# 准入、协调调度与同会话串行

本文规定 PocketAgent 中**准入、Router 调度、任务拆分、同会话串行与投机执行**的现行行为契约。`current` 表示约定有效，不表示所有条款已无差距或通过全环境验收；源码与实际运行说明实现是否满足约定，发现差距应修复代码或明确提出需求变更，不能仅按缺陷现状降低要求。同域兼容演进原地更新本规格并保留稳定条款 ID，新领域或整体替代才分配新 SPEC 编号。系统模块地图见[架构蓝图](../architecture/overview.md)，长期取舍见 [ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)，全部记录见[工程记录索引](../INDEX.md)。

## 范围与目标用户结果

目标用户与场景：

- **多入口用户与群聊成员**：CLI、Web、HTTP、webhook、定时器、Watchdog、任务回调都向同一个 Router 投事件。绝大多数群消息不该让助理思考；每一次“收了 / 只记 / 丢了 / 为什么没理”都应能事后查到依据。
- **被重复投递困扰的集成方**：IM 重连、webhook 重投、脚本重试会再送同一事件；同一来源消息只能产生一次处理，重投应返回原来那个任务或明确标记重复。
- **连续对话的用户**：同一会话里的补充、追改与“接着说”应接上已有上下文；已完成任务可被一句人话续起，但不能被 bot/CI 或已撤销的授权复活；授权凭据是快照，续做要按今天的规则复核。
- **需要并行与可预期行为的用户**：一句话里有两件独立的事时可拆给不同 Worker 并行，再合成一条回答；有先后依赖或指代关系时宁可不拆。同一会话的任务严格串行，不同会话在 Worker 池允许时并行。
- **想降低打扰门槛的运营者**：对没有明确请求的候选消息，先用“只读类”的草稿试做，用户确认（`adopt`）后才算数；草稿不进正式任务表，过期丢弃。

非目标与前置条件：

- 仅保证**单进程内**行为。跨进程/多实例协调、在跑任务自动恢复与 exactly-once 不在本规格；`RouterSession` 的待处理事件队列可通过注入 `DurableEventInbox` 持久化并在重启后重放 pending、按 `triggerId ?? event.id` 在 done 保留期内跨重启去重（CLI/`serve` 默认启用状态目录的 `router-inbox.json`，见 `EVENT-INBOX-01`）。延迟审批的审批结果事件也走该队列（`triggerId = approval_<ticketId>`）；审批票据与 ReAct 检查点分别由 `approvals.json`/`deferred.json` 持久化，由 Router 恢复同一任务（见下文“审批结果事件的确定性恢复”、[SPEC-0005](SPEC-0005-clients-sync-and-tools.md) `DEFER-01` 与 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 3.1）。准入台账、`accepted` Set、草稿、消息账本与观测环仍在内存中，进程重启即清空。任务/会话落盘与 `interrupted` 语义见 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)。
- 准入策略对象默认是 `DEFAULT_INTAKE`：`mode: "auto"`、无 `allowedSenders`、无规则。`config.json` 支持可选 `intake` 字段（结构经 `IntakePolicySchema` zod 严格校验、规则经 `validateRules()` 自检，缺失或非法一律回退 `DEFAULT_INTAKE`），CLI 与 `serve` 构造 Router 时传入 `intake: config.intake`；HTTP `GET /intake` 返回 `{ policy: router.getIntake(), recent: router.recentIntake(50) }`，`POST /intake` 经 `router.setIntake()` 校验生效后写回 `config.json`（坏规则/坏结构返回 400 且不生效）。嵌入调用方也可直接经 `RouterOptions.intake` 或 `setIntake()` 提供策略（现有测试与 `scripts/batch-probe.mjs` 这样使用）。未配置 `intake` 的默认部署形态下，非 bot、非静默且非空的 `user` 事件经 `post()` 判为 `explicit`。
- 工具权限、审批、危险命令筛选与文件沙箱归 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)；Worker 循环、后台作业、阶段视图与 Watchdog 归 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md)；上下文压缩、会话/任务持久化归 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)。
- 无跨平台/多租户隔离；不实现按平台分别配置的准入表，不接入具体 IM SDK（`extractPayload()` 的字段归一在 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) 描述）。

| 模块 | 当前职责 | 源码锚点 |
| --- | --- | --- |
| 准入纯函数、规则与台账 | `gate()` 三档强度、规则机械匹配与自检、策略指纹、凭据复核、决定台账 | [`src/intake.ts`](../../src/intake.ts) |
| 事件总线与消息账本 | Thread 订阅多对多、消息 id 与 `replyTo` 引用链、显式缺口 | [`src/events.ts`](../../src/events.ts)、[`src/inbox.ts`](../../src/inbox.ts) |
| 持久事件收件箱 | RouterSession 待处理事件与审批结果事件落盘、完成标记、启动重放与有界跨重启去重 | [`src/event-inbox.ts`](../../src/event-inbox.ts)、[`src/router-session.ts`](../../src/router-session.ts)、[`src/router.ts`](../../src/router.ts) |
| 延迟审批恢复调度 | 审批结果事件确定性处理、检查点恢复同一任务、`blocked`/恢复中的同会话排队与跨会话并行 | [`src/router.ts`](../../src/router.ts)、[`src/router-session.ts`](../../src/router-session.ts)、[`src/deferred-checkpoints.ts`](../../src/deferred-checkpoints.ts) |
| Router 调度 | `program` / `llm` 两形态、事件入口、队列泵、唯一串行入口、活跃会话上限、任务组聚合、任务交接 | [`src/router.ts`](../../src/router.ts) |
| 常驻调度会话 | 工具表、积压批处理、主干落盘、现场提醒与策略注入、直通观测 | [`src/router-session.ts`](../../src/router-session.ts) |
| 任务拆单 | 启发式与模型规划、顺序/依赖/长度/数量硬约束 | [`src/planner.ts`](../../src/planner.ts) |
| 投机草稿 | 草稿区生命周期、TTL/上限、采用与丢弃 | [`src/speculative.ts`](../../src/speculative.ts)、[`src/router.ts`](../../src/router.ts) |
| 阶段视图 | 从任务与作业事实推导“在等谁” | [`src/stage.ts`](../../src/stage.ts)（行为细节见 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md)） |

## 可观察行为契约

### 1. 准入闸：纯函数三档强度与机械判据

`gate(event, policy, ctx)` 同步、无 IO、不调用模型；`ctx.hasOpenTicket` 由 Router 用 `hasActiveTask(threadId)`（该 Thread 有 `running` 或 `queued` 任务）提供。判定顺序固定为：

1. **空文本**：`event.text.trim()` 为空 → `none`（“空文本”）。
2. **静默消息**：`event.meta.mute === true` → `none`（“标记为静默，只记录”）。`Router.post()` 在此之前已 `inbox.record(event)` 把消息记入消息账本，随后记一条准入台账；它不会到达 `admit`、不会唤醒模型。
3. **系统触发**：`event.source` 为 `timer`、`watchdog` 或 `callback` → `explicit`（系统自触发，不需要人授权）。
4. **bot**：`event.meta.bot === true`，或发件名以 `bot` / `[bot]` 结尾（`isBot`）→ 只有发件人列在 `policy.botSenders` 中才是 `inferred`，否则 `none`（“来自未授权 bot 的消息”）。注意 bot 判断先于发件人白名单，且即使未设 `allowedSenders`，未授权 bot 仍会被丢弃。
5. **发件人已知**（未设 `allowedSenders` 视为所有非 bot 发件人已知；设了则必须在名单内）：
   - 被 @（`meta.mention`/`meta.mentioned` 为真），或未设 `allowedSenders` → `explicit`；
   - 否则若会话有在办的活 → 取准入表 `followUpByKnown`；
   - 否则取 `unaddressedByKnown`。
6. **发件人未知**（设了 `allowedSenders` 且不在名单内）：
   - 被 @ → 取 `mentionedByStranger`；
   - 否则若会话有在办的活 → 取 `followUpByStranger`；
   - 否则取 `unaddressedByStranger`。

准入表的默认值 `DEFAULT_ADMISSION`：`mentionedByStranger: "ignore"`、`followUpByStranger: "inferred"`、`followUpByKnown: "explicit"`、`unaddressedByKnown: "inferred"`、`unaddressedByStranger: "ignore"`；`policy.admission` 与默认值浅合并后生效。单元格值为 `explicit` / `inferred` / `ignore` 时直接映射为对应强度并写入带依据的 `reason`（`GateVerdict.reason` 必须说明为什么，而不是只写“被过滤”）。

**规则只处理推断候选。** `gate()` 先由 `rawGate()` 判出强度；只有 `inferred` 才继续看规则：

- `matchRules(event, rules)` 只考虑 `enabled !== false` 且带 `match` 的规则。一条规则内部多条件为“与”，每个条件数组内部为“或”：`keywords` 任一关键词大小写不敏感包含；`regex` 不区分大小写且编译失败时该规则不命中（`return false`，不会让准入路径抛错）；`channels`/`senders` 对 `meta.channel`/`meta.sender` 精确匹配，`sources` 对 `event.source` 匹配；缺少对应元数据时该条件不命中。
- 有规则命中 → 保持 `inferred`，并把命中规则 id 记入 `GateVerdict.ruleIds`。
- 没有任何规则命中，但策略里存在启用的机械规则（`hasMechanicalRules`） → 降为 `none`，`reason` 带上“但配置的规则一条也没命中（机械判据未通过）”。这是“配了判据却一条不命中就不许自己找活干”的硬拦。
- 没有任何机械规则 → 保持 `inferred`，交给常驻会话的语义判断。

**只写 `instruction` 的规则不参与机械匹配、也不参与硬拦**：`matchRules()` 对没有 `match` 的规则直接返回不命中，`hasMechanicalRules()` 只在存在启用且带 `match` 的规则时为真。这类规则由模型通过 `renderPolicy()` 的说明自评——它是明确的已知边界，不是程序判据（详见第 4 节与“源码核对边界”）。

`validateRules(rules)` 是落地前自检，`Router.setIntake()` 先调用它，有问题就抛错且**不生效**。它拒收四类坏规则并点名规则 id 和原因：

1. 正则写错（编译失败）——这条规则会永远不命中；
2. 写了 `match` 却没有任何有效条件（如 `match: {}`）——会命中所有消息；
3. `keywords` 非空但全是空白字符串——空串 `includes` 恒真，会命中所有消息；
4. `id` 缺失或重复（重复会让凭据指向不确定的那条）。

此外没有名称的规则也会被报问题；没有 `match` 的规则在自检中直接跳过（由模型自评）。判断“有效条件”时，空白关键词不计入关键词条件。

**UI/归档副作用在准入之后才发生。** `Router.post()` 对 `source === "user"` 的非空消息做归档会话自动恢复、写入 `transcripts` 并 `emitThinking(true, "正在思考…")`，但这些副作用排在 `none`、`off`、重复投递、`admit` 判 `ignore`、`observe` 候选五道拦截之后：被丢弃、重投或仅记录的消息不会恢复归档、不写 UI 会话、不亮思考态；被 `admit` 判 `observe`（仅记录不执行）与命中投机规则的候选（静默后台草稿）同样不亮思考态。`inbox.record(event)` 仍保持在 `gate()` 之前，静默消息必须进消息账本供 `replyToMessageId` 追溯。

### 2. 候选处置与授权凭据

`IntakePolicy.mode` 只约束 `inferred`；`explicit` 不受 `off/observe/auto` 限制。在 `Router.post()` 的 `llm` 路径上：

| `mode` | 推断候选的行为 | 台账 |
| --- | --- | --- |
| `off` | 在 `claim` 与 `admit` 之前直接返回，不派活 | `decision: "stop"`，`reason` 注明“候选处置为 off” |
| `observe` | 只记录“本会接受”，不派活、不唤醒模型；直通与观测都不发生 | `decision: "accept"`、`wouldAccept: true`，`reason` 注明“仅记录不派活” |
| `auto` | 继续 `admit`、直通、投机或交给常驻会话 | 按后续路径记 `accept`/`stop`/`ignore` |

**`mandate` 是快照，不是引用。** 每次放行由 `recordMandate()` 写入按 Thread 暂存的凭据，创建任务时复制到 `task.mandate`；字段为 `triggerId`、`strength`（`explicit` 或 `inferred`）、`reason`、`via`（`event.source`；投机任务为 `speculative`）、可选 `sender` 与 `ruleIds`、当时的 `mode`、`policyVersion`、`at`。经 `ingest()` 传入的 `user` 事件其 `via` 为 `"user"`；没有经过放行事件记录的任务（例如直接 `submit()`/`createTask()` 且该 Thread 尚无 `mandate`）退回到 `{ strength: "explicit", reason: "本人直接下达", via: "terminal", mode }` 兜底。凭据可在 `read_task` 的返回中看到；CLI `/tasks` 与 HTTP `GET /tasks` 当前不输出 `mandate`。

`policyVersion(policy)` 是策略指纹：对 `mode`、排序后的 `allowedSenders` 与 `botSenders`、合并默认值后的 `admission`、以及按 `id` 排序的规则 `[id, enabled, match, speculative]` 序列化后做 5381 散列并转 36 进制。因此改模式、名单、准入表或规则的启用/匹配/投机标志会换版本；只改规则名称或 `instruction` 文案**不会**换版本。

`revalidate(mandate, policy)` 用于续做前复核（也用于 `setIntake` 点名受影响任务）：

- `inferred` 凭据：要求当前 `mode === "auto"`（`off` 或 `observe` 均失败），且凭据里每个 `ruleIds` 仍在启用（不存在或 `enabled === false` 都失败）；
- 任何凭据：若策略设了 `allowedSenders`，且凭据带 `sender`，该发件人必须仍在名单内；没有 `sender` 的凭据（例如终端/系统入口）不受此条约束；
- 通过时返回 `{ ok: true, reason: "凭据仍成立" }`，否则返回具体失败原因。

`Router.setIntake(policy)` 的语义是“改规则不能悄悄继承，也不能无故打断”：先自检；版本未变时只返回 `{ version, affected: [] }`；版本变化时扫描所有 `queued`/`running` 且带 `mandate` 的任务，逐一 `revalidate`，把失败者写成 `taskId（原因）` 列表；若列表非空，向常驻会话投一条 `[策略变更]` 事件说明“这些在办任务的凭据已不成立：它们可以继续做完，但不要据此派生新的动作”。它**不撤销、不中止**任何在办任务；在办任务只会因显式中止（`/cancel`、Watchdog、`cancel_task`、草稿丢弃等）或自然收尾而结束；续做前 `findResumable()` 复核失败只会阻止续接，不会撤回既有 `Mandate` 快照。返回值供调用方与测试检查 `affected`。

**续接已结束任务**由 `Router.findResumable(event)` 在 `post()` 的 `gate()` 之前判定。它选同一 Thread 中 `updatedAt` 最新的、`done`/`failed` 的、非 `hidden`、带 `mandate`、且未被标记 `stoppedByPerson` 的任务；事件不能带 `meta.bot`，发件名不能以 `[bot]` 结尾，来源不能是 `timer`/`watchdog`/`callback`，且必须有 `threadId`。然后按当前策略 `revalidate(found.mandate, intake)`：

- 复核通过 → 该事件按 `explicit` 放行，`reason` 为“续接该会话已结束的任务 `<taskId>`（凭据仍成立）”；它不再受发件人白名单对新消息的约束（续接延续既有授权，不产生新的授权范围）。
- 复核失败 → 记一条 `decision: "stop"` 的台账：“想续接 `<taskId>` 但凭据复核失败：<原因>”，随后照常走 `gate()`；若 `gate()` 也未放行，事件被忽略但原因已留痕。
- 没有可续任务或事件不符合条件 → 不产生续接，照常走 `gate()`。

`/intake`（CLI）展示 `recentIntake(12)`：时间、`收下`/`只记`/`丢弃`/`不可用` 标记、`（本会接受）`、Thread、强度与 `reason`；HTTP `GET /intake` 返回当前策略与 `recentIntake(50)`，`POST /intake` 运行时换策略并写回 `config.json`；`IntakeLedger.list(limit)` 与 `find(triggerId)` 供程序查询。

### 3. 幂等：`triggerId` 与决定台账

- `AgentEvent.triggerId` 是**来源系统给的稳定消息 id**（IM `messageId`、邮件 `Message-ID`、webhook delivery id）；`event.id` 由本进程生成，重投会变。`IntakeLedger.claim(triggerId)` 以 Set 去重：首次返回 `true`，之后返回 `false`；空 `triggerId` 直接返回 `true`（不参与去重）。
- `post()` 的 `claim` 位于 `gate()` 与 `mode === "off"` 判定之后、`admit` 之前：被判 `none` 或 `off` 的事件不消耗 `triggerId`；通过这两关的事件即使随后被 `admit` 判 `ignore`，该 `triggerId` 也已被消耗（重投会被当重复）。重复时只记 `decision: "ignore"`、`reason: "重复投递，已处理过"`，不再唤醒模型或派活。
- `ingest()` 在入口先 `claim(triggerId ?? event.id)`；重复时查 `triggerTasks`：找到原任务则记 `decision: "stop"`、`reason: "重复投递，返回已有任务 <id>"` 并**返回原任务**；找不到映射则记 `decision: "ignore"` 后继续走后续建任务路径（这一分支只会出现在同一进程内先前已由别处消耗过 `triggerId` 的边界情形）。随后 `ingest()` 也过 `gate()`：判 `none` 的事件（空文本、静默、未授权 bot、白名单外被拒）记一条 `decision: "ignore"` 的台账后**不建任务、不排队执行**，返回一个未写入任务表的合成 `Task`（`status: "failed"`，`result` 为“未通过准入策略：<原因>”）供调用方说明结果；非 `none` 才登记 `mandate` 并建任务（`inferred` 候选在 `off`/`observe` 下的分流目前只在 `post()` 与 `planAndSubmit()` 强制，见“源码核对边界”第 1 条）。
- `planAndSubmit(text, threadId, opts, origin)` 带来源事件时同样先 `claim(triggerId)`：重复时若 `triggerTasks` 有任务，返回 `{ tasks: [原任务], plan: { goals: [原任务.goal], from: "single" } }`；没有则返回 `{ tasks: [], plan: 单任务 }`；台账记 `stop`/`ignore`。首投在 `submitPlan` 之后把 `triggerId → 第一个任务 id` 记入 `triggerTasks`。没有 `origin` 的 `planAndSubmit` 不做来源幂等。带 `origin` 的首投同样过 `gate()`：判 `none` 记 `ignore`、判 `inferred` 且 `mode` 为 `off`/`observe` 时按 `post()` 口径记 `stop`（`observe` 为 `accept` + `wouldAccept`），随后直接返回 `{ tasks: [], plan: { goals: [], from: "single" } }`，不再拆单建任务。
- `IntakeLedger` 最多保留 **200** 条决定，超出时从最旧开始裁掉；`record()` 自动补 `at`；`list(limit = 20)` 返回最近 limit 条；`find(triggerId)` 从新到旧找最后一条匹配。决定字段：`triggerId`、可选 `threadId`、`strength`、`decision`（`accept`/`stop`/`ignore`/`unavailable`）、`reason`、`at`、可选 `wouldAccept` 与 `ruleIds`。`unavailable` 是类型预留，当前源码未产生。
- 哪些路径写台账：`gate` 判 `none` → `ignore`；`off` → `stop`；重复 → `ignore`/`stop`；`admit` 判 `ignore` → `ignore`；`observe` 推断候选 → `accept` + `wouldAccept`；llm 路径中 `delivered === 0` 的事件才写 `accept`/`stop`；投机启动写 `accept` 并在 `reason` 附草稿 id。**被程序直投给 Worker 的事件（`delivered > 0`）不写准入台账的 `accept` 行**，而是进观测环与下一轮旁路概要；查 `/intake` 时看不到它们属于观测口径，不是漏判。
- 被 `admit` 判 `observe` 的事件（例如自定义 `admit` 返回 `observe`）在 llm 路径返回前会写一条 `decision: "stop"` 的准入台账（`reason` 取 `verdict.reason`）并 `record(event, 0)`；这不是 `observe` 候选的 `accept + wouldAccept`。`program` 形态的 `post()` 分支只 `record(event, 0)` 后返回，不写准入台账。`defaultAdmission` 的 `meta.mute → observe` 分支在当前 `post()` 路径上实际不可达，因为 `gate()` 已先把 mute 判成 `none`。

### 4. Router 两形态与常驻会话

`RouterOptions.mode` 取 `program` 或 `llm`；`Router` 自身缺省 `program`，`DEFAULT_CONFIG.router` 为 `"llm"` 且 CLI/`serve` 传入 `mode: config.router`，因此**默认部署形态是 `llm`**；CLI `/router [llm|program]` 运行时可切。两形态共用同一套 Worker 池、任务表、会话存储、作业管理器与子任务聚合。

| 维度 | `program` | `llm`（默认部署） |
| --- | --- | --- |
| 调度决策 | 程序分发；`submit()` 直接派单，`planAndSubmit()` 走 planner；零模型调用 | 常驻 `RouterSession` 每轮决定直答、派 Worker、追改或查状态 |
| 事件入口 | `post()` 过闸后直接调用 `ingest()`（`ingest` 会等 Worker 跑完，`post` 本身不等待它） | `post()` 过闸后先直通订阅者，再按需 `offer()` 给常驻会话 |
| 任务拆分 | `planAndSubmit()` → `planTasks()` | 不走 planner；由常驻会话决定派一个还是多个 `dispatch_worker`，不同 `threadId` 即并行 |
| 用户可见回复 | Worker 结果经 `emitReply` 输出 | 常驻会话对用户说话（文本输出），Worker 结果以 `callback` 事件回到会话后由它转述 |

`RouterSession` 是懒创建的（`program` 形态下 `post()` 永远不会创建；`setIntake` 等路径可能在需要通知时创建）。它持有自己的消息历史（默认 Thread 名 `router`）、任务表只读/操作接口和以下工具：

- **管理工具（`MANAGEMENT_TOOLS`）**：`dispatch_worker`（目标、可选 `threadId`、`modelTier`；立即返回 `taskId`/`threadId`/`status`，结果以 `callback` 事件回来）、`list_tasks`、`read_task`（含 `mandate` 与 `stage` 视图、同会话兄弟任务）、`list_drafts`、`adopt_draft`、`drop_draft`、`read_message`、`steer_task`、`cancel_task`、`read_events`。
- **本机可用工具（`LOCAL_TOOL_NAMES`，从已注册工具中按名过滤）**：`read_file`、`list_dir`、`run_shell`、`memory_search`、`memory_upsert`、`memory_forget`、`update_memory`、`run_memory`、`schedule_create`、`schedule_list`、`schedule_cancel`、`todo_manage`、`goal_manage`、`quick_log`、`vault_list`、`vault_search`、`vault_read`、`load_skill`。Router 没有 `write_file` / `edit_file`；提示词要求“一句话能办妥的小事（含设提醒、待办、随手记）可自己做，多步、写文件、试错一律派 Worker”，并保留只读与 `run_shell` 能力。`load_skill` 供 Router 在系统提醒列出可用个人技能包且匹配用户意图时读取该技能的标准流程。`run_memory` 是跨 Run 记忆工具（指令/进度/已报告），`ROUTER_PROMPT` 说明用户明确要求“以后都……”时写指令、推进/恢复任务时更新进度、重要汇报后可记录已报告；文件与工具契约见 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md) 与 [ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)。
- **作业工具（`JOB_TOOLS`，传了 `jobs` 时并入）**：`job_output`、`list_jobs`、`stop_job`；Router 的 `run_shell` 是后台作业（细节见 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md)），拒绝明确长时间等待并收窄预算到 30 秒，同样过权限闸门，结束时以 `callback` 事件回到会话。

说话不是一个工具：模型输出文本即 `deps.reply()`（Router 同时把这条回复以 `outgoing: true` 记入消息账本），工具调用即动作，同一轮 assistant 消息可同时含文本与工具调用。每批最多 `routerMaxSteps`（默认 6）轮模型调用；模型异常由 `runBatch` 外层捕获并 `onError`，常驻会话不因此停摆，后续事件照常处理。

**回复与派活事实必须一致（`DISPATCH-01`）。** `runBatch` 每一步先执行模型返回的工具调用（`dispatch_worker` 成功才把真实 task id 记入本轮 `dispatched`），再校验模型文本：若文本引用真实形态 `task_<时间戳>_<随机>` 但不存在于任务表/本轮 `dispatched`，且没有明确说「没找到/不存在」；或本轮没有任何真实派活、同会话也没有活跃任务可指代，却声称已完成派活（如「已派出」「已经在后台查」「已换档重新派了」「任务在跑」），则视为未落地声明，不调用 `deps.reply()`，改为向消息追加 `system` 纠偏提示 `DISPATCH_CLAIM_REPAIR` 要求模型重说；最多修复 2 次，仍受 `routerMaxSteps` 限制。重试用尽仍不落地时，由程序发送 `⚠️ 调度校验…` 诚实提示，不把编造 task id 写入回复或会话落盘；`onTurn().dispatched` 只包含真实创建的任务 id。**边界**：流式增量（`stream_delta`）在拦截前可能短暂展示，但拦截瞬间 `runBatch` 立即向流式订阅方广播空帧（`content`/`reasoning` 均为空），`Router.emitStreamDelta` 收到空帧即删除该会话的 `streamingDrafts` 草稿（空帧仍广播给 SSE 客户端，供其清掉屏幕上已外显的半截假 task id）；最终正式回复与落盘轨迹不含被拦截文本；程序不保证模型一定采纳纠偏，但不会在未派出时向用户声称已派出。

**落盘只留主干，且按会话物理隔离（ADR-0011）。** 一轮结束时 `trunkOnly()` 过滤：丢掉 `system` 与 `tool` 消息；带 `tool_calls` 的 assistant 消息只保留其中的说明文字（没有文字则丢）；空 assistant 回复丢掉。结果按本批所属会话写入独立主干文件：`default` 会话用 `router__default`，其余会话用 `router__<threadId>`（自定义 `threadId` 的嵌入会话沿用自身键）；`router__default` 不存在而历史遗留的单一 `router` 文件存在时，一次性读出迁移（旧文件保留不删、不再更新），其余会话无旧文件可迁、从空主干开始。`Router.deleteSession()`/`renameSession()` 同步调用 `deleteThreadTrunk()`/`renameThreadTrunk()` 物理清除或迁移对应主干；`listSessionSummaries()` 过滤 `router` 与 `router__` 前缀，内部调度主干不出现在 Web/移动端会话侧栏。下一轮从对应主干文件恢复并重新拼系统提示词，系统提示词不入盘；不同会话的主干历史与 `compactHistory` 摘要互不混合。细节靠 `read_task` 按 id 召回。

**积压即批处理，不设时间窗。** `offer(event)` 只把事件压入队列；若当前没有在跑的推理就立即 `drain()`。`loop()` 每轮取队首事件的 Thread，**只合并同一 Thread 的积压事件**为一批（不混批不同会话，避免回复串台）；不同 Thread 的事件留在队列里下一批处理。第一批在空闲时立即开始，不等待凑数；推理期间到达的事件自然积压进下一轮。队列深度 `pendingCount()`、上一批条数 `lastBatchSize`、累计轮数 `turnCount`、是否忙 `busy` 均可观测。`hasQueuedForThread(threadId)` 用于判断某 Thread 是否还有待处理事件。

<a id="event-inbox-contract"></a>

**持久事件收件箱（`EVENT-INBOX-01`）。** [`src/event-inbox.ts`](../../src/event-inbox.ts) 的 `DurableEventInbox` 为 `RouterSession` 提供可选的持久待处理队列；`RouterOptions.eventInbox` 透传到 `RouterSessionDeps.eventInbox`，CLI 与 `serve` 默认在状态目录创建 `router-inbox.json` 并注入。未注入时队列仍是纯内存行为。

- **入队即落盘、按 key 去重。** `offer(event)` 以 `triggerId ?? event.id` 为 key 调用 `enqueue()`：先写为 `pending`（`seq` 递增保证 FIFO），成功后才进入内存队列；同 key 已 `pending` 或 `done` 时返回 `duplicate`，不写盘、不入队、不唤醒模型。收件箱文件是 `{ version: 1, nextSeq, entries: [{ seq, key, event, status, enqueuedAt, doneAt? }] }`，也接受裸数组；权限 0600，同目录临时文件 + `rename` 原子写，失败不动原文件。`pending` 默认上限 5000，到顶时 `enqueue` 明确拒绝（`accepted:false, reason:"pending-limit:5000"`），不悄悄丢弃已有 pending。
- **完成时机。** 批次在回复与会话主干落盘之后才把该批事件标 `done`；`markDone` 幂等、忽略不存在 key，默认只保留最近 500 条 done（按完成时间裁最旧，pending 永不参与裁剪）。`markDone` 落盘失败只经 `onError` 报告，不阻断已生成的回复与会话保存；失败批次（`runBatch` 抛错，如模型异常）不标 done，事件保持 pending。
- **启动重放。** `RouterSession.replayPending()` 把磁盘上仍 pending、且不在当前内存队列/在途批次的 key 按入队顺序放回队列并启动 `drain()`，返回重放条数；已 done 的事件不重放。`Router.resumePendingEvents()` 仅在 `mode === "llm"` 时懒创建常驻会话并重放，`program` 模式返回 0 且 pending 留在磁盘。`serve` 在 HTTP/SSE 服务启动后调用，重放回复能实时广播；CLI 在回调与提示符就绪后、进入输入循环前调用；重放条数大于 0 时打印恢复提示。同进程失败事件不会自动无限重试，只有显式 `replayPending()` 或下一次启动才重试。`Fast Path` 直通给 Worker 的事件不进入该队列，不在此恢复范围；`/retry` 的任务快照语义仍归 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)。
- **损坏与降级。** 文件不存在视为空队列；读失败、非法 JSON 或结构不合法时按空队列启动并设置 `loadWarning`，下一次写入前把坏文件重命名为 `${file}.corrupt`（已有备份则加时间戳/序号后缀，不覆盖旧备份），备份失败则拒绝本次写入；不阻断启动，也不静默覆盖原文件。`enqueue` 落盘抛错时回滚内存新增并抛错，`RouterSession.offer` 报告 `onError` 后 **fail-open** 仍把事件放入内存队列（可用性优先，但该事件没有持久化恢复与去重保障）；limits 拒绝同样 fail-open 并报告。
- **至少一次与边界。** 本机制是 at-least-once：批次在派活/工具调用之后、`markDone` 之前崩溃或 `markDone` 落盘失败，重启可能重放整批，已创建的 Worker 任务或已发生的工具副作用可能重复出现；`done` 记录被裁剪后旧 key 可再次入队；同 key 的并发去重是单进程内存 + 文件检查，不提供跨进程锁或恰好一次。没有跨重启的在跑任务自动续跑、没有批次中间检查点。

延迟审批的审批结果事件也使用该持久队列：`triggerId = approval_<ticketId>`，写盘/`pending`/`done`/重放/有界去重规则同上；`runBatch` 对它走确定性恢复而不是交给模型（见下文“审批结果事件的确定性恢复”）。审批事件恢复属于至少一次恢复边界的一部分，不改变 Inbox 的至少一次与非恰好一次承诺。

<a id="approval-event-contract"></a>

**审批结果事件的确定性恢复。** 延迟审批的审批结果（见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) `DEFER-01`）不是给模型看的内容，而是 `RouterSession` 的确定性状态机输入：

- **事件形状与入口。** `Router` 在 `approvalDecision` 分支构造 `source: "callback"`、`triggerId: "approval_<ticketId>"`、`threadId: originThreadId ?? task.threadId`、`meta: { kind: "approval_decision", ticketId, taskId, decision, closedBy? }` 的事件；`isApprovalDecisionEvent(event)` 判定为 `source === "callback" && meta.kind === "approval_decision"`。`llm` 形态经 `RouterSession.offer()` 入队（注入 `eventInbox` 时先以该 `triggerId` 落盘为 pending）；`program` 形态不创建常驻会话，由 `Router` 直接 `resumeDeferredApproval()`。
- **`runBatch` 处理。** 先把审批事件从模型批次中分离，逐条 `await onApprovalDecision(event)`；Router 注入的处理器只把恢复排进调度器并立即返回（不等待恢复 Run 结束，见下）。**纯审批批次**：不调用模型、不写会话主干、不触发 `onUserExchange`，成功后 `markDone` 并以 `onTurn({ batch, steps: 0, dispatched: [], replied: false })` 收尾；**混合批次**：审批事件确定性处理完后只把普通事件交给模型，批次成功后整批（含审批事件）一起 `markDone`，`onTurn.batch` 仍是整批条数。未配置 `onApprovalDecision` 时 `runBatch` 抛错，批次不标 done、事件留在持久 Inbox 等重放（绝不静默丢掉审批结果）；处理器抛错同样不标 done。审批事件不渲染给模型、不占模型调用、不写会话主干，也不进 `renderBatch` 的模型输入。
- **恢复与崩溃兜底。** `onApprovalDecision` 只负责排程恢复，审批事件完成排程后即可标 done；恢复 Run 在 Router/Worker 池中异步推进，**恢复中的长任务不会堵住 `RouterSession` 的全局事件队列**（`test/deferred-liveness.test.ts` 覆盖）。若恢复完成前崩溃，检查点已持久化为 `decided`（或仍为 pending 且票据仍在），`recoverDeferredApprovals()` 依据持久 Inbox 中 `approval_<ticketId>` 的状态处理：已 done 直接恢复、pending 则 `replayPending()`、否则重新 `offer`；`program` 形态直接恢复。重复 `resolved` 事件幂等，同一任务已有恢复在跑/任务本身在跑或排队时不重复启动；审批事件在 pending 时重启会随 `EVENT-INBOX-01` 的启动重放一起处理。
- **边界。** 审批事件恢复是至少一次恢复流程的一部分：检查点/票据/Inbox 写入失败、崩溃窗口或已执行调用后崩溃，都可能使恢复被跳过、延后或重放 `pendingCalls`；不承诺恰好一次、跨进程锁或真实进程强杀后的恢复。审批票据归属、`checkResolved` 复核、恢复执行与 `blocked` 任务生命周期见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) `DEFER-01` 与 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 3.1；长期取舍见 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)。

`renderBatch(batch)` 把一批事件渲染成一条 user 消息：每条头部为 `【事件 i/N】id=<triggerId 或 event.id> 来源=<source> [会话=...] [回复=...]`，可选信封字段 `发件人=... 信道=... 群=...`（缺字段就不写），若 `meta.taskId` 存在则追加 `任务=<id> 状态=<status>`；正文 `clip(..., 1200)`，超长提示“全文 N 字，需要时用 read_task 取”。单条事件无批处理头；多条时前置“以下 N 条事件在上一次推理期间积压，合并处理：”。`id` 优先用 `triggerId`，这样模型才能拿同一个 id 去 `read_message`；本进程 `event.id` 每次重投都会变，只作为全局观测/旁路概要用。

**现场提醒（`renderReminder`）每批重算**，前缀固定为 `【系统提醒 · 不是用户说的话】`：当前本机时间与星期、触发来源释义（`user` 人说的话、`timer` 定时触发、`callback` 后台作业/任务完成后的回调、`watchdog` 巡检）、定时触发的“不是新需求”说明、群聊“需要你出面就回复，不需要就直接静默”的许可、信道、发件人；每个 Thread 最多列 3 个最近的非隐藏任务（id、状态、目标前 40 字，含 `originThreadId` 归属）；最多 2 个 Thread 各列最近 4 条消息账本记录（带 id 与回复指针，供 `read_message`）。缺失的字段不输出，不填“未知”占位。

**策略段（`renderPolicy`）每批重新取，并拼在系统提示词末尾。** 内容依次为：版本与候选处置 mode；“明确请求不受候选处置限制”；设了 `allowedSenders` 时列出允许发起的人；没有启用的规则时写“没有启用任何准入规则：除了明确请求，不要自己判断某条消息值得动手”，有规则时逐条列出 `- 名称（id）：instruction`；`observe` 与 `off` 各有专门约束说明（候选不会真的派活、只要说明本会怎么处理 / 候选一律不动手）。它每轮调 `deps.policy()` 现取，`setIntake()` 改配置后下一轮生效，无需重启；`ROUTER_PROMPT` 文本本身不变。

**直通订阅但不隐身。** `runTaskExclusive()` 在 llm 形态为当前 Thread 建订阅（`ensureThreadSubscription`，id 为 `sub_<threadId>`；若已有则复用），`maybeConvergeThread()` 在该 Thread 没有活跃任务时退订并清工作记忆。`EventBus.subscriptionsFor(threadId)` 返回所有绑定该 Thread 或未绑定 Thread 的订阅（多对多：一个 Thread 可被多个订阅者关心，一个订阅也可关心多个 Thread）。`Router.deliverToSubscribers(event)` 逐个调用 `deliver` 并分别捕错，返回订阅数；订阅回调把事件文本作为同一 Thread 的新任务 `submit()`，沿用该 Thread 最近任务的 `taskOpts`，没有则用 `agentDefaults`。Router 的直通路径不调用 `EventBus.dispatch()` 的两级过滤器（`dispatch` 由测试与其他调用方使用）。

`EventBus` 订阅生效期间，`post()` 对 `delivered > 0` 的事件不唤醒常驻会话，但 `record(event, delivered)` 把事件写入 `observed` 观测环（最多 200 条，字段含 `id/source/text/threadId/at/deliveredTo`）；若常驻会话尚未创建则先攒在 `pendingBypassed`，创建时转交 `noteBypassed()`；会话侧的 `bypassed` 列表同样上限 200。下一轮 `renderIncoming()` 在事件原文后附加 `【另有 N 条事件已由程序直通给正在跑的 Worker，你没有参与判断，以下是概要；要原文用 read_events 取】`，最多列 20 条（id、会话、来源、投给 N 个 Worker、文本前 60 字），更多时提示用 `read_events`。`read_events` 返回最近 `deliveredTo > 0` 的观测事件（`limit` 1–100，默认 20，可按 `threadId` 过滤），每条附 `投给=N` 与截到 600 字的正文；`recentEvents` 只暴露“已直通”的事件，普通进入 Router 的事件不在其中。

### 5. 任务创建、活跃会话上限与拆单

`submit(text, threadId, opts)` 建任务、记录下发参数、`emitThinking`、`pump()` 后立即返回 `Task`；`createTask` 生成 `task_<时间戳>_<随机>`，状态 `queued`，写入内存任务表、初始化该 Thread 的历史与 `persist()`。`/tasks`、`GET /tasks` 与 `read_task` 属于可观测面；内部任务表包含隐藏子任务。

**`maxActiveThreads` 是注意力上限，不是性能限制。** 默认 5；CLI 显式设为 6；`serve` 未覆盖时使用默认 5。`countActiveThreads()` 统计有 `running`/`queued` 非子任务（`groupId` 为空）的 distinct `threadId`；`createTask` 对非子任务、且当前线程没有活跃任务的新任务，若活跃会话数已达上限则抛出 `活跃会话已达上限 N，请先收敛部分任务`。子任务（带 `groupId`）不占名额也不受此检查；同一 Thread 的后续任务不重复计数。

**拆单只发生在 `program` 形态的 `planAndSubmit()`（以及直接调用 `plan()`/`submitPlan()` 的调用方）；`llm` 形态不使用 planner。** `planTasks(text, { mode, llm, notes })` 按 `plannerMode`（默认 `heuristic`，可由 `config.planner` 或 `/planner` 改）工作：

| `mode` | 行为 |
| --- | --- |
| `off` | 恒为单任务 `{ goals: [text], from: "single" }` |
| `heuristic` | 只用 `heuristicSplit()`；拆不出则单任务；绝不调用模型 |
| `llm` | `heuristicSplit()` 能明确拆开时直接采用（`from: "heuristic"`，不再花钱）；否则调一次 `llmSplit()`，失败/不合法/被独立性检查拒绝则回退单任务；成功则 `from: "llm"` |

硬约束（`heuristicSplit` 与 `llmSplit` 共用 `acceptable()` 的核心思想）：

- **顺序表达不拆**：`looksSequential()` 命中 `然后`、`接着`，或匹配 `先[\s\S]{2,40}?再` → 一律单任务。后一件事依赖前一件产物时拆给两个 Worker 会让后者重做前者。
- **依赖指代不拆**：切分后除第一段外，任一段包含 `上述`、`上面`、`刚才`、`之前`、`结果` → 拒绝拆分（`llmSplit` 同样过这一关）。
- **过短误拆不拆**：启发式每段去掉空白与中英文标点后至少 `MIN_SEGMENT = 4` 个实字；模型给的短句更可信，`llmSplit` 把下限放宽到 2。
- **并列标记**：`另外`、`还有就是`、`还有一件事`、`顺便`、`再帮我`、`同时帮我`、`第二件事`、`最后帮我`；启发式仅在句首或 `，,。；;\n` 之后的标记处切，最多切成 `MAX_TASKS = 4` 段。切完清掉每段开头的标记前缀；不满足 `acceptable()` 就返回 `null`，由上层当单任务处理。
- **模型规划也会过度拆分**：`llmSplit()` 只接受含 `tasks` 数组的 JSON（允许被解释文字包围，取第一个 `{...}` 匹配）；过滤空项、截断到 4 条，再过 `acceptable(tasks, 2)`；任何异常、非法 JSON、非数组都返回 `null`。`llm` 模式不会因模型失败而丢需求。

`submitPlan(plan, sourceText, threadId, opts)`：单任务走 `submit()`；多任务创建 `TaskGroup`，每个子任务用独立 Thread `${threadId}·${i+1}`、标 `hidden: true`、带 `groupId` 与 `goalIndex`，然后 `pump()`。子任务不落会话文件（`sessions.save` 跳过 hidden），也不进 `/tasks` 的可见列表；它们各自的结果不单独通知常驻会话。全部子任务结束后 `settleGroup()` 按目标顺序聚合为 `1. 目标\n   结果`（多于一个目标时；单目标无编号），把原 `sourceText` 与聚合结果分别作为 user/assistant 追加进父会话历史并 `sessions.save(parent)`，再合成一个 `id: "task_agg_<groupId>"`、状态 `done` 的聚合任务 `emit` 并 `notifyRouter`，最后把子任务标为 `done` 并删除任务组。若子任务失败，`result` 为空串/错误文本仍参与聚合；没有“整组回滚”。

### 6. 同会话串行与唯一执行入口

`Router` 的串行保证**不在 `pump()` 的 if 判断里，而在唯一执行入口 `runTask()`**。`pump()` 只负责把 `queued` 任务派给空闲 Worker：每次先 `reapBackground()` 与 `expireDrafts()`，再遍历任务，跳过 `threadBusy` 的 Thread；找到空闲 Worker 就调用 `void runTask(task, taskOpts, worker)`，找不到空闲 Worker 就返回等待下次 `pump()`。`runTask()` 是 `post`/`ingest`/`pump`/`submit` 等所有路径公开或内部共同经过的入口：

1. 取该 Thread 当前队尾 promise `prev = threadChain.get(threadId)`；若存在，先把任务状态改回 `queued` 并 `emit`。
2. 构造 `run = (prev ?? Promise.resolve()).then(() => runTaskExclusive(task, opts, preset))`。
3. **先把 `threadChain` 的队尾换成 `run` 的结算 promise，再 `await run`**。顺序不能反：若先取同一个队尾再各自 `await`，同时到达的多个调用会一起放行，串行退化成并发。
4. 结束时仅在 `threadChain.get(threadId)` 仍指向自己这一格时删除，避免误删后来者已经写入的新队尾。

`runTaskExclusive()` 重新挑选 Worker：`preset` 只在仍未忙时有效，否则找第一个空闲 Worker；**抢不到 Worker 时把任务退回 `queued` 并 `emit` 一次**，不是悄悄挂着。拿到 Worker 后占住 `workerBusy` 与 `threadBusy`、建立订阅、置 `running`、`emit`，再依次做上下文压缩、登记 `AbortController`/`GuidanceQueue`/留痕、组装 `RunOptions`（含 `jobs`、`guidance`、`ownerId`、`scope`，恢复时含 `resume`）、执行 `worker.run()`；成功则把 `goal` 与 `result` 追加到该 Thread 历史并在非 hidden 时 `sessions.save`；失败则 `status = "failed"` 且 `result` 为错误文本；延迟审批的 `DeferredToolCallError` 由 Router 保存检查点、置 `blocked` 并跳过本次作业交接/聚合/通知（见 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 3.1）；`finally` 释放 `workerBusy`/`threadBusy`、清理控制器与参数、`emit`、`handOffJobs`、`maybeConvergeThread`、按情况 `settleGroup`/草稿回调/`notifyRouter`，最后 `pump()` 拉下一个。

**Worker 上下文注入。** `llm` 形态且非恢复、非投机草稿的任务，组装 `notes` 时除记忆摘要外还追加一条来源会话近期对话背景（`buildOriginConversationNote`）：取 `originThreadId ?? threadId` 对应 UI 会话 transcript 最近最多 6 条 `user`/`assistant` 消息，过滤空文本、逐条压平空白并截断到 200 字、总长不超过 1,200 字，前缀固定标注「仅供参考上下文，具体执行目标以当前 user 指令为准」。用户常在派活前几轮先交代约束（预算、地点、口味），只带一句 `goal` 会把这些约束丢给 Worker 外；该注入让 Worker 的 `system` 上下文直接看到前序问答。**红线**：恢复延迟审批（`resume` 为真）时严禁重拼或追加 `notes`、不触碰检查点 `messages`（恢复上下文以检查点为准，见 [ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md)）；投机草稿任务也不注入（只读试做不借来源背景）。

由此得到：**同一 Thread 的任意两次执行区间不相交且按到达顺序开始；不同 Thread 之间可以并行，并发上限是 Worker 池大小**。`pump()` 在派发前看到忙碌 Thread 会跳过，但即使跳过判断失效，`runTask` 的 promise 链仍会兜住；任何新入口都必须经过 `runTask` 或尊重该链。该机制由历史事故催生：见 [INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) 与 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)（历史证据，非本轮执行）。

**延迟审批下的串行扩展（细节见 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 3.1）。** `blocked` 任务已结束本轮 Run、不在 `threadBusy` 中，因此 Router 另以 `deferredThreads`（threadId → ticketId）与 `resumingThreads`/`resumingTasks` 保护同会话串行：`pump()` 在 `threadBusy` 之外还跳过仍在等审批/正在恢复的会话，仅对 `resumingTasks.has(task.id)` 的恢复任务放行；同会话后续任务与 Fast Path 新事件保持 `queued`，直到恢复 Run 结束、再次 `blocked` 或被取消。`hasActiveTask`、`hasActiveTaskForUiThread`、`countActiveThreads`、`listThreads`、`isBusy()` 均把 `blocked` 计入活跃；`steerTask()` 允许对 `blocked` 任务排后续任务（同一 Thread 排队）；`abortTask()` 对 `blocked` 或“已决定恢复但仍在 `queued`”的任务走 `cancelBlockedTask()`，清检查点/标记并撤销票据，迟到审批不恢复。不同会话仍按 Worker 池容量并行；恢复任务由 `resumeDeferredApproval()` 置 `queued` 后仍经 `runTask` 唯一入口启动，共用同一 promise 链，没有旁路入口。

排队延迟线性增长是正确表现：同一会话本就该按序排队，不能为降低首字延迟破坏历史一致性；不同会话不被一条慢会话堵住，靠的是 Worker 池。`runTask` 的 `preset` 重新挑选还保证“排队期间名额被别人拿走”时不会双开同一个 Worker。

### 7. 投机执行：候选先做草稿，确认才算数

`DraftStore` 是独立于任务表的草稿区：

- `open({ threadId, goal, taskId, ruleIds })` 生成 `draft_<序号>`，状态 `running`；`ready(id, result)` 只在 `running` 时置 `ready`、保存 `result` 与 `readyAt`；`fail(id)` 直接删除（失败不留空壳）；`adopt(id)` 只接受 `ready`，改为 `adopted` 并**从草稿区删除**（结果转入正式结果）；`drop(id)` 标记 `dropped` 并删除；`get`/`byTask`/`list`（按 `at` 升序）/`renderDraft`（`等确认`/`在跑`）供面板与工具使用。
- 常量：`DRAFT_TTL_MS = 2h`；`DEFAULT_DRAFT_LIMIT = 20`。`expire(now)` 以 `readyAt ?? at` 为起点，超期即标 `dropped` 并删除；`open()` 后超过上限时 `evict()` 丢最老的（按 `list()` 顺序）。
- `renderDraft()` 输出 `draft_N [等确认|在跑] 目标前 48 字`；当前仓库中它只被测试直接调用，CLI `/drafts` 自行格式化输出，草稿回调也不使用它。

Router 侧触发路径（**只在 `post()` 的 `llm` 路径**）：准入结果必须是 `inferred` 且 `intake.mode === "auto"`，且 `verdict.ruleIds` 中存在 `speculative === true` 的规则；命中后不唤醒常驻会话，直接 `speculate()`：

- 创建 `hidden: true`、`speculative: true` 的任务，目标为 `先自己判断并做一遍：<event.text>`；`DraftStore.open()`；任务 `mandate` 写为 `strength: "inferred"`、`via: "speculative"`、带 `ruleIds`、当前 `mode`/`policyVersion`；`taskOpts` 写入投机专用参数（`speculativeRunOpts()`）：`agentDefaults.registry` 存在时构造只含 `SPECULATIVE_READONLY_TOOLS` 白名单（`read_file`/`list_dir`/`memory_search`/`vault_list`/`vault_search`/`vault_read`/`load_skill`/`web_search`/`web_fetch`）的 `ToolRegistry`，`agentDefaults.permissions` 存在时构造审批回调被强制换成「立即拒绝」的权限包装（策略判定与原实例一致，任何 ask 级工具立即按拒绝返回，不弹窗、不产生 deferred 票据），两者都缺省时保持空对象（纯文本 Worker 路径不变）；`pump()` 后返回；准入台账记 `decision: "accept"`，`reason` 末尾附“已投机执行（草稿 `draft_N`）”。
- 只有带 `match` 的规则才会出现在 `verdict.ruleIds`，所以只写 `instruction` 的规则即使标了 `speculative: true` 也不会触发投机。`explicit` 请求不会触发投机；`observe`/`off` 不触发；`program` 形态不触发。
- 草稿任务收尾：成功 → `drafts.ready(draftId, result)`，并向常驻会话投一条 `callback`：“我已经先做了一遍（草稿 `draft_N`）……这份结果还没被你确认，所以不算数。要采用就说一声，我把它转正；不要就丢掉。”失败 → `drafts.fail()`，无回调；`hidden` 任务不触发 `notifyRouter`（改由草稿回调代表）；投机任务的用户目标与结果**不写入会话历史**（内存与磁盘都不落），等 `adoptDraft` 转正时才补写并 `sessions.save`。
- `adoptDraft(id)`：只有 `ready` 可采用；仍在跑返回“还在跑，等它出来再说”，不存在返回“没有草稿（可能已过期或已处理）”；成功后把任务 `hidden` 置 `false`、`speculative` 置 `false`，把草稿期间被隔离的问答（user 目标 + assistant 结果）补写进该 Thread 历史并 `sessions.save`，`emit` 并 `notifyRouter(task)`，从这一刻起它作为正式任务结果呈现。`dropDraft(id)`：若草稿仍在跑，先 `abortTask(taskId)`，再从草稿区移除；不存在返回失败。`expireDrafts()` 在每次 `pump()` 开头调用，`drafts.expire()` 移除超期记录后直接查任务表：关联任务处于 `running`/`queued`/`blocked` 时 `abortTask`（理由“投机草稿超期丢弃”）。`DraftStore` 容量淘汰（超过 20 份挤出最老）经 `onEvict` 回调同样中止仍在跑的关联任务（理由“投机草稿超出上限被淘汰”）。
- 任务完成后草稿区只保留 `ready` 记录（最多 20 份）；`/drafts`、`/adopt`、`/drop`（CLI）与 `list_drafts`/`adopt_draft`/`drop_draft`（常驻会话工具）操作同一份草稿区。草稿任务因 `hidden: true` 不进 `/tasks` 的可见任务列表，但它仍是任务表中的真实任务，会参与 `countActiveThreads()` 的活跃会话统计。

**设计红线与程序强制（“没被采用的活不许产生副作用”）**：该约束由程序强制而非靠规则作者自觉。① `speculate()` 下发的注册表只含 `SPECULATIVE_READONLY_TOOLS` 白名单内的只读工具，`write_file`/`edit_file`/`run_shell` 等对草稿任务是「未知工具」；② 权限包装把审批回调强制换成「立即拒绝」，任何 ask 级工具立即按拒绝返回，不弹窗、不产生 deferred 票据；③ 成功收尾不再把目标/结果写入会话历史（内存与磁盘都不留），`adoptDraft` 转正时才补写并落盘；④ `expireDrafts()` 与容量淘汰（`onEvict`）都会中止仍在跑的关联任务。残余边界：白名单与权限包装只在 `agentDefaults` 挂了 `registry`/`permissions` 时生效，未挂工具的纯文本 Worker 路径本就无工具可用；白名单收窄的是工具面，模型文本本身（如编造已完成的声明）仍由 DISPATCH-01 等既有护栏约束。

## 失败、并发与恢复语义

- **模型异常不拖垮调度。** `RouterSession.runBatch` 的异常由 `loop()` 捕获并回调 `onError`，后续队列继续处理；审批事件处理器未配置或抛错时批次不标 done、事件留在持久 Inbox 等重放；planner 的 `llmSplit` 异常/非法输出一律回退单任务；`setIntake` 坏规则抛错且旧策略保留。`program` 形态中 `post()` 触发的 `ingest()` 错误被 `void ...catch(() => {})` 吞掉，调用方看不到异步失败；需要同步结果请用 `ingest()`/`ask()` 或观察任务状态。
- **审批事件成功才完成。** `llm` 形态审批结果事件经 `offer()` 进入持久 Inbox（`approval_<ticketId>`），由 `runBatch` 确定性处理；纯审批批次不调模型、不写主干，混合批次只把普通事件交给模型，成功后才整批 `markDone`。处理器未配置/抛错时保持 pending；事件已完成但恢复在崩溃窗口未完成时，由 `recoverDeferredApprovals()` 根据 `decided` 检查点与 Inbox 状态恢复。审批事件恢复不影响准入台账/草稿等内存状态的重启清空边界。
- **并发与队列。** 同 Thread 串行由 `runTask` 的 promise 链保证并保持到达顺序；跨 Thread 并发受 Worker 数限制；拆单子任务各占独立 Thread，可并行，但聚合要等全部子任务收尾。`pump()` 与 `runTaskExclusive` 的 `preset` 复查保证不双开同一 Worker；`workerBusy`/`threadBusy` 的释放与下一次 `pump()` 在 `finally` 中完成。延迟审批下，`blocked` 任务不占 Worker/`threadBusy`，但计入 `hasActiveTask`/`countActiveThreads`/`listThreads`/`isBusy()` 等活跃统计，并通过 `deferredThreads`/`resumingThreads` 让同会话的排队任务与 Fast Path 事件继续等待；恢复任务经 `resumeDeferredApproval()` 置 `queued` 后仍走 `runTask` 唯一入口，`resumingTasks` 只放行恢复任务自身（细节见 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 3.1）。`maxActiveThreads` 只限制新 Thread，不限制已有 Thread 的排队任务；超过时创建抛出固定错误，`dispatch_worker` 路径会把它作为工具错误返回给常驻会话。
- **路由卡住会波及所有非直通事件。** 只有一个常驻 `RouterSession`；其模型调用或本地工具慢时，新事件先积压在队列（`pendingCount` 可见），已订阅 Thread 的事件仍可直通。`run_shell` 已拒绝明确的长时间等待并限制 30 秒预算；`serve` 下 Worker 的延迟审批不再占住 Worker，审批事件只做排程、不等待恢复 Run（恢复中的长任务也不堵 `RouterSession`），但 CLI 交互审批仍会阻塞当前 Worker，模型响应慢、MCP/工具慢仍可能让队列变长；没有请求超时或优先级抢占。[SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 描述 Router 侧工具约束。
- **进程重启部分恢复。** 注入 `DurableEventInbox` 时，RouterSession 的 pending 事件（含 `approval_<ticketId>` 审批结果事件）可从磁盘重放，done 保留期内同一 key 的重投被忽略；`program` 形态的 pending 留在磁盘但不会被消费。延迟审批的 pending/decided 检查点与 pending 票据分别由 `deferred.json`/`approvals.json` 持久化，启动时由 `recoverDeferredApprovals()` 重建 `blocked` 任务、恢复已决定记录或按孤儿/离线过期失败关闭（`approvals.json` 中 pending 票据仍可决定；restored 票据不重发 SSE `approval_requested`，只经 `/sync` 与 `GET /approvals` 可见）；`deferredThreads`/`resumingThreads`/`recoveryWaiters`/`earlyApprovalResolutions` 是内存态、由启动恢复重建或自然清空。其余状态——决定台账、`triggerTasks`、`accepted` Set、草稿区、消息账本、观测环、`inFlightKeys` 与在跑任务——仍在内存，进程重启后清空；同一 `triggerId` 若未进入事件收件箱（如被准入丢弃或仅直通 Worker 的事件）不在跨重启去重范围，`done` 记录被裁剪后也会重新接受。`tasks.json` 的 `interrupted` 与 `/retry` 只处理任务快照层面（见 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)），不是本规格的恢复保证；延迟审批恢复为至少一次，不保证不重复副作用；`JobManager` 作业表不落盘，跨重启的 `myJobs` 结果无法补投。重放与恢复均不保证恰好一次。
- **台账/账本有界。** `IntakeLedger` 200 条后丢最旧；`Inbox` 默认 500 条，被挤出的 id 记入有界 `evicted` 集合，`chain()` 遇到被挤出或不存在时返回 `gap: { at, why }`；`read_message` 把缺口转成 `chainStopsAt` 并在消息本身不可取时区分“已被挤出账本”与“账本里没有”。`observed`/`bypassed` 各 200 条，超出丢最旧。这些是有界内存观测，不是持久审计；持久审计/日志不在本规格。
- **子任务失败/取消。** 子任务与普通任务同样走 `runTaskExclusive`；失败会照常进入 `settleGroup` 聚合（空结果或错误文本），没有重试；CLI 没有针对隐藏子任务的可见取消/纠偏入口（`/cancel`、`/steer` 只列运行中的非隐藏任务；常驻会话若知道任务 id 仍可 `cancel_task`/`steer_task`）。`settleGroup` 后子任务记录仍留在 `tasks` Map 中（状态置 `done`），聚合任务 `task_agg_*` 也在任务表；`/tasks` 过滤 hidden。
- **草稿失败/取消路径。** 失败任务 `drafts.fail()` 删除草稿；`dropDraft()` 对 running 草稿调用 `abortTask()` 生效；`expireDrafts()`（满 2 小时）与 `evict()`（超过 20 份）移除草稿记录时都会直接查任务表，对仍处于 `running`/`queued`/`blocked` 的关联任务调用 `abortTask()`（理由分别为“投机草稿超期丢弃”“投机草稿超出上限被淘汰”）；被淘汰/过期后任务若仍完成，`drafts.ready()` 找不到草稿，结果不进入草稿区，任务以 hidden 收尾。`adoptDraft()`/`dropDraft()` 对已移除草稿返回“没有草稿”，不会误转正。

### 源码核对边界（与迁移前 docs 的差异）

迁移前 `docs/IMPLEMENTATION.md`、`docs/ALIGNMENT.md`、`docs/ROADMAP.md` 中的若干断言与当前源码不一致；现行契约以上文与以下事实为准，旧文档仅作历史背景：

1. **`none` 拒绝在三个入口均强制；`off`/`observe` 分流仍只在 `post()` 与 `planAndSubmit()` 强制。** `gate()` 的 `none` 返回、`mode` 的 `off`/`observe` 分流、`speculative` 分支都在 `Router.post()` 内；`planAndSubmit(origin)` 对 `none` 与 `inferred` 且非 `auto` 的候选直接返回空计划不建单（见第 3 节）；`ingest()` 对 `none` 返回合成失败态 `Task`、不建任务，但 **`ingest()` 仍不分流 `inferred` 候选**（`off`/`observe` 下经 `ingest()` 直接提交的候选会照常执行）。`serve` 在 `llm` 形态走 `post()`，在 `program` 形态直接 `planAndSubmit()`；因此默认 `llm` 部署下 CLI/HTTP 都经过闸，`program` 形态的 HTTP 入口对 `none`/非 `auto` 候选也被拦截，只有直接调用 `ingest()` 提交推断候选仍是观察/关闭模式的旁路。要严格观察候选，必须使用 `llm` 形态的 `post()` 或带 `origin` 的 `planAndSubmit()`。
2. **策略配置面已接入默认运行时，未配置时保持 `DEFAULT_INTAKE`。** `config.json` 的可选 `intake` 字段经 `IntakePolicySchema`（zod 严格模式）与 `validateRules()` 双重校验，CLI/`serve` 构造 Router 时传入 `intake: config.intake`；HTTP `GET /intake` 查询策略与近期判定、`POST /intake` 经 `setIntake()` 校验生效后写回 `config.json`（坏规则/坏结构 400 不生效）。`loadConfig()` 对缺失或非法的 `intake` 一律回退 `undefined`（即 `DEFAULT_INTAKE`），单机无感开箱体验零变化；纯 `instruction` 规则仍靠模型自评，配置面不改变该边界。
3. **`instruction` 型规则仍靠模型自评。** 机械判据只覆盖写了 `match` 的规则；没有机械规则时 `inferred` 候选直接进入常驻会话，由 `renderPolicy()` 的说明引导判断。`validateRules()` 只挡四类坏规则，不等于验证规则能正确表达意图，也不保证模型遵守。
4. **“只读投机”由程序强制，但以下发参数为界。** `speculate()` 经 `speculativeRunOpts()` 用只读白名单 `ToolRegistry` 与「ask 立即拒绝」权限包装覆盖 `agentDefaults`；未挂 `registry`/`permissions` 时保持空参数（纯文本 Worker 路径不变）。投机任务成功收尾不写会话历史（内存与磁盘），`adoptDraft` 转正时补写并落盘。详见第 7 节。
5. **草稿 TTL/淘汰会中止关联任务**：`expireDrafts()` 与 `onEvict` 直接查任务表，对 `running`/`queued`/`blocked` 任务调用 `abortTask()`；只有 RouterSession 待处理队列在注入 `eventInbox` 后跨重启恢复（至少一次、有界去重），准入台账、草稿、消息账本不跨进程重启。
6. **`mandate` 可见面**：只有 `read_task` 与内存任务对象返回；`/tasks` 与 `GET /tasks` 不返回。
7. **`meta.mute`**：`gate()` 判 `none`，`post()` 已把它记入消息账本与准入台账；`defaultAdmission` 的 mute→observe 分支在 `post()` 路径不可达。
8. **`maxActiveThreads` 默认值**：Router 默认 5，CLI 设 6，`serve` 使用默认 5；迁移前旧文档常以单一“默认 5（CLI 6）”概括，实际以各入口构造参数为准。
9. **归档/会话同步等入口副作用已移到准入之后**：`post()` 对 `source === "user"` 非空消息的归档会话自动恢复、`transcripts` 写入与 `emitThinking(true)` 现在位于 `none`/`off`/重复投递/`admit` 判 `ignore`/`observe` 候选五道拦截之后（见第 1 节末段）；被丢弃、重投或仅记录的消息不再产生这些副作用，`observe` 准入与投机草稿不亮思考态。这些副作用只在 `llm` 路径发生：`program` 形态的 `post()` 分支（直接 `ingest()`）不恢复归档、不写 UI 会话、不亮思考态。这属于入口/前端集成边界，不是本文件的调度保证。
10. **审批结果事件不是模型内容**：`source: "callback"` 且 `meta.kind: "approval_decision"` 的事件只走 `onApprovalDecision` 确定性恢复；纯审批批次不调用模型、不写会话主干、不触发 `onUserExchange`，混合批次只把普通事件交给模型；审批事件不写进 `renderBatch` 的模型输入。延迟审批的票据/检查点/权限复核与 `blocked` 任务生命周期以 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md) `DEFER-01` 与 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 3.1 为准；`Router` 的处理器只排程恢复、不等待恢复 Run，恢复中的长任务不阻塞 `RouterSession`。

## 实现、验收映射与差距

<a id="serial-contract"></a>

### 核心护栏稳定条款与回归映射

以下条款 ID 在本规格内保持稳定；提交说明与评审可引用 `SPEC-0001/SERIAL-01`。普通修复沿用原 ID，改变要求须说明变化与兼容影响；测试文件存在不代替实际执行证据。

| 条款 ID | 条件与可观察结果（有效契约） | 实现入口 | 测试定位与实现 / 验证差距 |
| --- | --- | --- | --- |
| **INTAKE-01** | `gate()` 纯函数前置判出 `explicit`/`inferred`/`none`；存在启用机械规则时未命中候选必须降为 `none`；`validateRules()` 在 `setIntake()` 生效前拒收坏正则、空 `match`、全空关键词与缺失/重复 `id`。 | [`src/intake.ts`](../../src/intake.ts) 的 `gate`、`matchRules`、`validateRules`；[`src/router.ts`](../../src/router.ts) 的 `post`、`setIntake` | [`test/intake.test.ts`](../../test/intake.test.ts)：`配了机械判据却一条不命中 → 直接过滤，并说明是判据没过`、`setIntake 遇到写错的规则直接拒绝，不落一个静默失效的策略`。**实现差距**：`none` 拒绝已在 `post()`/`ingest()`/`planAndSubmit()` 三个入口强制；`off`/`observe` 分流在 `post()` 与 `planAndSubmit()` 强制，直接 `ingest()` 提交推断候选仍是旁路（见“源码核对边界”第 1 条）；纯 `instruction` 规则仍靠模型自评。 |
| **INTAKE-02** | 携带稳定 `triggerId` 的来源消息在单进程内只处理一次；重投不得重复唤醒模型或新建重复任务（`post` 记忽略，`ingest`/`planAndSubmit` 返回原任务），决定与原因可由台账回查。 | [`src/intake.ts`](../../src/intake.ts) 的 `IntakeLedger.claim`/`record`/`find`；[`src/router.ts`](../../src/router.ts) 的 `post`、`ingest`、`planAndSubmit` | [`test/intake.test.ts`](../../test/intake.test.ts)：`同一条消息重投两次，只产生一次处理`；[`test/server.test.ts`](../../test/server.test.ts)：`webhook 带上发件人与 messageId：字段归一，重投只算一次`。**验证/实现边界**：准入去重 `Set` 与 200 条台账仅存内存，进程重启后清空；进入 RouterSession 队列的事件另由 `EVENT-INBOX-01` 在 done 保留期内跨重启去重，不含跨实例幂等。 |
| **INTAKE-03** | 放行生成 `Mandate` 快照；策略变更不中止在办任务，只点名失效项；已完成任务仅允许非 bot 人话在非 `stoppedByPerson` 且通过当前策略 `revalidate()` 时续接（`findResumable`）。`stoppedByPerson` 只由人叫停置位：`abortTask()` 的 `byPerson` 缺省 `true`，Watchdog 硬阈值/判官 `abort`、草稿淘汰/超期等系统中止显式传 `false`（见 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md)），故系统中止任务按失败处理、仍可被人话续接。 | [`src/intake.ts`](../../src/intake.ts) 的 `policyVersion`、`revalidate`；[`src/router.ts`](../../src/router.ts) 的 `recordMandate`、`setIntake`、`findResumable` | [`test/intake.test.ts`](../../test/intake.test.ts)：`人移出名单后，旧凭据不再成立`、`bot 补话不唤醒已结束的任务`、`本人叫停过的任务不会被后一句话自己复活`、`换策略后版本变化，并点名受影响的在办任务`；[`test/watchdog.test.ts`](../../test/watchdog.test.ts)：`系统中止不算人为叫停`。**实现差距**：`Mandate` 当前仅在 `read_task` 与内存对象可见，CLI `/tasks` 与 HTTP `GET /tasks` 未输出。 |
| **SERIAL-01** | 同一 `threadId` 的所有任务必须经唯一执行入口 `runTask` 按到达顺序串行执行（先替换 `threadChain` 队尾再等待），任意两次执行区间不得重叠，不得并发读-改-写覆盖会话历史。等待审批的 `blocked` 任务不占 Worker 但保持同会话串行：同会话后续任务与 Fast Path 事件排队，直到恢复完成的 Run 结束（或再次 `blocked`/取消）；恢复任务仍经 `runTask` 启动。 | [`src/router.ts`](../../src/router.ts) 的 `runTask`、`runTaskExclusive`、`threadChain`、`deferredThreads`、`resumingThreads`、`pump` | [`test/serial.test.ts`](../../test/serial.test.ts)：`8 条连发：全部跑完、按序、两两不重叠`；[`test/deferred-approval.test.ts`](../../test/deferred-approval.test.ts)：`blocked 时 steer/同线程任务只排队不并发，其它会话照常跑；恢复完成后按序执行且不重叠`；[`scripts/batch-probe.mjs`](../../scripts/batch-probe.mjs) 场景 A。**验证边界**：假模型进程内时间线断言，不含跨进程/多实例锁；延迟审批场景为临时目录 + 假 LLM + 注入短超时；历史缺陷闭环见 [INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)。 |
| **SERIAL-02** | 不同 `threadId` 在 Worker 池容量内并行；排队期间预设 Worker 被占用时重新选空闲 Worker，抢不到则退回 `queued` 并 `emit`，不得双开同一 Worker。等待审批/恢复中的会话不阻塞其它会话使用空闲 Worker；恢复中的长任务不阻塞 `RouterSession` 处理其它会话事件。 | [`src/router.ts`](../../src/router.ts) 的 `pump`、`runTaskExclusive`、`workerBusy`、`threadBusy`、`resumeDeferredApproval`；[`src/router-session.ts`](../../src/router-session.ts) 的 `onApprovalDecision` | [`test/serial.test.ts`](../../test/serial.test.ts)：`不同会话并行，同一会话串行；并发峰值正好是 Worker 数`、`排队期间预设 Worker 被抢走时，重新挑空闲的，不双开`；[`test/deferred-approval.test.ts`](../../test/deferred-approval.test.ts)：`ask 级 write_file 触发后任务变 blocked、Worker 空闲给其它会话；原文件未写入，票据带 taskId/threadId`；[`test/deferred-liveness.test.ts`](../../test/deferred-liveness.test.ts)：`审批事件完成排程后即释放 RouterSession；恢复中的长任务运行期间仍能处理其它会话事件`；[`scripts/batch-probe.mjs`](../../scripts/batch-probe.mjs) 场景 B/C。**验证边界**：单进程内存调度与假模型延迟，不证明真实慢响应模型下的端到端吞吐；延迟审批/恢复以假 LLM、临时目录与回环 HTTP 验证。 |
| **DRAFT-01** | 投机候选结果必须先隔离在 `DraftStore`，未 `adopt` 前不作为正式任务结果通知用户、不进可见任务面板、不进会话历史（内存与磁盘），且不应对外部环境留下未授权副作用：只读工具白名单收窄工具面，ask 级工具立即拒绝；`drop`、超期与容量淘汰中止运行中任务。 | [`src/speculative.ts`](../../src/speculative.ts) 的 `DraftStore`；[`src/router.ts`](../../src/router.ts) 的 `speculate`、`speculativeRunOpts`、`adoptDraft`、`dropDraft`、`expireDrafts` | [`test/speculative.test.ts`](../../test/speculative.test.ts)：`结果就绪后进暂存，任务表里看不见`、`采用才转正：从这一刻起它是一件真发生过的事`、`丢掉：草稿消失，还在跑的连任务一起停`、`超期清理：还在后台跑的慢任务被立即中止`、`只读白名单与无交互拒绝：写工具是未知工具，ask 级立即拒绝不留票据`、`未采用的草稿不进会话历史；采用后才补写并落盘`。**实现边界**（不降低目标要求）：白名单与权限包装仅在 `agentDefaults` 挂有 `registry`/`permissions` 时生效（未挂工具的纯文本 Worker 无工具可用）；验证为离线假模型 + 临时目录，真实模型下工具面收窄的对抗性未验收。 |
| **DISPATCH-01** | 模型文本声称已派活必须与程序事实一致：没有真实 `dispatch_worker` 落地且无可指代活跃任务时，不得向用户声称已派出；引用真实形态但不存在的 task id 不得当作事实输出。未落地声明必须被拦截并触发有限次纠偏重说，重试用尽由程序发出诚实校验提示，不写入回复/会话落盘。 | [`src/router-session.ts`](../../src/router-session.ts) 的 `claimsUnlandedDispatch`、`runBatch`、`DISPATCH_CLAIM_REPAIR` | [`test/router-session.test.ts`](../../test/router-session.test.ts)：`识别两类真实失败文本：编造 taskId、没调工具却称已换档重派`、`真派发、将来意愿、否定与疑问都不误伤`、`模型声称已派活却没调工具：拦截不实回复，纠偏后真正派出`、`反复只说不派：重试用尽后给出诚实提示，不把编造的任务号交给用户`。**验证边界**：假模型脚本验证程序护栏；真实模型是否采纳纠偏不在单测保证内（程序兜底）；流式草稿在拦截前可能短暂外显，但拦截瞬间即向订阅方广播空帧清除（Router 侧同步删除 `streamingDrafts`）。 |
| **EVENT-INBOX-01** | 注入 `eventInbox` 时，进入 RouterSession 的事件先按 `triggerId ?? event.id` 幂等写入持久 pending，批次成功结束才标 done；同 key 已 pending/done 不重复入队或唤醒模型；启动/显式重放只恢复 pending，`program` 模式不消费；`markDone` 默认保留 500 条 done、pending 默认上限 5000、损坏文件安全降级并备份、落盘失败 fail-open 并报告。延迟审批的 `approval_decision` 事件也经该队列：`triggerId = approval_<ticketId>`，`runBatch` 对它走 `onApprovalDecision` 确定性恢复（纯审批批次不调模型/不写主干，混合批次只把普通事件交给模型），处理器未配置或抛错时批次保持 pending；事件完成排程后即可 done，恢复本身可跨崩溃由 `decided` 检查点与 Inbox 状态兜底。恢复语义为至少一次，不保证不重复副作用、跨进程锁或恰好一次。 | [`src/event-inbox.ts`](../../src/event-inbox.ts) 的 `DurableEventInbox`；[`src/router-session.ts`](../../src/router-session.ts) 的 `offer`/`replayPending`/`markDone`/`isApprovalDecisionEvent`/`runBatch`；[`src/router.ts`](../../src/router.ts) 的 `resumePendingEvents`/`buildApprovalEvent`/`notifyApprovalResolved`/`recoverDeferredApprovals`；[`src/serve.ts`](../../src/serve.ts)、[`src/cli.ts`](../../src/cli.ts) 的状态文件与启动重放 | [`test/run-inbox.test.ts`](../../test/run-inbox.test.ts)：`文件不存在视为空；enqueue 自动建目录并落盘，新实例按入队顺序读回 pending`、`损坏/非 JSON 文件降级为空并记录 loadWarning，下次写入前备份 .corrupt 且不覆盖已有备份`、`首轮模型失败事件保持 pending；新会话 replayPending 后重新处理并标 done；再次 replay 不调模型`、`跨重启去重：已 done 的同 triggerId 被忽略且不唤醒模型；不同 triggerId 正常处理`、`失败批次不误标 done`、`markDone 抛错只经 onError 报告，不阻断回复、会话保存与 onTurn`、`llm 模式重放 pending 并正常回复、标 done`、`program 模式返回 0、不创建会话、不调模型，pending 留在磁盘`、`Router.post 端到端跨重启去重：完成后的 triggerId 重投不再调模型，新事件正常处理`；[`test/deferred-approval.test.ts`](../../test/deferred-approval.test.ts)：`审批事件进入 eventInbox 并确定性恢复；不因审批事件调模型、不写会话主干；同线程后续任务在恢复后按序执行`、`llm 模式重启：未决票据恢复为 blocked 且 /sync 可见；POST 放行后审批事件进持久 Inbox 并确定性恢复同一任务`；[`test/deferred-liveness.test.ts`](../../test/deferred-liveness.test.ts)：恢复中长任务不阻塞其它会话事件。**验证边界**：临时目录 + 假模型验证控制流与文件行为；不证明真实进程强杀/断电后的文件系统语义，也不覆盖批次中途崩溃后已派任务的幂等去重；审批事件恢复为至少一次。 |

### 全量回归入口与运行证据

最新定向条款与重编后批处理探针复核见 [VER-0005](../issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md)，五类记录迁移时的全量离线基线见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)，历史阶段验收与未验收边界见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。

| 验证入口 | 覆盖的契约点 |
| --- | --- |
| [`test/intake.test.ts`](../../test/intake.test.ts) | 纯函数三档与准入表；bot 与系统触发；`claim` 幂等与台账回查；白名单不叫醒模型、重投只处理一次；凭据字段；`off`/`observe`；`policyVersion` 变化与 `revalidate`；`findResumable`（任何人续接、bot 不唤醒、被叫停不复活、策略变更点名受影响）；`renderReminder` 现场信息；`renderPolicy` 每轮更新；机械判据硬拦与 `instruction` 不硬拦；`validateRules` 四类坏规则与 `setIntake` 拒绝落地 |
| [`test/router-session.test.ts`](../../test/router-session.test.ts) | `renderBatch` 单条/多条与回调截断；`trunkOnly` 只留主干；直答不派活；`dispatch_worker` 回填 taskId；忙时积压合并为一次模型调用；派活说明文字保留；模型异常后会话继续；llm 形态派活→回调→统一汇报；同 Thread 在跑时直通不唤醒模型；`program` 形态不创建常驻会话；未落地派活声明的识别、拦截、纠偏重试与诚实兜底（`DISPATCH-01`） |
| [`test/run-inbox.test.ts`](../../test/run-inbox.test.ts) | `DurableEventInbox` 存储/去重/上限/损坏备份/落盘失败回滚；RouterSession 的 pending 重放、批次成功才 done、跨重启去重、fail-open 与 `markDone` 容错；`Router.resumePendingEvents` 在 llm/program 的行为；`Router.post` 端到端跨重启去重 |
| [`test/deferred-approval.test.ts`](../../test/deferred-approval.test.ts) | 延迟审批：挂起不占 Worker；审批事件进持久 Inbox 并由 `runBatch` 确定性恢复（不调模型、不写主干、同线程后续任务串行）；`always`/`deny`；并行 `pendingCalls`；超时/取消；重启（未决、离线过期、已 decided 未恢复、孤儿）；旧阻塞 `request()`/`closeAll`；`checkResolved`；同会话串行/跨会话并行；参数不匹配；早到审批；后台作业跨 defer；再次 defer；恢复失败 |
| [`test/deferred-liveness.test.ts`](../../test/deferred-liveness.test.ts) | 审批事件完成排程后释放 RouterSession；恢复中的长任务运行期间其它会话事件仍被处理 |
| [`test/run-memory-wiring.test.ts`](../../test/run-memory-wiring.test.ts) | program 模式每轮注入与自动落盘；llm 模式 RouterSession 收到跨 Run 记忆、回复记入已报告、`run_memory` 在本地工具白名单内（文件层契约归 [SPEC-0003](SPEC-0003-context-memory-models-and-persistence.md)） |
| [`test/planner.test.ts`](../../test/planner.test.ts) | 并列切分、单件事不拆、过短误拆、顺序表达（然后/先再）与依赖指代不拆、模型规划与过度拆分拦截、非法 JSON 回退、`off`/`heuristic` 不调模型；Router 拆成独立 Thread 并聚合；同会话串行/跨会话并行；会话落盘与工具中间态不落盘 |
| [`test/serial.test.ts`](../../test/serial.test.ts) | 8 条连发按序、两两不重叠（只看时间线不看内部标志）；不同会话并发峰值等于 Worker 数；排队期间 Worker 名额被占用不双开 |
| [`test/speculative.test.ts`](../../test/speculative.test.ts) | 草稿就绪不进可见任务表；adopt 转正并补写历史落盘；drop 连带中止运行中任务；运行中不能采用且原因明确；失败不留空壳；TTL 常量与 `expire`；面板状态；超期清理中止运行中任务；只读白名单与 ask 立即拒绝（不产生审批票据）；未采用草稿不进会话历史、正式任务落盘不带入草稿 |
| [`test/inbox.test.ts`](../../test/inbox.test.ts) | 同 id 重投保留先到；`triggerId` 优先于本进程 id；`chain` 从新到老；断链 `gap` 区分挤出与不存在；自己发出的也登记；`repliesTo` 一层；容量上限 |
| [`test/core.test.ts`](../../test/core.test.ts) | EventBus 两级过滤（`dispatch`）；长期/工作记忆；Router + Worker 最小闭环；超过活跃会话上限被拒绝 |
| [`test/duplex.test.ts`](../../test/duplex.test.ts) | 事件入口程序层快路径：空文本/mute 不唤醒模型、不产生任务；Worker 订阅后同 Thread 事件直投且 Router 留观测；任务收尾后仍在跑的作业结果补投（与 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md) 共享） |
| [`scripts/batch-probe.mjs`](../../scripts/batch-probe.mjs) | 批处理探针；重编 `dist` 后的最新复核见 [VER-0005](../issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md)，迁移基线复跑见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)，历史基准数字保存在 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md) |

**未覆盖与未验收：**

- 未在本次迁移中执行真实 IM（飞书/Slack 等）、真实 webhook 重投、真实时钟下的长会话与多会话并发；上述测试以脚本化假模型、内存/临时目录与本地子进程为主。延迟审批的审批事件与恢复只在假 LLM、临时目录、注入短超时与回环 HTTP 下验证；真实进程强杀/断电、真实 5 分钟等待、真机跨网审批、真实长任务、真实 `JobManager` 跨重启恢复与真实模型收尾质量未验收；恢复为至少一次，可能重放 `pendingCalls`。历史 `batch-probe` 的墙钟、吞吐与分摊曲线只代表当时机器与假模型条件（见 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)）。
- 跨进程/多实例、exactly-once、持久化准入台账与草稿、多租户/按平台准入表均未实现；跨重启覆盖注入 `eventInbox` 后的待处理事件/审批事件重放与有界 key 去重（`EVENT-INBOX-01`）、pending 延迟审批票据与检查点的重建/恢复（`DEFER-01`，至少一次；`JobManager` 不落盘、无跨进程锁）；`unavailable` 决定类型未产生。
- `instruction` 规则与常驻会话候选判断的真实模型质量未验收；不做模型不可用时的 Eval 超时/`unavailable` 记账（旧 `docs/ALIGNMENT.md` 中列为未做，现行源码仍无此机制）。
- 投机任务的只读白名单、历史隔离与超期/淘汰中止已由程序强制并有离线回归（见第 7 节与 DRAFT-01）；残余边界是这套强制只在 `agentDefaults` 挂有 `registry`/`permissions` 时生效，且验证基于假模型与临时目录，真实模型/真实环境下工具面收窄的对抗性与真实耗时任务的中止时机未验收。真实环境、第三方通道与整体阶段的未验收项见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 的汇总与相关 Idea；本规格自身的未覆盖项以本段为准。
- `docs/BATCH.md`、`docs/ROADMAP.md` 中的历史事故叙事与修复数字只作背景，由 [INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) 与 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md) 承接；当前时间线回归只证明测试所构造的条件，不证明真实模型或任意插件入口都不会绕过 `runTask`。

本领域兼容演进原地更新本规格并保留条款 ID；仅当职责拆分或整体替代旧契约时才新建规格并将旧文件标 `superseded`。相关决定见 [ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)、[ADR-0008](../decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)、[ADR-0009](../decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 与 [ADR-0010](../decisions/ADR-0010-run-memory-markdown-file-layer.md)，执行/监督部分见 [SPEC-0002](SPEC-0002-worker-jobs-and-supervision.md)。
