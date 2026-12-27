# 架构蓝图：本地优先的个人助理运行时

> 这是依迁移前基线提交 `b7d102c` 的源码、测试、迁移前 docs 与现行记录回溯的 as-built 人工导航地图，不是架构评审记录、正式编号记录或逐字段契约，不经过记录索引的 schema／引用检查。实现会漂移；判断现状以源码、可运行测试和实读为准。行为契约见 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 至 [SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)，本轮迁移实跑见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)，历史阶段验收见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)，历史批处理实测见 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)。只有模块、数据流、执行/审批/存储边界或已验收能力改变时才需更新本图。

## 定位与系统边界

PocketAgent 是本地优先的个人助理。它把来自聊天、主动触发和本机能力的输入交给常驻协调者，由协调者保持会话、控制上下文与预算，并把实际行动交给隔离的 Worker；Worker 通过受权限约束的工具完成任务，长任务可异步等待并回注结果，最终由协调者统一对外回复或通知。

- **主形态是单个 Node.js ESM/TypeScript 服务进程内的模块化系统。** 不要求独立消息队列、微服务集群或外部数据库才能运行；SQLite（`memory.db`、`todos.db` 等）、JSON 文件与内存/磁盘状态后端承担持久化。Docker、隧道与端云节点是部署/连接形态，不改变核心职责划分。
- **生产依赖以极简为红线。** 根 `package.json` 运行时依赖只有 `zod`，其余尽量使用 Node.js 原生能力（`node:sqlite`、`node:zlib`、`node:http`、`fetch`）；前端与原生应用是独立构建的薄客户端。
- **本地优先，不等于纯本地。** 模型调用和可选的公网访问会到达外部服务；端云节点允许云端代理 Mac 本机能力，但真实执行仍在 Mac 本地。系统不是云优先或无状态分布式架构，端侧 daemon、历史/记忆远端化等仍有明确未做边界（[IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)）。
- **程序护栏是安全边界。** 准入、幂等、授权、审批、工具权限、步数/时间/输出预算、沙箱与出站预检是架构的一等公民；提示词和模型自评只能作为语义判断，不能当作已经强制成立的硬保证（[ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)、[ADR-0004](../decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md)、[ADR-0007](../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)）。

## 运行拓扑与代码地图

```text
用户 / 外部事件
  │ CLI · Web · macOS · Android · 定时/订阅/主动触发
  ▼
HTTP / SSE / Sync（可选经受限鉴权的 Tunnel）
  │
  ▼
┌──────────────────────── PocketAgent Node 进程（src/）───────────────────────┐
│ 服务入口与连接层 → 准入/事件/收件账本 → Router 与常驻会话（RouterSession）    │
│                                           │ 派单、追改、统一对外              │
│                                           ▼                                  │
│                         隔离 Worker 池 / ReAct / 异步 Job / Watchdog          │
│                                           │                                  │
│       PermissionManager + ApprovalBroker → 受控工具（本机/知识/网络/MCP）      │
│                                           │                                  │
│  ModelHub 模型路由      个人记忆（SQLite）      持久任务/会话/审计             │
└──────────────────────────────────────────────────────────────────────────────┘
  │                                      │
  ├─ 模型提供方（快/强/推理/视觉/本地与 embedding 角色）      └─ 可选端云节点（Mac）
  └─ 可选外推通知（Bark / 飞书 / 企业微信 / Telegram）

代码仓（受 Git 管理）          ≠          运行期状态（默认 ~/.pocketagent，可 POCKETAGENT_HOME 覆盖）
源码、测试、规格、README                  配置、凭据、会话、记忆、任务、审计、隧道状态
```

