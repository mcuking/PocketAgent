---
id: ADR-0007
type: adr
title: 外部订阅与推送有界降级，出站安全只做预检
status: accepted
date: 2026-12-27
summary: 单源/单通道失败隔离、请求响应有界、回执只证流程推进；网络预检不宣传为完整 SSRF 隔离。
related: [SPEC-0004, ADR-0008, IDEA-0003, VER-0003]
---

# ADR-0007：外部订阅与推送有界降级，出站安全只做预检

> **回溯建档**：本决定依现存源码 `src/feed-sources.ts`、`src/outbound-notifier.ts`、`src/network-safety.ts`、`src/proactive.ts`、`src/proactive-admin.ts`、`src/proactive-reminders.ts`、`src/config.ts`、`src/server.ts`、`test/proactive-p23*.test.ts` 与迁移前 `docs/ROADMAP.md` P23、`docs/IMPLEMENTATION.md` P23 节重建，不是历史评审或批准记录。迁移前文档未记录精确提交与拍板日期，本文不补造。

## 背景、驱动因素与边界

P23 给主动管家加入两类外部交互：

1. **只读外部信息源**：早间简报需要把用户的 ICS 日历（只读链接）与 RSS/Atom 订阅聚合进来。来源在公网、质量参差，可能慢、超时、返回超大响应、畸形内容或错误状态；单个坏源不能拖垮整份早报。
2. **外部推送**：把重要提醒同步推送到 Bark、飞书自定义机器人、企微机器人、Telegram Bot。Webhook 地址通常内嵌设备密钥或机器人令牌；第三方接口可能 HTTP 200 但业务失败、可能挂起、可能返回错误页；单通道失败不应阻断其他通道与本地展示。

这两类功能都要求发出真实的出站 HTTP 请求，因此带来 SSRF、凭据泄露、响应放大、无限等待与"把已尝试当已送达"的风险。同时，项目红线是生产依赖仅 `zod`、不引入常驻基础设施、不把个人 webhook/密钥写入仓库与发布包，设置还要能在 Web 设置页安全编辑。调研时也认真考虑过"不做外部集成"或"做成完整网关"等方向，下面逐项说明取舍。

## 备选方案及取舍

### 备选 A：无界直连，单源/单通道失败即整轮失败

做法：直接 `fetch` 用户填的 URL 与全部 webhook，不设或只设很宽松的超时与大小上限；任一源或通道失败就让简报/推送报错；错误原样回显到 API/日志。

问题：一个慢源或挂起通道就能让早报与 tick 卡住，拖慢其他节律；恶意或异常的大响应可耗尽内存/磁盘；错误页或异常文本可能回显带令牌的 URL；第三方 HTTP 200 的业务失败会被当成成功。淘汰。

### 备选 B：引入完整反向代理、企业级 SSRF 网关或外部队列

做法：所有出站走专用代理，或在网络层做出口白名单；用消息队列/重试服务保证推送送达。

优点：若面向多租户或生产平台，这是更完整的方向。

淘汰原因：需要新的常驻基础设施与运维面，违背极简依赖与本地优先；本项目是个人助理，出站目标数量少且用户是信任边界内的配置者。当前需要的只是"有界、隔离失败、诚实回执"，不值得为此引入平台组件。未来若需要、且有真实需求证据，应另立 ADR 并做成本评估。

### 备选 C：有界拉取 + 逐源/逐通道故障隔离 + 网络预检 + 脱敏诚实回执（选中）

做法：每个源/通道独立超时与响应上限、失败只影响自身；出站前做协议/凭据/私网地址预检并禁止自动跟随重定向；四通道分别适配协议并核对业务成功字段；错误脱敏、回执不宣称送达；设置写入严格校验、脱敏与失败回滚。

收益：无需新依赖即可满足当前个人使用；坏源、慢通道、单通道协议失败与模型失败都不会阻断其他环节；凭据不因回执或错误泄露；设置损坏不被覆盖。代价：预检不是完整 SSRF 隔离，DNS rebinding 与代理环境残余未解；无重试/送达保证；需维护逐通道协议与业务码。

### 备选 D：把 HTTP 2xx 或"已派发"当作送达并自动重试

做法：只要请求发出或返回 2xx 就记为成功，失败时自动多次重投。

