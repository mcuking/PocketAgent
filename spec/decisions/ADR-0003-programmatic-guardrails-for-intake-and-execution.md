---
id: ADR-0003
type: adr
title: 用程序护栏约束准入、幂等、串行与投机边界
status: accepted
date: 2026-12-27
summary: 准入强度、幂等与同会话串行由程序强制，模型只做语义判断；投机只读边界其后已由只读工具白名单程序强制（见正文 2026-12-30 闭环注记），且不自动猜测 replyTo。
related: [SPEC-0001, SPEC-0002, INC-0001, VER-0003, VER-0004]
---

# ADR-0003：用程序护栏约束准入、幂等、串行与投机边界

> **基线回溯建档**：本文件依迁移前基线（`b7d102c`，见 [架构蓝图](../architecture/overview.md) 与迁移决策 [ADR-0002](ADR-0002-align-spec-governance-with-interactive-studio.md)）的现存源码、测试、以及已并入 SPEC/VER 的迁移前 `docs/IMPLEMENTATION.md`、`docs/ALIGNMENT.md`、`docs/ROADMAP.md`、`docs/BATCH.md` 重建，**不是历史评审、会议或批准记录**。`accepted` 表示该取舍在现行源码中已经生效；凡此前只有口头/文档意图、当前实现未强制的部分，在“后果”与“落地状态”里单独点明，不当作既有保证。

## 背景、驱动因素与边界

PocketAgent 把来自 CLI、Web、HTTP、webhook、定时器、任务回调和群聊/IM 的事件汇入同一个常驻 Router，再由 Worker 执行真实文件与命令操作。迁移前文档（`docs/IMPLEMENTATION.md` 第零、一、三、四、九、十章；`docs/ALIGNMENT.md`）反复撞上同一类问题：**某些约束一旦交给模型自评，就既不可靠也无法事后解释**。

观察到的事实与驱动因素：

- **事件不是请求**。接上群聊、CI、邮件后，一天几百条消息里绝大多数不需要助理介入；每条都交给模型既贵又慢，而且模型没有“这条我已经处理过”的记忆。判断“要不要动手”可以分两层：身份、@、会话是否在办、规则机械条件由程序判；意图、归属、措辞由模型判。这一分层在迁移前已由 `src/intake.ts`、`src/router-session.ts` 与 `src/router.ts` 实现，本次记录把它确认为长期边界。
- **重投是常态**。IM 重连、webhook 重投、脚本重试会带来同一条消息的重复投递；`event.id` 由本进程生成，每次重投都变，只有来源系统给的 `triggerId` 稳定。迁移前 `docs/IMPLEMENTATION.md` 记录：把幂等交给模型时它“每次都老实回答这是一个新请求”；`IntakeLedger.claim()` 去重与 `triggerTasks` 原任务回指解决了这一点。
- **串联历史时，同会话并发会静默丢数据**。迁移前 `docs/BATCH.md` / `docs/ROADMAP.md` P7.9 记录的历史探针（**历史证据，非本轮执行**，完整数据见 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)）曾发现：单会话 8 条连发时 3 个任务同时跑同一会话，各自读同一份历史再整段写回，后结束者覆盖先结束者，8 条只剩 3 条痕迹且不抛异常；根因是串行闸只在 `pump()` 队列路径，`ingest()` 直接 `runTask()` 绕过了它。完整经过见 [INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)。
- **“先做一遍，再问要不要”必须有止损**。用户没提的事先干，猜错了的副作用（写文件、发消息）无法靠事后回滚弥补；因此投机只能做“不留下痕迹的活”，结果先停草稿区，确认后才转正（迁移前 `docs/IMPLEMENTATION.md` 第十章；`src/speculative.ts`）。
- **回复引用不能猜**。来源系统给出 `meta.replyToMessageId` 时照用；没有时从时间线猜“这句在回哪句”，错了会把整条引用链永久记错，而后续所有追溯建立在这条错链上。迁移前 `docs/ALIGNMENT.md` 已把它列为“明确不做”；这属于本决定的组成部分。
- **约束与规模假设**：单机、单进程、本地优先；Worker 池 3（CLI/`serve`），`maxActiveThreads` 默认 5 / CLI 6；内存台账 200 条、消息账本默认 500 条。不假设多租户、多实例或持久化分布式协调；跨进程锁/分布式事务与状态后端边界另见 [ADR-0005](ADR-0005-local-first-state-backends-without-distributed-locks.md) 与 [SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md)。工具权限、审批、危险命令筛选与文件沙箱属于 [SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)，不在本决定的护栏范围内。
- **未证实的假设**：模型会遵守提示词里的幂等/串行/只读要求、会准确执行 `instruction` 型规则、或不会在长会话里遗忘授权边界——这些都不能当作保证。本决定不依赖它们。