仓库目录：`src/` 是核心 TypeScript 源码，`apps/web/` 是共享 Web UI 的当前源码入口，`apps/macos/` 与 `apps/android/` 是原生薄壳与构建脚本，`scripts/` 放探针/运维/治理脚本，`test/` 放 Vitest 离线回归，`spec/` 是工程上下文（本图与 [记录索引](../INDEX.md)）；构建产物在 `dist/`（不入库）。运行期状态必须与源码树、构建产物和发布包隔离；状态目录的默认位置与文件清单以 `src/config.ts`、`src/cli.ts`、`src/serve.ts`、`src/scheduler.ts`、`src/memory-store.ts` 等源码为准（当前包括 `config.json`、`.env`、`sessions/`、`tasks.json`、`schedules.json`、`archived-sessions.json`、`memory.db`、`todos.db`、`tunnel.json`/`tunnel.log`、`audit.jsonl`、按需的 `state/` 等）。

## 职责域

以下七层沿用公开架构全景的职责分类。它们是逻辑边界，不要求每个目录与层一一对应；跨层协作必须通过明确的入口和契约，行为细节见各 SPEC。

| 职责域 | 代表源码锚点 | 当前职责与边界 |
| --- | --- | --- |
| **1. 多端交互与连接** | [`server.ts`](../../src/server.ts)、[`serve.ts`](../../src/serve.ts)、[`cli.ts`](../../src/cli.ts)、[`tunnel.ts`](../../src/tunnel.ts)、[`apps/`](../../apps) | HTTP API、SSE 实时帧、`GET /sync` 快照、静态前端/原生薄壳访问与可选公网隧道。共享 UI 的当前源码是 `apps/web`。隧道只改变可达性，不替代应用鉴权、权限或同步双轨（[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)、[SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)）。 |
| **2. 准入、事件与引用账本** | [`intake.ts`](../../src/intake.ts)、[`events.ts`](../../src/events.ts)、[`inbox.ts`](../../src/inbox.ts)、[`speculative.ts`](../../src/speculative.ts) | IntakeGate 决定事件是放行、只观察还是忽略并留下依据；EventBus 以 `triggerId` 幂等并保留可追溯事件；Inbox 限制账本容量、显式记录缺口、保留原文读取入口；只读投机草稿与正式动作隔离。Router 的观察订阅不能被直通 Worker 的快速路径绕过（[SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)）。 |
| **3. 常驻协调与上下文调度** | [`router.ts`](../../src/router.ts)、[`router-session.ts`](../../src/router-session.ts)、[`planner.ts`](../../src/planner.ts)、[`context.ts`](../../src/context.ts)、[`stage.ts`](../../src/stage.ts) | 合并输入、理解意图、维持长期会话、计划/派单/追改，并在有限预算内处理轻量步骤或快答。重活交 Worker。上下文按体积压缩；同会话串行由唯一入口保证（[SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md)）。 |
| **4. 隔离执行与监督** | [`worker.ts`](../../src/worker.ts)、[`agent.ts`](../../src/agent.ts)、[`jobs.ts`](../../src/jobs.ts)、[`guidance.ts`](../../src/guidance.ts)、[`trace.ts`](../../src/trace.ts)、[`watchdog.ts`](../../src/watchdog.ts)、[`watchdog-judge.ts`](../../src/watchdog-judge.ts) | Worker ReAct 循环在步数/时间预算内调用工具；长 shell 命令等成为全双工 Job，可异步等待并回注结果；`steer` 立即注入，`guide` 排队下一步；Watchdog 独立观察并以继续/纠偏/中止兜底，硬阈值不交给模型（[SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)、[ADR-0004](../decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md)）。 |
| **5. 主动管家与环境触发** | [`proactive.ts`](../../src/proactive.ts)、[`proactive-reminders.ts`](../../src/proactive-reminders.ts)、[`proactive-admin.ts`](../../src/proactive-admin.ts)、[`scheduler.ts`](../../src/scheduler.ts)、[`watcher.ts`](../../src/watcher.ts)、[`feed-sources.ts`](../../src/feed-sources.ts)、[`outbound-notifier.ts`](../../src/outbound-notifier.ts) | 定时/周期提醒、环境观察、外部日程与订阅输入经注意门控进入主动流程；外推通知是独立通道。主动能力必须有触发依据与预算/频率边界；订阅输入和实际外送不是同一件事（[SPEC-0004](../specs/SPEC-0004-proactive-butler-and-external-integrations.md)、[ADR-0007](../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)）。 |
| **6. 安全护栏与工具能力** | [`permissions.ts`](../../src/permissions.ts)、[`approvals.ts`](../../src/approvals.ts)、[`tools.ts`](../../src/tools.ts)、[`personal-tools.ts`](../../src/personal-tools.ts)、[`web-tools.ts`](../../src/web-tools.ts)、[`vaults.ts`](../../src/vaults.ts)、[`mcp.ts`](../../src/mcp.ts)、[`doc-reader.ts`](../../src/doc-reader.ts)、[`network-safety.ts`](../../src/network-safety.ts)、[`output-safety.ts`](../../src/output-safety.ts) | 工具调用经过权限管理；需要人工确认时通过审批票据挂起与恢复；本机、知识库、网络、MCP、技能与平台工具提供能力。预检/输出检查降低风险但不是对所有外网与提示注入的绝对证明（[SPEC-0005](../specs/SPEC-0005-clients-sync-and-tools.md)）。 |
| **7. 模型、记忆与持久化基础** | [`models.ts`](../../src/models.ts)、[`llm.ts`](../../src/llm.ts)、[`config.ts`](../../src/config.ts)、[`memory.ts`](../../src/memory.ts)、[`memory-store.ts`](../../src/memory-store.ts)、[`memory-extractor.ts`](../../src/memory-extractor.ts)、[`state.ts`](../../src/state.ts)、[`sessions.ts`](../../src/sessions.ts)、[`tasks.ts`](../../src/tasks.ts) | ModelHub 按角色路由模型与 fallback；本地 embedding 是未配置外部能力时的兜底路径。个人长期记忆落 SQLite，三层（persona / episodic / semantic）带演化链；任务、会话、队列等落状态后端。文件/远端状态写入与失败恢复不能宣传成跨文件事务或分布式锁（[SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md)、[ADR-0005](../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)）。 |

