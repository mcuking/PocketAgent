# PocketAgent 工程记录索引

> 本文件由 `node scripts/spec.mjs --write` 确定性生成，请勿手动编辑。运行 `pnpm spec:check` 校验记录、链接与本索引。

共 30 条有效记录；`spec/_templates/` 下的空白模板不是记录，不参与编号、引用或本索引。日期为记录日期，不代表历史决定或测试发生日期。权威说明与生命周期见 [工程上下文指南](README.md)。

## 行为规格

| 编号 | 状态 | 日期 | 标题 | 摘要 |
| --- | --- | --- | --- | --- |
| [SPEC-0001](specs/SPEC-0001-intake-routing-and-session-serial-execution.md) | `current` | 2026-12-29 | 准入、协调调度与同会话串行 | 准入、调度、同会话串行、投机草稿、持久事件收件箱与审批结果事件确定性恢复的现行契约，覆盖 INTAKE-01～03、SERIAL-01～02、DRAFT-01、DISPATCH-01、EVENT-INBOX-01 稳定条款及实现与证据边界。 |
| [SPEC-0002](specs/SPEC-0002-worker-jobs-and-supervision.md) | `current` | 2026-12-29 | 隔离 Worker、全双工后台作业与模型化监督 | ReAct 执行、延迟审批检查点与恢复、步数与输出预算、后台作业等待与归属、阶段视图、Watchdog 判官与硬阈值兜底。 |
| [SPEC-0003](specs/SPEC-0003-context-memory-models-and-persistence.md) | `current` | 2026-12-29 | 上下文压缩、个人记忆、模型路由与持久化 | 按体积压缩、三层个人记忆与检索、跨 Run 记忆 Markdown 文件层、模型分层与容灾、任务/会话原子快照、延迟审批检查点/票据文件及可选状态后端边界。 |
| [SPEC-0004](specs/SPEC-0004-proactive-butler-and-external-integrations.md) | `current` | 2026-12-29 | 主动管家、外部信息源与推送 | 早晚简报、目标心跳、免打扰与冷却、ICS/RSS 有界拉取、四通道外推、持久 Outbox 重试及设置写入与失败隔离边界。 |
| [SPEC-0005](specs/SPEC-0005-clients-sync-and-tools.md) | `current` | 2026-12-29 | 多端接入、双轨同步与工具权限 | 多端接入、双轨同步与工具权限的现行契约，覆盖 SYNC-01～02、PERM-01～03、DEFER-01 稳定条款、远程审批与延迟审批、持久收件箱/发件箱的同步边界、Run Memory 工具默认权限、文档/知识库/MCP 及实现与证据边界。 |
| [SPEC-0006](specs/SPEC-0006-tunnel-docker-and-cloud-node.md) | `current` | 2026-12-27 | 固定域名隧道、Docker 部署与端云节点 | Named/Quick 隧道与配置保存语义、Token 限制、容器入口与部署边界、Mac 出站节点协议及离线降级。 |

<a id="adr"></a>

## 架构决定（ADR）

