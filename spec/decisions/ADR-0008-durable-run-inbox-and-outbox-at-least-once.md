---
id: ADR-0008
type: adr
title: 用本地持久 Run Inbox 与 Outbox 承载常驻事件恢复和外推重试
status: accepted
date: 2026-12-29
summary: 为 RouterSession 待处理事件增加文件型持久收件箱，为主动外推增加通道级持久发件箱与有界重试；采用至少一次语义，不承诺 exactly-once 或跨进程锁。
related: [SPEC-0001, SPEC-0004, SPEC-0005, ADR-0007, ADR-0009, ADR-0010, IDEA-0003]
---

# ADR-0008：用本地持久 Run Inbox 与 Outbox 承载常驻事件恢复和外推重试

> 本决定参考 Anthropic 文章《Building always-on agents》的 Event Inbox / Outbox 原语，结合 PocketAgent 的本地优先与零新增依赖约束，由本轮实现与验证沉淀，不是历史评审记录；日期取决定落地日。文章只是架构参照，不构成外部规范或验收证据。
> 追加说明（2026-12-29）：本文写作时尚未实现的 deferred 工具调用/检查点与 Run Memory 文件层，已分别由 [ADR-0009](ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) 与 [ADR-0010](ADR-0010-run-memory-markdown-file-layer.md) 落地；本文的持久 Inbox/Outbox 决定继续有效，原文中“未实现 deferred/记忆”的段落作为当时边界保留，不再代表当前状态。

## 背景、驱动因素与边界

PocketAgent 已经是「常驻 Router + 隔离 Worker + 持久日程/记忆」结构，但对照 always-on 的短 Run 循环还有两处直接可靠性缺口：

1. **待处理事件只在内存。** `RouterSession.queue` 承载尚未进入模型推理的事件；进程在入队后、批次成功前被杀，用户刚发来的消息、回调或定时事件就消失。`IntakeLedger` 的 `triggerId` 去重也是内存 Set，重启后同一来源重投会被当成新事件再处理一次。
2. **主动外推失败即丢。** `ProactiveButler.dispatchExternal()` 直接调用 `OutboundNotifier` 发 HTTP；超时、断网、429/5xx 只在本次结果里体现，不重试、不跨重启补发。原有的 `AttentionGate` 冷却与 `lastMorningDay` 等标记也只在内存中。与此同时，外推通道 webhook 含设备/机器人密钥，任何持久化都不能把凭据原样落盘。

已经成立、本决定不改变的边界：

- 站内回复以会话 transcript、`GET /sync` 与 SSE 双轨为准；本次 Outbox 只覆盖主动外推（Bark / 飞书 / 企微 / Telegram），不替代站内同步，也不改变流式输出。
- 审批仍由 `ApprovalBroker` 在进程内挂起原工具调用；本轮只补票据归属与取消撤销，**没有**实现文章式「延迟工具调用结束 Run、保存检查点、由审批答复事件恢复同一 Session」的完整 deferred 流程。
- 记忆仍以现有 `sessions/`、`memory.db` 与作用域注入为准；本轮不引入文章式任务进度文件或每 run 指令文件。
- 仍是单机单进程个人助理：不引入外部消息队列、数据库服务、跨进程文件锁或高可用声明。

## 备选方案及取舍

### 备选 A：保持纯内存

实现零成本，现有行为不变；但重启丢事件与重试缺失正是要解决的常驻可靠性问题。继续保留它作为**未注入持久存储时的回退形态**，不选为默认。

### 备选 B：引入外部队列或 SQLite 表做 Inbox/Outbox

外部队列违背本地优先、零常驻基础设施与极简依赖；SQLite（`node:sqlite`）虽已是现有依赖，但为两三个本地文件级队列新增表、迁移与并发维修面，收益不足以覆盖成本。更重要的是，两者都不能自动提供「跨进程恰好一次」：工具副作用、第三方推送和取消窗口仍需显式边界说明。淘汰。

### 备选 C：本地文件持久化 + 至少一次恢复 + 有界重试（选中）

