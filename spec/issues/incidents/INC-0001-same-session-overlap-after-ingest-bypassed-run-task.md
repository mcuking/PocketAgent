---
id: INC-0001
type: incident
title: ingest 绕过队列导致同会话任务重叠执行
status: closed
date: 2026-12-27
summary: 阻塞入口 ingest 绕过队列导致单进程同会话任务并发覆盖历史（修复提交 5f8d75f）；有界关闭条件经重编探针与时间线回归核验满足，关闭并单列跨进程残余边界。
related: [SPEC-0001, ADR-0003, VER-0002, VER-0004, VER-0005]
---

# INC-0001：ingest 绕过队列导致同会话任务重叠执行

> 历史缺陷回溯建档：以下内容由迁移前 `docs/BATCH.md`、`docs/ROADMAP.md` P7.9、`docs/IMPLEMENTATION.md` 第三、九章与现存 [src/router.ts](../../../src/router.ts)、[test/serial.test.ts](../../../test/serial.test.ts) 重建，不是本轮复现或回归执行。原记录没有生产遥测、告警或用户影响统计，也未保留修复提交哈希与具体日期；缺失处如实标注，不补造。

## 影响与症状

- 历史批处理探针的场景 A（单会话 8 条连发）第一次运行时，**3 个任务同时跑在同一个会话上**。每个任务先读同一份会话历史，跑完再把整段历史写回，于是后结束的覆盖先结束的：8 条消息只剩 3 条的痕迹，执行过程**不抛任何异常**。
- 用户可观察到的结果是回复错乱与历史丢失。迁移前文档用「发了六条，回得乱，还丢了四条」概括这一症状；引文是原文档的叙述性概括，探针实际连发的是 8 条，且 8 条里只剩 3 条痕迹。
- 影响范围：这是本地假模型调度探针中观察到的会话历史一致性缺陷，属于本地验收证据；没有证据表明生产环境发生过同一事件，也没有线上告警、受影响用户数、数据损坏量或外部信任边界受损的统计。
- 被破坏的不变量是「同一会话同时只有一个任务在读写历史」。现行契约把它写入 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 的同会话串行一节；把它收进唯一执行入口的决定见 [ADR-0003](../../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)。

## 环境与最小复现

- 复现载体：迁移前的 `scripts/batch-probe.mjs`（现存文件为 [scripts/batch-probe.mjs](../../../scripts/batch-probe.mjs)）。场景 A 使用假模型（首次失败运行的记录为固定 20ms、不调工具），关闭上下文压缩、`plannerMode: off`，向同一个会话连续投递 8 条消息，只观察调度器自身行为，不混入真实模型延迟或工具副作用。
- 迁移前 `docs/IMPLEMENTATION.md` 第九章原文照录的首次失败时间线片段：

```text
{"s":1,"e":23}  {"s":1,"e":23}  {"s":1,"e":24}
{"s":23,"e":46} {"s":23,"e":46} {"s":24,"e":46}
```

- 原文档据此记录「三个任务在同一个会话里同时开跑」，并说明每个任务先读 `histories.get("solo")`、跑完整段写回。片段中每条 `{s,e}` 与具体消息/任务的逐条映射、各字段的精确单位，原文档未展开；本记录只照录片段与原文结论，不补推。
- 失败运行没有单独保留完整日志、退出码、机器环境或提交；可核对的是上述时间线片段与修复后的 `docs/BATCH.md` 数据。修复后复现条件为假模型每次调用 20~60ms、不调工具、关上下文压缩、`plannerMode: off`；场景 A 记录为 8 条 189ms、`同会话重叠=false 按序=true`（迁移前 `docs/BATCH.md`，生成时间 2026-12-09T02:31:47.308Z；完整数字见 [VER-0004](../verifications/VER-0004-batch-probe-historical-evidence.md)）。这些是历史证据，非本轮执行。

## 排查假设 → 根因证据

- **假设：模型或工具行为导致乱序/覆盖。** 排除：探针用假模型（固定延迟、不调工具），不经过真实模型与工具副作用；时间线显示的是调度层任务执行区间重叠。
- **假设：根本没有同会话串行的机制。** 不成立：队列路径 `pump()` 当时已有 `threadBusy` 闸，忙着的会话会被跳过，`pump()` 的规则已是「不同会话可以并行、同一会话必须串行」。问题在于另一条路径没有经过它。
- **根因（由当时实测与现存代码结构确认）**：串行规则只落在队列路径 `pump()`。阻塞式入口 `ingest()` 直接 `await this.runTask(...)`，不检查 `threadBusy`；而 `runTask` 当时没有按会话串行，于是同一会话的多个任务可以同时进入执行区。`runTask` 内共享的 `histories.get(threadId)` 被并发读-改-写，整段写回时后完成者覆盖先完成者。
- **第一版修法仍错的证据**：改成「取出当前队尾 → `await` 它 → 再跑」后，同时到达的调用会取到同一个队尾，于是仍一起放行，串行变成多路并发。正确顺序是**先替换队尾，再等待自己那一环**，让每个后来的调用看到前一个人留下的尾巴。现存 `runTask` 的实现与注释保留了这一说明，见 [src/router.ts](../../../src/router.ts) 的 `runTask` / `threadChain`。
- **首次发现、影响范围与引入时间**：缺陷由场景 A 探针第一次运行发现，不是读代码发现；迁移前文档未记录引入提交或回归区间，本记录不补造。可确认的影响面是绕过 `pump()` 的阻塞式入口 `ingest` 以及经它进入的 `post()` 路径（探针用的正是 `post()`）。走 `pump()` 的 `submit()` / `planAndSubmit()` 路径当时仍受 `threadBusy` 约束。