| 编号 | 状态 | 日期 | 标题 | 摘要 |
| --- | --- | --- | --- | --- |
| [ADR-0001](decisions/ADR-0001-adopt-spec-anchored-governance.md) | `superseded` | 2026-12-27 | 采用规格锚定的轻量工程治理（旧版四类记录） | 建立旧版四类记录与严格校验器；后被 ADR-0002 取代，原文保留供追溯。 |
| [ADR-0002](decisions/ADR-0002-align-spec-governance-with-interactive-studio.md) | `accepted` | 2026-12-27 | 对齐 Interactive Studio 的五类记录与校验模型 | 采用 SPEC/ADR/IDEA/INC/VER 五类记录、_templates 与零依赖校验器，将旧 ADR/TEST 迁移并把 docs 内容并入 spec。 |
| [ADR-0003](decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md) | `accepted` | 2026-12-27 | 用程序护栏约束准入、幂等、串行与投机边界 | 准入强度、幂等与同会话串行由程序强制，模型只做语义判断；投机只读边界其后已由只读工具白名单程序强制（见正文 2026-12-30 闭环注记），且不自动猜测 replyTo。 |
| [ADR-0004](decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md) | `accepted` | 2026-12-27 | 全双工后台作业配模型判官与硬阈值兜底 | 长命令后台化并异步回注；Watchdog 只在有界取证下给出 continue/steer/abort，硬超时不交给模型。 |
| [ADR-0005](decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md) | `accepted` | 2026-12-27 | 本地优先状态后端接口，不承诺分布式锁或事务 | 以原子文件为默认、可选 HTTP 状态后端承载任务快照；不提供跨进程锁、分布式事务或历史/记忆远端迁移。 |
| [ADR-0006](decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md) | `accepted` | 2026-12-27 | 云端只代理本机能力，由本地节点出站执行 | macOS 原生工具只在本地权限与沙箱内执行，云端仅保留代理；离线立即失败不排队，不保证跨重启恰好一次。 |
| [ADR-0007](decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md) | `accepted` | 2026-12-27 | 外部订阅与推送有界降级，出站安全只做预检 | 单源/单通道失败隔离、请求响应有界、回执只证流程推进；网络预检不宣传为完整 SSRF 隔离。 |
| [ADR-0008](decisions/ADR-0008-durable-run-inbox-and-outbox-at-least-once.md) | `accepted` | 2026-12-29 | 用本地持久 Run Inbox 与 Outbox 承载常驻事件恢复和外推重试 | 为 RouterSession 待处理事件增加文件型持久收件箱，为主动外推增加通道级持久发件箱与有界重试；采用至少一次语义，不承诺 exactly-once 或跨进程锁。 |
| [ADR-0009](decisions/ADR-0009-deferred-tool-calls-with-durable-checkpoints.md) | `accepted` | 2026-12-29 | 用持久检查点与审批事件实现延迟工具调用 | 让 Worker 的 ask 级工具挂起为持久 deferred 票据并保存 ReAct 检查点，结束本轮 Run 释放 Worker；审批结果经 ApprovalBroker 事件回到持久 Inbox，由 Router 确定性恢复同一任务/会话。恢复为至少一次，不承诺恰好一次、跨重启保留 JobManager 或跨进程锁。 |
| [ADR-0010](decisions/ADR-0010-run-memory-markdown-file-layer.md) | `accepted` | 2026-12-29 | 用状态目录内的 Markdown 文件层承载跨 Run 记忆 | 在状态目录 run-memory/ 下以 instructions.md、reported.md、progress/<thread>.md 与 index.md 承载跨 Run 指令、任务进度与已报告清单，每轮注入并自动记录；采用同步原子写、有界裁剪与轻量脱敏，不引入跨进程锁、数据库或语义检索，脱敏只是启发式。 |
| [ADR-0011](decisions/ADR-0011-per-thread-router-trunks-and-nonblocking-router-tools.md) | `accepted` | 2026-12-30 | RouterSession 按会话拆分调度主干并在 serve 下改用非阻塞本地工具护栏 | 把常驻调度会话的单一 router 主干文件按会话拆分为 router__<threadId>，default 会话一次性兼容迁移旧 router 文件，删除/重命名会话同步清理；serve 下调度层本地工具改为 nonBlockingAsk 无副作用预判，ask 级工具直接回引导文案派给 Worker，不再走 5 分钟阻塞审批，也绝不产生孤儿 deferred 票据。代价是磁盘会话文件增多、旧单主干文件不再更新。 |
| [ADR-0012](decisions/ADR-0012-intra-run-tool-output-compaction.md) | `accepted` | 2026-12-30 | 长 ReAct 循环内原地折叠早期超长工具输出 | 在 runAgent 主循环每轮模型调用前，按 48,000 字符预算对早期超长 role:"tool" 消息原地缩短 content（保留最近 2 个活跃助手轮、逐条折叠、降到 80% 即停），严格保持消息条数与 tool_call_id 配对不变，以兼容 OpenAI/Anthropic 协议与 ADR-0009 延迟审批检查点恢复；代价是折叠后旧工具输出只剩头尾片段，模型需要细节时须按偏移量重新读取。 |

## Idea 与可行性推演