淘汰原因：Bark/飞书/企微/Telegram 均可能在 HTTP 200 内返回业务失败（如 Bark `code != 200`、飞书 `code != 0`、企微 `errcode != 0`、Telegram `ok:false`），只看状态码会制造虚假送达；自动重试在无幂等键与无回执查询的情况下可能重复打扰用户，且没有持久队列支撑跨重试的可靠投递。当前选择不自动重试，把"流程推进"和"第三方最终展示"分开表述，残余风险交给真实环境验证与用户可见的失败结果。

## 决定

1. **外部订阅有界**：`feed-sources.ts` 每个源独立 4 秒超时（调用方可在 `fetchFeedSources(sources, timeoutMs)` 覆盖）、`redirect:"manual"`、响应正文上限 3 MiB（声明长度与流式累计都检查，超限取消流）；非 2xx 视为失败；`fetchFeedSource()` 永不抛出，错误只返回安全文案或 `HTTP NNN`；坏源/超时/格式不识别返回空内容，不阻断其他源与早报。ICS 只解析 `VEVENT` 最小字段集，不展开 `RRULE`；RSS/Atom 每条源最多取 `limit`（默认 8，1–20）条。
2. **外推逐通道隔离**：`outbound-notifier.ts` 支持 Bark、飞书、企微、Telegram 四种协议；每通道独立 5 秒超时、`redirect:"manual"`、响应最多 256 KiB；`send()` 按 `minUrgency` 过滤后并发执行，单通道失败或未知类型只体现在该通道的 `OutboundResult`，不抛错、不阻断其他通道；`test(channel)` 用于单通道连通性测试。`ProactiveButler.dispatchExternal()` 捕获外层异常并返回 `[]`。
3. **诚实回执**：`postOutcome()` 对 HTTP 2xx 继续检查各通道业务成功字段；非 2xx 不原样回显代理错误页，只保留结构化机器人响应中的简短说明或 `HTTP N`。`OutboundResult.ok`、调度返回 `dispatched` 或"已排队"只证明流程推进，不证明第三方最终展示；回执与错误最多截 200 字符，先脱敏再截断。
4. **凭据脱敏**：`redactChannel()` 将完整 webhook、`href`、`host+path+query`、`host+path`、`path+query`、非根 `pathname`、去尾斜杠基址与长度 ≥4 的查询参数值替换为 `[webhook]`/`[redacted]`。`GET /proactive` 只返回协议与主机（`maskedUrl`/`maskedWebhook`）和不透明 HMAC 短 ID；`POST /proactive` 省略 secret 保留旧值，拒绝把掩码值（含归一化等价写法）写回，显式新值才替换；错误不回显 webhook 或查询参数。
5. **出站预检**：`network-safety.ts` 的 `assertSafeOutboundUrl()` 只允许 `http(s)`、拒绝内嵌凭据、私网/回环/链路本地/组播等 IPv4 字面量、IPv6 的 ULA/链路本地/组播/NAT64/6to4/Teredo/非全球单播与内嵌私网地址；生产模式解析域名并拒绝解析到这些地址的目标；`redirect:"manual"` 不自动跟随。`VITEST` 测试模式为回环/Mock 放行本机/私网并跳过 DNS，但协议与凭据限制仍生效。
6. **明确不防御 DNS rebinding**：校验时 `dns.lookup` 的结果不被固定为实际连接地址，`fetch` 会重新解析；不覆盖全部特殊地址段与真实代理环境。预检降低风险，不等于完整 SSRF 隔离，不以此宣称绝对安全。
7. **夜间外推严格静默**：`dispatchExternal()` 对所有级别（含 `critical`）在免打扰时段直接静默返回；`critical` 只穿透内部 `AttentionGate`。早报生成成功（含模型建议阶段降级为本地正文）后才确认开始时的 deferred 快照；前置真实失败不确认。
8. **设置写入边界**：`POST /proactive` 请求体上限 64 KiB（65,536 字节进入解析，65,537 字节返回固定 413）；`parseProactivePatch()` 严格白名单字段、校验类型/长度/数量/不透明 ID；`saveProactiveConfigToDisk()` 以 0600 临时文件 + `rename` 保留其他配置，损坏或非对象 `config.json` 拒绝覆盖；保存失败回滚内存快照并保留磁盘字节。`config.json` 与 `.env` 等跨文件写入不构成事务（隧道相关边界见 [SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)）。
9. **故障隔离与重入**：`tick` 运行中重叠调用返回空、外层 `finally` 释放；慢外推未结束时 tick 保持 pending；逐目标心跳隔离读取/格式化/持久化/判定/通知异常；gate 判定抛错时恢复旧 `lastCheckedAt` 以便同周期重试；`onNotify` 抛错不阻断外推与后续目标。不承诺生产环境发生过这些故障，回归均为依赖注入的防御验证。

