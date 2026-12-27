---
id: IDEA-0003
type: idea
title: 真实订阅源、第三方推送送达与出站安全边界验证
status: inbox
date: 2026-12-27
summary: 验证真实 ICS/RSS、Bark/飞书/企微/Telegram 收件端、真实 embedding 供应商与 DNS rebinding/代理环境；现有证据仅注入或回环。
related: [SPEC-0004, SPEC-0003, ADR-0007, VER-0003]
---

# IDEA-0003：真实订阅源、第三方推送送达与出站安全边界验证

> 这是尚待执行的真实环境验证方向，不是规格、已批准 ADR 或排期承诺。当前状态 `inbox`：没有使用真实公网订阅、真实收件端、真实 embedding 供应商或真实设备进行验收，也没有付费调用。现有相关证据全部来自注入、Mock 或本地回环。

## 触发背景与已观察事实

迁移前 `docs/ROADMAP.md` 的 P19、P23 与 `docs/IMPLEMENTATION.md` 的 P23 节明确区分了「已通过的回环/注入测试」与「未验收的真实环境」：P19 用本地 Mock HTTP `/embeddings` 验证了零字面重合召回、reindex 与维度降级，但真实 OpenAI / 硅基流动 bge-m3 / Ollama 的召回质量与维度切换未验收；P23 用本地回环假 ICS/RSS/Webhook 与受控注入验证了故障隔离、脱敏、请求边界与重试/确认时机，但明确写出「真实公网订阅源、真实 Bark/飞书/企微/Telegram 收件端、真实公网 SSRF、macOS/Android 真机与休眠唤醒后的投递均未验收」。迁移前 `docs/ALIGNMENT.md` 也把外部网络/出站隔离列为部分能力。

当前源码与现行规格的边界（只读核对，不是本轮执行）：

- [SPEC-0004](../../specs/SPEC-0004-proactive-butler-and-external-integrations.md) 与 [ADR-0007](../../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md) 已把外部源与外推实现为**有界降级**：单源 4 秒超时、3 MiB 上限、`redirect:"manual"`、坏源返回空；四通道各 5 秒超时、256 KiB 响应上限、业务成功字段检查、单通道失败隔离；`dispatched`/HTTP 200 只证流程推进、不证送达；`network-safety.ts` 只做预检，不固定解析后的连接 IP，不防御 DNS rebinding。
- `src/feed-sources.ts` 的 `fetchFeedSource()` 接受任意数量来源但只按响应内容识别 ICS/RSS/Atom，`parseIcs()` 不展开 `RRULE`、`TZID` 按本地近似；`feedSources` 配置中的 `label` 尚未在早报段落展示。
- `src/outbound-notifier.ts` 的四通道协议与业务错误判定、脱敏与截断都是源码行为；`test/proactive-p23*.test.ts` 使用本地回环 HTTP 假服务与注入，`test/p19-embeddings.test.ts` 使用本地 Mock `/embeddings`，`test/model-routing-receipts.test.ts` 使用受控 HTTP 错误，均不构成真实第三方证据。
- 迁移前 `docs/ROADMAP.md` P23 记录的历史数字（四个 `proactive-p23*` 测试文件 4/14/10/9 条、全套 37 文件 349 通过 / 2 跳过等）只属于当时环境，来源与汇总见 [VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md)，**非本轮执行**。
- 真实模型/embedding 供应商、公网 DNS、代理/容器网络与真机休眠的行为目前是**未知**，不能从回环结果外推。

本 Idea 不重复 P20/P21/P22 的真实部署、端云节点、Android 分享/缓存验收（分别见 [IDEA-0002](IDEA-0002-real-environment-acceptance-p20-p21.md) 与 [IDEA-0004](IDEA-0004-android-real-device-and-p22-remaining-branches.md)），只聚焦外部信息源、第三方推送、出站安全与远程 embedding。

## 可证伪假设与问题

