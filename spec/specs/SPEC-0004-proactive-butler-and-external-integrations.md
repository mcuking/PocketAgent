---
id: SPEC-0004
type: spec
title: 主动管家、外部信息源与推送
status: current
date: 2026-12-29
summary: 早晚简报、目标心跳、免打扰与冷却、ICS/RSS 有界拉取、四通道外推、持久 Outbox 重试及设置写入与失败隔离边界。
related: [ADR-0007, ADR-0008, IDEA-0003, VER-0003]
---

# SPEC-0004：主动管家、外部信息源与推送

本文规定主动执行能力的现行行为契约：定时/周期提醒与文件监听触发、早间简报/晚间复盘/长期目标心跳、免打扰与冷却、外部 ICS/RSS 有界拉取、Bark/飞书/企微/Telegram 外推（含可选持久 Outbox 重试），以及主动设置的校验、脱敏、落盘与回滚。`current` 表示约定有效，不证明真实公网订阅源、真实第三方收件端或真实代理环境已通过验收；发现实现偏离约定应修复或明确变更要求，同域演进原地更新本规格。取舍理由见 [ADR-0007](../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md) 与 [ADR-0008](../decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md)，真实环境验证缺口见 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)，历史验收与未覆盖见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。

## 范围与目标用户结果

- 用户交代一次「几点提醒我」「盯住这个文件」「每周看一次目标」，系统在对应时刻或变化发生时工作；进程重启后提醒不丢，离线错过的会补报。
- 早间简报把隔夜静默收件箱、今日日程、待办、目标与外部日历/订阅聚合到一起；晚间复盘汇总当日完成、顺延与随手记。
- 免打扰时段不打扰用户：普通通知静默入有界收件箱、次日合并；紧急通知在内部语义上可穿透；外推到第三方通道在夜间对**所有**级别严格静默。
- 外部源慢、坏、超时或单个推送通道失败时，其余来源/通道与本地生成继续；错误与回执不泄露 webhook 凭据，不把「已尝试/已派发」说成「已送达」。

非目标：不做完整 iCal Recurrence 展开与时区数据库映射；不做外部消息队列、多实例协调或 exactly-once；不做站内回复的 Outbox（站内仍以会话 transcript 与 SSE/`/sync` 双轨为准）；不把网络预检宣传为完整 SSRF 隔离；不承诺第三方服务最终展示或设备休眠后投递。真实公网/真实收件端/真实设备验收属于 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)。

## 可观察行为契约

### 1. 定时、周期提醒与文件监听

**时间解析**（`src/scheduler.ts` 的 `parseWhenSpec()`）：支持相对时间（`30s`/`10m`/`2h`/`3d` 等）、当天或未来时刻（`13:30`，已过则次日）、`明天 HH:MM`、`后天 HH:MM`、`下周三 15:00`、绝对日期时间 `2026-12-25 09:30`；周期规则包括 `每天 HH:MM`、`工作日 HH:MM`、`每周五 HH:MM`、`每月 15号 HH:MM` 与标准 5 段 Cron（可带 `cron:` 前缀，支持 `*`、列表、范围、步长，`nextCronOccurrence()` 向后最多搜索 366 天）。无法识别或时间已过去时 `schedule()` 返回 `{ ok:false, error }`，不创建提醒。

**Scheduler 行为**：

- `schedule()` 生成 `rm_<序号>_<at>` 形式的 id 并挂定时器；`list()` 按触发时间升序；`cancel(id)` 或 `cancelByIndex(序号)` 取消并落盘；`clear()` 停掉内存定时器并写入空列表；`stopTimers()` 只清内存句柄、**不清**磁盘上的持久化提醒。
- 传入 `storePath`（CLI/serve 为 `schedules.json`）时，每次增删或触发推进都用 `.tmp` + `rename` 原子写回；落盘异常不阻塞内存定时器。写失败或进程在触发与落盘之间被杀可能丢失最新一次推进，不宣称事务性。
- 超过 20 天的延时按 `MAX_SAFE_TIMEOUT_MS = 20 * 24 * 3600_000` 分段 `setTimeout`，避免 Node 32 位延时溢出后立刻误触；定时器 `unref()` 不拖住进程退出。
- 周期提醒触发时先算下一次未来时刻并落盘，再调用回调；一次性提醒触发后从列表移除并落盘。
- `recover(now)` 在启动时读取持久化列表：未到点的重新挂载；已错过的收集为 `MissedReminder[]` 返回给调用方补报（绝不静默吞掉），其中一次性提醒不再挂载，周期提醒推进到下一未来时刻并挂载；随后落盘。CLI/serve 启动时会提示恢复了多少条错过的提醒；`recover()` 只负责收集与重排，补报数量本身由调用方展示。