## 备选方案及取舍

### 备选 A：维持现状或纯提示词 + 模型自评

每条事件都交给模型判断“是不是新请求、该不该动、能不能并行、是否只读”，把幂等、授权与串行写进提示词靠模型自觉。收益是代码最少、无需台账与串行结构；但成本与失败模式已被观察/推理否定：

- 模型没有跨请求的“已处理”记忆，同一条消息重投会再次被当成新请求；即使提示词叮嘱也可能被内容影响或直接忽略。
- 串行若只靠提示词或只在某条队列路径检查，则换入口即失效——历史探针已实证 `ingest()` 绕过 `pump()` 后三任务同跑同会话并覆盖历史。
- 只读投机若靠模型自觉，猜错产生的文件/消息副作用不可撤销；事后回滚逻辑永远比干活逻辑长且会漏。
- 事后无法回答“这个人凭什么可以让助理动手、当时按哪条规则放行、这条群消息为什么没理”——缺少可审计的凭据与台账。

因此不采用纯提示词/纯自评；提示词只保留“表达意图与语义判断”的部分。

### 备选 B：逐入口分别加闸或引入分布式锁

在 `pump()` 有一道 `threadBusy` 检查，再在 `ingest()` 加一道，webhook、重试、回调、新入口各加一道；或对所有入口加一把进程内/跨进程锁。前者曾在历史中发生“已经有 `threadBusy` 却仍被绕过”的洞：串行是会话的属性，不是某条路径的属性，逐入口复制意味着每新增一个入口都要记得加，漏一个就静默失效；后者的锁/租约/死锁/断线恢复成本超出单进程本地优先的当前规模，而且锁只能阻止重叠，不解决幂等、授权快照或历史语义。淘汰逐入口加闸；跨进程/分布式锁当前不做（属于 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 级别的未来形态，若要做另立 ADR）。

### 备选 C：把规则全部硬编码成机械匹配

所有准入规则都要求写成关键词/正则/信道/发件人/来源等条件，由 `matchRules` 机械判断是否放行；不再有模型自评。收益是零模型成本、可预测、可测试、可解释；但真实请求里有大量语义判断（“刚才那个结果再算一遍”“今天有什么要处理的”“这条群消息是否值得出声”），早期规则往往说不清条件。若强行要求每条规则都有机械条件，用户要么写不出规则、要么被迫写死条件而漏掉大量本应受理的候选；迁就模型解释又会引入不可判定的边界。**部分采纳**：能写成 `match` 的给机械判据，并且当策略中存在机械规则时，推断候选若一条都不命中就硬降级；其余 `instruction` 型规则仍由模型自评，明确标注为已知边界（见“后果”与“回访条件”），不假装已机械化。

### 备选 D：从时间线/最近消息自动推导 `replyTo`

为了让“刚才那个”更容易被理解，模型或程序可以在来源未给引用时，按时间邻近、发送者、语义相似把一条消息接到上一条上，形成完整的回复链。收益是引用链更“好看”、少问一句；代价与风险不对称：没有引用最多多问一句，猜错却会把“谁在回谁”永久记错，而后续所有追溯、摘要与回复都建立在这条错链上；来源系统给了真实 `Inbox` 链时也无法与猜的链区分。淘汰自动推导；只记录显式 `meta.replyToMessageId`，断链时显式报 `gap`。

### 备选 E（选中）：程序护栏约束准入、幂等、串行、拆单与投机；模型只做语义判断

把“绝不能错、错了无法恢复”的约束放在程序里，把“需要理解意图”的判断留给模型，并让两者之间通过可审计的快照/台账交接：