1. **真实订阅源可用性**：从真实公网拉取一组用户授权的只读 ICS 与 RSS/Atom 源时，现有「4 秒超时 + 3 MiB 上限 + 禁止自动重定向 + 格式识别」是否能稳定得到非空内容。若相当比例真实源使用 301/302 跳转（会被 `redirect:"manual"` 当作非 2xx 跳过）、返回 >3 MiB、使用非 UTF-8 编码或复杂时区/重复规则导致条目缺失，则"现有有界解析足以覆盖常见订阅"被证伪，需要重新评估重定向策略、编码/时区支持与展示降级；若抽样源均能正确解析，只说明该样本集，不推广为全部公网。
2. **真实收件端送达与成功判定**：用用户授权的测试 Bark 设备、飞书/企微测试群机器人与 Telegram 测试 Bot 各发一条消息，观察用户设备/群是否实际收到，并核对 `OutboundResult.ok` 与 HTTP 200 业务字段（Bark `code`、飞书 `code`/`StatusCode`、企微 `errcode`/`code`、Telegram `ok`）是否与真实结果一致。若出现「代码判成功但未收到」「真实成功但被判失败」「业务错误码未被识别」或格式在客户端被拒，则当前成功判定/模板假设被证伪，应记录为 INC 或调整协议适配；若全部送达，只证明这些测试端点在该时刻可用。
3. **出站预检边界**：在实际部署网络（含用户代理/容器环境）下，检查私网/回环/链路本地/NAT64/6to4/Teredo 字面量与解析到私网的域名是否被拒绝；用自有可控域名/DNS（不针对第三方）观察 DNS rebinding 窗口：若校验时解析公网、连接时解析到内网并被实际访问，则证明现有预检不能防御 rebinding，ADR-0007 的残余风险从推断变为已证实；若实际连接被网络层阻断或固定到校验地址，则修正该边界说明。同时记录真实代理环境变量是否被 `fetch` 采用、是否绕过或改变判断。
4. **真实 embedding 召回**：在用户授权且预算明确的真实供应商（如 OpenAI、硅基流动 bge-m3、Ollama 本地模型）上，用一小组零字面重合的记忆/查询对比本地哈希与远程向量的召回排序；观察 `reindex`、维度不一致降级、批量限额与失败回退是否按源码工作。若远程向量在零字面重合样本上无明显提升、成本/延迟过高或维度切换出现未降级错误，则「接入真实 embedding 值得默认启用」被证伪；若提升明显且稳定，也只针对该模型与样本集。
5. **真实慢/坏服务下的隔离**：真实公网源慢于 4 秒、第三方通道半开/挂起、DNS 超时、模型供应商 429/5xx 或不可用时，早间简报与 tick 是否仍在有界时间内完成并保留本地内容、其他通道是否继续、deferred 是否正确保留或确认。若实际出现超过预期上限的阻塞、未清理定时器或错误泄露，则现有隔离边界被证伪。
6. **休眠/唤醒后的投递**：在用户授权的真实 macOS/Android 设备上跨系统休眠/锁屏设置一次性与周期提醒：进程被挂起时定时器是否顺延到唤醒、`schedules.json` 是否在重启后补报、外推是否在唤醒后补发或静默。若休眠导致提醒永久丢失或重复，需要明确记录为平台边界或新缺陷；不能用手工 `tick(now)` 测试替代。

成功/失败/无结论的判定：成功=在真实环境观察到假设所述行为，并记录日期、环境、样本与可核对结果；失败（证伪）=观察与假设相反，形成 INC/ADR/边界修订；无结论=网络不可用、缺少授权端点/密钥/设备、样本量太小或结果不可复现——应保持 `inbox`/`blocked` 说明，不得写成已验收。

## 范围、非目标与成本上限

