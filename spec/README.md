# PocketAgent 工程上下文与规格锚定指南

这里是 PocketAgent 的工程上下文中心。它让一个改动从**当前行为与约束**出发，经得起可执行证据检查，并把为什么这样取舍留给下一位维护者。体系只使用原生 Markdown、Git 和 Node 内置模块，不需要站点生成器、插件或额外依赖。

## 先看哪里

| 入口 | 用途 |
| --- | --- |
| [AGENTS.md](../AGENTS.md) | 项目宪法：阅读顺序、场景工作流、工程红线、提交与交付规则 |
| [INDEX.md](INDEX.md) | 所有有效记录的唯一自动目录；由校验器生成，勿手改 |
| [架构蓝图](architecture/overview.md) | 当前仓库的地图：模块、数据流、主要职责、风险与修改指南 |
| [SPEC-0001…SPEC-0006](specs/) | 当前六份行为契约：准入/调度/会话串行、Worker/作业/监督、上下文/记忆/模型/持久化、主动管家/外部源/推送、多端接入/同步/工具权限、隧道/部署/端云节点 |
| [VER-0002](issues/verifications/VER-0002-spec-model-migration-and-regression.md) | 本轮规格模型迁移、文档合并与回归的实际执行、结果与局限 |
| [VER-0001](issues/verifications/VER-0001-spec-anchored-governance-baseline.md) | 旧版四类记录治理的历史验证；体系已由 ADR-0002 迁移，数字只属当时 |
| [VER-0003](issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) / [VER-0004](issues/verifications/VER-0004-batch-probe-historical-evidence.md) | 从原 ROADMAP/BATCH 合并的历史阶段验收与批处理实测；均非本轮执行 |
| [ADR-0001](decisions/ADR-0001-adopt-spec-anchored-governance.md) / [ADR-0002](decisions/ADR-0002-align-spec-governance-with-interactive-studio.md) | 旧版治理决策（已取代，保留历史）与当前采用 Interactive Studio 记录模型的迁移决定 |
| [README](../README.md) | 运行命令、能力摘要与导航；与实现冲突时以代码、测试和现行规格为准 |

不要从第一份文档顺序读到最后一份。先看任务对应的规格、模块地图和相关决定，再读源码与测试。

> **docs 已合并**：原 `docs/IMPLEMENTATION.md`、`docs/ROADMAP.md`、`docs/ALIGNMENT.md`、`docs/BATCH.md`、`docs/P20-DEPLOYMENT.md` 中的当前行为契约、架构边界、历史验收与未验证项已分别并入本目录的 SPEC、蓝图、ADR、VER 与 IDEA；旧路径与旧版 `spec/templates/`、`spec/issues/adr/`、`spec/issues/test/`、`spec/architecture/BLUEPRINT.md` 已删除，不再维护第二份真相。需要对照原文时使用 Git 历史。

## spec anchored 是什么，不是什么

**是规格锚定**：在写实现或解释行为前，先定位它服务的可观察结果、现行契约与不可破坏的边界；把重要取舍、根因和真实验证留成可追溯证据；发现文档与代码冲突时，用可复现实验判断并修正确的一方。

**不是瀑布式大设计**：小修沿用已有锚点，不需要新建一堆编号。也不是“规格永远正确”：现行规格可以随产品行为演进，但必须与实现、测试在同一交付中一致。更不是用文档假装完成：可执行事实优先于文字，计划不等于已经验证。

日常闭环：**定位锚点 → 明确验收 → 最小改动与证据 → 同步权威去处 → 检查并交付**。详细执行规则见 [AGENTS.md](../AGENTS.md)。

一个事实只放一个权威去处，其他地方链接它：

- **怎样运行、当前做什么** → 源码、可运行测试与实际观测是事实来源；**必须满足什么行为** → 当前 SPEC。
- **模块边界与总体路线图** → [架构蓝图](architecture/overview.md)。
- **为何做一个长期取舍、代价是什么** → [ADR](decisions/)；它是决定和理由记录，不是现状正确性的证明。
- **尚未确定、需要 spike 的问题** → [Idea](issues/ideas/)；不当作功能承诺。
- **实际发生的缺陷、根因、修复与残余风险** → [Incident](issues/incidents/)。
- **某次验证的计划和真实执行** → [Verification](issues/verifications/)；历史验收只作历史证据，不冒充本轮结果。

