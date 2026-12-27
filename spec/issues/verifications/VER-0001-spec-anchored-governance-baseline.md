---
id: VER-0001
type: verification
title: 旧版规格锚定治理落地与仓库基线（历史）
status: passed
date: 2026-12-27
summary: 2026-12-27 历史执行旧四类记录体系的治理回归、类型检查与全量测试；该体系已由 ADR-0002 迁移，数字仅属当时。
related: [ADR-0001, ADR-0002]
---


# VER-0001：旧版规格锚定治理落地与仓库基线（历史记录）

> **历史证据（非当前治理事实，非本轮执行）**：本记录原为旧体系 `TEST-0001`，2026-12-27 按 [ADR-0002](../../decisions/ADR-0002-align-spec-governance-with-interactive-studio.md) 迁移为 `VER-0001`。正文保留当时实跑记录，仅更新路径与身份；其中的 `scripts/spec.mjs index|check` 命令行、55 条治理回归、四类记录模板与旧版蓝图均指旧实现，现已被五类记录体系、新的校验器和重写后的回归套件取代。本次迁移的实际验证见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)。

## 目标与范围

本测试为 [ADR-0001](../../decisions/ADR-0001-adopt-spec-anchored-governance.md) 提供落地证据，验证新增的宪法/蓝图/模板/记录体系、确定性索引与只读校验脚本、治理回归测试以及最终仓库工作树是否符合已写约束。它也记录本次治理改造时实际运行的常规类型检查与全量测试基线，以便区分“文档声称通过”和“本次确实运行”。

**包含：**

- `AGENTS.md`、`spec/README.md`、蓝图、模板、ADR-0001 与 VER-0001 本身的事实、结构、双向关联和本地链接。
- `scripts/spec.mjs` 的 `index` / `check`、受控元数据、身份/状态/关系、正文栏目、本地 Markdown 链接与索引漂移校验。
- `test/spec-governance.test.ts` 对正例、负例、确定性、只读失败不写索引和临时目录隔离的实际执行结果。
- 实际运行语法检查、`pnpm typecheck`、`pnpm test`、重复索引与 `git diff --check` 的证据及真实计数。
- 最终变更白名单和 whitespace 检查。

**不包含：**

- 不改变或验证 PocketAgent 运行时的产品行为、新功能、模型输出质量或外部服务；本次没有运行时源码改动。
- 不运行真实云主机/Docker/Cloudflare 隧道部署、真实端云跨网、真机或真实浏览器端到端、真实模型外网调用、真实 Bark/飞书/企业微信/Telegram 送达或第三方 ICS/RSS/Webhook 集成。
- 不运行调度专项 `scripts/batch-probe.mjs`：本次未改调度/运行时；因此不能把本次治理验证延伸为调度验收。
- 不证明校验器对语义真实性、根因正确性、审查质量或文档永不腐化提供绝对保证；只证明预先写明的可判定结构和本次实跑结果。

## 验收标准

1. `pnpm spec:index` 在合法仓库成功退出 0 并生成/重建 `spec/INDEX.md`；两次生成的索引字节完全一致，内容只由记录和固定模板决定。
2. `pnpm spec:check` 对最终文件退出 0，报告准确记录数与各类型计数；缺失、手改或过期索引导致非零，失败时 `index` 不得改写原有索引。
3. 治理脚本只使用 Node.js 内建能力；语法检查通过；不读取或依赖用户真实 `~/.pocketagent`，不引入依赖。
4. 目标 Vitest 回归全部通过，至少覆盖合法最小仓库、空类型、确定性、重复 ID、类型/状态/身份错误、非法日期、缺失/空/重复栏目、未知字段与错误数组、自关联/悬空/单向/重复关联、错误的 ADR 替代链、坏/缺失索引与坏本地链接；坏输入非零且给出定位信息，临时目录在结束后清理。
5. `pnpm typecheck` 实际退出 0。
6. 全量 `pnpm test` 全部通过（已有 skip 如实报告），记录真实测试文件数与通过/失败/跳过条数、耗时；若出现失败，定位是否由本次变更引起，不能跳过或抹去失败记录。治理代码/测试若在验证后有任何修复，必须重跑受影响门禁并更新本报告。
7. `git diff --check` 退出 0；最终改动只含宪法/规格文档、模板、生成的索引、治理脚本、治理回归测试、`package.json` 的两个治理脚本入口以及 README 的当前导航/验证基线，不包含运行时逻辑、依赖变更、密钥或无关产物。
8. 根据以上实跑结果回写实际环境、命令/退出码/耗时/计数与遗留后再决定 ADR-0001 状态；提交后另外核对 commit SHA、推送与远端一致，不把提交哈希预写进本次内容。