**范围**：真实公网只读 ICS/RSS 小样本、真实四通道测试端点、真实受控 DNS/代理环境下的预检观察、真实 embedding 供应商小样本、真实慢/坏服务与真实设备休眠投递。测试面向用户自己的测试资源或公开可读的测试源。

**非目标**：

- 不访问、解析或外推用户的私人日历/邮箱/群聊；任何真实源、webhook、Bot Token、API Key 只在运行期临时配置，不写入仓库、文档、日志或提交；
- 不扫描、探测或攻击任何第三方主机；DNS rebinding/特殊地址/代理实验只针对用户自有或明确授权的可控环境，不把安全验证做成真实 SSRF 攻击；
- 不进行压力测试、海量订阅、群发或绕过第三方限流；不做付费调用、购买域名/云主机或大额 embedding 批量，除非用户另行明确授权并给出预算；
- 不重验 P20/P21/P22 的容器、隧道、节点、Android 分享/缓存（见 [IDEA-0002](IDEA-0002-real-environment-acceptance-p20-p21.md)、[IDEA-0004](IDEA-0004-android-real-device-and-p22-remaining-branches.md)）；
- 不修改产品行为来"让真实环境通过"；发现缺陷先记录证据，再决定 INC/ADR/修复。

**成本上限**：优先使用免费/已授权的测试端点与现有设备；真实 embedding 调用只做几十条文本的小样本，预计费用极低，但**必须在调用前获得用户对供应商与预算的明确授权**，未授权前本轮不做任何付费调用。时间与网络费用不预估为承诺；单次验证先在 1 个本地工作日内完成可离线准备的夹具（隔离状态目录、临时配置、样本与记录模板），真实环境部分按可用资源分批执行；任何阶段超出授权即停止并记录 blocked。

## 最小 Spike 与证据计划

阶段 0（准备，离线可做）：在隔离状态目录与临时 `config.json` 中准备不含真实凭据的夹具；列出待测真实源（用户提供或公开只读测试源）、四通道测试端点、embedding 供应商与预算、可用于休眠实验的设备；明确哪些数据允许发送（只用合成测试文本，不用真实私人内容）。不读写宿主机真实 `~/.pocketagent`。

阶段 1（真实订阅源）：用一次性脚本/测试注入经真实 `fetch` 调用 `fetchFeedSource()`/`fetchFeedSources()`（不经过早报的假数据路径），对每个源记录 URL 主机（可脱敏）、状态、解析类型、条目数、耗时、错误文案（确认脱敏）、是否有重定向/超大响应/超时；再用同一配置让 `ProactiveButler.generateBriefing("morning", { now })` 生成一次早报，核对外部段落是否实际出现。另备一个明确会 3xx 的测试源、一个慢源、一个 >3 MiB 响应（仅自有可控端点）观察降级是否与源码一致。

阶段 2（真实推送）：对每个通道各发 1 条含标志性文本的测试消息（标题/正文带唯一短标识与时间），记录 `OutboundResult`、HTTP/业务字段，并由用户确认设备/群是否实际收到；再用故意错误的测试 token/路径发 1 次验证错误脱敏不泄露 webhook；注意限流，不重复轰炸。将收到的截图/人工确认作为证据描述留档（不把密钥或真实 webhook 放进记录）。

阶段 3（出站预检与代理）：在授权环境检查：内嵌凭据、`file:`/`ftp:`、`localhost`、私网 IPv4/IPv6 字面量、解析到私网的域名、NAT64/6to4/Teredo 字面量、3xx 重定向；通过用户自有 DNS/域名验证 rebinding 窗口；记录 `HTTP_PROXY`/`HTTPS_PROXY` 等环境与容器网络差异。只记录行为与结论，不在仓库写入真实解析记录或敏感地址。

阶段 4（真实 embedding）：在用户授权与预算内，以合成/低敏的记忆条目（如若干偏好、人物背景与查询）比较本地 `local-hash-128` 与远程模型（如 `bge-m3`/OpenAI）的召回排序、耗时与失败回退；切换模型后跑 `reindexEmbeddings()` 与维度不一致样本；记录供应商、模型名、批量与成本估算，不记录 Key。若未获授权，此阶段标 blocked，不计为已执行。