## 后果

### 正面与获得的能力

- 外部依赖成为"可失败的附加能力"：源坏、通道挂、模型失败、通知回调抛错都不会让早报/提醒主流程整体停摆；本地内容与已生成结果仍可用。
- 没有任何新运行时依赖与常驻基础设施；远端协议与四通道格式都在仓库内可审计，测试可用本地回环假服务与注入复现，离线可跑。
- 凭据只存在运行期状态，状态查询与回执默认脱敏；写回掩码被拒，损坏配置不被覆盖，降低误操作泄露或丢配置的风险。
- 回执措辞与测试断言都区分"流程推进"与"送达"，避免用 Mock/回环成功冒充真实第三方验收。

### 负面、成本与残余风险

- **安全预检不是完整防护**：DNS rebinding 未防御；未穷举全部特殊地址段；真实代理、容器网络、NAT64/DNS64 与 IPv6 环境可能让实际出站与本地判断不一致；`fetch` 对代理环境变量的处理与 Node 版本/环境有关；出站仍依赖部署者的网络与进程信任边界。相关验证转入 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)。
- **无送达保证**：没有重试队列、幂等键、送达回执或跨请求去重；并发早报可能重复纳入同一 deferred 通知；进程在确认/外推之间被杀可能重复或漏发；`dispatched` 与 HTTP 200 都不能证明收件端展示。
- **格式覆盖有限**：ICS 不做完整重复规则/时区库展开，畸形 feed、编码异常或超大订阅只能按解析结果尽力而为；RSS/Atom 只取标题、链接、时间、摘要。
- **回执与错误语义有限**：非 2xx 只保留简短说明或状态码；部分机器人业务码可能未覆盖，成功判定依赖已实现的字段；错误脱敏基于已知 webhook 片段，无法保证覆盖第三方返回中与 webhook 无关的敏感信息。
- **运维与配置成本**：四通道协议变更需跟进；`minUrgency`、quietHours、`feedSources`/`outboundChannels` 的严格校验会增加设置失败面；64 KiB 仅限 `/proactive`，不是全局请求上限；多文件/内存与磁盘之间非事务。
- **测试与真实环境差距**：故障、慢服务、模型失败、损坏文件与 SSRF 拒绝多为注入或回环验证；真实公网源、真实 Bark/飞书/企微/Telegram 收件端、真实公网 DNS rebinding 与真机休眠投递均未执行端到端验收。

## 落地状态、迁移与复审触发条件

已落地：`src/network-safety.ts`（URL 预检与有界读取）、`src/feed-sources.ts`（ICS/RSS/Atom 解析与有界拉取）、`src/outbound-notifier.ts`（四通道与脱敏）、`src/proactive.ts`（`AttentionGate`、`ProactiveButler`、`dispatchExternal`、deferred 确认与心跳隔离）、`src/proactive-reminders.ts`（统一分派）、`src/proactive-admin.ts`（严格 patch 与脱敏状态）、`src/config.ts`（`saveProactiveConfigToDisk` 0600 原子写、拒绝覆盖损坏配置）、`src/server.ts`（`/proactive`、`/briefing`、64 KiB 小请求体）、`apps/web/src/legacy/controller.js`（设置页脏标记/确认/留空保留/禁用防重）。

迁移：新增配置字段向后兼容，旧 `config.json` 无 `proactive` 时使用默认值（免打扰 23:00–08:00、早报 08:30、晚复盘 21:30、无订阅源与通道）。历史 `docs/ROADMAP.md` 更早条目中"外部源解析入 `proactive.ts`"等实现位置与"目标驱动未做"等状态已过时；当前文件归属与行为以本 ADR、[SPEC-0004](../specs/SPEC-0004-proactive-butler-and-external-integrations.md) 与源码为准。本轮不迁移任何真实用户 webhook 或订阅链接。