- `gate()` 纯函数判三档强度；`IntakePolicy.mode` 只约束 `inferred`，`explicit` 不受影响；坏规则在 `setIntake()` 落地前被 `validateRules()` 拒收；有机械判据时，候选命中不了就不许动手；只有 `instruction` 的规则由模型通过 `renderPolicy()` 在每轮系统提示词末尾自评。
- `triggerId` 幂等由 `IntakeLedger.claim()` 做，`post()` 与 `ingest()`/`planAndSubmit()` 两入口都 claim；重复返回原任务或记重复；台账保留原因与 `wouldAccept`。
- `Mandate` 是放行时的快照（谁、凭什么、哪条规则、什么模式/版本、何时）；`policyVersion()` 给策略打指纹；`revalidate()` 在续做前按今天的规则复核；`setIntake()` 只点名受影响任务、不无故打断；`findResumable()` 限定同会话已结束、非隐藏、非本人叫停、凭据仍成立的人话（排除 bot/timer/watchdog/callback）才能续接。
- 同会话串行放在唯一执行入口 `runTask()`：每个 Thread 一条 promise 链，**先改队尾再等**；跨 Thread 并行，Worker 池限流；`pump()` 只是派发器；抢不到 Worker 回 `queued` 并 `emit`。
- 程序形态的拆单由 `planner.ts` 硬约束：顺序表达、依赖指代、过短片段、超过 4 段一律不拆；`llm` 模式规划失败回退单任务；子任务 `hidden` 独立 Thread，全部结束后聚合回父会话。
- 投机只在 `inferred + mode === "auto" + 命中规则带 speculative` 时启动；草稿区隔离结果，`adopt` 才转正，`drop` 丢掉并在运行中时中止任务，超期/超限回收草稿记录（不中止任务，见“后果”）；不写正式任务结果，不通知用户。
- `replyTo` 只认来源显式值；`Inbox` 提供 `chain`/`repliesTo` 与显式 `gap`，不猜。
- 明确不包含：权限/审批/沙箱（[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)）、状态后端与持久化（[ADR-0005](ADR-0005-local-first-state-backends-without-distributed-locks.md)）、跨进程/多实例协调、按平台分别配置的准入表、Eval 超时/`unavailable` 记账。

选择它的理由是：它把“会静默出错且事后无法恢复”的部分变成可测试、可观测、可审计的程序行为；代价是比纯提示词多出台账、快照、promise 链、规则自检与多条回归，并且仍有一部分语义判断必须交给模型——因此边界必须写清，而不是宣称系统已经全自动可靠。

## 决定