## 记录目录与生命周期

```text
spec/
  README.md                 本指南
  INDEX.md                  自动生成的记录目录
  architecture/
    overview.md             当前系统地图（蓝图不经编号记录索引管理）
  specs/                    SPEC-NNNN-kebab-slug.md
  decisions/                ADR-NNNN-kebab-slug.md
  issues/ideas/             IDEA-NNNN-kebab-slug.md
  issues/incidents/         INC-NNNN-kebab-slug.md
  issues/verifications/     VER-NNNN-kebab-slug.md
  _templates/               五类空白骨架，不是有效记录
```

同一类型内按已用最大编号加一分配，不复用退役编号。新建文件必须匹配 `PREFIX-NNNN-kebab-slug.md`：前缀大写，编号恰好四位数字，slug 使用小写 ASCII 字母、数字和单连字符。校验器扫描五类正式目录下**全部** `.md` 文件，无论是否被 Git 跟踪，也不按草稿／正式内容筛选：其中任何不匹配 schema 的文件都会使整次校验失败，因此不要把草稿放进正式目录。`_templates/` 与 `architecture/` 不产生记录、不进引用解析或索引；模板及架构图的本地链接仍须存在，不要把真实记录藏进模板。

| 类型 | `type` 与 ID 前缀 | 允许状态 | 记录什么 |
| --- | --- | --- | --- |
| 行为规格 | `spec` / `SPEC` | `draft`, `current`, `superseded`, `retired` | 当前可观察行为契约与验收边界；新行为用新规格取代旧规格并保留历史 |
| 架构决定 | `adr` / `ADR` | `proposed`, `accepted`, `rejected`, `superseded`, `deprecated` | 一个有长期影响的决定、备选与代价；`proposed` 不是批准，`accepted` 是生效约束而非实现已完成的证明 |
| 可行性推演 | `idea` / `IDEA` | `inbox`, `assessing`, `parked`, `graduated`, `rejected` | 可证伪假设、范围、spike、成本、淘汰门槛与晋升去向；没有真实推进时保持 `inbox` |
| 缺陷闭环 | `incident` / `INC` | `open`, `investigating`, `mitigated`, `resolved`, `closed`, `blocked` | 已观察影响、复现、机制根因、修复、回归与残余；未复现不能 resolved |
| 测试证据 | `verification` / `VER` | `planned`, `running`, `passed`, `failed`, `blocked`, `inconclusive` | 运行前计划与运行后真实环境、退出码、结果、范围、局限；`planned` 不是 verified |

ADR 的替代链用机器可校验的 `supersedes: [ADR-旧号]` 与 `supersededBy: [ADR-新号]` 表示：新决定生效成为 `accepted` 时，旧 ADR 状态改为 `superseded` 并保留原文；后继被更晚的 ADR 取代时可继续成链。`proposed` 的提案可以预先写 `supersedes`，但旧 ADR 在提案生效前不改状态。驳回的备选不另造“拒绝 ADR”，写在新 ADR 的方案比较里。具体骨架见 [ADR 模板](_templates/ADR.md)。

## 记录头部：简单、单行、可校验

所有编号记录以 `---` 包围的 front matter 开始。校验器故意只支持简单标量（`key: value`，可用成对单/双引号）和单行数组（`related: [IDEA-0001, VER-0001]` 或 `[]`），不是任意 YAML；不需要引号解析器或新依赖。值一行写完，多行正文放在 front matter 之后。

必需字段：`id`、`type`、`title`、`status`、`date`、`summary`、`related`。`title`/`summary` 非空；`date` 必须是真实存在的 `YYYY-MM-DD` 日历日期；`related` 是单行数组，元素必须是由扫描结果建立的记录集合中已存在的 ID，不引用自己、不重复。引用检查只证明目标 ID 存在于该集合，不证明目标记录结构合法或语义相关；若目标结构非法，整体校验仍失败。ADR 另可用 `supersedes`、`supersededBy`（单行数组，只能含已存在 ADR ID）。不允许未知字段，防止拼写错误悄悄绕过校验。正文必须有内容。数组不支持嵌套、跨行或转义，标量只做简单成对引号去壳，不是任意 YAML。