**触发路径**：模型工具 `schedule_create` / `schedule_list` / `schedule_cancel`（`src/personal-tools.ts`）与 CLI `/remind <时间> <内容>`、`/reminders`、`/unremind <序号>` 共用同一 Scheduler。到点后 CLI 与 serve 都经 `dispatchScheduledReminder()`（`src/proactive-reminders.ts`）分派：一次性提醒内部级别为 `high`，周期提醒为 `normal`；先经 `AttentionGate.decide()`，被拒时返回 `quiet_hours` 或 `cooldown` 且不触发内部回调与外推；放行后执行内部回调（CLI 打印并在原会话 `router.post()` 一条 `timer` 事件；serve 广播提醒事件并同样投递事件），再调用 `dispatchExternal()` 外推；两段各自隔离异常，函数返回 `dispatched` 只表示流程走过，不代表真实送达。CLI 与 serve 的触发都带稳定 `triggerId = timer_<id>_<at>`，供下游准入/幂等使用；注入 Outbox 时 `dispatchScheduledReminder` 另带 `dedupeKey = sched:<id>:<rm.at>`（未显式提供时退回 `sched:<id>:<nowMs>`），供外推去重，不改变 gate/冷却/返回语义。

**文件监听**（`src/watcher.ts`，CLI `/watch <路径>`、`/watches`、`/unwatch <序号>`）：使用 `fs.watch`（`persistent:false`、`unref()`），不做轮询与递归；路径不存在、重复监听同一绝对路径时明确失败；按 `item.id:filename` 以默认 400ms 去抖；事件映射为 `change`（已修改）、`appear`（新建/重命名）、`gone`（已删除）；watcher 自身出错时自动取消该监听。当前 CLI 监听事件只做本地提示，不投递给 Router，也不落盘、不跨重启恢复；serve 未接入 Watcher。

### 2. AttentionGate：免打扰、冷却与隔夜收件箱

`src/proactive.ts` 的 `AttentionGate`：

- **默认值**：`quietHours` 默认 `{ start: "23:00", end: "08:00" }`，传 `false` 关闭；`cooldownMs` 默认 `5 * 60_000`（5 分钟）。
- **静默判定** `isInQuietHours(now, quiet)`：时间非法或起止相同视为未开启；`start < end` 为同日区间 `[start, end)`；`start > end` 为跨零点区间（如 23:00–08:00）。
- **`decide(sourceKey, title, body, urgency = "normal", now)`**：
  - `critical` 可穿过内部静默；非 `critical` 在静默时段被推入 `deferred` 并返回 `{ allowed:false, reason:"quiet_hours" }`。`deferred` 是有界队列，上限 100 条，超出时丢弃最旧的。
  - 非静默时段内，仅 `normal` 受同 `sourceKey` 冷却约束：上次放行距现在不足 `cooldownMs` 时返回 `{ allowed:false, reason:"cooldown" }`；`high`/`critical` 不受冷却抑制。
  - 放行时记录该 `sourceKey` 的放行时间并返回 `{ allowed:true }`；被静默或冷却拒绝不更新该时间。
- **隔夜收件箱接口**：`listDeferred()` 返回副本；`drainDeferred()` 清空并返回；`acknowledgeDeferred(items)` 只移除调用方确认消费的那批条目（按对象引用），供早报在生成成功后确认；`getQuietHours()`/`setQuietHours()` 支持运行期调整。
- **与外推的分工**：`AttentionGate` 只管内部提醒；`ProactiveButler.dispatchExternal(payload, now)` 对**所有**级别（含 `critical`）在静默时段直接返回 `[]`——不入队、不调用通知器、不留下 pending；`critical` 只保留穿透内部闸门的能力。非静默时段才交给 `OutboundNotifier.send({ ...payload, urgency })`，并捕获异常返回 `[]`。因此「隔夜静默收件箱」只收纳内部通知，不收纳外推。

与迁移前 `docs/ROADMAP.md` P23 的方向一致；本文以 `AttentionGate.decide()` 与 `dispatchExternal()` 的源码行为为准：前者 `normal` 才有冷却、后者夜间对所有级别静默。

### 3. ProactiveButler：早晚节律与目标心跳

`ProactiveButler` 构造时接收 `todoStore`、`memoryStore`、`scheduler`、可选 `llm`（mock 形态不传）与 `config.proactive`；`start()` 启动每 60 秒一次的轻量 `setInterval`（`unref()`），`stop()` 停止；测试可显式传时间调用 `tick(now)`。`getStatus()` 返回 `enabled`、`quietHours`、`morningBriefingTime`（默认 `"08:30"`，`false` 关闭）、`eveningReviewTime`（默认 `"21:30"`，`false` 关闭）、`deferredCount`、`feedSources`、`outboundChannels`；`configure(patch)` 热更新上述字段并重建通知器。