## 测试计划

**环境与基线（已按实际主机核对）：** macOS 27.3.1（build 26C91），Darwin arm64；Node.js `v22.19.0`；pnpm `12.26.0`；基线提交 `9fb1289`；计划与执行日期为 2026-12-27（Asia/Shanghai）。仓库依赖已存在，不为本治理任务安装新依赖或修改锁文件。

**数据隔离：** 治理回归在 `os.tmpdir()` 下为每个用例创建 `pocketagent-spec-*` 私有临时仓库，只用测试夹具与脚本副本验证；`finally` 清理。只读检查真实仓库时只执行 `spec:check`，不调用会写索引的命令污染测试对象；真实 `spec:index` 仅由主任务在仓库生成受版本控制的索引。

**执行步骤：**

1. 先以 `planned` 状态保存本计划与 ADR-0001 `proposed` 提议；实现零依赖脚本、模板、文档和回归测试。
2. 语法确认：`node --check scripts/spec.mjs`。
3. 生成并校验：运行 `pnpm spec:index`，记录输出/退出码；运行 `pnpm spec:check`；再运行一次 `pnpm spec:index` 并比较 `spec/INDEX.md` 字节/哈希未变。另对失败夹具验证 `index` 非零且不落盘。
4. 定向回归：`pnpm exec vitest run test/spec-governance.test.ts`，记录测试数、通过/失败/跳过与耗时；若 CLI 形式不适用，核实后改用等价的 pnpm/Vitest 过滤命令并如实记录实际命令。
5. 常规门禁：`pnpm typecheck`；`pnpm test`（必要时作为受管后台任务运行并等待收集结果，不忙轮询、不跳过慢测试）。读取实际输出计数；遇到失败调查、分类并修复本次问题后重跑相关门禁。
6. 白名单审查：`git status -sb`、`git diff --check`、`git diff --stat`、审阅 `git diff`；暂存后检查 `git diff --cached --check` 与暂存清单，确认无运行时/密钥/无关产物。
7. 将以上实际环境、命令、退出码、耗时、计数、失败/偏差与限制写回本记录，更新真实状态；若治理验证全部满足则将 ADR-0001 改为 `accepted`。更新受影响文档后再次执行 `pnpm spec:index`、`pnpm spec:check` 及相关快速门禁，保证最终文件是已验证版本。
8. 按仓库提交规范创建独立提交，非强制推送 `origin main`，核对本地 HEAD、远端 `refs/heads/main`、提交统计与干净工作树。

## 实测记录

**本次执行环境与基线（2026-12-27 18:34–18:38，Asia/Shanghai）：** macOS 27.3.1（build 26C91），Darwin arm64；Node.js `v22.19.0`；pnpm `12.26.0`；Vitest `v2.1.9`；仓库根目录（迁移前本机工作区，原记录的本机绝对路径已脱敏），分支 `main`，基线／执行时 HEAD `9fb1289`（`docs(proactive): record verification evidence and recovery limits`）。依赖已存在，本次未安装新依赖、未修改锁文件。以下耗时均在仓库根目录用 `/usr/bin/time -p` 采集，包含 pnpm 启动开销；Vitest 报告耗时与墙钟耗时分别列出。

**逐项实跑结果：**

