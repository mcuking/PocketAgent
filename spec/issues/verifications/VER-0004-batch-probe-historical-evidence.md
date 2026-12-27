---
id: VER-0004
type: verification
title: 批处理与同会话串行探针实测（历史证据）
status: passed
date: 2026-12-27
summary: 迁移 BATCH 历史实测：假模型下单会话零重叠、6 会话并发峰值 3/3、60 条突发零丢弃及 llm 批处理分摊曲线；非本轮执行。
related: [SPEC-0001, INC-0001, ADR-0003, VER-0002, VER-0003, VER-0005]
---

# VER-0004：批处理与同会话串行探针实测（历史证据）

> **历史证据，非本轮执行；数字来自 2026-12-09T02:31:47.308Z 由 `scripts/batch-probe.mjs` 生成的迁移前 `docs/BATCH.md`；绝对值依赖机器。** 本轮迁移另行复跑一次探针（退出 0），当次数字见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)，不是本记录的历史数字。

本记录完整保留迁移前 `docs/BATCH.md` 的实测条件、A/B/C/D 数据、单会话排队延迟与读法，作为 [INC-0001](../incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md) 修复后与 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 同会话串行契约、[ADR-0003](../../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md) 的历史证据。`status: passed` **只**指迁移前那次探针实跑在其判据范围内通过；不是 2026-12-27 迁移轮复跑的结果；本轮复跑的数字另见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)。

## 问题与验收判据

探针要回答四件事（迁移前 `docs/BATCH.md` 原文口径）：

1. 单会话有没有重叠；
2. 并发峰值是否等于 Worker 数；
3. 突发有没有丢消息；
4. 批量变大时，每条分摊的模型调用是否下降。

同时观察单会话是否按到达顺序处理、排队延迟是否随人数线性增长。迁移前文档没有单独保存运行前计划；下列判据由 `docs/BATCH.md` 的「要看的是四件事」和各场景实际输出重建，本记录不伪称其为当时预注册的验收标准：

- **A 单会话 8 条连发**：全部跑完=是、条数 8、`同会话重叠=false`、`按序=true`；单会话排队延迟线性增长（历史观测 1…147ms）。
- **B 6 会话 × 4 条、3 Worker**：全部跑完=是、条数 24、`并发峰值=3/3`、`同会话重叠=false`。
- **C 60 条突发（6 会话混发）**：全部跑完=是、条数 60、`丢弃=0`，并记录吞吐（历史 472.4/s）。
- **D llm 模式一次投递 N 条（N=1..32）**：记录模型调用次数、每条分摊调用与墙钟；读法为 N=1 是 1 次调用、N=2 仍是 2 次、N≥4 稳定 2 次、每条分摊 ≈2/N。它是 llm 模式的性质；program 模式不调模型，没有这条曲线可测。

这些判据只能证明该假模型、该进程、该条件下调度器的行为；即使全部满足，也不能推出真实模型延迟与质量、工具执行、上下文压缩、planner、HTTP/SSE、跨进程协调或任意机器上的绝对耗时。

## 范围与非目标

- 覆盖：`Router` 的 program 形态调度（A/B/C，含同会话串行、跨会话并发、突发不丢）与 llm 形态批处理分摊（D），以及单会话排队延迟。驱动的是真实 `Router`、`ReActWorker` 等调度代码，LLM 与会话工具用假模型/测试替身。
- 非目标：不测真实模型（质量、延迟、计费）；不测工具调用（假模型不调工具）；不测上下文压缩（关闭）与 planner（`plannerMode: off`）；不测 HTTP/SSE/CLI/Web、SQLite 或持久化；不测多进程/多实例；不测取消、故障注入或异常路径；不把 2026-12-09 的数字当作当前代码或任意机器的性能基线。

## 运行时与起点（历史记录，非本轮）

- 本记录没有本轮「运行前填写」的起点；`date: 2026-12-27` 是迁移建档日期，不是探针执行日期。
- 历史起点：迁移前 `docs/BATCH.md` 生成时间 **2026-12-09T02:31:47.308Z**；条件为假模型（每次调用固定 20~60ms、不调工具）、关闭上下文压缩、`plannerMode: off`。命令为 `node scripts/batch-probe.mjs`（脚本从 `../dist/*.js` 导入，需先构建 `dist`；现存脚本头注释的用法是 `pnpm build && node scripts/batch-probe.mjs`）。
- 原记录未写 OS、Node 版本、CPU、机器负载或提交哈希；这些字段不补造。`docs/BATCH.md` 明确提示「换台机器绝对值会变」。
- 输出方式：迁移前脚本把报告写到 `docs/BATCH.md`（迁移前文档要求「不要手改」）。迁移后 `docs/` 删除，历史数字以本记录为准；迁移后脚本默认把报告输出到 stdout，另支持可选 `--out <path>`，不再回写 `docs/BATCH.md`。本轮迁移实际以 `--out` 输出到临时文件复跑一次（退出 0，当次数字见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)），未改写本记录的任何历史数字。