**tick 语义**：

- `tickRunning` 为真时重叠调用立即返回 `[]`，不另起扫描；外层 `finally` 释放标志。`runTick()` 内会 `await flushOutbound()`，因此慢速外推未落定时本次 tick 仍未结束、重入仍被挡住；下一个 60 秒定时器或并发调用如果此时到达，会因标志仍为真而跳过本轮，不等待上一个 tick。
- `enabled === false` 时返回 `[]`。早晚各自以本地日期键 `lastMorningDay`/`lastEveningDay` 去重：仅当当前分钟落在 `[目标时刻, 目标时刻 + 15]` 内、当日尚未发送、且**当前不在免打扰时段**时才尝试生成；生成抛错不占用当日名额也不让巡检失败；生成成功后先写当日标记，再经 `gate.decide("briefing:morning:<day>", ..., "normal", now)` 判定，放行才 `onNotify`（异常隔离）并 `await dispatchExternal(...)`（异常隔离）。早报、晚复盘、目标心跳彼此独立，一个环节异常不阻断其余环节；`runTick()` 最后的 `flushOutbound()` 等待已排队的后台外推落定。
- 免打扰时段内即使已过目标时刻也不生成、不投递、不占用当日名额；静默结束后若仍在 15 分钟窗口内可补发。超过窗口（如进程整天未运行）当日不补发早晚简报。

**早间简报** `generateBriefing("morning", { now, polish })`：开头先快照 `gate.listDeferred()`；并发启动外部订阅聚合；本地读取未完成待办（含今日到期/逾期与高优待办，最多取 6 条重点）、活跃长期目标、未来 24 小时定时提醒与 `persona` 层 `focus` 类记忆；拼装固定标题 `# 早间简报 · <日期> <星期>` 及「当前主线」「隔夜静默收件箱」「未来 24 小时日程提醒」「外部日历 · 今日及未来 24 小时」「订阅资讯」「今日待办重点」「进行中的长期目标」等小节；等待外部分段（异常时降级为空，不影响本地内容）；`polish: true` 且接入真实模型时调用 `appendModelAdvice()` 追加一句建议——模型抛错、空返回或未接入模型时**保留本地正文**，属降级生成成功。只有完整生成后才 `acknowledgeDeferred(快照)`：生成中途真实失败（如前置待办/记忆读取抛错）则不确认，条目保留到下次。手工生成（CLI `/briefing`、`GET /briefing`）也会确认其展示过的快照，但不经过 gate 与外推；只有定时 tick 路径才按 gate 放行并外推。

**晚间复盘** `generateBriefing("evening", { now, polish })`：标题 `# 晚间复盘 · <日期> <星期>`；汇总当日完成待办、明日顺延关注（未完待办）与当日随手记（含消费合计，若存在）；可选 `polish` 模型小结（异常时保留本地正文）；不消费隔夜收件箱。

**长期目标心跳** `checkGoalHeartbeats(now)`：

- 只扫描 `active` 目标；基线为 `lastCheckedAt ?? createdAt`，间隔为 `max(1, checkEveryDays) * 86_400_000` 毫秒；未到期跳过。
- 逐目标：先读关联未完成待办（读取失败则本周期不占位、下轮可重试）；格式化提醒；先把 `lastCheckedAt` 写为 `now` 占位；调用 `gate.decide("goal:<id>", title, summary, "normal", now)`。
- 判定抛错时撤销占位，恢复为旧 `lastCheckedAt`（缺失时用 `createdAt`，不写 `undefined`），随后 `continue`，使同周期后续扫描可重试并送达；撤销写回自身失败时只保证不阻断其他目标，不能保证重试。巡检时间持久化失败发生在 gate 判定之前，本轮不进入 gate。
- 判定为静默（`quiet_hours`）时条目已进入 `deferred`，占位保留，次日早报合并；判定为冷却（`cooldown`）时被抑制，占位保留，需等下一个巡检周期。放行时加入返回列表，调用 `trackExternal()` 排入后台外推（不阻塞同步 API，`flushOutbound()` 可等待），并调用 `onNotify`（异常隔离，不阻止已排队外推与后续目标）。单个目标的存储异常被隔离，其他目标继续。
- `POST /proactive` 带 `{"action":"heartbeat"}` 时同步触发 `checkGoalHeartbeats()`，返回脱敏截断后的 `{ ok:true, notices }`。