1. **语法检查** — `node --check scripts/spec.mjs`：退出码 **0**，无输出。
2. **生成索引** — `pnpm spec:index`：退出码 **0**，墙钟 **0.22s**（user 0.19s，sys 0.04s）。stdout：`spec index written: spec/INDEX.md (2 records; ADR 1, IDEA 0, BUG 0, TEST 1)`。当时记录为 ADR-0001（`proposed`）与 VER-0001（`planned`），生成的是本次治理的第一版受控索引。
3. **只读校验** — `pnpm spec:check`：退出码 **0**，墙钟 **0.21s**（user 0.18s，sys 0.03s）。stdout：`spec check passed: 2 records (ADR 1, IDEA 0, BUG 0, TEST 1)`。
4. **治理定向回归** — `pnpm exec vitest run test/spec-governance.test.ts`：退出码 **0**；Vitest 输出 `Test Files  1 passed (1)`、`Tests  55 passed (55)`；Duration **12.30s**（transform 83ms，setup 0ms，collect 85ms，tests 12.02s，environment 0ms，prepare 39ms）。当前测试文件共 8 个 `describe`、55 条 `it`，按顺序为：索引生成与稳定基线 8 条、ADR 接受与显式取代链 11 条、Markdown 本地链接与扫描边界 6 条、受控 front matter／状态与日期 7 条、front matter 完整性与关系约束 6 条、必需文件与命令行边界 7 条、记录身份／路径与扫描边界 5 条、正文结构／必需章节与围栏边界 5 条。覆盖包括冷启动与确定性字节幂等、坏索引不改写、仅规则允许的 INDEX 预链、四类状态与真实日期、双向关联与 ADR 对称无环替代链、本地链接编码／越界／扫描忽略、重复 ID 与路径归属、非法文件名／目录错配／非常规文件、H1 唯一性与格式、HTML 注释及围栏伪标题、20 个必需 H2 的缺失／重复／空内容／仅注释或深层标题／空围栏等负例，以及加长围栏不误闭合、非空围栏与额外合法 H2 的正例。
5. **类型检查** — `pnpm typecheck`：退出码 **0**，墙钟 **2.10s**（user 3.90s，sys 0.24s）；输出仅 pnpm 回显的类型检查命令，无诊断。核验对象包括核心 `tsconfig.json` 与 `apps/web`。
6. **全量离线测试** — `pnpm test`：退出码 **0**，墙钟 **13.73s**（user 22.31s，sys 5.49s）。Vitest 输出：`Test Files  38 passed (38)`、`Tests  404 passed | 2 skipped (406)`、Duration **13.35s**（transform 1.74s，setup 0ms，collect 5.18s，tests 24.40s，environment 4ms，prepare 2.08s）；其中 `test/spec-governance.test.ts (55 tests) 12907ms` 已包含在总数中。2 条 skip 位于既有 `test/compact-live.test.ts`（1 条）与 `test/duplex.test.ts`（1 条），不计为通过；治理套件无 skip。此前 README 中的“37 个测试文件 / 345 条通过、2 条跳过”是历史记录，本报告只以这次实际输出为准，不据历史数字推算本次结果。
7. **白名单与空白检查** — `git diff --check` 退出码 **0**。按明确路径暂存后 `git diff --cached --check` 退出码 **0**；暂存清单恰为 15 个文件：修改 `AGENTS.md`、`README.md`、`README.en.md`、`package.json` 四个，新增 `scripts/spec.mjs`、`test/spec-governance.test.ts` 及 `spec/` 下 9 个文件（INDEX、README、蓝图、ADR、TEST、四个模板）。`package.json` 仅新增两个治理脚本，无运行时逻辑、依赖／锁文件、密钥或无关产物；暂存后无未暂存改动或未跟踪文件。回写本报告与 ADR 状态后再次同步索引、按最终文件复跑治理门禁并重新核对暂存差异。

**最终文件复核（回写状态与双语 README 后）：**