头部之后是中文正文，推荐段落：背景与约束 → 决定或假设 → 后果/证据/验收 → 局限与后续。模板中的占位符必须全部替换；示例与真实记录见下表。

| 想记录的问题 | 模板 | 已落盘的例子 |
| --- | --- | --- |
| 行为契约变了 | [SPEC 骨架](_templates/SPEC.md) | [准入、协调调度与同会话串行](specs/SPEC-0001-intake-routing-and-session-serial-execution.md)、[固定域名隧道、Docker 部署与端云节点](specs/SPEC-0006-tunnel-docker-and-cloud-node.md) |
| 做了或提议长期架构取舍 | [ADR 骨架](_templates/ADR.md) | [程序护栏](decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)、[云端节点代理](decisions/ADR-0006-cloud-node-proxies-local-capabilities-without-cloud-execution.md)、[出站安全预检](decisions/ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md) |
| 有值得验证的未知 | [IDEA 骨架](_templates/IDEA.md) | [状态后端与端侧 daemon](issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)、[真实订阅源、第三方推送与出站安全](issues/ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md) |
| 发现严重或重复缺陷 | [INC 骨架](_templates/INC.md) | [ingest 绕过队列导致同会话重叠](issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) |
| 要计划并报告真实验证 | [VER 骨架](_templates/VER.md) | [本轮迁移回归](issues/verifications/VER-0002-spec-model-migration-and-regression.md)、[历史批处理实测](issues/verifications/VER-0004-batch-probe-historical-evidence.md) |

## 几类记录怎样落到工程实践

**SPEC：只写现在有效且有证据的行为。** 逐条写输入、状态、输出、错误与边界，区分“必须成立”和“不保证”。行为改变时同步更新可执行证据与 SPEC；整体契约被替换时旧规格标 `superseded` 并保留历史。蓝图只做地图，不把字段全集、错误码、逐行算法抄成第二份规格。当前六份 SPEC 的边界与未覆盖见各自“验收与未覆盖”节以及 [VER-0002](issues/verifications/VER-0002-spec-model-migration-and-regression.md)。

