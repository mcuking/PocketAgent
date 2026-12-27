---
id: ADR-0002
type: adr
title: 对齐 Interactive Studio 的五类记录与校验模型
status: accepted
date: 2026-12-27
summary: 采用 SPEC/ADR/IDEA/INC/VER 五类记录、_templates 与零依赖校验器，将旧 ADR/TEST 迁移并把 docs 内容并入 spec。
related: [ADR-0001, VER-0001, VER-0002, VER-0005]
supersedes: [ADR-0001]
---

# ADR-0002：对齐 Interactive Studio 的五类记录与校验模型

> 本决定由 2026-12-27 的迁移交付直接确定，依据用户明确要求与外部 Interactive Studio 仓库的现行 spec 基线（`5d37305`）对照后作出，不是历史评审或团队投票记录。它取代 [ADR-0001](ADR-0001-adopt-spec-anchored-governance.md)，旧决定原文保留供追溯；参考仓库不在本仓库内，故不写成仓库内链接。

## 背景、驱动因素与边界

仓库在 2026-12-27 较早的交付（`b7d102c`）中已经落地一套规格锚定治理：`spec/issues/{idea,adr,bug,test}/` 四类记录、`spec/templates/`、`spec/architecture/BLUEPRINT.md`，以及一个校验 front matter、必需 H2 栏目、双向 `related`、`created/updated`、ADR 标量 `superseded_by` 的严格校验器和 55 条 Vitest 回归；该交付的实际验证记录在历史 [VER-0001](../issues/verifications/VER-0001-spec-anchored-governance-baseline.md)。它解决了“决策、缺陷、验证散落在对话里”的问题，不是失败方案。

与此同时，仓库的 `docs/` 仍保留五篇长文档：`docs/IMPLEMENTATION.md`（699 行源码机制导读）、`docs/ROADMAP.md`（461 行阶段路线、现态与历史验收）、`docs/ALIGNMENT.md`（与两篇公开文章的逐条对齐与缺口）、`docs/BATCH.md`（批处理实测数据）和 `docs/P20-DEPLOYMENT.md`（固定域名隧道与 Docker 部署指引）。这些内容与 `spec/` 的架构蓝图、行为契约、决定与验证证据大面积重叠，且互相存在漂移风险：例如旧 `ALIGNMENT.md` 把目标驱动记为未做，而后续 P11 已实现；旧 `IMPLEMENTATION.md` 附录 B 的状态文件列表早于 SQLite 记忆库与安排提醒落盘。读者无法仅凭目录判断哪一份是当前事实。

用户要求：（1）完全按照 `interactive-studio` 的 spec 体系改造当前项目 spec，包括文件命名；（2）检查 `docs/` 下内容，能把有价值部分合并进当前 spec 的就合并，随后删除与 spec 重复的 docs。Interactive Studio 的现行基线（`5d37305`）使用五类记录（`SPEC` / `ADR` / `IDEA` / `INC` / `VER`）、`_templates/`、`specs/`、`decisions/`、`issues/{ideas,incidents,verifications}/`、`architecture/overview.md`，校验器只支持 `id/type/title/status/date/summary/related` 与 ADR 的 `supersedes`/`supersededBy`，不强制正文栏目或 `related` 对称。本次约束仍是零第三方依赖、原生 Markdown + Node 内置模块、历史证据不改写、不修改 PocketAgent 运行时行为。

## 备选方案及取舍

### 备选 A：保留旧四类记录、旧模板与旧校验器不动

旧体系已经通过 55 条回归，约束更严（必需 H2、双向关联、`created/updated`、标量 `superseded_by`、测试黑盒覆盖），保留它可避免迁移成本。淘汰原因是与用户明确要求及 Interactive Studio 基线不一致，且 docs 与 spec 的双份真相没有解决；旧体系把缺陷与验证分别叫 BUG/TEST，而跨项目统一约定使用 INC/VER，继续并行两套术语会让后续交接和跨仓库复用成本更高。

### 备选 B：只把目录、模板与文件名改成对齐，保留旧 front matter 与旧校验器

这种混合方案改动小、可保留严格校验，但 `spec/README.md` 必须描述一套与 Interactive Studio 不同的 schema，校验器也必须继续维护 `created/updated`、`superseded_by`、必需章节等差异；它无法满足“完全按照”且更容易让读者困惑。因此淘汰。

### 备选 C：全量采用 Interactive Studio 五类记录与校验器，并把 docs 合并进 spec 后删除