- 先重新生成索引：`pnpm spec:index` 退出码 **0**，墙钟 **0.33s**（user 0.21s，sys 0.06s），输出 `spec index written: spec/INDEX.md (2 records; ADR 1, IDEA 0, BUG 0, TEST 1)`，显示 ADR-0001 `accepted`、VER-0001 `passed`。`pnpm spec:check` 退出码 **0**，墙钟 **0.21s**（user 0.18s，sys 0.03s），输出 `spec check passed: 2 records (ADR 1, IDEA 0, BUG 0, TEST 1)`。
- 完成回写后 `pnpm exec vitest run test/spec-governance.test.ts` 退出码 **0**：`Test Files  1 passed (1)`、`Tests  55 passed (55)`、Duration **14.11s**（transform 100ms，setup 0ms，collect 101ms，tests 13.77s，environment 0ms，prepare 39ms），墙钟 **14.62s**（user 12.38s，sys 3.46s）；包含对真实仓库的默认根 `check` 只读测试。`git diff --check` 退出码 **0**。
- 索引复现：在最终字段不改动下再次执行 `pnpm spec:index` 退出码 **0**、输出仍为 `spec index written: spec/INDEX.md (2 records; ADR 1, IDEA 0, BUG 0, TEST 1)`；生成前后 `spec/INDEX.md` 的 SHA-256 同为 `c91fbf93c502fc91076430451aaeeca6aefaa3ea3ff3249841d7d7dd73987c89`。再次 `pnpm spec:check` 退出码 **0**，再次治理 Vitest 退出码 **0**、55 条通过、Vitest Duration **13.05s**（transform 76ms，setup 0ms，collect 81ms，tests 12.74s，environment 0ms，prepare 39ms）、墙钟 **13.48s**（user 12.03s，sys 3.14s；单独复跑，不增删用例）；最终 `git diff --cached --check` 退出码 **0**。真实暂存白名单仍为上述 15 个文件。
- 最终记录与 README 只改变文档内容，未改治理脚本、回归测试或 TypeScript 源码；类型检查与全量 38 文件／404 通过／2 跳过仍是本次上述基线实跑结果，未伪称在每次文本回写后重跑。最终暂存检查与重复生成同哈希在回写后核对，远端提交由交付步骤另行确认。

**偏差、失败与重试：** 本轮正式验收的语法、索引、只读校验、治理 Vitest、类型检查、全量 Vitest 与空白检查均一次退出 0，没有以重跑抹去失败、删除旧测试、跳过治理用例或削弱断言。治理套件的失败夹具由测试自身断言非零退出、逐错误定位行与索引不被改写；合法夹具断言成功及确定性。验证期间没有为迁就测试修改运行时或放松校验实现。上面的定向回归与全量测试运行于公开 README 和记录状态最终回写之前；它们验证的是同一份治理脚本、测试与运行时代码，回写后的最终索引、静态校验、治理回归与差异检查已在上节复跑。

**未覆盖与结论边界：**

- 本次只验证治理文档、校验器、回归与仓库基线；PocketAgent 运行时源码、客户端、模型、工具权限与部署配置均未改动，未执行产品端到端、真实模型、真实云端／隧道／Docker、真机、浏览器或第三方通知送达验收。
- 本次未运行 `node scripts/batch-probe.mjs`：没有调度或运行时改动，不能把治理通过解释为调度专项验收。
- `pnpm spec:check` 是可判定的静态／结构检查：能发现栏目缺失、关系不对称、坏状态、坏本地链接与索引漂移，但不能证明理由充分、根因正确、证据真实或测试覆盖充分，也不校验证外部 URL／锚点。自动化通过仍需人工 review 实质内容。
- 所有验证均为本次主机上的离线实测；未声称在其它 Node 版本、操作系统或 CI 上运行。远端提交与推送结果由交付时的 Git 核对，不预写未来 commit SHA。

## 结论与遗留

本次真实执行已满足本测试计划内的验收标准：治理脚本语法通过；索引生成与只读校验分别以精确计数退出 0，确定性、坏索引不改写、结构与关系边界由 55 条治理回归覆盖并通过；`pnpm typecheck` 与全量 `pnpm test` 均退出 0，skip 如实保留；暂存白名单与空白检查通过。**结论：VER-0001 状态为 `passed`，并为 ADR-0001 提供本次实测证据，使该决策可标为 `accepted`。** 未发现应掩盖的失败或新增未解决阻塞。

未覆盖风险仍以目标与范围及上述边界为准：本证据只说明治理机制在本次仓库基线与主机上落地并通过，不证明 PocketAgent 产品行为或真实外网／端侧验收，也不保证内容语义正确。后续若记录规模、维护成本、跨仓库协作或规则误伤触发 ADR-0001 的回访条件，应基于真实使用证据新建或取代 ADR，并同步更新本报告之外的新证据，不静默改写历史。