## 执行记录（历史实跑结果，非本轮执行）

### A/B/C：调度器行为（转录自迁移前 `docs/BATCH.md`）

| 场景 | 全部跑完 | 条数 | 墙钟 | 备注 |
| --- | --- | --- | --- | --- |
| A 单会话 8 条连发 | 是 | 8 | 189ms | 同会话重叠=false 按序=true |
| B 6 会话 × 4 条，3 Worker | 是 | 24 | 374ms | 并发峰值=3/3 同会话重叠=false |
| C 60 条突发（6 会话混发） | 是 | 60 | 127ms | 丢弃=0 吞吐=472.4/s |

读法：A 证明同一会话的任务全部跑完、按序、两两不重叠；B 证明 6 个会话可并行、并发峰值正好等于 3 个 Worker 且不越界；C 证明 60 条突发没有静默丢弃。表中墙钟、吞吐是 2026-12-09 当次运行在本机的绝对值，非本轮执行。

### D：llm 模式批处理分摊（一次模型调用覆盖多条）

| 一次投递 N 条 | 模型调用次数 | 每条分摊调用 | 墙钟 |
| --- | --- | --- | --- |
| 1 | 1 | 1 | 245ms |
| 2 | 2 | 1 | 306ms |
| 4 | 2 | 0.5 | 304ms |
| 8 | 2 | 0.25 | 305ms |
| 16 | 2 | 0.13 | 306ms |
| 32 | 2 | 0.06 | 306ms |

读法（`docs/BATCH.md` 原文要点）：N=1 是 1 次调用；N=2 还是 2 次（各占一轮，正好没东西可合并，边界如实照写）；N≥4 稳定在 2 次——第一条立刻处理（不让人等），其后 N-1 条全部积压进同一轮。于是每条分摊 = 2/N，消息越多单个决定越便宜。它是 llm 模式的性质；program 模式不调模型，没有这条曲线可测。

### 单会话排队延迟（毫秒）

```text
1, 23, 44, 64, 85, 106, 127, 147
```

读法：线性增长是正确表现，同一会话本来就该排队；想让不同会话不被一条慢会话堵住，靠的是 Worker 池（场景 B 的 3/3），不是放宽串行。

### 这组数字曾经抓到过什么

迁移前 `docs/BATCH.md` 记录：第一次跑时场景 A 的结论是「同会话重叠=true」——8 条连发里 3 个任务同时跑同一个会话，各自读同一份历史又各自写回，最后只剩最后一份。根因是串行只写在队列路径 `pump` 里，阻塞式入口 `ingest` 直接调 `runTask` 绕过了它。修法与回归见 `src/router.ts` 的 `runTask` 与 `test/serial.test.ts`。缺陷的完整影响、根因证据、修复与时间线见 [INC-0001](../incidents/INC-0001-same-session-overlap-after-ingest-bypassed-run-task.md)；现存源码 [src/router.ts](../../../src/router.ts) 的 `runTask` / `threadChain`，时间线回归 [test/serial.test.ts](../../../test/serial.test.ts)。

## 结论与限制

- 结论：`passed` 仅对 2026-12-09 迁移前那次探针实跑及其声明范围成立——A/B/C 达到其判据（单会话零重叠且按序、并发峰值 3/3、60 条突发零丢弃），D 给出 llm 模式分摊观测（N≥4 时模型调用稳定 2 次），排队延迟随人数增长。**这是历史证据，非本轮执行**；2026-12-27 迁移轮另行复跑一次 `scripts/batch-probe.mjs`（退出 0，当次数字见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)），不改变本记录的历史数字。
- 不由此推出：当前代码在任意机器/任意负载下具有同样耗时；真实模型的批处理质量、延迟或费用；开启上下文压缩或 planner 后的行为；工具副作用；HTTP/SSE/前端；跨进程/多实例；取消或故障路径。
- 绝对值依赖机器与当次负载；472.4/s、189ms 等只是当次记录。回归保护是 [test/serial.test.ts](../../../test/serial.test.ts) 的时间线断言（当前 3 个用例，在本轮迁移的全量测试中通过，见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)），它断言区间不相交而非绝对耗时；本轮没有在旧逻辑上重跑。
- 其它历史文档记录了不同的绝对值（见下节），原文档未说明对应关系；本记录以 `docs/BATCH.md` 为权威并列保留差异，不改写。真实模型/跨进程/其它机器未覆盖，历史阶段整体验收与未验收清单见 [VER-0003](VER-0003-historical-phase-acceptance-and-gaps.md)。

