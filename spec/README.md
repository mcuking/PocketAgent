# 工程上下文与规格锚定指南

本页是 PocketAgent **记录流程的唯一权威**：从有效契约出发，用源码与真实执行判断实现，再把差距、决定和证据留在合适位置。体系只用 Markdown、Git 与 Node 内置模块；[AGENTS.md](../AGENTS.md) 保留必须规则、工程红线与交付政策。

<a id="task-navigation"></a>

## 从任务找到锚点

先按任务读相关规格与 [架构蓝图](architecture/overview.md)，再读涉及的源码、测试和配置；[INDEX.md](INDEX.md) 是自动生成的记录目录，[仓库 README](../README.md) 提供运行入口。无需顺序读完所有记录。

| 本次任务 | 契约、决定与实现 / 测试入口 |
| --- | --- |
| 准入过滤、幂等、同会话串行、拆单、投机草稿 | [SPEC-0001 核心条款](specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract)（`INTAKE-01`～`03`、`SERIAL-01`～`02`、`DRAFT-01`），取舍见 [ADR-0003](decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)；源码 [`intake.ts`](../src/intake.ts)、[`router.ts`](../src/router.ts)、[`router-session.ts`](../src/router-session.ts)；测试 [`intake.test.ts`](../test/intake.test.ts)、[`serial.test.ts`](../test/serial.test.ts)、[`speculative.test.ts`](../test/speculative.test.ts) |
| Worker ReAct、后台作业、阶段视图、Watchdog 判官 | [SPEC-0002](specs/SPEC-0002-worker-jobs-and-supervision.md)、[ADR-0004](decisions/ADR-0004-full-duplex-jobs-with-model-watchdog-and-hard-thresholds.md)；源码 [`agent.ts`](../src/agent.ts)、[`jobs.ts`](../src/jobs.ts)、[`stage.ts`](../src/stage.ts)、[`watchdog.ts`](../src/watchdog.ts)；测试 [`agent.test.ts`](../test/agent.test.ts)、[`duplex.test.ts`](../test/duplex.test.ts)、[`jobs.test.ts`](../test/jobs.test.ts)、[`watchdog.test.ts`](../test/watchdog.test.ts) |
| 上下文压缩、SQLite 三层个人记忆、ModelHub、状态后端 | [SPEC-0003](specs/SPEC-0003-context-memory-models-and-persistence.md)、[ADR-0005](decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)；源码 [`context.ts`](../src/context.ts)、[`memory-store.ts`](../src/memory-store.ts)、[`models.ts`](../src/models.ts)、[`state.ts`](../src/state.ts)；测试 [`context.test.ts`](../test/context.test.ts)、[`persona-memory.test.ts`](../test/persona-memory.test.ts)、[`models.test.ts`](../test/models.test.ts)、[`state.test.ts`](../test/state.test.ts) |
| 主动管家节律、免打扰、ICS/RSS 订阅、四通道外推 | [SPEC-0004](specs/SPEC-0004-proactive-butler-and-external-integrations.md)、[ADR-0007](decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)；源码 [`proactive.ts`](../src/proactive.ts)、[`feed-sources.ts`](../src/feed-sources.ts)、[`outbound-notifier.ts`](../src/outbound-notifier.ts)、[`network-safety.ts`](../src/network-safety.ts)；测试 [`proactive-p11.test.ts`](../test/proactive-p11.test.ts)、[`proactive-p23.test.ts`](../test/proactive-p23.test.ts) 等 |
| 多端接入、SSE + `/sync` 双轨同步、远程审批、工具权限沙箱、文档/Vault/MCP | [SPEC-0005 同步与护栏条款](specs/SPEC-0005-clients-sync-and-tools.md#guardrail-contract)（`SYNC-01`～`02`、`PERM-01`～`03`）；源码 [`server.ts`](../src/server.ts)、[`permissions.ts`](../src/permissions.ts)、[`approvals.ts`](../src/approvals.ts)、[`apps/web`](../apps/web)、[`apps/macos`](../apps/macos)、[`apps/android`](../apps/android)；测试 [`server.test.ts`](../test/server.test.ts)、[`client-p12.test.ts`](../test/client-p12.test.ts)、[`p22-upload-doc.test.ts`](../test/p22-upload-doc.test.ts) |
| 固定域名隧道、Docker 常驻部署、Mac 出站执行节点 | [SPEC-0006](specs/SPEC-0006-tunnel-docker-and-cloud-node.md)、[ADR-0006](decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)；源码 [`tunnel.ts`](../src/tunnel.ts)、[`node-bridge.ts`](../src/node-bridge.ts)、[`Dockerfile`](../Dockerfile)；测试 [`tunnel-p20.test.ts`](../test/tunnel-p20.test.ts)、[`server-p20.test.ts`](../test/server-p20.test.ts)、[`node-bridge-p21.test.ts`](../test/node-bridge-p21.test.ts) |
| 验收或历史结论复核 | 按 [记录索引](INDEX.md) 找对应版本、环境与范围的 VER；[VER-0005](issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md) 是本轮工作流、校验器与核心条款复核；[VER-0002](issues/verifications/VER-0002-spec-model-migration-and-regression.md) 是迁移基线实跑；[VER-0001](issues/verifications/VER-0001-spec-anchored-governance-baseline.md)、[VER-0003](issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md)（含追加勘误）与 [VER-0004](issues/verifications/VER-0004-batch-probe-historical-evidence.md) 是历史证据；缺陷闭环见 [INC-0001](issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) |

迁移前的 `docs/` 五篇长文只从 Git 历史 `b7d102c` 追溯，不恢复重复副本，也不把其中过时阶段状态当作现行约定。

## 事实、契约与实现差距

| 载体 | 权威范围 | 不能据此声称 |
| --- | --- | --- |
| 源码、可运行测试与真实观测 | 现在如何实现、某次执行实际发生什么 | 未测环境、真实供应商或未来能力已通过 |
| `current` SPEC | 当前有效的行为要求与验收边界 | 所有要求已经实现或验收通过 |
| 蓝图 / ADR | 模块地图 / 一个长期决定及理由、代价 | 逐条行为契约或实现进度证明 |
| Idea / Incident / Verification | 待证伪未知 / 有界缺陷与根因 / 指定运行证据 | 功能承诺 / 所有环境都已安全 / 全系统质量认证 |

文档与实现冲突时，先用最小复现、源码或探针定位事实；若实现违约则修复代码，若要求需要改变则明确变更及兼容影响。**目标要求、当前实现差距、验证证据分别写**，不能因为“源码现状如此”或测试失败就悄悄降低契约要求，也不能因为规格标为 `current` 就宣布测试已通过。一个事实只放一个权威去处，其他位置链接它。

## 按风险选最小交付

日常闭环：定位锚点 → 明确可证伪验收 → 最小改动与相称证据 → 同步权威文档 → 检查交付。修 Bug 先复现，新能力先明确关键失败用例；证据强度必须与结论范围匹配。

| 场景 | 默认必要交付 | 何时另建记录 |
| --- | --- | --- |
| 文案、注释、无行为变化的整理 | 修改对应文件，运行相关检查（如 `pnpm spec:check`、`git diff --check`） | 不新建任何编号记录 |
| 普通功能、恢复原契约的局部缺陷修复 | 沿用原 SPEC 条款＋最小实现＋相关测试（`pnpm typecheck`、`pnpm test`）；行为变化时原地更新对应领域 SPEC | 单测结果写进提交说明或 PR，无需新建 IDEA/INC/VER |
| 新业务领域或整体替代旧契约 | 新 SPEC；相关实现入口、验收与未覆盖范围 | 新领域可与既有 `current` SPEC 并存；整体替代需标清新旧关系 |
| 方向或可行性尚不明确 | [IDEA 模板](_templates/IDEA.md)：可证伪假设、最小有界实验、成本/停止条件 | 形成决定或有效要求后链接 ADR/SPEC/实现任务 |
| 模块、依赖、存储、信任或并发边界的长期取舍 | [ADR 模板](_templates/ADR.md)：现实备选、淘汰理由、决定与代价；必要时更新蓝图 | 改变已接受决定才新建替代 ADR |
| 跨层、反复发生、原因不明或逃逸到真实路径的缺陷 | 在普通流程上增加 [INC 模板](_templates/INC.md)：复现、机制根因、最小修复、回归与有界关闭条件 | 普通开发自测红灯不自动建事故 |
| 真实集成、发布前验收或需要独立保存的执行证据 | [VER 模板](_templates/VER.md)：先定范围与判据，再保留逐次运行事实与结论 | 普通开发单测无需新建 VER；同一验收可追加复跑，独立验收用新编号 |

### SPEC 如何演进

本仓库按业务域维持稳定的六份规格（`SPEC-0001`～`SPEC-0006`）。[规格模板](_templates/SPEC.md) 用稳定的领域条款 ID 表达输入、状态变化、输出、错误和不保证事项，例如 `SPEC-0001/SERIAL-01`、`SPEC-0005/SYNC-01`。同域兼容演进保留 ID 并原地更新原 SPEC，新增条款分配新 ID，删除条款说明退役原因且不复用；改变要求写明变化与兼容影响，普通 feature 不另发一个 SPEC 编号。

`draft` 可以描述已经明确、尚待实现的目标契约，并单列已实现与待实现部分；尚未确定的方向留在 Idea。`current` 表示约定已生效，不是测试通过状态。整体替代时，新旧 SPEC 在正文用真实相对链接说明关系，旧文标 `superseded` 并保留历史；不增加 front matter 字段，`supersedes`/`supersededBy` 只供 ADR 使用。新领域的有效规格可以同时为 `current`，无须退役无关规格。

契约到证据的映射用“条款 ID → 源码符号 → 测试名称/命令 → 实现差距/验证边界”；文件必须用真实 Markdown 相对链接，便于现有链接检查。测试存在只说明入口存在，实际运行结果另列；当前不要求脚本解析条款 ID 或片段锚点。

### Idea 与 ADR

Idea 从 `inbox` 开始，实际评估时为 `assessing`，暂放用 `parked`，否定用 `rejected`，形成去向后用 `graduated` 并链接。记录已知/未知、可证伪假设、最小 spike、时间/成本上限与停止条件。优先隔离夹具和已有工具；动用户数据或付费真实调用须已有明确授权与预算。实验代码进入产品需独立实现与验收，探索不冒充承诺。

ADR 一个文件一个决定，说明约束、现状/不改变与现实备选、淘汰理由、收益、代价、迁移/回滚和复审条件；小决定不凑备选数量。回溯建档注明依据，不编造批准或会议。`proposed` 不是批准，`accepted` 表示决定生效，不证明全部落地。必要笔误修正或证据引用勘误可在原文追加并标日期，保留原意与历史语境；**改变决定才新建 ADR**（例如 [ADR-0002](decisions/ADR-0002-align-spec-governance-with-interactive-studio.md) 取代旧 [ADR-0001](decisions/ADR-0001-adopt-spec-anchored-governance.md)）。

替代 ADR 用新文 `supersedes: [ADR-旧号]` 与旧文 `supersededBy: [ADR-新号]` 双向表示；新决定生效后，旧文改 `superseded` 并保留原决定。提案可先声明 `supersedes`，不提前退役旧文。未选备选留在方案比较，不另造“拒绝 ADR”；独立提案未采用或退出使用才用 `rejected` / `deprecated`。

### Incident：有界缺陷关闭

只记录已观察缺陷，写清用户/验收影响、版本环境、最小复现、区分性实验与根因机制。区分首次发现与回归引入，未知就写未知；无生产遥测不编线上指标。修复保留旧实现失败、修复后通过的定向回归，再按影响面验证，证据引用绑定实际运行版本和环境。

`open` / `investigating` / `mitigated` / `blocked` 描述排查处置；根因、修复与相称回归成立才 `resolved`。预先界定的缺陷关闭条件满足，且残余风险与后续入口明确后可 `closed`（见 [INC-0001](issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)），不要求证明所有跨进程、平台或崩溃路径永远安全。关闭范围内关键证据缺失则保持打开；范围外未知另追，不能事后缩小范围掩盖失败。时间线与失败事实保留，后续只追加有日期的证据和处置结论。

### Verification：逐次事实与范围结论

同一验收先写计划再回填。计划明确问题、范围/非目标、版本/环境、精确命令或操作、通过/失败/阻塞判据；状态从 `planned` 到真实执行中的 `running`，不预写通过。

每次独立运行单列：日期与时区、被测提交和工作区差异、运行时/工具版本、范围、精确命令、原命令退出码、实际通过/失败/跳过数、观察与原始日志引用。版本或环境变化、修复后复跑须新行或新节，不覆盖前次失败。不得用管道末尾退出码、记忆、截断输出或历史数字拼出结果；未记录的数据如实写未知。出现前后矛盾时追加带日期的勘误或新验证，保留原始历史，不静默涂改旧结论。

结论与执行表分开，明确由哪些运行支持哪个版本与范围：预定范围和判据全部满足才 `passed`；范围内仍有失败为 `failed`，无法执行为 `blocked`，证据不足为 `inconclusive`。修复后合格复跑可支持通过，原失败仍保留；范围外失败单列影响与追踪，不机械替代本次结论，也不能事后把失败移出范围。范围调整保留原计划、原因与影响，未执行/跳过项若属于必要判据则不能算通过。

证据按能力分层：类型检查/构建证明静态约束与产物；Node 纯逻辑与回环 HTTP 不证明真实浏览器渲染、真机、跨公网隧道或第三方送达；Mock/注入不证明真实模型质量、计费或子进程清理；批处理探针仅证明对应假模型、编译产物与单机条件。历史证据必须带原日期、提交、环境与来源，显著标注“非本轮”；不要混成当前全量结论。

## 记录格式与目录

| 类型 / 目录 | ID 前缀 | 允许状态 |
| --- | --- | --- |
| `spec` / `specs/` | `SPEC` | `draft`, `current`, `superseded`, `retired` |
| `adr` / `decisions/` | `ADR` | `proposed`, `accepted`, `rejected`, `superseded`, `deprecated` |
| `idea` / `issues/ideas/` | `IDEA` | `inbox`, `assessing`, `parked`, `graduated`, `rejected` |
| `incident` / `issues/incidents/` | `INC` | `open`, `investigating`, `mitigated`, `resolved`, `closed`, `blocked` |
| `verification` / `issues/verifications/` | `VER` | `planned`, `running`, `passed`, `failed`, `blocked`, `inconclusive` |

从 [模板目录](_templates/README.md) 复制必要骨架；编号在同类型已用最大值上加一，不复用退役编号。文件名为 `PREFIX-NNNN-kebab-slug.md`：大写前缀、四位编号、小写 ASCII 字母/数字/单连字符 slug，须与 ID 一致。正式目录扫描全部 `.md`，无论是否被 Git 跟踪；合法的 `draft` 也要完整头部与有意义正文，未填骨架不放入正式目录。模板和蓝图不产生编号记录，但本地链接仍受检查。

头部用 `---` 包围，必填 `id/type/title/status/date/summary/related`。只支持一行标量与单行数组（如 `related: []`），不是任意 YAML；`title/summary` 非空，日期为真实 `YYYY-MM-DD` 日历日，正文非空。数组不跨行、不嵌套，标量仅做成对引号去壳。未知/重复字段会失败，ADR 以外不得用替代字段。

`related` 必填，可为空数组；非空元素须是完整 schema 有效的已有记录 ID，不自引、不重复、不引用未来占位编号。ADR 的 `supersedes` / `supersededBy` 也用单行数组，只含 ADR ID。完整 schema（含文件名与 ID 一致）合格后记录才参与引用解析与索引候选；任何记录、关系或本地链接错误都会阻止索引写入。

<a id="validation"></a>

## 维护与校验

证据优先提交短哈希、仓库相对文件链接、符号/测试名和可重跑命令。原始日志留在受控证据位置，用可复核的运行/产物 ID 或地址引用；不提交密钥、用户数据、临时数据库、原始日志或本机绝对路径。来源不可访问或日志未保留时明示证据限制，不把临时路径冒充长期凭据。蓝图只写模块、数据流、不变量、风险与修改导航，逐条要求留给 SPEC。

在仓库根目录使用 Node 20+，不需新增依赖：

```bash
pnpm spec:index   # 等价于 node scripts/spec.mjs --write；校验后确定性生成 spec/INDEX.md
pnpm spec:check   # 等价于 node scripts/spec.mjs --check；只读检查记录、关系、本地链接与索引一致性
pnpm spec:test    # 等价于 node --test scripts/spec.test.mjs；零依赖隔离回归，不运行产品测试
```

[CI 工作流](../.github/workflows/spec.yml) 在 push/PR 时在 Node 20/22/24 下运行 `spec:test`（[spec.test.mjs](../scripts/spec.test.mjs)）与 `spec:check`，只验证文档工具与记录结构，不运行产品测试；远端是否通过以对应 Actions 运行结果为准。`pnpm test` 还会运行仓库原有的 Vitest 治理回归 [`test/spec-governance.test.ts`](../test/spec-governance.test.ts)。

新增/修改记录后先生成索引再检查；仅改正文、指南或模板且头部不变时索引通常不变，仍需 `spec:check`。修改校验器时运行 `spec:test`。协作期间由集成人统一生成索引。生成仅写 [INDEX.md](INDEX.md)，按固定类型/编号排序，无时间戳或本机信息；错误时不写索引，勿手改。

[校验器](../scripts/spec.mjs) 检查完整头部 schema、文件名/目录/类型/ID、状态和引用；ADR 替代须满足状态与双向关系，并沿 `supersededBy` 的所有后继分支检测环。本地 Markdown 行内链接扫描 `AGENTS.md`、`README.md`、`README.en.md`（若存在）与 `spec/**/*.md`（含模板与蓝图），去除 query/fragment 后只查目标存在；代码示例、外链与纯锚点不检查，片段拼写、条款含义和外站可达性不在保证内。索引与重新生成的预期逐字节比较；失败退出 1，不自动修正文档。

交付前检查差异、权威去处、事实/要求/计划及证据范围，运行相称校验，只交付任务文件；提交与推送遵守 [AGENTS.md](../AGENTS.md)。结构校验通过不证明正文正确、测试真实执行或根因成立。