**连接扩展：** [`node-bridge.ts`](../../src/node-bridge.ts) 提供端云连接、认证、超时/重连与相关错误类型，使部分本机能力可在另一端执行。它是受控远程工具通道，不是把整个服务改成无状态云的证明（[SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)、[ADR-0006](../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)）。

## 关键运行流

### 一条消息进入、执行并返回

1. **入口与观察。** 客户端经 CLI 或 HTTP 入口提交输入；事件同时进入 Router 的观察面和订阅派发路径。默认 `llm` 部署路径经 `Router.post()`，准入层先判定身份/来源与放行策略（`explicit` / `inferred` / `none`），程序规则与语义判断的强度不同，并留下准入凭据；不能把“模型认为可以”写成程序授权。`program` 形态的 `post()`/`ingest()`/`planAndSubmit()` 不保证同等拦截，见下文已知缺口第 3 条。
2. **幂等与账本。** 事件携带来源系统的稳定 `triggerId`；同一 `triggerId` 的重投应映射到原任务而不是重复执行。消息进入有界 Inbox（默认 500 条），被挤出/截断的部分显式表现 `gap`，后续可按 ID 读原文；回复的引用关系是显式元数据，不靠猜。
3. **协调与派单。** Router 有两种形态：`program` 程序分发与 `llm` 常驻 `RouterSession`。简单或程序可判定的请求走快路径，复杂请求由语义层规划并派给 Worker；后续用户消息可能补充、更正或取消既有任务。Router 是任务最终状态与用户可见答复的汇合点；输入合并只发生在既有批处理机制内，不额外增加拖延窗口。
4. **串行执行。** Worker 在隔离上下文中推进任务并在需要时调用工具。同一会话的任务串行由 `router.ts` 的 `runTask` 唯一执行入口保证；不同会话可以并行。任何调度、续跑或回调修复都必须经过或尊重这个入口，不能从队列泵或旁路另起同一会话执行（[INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)）。
5. **异步等待与回注。** 长命令成为 Job 后，Worker 可在步数预算内等待自己的作业；结果异步回到任务上下文。全双工的意义是会话不被长时间外部操作按住，而不是跳过权限、归属或回复汇聚。
6. **审批与工具执行。** 需要确认的工具调用发起审批并保存挂起信息；用户允许后恢复执行，拒绝或超时不得执行。`always` 等授权仍受既有规则与审计约束；非 TTY 或无审批通道时按拒绝处理。
7. **输出与同步。** 文本流通过 SSE 增量推送，状态/历史以 `GET /sync` 快照对齐；异步 Job 或审批恢复也会推进任务状态并最终产生统一回复。其它外推通道不替代这两条状态同步路径。
8. **记忆沉淀。** 有长期价值的信息由异步提炼进入个人记忆；记忆读写受作用域（项目 → 角色 → 全局）约束，不把整段未经筛选的聊天或凭据永久保存。

