---
id: VER-0005
type: verification
title: 规格工作流收敛、校验器加固与核心条款证据复核
status: passed
date: 2026-12-27
summary: 31 项零依赖规格回归在 Node 20/22/24 通过，核心条款 82 项定向、重编探针及全量 38 文件 393 项通过；保留 Vitest 扫描范围失败与修复记录。
related: [SPEC-0001, SPEC-0005, ADR-0002, ADR-0003, INC-0001, VER-0002, VER-0003, VER-0004]
---

# VER-0005：规格工作流收敛、校验器加固与核心条款证据复核

> 本记录在运行前以 `planned` 创建，先明确判据、范围与命令，实际执行后按独立运行批次保留失败与修复复跑，回填真实退出码、计数与结论。

## 问题与验收判据

本轮对齐 `interactive-studio` 最新规格治理优化（参考提交 `50d8450`），不修改 PocketAgent 运行时业务代码。需要由可执行证据回答以下问题：

1. **校验器规则一致性与漏洞修复**：[scripts/spec.mjs](../../../scripts/spec.mjs) 在完整校验文件名与 ID 一致性后才标记 `schemaValid`（坏文件名记录不能满足 `related` 引用）、对 ADR 的 `supersededBy` 全部后继分支执行环检测（非首分支成环必须失败且不改写旧索引）、将索引规格组标题更新为“行为规格”（允许 `draft`/`current`/`superseded` 并存），并扫描根入口（含可选 `README.en.md`）与 `spec/**/*.md` 的本地链接。隔离对照测试在 `05736a6` 旧版脚本上应对上述新增断言失败，在新版脚本上全部通过。
2. **零依赖跨 Node 版本可重复测试与 CI 配置**：新增仅依赖 Node 内置 `node:test` 的 [scripts/spec.test.mjs](../../../scripts/spec.test.mjs)（`pnpm spec:test` / `npm run spec:test`），在本机已安装的 Node 20、22、24 三个版本下均退出 0；仓库已有 Vitest 治理套件 [test/spec-governance.test.ts](../../../test/spec-governance.test.ts) 同步覆盖新行为并通过；新增 [.github/workflows/spec.yml](../../../.github/workflows/spec.yml) 仅运行规格工具检查（本地通过不冒充远端 Actions 已运行）。
3. **稳定条款映射与定向复核**：[SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract)（`INTAKE-01`～`03`、`SERIAL-01`～`02`、`DRAFT-01`）与 [SPEC-0005](../../specs/SPEC-0005-clients-sync-and-tools.md#guardrail-contract)（`SYNC-01`～`02`、`PERM-01`～`03`）建立稳定条款 ID、源码符号、现有测试名称及实现/验证差距映射；在未修改的产品源码上实跑对应定向测试与重编后的 [scripts/batch-probe.mjs](../../../scripts/batch-probe.mjs)。
4. **历史证据一致性与有界缺陷关闭**：保留历史记录原文，在 [VER-0003](VER-0003-historical-phase-acceptance-and-gaps.md) 追加勘误消解“未运行任何产品测试”与 `VER-0002` 实跑记录的表述冲突，在 [VER-0004](VER-0004-batch-probe-historical-evidence.md) 与 [INC-0001](../incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) 补齐 Git 历史提交锚点（`5f8d75f`、`2c2eaa9`）；按预先界定的单进程同会话串行关闭条件核验 `INC-0001`。
5. **全仓一致性检查**：`pnpm spec:index` 连续两次输出逐字节一致，`pnpm spec:check`、`pnpm typecheck`、全量 `pnpm test`、`git diff --check` 与暂存后 `git diff --cached --check` 全部退出 0。

即使上述判据全部满足，也不能推出真实云主机/Docker/Cloudflare、真实浏览器多窗口、macOS/Android 真机或第三方推送收件端已验收。

## 范围与非目标

- **范围**：`AGENTS.md`、`README.md`、`README.en.md`、`package.json`、`.github/workflows/spec.yml`、`scripts/spec.mjs`、`scripts/spec.test.mjs`、`test/spec-governance.test.ts`、`spec/_templates/*`、`spec/README.md`、`spec/architecture/overview.md`、`spec/specs/SPEC-0001`～`0006`、`spec/decisions/ADR-0002`、`spec/issues/incidents/INC-0001`、`spec/issues/verifications/VER-0003`、`VER-0004`、`VER-0005` 及生成的 `spec/INDEX.md`。
- **非目标**：不修改 `src/` 或 `apps/` 产品运行时代码，不安装或升级依赖，不修改 `pnpm-lock.yaml`，不运行 Docker/cloudflared、真实外网模型 API、无头 Chrome 分享脚本或模拟器/真机。

## 运行计划与起点（运行前填写）

- 计划基线：`05736a6`（分支 `main`），日期 2026-12-27（Asia/Shanghai）。
- 实际核对环境：`Darwin 27.3.0 arm64`（macOS 27.3.1，build `26C91`）；默认 Node `v22.19.0`、pnpm `12.26.0`、npm `10.9.3`、Vitest `v2.1.9`；本机 `fnm` 另有已安装的 Node `v20.19.0`（npm `10.8.2`）与 Node `v24.14.1`（npm `11.11.0`）。
- 产品代码基线确认：`git diff --exit-code 05736a6 -- src apps test/intake.test.ts test/serial.test.ts test/speculative.test.ts test/server.test.ts test/client-p12.test.ts` 退出 0，确认产品实现与被测业务测试夹具相对 `05736a6` 零改动。

### 源码核对后的校正说明

- 参考评估中提到“原校验脚本 `REQUIRED_FIELDS` 未包含 `related`”：核对本仓 `05736a6:scripts/spec.mjs` 第 40 行，`REQUIRED_FIELDS` 实际已包含 `related`。本轮保留缺失 `related` 的回归保护，不虚构该项在旧版漏检；真正由本轮修复并在旧版失败的是：（a）索引分组标题由“现行规格”改为“行为规格”；（b）坏文件名或文件名/ID 不匹配在旧版仍被标为 `schemaValid=true` 从而满足其他记录的 `related` 引用；（c）`supersededBy` 非首后继分支上的 ADR 取代环在旧版漏检并成功写入索引；（d）可选根入口 `README.en.md` 纳入本地链接扫描。

## 执行记录（仅填真实结果）

### 运行 1（2026-12-27 22:07–22:18 +0800：校验器对照、跨版本 spec:test、定向条款、重编探针与初始全量测试）

- 日期时间与时区：`2026-12-27 22:07–22:18 +0800`（Asia/Shanghai）。
- 被测提交、分支与工作区差异：基线提交 `05736a6`（`main`）；`src/`、`apps/` 与产品业务测试未改动，工作区含本轮规格工具、文档与 `package.json`（此时 `"test": "vitest run"`，随后尝试 `"test": "vitest run test"`）。
- 实际环境：macOS 27.3.1 arm64；默认 Node `v22.19.0`（pnpm `12.26.0`），跨版本验证另用 Node `v20.19.0`（npm `10.8.2`）与 Node `v24.14.1`（npm `11.11.0`）。
- 本次范围与偏离：覆盖判据 1～4 及首次全量 `pnpm test`；首次与第二次 `pnpm test` 暴露了 Vitest 默认文件匹配与新增 `node:test` 脚本的冲突，如实保留如下。

| 精确命令或操作 | 原命令退出码 | 实际通过 / 失败 / 跳过数 | 关键观察、失败原文 | 原始日志 / 产物引用 |
| --- | --- | --- | --- | --- |
| `node --check scripts/spec.mjs && node --check scripts/spec.test.mjs` | `0` | 语法检查通过 | 无语法错误输出 | 可直接重跑仓库内两脚本 |
| 隔离临时目录运行 `node --test <tmp>/scripts/spec.test.mjs`（配 `05736a6:scripts/spec.mjs`） | `1` | `26` 通过 / `5` 失败 / `0` 跳过（共 31 项，耗时 2055.77 ms） | 5 项预期失败：`## 行为规格` 标题、坏文件名满足 `related`、文件名/ID 不匹配满足 `related`、`README.en.md` 断链未检出、非首后继分支 ADR 取代环未检出 | 临时对照目录已按规则清理；可用 `git show 05736a6:scripts/spec.mjs` 复现 |
| `pnpm spec:test`（Node `v22.19.0`） | `0` | `31` 通过 / `0` 失败 / `0` 跳过（2126.96 ms） | 全部 31 项 `node:test` 隔离夹具通过 | [scripts/spec.test.mjs](../../../scripts/spec.test.mjs) |
| `fnm exec --using=20.19.0 npm run spec:test`（Node `v20.19.0`） | `0` | `31` 通过 / `0` 失败 / `0` 跳过（2085.40 ms） | 无需安装依赖，跨 Node 20 通过 | 同上 |
| `fnm exec --using=24.14.1 npm run spec:test`（Node `v24.14.1`） | `0` | `31` 通过 / `0` 失败 / `0` 跳过（2289.59 ms） | 跨 Node 24 通过（Node 24 默认输出 spec 格式而非 TAP；npm 输出既有 `Unknown user config "python"` 警告，未改宿主机配置） | 同上 |
| `pnpm exec vitest run test/spec-governance.test.ts` | `0` | 1 文件，`44` 通过 / `0` 失败 / `0` 跳过（6.40s） | 新增非首后继环与坏文件名引用阻断 2 项回归后 44/44 通过 | [test/spec-governance.test.ts](../../../test/spec-governance.test.ts) |
| `pnpm exec vitest run test/intake.test.ts test/serial.test.ts test/speculative.test.ts test/server.test.ts test/client-p12.test.ts test/agent.test.ts` | `0` | 6 文件，`82` 通过 / `0` 失败 / `0` 跳过（Vitest 1.67s） | 覆盖 `INTAKE-01`～`03`、`SERIAL-01`～`02`、`DRAFT-01`、`SYNC-01`～`02`、`PERM-01`～`03` 的现存自动化回归 | 见各测试文件 |
| `pnpm build:core && node scripts/batch-probe.mjs --out <临时文件>` | `0` | 场景 A/B/C/D 全部完成（探针墙钟 2.51s） | 从当前 `05736a6` `src/` 重编 `dist/` 后实跑：A 单会话 8 条 `192ms`（`同会话重叠=false 按序=true`，排队延迟 `1, 22, 43, 63, 85, 106, 127, 148`ms）；B 6×4 条 `375ms`（`并发峰值=3/3 同会话重叠=false`）；C 60 条突发 `121ms`（`丢弃=0 吞吐=495.9/s`）；D `llm` 模式 N=1/2/4/8/16/32 调用次数 `1/2/2/2/2/2`；临时输出文件 2,379 字节已清理，未生成 `docs/` | [scripts/batch-probe.mjs](../../../scripts/batch-probe.mjs) |
| `pnpm typecheck` | `0` | 根工程与 `apps/web` 通过（墙钟 1.89s） | `tsc --noEmit` 零诊断 | `tsconfig.json`、`apps/web` |
| `pnpm test`（`vitest run` 及首次改为 `vitest run test`） | `1` | 38 文件通过 / **1 文件失败**；`393` 通过 / `2` 跳过 | 失败原文：`FAIL scripts/spec.test.mjs — Error: No test suite found in file ...`。根因：`scripts/spec.test.mjs` 使用内置 `node:test`，而无目录限定的 `vitest run` 扫描全仓 `*.test.*`，且位置参数 `test` 在 Vitest CLI 中作为路径子串过滤仍命中 `spec.test.mjs` | 已在运行 2 通过 `--dir test` 修复 |

### 运行 2（2026-12-27 22:19–22:22 +0800：限定 Vitest 目录后的全量复跑与最终索引检查）

- 日期时间与时区：`2026-12-27 22:19–22:22 +0800`（Asia/Shanghai）。
- 被测提交、分支与工作区差异：基线 `05736a6`（`main`）；将 [package.json](../../../package.json) 的 `"test"` 改为 `"vitest run --dir test"`，回填 [INC-0001](../incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) 与本记录后执行最终索引生成与只读检查。
- 实际环境：macOS 27.3.1 arm64；Node `v22.19.0`，pnpm `12.26.0`，Vitest `v2.1.9`。

| 精确命令或操作 | 原命令退出码 | 实际通过 / 失败 / 跳过数 | 关键观察、失败原文 | 原始日志 / 产物引用 |
| --- | --- | --- | --- | --- |
| `pnpm test`（`vitest run --dir test`） | `0` | `38` 文件通过，`393` 通过 / `0` 失败 / `2` 跳过（Vitest 7.21s，墙钟 7.55s） | 38 个测试文件全绿（较 `VER-0002` 的 391 项增加本轮 `spec-governance.test.ts` 新增的 2 项回归）；2 条既有 skip 仍位于 `compact-live.test.ts` 与 `duplex.test.ts` | `test/*.test.ts` |
| `pnpm spec:index`（连续两次）与 `pnpm spec:check` | `0` | `23` 条记录（SPEC 6、ADR 7、IDEA 4、INC 1、VER 5），扫描 `34` 个 Markdown 文件 | 两次生成的 `spec/INDEX.md` SHA-256 均为 `ee17ac775b5e9940901cb4aef8a9fb1add61248cb64cb87764425a31dc3fa2cd`；无悬空引用或断链（含 `README.en.md` 与 `_templates/*`） | [spec/INDEX.md](../../INDEX.md) |
| `pnpm spec:test`、`git diff --check`、`git diff --cached --check` | `0` | `31` 通过 / `0` 失败；空白与暂存检查零告警 | 暂存集仅含本轮规格、脚本、CI 工作流、README/AGENTS 与 `package.json` 改动，不含 `dist/`、`.env` 或运行期文件 | Git 暂存区核对 |

## 结论与限制（运行后填写）

**结论：`passed`（针对本记录界定的工作流优化、校验器加固、核心条款映射与有界缺陷复核范围）。**

- **已由本次运行支持的结论**：
  - 运行 1 与运行 2 共同证明：[scripts/spec.mjs](../../../scripts/spec.mjs) 已修复坏文件名污染引用表与非首后继 ADR 环漏检，新增的 31 项零依赖 [scripts/spec.test.mjs](../../../scripts/spec.test.mjs) 在本机 Node 20.19.0、22.19.0、24.14.1 均通过，且 `pnpm test`（`vitest run --dir test`，38 文件 393 通过 / 2 跳过）与 `pnpm spec:test` 职责边界清晰、互不干扰。
  - 在未修改的 `05736a6` 产品代码上，`SPEC-0001` 与 `SPEC-0005` 试点的核心条款对应定向测试（6 文件 82 项）及重新编译 `dist/` 后的 `scripts/batch-probe.mjs` 全部通过；结合 Git 历史核实的 `5f8d75f`/`2c2eaa9` 提交锚点，[INC-0001](../incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) 的三项单进程有界关闭条件全部满足，可关闭为 `closed`。
  - [VER-0003](VER-0003-historical-phase-acceptance-and-gaps.md) 的“本轮未运行”指代冲突已通过追加勘误消解，原始历史记录完整保留。
- **明确未覆盖与限制**：
  - 远端 GitHub Actions 上的 [.github/workflows/spec.yml](../../../.github/workflows/spec.yml) 须在推送后由远端运行验证，不能把本机三版本 Node 通过写成远端 CI 已绿。
  - 条款映射明列的实现差距（`SPEC-0001/INTAKE-01` 同步入口未拦 `none`、`SPEC-0001/DRAFT-01` 缺 `readOnly` 工具白名单强制与 `expireDrafts` 中止缺口、`SPEC-0005` 中 Web 缺少 `__onAndroidShareError` 定义及 `ApprovalBroker` 过期单测缺口）在本轮仅如实建账、未改业务代码修复。
  - 未执行真实云主机/Docker/Cloudflare（[IDEA-0002](../ideas/IDEA-0002-real-environment-acceptance-p20-p21.md)）、真实订阅源/第三方推送收件端（[IDEA-0003](../ideas/IDEA-0003-real-third-party-delivery-and-outbound-safety.md)）、Android 真机与真实浏览器多窗口验证（[IDEA-0004](../ideas/IDEA-0004-android-real-device-and-p22-remaining-branches.md)）。

## 历史证据（可选，与本轮分开）

- [VER-0001](VER-0001-spec-anchored-governance-baseline.md)：基线 `9fb1289` 旧四类记录治理验证（历史证据，非本轮执行）。
- [VER-0002](VER-0002-spec-model-migration-and-regression.md)：基线 `b7d102c` 五类记录迁移与 `docs/` 合并验证（历史证据，非本轮执行）。
- [VER-0003](VER-0003-historical-phase-acceptance-and-gaps.md) 与 [VER-0004](VER-0004-batch-probe-historical-evidence.md)：P0–P23 历史阶段声明汇总（含本轮追加勘误）与 `2026-12-09` 批处理探针记录（含 `5f8d75f`/`2c2eaa9` 提交考证），均非本轮执行。