### 4. 外部信息源：有界、只读、逐源隔离

`src/feed-sources.ts`：

- **格式与解析**：零依赖识别 ICS（响应以 `BEGIN:VCALENDAR` 开头）与 RSS/Atom/RDF（含 `<rss`/`<feed`/`<rdf:RDF`），否则返回 `无法识别的订阅格式`。`parseIcs()` 只解析 `VEVENT` 的最小字段集（`UID`、`SUMMARY`、`DESCRIPTION`、`LOCATION`、`DTSTART`/`DTEND`、`DURATION`、全天标记），不展开 `RRULE`；`parseIcsDateTime()` 拒绝不存在的日期/时间，全天事件按本地零点，`TZID` 按本地时间近似，`Z` 按 UTC。`parseFeed()` 解析标题、链接、发布时间与摘要，仅取最新条目。
- **拉取边界**：`fetchFeedSources(sources, timeoutMs = 4000)` 并发拉取，每个源独立 4 秒 `AbortController` 超时、独立 `redirect: "manual"` 不跟随重定向、独立 `readLimitedText(res, 3 * 1024 * 1024)`（3 MiB，声明的 `Content-Length` 与流式累计均受限，超限即取消流并报「响应内容过大」）；非 2xx 报 `HTTP <状态>`。`fetchFeedSource()` 永不抛出，失败返回 `{ url, ok:false, error }`；错误文案只保留白名单安全文案或 `HTTP NNN`，避免回显带令牌的订阅地址。
- **早报聚合**：`buildExternalSections()` 取本地当日 0 点至 `now + 24h` 窗口内的 ICS 事件（全天优先、按开始时间排序），RSS/Atom 每条源按 `limit`（默认 8，夹在 1–20）取条目；标题/地点/摘要经 `output-safety.ts` 的 `neutralizeInlineMarkdown()` 与长度截断，链接仅接受 `safeHttpUrl()` 通过的 http(s) 地址并编码为 Markdown 目标。单个坏源、HTTP 错误或超时只让该源无输出，不阻断其他源与早报；`feedSources` 为空时不做网络拉取。`label` 字段当前只校验与保存，尚未在早报段落中展示。
- **配置约束**：`feedSources` 最多 20 个；`url` 为 http(s) 且长度不超过 2048（`proactive-admin.ts`）；`kind` 可留空由内容识别或指定 `ics`/`feed`（实际仍按响应内容判定）；`limit` 为 1–20 的整数。

### 5. 外部推送：四通道协议、失败隔离与诚实回执

`src/outbound-notifier.ts`：

- **通道与协议**：`bark`（`GET <webhook>/<标题>/<正文>`，`critical` 映射 `level=critical`、`high` 映射 `level=timeSensitive`）、`feishu`（自定义机器人 `POST` JSON 文本消息）、`wecom`（群机器人 `POST` markdown 消息）、`telegram`（`POST` HTML 文本，`disable_web_page_preview:true`）。标题/正文按通道做单行化、HTML/Markdown 转义、`safeHttpUrl` 过滤与长度截断（如 Bark 标题 80/正文 400，飞书/企微/Telegram 正文 1500），不在代理对中间截断。
- **`send(payload)`**：先按通道 `minUrgency`（缺省不限；`normal < high < critical`）过滤，再 `Promise.all` 并发推送；每通道 5 秒超时、`redirect:"manual"`、响应正文最多 256 KiB；任一通道失败只体现在自己的 `OutboundResult`，不抛出、不影响其他通道。`send(payload, opts?)` 保持原行为；`channelsFor(payload)` 返回满足阈值的通道副本，`sendTo(payload, channels)` 只向给定子集并发发送，供 Outbox 只补发未成功通道。`test(channel)` 用固定测试消息单通道发送。
- **业务层结果**：HTTP 2xx 不直接等于成功——Bark 检查 `code` 是否为 200；飞书检查 `code`/`StatusCode` 是否为 0；企微检查 `errcode`/`code` 是否为 0；Telegram 检查 `ok:false`；非 2xx 响应正文不原样回显（只保留结构化机器人响应中的简短说明或 `HTTP N`）。未知类型的通道在结果中报错，不影响同批其他通道。
- **脱敏**：`redactChannel()` 把完整 webhook、`href`、`host+path+query`、`host+path`、`path+query`、非根 `pathname`、去掉尾斜杠的基址以及长度 ≥4 的查询参数值替换为 `[webhook]`/`[redacted]`，再做 200 字符截断；错误对象不回传 webhook 或查询参数。
- **回执语义**：`OutboundResult.ok` 只表示该次 HTTP 请求符合协议成功条件；`dispatched` 或已排队、回环假服务成功均**不证明**第三方服务最终展示给用户。未注入 Outbox 时保持原有即时发送、无重试；注入 Outbox 后的重试与去重见下节，仍不提供回执查询、跨进程锁或第三方展示保证。