1. **准入强度由纯函数决定，模式只约束候选。** `Router.post()` 使用 `gate(event, policy, ctx)` 判 `explicit`/`inferred`/`none`；`IntakePolicy.mode` 的 `off`/`observe`/`auto` 只影响 `inferred`；`explicit` 不受 mode 影响。`observe` 必须留下 `wouldAccept: true` 与原因，否则观察模式没有意义。`meta.mute` 与空文本直接 `none`；系统触发（`timer`/`watchdog`/`callback`）为 `explicit`；未授权 bot 丢弃。
2. **规则先自检再落地；机械判据能硬拦，`instruction` 仍自评。** `validateRules()` 在 `Router.setIntake()` 生效前拒收四类坏规则（坏正则、空 `match`、全空关键词、缺失/重复 `id`），错误点名规则；`matchRules()` 只匹配带 `match` 的启用规则；存在启用机械规则时，推断候选一条都没命中就降为 `none` 并写明“机械判据未通过”；没有机械规则或规则只有 `instruction` 时保留 `inferred`，由 `renderPolicy()` 每轮把当前策略（版本、模式、明确请求豁免、允许发件人、启用规则、observe/off 约束）拼到系统提示词末尾供模型判断。策略每轮现取，改配置下一轮即生效。
3. **幂等由 `triggerId` 与台账保证，且只在单进程内。** `AgentEvent.triggerId` 是来源系统稳定消息 id；`IntakeLedger.claim()` 以 Set 去重，同一条 `triggerId` 只接一次；重复投递在 `post()` 记 `ignore`，在 `ingest()` 与带来源的 `planAndSubmit()` 返回原任务或明确不新建并记 `stop`/`ignore`；台账最多 200 条、`reason` 必须可读，`/intake` 可回查；`observe` 的 `wouldAccept` 落台账。`triggerId` 为空的事件不去重；进程重启后 Set 清空，跨重启幂等不在保证内。
4. **放行留凭据，续做按今天的规则复核。** `Mandate` 在每次放行时记录 `triggerId`、`strength`、`reason`、`via`、`sender`、`ruleIds`、`mode`、`policyVersion`、`at`，任务创建时复制为快照；`policyVersion()` 对 mode、名单、准入表与规则的启用/匹配/投机标志取指纹；`setIntake()` 换策略时不中止在办任务，只点名 `revalidate()` 失败者并通知常驻会话“不要据此派生新动作”；`findResumable()` 只让满足条件的人话续接已结束任务，且必须通过当前策略的 `revalidate()`；被标记 `stoppedByPerson` 的任务不自动复活。
5. **同一会话串行只由唯一执行入口保证。** 所有路径最终经过 `Router.runTask()`；每个 Thread 一条 promise 链，先写入新队尾再 `await`，结束时只清自己那一格；跨 Thread 并行、受 Worker 池限制；`pump()` 只派发；`runTaskExclusive()` 抢不到 Worker 就把任务退回 `queued` 并 `emit`；`threadBusy`/`workerBusy` 的记录在 `finally` 释放。回归以“任意同会话执行区间不相交、跨会话并发峰值等于 Worker 数”的时间线断言为准，不看内部标志；任何新入口都必须经过 `runTask` 或尊重该链。
6. **拆单有程序硬边界。** 程序形态的 `planner.ts` 用 `looksSequential()`、`acceptable()`、`MIN_SEGMENT = 4`、`MAX_TASKS = 4` 限制顺序/依赖/过短/过多拆分；模型规划输出必须再做独立性检查，失败/非法一律回退单任务；`llm` 形态不走 planner，由常驻会话的 `dispatch_worker` 决策；子任务 `hidden`、独立 Thread、不落会话文件，全部结束后 `settleGroup()` 聚合并写回父会话。
7. **投机执行以“结果先隔离、确认才转正”为边界。** 只有 `post()` 的 `llm` 路径、`inferred` 且 `mode === "auto"`、命中的规则带 `speculative: true` 才启动；任务 `hidden` 且带 `speculative`；草稿区独立保存结果；`adopt` 只接受 `ready` 的草稿并转正为正式任务，`drop` 丢掉并在运行中时中止任务；`DRAFT_TTL_MS = 2h`、`DEFAULT_DRAFT_LIMIT = 20` 回收草稿记录。**本决定要求投机只对只读语义开放、未被采用的活不得产生副作用**；当前落地只到“规则声明 + auto 分支 + 隐藏任务 + 草稿隔离”，没有 `readOnly` 字段或工具白名单这一层强制，详见“负面、成本与残余风险”。
8. **`replyTo` 只认显式来源，不猜。** `Inbox.record()` 仅从 `meta.replyToMessageId` 取引用；`chain()` 沿引用向上追并返回 `gap`（挤出/不存在分别说明），`repliesTo()` 只看一层；`read_message` 把缺口写成 `chainStopsAt`；没有显式引用就没有 `replyTo`，不由时间线、发送者或语义相似度自动补链。消息账本默认 500 条、同 id 重投保留先到、`triggerId` 优先作为 id；自己发出的回复以 `outgoing: true` 入账，供他人回复指回。
9. **边界与本决定的排除项。** 本决定不规定模型选型、工具权限/审批策略、轨迹持久化、作业监督（[ADR-0004](ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md)）、状态后端（[ADR-0005](ADR-0005-local-first-state-backends-without-distributed-locks.md)）或外部推送（[ADR-0007](ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)）。它也不声称默认部署已暴露准入策略配置：当前 CLI/`serve` 不传 `intake`、不调用 `setIntake()`，定制策略经 `RouterOptions.intake` 或 `setIntake()` 由嵌入调用方提供；默认实例运行 `DEFAULT_INTAKE`（`auto`、无白名单、无规则）。`/intake` 只展示台账中已有记录。

## 后果

### 正面与获得的能力