### 主动触发

提醒与周期规则由调度器计算下一次触发并持久化到 `schedules.json`；外部订阅/环境输入被规范化为事件，再由 `AttentionGate` 决定是否打扰及如何进入 Router/早报。主动结果既可能回到会话/任务流，也可能经外推通道送达。主动触发必须可追溯，重复触发不得造成重复任务；外推失败不能被伪装成本地状态丢失。

### 进程重启与外部纠偏

任务、会话、账本、作业与记忆等状态持久化到运行期目录/可配置后端。进程被 kill 或模型跑偏后，恢复路径要基于这些显式状态对账：任务未被错误标成成功，Job 未被假定已送达，恢复操作仍遵守幂等、归属与串行入口。`tasks.json` 保留 `interrupted` 项等待 `/retry` 或 `POST /retry`；会话与快照先写 `.tmp` 再 rename；Watchdog 只做独立的 continue/steer/abort 裁决，不成为与用户自然对话的第二个大脑。

## 不变量与改动影响图

下表是改动前必须核对的稳定约束。具体实现可重构，但不能在无 ADR、无回归证据的情况下改变这些外部可见性质。

| 不变量 | 当前锚点 | 改动时必须守住的证据 |
| --- | --- | --- |
| **同会话串行、跨会话并行** | `router.ts::runTask` 是唯一执行入口；WorkerPool/JobManager 支撑异步与隔离 | 新调度/回调不能绕过入口；用时间线/并发回归证明无同会话重叠，同时确认别的会话未被全局锁死。调度相关改动加跑 `node scripts/batch-probe.mjs`（需先构建 `dist`）。 |
| **事件幂等、归属明确、账本可追** | IntakeGate、EventBus、Inbox、任务/会话/消息 ID；回复引用 `meta.replyToMessageId` | 重投不重复执行；规则命中与准入留凭据；不隐式猜测回复引用；被挤出账本显式 `gap` 且原文仍可按 ID 读取；`read_task`/`read_events`/带偏移的 `job_output` 可续读。 |
| **无授权不执行，审批不阻塞全局** | PermissionManager、ApprovalBroker、工具包装与审计 | 每个工具入口都受控；allow/ask/deny 语义及会话级授权不因旁路失效；挂起期间其它会话与事件仍可推进；恢复只作用于原任务和原请求。 |
| **预算限制思考与动手，不错误限制等待** | Router 的工具预算、Worker 步数、Job 超时、SSE/上下文窗口 | 限制外呼/长驻操作有明确归还；等待自己拥有的 Job 不无限消耗推理步数，也不接受别人的作业结果；超时、取消、断线都有确定终态和清理。 |
| **投机草稿不直接转正，但只读边界目前靠规则约定** | `speculative.ts` 与规则元数据 | 只有 `speculative: true` 的规则才会在 `inferred + auto` 路径进入草稿区；`adopt_draft` 才转正，`drop_draft` 连带中止，超 TTL 丢弃。当前源码**没有** `readOnly` 字段或工具白名单强制，投机任务继承普通 Worker 的完整工具与权限；"不产生副作用/不写历史"是规则作者约定与设计意图，不是程序保证（见 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 的残余风险）。 |
| **模型是能力提供者，不是授权或记忆所有者** | ModelHub/角色路由、prompt 组装、长期记忆存储 | 不因切主备模型改变权限/预算；密钥只在运行期；sentinel 输出与外部输入不被当作更高优先级指令；embedding 未配置时按设计使用本地兜底而不是偷偷外发。 |
| **双轨同步保持兼容** | `server.ts` SSE 与 `/sync`；Web/原生客户端消费 | 新状态与流式片段两条路径都能收敛；断线/重连可从快照恢复；不以公网隧道长连接为前提；客户端行为变更要有真实构建与设备/浏览器验证。 |
| **状态隔离、可备份、不夸大事务性** | `state.ts`、`sessions.ts`、`tasks.ts`、`memory-store.ts`、[SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md) | 测试不碰真实用户目录；迁移/恢复有幂等与备份路径；接受多文件非原子写入窗口，不把“有恢复机制”宣传为数据库级 ACID；不把个人数据或 Token 写入仓库与发布包。 |
| **云端不直接执行本机能力** | `node-bridge.ts`、`tools.ts` 的四项代理、`serve.ts`、`cli.ts` 的 `node` 子命令 | 云端只保留代理；真实执行经 Mac 出站 SSE，在本地真实权限与知识库沙箱内进行；离线立即失败不排队；不被认证/口令泄漏或绕过权限（[ADR-0006](../decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)）。 |