- **Run Inbox**：新模块 `src/event-inbox.ts` 的 `DurableEventInbox`，由 CLI/`serve` 默认注入 `Router`（状态目录 `router-inbox.json`）。`RouterSession.offer()` 先把事件按 `triggerId ?? event.id` 幂等写入 `pending`，成功后才入内存队列；批次在回复、会话落盘后标 `done`；启动时 `Router.resumePendingEvents()` 重放仍 pending 的事件。`serve` 在 HTTP/SSE 就绪后重放，`cli` 在回调与提示符就绪后重放；`program` 形态不创建常驻会话，pending 留在磁盘。
- **Outbox**：新模块 `src/outbox.ts` 的 `DurableOutbox`，由 CLI/`serve` 注入 `ProactiveButler`（状态目录 `outbox.json`）。`dispatchExternal()` 在免打扰检查之后、且仅当注入 outbox 时，按 `dedupeKey` 入队并立即尝试一次，记录每通道结果；网络/超时/408/429/5xx 可重试，其它 4xx 与 HTTP 200 业务错误永久失败；`start()` 的 15 秒 dispatcher 只重试到期且未静默的 pending。默认最多 5 次尝试、退避 60s/5m/15m/30m/60m、TTL 12 小时（覆盖 23:00–08:00 一个免打扰夜晚）、最多 500 条；已成功通道不重发，永久失败通道不再选。通道只用不可逆 16 位哈希 key 记账，错误摘要二次脱敏后截断 200 字符，不落 webhook。
- **存储与降级**：两模块均用本地 JSON 信封、同目录临时文件 + `rename` 原子写、0600 权限；损坏文件按空队列启动并在下一次写入前备份为 `.corrupt`，绝不覆盖原件；pending 不被终态上限裁剪。Inbox 写失败时 `RouterSession` 报告 `onError` 后 fail-open 入内存队列；Outbox 落盘失败记录 `getPersistError()` 并保留内存态，下一轮继续尝试。二者都不使用跨进程锁，同一状态目录被两个进程同时长驻写仍是 last-writer-wins。
- **语义**：至少一次（at-least-once）。Inbox 在批次中途崩溃/失败时保留整批 pending，重放可能重复已发生的派活或工具副作用；Outbox 在「已发送、未成功落盘状态」窗口崩溃可能重复触达已成功通道；第三方是否展示仍不由回执证明。

## 决定

1. 采用 `DurableEventInbox` 作为 `RouterSession` 的可选持久待处理队列，CLI 与 `serve` 默认启用；`Router` 暴露 `resumePendingEvents()`。未注入时保持原内存行为。事件恢复是**至少一次**，不是恰好一次；`program` 形态与未经 `offer` 的直通事件不在本队列恢复范围。
2. 采用 `DurableOutbox` 作为主动外推的可选持久发件队列，CLI 与 `serve` 默认启用；`ProactiveButler` 增加 `dispatchOutbox(now)` 与 15 秒 `unref` dispatcher；`OutboundNotifier` 增加按通道子集发送与通道 key/失败分类辅助。未注入 outbox 时旧即时发送路径与返回语义不变。
3. 收件/发件文件、状态、去重与脱敏边界写入 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md#event-inbox-contract)、[SPEC-0004](../specs/SPEC-0004-proactive-butler-and-external-integrations.md) 与 [SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)；本 ADR 只记录长期取舍。ADR-0007 中「当前不自动重试、无持久队列」的外推部分自本 ADR 起被修订，其余预检/隔离/脱敏决定继续有效。

## 后果

### 正面与获得的能力

- 进程崩溃/重启后，尚未处理的 RouterSession 事件会从磁盘重放，不会因内存队列丢失；同一 `triggerId` 在 done 保留期内重投不再唤醒模型或重复派活（受有界保留约束）。
- 主动外推遇到瞬时网络/5xx/限流时不再一次失败即丢；部分通道成功时只补发失败通道，重启后继续；先入队后发送，重启不会重复已记录 delivered 的同一 `dedupeKey`。
- 外推凭据不因 Outbox 落盘扩大暴露面；损坏状态文件不会阻止启动，也不会被静默覆盖。
- 全部改动不新增运行时依赖；旧测试在未注入持久存储时行为不变。

### 负面、成本与残余风险