**Idea：先写可失败的实验。** 从 `inbox` 开始，列已知事实与未知，写出可证伪假设（若机制是 A，在隔离环境应观察到 B），限定范围、时间/成本、环境、最小 spike 与晋升/淘汰条件。优先临时夹具、Mock 或已有真实本地工具；不写用户数据，不擅自付费调用。实验结果之前不写通过，没有执行就不标 `assessing`，更不虚构 `verified` 状态。结果支持方向时再开独立实现任务/ADR/VER；否定结果也是资产。现有例子见 [IDEA-0001](issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 与 [IDEA-0004](issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)。

**ADR：解释一个决定及代价。** 至少比较现状与两个现实可选路径，写清约束、淘汰理由、正面收益、负面成本、证据锚点、状态与何时需要重新评估。回溯建档必须说明理由由现存代码/测试/契约重建，不编造评审会议或一致同意；未生效的设计不写 `accepted`。可参考从当前实现回溯的 [ADR-0003](decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 与 [ADR-0005](decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)。治理模型本身的变化由 [ADR-0002](decisions/ADR-0002-align-spec-governance-with-interactive-studio.md) 取代 [ADR-0001](decisions/ADR-0001-adopt-spec-anchored-governance.md)。

**INC：闭环的是机制，不是猜测。** 只记录真实发生并有证据的问题，先写症状、用户/验收影响、环境与复现，再列假设以及能排除它的观察，直至解释根因。修复保持最小，并保留旧实现会失败、修复后通过的定向回归；再按影响面验证。没有复现、未验证修复或未回归时不能 resolved/closed。残余风险要具体，例如只证明某个入口路径而不是所有并发入口，见 [INC-0001](issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)。没有生产遥测就明说，不能为使事故“完整”而编线上指标。已关闭记录只追加后续证据，不重写旧时间线。

**VER：计划与结果写在同一编号，时间上先计划后回填。** 运行前先写要回答的问题、范围/非目标、运行时与基线、精确命令、逐项通过/失败判据。运行后填写实际日期、环境版本、退出码、测试数（通过/失败/跳过）、可核对耗时/产物位置与偏离。真实失败就 `failed`，无法执行就 `blocked`，证据不足以判断就 `inconclusive`，保留原因且不削弱判据；范围全完成才 `passed`，并写清仍不能推出的结论。要分别报告定向与全量测试，不重复运行同一套还凑数。一个命令的管道末尾退出 0 不等于原命令成功；日志与临时夹具不提交。历史报告只能作历史证据，不可把上轮数字填成本轮执行；[VER-0003](issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 与 [VER-0004](issues/verifications/VER-0004-batch-probe-historical-evidence.md) 是从已删除旧文档合并的历史证据，不是本轮复跑。

## 校验与索引命令

在仓库根目录运行（Node 20+，仅内置模块，无需安装新依赖）：

```bash
pnpm spec:index   # 等价于 node scripts/spec.mjs --write；校验后确定性生成 INDEX.md
pnpm spec:check   # 等价于 node scripts/spec.mjs --check；只读校验，不自动改文件
pnpm exec vitest run test/spec-governance.test.ts  # 校验器自身回归（临时目录夹具）
```

`spec:index` 在任何记录、关系或本地链接有错时不会写入索引。成功的 `--write` 仅写 `spec/INDEX.md`：按固定类型和编号排序，内容全部来自 front matter，无当前时间、随机数或本机信息，因此重复运行逐字节一致。`spec:check` 校验：

- 记录 front matter 可解析、必填、非空、无未知/重复字段；日期是真实日历日。
- 文件名、ID 前缀、目录与 `type` 一致；ID 形如 `PREFIX-NNNN`，校验检测 `type/id` 组合重复，不承诺跨类型全局唯一。前缀与类型、目录不匹配本身即失败。
- `status` 在所属类型的白名单内；只有 ADR 可声明 `supersedes`／`supersededBy`。ADR 替代要求被取代者状态为 `superseded` 并列入后继，后继状态不是 `proposed`／`rejected` 且回列被取代者。环检测只沿每份 ADR 的 `supersededBy` 首元素追链，不是任意图的全环检测。`related` 与取代引用必须格式合法、非自引、无重复、指向已存在记录；这些有限规则不替代人工判断决定是否真正被替代。
- `AGENTS.md`、`README.md`、`docs/**/*.md`（若存在）与 `spec/**/*.md` 中 Markdown 行内本地相对链接的目标存在；代码块与行内代码里的示例不算链接，`http(s)://` 等外部地址与纯 `#anchor` 不检查。只验证目标文件或目录存在，不验证锚点拼写、外站可达或内容真伪。
- `INDEX.md` 存在且与实际记录重新生成的预期内容逐字节相同；手改、漏生成或过期均失败。记录结构错误通常带仓库相对路径和字段，只有部分错误带行号；错误输出到标准错误，退出码为 1，校验不自动改写索引。

**校验器不证明事实。** 它不能判断根因是否成立、测试是否真实执行、模型输出质量、历史解释是否可靠或证据是否足够。那是评审、可复现实验和 Verification 的职责；静态校验通过也不能把 `planned` 当成 `passed`。

## 维护这张上下文网

- 行为改动：现行 SPEC 与关键测试同步；跨模块边界、依赖、数据流变化：更新蓝图；形成长期决定：新 ADR；只有未知：Idea；严重缺陷：Incident；实际执行：VER。不要为了形式给每个小修新编号，也不要让真正重要的事实只留在聊天里。
- 蓝图只做地图。稳定的模块/数据流/不变量/风险/修改指南可写；字段全集、错误码、逐行算法留在源码、测试或 SPEC，否则地图会变第二份规格并漂移。
- 证据优先提交短哈希 + 仓库路径 + 符号/测试名，必要时加行号。行号会漂移，符号和可重跑命令更耐久。当前执行数字只写 VER，历史验收注明来源与“非本轮”；架构只链接 VER 说明验证边界。
- 相对路径以所在文件为准。根 `AGENTS.md` 指向 `spec/...`，`spec/README.md` 用 `specs/...`，`spec/specs/` 到根用 `../../`。旧链接迁移时保留短兼容入口；不改历史设计正文去冒充现在。
- 每次新建/修改记录后运行 `pnpm spec:index` 与 `pnpm spec:check`。不要手改索引，不要仅因校验通过就删减失败或局限。交付时只暂存本次任务文件，遵守 [AGENTS.md](../AGENTS.md) 的提交与推送约定。
