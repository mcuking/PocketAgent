---
id: VER-0002
type: verification
title: 规格模型迁移、文档合并与回归基线
status: passed
date: 2026-12-27
summary: 记录五类记录迁移与 docs 合并删除后的校验器、本地链接、类型检查与全量测试实跑结果及未覆盖边界。
related: [ADR-0002, ADR-0003, ADR-0004, ADR-0005, ADR-0006, ADR-0007, SPEC-0001, SPEC-0002, SPEC-0003, SPEC-0004, SPEC-0005, SPEC-0006, VER-0001]
---

# VER-0002：规格模型迁移、文档合并与回归基线

> 本记录先写计划（`planned`），实际运行后在 2026-12-27 同一文件回填退出码、计数与结论并更新为 `passed`。计划本身不是验证结果；历史记录也不是本轮实测。

## 问题与验收判据

本验证要回答：按 [ADR-0002](../../decisions/ADR-0002-align-spec-governance-with-interactive-studio.md) 把 `spec/` 迁移为 Interactive Studio 的五类记录与校验模型、把 `docs/` 五篇文档中有价值内容并入 `spec/` 并删除 `docs/` 后，仓库是否满足以下可判定条件：

1. **校验器可运行且索引可重现**：`node --check scripts/spec.mjs` 退出 0；`pnpm spec:index` 在合法仓库退出 0 并生成 `spec/INDEX.md`；不改记录再次执行后索引字节/哈希不变；`pnpm spec:check` 退出 0，输出记录总数与五类计数。
2. **记录与链接合法**：`spec:check` 无错误；五类正式目录下所有记录（SPEC 6、ADR 7、IDEA 4、INC 1、VER 4，共 22 条）被解析并进入索引；`AGENTS.md`、`README.md` 与 `spec/**/*.md`（含模板与架构图）中的本地 Markdown 链接目标全部存在；`docs/` 已删除且无残留悬空链接。
3. **校验器回归通过**：`pnpm exec vitest run test/spec-governance.test.ts` 退出 0，覆盖新校验器的合法/非法 front matter、状态/日期、文件名与 ID、`related` 引用、ADR `supersedes`/`supersededBy` 链、本地链接、索引缺失/过期/手改与失败 `--write` 不改写旧索引、非法参数退出码等核心行为。
4. **类型检查通过**：`pnpm typecheck` 退出 0。
5. **全量离线测试通过**：`pnpm test` 退出 0；记录实际测试文件数、通过/失败/跳过条数与耗时；已有 skip 如实报告，不把 skip 算作通过。
6. **改动边界干净**：`git diff --check` 退出 0；仅修改/删除/新增本交付相关文件（`AGENTS.md`、`README.md`、`README.en.md`、`spec/`、`scripts/spec.mjs`、`scripts/batch-probe.mjs`、`test/spec-governance.test.ts`、`package.json`、删除 `docs/`），不改运行时 `src/`、应用、依赖或锁文件，不提交密钥、运行期状态或无关产物。
7. **docs 内容已迁移而非丢失**：对照原五篇文档确认当前行为、关键机制/常量、长期决定、历史验收数字与未验收边界都进入对应 SPEC/ADR/VER/IDEA/overview；历史数字明确标注“历史证据，非本轮执行”，不冒充当前实测。
8. **批处理探针脚本仍可用**：`node --check scripts/batch-probe.mjs` 退出 0；若构建产物允许，实际运行 `node scripts/batch-probe.mjs --out <临时文件>` 验证它不再写 `docs/BATCH.md` 且能把报告写到显式路径；若不能运行，如实记录原因与未覆盖边界，不拿历史 BATCH 数字代替本轮执行。

## 范围与非目标

**包含：** `spec/` 记录、模板、架构蓝图、索引与校验器；`AGENTS.md`、`README.md`、`README.en.md` 的治理导航与路径；`docs/` 迁移与删除；`scripts/batch-probe.mjs` 输出位置调整；治理回归与静态检查；本轮实际运行的 `pnpm typecheck`、`pnpm test` 与一次 `scripts/batch-probe.mjs` 复跑。

**不包含：** PocketAgent 运行时 `src/` 与 `apps/` 的行为变更；真实云主机、Docker 构建/启动、Cloudflare Named Tunnel、真实浏览器、Android 真机/模拟器、真实 Mac `osascript`、真实模型或第三方推送交付；不证明现有 SPEC 每一条产品行为都在本轮被重新实测（本轮是文档/规格工具迁移，产品行为仍在源码/测试中，历史验收只作历史证据）。不把 `spec:check` 或回归通过宣传为语义正确或产品验收。