<a id="outbox-contract"></a>

**持久 Outbox 与重试 dispatcher（`OUTBOX-01`）。** [`src/outbox.ts`](../../src/outbox.ts) 的 `DurableOutbox` 是可选的主动外推持久发件队列；`ProactiveButlerDeps.outbox` 注入后生效，CLI 与 `serve` 默认在状态目录创建 `outbox.json` 并注入。未注入时 `dispatchExternal`、`flushOutbound` 与 `outbound.send` 行为完全不变，`dedupeKey` 被忽略。

- **状态机与文件。** 条目记录 `id`、`dedupeKey`、`kind`、`title`、`body`、`urgency`、`createdAt`、`attempts`、`nextAttemptAt`、`status`（`pending`/`delivered`/`dead`）、`deliveredChannels`、`targetChannels`、可选 `permanentFailures`/`lastError`/`updatedAt`/`deliveredAt`。文件为 `{ version: 1, entries }`，0600、同目录临时文件 + `rename` 原子写；损坏/非法 JSON/非法结构按空队列启动并设 `loadWarning`、下次写入前备份 `.corrupt`，备份失败则不写；部分非法条目仅丢弃非法项。**绝不存储 webhook/URL/secret**；通道只用不可逆短哈希 key（`channelKey = sha256(kind + "\n" + webhook.trim())` 前 16 位）记账，`lastError` 先经 notifier 按 webhook 脱敏，再由 `sanitizeOutboxError()` 对完整 URL、Authorization/Bearer、凭据键值、查询串、长路径段与 ≥24 字符随机串二次脱敏并截断到 200 字符。
- **入队与去重。** `dispatchExternal(payload, now)` 在免打扰检查之后：夜间对所有级别直接返回 `[]`，**不入队、不发送、不产生 pending**；有可用目标通道时按 `dedupeKey`（调用点：早报 `briefing:morning:<YYYY-MM-DD>`、晚复盘 `briefing:evening:<YYYY-MM-DD>`、目标心跳 `goal:<goalId>:<nowMs>`、提醒 `sched:<reminderId>:<rm.at>`；未传时用 `manual:<内容哈希>:<本地日期>`）幂等入队，新条目立即尝试一次；同 `dedupeKey` 已 `pending`/`delivered`/`dead` 一律返回旧条目——`delivered`/`dead` 不重发，`pending` 在退避窗口内不重试、到期后允许重试；dead 不重入，直到终态条目被 `maxEntries` 清理后该 key 才可重新入队。当前没有满足 `minUrgency` 的通道时直接返回 `[]`、不制造无目标 pending。
- **通道级结果与重试分类。** 每次尝试按当前配置重算目标通道，跳过 `deliveredChannels` 与 `permanentFailures`；只有未成功且未永久失败的通道会被发送。`isRetryableFailure()`：无 HTTP 状态（网络/超时/中止）、HTTP 408/429/5xx 可重试；其它 4xx/3xx 与 HTTP 200 业务字段失败为永久失败。全部目标成功 → `delivered`（记 `deliveredAt`、清 `lastError`）；剩余目标全部永久失败 → `dead`；仍有可重试通道时，`attempts` 达到 `maxAttempts` 或 `at - createdAt >= ttlMs` → `dead`，否则保持 `pending` 并按 `retryDelaysMs[min(attempts-1, len-1)]` 设置 `nextAttemptAt`。永久失败通道后续不再被选中；若之后重试成功使剩余仅剩永久失败，条目为 `dead` 而不是 `delivered`。
- **默认边界与 dispatcher。** 默认 `maxAttempts=5`（含首次）、`retryDelaysMs=[60s, 5m, 15m, 30m, 60m]`、`ttlMs=12h`（覆盖 23:00–08:00 一个免打扰夜晚，避免晚间失败的 pending 在早晨被 TTL 清掉）、`maxEntries=500`。`prune(now)` 把达到 TTL 的 pending 标 `dead` 并淘汰超量终态（最老 `createdAt` 优先；全部 pending 时保留 pending、允许暂时超限，不静默丢未送达消息）。`start()` 在注入 outbox 时额外启动 15 秒 `unref` 定时器调用 `dispatchOutbox(now)`（`stop()` 一并清理）；`dispatchOutbox` 在静默期直接返回 `[]`，不 prune、不增 `attempts`、不改 `nextAttemptAt`；否则逐条处理到期 pending，`inFlightOutbox` 防止与 `dispatchExternal` 并发重发同一 `id`，单条异常隔离。`flushOutbound()` 仍只等待 `pendingExternal`，不等待 dispatcher 轮次。
- **至少一次与失败边界。** 入队后立即尝试一次，因此首次尝试仍保持 `await` 返回 `OutboundResult[]` 的旧形状；重试由 dispatcher 后台推进。发送成功但 `markAttempt` 落盘前进程崩溃，可能重发已成功通道或重复触达；`enqueue`/`markAttempt` 落盘失败不抛错（记录 `getPersistError()`，内存态继续），崩溃可能丢最近状态；无跨进程文件锁，同一状态目录被 `serve` 与 `cli` 同时长驻写为 last-writer-wins；通道配置变化会改变目标集合/`channelKey`，旧通道记录不再匹配。`delivered` 只表示按协议成功，不证明第三方展示；dead 后不再补发。Outbox 不保存 `lastMorningDay` 等节律标记，站内 `onNotify` 在重启窗口内仍可能重复，外推由 `dedupeKey` 在终态保留期内抑制。