优点：与参考项目同一套目录、命名、状态机、front matter 与模板；单一入口减少 docs 与 spec 的重复；旧的决定与验证以迁移后的形态保留。代价：旧校验器的严格章节/对称检查不再由工具强制，需靠模板、评审与新的回归夹具维持；现有 README、AGENTS 与记录中的路径必须逐条更新；`docs/` 历史长文不再以原路径存在，外部旧链接会失效，只能通过 Git 历史追溯。综合看收益大于成本，采用本方案。

### 备选 D：引入站点生成器、外部 tracker 或第三方 YAML/校验框架

与旧 ADR-0001 的评估一致：这些方案增加依赖、部署或网络前提，不解决“一个事实一个权威去处”的核心问题，反而扩大维护面；且本次要求是轻量原生 Markdown，不采用。

## 决定

1. **目录与命名**：`spec/` 采用 `architecture/overview.md`、`specs/SPEC-NNNN-kebab-slug.md`、`decisions/ADR-NNNN-kebab-slug.md`、`issues/ideas/IDEA-NNNN-kebab-slug.md`、`issues/incidents/INC-NNNN-kebab-slug.md`、`issues/verifications/VER-NNNN-kebab-slug.md`、`_templates/{README,SPEC,ADR,IDEA,INC,VER}.md`。删除旧的 `spec/templates/`、`spec/issues/adr/`、`spec/issues/test/`、`spec/architecture/BLUEPRINT.md`；`spec/README.md` 重写为对方指南的 PocketAgent 版本。
2. **记录迁移**：旧 `TEST-0001` 迁移为历史验证 [VER-0001](../issues/verifications/VER-0001-spec-anchored-governance-baseline.md)；旧 [ADR-0001](ADR-0001-adopt-spec-anchored-governance.md) 原文保留、状态改为 `superseded` 并回填 `supersededBy: [ADR-0002]`，本 ADR 以 `supersedes: [ADR-0001]` 取代它。历史实测正文不改写，只更新失效路径与身份，并在文中明确“历史证据/非本轮执行”。
3. **校验器与回归**：`scripts/spec.mjs` 采用 Interactive Studio 的零依赖校验器（仅调整索引标题与 `pnpm` 命令提示），支持 `--write` / `--check` / `--help`；`package.json` 的 `spec:index` / `spec:check` 改为调用这两个参数。`test/spec-governance.test.ts` 重写为针对新校验器的临时目录黑盒回归。
4. **docs 合并与删除**：原五篇文档的内容按权威去处拆分——当前可观察行为进入 [SPEC-0001](../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 至 [SPEC-0006](../specs/SPEC-0006-tunnel-docker-and-cloud-node.md)；模块地图、已知缺口与验证矩阵进入 [架构蓝图](../architecture/overview.md)；长期取舍建成 [ADR-0003](ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 至 [ADR-0007](ADR-0007-bounded-outbound-integrations-with-preflight-only-safety.md)；历史阶段验收进入 [VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) 与 [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md)；批处理事故进入 [INC-0001](../issues/incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)；未验收真实环境、第三方送达、真实设备与状态后端延伸进入 [IDEA-0001](../issues/ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 至 [IDEA-0004](../issues/ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)。迁移完成后删除 `docs/` 及其中文件；README、README.en、AGENTS 与脚本中的旧路径同步改写，`scripts/batch-probe.mjs` 不再回写 `docs/BATCH.md`。
5. **记录边界**：`related` 只要求目标存在、非自引、无重复，工具不再强制双向；正文仍按模板写清背景、决定/行为、证据与局限。历史数字只出现在 VER 的历史证据区或明确标注“历史证据，非本轮执行”，本轮验证数字只写进 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)。

## 后果

### 正面与获得的能力

- PocketAgent 与 Interactive Studio 共用同一套记录类型、目录、命名、状态机与校验语义，跨仓库协作和 Agent 接力不必重新学习第二套约定。
- `docs/` 与 `spec/` 的重复被消除：当前行为只在 SPEC，地图只在蓝图，历史只在 VER，未验证只在 IDEA；旧文档中的关键常量、机制、验收数字与未验收边界没有随删除丢失。
- 校验器更小而透明（单文件、仅 Node 内置模块），索引确定性、本地链接存在性与 ADR 取代链仍被自动检查；历史决定与验证有明确的迁移说明。
- 既有旧记录没有静默消失：ADR-0001 与 VER-0001 保留原文和当时结论，迁移事实由本 ADR 与 VER-0002 记录。

### 负面、成本与残余风险

- 旧校验器强制的必需章节、双向 `related`、`created/updated` 与标量 `superseded_by` 不再由工具保证；新校验器只检查结构、引用存在、状态/日期、ADR 取代对称与首后继环、本地链接和索引一致性。结构完整与内容真实仍靠模板、评审与实跑证据，不能把 `spec:check` 通过当成事实认证。
- `docs/` 删除后，仓库内旧链接全部改写；仓库外指向旧 docs 路径的链接会失效。需要旧全文时只能查 Git 历史（`docs/` 删除前的内容可由迁移提交回溯）。
- 迁移把五篇长文档压缩重写进 SPEC/ADR/VER/IDEA，必然丢弃部分过程性细节；保留了可观察行为、关键常量、边界、历史数字及来源。参考项目原有内容若未覆盖到，应在源码/测试中核对后再补记录，不从旧文档自动推断现状。
- 旧历史验证（VER-0001）中提到的 55 条治理回归与旧命令行；它们在迁移后不再代表当前脚本/测试。VER-0002 记录本轮新回归套件与全量测试结果；旧治理回归的细粒度断言减少是明确代价。
- 历史迁移只验证文档、规格工具与回归，不证明 PocketAgent 运行时行为；不能把 VER-0002 当成产品端到端、真实云、真机或第三方送达验收。

## 落地状态、迁移与复审触发条件

本决定的全部落地项（目录/记录迁移、校验器与回归重写、docs 合并删除、README/AGENTS 改写）在同一交付完成，验证结果见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)。旧 ADR-0001 已标 `superseded` 且由本 ADR 回指；VER-0001 保留历史状态 `passed` 并标明已迁移。

若后续出现以下情况，应以新 ADR 重新评估：记录数量或维护成本显著上升；新校验器的有限规则反复漏掉需要机器强制的结构（如非对称关联、缺失章节）；需要跨仓库共享记录或自动派生站点；docs 与 spec 再次出现双份真相或长期漂移；参考项目的记录模型再次演进需要跟进。回访应基于实际使用证据，不以“更多规则看起来更严谨”为理由自动扩张。

## 证据与验证边界

- 参考基线：`interactive-studio` 提交 `5d37305` 的 `spec/` 与 `scripts/spec.mjs`；本仓库迁移前的 `spec/`、`scripts/spec.mjs`、`test/spec-governance.test.ts` 与 `docs/` 五篇原文。
- 本轮实际执行：`pnpm spec:index`、`pnpm spec:check`、`pnpm exec vitest run test/spec-governance.test.ts`、`pnpm typecheck`、`pnpm test`、`git diff --check` 等，逐项结果、环境与未覆盖边界见 [VER-0002](../issues/verifications/VER-0002-spec-model-migration-and-regression.md)。
- 历史证据：[VER-0001](../issues/verifications/VER-0001-spec-anchored-governance-baseline.md) 仅证明旧体系当时的落地与基线；[VER-0003](../issues/verifications/VER-0003-historical-phase-acceptance-and-gaps.md) / [VER-0004](../issues/verifications/VER-0004-batch-probe-historical-evidence.md) 是迁移自旧文档的历史证据，均非本轮执行。
- 校验器不证明语义、根因、测试真实性或证据充分性；本 ADR 也不证明旧记录中的全部历史论断仍然成立。

## 取代关系与追加勘误

本 ADR 取代 [ADR-0001](ADR-0001-adopt-spec-anchored-governance.md)（`supersedes: [ADR-0001]`）；ADR-0001 已改为 `superseded` 并在 `supersededBy` 中回填本 ADR。没有更晚的继任者；未来若改变记录模型，新建 ADR 并沿此链继续。

- **追加说明（2026-12-27，Asia/Shanghai）**：五类记录模型、目录结构与 front matter 不变，跟进参考项目 `50d8450` 完成工作流收敛与校验器加固——上文第 61 行“只沿首后继检测环”已修复为遍历 `supersededBy` 全部后继分支，并修正坏文件名记录被提前算作 `schemaValid` 的边界；`AGENTS.md` 收敛入口红线、将记录流程唯一权威集中到 [spec/README.md](../README.md)；新增零依赖 `node:test` 回归 [scripts/spec.test.mjs](../../scripts/spec.test.mjs)（`pnpm spec:test`）与 [CI 配置](../../.github/workflows/spec.yml)。上述为既有五类记录决定的配套加固而非推翻原决定，实跑证据见 [VER-0005](../issues/verifications/VER-0005-spec-workflow-and-clause-evidence.md)。