## 运行时与起点（运行前填写）

- 日期与时区：2026-12-27（Asia/Shanghai）。
- 仓库：本地 PocketAgent 工作区，分支 `main`；迁移前 HEAD 为 `b7d102c`（`docs(spec): adopt spec-anchored engineering governance`），迁移开始时工作区干净（仅存在 Git 忽略的 `.env`、`dist/` 等本地文件，不纳入交付）。
- 运行时：macOS 27.3.1（build 26C91），Darwin arm64；Node.js `v22.19.0`；pnpm `12.26.0`；Vitest `v2.1.9`。依赖已存在，本轮未安装或升级依赖，未修改 `pnpm-lock.yaml`。
- 外部工具/服务：不需要真实 API Key、外网模型、Docker、Cloudflare 或真实设备；不运行安装/升级依赖。
- 只读/写入说明：`pnpm spec:index` 只写 `spec/INDEX.md`；`spec:check`、`typecheck`、治理回归、`git diff --check` 为只读检查（vitest 仅写系统临时目录与必要缓存）；`pnpm test` 的既有测试使用临时目录，不读写真实 `~/.pocketagent`；`batch-probe --out` 只写显式指定的系统临时路径，不写仓库。批处理探针导入既有 `dist/`（构建时间 2026-12-27 13:06，对应当时源码；本轮未重编 `dist`）。

## 执行记录（仅填真实结果）

**环境与时间：** 2026-12-27 18:34–19:28 区间内的本轮迁移交付（Asia/Shanghai）；macOS 27.3.1（26C91）/ Darwin arm64；Node.js `v22.19.0`；pnpm `12.26.0`；Vitest `v2.1.9`；迁移前 HEAD `b7d102c`；执行时工作区为本轮未提交改动。耗时用 `/usr/bin/time -p` 在仓库根目录采集，含 pnpm/node 启动开销。

**逐项实跑结果：**