### 6. 出站安全预检（`src/network-safety.ts`）

所有 RSS/ICS 拉取与 webhook 外推在发请求前调用 `assertSafeOutboundUrl(url)`：

- 仅允许 `http:`/`https:` 且必须有主机名；拒绝 URL 内嵌 `username`/`password`。
- 对字面量 IP：拒绝 IPv4 的 `0/8`、`10/8`、`127/8`、`100.64/10`、`169.254/16`、`172.16/12`、`192.0.0/24`、`192.168/16`、`198.18/15` 与 `224/4` 以上；拒绝 IPv6 的 `::`、`::1`、ULA（`fc00::/7`）、链路本地（`fe80::/10`）、组播（`ff00::/8`）、NAT64（`64:ff9b::/96` 与 `64:ff9b:1::/48`）、6to4（`2002::/16`）、Teredo（`2001:0000::/32`）、IPv4-mapped/compatible 中内嵌的私网地址，以及所有非全球单播（`2000::/3` 之外）地址。
- 对域名：`localhost`/`*.localhost` 拒绝；生产模式（非 `VITEST`）通过 `dns.lookup(host, { all:true })` 解析，解析失败、无结果或**任一**解析地址为上述私网/特殊地址即拒绝。`VITEST` 测试模式为回环/Mock 放行本机与私网并跳过 DNS 解析，但协议与凭据限制仍然生效。
- 响应读取 `readLimitedText()` 同时检查声明长度与流式累计字节，超限立即取消。
- **能力边界**：这是预检而非完整隔离——校验用的 DNS 解析与实际 `fetch` 的连接地址不是同一次固定结果，**不能防御 DNS rebinding**；未逐一覆盖全部特殊地址段；真实部署中的 HTTP 代理、容器网络与 IPv6 环境可能让实际出站路径与本地判断不同；`redirect:"manual"` 只表示不自动跟随，遇到 3xx 按失败处理。

### 7. 设置接口：严格 PATCH、脱敏、落盘与回滚

`src/proactive-admin.ts`、`src/server.ts`、`src/config.ts`：