## 历史证据与核对修正（与本轮分开）

- **权威来源**：迁移前 `docs/BATCH.md`（迁移后已随 `docs/` 删除，原文仅见 Git 历史）。该文件自称由 `node scripts/batch-probe.mjs` 生成、不要手改，生成时间 2026-12-09T02:31:47.308Z。本记录的 A/B/C 表、D 表、排队延迟与读法均转录自它；未保留原始退出码/完整终端日志。
- **与其它历史运行的差异（并列保留）**：
  - 迁移前 `docs/ROADMAP.md` P7.9 写修复后「单会话 8 条约 190ms、按序、零重叠；6 会话 × 4 条并发峰值正好 3/3；60 条突发零丢弃、约 500 条/秒」，并指向 `docs/BATCH.md`。
  - 迁移前 `docs/IMPLEMENTATION.md` 第九章的表格记「单会话 8 条连发 ≈196ms，排队延迟 1/23/45/67/89/111/134/154ms；6 会话 × 4 条 ≈384ms；60 条突发 ≈147ms、≈400 条/秒」，并写「最新一次数据在 BATCH.md」。
  - 迁移前 `docs/ALIGNMENT.md` 引用「实测见 `docs/BATCH.md`（60 条突发零丢弃、约 400 条/秒，且单会话零重叠）」。
  - 上述数值与本记录采用的 `docs/BATCH.md`（189ms / 374ms / 127ms / 472.4/s；排队 1, 23, 44, 64, 85, 106, 127, 147ms）不同，属于其它历史运行的记录或约数；原文档没有说明这些数值的对应关系，本记录不取平均、不挑选、不把它们改写成同一组数字。各文档共同的方向性结论一致：单会话零重叠且按序、并发峰值 = 3/3、60 条突发零丢弃、N≥4 时模型调用稳定为 2。
- **现存锚点**：探针 [scripts/batch-probe.mjs](../../../scripts/batch-probe.mjs)、串行实现 [src/router.ts](../../../src/router.ts)、时间线回归 [test/serial.test.ts](../../../test/serial.test.ts)；当前回归文件含 3 个用例（8 条连发按序不重叠、跨会话并发峰值等于 Worker 数、排队不双开 Worker），在本轮迁移的全量测试中通过；本轮迁移另以 `--out` 复跑探针一次（退出 0）。完整命令与当次数字见 [VER-0002](VER-0002-spec-model-migration-and-regression.md)；未在旧逻辑上重跑。
- **缺失信息**：原记录未写 OS、Node、机器负载、提交哈希、各场景原始退出码；失败运行的时间线与修复后数字分别来自 `docs/IMPLEMENTATION.md` 第九章与 `docs/BATCH.md`，本记录不补造缺失字段，也不把历史通过写成本轮回归。

## 追加考证：2026-12-27（Asia/Shanghai）

- 核对仓库 Git 历史可定位上述多组历史数字的精确提交来源（保留原记录不改写，仅补充可验证的提交锚点）：
  - `5f8d75f`（`2026-12-08 19:45:41 +0800`，`feat(agent): close the remaining gaps between the code and the design`）：首次引入 `scripts/batch-probe.mjs`、`test/serial.test.ts` 与 `src/router.ts` 的 `threadChain` 修复，并写入首版 `docs/BATCH.md`，对应 `IMPLEMENTATION.md` 第九章引用的 A/B/C 首版修后数字。
  - `2c2eaa9`（`2026-12-09 10:32:56 +0800`，即 UTC `2026-12-09T02:32:56Z`，`fix(intake): refuse rules that silently never fire or always fire`）：为探针新增 `llm` 模式场景 D 分摊测量并重新生成 `docs/BATCH.md`（文件内时间戳 `2026-12-09T02:31:47.308Z`），即本记录转录的 A=189ms / B=374ms / C=127ms（472.4/s）与场景 D 表。
- 基于当前源码重编 `dist` 后的最新探针复核单独记录于 [VER-0005](VER-0005-spec-workflow-and-clause-evidence.md)，不覆盖上述历史基线。