复审触发条件（出现任一即应另立新 ADR 或新 VER/IDEA 推进，而不是扩大本决定的承诺）：

- 需要真实送达保证、失败重试、持久外发队列或跨实例去重；
- 发现可用的 SSRF 绕过（DNS rebinding、代理环境、特殊地址段）且部署环境不可接受，需要固定连接 IP、出口代理或网络策略；
- 增加新的推送通道或订阅协议，或第三方接口变更导致现有业务成功判定/脱敏失效；
- 需要多用户/多租户隔离、密钥加密托管或审计级外送留痕；
- 真实公网/真机验收暴露与本 ADR 的边界不一致的行为。

## 证据与验证边界

- 源码：`src/network-safety.ts`、`src/feed-sources.ts`、`src/outbound-notifier.ts`、`src/proactive.ts`、`src/proactive-reminders.ts`、`src/proactive-admin.ts`、`src/config.ts`、`src/server.ts`。
- 测试：`test/proactive-p23.test.ts`（早报合并与定时外推、夜间所有 urgency 静默与 `minUrgency`、四通道并发与单通道失败隔离、配置 0600 保存）、`test/proactive-p23-output.test.ts`（HTTP 200 业务错误、成功信封、非 2xx 不回显、Bark 中止、脱敏与截断、Markdown/HTML 与 URL 安全、代理对、危险链接）、`test/proactive-p23-security.test.ts`（协议/凭据/私网拒绝、响应体有界、状态脱敏、严格 patch、提醒分派、损坏配置拒绝、HTTP 保存回滚与请求体边界）、`test/proactive-p23-reliability.test.ts`（`onNotify` 失败隔离、逐目标故障隔离、重入锁、gate 抛错重试、巡检时间写失败重试、降级早报确认快照、慢外推 pending、deferred 保留）、`test/proactive-p11.test.ts`（免打扰时段、critical 穿透、夜间心跳入盒与早报合并、晚复盘）。以上均为本地离线测试、回环假服务或依赖注入，证明控制流与契约，不证明真实第三方送达或真实公网安全。
- 历史证据（**非本轮执行**）：迁移前 `docs/ROADMAP.md` P23 记录四个测试文件 4 / 14 / 10 / 9 条，全套 `npm test` 37 个文件 349 通过 / 2 跳过，类型检查、构建、批处理探针与四视口浏览器回归当时通过；这些数字是历史文档记录，环境与代码基线已变化，不能当作本轮结果，汇总见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。本轮迁移运行了全量 `pnpm test`（包含上述四个 P23 测试文件，当前 4 / 14 / 10 / 9 条均通过；总计数见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)），但没有重跑真实公网源、第三方收件端或浏览器验证。
- 未验收：真实公网 ICS/RSS、真实 Bark/飞书/企微/Telegram 收件端、真实公网 SSRF/DNS rebinding、macOS/Android 真机与休眠后投递均未端到端验收；当前 SPEC 与源码/测试为准，未验收项见 [IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)。

## 取代关系

无。本 ADR 没有取代任何既有决定，也未被取代。若改变出站安全承诺、引入代理/网关/重试队列或改变回执语义，应新建 ADR 并说明与本决定的关系；被替代时按校验器规则回填 `supersedes` / `supersededBy`，保留本文原文。

## 追加说明（2026-12-29）：外推重试边界由 ADR-0008 修订

本文备选 D 与「负面、成本与残余风险」中「当前不自动重试、无重试队列/幂等键」的外推决定，自 [ADR-0008](ADR-0008-durable-run-inbox-and-outbox-at-least-once.md) 起修订为：注入 `DurableOutbox` 时，主动外推先按 `dedupeKey` 入队并按通道记录结果，对无状态/超时/408/429/5xx 做有界退避重试，进程重启后可续发；未注入时仍保持本文原即时发送行为。修订不改变本文其余决定——订阅与单通道失败隔离、SSRF 预检、四通道协议与业务成功判定、错误脱敏、夜间严格静默、`dispatched`/`delivered` 不证明第三方展示——也未引入 exactly-once 或跨进程锁。原文保留作为当时决定的历史记录。