阶段 5（慢/坏服务与休眠）：用真实网络条件（限速/断网）与受控端点观察 4 秒/5 秒上限、tick 重入与 deferred 保留；在真实 Mac/Android 设备上设置跨睡眠提醒，记录系统时间、实际触发与外推结果；区分 OS 行为、进程被挂起与重启恢复。若设备/网络不可用，标 blocked。

阶段 6（记录与回写）：把真实环境结果写入新的 VER（计划先写、执行后回填实际日期/环境/命令/结果/局限）；若发现缺陷或需调整安全/协议决定，按仓库流程开 INC 或新 ADR；更新 [VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 不覆盖历史，追加新的验证记录；本 Idea 在真实结果出来后更新状态并链接去向。

## 验收、淘汰与去向

- **部分通过也是资产**：四类验证（订阅源、推送送达、出站安全、embedding/休眠）可分别得出 passed/failed/blocked/inconclusive 的子结论，但本 Idea 整体不能仅凭一类通过就宣称真实第三方全面验收；未执行的子项保留边界。
- **晋升（graduated）门槛**：至少完成用户授权范围内的真实源+至少一类真实通道送达+受控环境出站观察，并形成可复核的 VER；若真实源的重定向/编码/时区问题或 rebinding 边界成立，另开 INC 或新 ADR 评估修复/加固方案。涉及改变重定向策略、固定连接 IP、引入代理或新的推送/embedding 能力时，必须新 ADR 并重新评估依赖与部署影响。
- **parked 条件**：缺少用户授权的真实源/通道/供应商预算/设备或网络条件；保留准备夹具与计划，待条件具备再执行；不把 blocked 说成失败或通过。
- **rejected 条件**：若用户选择不对外部源/推送/embedding 做真实环境验证，且接受现有回环证据与边界说明，则本方向可标 rejected 并保留边界；在此之前不回退 ADR-0007 或 SPEC-0004 的安全/诚实回执约束。
- **当前去向**：保持 `inbox`，未开始任何阶段，未调用真实供应商、未使用真实 webhook、未在真机休眠场景执行。任何结果需回填日期、环境、样本、实际输出与限制；P20/P21/P22 的真实环境与真机项分别留在 [IDEA-0002](IDEA-0002-real-environment-acceptance-p20-p21.md) 与 [IDEA-0004](IDEA-0004-android-real-device-and-p22-remaining-branches.md)，不混入本记录。

## 当前状态与限制

- 当前仅有源码/测试的只读核对与迁移前文档的未验收陈述；**没有**任何真实公网订阅、真实 Bark/飞书/企微/Telegram 收件端、真实公网 SSRF/DNS rebinding、真实代理环境、真实 embedding 供应商或真实设备休眠的实验记录。
- 现有 `test/proactive-p23.test.ts`、`test/proactive-p23-output.test.ts`、`test/proactive-p23-security.test.ts`、`test/proactive-p23-reliability.test.ts`、`test/proactive-p11.test.ts` 均以本地回环、注入故障、Mock 模型与内存 SQLite 运行；`test/p19-embeddings.test.ts` 用本地 Mock `/embeddings`；`test/model-routing-receipts.test.ts` 用受控 HTTP 错误。它们证明控制流与契约，不证明第三方最终展示、公网安全或召回质量。
- 历史 P23/P19 的测试条数与「全套 37 文件 349 通过 / 2 跳过」等数字只来自迁移前 `docs/ROADMAP.md`，属历史证据、非本轮执行，汇总见 [VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。
- 本 Idea 的结论不能替代真实 FFmpeg、浏览器、设备、供应商或生产验收；未获授权的付费调用、真实用户数据与对外攻击均不在范围内。