- **读取**：`GET /proactive` 返回 `sanitizeProactiveStatus()`：`enabled`、`quietHours`、早晚时刻、`deferredCount`、`feedSources`（不透明 `id = f-<序号>-<HMAC 前 12 位>`、`label`/`kind`/`limit`、`maskedUrl` 只保留协议与主机）、`outboundChannels`（`id = c-...`、`kind`/`label`/`minUrgency`、`maskedWebhook` 只保留协议与主机）与 `deferred`（标题截 200、正文截 500 的隔夜收件箱摘要）；不返回真实 URL、webhook 或查询参数。`GET /briefing?kind=morning|evening&polish=1` 生成并返回简报（`polish=1` 且接入真实模型时附加模型建议）。
- **写入校验** `parseProactivePatch(raw, current)`：请求体必须是普通对象且非空；顶层只允许 `enabled`、`quietHours`、`morningBriefingTime`、`eveningReviewTime`、`feedSources`、`outboundChannels`，未知字段 400；`quietHours` 为 `false` 或合法 `{start,end}`（`HH:MM`）；早晚时刻为合法 `HH:MM` 或 `false`；`feedSources`/`outboundChannels` 必须是数组且各最多 20 项；条目只允许其声明字段；携带 `id` 时必须与当前列表按序号与内容计算的不透明 ID 匹配，否则 400「条目 id 已失效，请重新加载设置」（防伪造与跨版本覆盖）。
- **secret 语义**：订阅源 `url` 与通道 `webhook` 省略、或为空串且存在同 id 旧项时保留旧值；新增项必填；新值必须是长度 ≤2048 的 http(s) URL；把当前脱敏值（`maskedUrl`/`maskedWebhook`，含归一化等价写法）写回会被 400 拒绝，不会用掩码覆盖真实密钥；显式给出不同的真实值则替换。通道 `kind` 新增必填，已有通道不能改类型（需删除后重加）；`minUrgency` 可设 `normal`/`high`/`critical` 或清空。严格按隐藏字段拒绝未知键，避免客户端拼写错误悄悄丢失设置。
- **保存**：`POST /proactive` 应用 patch 后，若实例带 `stateDir`，调用 `saveProactiveConfigToDisk()` 把完整的 `proactive` 配置写回 `config.json`：保留其他配置与已有 `proactive` 其他字段；已存在的 `config.json` 无法解析或根节点非对象时**拒绝覆盖**并抛出（磁盘损坏字节保持原样）；临时文件为同目录随机名 `config.json.<pid>.<随机>.tmp`，以 `0600`、`wx` 创建后 `chmod` 并以 `rename` 原子替换，失败时清理临时文件并保留旧盘。成功返回 `{ ok:true, status:<脱敏状态>, persisted:true }`；无 `stateDir` 时 `persisted:false`。保存失败时恢复请求前的内存配置快照（含 gate、通知器、订阅源与通道）并返回 500「主动设置保存失败，旧配置未变」；校验类错误按 `ProactiveRequestError.status` 返回 400。人工把损坏文件恢复为合法 JSON 后，保存可重新成功并同时更新运行实例与磁盘。
- **请求体边界**：`POST /proactive` 使用独立小限额 `readSmallBody()`，按 UTF-8 字节流累计 64 KiB（65,536 字节）：恰好 65,536 字节进入 JSON 解析与业务校验（超长字段等仍由 schema 返回 400）；65,537 字节（即使无 `Content-Length`、分块到达）即返回固定 `413`「请求体过大」，随后正常 GET 与心跳请求仍可用。这是该路由的边界，不等同于所有 API 的通用限额：其他路由使用 `readBody()` 的 10,000,000 字节上限（`/upload-doc` 另有解码后 8 MB 检查），不共享 64 KiB 限额（其他路由细节见 [SPEC-0005](SPEC-0005-clients-sync-and-tools.md)）。
- **前端交互边界**（`apps/web/src/legacy/controller.js`）：主动管家设置页有 `proactiveDirty` 未保存标记与 `proactiveBusy` 保存中标记；有未保存输入时离开设置视图会经内置弹窗确认，重新读取时若已脏也先确认放弃；保存中禁用保存/重读；输入框以「留空保留」占位表达省略 secret，不在前端回显真实 webhook；通道类型变更需删除后重加；检查更新只发 GET 并保留未保存输入。前端防线是交互层保护，不能替代后端的严格校验、脱敏与回滚。

## 失败、并发与恢复语义

- **提醒恢复**：`schedules.json` 是单文件原子写，重启能恢复仍有效的提醒并补报错过的；但进程在触发后、落盘前被杀可能重复或漏掉一次触发，无跨进程去重；`stopTimers()` 不清磁盘、`clear()` 才清空；`/remind` 的 `triggerId` 让下游可幂等，但调度器自身不保证 exactly-once。
- **节律**：`tick` 重入直接返回空；正在执行的外推使 tick 保持 pending；早晚各自每日最多一次，失败不占当日名额；`lastMorningDay` 等标记只在内存中，进程在生成后、落盘/外推前被杀可能当日重复生成站内通知；注入 Outbox 时外部推送由 `dedupeKey` 在终态保留期内抑制，未注入时仍可能重复；免打扰期间不生成也不补发。
- **心跳**：逐目标隔离；gate 抛错按「恢复旧 `lastCheckedAt` 值再重试」处理；读待办失败不占位；巡检时间写失败本轮不进入 gate；占位写回与撤销、以及 `onNotify` 与外推均非事务。若撤销写回自身失败，该目标可能停留在已占位状态而不会在同周期重试。并发早报各自持有快照时可能都把同一条 deferred 纳入，不做跨请求去重。
- **外部源**：单源失败静默为空，不重试；响应大小与超时有界；DNS/代理/DNS rebinding 残余见上节；不保证所有 ICS 时区、重复规则或畸形 feed 都被正确解析。
- **外推**：未注入 Outbox 时保持无重试、无队列持久化；注入后为本地持久、通道级有界重试、至少一次，不保证恰好一次或第三方展示；夜间对所有级别严格静默，因此夜间 critical 也不会外推、不入队待发；单个通道的失败、超时与业务错误只记录在该通道结果中，`dispatchExternal` 不把失败抛给调用方；`onNotify` 抛错不影响已排队外推。临时失败重试耗尽、TTL 过期或永久失败后条目为 `dead` 且不再补发；落盘 best-effort、无跨进程锁。
- **设置**：`config.json` 的 `proactive` 合并写是单文件原子替换，但内存配置与磁盘文件不是同一事务——磁盘保存失败会回滚内存，进程在保存中途被杀可能留下旧盘或新盘之一；损坏配置拒绝覆盖；`POST /proactive` 只保存主动管家字段，不同步/不覆盖其他配置写入者。