1. **语法检查** — `node --check scripts/spec.mjs`、`node --check scripts/batch-probe.mjs`：退出码均 **0**，无输出。
2. **首次索引失败与修复（偏差记录）** — 第一次执行 `pnpm spec:index` 退出码 **1**，校验器只报告 1 个问题：`README.md:488: local link target does not exist: "spec/issues/test/TEST-0001-verify-spec-anchored-governance.md"`（旧治理交付的 README 段落仍链接已迁移的 TEST 记录）。把该段改写为指向 [VER-0002](VER-0002-spec-model-migration-and-regression.md)、[VER-0001](VER-0001-spec-anchored-governance-baseline.md)、[VER-0003](VER-0003-historical-phase-acceptance-and-gaps.md) 与 [VER-0004](VER-0004-batch-probe-historical-evidence.md) 后重跑通过；没有削弱校验器或手改索引。
3. **生成索引** — `pnpm spec:index`：退出码 **0**，stdout：`index written: 22 records (SPEC 6, ADR 7, IDEA 4, INC 1, VER 4); 32 markdown files scanned for local links`。生成的 `spec/INDEX.md` 按固定类型/编号顺序列出 22 条记录；模板与架构图不计记录。
4. **只读校验** — `pnpm spec:check`：退出码 **0**，stdout：`spec check passed: 22 records (SPEC 6, ADR 7, IDEA 4, INC 1, VER 4); 32 markdown files scanned for local links`，stderr 为空。
5. **治理定向回归** — `pnpm exec vitest run test/spec-governance.test.ts`：退出码 **0**；Vitest 输出 `Test Files  1 passed (1)`、`Tests  42 passed (42)`（本轮早先单独运行亦为 42/42 通过；该文件替代旧治理回归，见下“偏差”）。覆盖：CLI `--help`/非法参数、无 `--root` 参数且 ROOT 由脚本所在夹具推导（从其他 cwd 启动也不在 cwd 写文件）、冷启动缺索引与写入、确定性重建、缺五类目录、坏 front matter/空正文/缺必填字段/未知字段、五类状态白名单与旧状态词、8 种非法日期、`related` 悬空/自引/重复/旧前缀、`supersedes`/`supersededBy` 状态对称与三段链/环、代码块与行内代码忽略、`_templates`/`architecture`/`AGENTS.md`/`README.md` 的坏链接、索引过期/手改/目录占用、失败 `--write` 逐字节保留旧夹具树等；夹具在系统临时目录创建并在 `afterEach` 清理，不依赖真实仓库记录、网络或构建产物。
6. **类型检查** — `pnpm typecheck`：退出码 **0**，墙钟 **1.93s**（user 3.84s，sys 0.22s）；输出仅 pnpm 回显命令，无诊断。覆盖根 `tsconfig.json` 与 `apps/web`。
7. **全量离线测试** — `pnpm test`：退出码 **0**，墙钟 **7.52s**（user 16.85s，sys 4.07s）；Vitest 输出 `Test Files  38 passed (38)`、`Tests  391 passed | 2 skipped (393)`、Duration **7.21s**（transform 1.23s，setup 0ms，collect 4.30s，tests 18.43s，environment 4ms，prepare 1.94s）。其中 `test/spec-governance.test.ts (42 tests) 6849ms` 已计入；`test/serial.test.ts (3 tests) 195ms`、`test/node-bridge-p21.test.ts (21 tests)`、`test/node-bridge-cli-p21.test.ts (9 tests)`、`test/proactive-p23*.test.ts (4/14/10/9 tests)`、`test/server-p20.test.ts (12 tests)`、`test/tunnel-p20.test.ts (16 tests)` 等均通过。2 条既有 skip 位于 `test/compact-live.test.ts`（1 条，真实模型压缩需外部 Key）与 `test/duplex.test.ts`（1 条，真实模型分支），不计为通过；治理套件无 skip。
8. **批处理探针输出验证（真实执行）** — `node scripts/batch-probe.mjs --out` 指定系统临时目录文件：退出码 **0**，墙钟 **2.58s**；stdout 完整打印报告并写临时文件（2,379 字节），仓库内未生成 `docs/` 或任何文件。当次生成时间 `2026-12-27T11:27:02.873Z`：A 单会话 8 条 **200ms**（`同会话重叠=false 按序=true`）；B 6 会话 × 4 条 **382ms**（`并发峰值=3/3 同会话重叠=false`）；C 60 条突发 **144ms**（`丢弃=0 吞吐=416.7/s`）；D llm 模式 N=1/2/4/8/16/32 的模型调用次数为 1/2/2/2/2/2；单会话排队延迟 `1, 24, 44, 66, 88, 110, 132, 155`ms。这是本轮探针复跑的当次观测（使用既有 `dist/`，未重编），不是 [VER-0004](VER-0004-batch-probe-historical-evidence.md) 的历史数字；绝对值依赖机器，历史数字与差异仍保留在 VER-0004。
9. **docs 合并与删除核对** — `git ls-files docs` 输出为空（5 篇已删除：`ALIGNMENT.md`、`BATCH.md`、`IMPLEMENTATION.md`、`P20-DEPLOYMENT.md`、`ROADMAP.md`）；`spec:check` 扫描 32 个 Markdown 文件（`AGENTS.md`、`README.md`、`spec/**/*.md` 除生成的 INDEX 外），未发现悬空的本地链接；文档正文对旧 `docs/` 的提及仅以反引号文字保留，不写成链接。迁移映射：`docs/IMPLEMENTATION.md` / `ROADMAP.md` / `ALIGNMENT.md` / `BATCH.md` / `P20-DEPLOYMENT.md` 的当前行为、关键常量与边界进入 SPEC-0001…SPEC-0006 与 [架构蓝图](../../architecture/overview.md)；长期决定进入 ADR-0003…ADR-0007；历史阶段验收进入 VER-0003/VER-0004；批处理事故进入 [INC-0001](../incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)；未验收项进入 IDEA-0001…IDEA-0004。
10. **白名单与空白检查** — `git diff --check` 退出码 **0**；暂存后 `git diff --cached --check` 退出码 **0**（最终结果见交付核对）。变更仅涉及 `AGENTS.md`、`README.md`、`README.en.md`、`package.json`、`scripts/spec.mjs`、`scripts/batch-probe.mjs`、`test/spec-governance.test.ts`、`spec/`（迁移/新增/删除）与 `docs/`（删除）；无 `src/`、`apps/`、依赖、锁文件、密钥或运行期状态变更。旧 `spec/templates/`、`spec/issues/adr/`、`spec/issues/test/`、`spec/architecture/BLUEPRINT.md` 及旧 `INDEX.md` 内容被新布局取代。