- **确定性前置过滤省掉绝大多数模型调用**：空文本、静音、未授权 bot、未通过准入表的陌生消息、机械判据未命中的候选都在程序层结束；`explicit` 不因模式开关被误伤。依据直接写入 `GateVerdict.reason` 与台账，`/intake`、`find(triggerId)` 可回答“这条为什么没理”。
- **幂等与可追溯成为可测试行为**：同一 `triggerId` 重投只处理一次（或返回原任务），不依赖模型记忆；`Mandate` 快照可回答“谁、凭什么、按哪条规则、当时什么模式/版本”，规则变更不会悄悄继承给续做任务，也不会无故打断在办任务。
- **同会话历史一致性有单一兜底点**：`runTask` 的 promise 链让所有入口共享同一串行保证；跨会话并行仍由 Worker 池提供；时间线回归不依赖内部标志，未来重构若破坏串行会直接红。历史事故的修复与回归锚点在 [INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) 与 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)（历史证据，非本轮执行）。
- **拆单不会为“看起来并行”牺牲正确性**：顺序与依赖表达一律不拆，模型输出过同一套检查，最多 4 段，子任务隐藏、结果聚合；用户得到一条完整回答而不是互不相干的多条消息。
- **草稿区为“先做一遍”提供了止损结构**：正式任务表不被低采用率的草稿污染，`adopt`/`drop`/TTL 形成闭环；`/drafts` 与工具可观察草稿状态。
- **引用链宁可缺不可错**：显式 `replyTo` 与 `gap` 让“谁在回谁”可核对；`read_message` 可按 id 找回原文，不把模型对“刚才那个”的猜测固化成事实。
- **长期维护面可控**：所有护栏都不新增运行时依赖（生产依赖仍只有 `zod`），实现于进程内纯函数/数据结构，可单测、可回放；与 [ADR-0005](ADR-0005-local-first-state-backends-without-distributed-locks.md) 的本地优先边界一致。

### 负面、成本与残余风险

- **实现与状态面更复杂**：多出准入策略/规则/台账/凭据/策略版本/草稿/消息账本/线程链等状态和测试；`runTask` 的“先改队尾再等”与 `pump`/`preset` 的交互易写错，已有回归只覆盖构造场景，不证明任意新入口不会绕过（需要评审自觉 + 时间线回归）。
- **准入拦截与模式分流当前只强制在 `post()` 的 llm 路径。** `ingest()` 与 `planAndSubmit(origin)` 虽调用 `gate()`，但只在非 `none` 时登记凭据，随后无论强度仍会建任务/规划提交；`serve` 的 `program` 形态直接把 HTTP 事件交给 `planAndSubmit()`，`program` 形态下 `post()` 的 `observe` 分流也不生效（在 `admit` 后直接 `ingest()`）。这使“程序护栏”在非默认/同步入口上弱于文档口径；默认部署（`config.router = "llm"`）的 CLI 与 HTTP 都走 `post()`，但仍须在文案与测试中限定。若要让 `program`/同步入口也严格拦截，需要修改实现并新增回归，或把 program 入口标为受信内部 API。
- **策略配置面尚不存在**：CLI/`serve` 没有加载 intake 策略的配置字段、没有 HTTP 管理接口，`setIntake` 只被测试与嵌入调用方使用；默认实例的白名单/规则/observe 能力实际上只为库调用方与测试服务。这既是“观察模式”等能力的可交付性缺口，也意味着用户不能指望通过现有配置文件启用它们。
- **`instruction` 型规则仍靠模型自评**：条件写错、写漏或模型不遵守时没有程序硬拦；`validateRules()` 只覆盖四类“静默恒真/恒假”的坏规则，不验证语义质量。`renderPolicy()` 是提示词约束，不是授权或幂等保证。Eval 超时与 `unavailable` 记账仍缺（旧 `docs/ALIGNMENT.md` 记为未做，当前源码未补）。
- **“只读投机/不产生副作用”尚未成为硬保证**：没有 `readOnly` 字段或工具白名单；`speculate()` 创建的 hidden 任务继承 `agentDefaults`（含写文件/`run_shell` 工具与权限策略），模型可在草稿任务里调用它们；成功收尾还会把 `goal`/`result` 追加进该 Thread 的内存 `histories`（仅 `hidden` 跳过 `sessions.save`），后续同 Thread 正式任务落盘时可能带上。草稿的 `evict()`/`expire()` 只回收草稿记录，不中止对应任务；`expireDrafts()` 里对 running 草稿再 `abortTask` 的分支因 `expire()` 先改状态而永不命中；`dropDraft()` 对 running 任务的中止是有效的。当前可保证的是“草稿未采用前不作为正式结果、不进 `/tasks` 可见列表、不触发用户通知”，不能声称“未采用的活等于没发生”。
- **幂等/台账/草稿/队列只在进程内**：重启后同一 `triggerId` 不再去重，草稿与排队丢失；被准入丢弃的消息仍在 `post()` 早段触发归档恢复/`transcripts`/`emitThinking(true)` 等入口副作用；`delivered > 0` 的直通事件不写准入台账 `accept` 行，`admit` 返回 `observe` 的事件在 llm 路径写 `stop` 行、program 分支只入观测环不写台账，`/intake` 的观测口径与“所有事件都有决定行”不同。`/tasks` 与 `GET /tasks` 不暴露 `mandate`，只能 `read_task` 或读内存任务对象。
- **`stoppedByPerson` 语义偏宽**（与 [ADR-0004](ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md) 的共享实现）：`abortTask()` 被 Watchdog 与系统路径共用并总置位，导致被系统中止的任务也显示“已停”且不自动续接；`/retry` 只覆盖 `interrupted`，与 CLI 某些提示文案不完全一致。见 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 与 [SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)。
- **性能与规模边界**：台账 200 条、消息账本默认 500 条、草稿 20 份、观测/旁路各 200 条都是有界内存；超出后丢最旧或显式 `gap`，不是持久审计；`maxActiveThreads` 拒绝新会话，可能让用户先收敛任务；常驻会话是单点，模型慢时队列积压。
- **证据边界**：批处理历史数字只来自 2026-12-09 假模型探针与特定机器（[VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)，历史证据，非本轮执行）；备选 B 中的多实例/分布式锁与真实模型质量均未验证。未接入/未验收的真实 IM/webhook、真实模型下的候选判断与 `instruction` 规则效果见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 与 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md) 等登记项。