| 编号 | 状态 | 日期 | 标题 | 摘要 |
| --- | --- | --- | --- | --- |
| [IDEA-0001](issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) | `inbox` | 2026-12-27 | 端侧 daemon 与历史/记忆迁入远端状态后端 | 评估把状态后端扩展为端侧常驻与历史/记忆远端化的收益、成本与信任边界；当前仅 inbox，未推进。 |
| [IDEA-0002](issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md) | `inbox` | 2026-12-27 | P20/P21 真实云主机、隧道与家用 Mac 原生验收 | 用真实 Docker 构建、Cloudflare Named Tunnel、跨公网 Mac 节点与 osascript 验证离线/回环测试覆盖不到的部署与原生路径。 |
| [IDEA-0003](issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md) | `inbox` | 2026-12-27 | 真实订阅源、第三方推送送达与出站安全边界验证 | 验证真实 ICS/RSS、Bark/飞书/企微/Telegram 收件端、真实 embedding 供应商与 DNS rebinding/代理环境；现有证据仅注入或回环。 |
| [IDEA-0004](issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md) | `inbox` | 2026-12-27 | Android 真机与 P22 其余分享、缓存分支验收 | 当前只有模拟器与四视口浏览器回归；真机 Gradle 构建、完整分享分支、缓存失效与真实坐标点按仍未验证。 |
| [IDEA-0005](issues/ideas/IDEA-0005-agent-runtime-hardening-and-evolution.md) | `graduated` | 2026-12-30 | Agent 运行时隔离加固、常驻治理与上下文扩展推演 | 盘点源码走查发现的会话授权串域、调度层阻塞审批、serve 缺巡检、内存无界等缺口及按会话隔离与循环内压缩的分阶段演进方案；13 张施工单已全部按单落地（P2-4 可选第 2 步标记 parked），2026-12-30 结项 graduated。 |

## Incident 与根因闭环

| 编号 | 状态 | 日期 | 标题 | 摘要 |
| --- | --- | --- | --- | --- |
| [INC-0001](issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) | `closed` | 2026-12-27 | ingest 绕过队列导致同会话任务重叠执行 | 阻塞入口 ingest 绕过队列导致单进程同会话任务并发覆盖历史（修复提交 5f8d75f）；有界关闭条件经重编探针与时间线回归核验满足，关闭并单列跨进程残余边界。 |
| [INC-0002](issues/incidents/INC-0002-router-false-dispatch-claim-without-tool-call.md) | `resolved` | 2026-12-29 | Router 声称已派出 Worker 但未调用工具，任务从未创建 | qwen3.8-flash 两度在 Router 回复中声称已派出/已重派 Worker，却未发起 dispatch_worker，任务从未创建；已加程序校验、纠偏重试与诚实兜底及回归，真实模型部署复验未做。 |

## Verification 与测试证据

| 编号 | 状态 | 日期 | 标题 | 摘要 |
| --- | --- | --- | --- | --- |
| [VER-0001](issues/verifications/VER-0001-spec-anchored-governance-baseline.md) | `passed` | 2026-12-27 | 旧版规格锚定治理落地与仓库基线（历史） | 2026-12-27 历史执行旧四类记录体系的治理回归、类型检查与全量测试；该体系已由 ADR-0002 迁移，数字仅属当时。 |
| [VER-0002](issues/verifications/VER-0002-spec-model-migration-and-regression.md) | `passed` | 2026-12-27 | 规格模型迁移、文档合并与回归基线 | 记录五类记录迁移与 docs 合并删除后的校验器、本地链接、类型检查与全量测试实跑结果及未覆盖边界。 |
| [VER-0003](issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) | `inconclusive` | 2026-12-27 | P0–P23 历史阶段验收与未验收边界汇总 | 合并自已删除的 ROADMAP 等历史文档：离线与模拟器范围有实测记录，真实云、真机、第三方送达与安全边界未验收；含“本轮未运行”措辞冲突的追加勘误。 |
| [VER-0004](issues/verifications/VER-0004-batch-probe-historical-evidence.md) | `passed` | 2026-12-27 | 批处理与同会话串行探针实测（历史证据） | 迁移 BATCH 历史实测：假模型下单会话零重叠、6 会话并发峰值 3/3、60 条突发零丢弃及 llm 批处理分摊曲线；非本轮执行。 |
| [VER-0005](issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md) | `passed` | 2026-12-27 | 规格工作流收敛、校验器加固与核心条款证据复核 | 31 项零依赖规格回归在 Node 20/22/24 通过，核心条款 82 项定向、重编探针及全量 38 文件 393 项通过；保留 Vitest 扫描范围失败与修复记录。 |