**最终文件复核：** 所有记录与 README/AGENTS 文本回填完成后重新运行 `pnpm spec:index`、`pnpm spec:check`、`git diff --check` 并通过；连续两次 `pnpm spec:index` 生成的 `spec/INDEX.md` 同为 22 条记录、SHA-256 均为 `dbc2468591de883278f7b633d4dc3df7019b0352d5d978ac0e54928391e4564f`；治理回归套件在最终 `scripts/spec.mjs` 上为 42/42 通过。`pnpm typecheck` 与全量 `pnpm test` 在本轮代码/测试状态下执行并退出 0；其后只改文档与记录正文，未改运行时代码、校验器或测试，不把文本回填宣称为再次重跑全量产品测试。

**偏差、失败与重试：**

- 首次 `pnpm spec:index` 因 README 旧链接失败（1 个问题），已按上节修复；除此之外索引、校验、治理回归、类型检查、全量测试、批处理探针与空白检查均一次退出 0，无隐藏失败。
- 全量测试从迁移前记录的 **38 文件 / 404 通过 / 2 跳过** 变为 **38 文件 / 391 通过 / 2 跳过**：差值为旧 `test/spec-governance.test.ts` 的 55 条被重写为 42 条（404 − 55 + 42 = 391），其余测试文件与 2 条既有 skip 不变；这不是覆盖回归 13 条的静默删除，而是旧体系专有断言（旧 schema/栏目/双向关联等）随模型迁移被替换为新校验器行为断言（覆盖点见第 5 项）。
- 本轮没有为迁就测试修改运行时源码、放松校验或跳过用例；批处理探针使用既有 `dist/`（2026-12-27 13:06 构建），未重建 `dist/` 或修改其内容。
- 本轮未运行真实云/Docker/Cloudflare、真实模型、真实浏览器/模拟器/真机或第三方推送；这些历史与未验收边界见本节范围与 VER-0003/IDEA 记录。

**未覆盖与结论边界：**

- 本验证只覆盖文档/规格工具、治理回归与仓库离线基线；PocketAgent 运行时源码、客户端、模型、工具权限与部署配置均未改动，未执行产品端到端或真实环境验收。
- `spec:check` 能发现 front matter/状态/日期/命名/引用/本地链接与索引漂移等有限规则，但不证明正文事实、根因、测试真实性、语义关联充分性或 ADR 理由；旧校验器的必需章节、双向关联、`created/updated` 等强约束不再由工具强制，详见 [ADR-0002](../../decisions/ADR-0002-align-spec-governance-with-interactive-studio.md) 与 [spec/README.md](../../README.md)。
- 历史数字只作为历史证据：VER-0001（旧治理）、VER-0003（阶段验收）、VER-0004（BATCH）与本轮 VER-0002 的探针数据分属不同运行基线，不能互相替代；本轮探针只证明该假模型、该 `dist` 与当次条件，不证明真实模型、跨进程或多机行为。
- 所有验证均为本机离线实测；不声称在其他 Node 版本、操作系统或 CI 上运行；未验证的真实环境与后续方向见 [IDEA-0001](../ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)…[IDEA-0004](../ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)。

## 结论与限制（运行后填写）

本次真实执行满足本验证计划的可判定条件：校验器语法通过；首次索引失败已定位为 README 旧链接并修复；`pnpm spec:index` 确定性生成 22 条记录索引，`pnpm spec:check` 通过；重写后的治理回归 **42/42** 通过；`pnpm typecheck` 与全量 `pnpm test`（38 文件、391 通过、2 既有跳过）退出 0；批处理探针以 `--out` 复跑退出 0 且不再写 `docs/`；`git diff --check` 退出 0；`docs/` 已删除且内容映射完成。**结论：VER-0002 状态为 `passed`，为 [ADR-0002](../../decisions/ADR-0002-align-spec-governance-with-interactive-studio.md) 的迁移落地提供本轮实测证据。**

未覆盖风险以目标、范围与上节边界为准：通过只针对本轮迁移的文档/规格工具与离线基线，不证明 PocketAgent 产品行为、真实外网/部署/设备验收或长期内容质量；`spec:check` 通过不等于语义正确，旧治理回归的严格规则减少已明确记录为迁移代价。

## 历史证据（与本轮分开）

- [VER-0001](VER-0001-spec-anchored-governance-baseline.md)：旧四类记录治理体系在 2026-12-27 较早交付中的历史验证；其 55 条治理回归、旧 CLI 与旧模板已被本轮迁移取代，不代表当前校验器。
- [VER-0003](VER-0003-historical-phase-acceptance-and-gaps.md) 与 [VER-0004](VER-0004-batch-probe-historical-evidence.md)：迁移自已删除旧文档的历史阶段验收与批处理实测，均非本轮执行；其中 VER-0004 的 2026-12-09 数字与本轮 2026-12-27 探针复跑数字分开保存，不混用。