**2026-12-30 后续闭环（[IDEA-0005](../issues/ideas/IDEA-0005-agent-runtime-hardening-and-evolution.md) 施工单落地）**：上文残余风险中多项已由程序强制关闭——投机只读工具白名单 + 审批拒绝包装 + 历史隔离 + 超期/淘汰中止（P0-3，`f6a8165`）；`post()` 准入前副作用延后与 `ingest()`/`planAndSubmit()` 的 `none`/`off`/`observe` 收口（P0-4，`392667a`；直接 `ingest()` 推断候选在 `off`/`observe` 下仍旁路，该差距保留）；准入策略配置面 `config.intake` 与 `GET/POST /intake`（P2-3，`5de7d71`）；`abortTask` 区分人为/系统中止、`/retry` 支持失败任务 ID（P1-3，`f2dc257`）。现行行为以 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)、[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md) 正文为准，本节历史风险描述保留供追溯。

## 落地状态、迁移与复审触发条件

**落地状态。** 代码已在 `src/intake.ts`、`src/events.ts`、`src/inbox.ts`、`src/router.ts`、`src/router-session.ts`、`src/planner.ts`、`src/speculative.ts`、`src/stage.ts`（阶段视图的串行/叫停表现）落地；回归锚点为 `test/intake.test.ts`、`test/router-session.test.ts`、`test/planner.test.ts`、`test/serial.test.ts`、`test/speculative.test.ts`、`test/inbox.test.ts`、`test/core.test.ts`、`test/duplex.test.ts` 及历史探针 `scripts/batch-probe.mjs`（历史证据见 VER-0004）。本 ADR 是迁移时回溯建档，**不改变运行时行为**；迁移前 `docs/IMPLEMENTATION.md` 第零/一/三/四/九/十章、`docs/ALIGNMENT.md` 与 `docs/BATCH.md` 的相关内容已并入 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、本 ADR 与 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)。本次迁移的实际验证见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)；历史阶段验收见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。

**回滚/迁移考虑。** 本决定不涉及数据迁移；若未来回退到纯提示词或改变串行/准入/投机的边界，应新建 ADR 说明触发证据与替代方案，保留本 ADR 与旧记录原文，不静默改写；回滚前需确保 `runTask` 的串行链、`triggerId` 幂等与草稿隔离的回归仍被满足，否则历史多写覆盖类事故可复发。