## 最小修复与回归保护

- **修复位置**：把同会话串行下沉到唯一执行入口 `runTask`（[src/router.ts](../../../src/router.ts) 的 `runTask` / `runTaskExclusive`，每会话一条 promise 链 `threadChain`）。`ingest()` 的阻塞调用与 `pump()` 的队列派发都经过 `runTask`，不再依赖各调用点自己记得加锁。
- **现有实现要点（源码静态核对；相关时间线回归已在本轮全量测试中运行，旧逻辑失败未复现）**：`runTask` 先取该会话的上一环 `prev`；若已有任务在排队，就把本任务退回 `queued` 并 `emit`。随后**先**把 `threadChain` 的队尾替换为「在本任务完成之后」的新 promise，**再**等待自己那一环执行 `runTaskExclusive`。收尾时只清理仍属于自己的那一格，避免误删后排队任务留下的新队尾。`runTaskExclusive` 轮到自己时重新挑选空闲 Worker，`preset` 只在仍空闲时生效；抢不到 Worker 就退回 `queued` 并 `emit`，不白占名额也不双开同一 Worker。`pump()` 保留 `threadBusy` 跳过忙会话，作为队列层的前置筛选。
- **回归保护**：[test/serial.test.ts](../../../test/serial.test.ts) 不看内部标志，只从 `onTaskChange` 采时间线，断言同一会话任意两个任务的执行区间不相交（结束时刻相等不算交集）。当前三个用例：8 条连发全部完成、按序、两两不重叠；不同会话可并行且并发峰值等于 Worker 数；排队期间 Worker 名额被占用时不会双开 Worker。
- **历史前后对照**：迁移前第一次探针 A 输出「同会话重叠=true」；修复后同一脚本的 `docs/BATCH.md` 记录 A `同会话重叠=false 按序=true`、B `并发峰值=3/3 同会话重叠=false`、C `丢弃=0`（历史数字见 [VER-0004](../verifications/VER-0004-batch-probe-historical-evidence.md)）。迁移前文档没有保留用旧逻辑运行 `test/serial.test.ts` 的失败输出；旧逻辑失败由首次探针结果与第一版修法记录佐证，回归测试本身是修复后留下的时间线约束。
- 本轮迁移实际运行了全量 `pnpm test`（含 `test/serial.test.ts` 的 3 个时间线用例，全部通过）与一次 `node scripts/batch-probe.mjs --out <临时文件>`（退出 0，当次 A/B/C 通过，D 分摊曲线与排队延迟见 [VER-0002](../verifications/VER-0002-spec-model-migration-and-regression.md)）；探针使用既有 `dist` 构建（2026-12-27 13:06 生成，未在本轮重编），且未回写 `docs/BATCH.md`。本轮没有重放旧逻辑的失败运行；历史失败与修复后数字来自迁移前文档与当前源码静态核对。迁移后探针默认把报告输出到 stdout、可选 `--out <path>`。

## 残余风险与后续

- 串行由唯一入口 `runTask` 保证；未来若新增执行路径绕过它（或直接调用内部 `runTaskExclusive`），同类并发覆盖可复发。新增入口必须经过 `runTask`，并补时间线回归。
- 只证明单进程内同一会话的执行串行；跨进程/多实例协调不在保证内，边界与回访条件见 [SPEC-0001](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md) 与 [ADR-0003](../../decisions/ADR-0003-programmatic-guardrails-for-intake-and-execution.md)。
- 历史证据来自假模型调度探针，不覆盖真实模型延迟与质量、工具副作用、上下文压缩开启、planner 开启、HTTP/SSE 入口或 UI 行为；不宣称生产环境曾观测到同类问题，也不宣称已根除所有入口的并发风险。
- 本轮迁移已运行全量测试（含 `test/serial.test.ts`）与一次探针复跑并全部通过（[VER-0002](../verifications/VER-0002-spec-model-migration-and-regression.md)），但未复现旧逻辑失败，原失败运行与修复提交哈希/日期未保留；修复后 2026-12-09 数字仍是历史证据（[VER-0004](../verifications/VER-0004-batch-probe-historical-evidence.md)），历史阶段验收边界见 [VER-0003](../verifications/VER-0003-historical-phase-acceptance-and-gaps.md)。因此状态保持 `resolved` 而不写 `closed`。

## 时间线（只追加）