## 验收与未覆盖

- 可重跑回归（Vitest，离线、临时目录、`node:sqlite` 内存库、回环 HTTP 假服务与依赖注入）：`test/proactive-p11.test.ts`（跨零点/同日免打扰、critical 穿透、夜间心跳入盒→次日早报合并、晚复盘、HTTP `/briefing` 与 `/proactive`）、`test/proactive-p23.test.ts`（早报合并 ICS 与 RSS、手动生成不外推而定时放行后投递、夜间所有 urgency 严格静默与 `minUrgency`、四通道并发与单通道失败隔离、`saveProactiveConfigToDisk` 保留字段与 0600）、`test/proactive-p23-output.test.ts`（四通道 HTTP-200 业务错误不泄露 webhook、成功信封与数值字符串、非 2xx 不原样回显、Bark 挂起中止、错误脱敏与截断、Markdown/HTML 中和与安全 URL、按通道转义、代理对不截断、危险链接丢弃）、`test/proactive-p23-security.test.ts`（协议与凭据拒绝、测试外私网/本机拒绝、声明与流式响应体有界、状态脱敏、严格部分更新与省略/替换/删除、未知键/掩码回写/伪造 id 拒绝、提醒分派级别与失败隔离、损坏/非对象配置拒绝覆盖、HTTP 保存/省略 secret/磁盘失败回滚/请求体边界）、`test/proactive-p23-reliability.test.ts`（`onNotify` 失败不阻断外推与后续目标、逐目标存储与 gate 故障隔离、重叠 tick 跳过与慢外推保持 pending、gate 抛错后同周期重试且不重复、巡检时间写失败重试、降级早报仍确认快照、生成失败保留 deferred、并发生成快照不丢失）、`test/outbox.test.ts`（状态机/持久化/损坏降级、同键去重、部分成功只重发失败通道、永久失败/`maxAttempts`/TTL、重启续发、免打扰保留与静默结束后重试、通道/错误脱敏且 webhook 不落盘、提醒与心跳 `dedupeKey` 传递）、`test/scheduler.test.ts`（时间解析、到点一次、取消、每日重复自动排下一次、按序号取消）、`test/watcher.test.ts`（路径不存在失败、重复拒绝、修改去抖、按序号取消）。
- **历史证据（非本轮执行）**：迁移前 `docs/ROADMAP.md` 记录 P23 的四个测试文件分别为 `proactive-p23.test.ts` 4 条、`proactive-p23-output.test.ts` 14 条、`proactive-p23-security.test.ts` 10 条、`proactive-p23-reliability.test.ts` 9 条；历史全套 `npm test` 为 37 个文件、349 通过 / 2 跳过，并记录类型检查、构建、调度批处理探针与四视口浏览器回归当时通过。这些数字来自历史文档、环境与代码基线已变化，**不是本轮结果**，汇总见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。本轮迁移实际运行了全量 `pnpm test`（包含上述四个 P23 测试文件，当前 4 / 14 / 10 / 9 条均通过；总计数见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)），但没有重跑真实公网源、第三方收件端或浏览器/真机验证。
- **未覆盖（真实环境，转入 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)）**：真实公网 ICS/RSS 源（含复杂时区、重复规则、畸形/超大响应、真实证书与慢服务）；真实 Bark/飞书/企微/Telegram 收件端的展示、限流与业务错误码；真实 DNS rebinding、特殊地址段、HTTP 代理与 IPv6 网络的出站行为；macOS/Android 真机与休眠唤醒后的定时/投递；跨进程/多实例定时去重、跨进程文件锁与强杀/断电后的 Outbox 恢复。P23/Outbox 测试中的故障、慢服务、模型失败、损坏文件与外推均为受控注入或本地回环，`dispatched`、HTTP 200、`delivered` 或已排队不证明第三方送达；前端交互的历史无头 Chrome + dummy 假响应验证不能替代真实浏览器与真实保存路径验收。