**复审触发条件（出现任一即重新评估并可能新建 ADR）：**

1. 需要让 `program` 形态、同步 `ingest()`/`planAndSubmit()` 也强制拒绝 `none` 或遵守 `observe`/`off`；或需要在 CLI/HTTP 暴露准入策略配置、按平台分离准入表——这会改变“护栏只在 `post()` 的 llm 路径强制”的现状与信任边界。
2. 要真正强制“只读投机/未采用无副作用/不污染历史”：需要引入 `readOnly` 语义、投机任务工具白名单（或独立的只读执行器）、历史隔离，并补相应回归；在此之前该能力只能是设计意图与规则作者约定。
3. 需要跨进程/多实例、跨重启幂等或持久化草稿/台账：会触碰状态后端/锁边界，须与 [ADR-0005](ADR-0005-local-first-state-backends-without-distributed-locks.md) 一起评估。
4. 历史探针或新时间线回归再次发现同会话重叠、或新入口绕过 `runTask`；或 `maxActiveThreads`/台账/账本上限被实际业务突破。
5. `instruction` 型规则或候选判断在真实模型中反复误判/误拒，或需要 Eval 超时、`unavailable` 记账、更多机械规则；届时重新权衡备选 C 的机械化范围与模型判断的成本。
6. 草稿 TTL/淘汰与运行中任务的联动、`stoppedByPerson` 的宽语义、`exec`/权限策略等被证明会造成用户可见的数据丢失或安全缺口。

## 证据与验证边界

- **源码与契约**：`src/intake.ts`（`gate`、`matchRules`、`validateRules`、`policyVersion`、`revalidate`、`IntakeLedger`）、`src/router.ts`（`post`、`findResumable`、`setIntake`、`recordMandate`、`deliverToSubscribers`、`record`、`noteBypassed`、`runTask`、`runTaskExclusive`、`pump`、`createTask`、`planAndSubmit`、`ingest`、`speculate`/`adoptDraft`/`dropDraft`/`expireDrafts`、`settleGroup`）、`src/router-session.ts`（`MANAGEMENT_TOOLS`、`LOCAL_TOOL_NAMES`、`renderBatch`、`trunkOnly`、`renderReminder`、`renderPolicy`、`offer`/`drain`/`loop`）、`src/planner.ts`、`src/speculative.ts`、`src/inbox.ts`、`src/events.ts`；行为细节见 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 与 [SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)，地图见[架构蓝图](../architecture/overview.md)。
- **回归锚点**：`test/intake.test.ts`、`test/router-session.test.ts`、`test/planner.test.ts`、`test/serial.test.ts`、`test/speculative.test.ts`、`test/inbox.test.ts`、`test/duplex.test.ts`、`test/core.test.ts`。它们以脚本化假模型、内存/临时目录与本地子进程为主，证明控制流与时间线断言，不等于真实模型判断质量、真实 IM/webhook 重投、真实多会话负载或跨进程安全。
- **历史证据**：`docs/BATCH.md` 的 2026-12-09 假模型探针数据（含场景 A/B/C/D 与事故背景）保存在 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)，**历史证据，非本轮执行**；本轮迁移复跑一次 `scripts/batch-probe.mjs`（退出 0，当次数字见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)；历史 BATCH 数字仍以 VER-0004 为准）。历史批处理事故与修复经过见 [INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)。[VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 汇总的阶段验收只作历史背景，不证明本 ADR 的每条护栏在其他环境成立。
- **本次迁移实际执行**：统一验证记录于 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)；本 ADR 不把旧报告、现有测试标题或文档校验通过当作运行时全部正确，也不认证未在源码中强制的“只读投机”边界。

## 取代关系

无。本 ADR 未被任何更晚的 ADR 取代，也不取代 [ADR-0001](ADR-0001-adopt-spec-anchored-governance.md) / [ADR-0002](ADR-0002-align-spec-governance-with-interactive-studio.md)（它们决定的是记录治理模型，与本决定的范围不同）；front matter 未声明 `supersedes`/`supersededBy`（视为空）。未来若改变准入、幂等、串行、拆单或投机的根本取舍，应新建 ADR，并在新记录中写 `supersedes: [ADR-0003]`、把本文件改为 `superseded` 且在本文件回填 `supersededBy`，保留本决定原文与历史代价。