- **重复副作用窗口**：Inbox 批次成功落盘前崩溃会重放整批；Outbox 发送成功但状态未落盘前崩溃会重发。系统不提供 exactly-once，也没有幂等工具协议或跨进程锁。
- **有界保留不是永久审计**：Inbox done 默认仅保留 500 条，被裁剪后旧 `triggerId` 可再次入队；Outbox 终态受 `maxEntries` 淘汰且 dead 重新可入队；TTL 12 小时外的外推会标 dead 不再发送。
- **Inbox 写失败 fail-open**：磁盘故障时事件仍会进入内存队列，但失去恢复与持久去重保障；pending 到 5000 上限后新事件同样退回内存并报告 `onError`，不静默丢弃已有 pending。
- **Outbox 落盘 best-effort**：`enqueue`/`markAttempt` 不抛错，崩溃可能丢最近状态；`getPersistError()` 可观测但尚未接入统一状态 API/日志。
- **不解决 deferred 审批**：审批仍占着一个 Worker 等待用户，最多三个并发等待会占满池；取消现在能立即撤销，但「结束 Run、释放 Worker、审批答复入 Inbox 恢复 Session」留待后续。
- **不解决记忆进度**：跨 run 的任务进度、显式指令文件与「已报告」清单未实现，仍依赖会话历史与三层记忆。

## 落地状态、迁移与复审触发条件

已落地：`src/event-inbox.ts`、`src/outbox.ts`、`RouterSession`/`Router` 注入与重放、`ProactiveButler`/`OutboundNotifier`/`proactive-reminders` 外推状态机、CLI/`serve` 状态文件接线；回归见 `test/run-inbox.test.ts`、`test/outbox.test.ts`、`test/approval-hardening.test.ts` 与原 `router-session`/`proactive-p23*`/`client-p12` 用例。无存量状态迁移：文件不存在视为空队列；损坏文件备份后从空启动。回滚只需停止注入 outbox/eventInbox，代码回退后旧 JSON 文件被忽略，不会影响会话/任务/记忆存储。

复审触发条件：需要跨实例/多进程并发或 exactly-once 时；出现真实重复派活/重复触达事故时；TTL/重试次数与用户对延迟的期望不符时；Outbox 需要覆盖站内回复或审批答复时；实现 deferred 工具调用与检查点持久化时。

## 证据与验证边界

- 源码锚点：`src/event-inbox.ts`、`src/outbox.ts`、`src/router-session.ts`（`offer`/`replayPending`/`markDone`）、`src/router.ts`（`resumePendingEvents`）、`src/serve.ts`/`src/cli.ts`（状态文件与重放）、`src/proactive.ts`（`dispatchExternal`/`dispatchOutbox`/`attemptOutboxEntry`）、`src/outbound-notifier.ts`（`sendTo`/`channelKey`/`isRetryableFailure`）。
- 回归：`test/run-inbox.test.ts`（15 例：存储、损坏备份、上限、fail-open、重启重放、跨重启去重、批次 done 时机）、`test/outbox.test.ts`（15 例：状态机、通道级重试、永久失败、TTL/maxAttempts、去重、静默、重启续发、脱敏、损坏降级）。均为临时目录、假模型/回环 HTTP 的离线证据；不证明真实公网第三方送达、真机休眠唤醒或真实进程强杀后的恢复。
- 与 ADR-0007 的关系：ADR-0007 保留订阅拉取、SSRF 预检、四通道协议与失败隔离；其「当前不自动重试、无持久队列」的外推边界由本 ADR 修订，原文追加日期说明，不整体取代该 ADR。

## 取代关系与追加勘误

无整体取代。本 ADR 修订 ADR-0007 的外推重试与持久队列边界，ADR-0007 其余决定继续有效。

追加说明（2026-12-29）：ADR-0008 中列为未实现的 deferred 审批与跨 Run 记忆已由 ADR-0009、ADR-0010 落地，ADR-0008 的 Inbox/Outbox 决定（至少一次、本地文件、损坏备份、无跨进程锁）继续有效。本文“复审触发条件”中的“实现 deferred 工具调用与检查点持久化时”等条目已由上述两个 ADR 承接。