## 已知缺口与未验收边界

以下是迁移前 `docs/ALIGNMENT.md`、`docs/ROADMAP.md`、`docs/IMPLEMENTATION.md` 与现行源码/测试核对后的已知边界；**不是功能承诺**。历史文档较早的条目（如“目标驱动未做”）可能已被后续阶段补齐，判断当前状态以源码、测试与现行 SPEC 为准。

1. **真实环境未验收**：P20 的真实 Docker 构建/启动/卷迁移/健康检查/SIGTERM/断电重启、真实 Cloudflare Named Tunnel、真实浏览器端到端；P21 的跨公网 Mac 节点、休眠唤醒、真实 `osascript` 日历/提醒；P22 的 Android 真机、完整分享/缓存分支与真实坐标点按；P23 的真实公网 ICS/RSS、真实 Bark/飞书/企微/Telegram 收件端、真实公网 SSRF/DNS rebinding；P19 的真实 embedding 供应商召回质量。证据边界见 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)，待验证项见 [IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)、[IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)、[IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)。
2. **语义规则仍有模型自评**：写了 `match` 的准入规则有机械判据，但只写 `instruction` 的规则仍由模型自评；`validateRules()` 只挡四种明显坏规则，不等于所有条件都能机械验证。准入策略表仍为全局一张，尚无按平台分别配置的准入表。
3. **投机执行与准入闸的落地边界**：`speculative: true` 只控制是否进入草稿区，源码没有只读工具集强制，投机任务继承普通 Worker 的完整工具与权限，成功结果仍会进入该 thread 的内存历史（仅因 `hidden` 不落盘/不通知）；"只读投机不产生副作用"目前不是程序保证。准入方面，`gate()` 的 `none` 拒绝、`mode` 的 `off`/`observe` 分流与投机分支都只在 `Router.post()` 路径生效（CLI/serve 默认 `config.router = "llm"` 走这条路径）；同步入口 `ingest()` 与 `planAndSubmit()` 虽调用 `gate()`，但无论强度是否为 `none` 都会建任务/规划提交，`planAndSubmit` 的 `none` 甚至不写 mandate（`createTask` 退回线程旧 mandate 或终端兜底）。CLI 与 serve 当前未传 `intake` 配置，默认策略（`auto`、无名单、无规则）是实际形态，定制策略仅经 `RouterOptions.intake`/`setIntake()` 注入。`Mandate` 只在任务对象与 `read_task` 返回中可见，CLI `/tasks` 与 HTTP `GET /tasks` 不输出它。详见 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 与 [SPEC-0002](../specs/SPEC-0002-worker-jobs-and-supervision.md)。
4. **尚未收口的可观测/账务项**：自评规则执行记录、Eval 超时与 `unavailable` 记账、按信道格式化渲染、turn 细粒度账目、端侧 daemon、历史/记忆迁入远端状态后端；见 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 与 [SPEC-0003](../specs/SPEC-0003-context-memory-models-and-persistence.md)。
5. **明确不自动推导回复引用**：来源系统未提供 `meta.replyToMessageId` 时，不由时间线猜测“谁在回谁”；账本按显式来源 ID 记录并显式报 `gap`（[ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)）。
6. **安全预检不是绝对防护**：网络地址检查/输出过滤不等于完整 SSRF、DNS rebinding、提示注入或所有数据外泄的终结证明；权限审批与隔离仍是必要多层防线（[ADR-0007](../decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)）。
7. **恢复不是事务**：多文件/状态后端写入存在非原子窗口；`tasks.json` 与 `sessions/` 先写 `.tmp` 再 rename，但不保证跨文件原子提交；状态后端只承载任务快照，不提供跨进程锁、查询或分布式事务（[ADR-0005](../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)）。
8. **本地优先不是生产平台**：当前为单机本地优先 SQLite、本机文件与远程 URL、单服务实例；没有证据支持生产多租户、分布式队列、高可用或通用下载鉴权。Docker/隧道/节点只改变部署与连接形态。
9. **客户端验收边界**：共享 Web/原生客户端的浏览器/模拟器验收是历史证据（[VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)），本轮迁移未重跑真实浏览器/真机；`375×812` 无横向溢出、原生弹窗禁用等仍是改动红线。
10. **与两篇公开参考文章的对齐**：Fast Path/Slow Path、订阅直通但 Router 仍观测、批处理不增设窗口、唯一入口串行、replyTo 不猜等取舍由 [ADR-0003](../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 与 [ADR-0004](../decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md) 沉淀；原逐条对照表的结论已并入这些记录与本节，原 `docs/ALIGNMENT.md` 删除。旧文档把投机任务描述为“只读规则才可预执行”，**以当前源码为准**：只读约束未被程序强制，见本节第 3 条。

## 验证矩阵

| 验证对象 | 最低证据要求 | 不能由什么替代 |
| --- | --- | --- |
| 常规源码/行为 | `pnpm typecheck`、`pnpm test`；另跑与改动直接相关的定向回归，报告实际通过/失败/跳过数量 | 只读源码、历史 README 中的通过数字或只跑一个文件就称全量通过 |
| 调度/批处理/并发 | 除常规基线外按仓库既有要求运行 `node scripts/batch-probe.mjs`，并检查会话时间线与等待状态 | 单元测试通过就推断真实模型下不会抢跑或死锁；历史 BATCH 数字视为历史证据（[VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)） |
| 共享 Web/原生客户端 | 重编受影响端，在真实浏览器/模拟器按改动范围做端到端验证与窄屏检查；发布包扫描无敏感信息 | `tsc`、构建成功、仅静态 HTML 或只看桌面宽屏 |
| 治理文档/规格工具 | `pnpm spec:index` 可重现、`pnpm spec:check` 通过、`test/spec-governance.test.ts` 回归通过、`git diff --check`；具体本次结果只写进 VER | 手写 `INDEX.md`、模板存在、或把旧报告当作本次实跑 |
| P20 隧道/Docker 部署 | 真实部署环境验证与备份/恢复演练，见 [SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md) 与 [IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md) | 离线单测、类型检查、静态文件或 `/health` 免鉴权响应 |
| P21 端云协同 | 真实跨网/端云环境的鉴权、重连、超时与工具执行验收 | 回环自动化、注入连接或错误类型单元测试 |
| P23 外部订阅与主动外推 | 真实来源解析与各通知渠道实际送达证据、凭证脱敏与故障观察 | ICS/RSS/Webhook 测试注入/回环；本地生成草稿不等于已外送 |
| P22 Android 分享/缓存 | 真机 Gradle 构建、系统分享与缓存失效路径、真实坐标点按 | 模拟器/四视口浏览器回归或调试副本证据（[IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)） |

## 扩展时从哪里下手

- **新增工具/技能/MCP 能力：** 沿用注册与描述方式，明确输入输出和副作用级别；接入现有权限判定与审批，考虑输出大小、网络/文件边界及失败行为。至少补正向、拒绝/审批与超时回归，再更新蓝图相关边界（若改变安全模型，先写 ADR）。
- **新增主动来源、通知渠道或调度规则：** 先区分“产生事件”“准入决策”“任务执行”“送达用户”四层；复用幂等与调度持久化，不在渠道里直接跑工具或偷偷绕过 Router。真实第三方可达性必须用对应环境证据标注。
- **新增模型提供方或角色：** 接入 ModelHub 的配置/角色路由与 fallback 规则，不把厂商/密钥硬编码进业务模块；记录能力差异、失败转移与数据出境影响；`embedding` 未配置时返回 `null` 走本地哈希兜底，不回退到聊天模型。
- **修改 Worker/Job/等待/恢复：** 先画清状态归属、取消传播与重入路径，核对 `runTask`、Job 归属、步数预算与回复汇聚；以确定性时间线或注入时钟验证，避免依赖真实等待碰运气。
- **修改客户端：** 保持共享 UI 与原生薄壳的接口一致，同时消费 SSE 与 `/sync`；遵守无原生对话控件、无裸选择器、`375×812` 无横向溢出等 UI 红线，并遵守各阶段真实构建/设备验收要求。
- **修改权限/审批/端云或外部出站：** 先核对权限默认值、无审批通道的失败关闭、密钥存储与脱敏、节点本地沙箱和出站预检边界；相关变化通常需要 ADR 与真实环境验证计划。
- **演进规格体系本身：** 保持内核轻量、源记录可离线读写、生成物可重现。新增校验规则先用正反例证明有效；需要站点/索引服务/更多流程时，先评估成本与失效模式并写 ADR，不让工具替代内容质量。

**应触发 ADR 的典型变化：** 新增或移除生产依赖/基础设施；改变服务间/端云职责或数据所有权；改变同会话并发模型、事件幂等/回复归属语义；削弱或重排权限、审批、沙箱、网络/输出检查；改变持久化、备份、同步协议或其兼容承诺；大规模调整规格/发布流程本身。局部修复、补测试、文案与不改变契约的重构通常只需对应 INC/VER 与实际验证，不要制造空洞决策。

## 验证切片与维护

- 当前切片：[VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md) 记录本轮迁移实际执行的校验器、回归、类型检查与全量测试；[VER-0001](../issues/verifications/VER-0001-spec-anchored-governance-baseline.md) 是旧治理体系的历史验证；[VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 与 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md) 是从已删除旧文档合并的历史证据，均不是本轮实跑。它们不证明真实浏览器/真机、真实供应商、生产或任意输入。
- 历史缺陷：[INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) 记录同会话重叠的根因、修复与残余；本轮迁移运行了全量 `pnpm test`（含 `test/serial.test.ts`）与一次探针复跑（见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)），历史 BATCH 数字与失败运行仍只作历史证据，故保留 `resolved`。
- 未验收项：[IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)（状态后端延伸）、[IDEA-0002](../issues/ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)（P20/P21 真实环境）、[IDEA-0003](../issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)（真实外部集成与出站安全）、[IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)（Android 真机与 P22 分支）都是 `inbox`，不是已承诺或已实现。
- 维护方式：改动模块职责、主要数据流、执行/审批/存储边界、稳定不变量、扩展点或已验收能力边界，都在同一交付中更新本文件，把旧状态交给 Git 历史；若这是决策层取舍，同时新增或取代 ADR。发现实现与蓝图不一致时，先建/更新 INC 或 VER 固定事实，再修实现或显式更新蓝图，不能默默让两者分叉。验证通过数字、执行日期与逐命令证据写在 VER 记录，不写进这份当前态地图。