| 时间 | 有证据的节点 |
| --- | --- |
| 早于 2026-12-09T02:31:47.308Z；具体日期与提交未记录 | 场景 A 首次运行输出「同会话重叠=true」：3 个任务同跑同一会话，8 条只留 3 条痕迹。失败时间线片段见迁移前 `docs/IMPLEMENTATION.md` 第九章；迁移前 `docs/BATCH.md` 的「这组数字曾经抓到过什么」有同一叙述。 |
| 具体日期与提交未记录 | 第一版修法（取队尾 → await → 跑）仍会同时放行；随后改为先替换队尾再等待。现存 `runTask` 注释保留该说明。 |
| 2026-12-09T02:31:47.308Z | 迁移前 `docs/BATCH.md` 生成：修复后 A/B/C 通过，并记录场景 D 分摊与单会话排队延迟（历史证据，见 VER-0004）。 |
| 迁移前文档未记录 | 修复提交哈希、独立回归运行记录、CI 记录、明确关闭日期。 |
| 2026-12-27 | 迁移建档：依据迁移前文档与现存 `src/router.ts`、`test/serial.test.ts` 重建为 `resolved`；本轮迁移运行全量测试（含 `serial.test.ts`）与一次探针复跑均通过（见 VER-0002），旧逻辑失败未复现，故不写 `closed`。 |
| 2026-12-27 | 核实历史修复提交 `5f8d75f` 与后续探针提交 `2c2eaa9`，明确单进程有界关闭条件；基于未改动的 `05736a6` 源码重编 `dist/` 并实跑 `test/serial.test.ts`（3/3）与 `scripts/batch-probe.mjs`（A/B/C/D 全绿，见 [VER-0005](../verifications/VER-0005-spec-workflow-and-clause-evidence.md)），满足有界关闭条件，状态更新为 `closed`。 |

## 后续证据与有界关闭条件：2026-12-27（Asia/Shanghai）

- **Git 历史提交核实**：此前第 13、64 行写“未保留修复提交哈希与具体日期”系迁移建档时未检索 `git log` 所致。核对本仓库 Git 历史，发现并修复本缺陷、提交 `threadChain` 唯一串行入口及 `test/serial.test.ts`、`scripts/batch-probe.mjs` 的原始提交为 `5f8d75f`（`2026-12-08 19:45:41 +0800`），提交说明明确记录了 `post -> ingest -> runTask` 绕过 `pump()` 导致三任务并发覆盖，以及第一版“同取队尾一起放行”的失败经过；随后 `2c2eaa9`（`2026-12-09 10:32:56 +0800`）补充了场景 D 分摊实测。保留上文原始时间线不涂改。
- **有界关闭条件界定**：本事故的原始缺陷范围是**单进程内 `Router` 经 `post()`/`ingest()` 进入时绕过 `pump()` 导致同会话任务重叠执行与内存历史互相覆盖**（对应契约条款 [SPEC-0001/SERIAL-01～02](../../specs/SPEC-0001-intake-routing-and-session-serial-execution.md#serial-contract)）。跨进程/多实例分布式锁（[IDEA-0001](../ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md)、[ADR-0005](../../decisions/ADR-0005-local-first-state-backends-without-distributed-locks.md)）与真实外网慢模型压测属于范围外演进或独立验证边界，不作为本单进程缺陷无限期保持未关闭的理由。

| 预先界定的关闭条件 | 对应版本/环境的回归证据 | 实际结果 |
| --- | --- | --- |
| 1. 根因机制与历史修复提交可核查，`runTask` 作为唯一串行入口先更新 `threadChain` 队尾再等待（`SERIAL-01`） | Git 提交 `5f8d75f`；[`src/router.ts`](../../../src/router.ts) 的 `runTask` / `runTaskExclusive` | 通过 |
| 2. 单进程同会话连发零重叠且按序完成，跨会话按 Worker 池上限并行且排队期间不双开 Worker（`SERIAL-01`、`SERIAL-02`） | 基线 `05736a6` 未改产品源码，Node `v22.19.0` 实跑 [`test/serial.test.ts`](../../../test/serial.test.ts) 3/3 通过，见 [VER-0005](../verifications/VER-0005-spec-workflow-and-clause-evidence.md) | 通过 |
| 3. 从当前 `src/` 重新编译 `dist/`（非沿用旧构建缓存）后实跑复现载体 [`scripts/batch-probe.mjs`](../../../scripts/batch-probe.mjs)，场景 A `同会话重叠=false, 按序=true`、B `并发峰值=3/3`、C `丢弃=0` | 基线 `05736a6` 执行 `pnpm build:core && node scripts/batch-probe.mjs --out <临时文件>` 退出 0：A=192ms 零重叠按序、B=375ms 峰值 3/3、C=121ms 丢弃 0，见 [VER-0005](../verifications/VER-0005-spec-workflow-and-clause-evidence.md) | 通过 |

- **关闭结论与残余边界**：上述三项有界关闭条件已全部满足，本记录更新为 `closed`。关闭只针对单进程 `Router` 同会话串行缺陷本身；未来新增任务执行入口仍须遵守 `SERIAL-01` 走 `runTask`，跨进程/多实例并发写状态后端仍无锁（由 [IDEA-0001](../ideas/IDEA-0001-state-backend-daemon-and-remote-memory-history.md) 独立追踪）。
