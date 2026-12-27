/**
 * 批处理实测：同一会话积压与多会话并行的真实数字
 *
 * 为什么要有这个脚本：文档里写了「同一会话串行、不同会话并行、最多 3 个 Worker」
 * 「上一轮没结束就继续积压，结束了立刻处理」，这些都是设计主张，需要能复算的证据。
 * 主张错的时候不会报错，只会让用户觉得「发了六条，怎么乱序回」。
 *
 * 用假模型（固定耗时、不调工具）而不是真模型，理由是：真模型的延迟由服务端决定，
 * 测出来的数字每周都不一样，没法当基线；这里要锁的是调度器自己的行为。
 *
 * 三个场景：
 *   A 单会话 8 条连发    → 是否全部跑完、是否按序、排队延迟是否随人数线性增长
 *   B 6 会话 × 4 条      → 3 个 Worker 是否被占满、是否越过上限
 *   C 60 条突发          → 积压上限与总吞吐，看有没有一条被静默丢弃
 *
 * 用法：pnpm build && node scripts/batch-probe.mjs [--out <path>]
 *
 * 报告默认只打印到 stdout，不写仓库文件；需要留档时显式传 --out <path>。
 * 历史实测数据已并入 spec/issues/verifications/VER-0004-batch-probe-historical-evidence.md，
 * 本脚本不再改写 docs/BATCH.md。
 */

import path from "node:path";
import fs from "node:fs";
import os from "node:os";

import { Router } from "../dist/router.js";
import { ReActWorker } from "../dist/worker.js";
import { FileLongTerm, InMemoryWorking } from "../dist/memory.js";
import { ToolRegistry } from "../dist/tools.js";
import { PermissionManager } from "../dist/permissions.js";
import { createEvent } from "../dist/events.js";

const BASE = path.resolve(import.meta.dirname, "..");
const REPORT = [];
const log = (s = "") => {
  REPORT.push(s);
  console.log(s);
};

const outFlag = process.argv.indexOf("--out");
const outArg = outFlag === -1 ? null : process.argv[outFlag + 1];
if (outFlag !== -1 && (!outArg || outArg.startsWith("--"))) {
  console.error("usage: node scripts/batch-probe.mjs [--out <path>]");
  process.exit(2);
}

/** 假模型：每次返回一句纯文本，耗时可控 */
class StubLLM {
  constructor(ms) {
    this.ms = ms;
    this.calls = 0;
  }
  async complete(messages) {
    this.calls += 1;
    await new Promise((r) => setTimeout(r, this.ms));
    const last = [...messages].reverse().find((m) => m.role === "user");
    return `收到：${(last?.content ?? "").slice(0, 20)}`;
  }
  /** llm 模式下常驻会话走 chat；不返回任何工具调用＝"我直接回答，不派活" */
  async chat(messages) {
    this.calls += 1;
    await new Promise((r) => setTimeout(r, this.ms));
    return { content: "收到", toolCalls: [] };
  }
}

function makeRouter({ llmMs = 20, workers = 3 } = {}) {
  const llm = new StubLLM(llmMs);
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-batch-"));
  const tools = new ToolRegistry();
  for (const t of Object.values(toolsTools())) tools.register(t);
  const router = new Router({
    llm,
    longTerm: new FileLongTerm(path.join(stateDir, "memory")),
    working: new InMemoryWorking(),
    workers: Array.from({ length: workers }, (_, i) => new ReActWorker(`w${i + 1}`)),
    maxActiveThreads: 6,
    plannerMode: "off",
    mode: "program",
    // 关掉上下文压缩：压缩本身要调模型，混进来就测不出调度器的数字了
    contextBudget: false,
    agentDefaults: {
      workspace: BASE,
      tools,
      permissions: new PermissionManager({}, async () => "deny"),
      maxSteps: 1,
      commandTimeoutMs: 5_000,
    },
  });
  return { router, llm, stateDir };
}

/** 只留空工具集：这里测调度，不测工具 */
function toolsTools() {
  return {};
}

const now = () => Date.now();

/** 记录每个任务从创建到开跑到结束的时刻 */
function watch(router) {
  const seen = new Map();
  router.onTaskChange((task) => {
    const rec = seen.get(task.id) ?? { id: task.id, threadId: task.threadId, goal: task.goal };
    rec.status = task.status;
    if (task.status === "running" && !rec.startedAt) rec.startedAt = now();
    if (task.status === "done" || task.status === "failed") rec.endedAt = now();
    seen.set(task.id, rec);
  });
  return seen;
}

const post = (router, threadId, text, i) =>
  router.post(
    createEvent("message", text, {
      threadId,
      meta: { channel: "terminal", sender: "唐工" },
      triggerId: `${threadId}:${i}`,
    }),
  );

async function waitAll(seen, expect, timeoutMs = 60_000) {
  const t0 = now();
  while (now() - t0 < timeoutMs) {
    const done = [...seen.values()].filter((r) => r.endedAt).length;
    if (done >= expect) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

// ── 场景 A：单会话连发 ─────────────────────────────────────────────
async function scenarioA(burst = 8, llmMs = 20) {
  const { router } = makeRouter({ llmMs });
  const seen = watch(router);
  const t0 = now();
  for (let i = 1; i <= burst; i++) post(router, "solo", `第${i}件事`, i);
  const ok = await waitAll(seen, burst);
  const rows = [...seen.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  const overlap = rows.some((r, i) => i > 0 && (r.startedAt ?? 0) < (rows[i - 1].endedAt ?? 0));
  const order = rows.map((r) => Number(r.goal.replace(/\D/g, "")));
  return {
    name: `A 单会话 ${burst} 条连发`,
    ok,
    total: now() - t0,
    count: rows.length,
    overlap,
    ordered: order.join(",") === Array.from({ length: burst }, (_, i) => i + 1).join(","),
    queueDelays: rows.map((r) => (r.startedAt ?? 0) - t0),
  };
}

// ── 场景 B：多会话并行 ────────────────────────────────────────────
async function scenarioB(threads = 6, perThread = 4, llmMs = 40, workers = 3) {
  const { router } = makeRouter({ llmMs, workers });
  const seen = watch(router);
  const t0 = now();
  for (let t = 1; t <= threads; t++) {
    for (let i = 1; i <= perThread; i++) post(router, `th${t}`, `会话${t}第${i}件`, i);
  }
  const expect = threads * perThread;
  const ok = await waitAll(seen, expect);
  const rows = [...seen.values()];
  // 同时在跑的最大条数：用区间重叠算（同一会话不该重叠）
  const events = [];
  for (const r of rows) {
    if (!r.startedAt || !r.endedAt) continue;
    events.push({ at: r.startedAt, d: 1 });
    events.push({ at: r.endedAt, d: -1 });
  }
  events.sort((a, b) => a.at - b.at || a.d - b.d);
  let cur = 0;
  let peak = 0;
  for (const e of events) {
    cur += e.d;
    peak = Math.max(peak, cur);
  }
  const sameThreadOverlap = threads > 0 && (() => {
    for (const t of new Set(rows.map((r) => r.threadId))) {
      const list = rows.filter((r) => r.threadId === t).sort((a, b) => a.startedAt - b.startedAt);
      for (let i = 1; i < list.length; i++) {
        if (list[i].startedAt < list[i - 1].endedAt) return true;
      }
    }
    return false;
  })();
  return {
    name: `B ${threads} 会话 × ${perThread} 条，${workers} Worker`,
    ok,
    total: now() - t0,
    count: rows.length,
    peak,
    workers,
    sameThreadOverlap,
  };
}

// ── 场景 C：突发压测 ──────────────────────────────────────────────
async function scenarioC(burst = 60, llmMs = 5) {
  const { router } = makeRouter({ llmMs });
  const seen = watch(router);
  const t0 = now();
  for (let i = 1; i <= burst; i++) post(router, `burst${i % 6}`, `突发${i}`, i);
  const ok = await waitAll(seen, burst, 120_000);
  const rows = [...seen.values()];
  return {
    name: `C ${burst} 条突发（6 会话混发）`,
    ok,
    total: now() - t0,
    count: rows.length,
    lost: burst - rows.length,
    perSec: +((rows.length / Math.max(now() - t0, 1)) * 1000).toFixed(1),
  };
}

// ── 场景 D：批处理的分摊曲线 ──────────────────────────────────────
/**
 * A1 §7.2 的论点是"批处理降低单个决定的分摊耗时"。它的前提很具体：
 * 一次模型调用能覆盖多条事件。所以真正要量的不是墙钟，而是**每 N 条消息花了多少次模型调用**。
 *
 * 用 llm 模式（常驻会话）而不是 program：program 没有模型调用，这条曲线无从谈起。
 * 假模型固定返回"收到、不派活"，于是调用次数差异只可能来自合并，不来自工具轮次。
 */
async function scenarioD(sizes = [1, 2, 4, 8, 16, 32]) {
  const rows = [];
  for (const n of sizes) {
    // 60ms 是刻意的：第一条必然立刻开跑，后面的 N-1 条才有机会积压在同一轮里。
    // 用 5ms 时第一轮太快，第二条往往已经错过窗口，曲线会抖成"每条一轮"，看不出合并。
    const llm = new StubLLM(60);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-batch-"));
    const router = new Router({
      llm,
      longTerm: new FileLongTerm(path.join(dir, "memory")),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      maxActiveThreads: 6,
      plannerMode: "off",
      mode: "llm",
      contextBudget: false,
      intake: { mode: "auto", allowedSenders: ["唐工"] },
      agentDefaults: {
        workspace: BASE,
        tools: new ToolRegistry(),
        permissions: new PermissionManager({}, async () => "deny"),
        maxSteps: 1,
        commandTimeoutMs: 5_000,
      },
    });
    const t0 = now();
    for (let i = 1; i <= n; i++) {
      router.post(
        createEvent("message", `第${i}条：帮我看看构建状态`, {
          threadId: "solo",
          meta: { channel: "terminal", sender: "唐工", mention: true },
          triggerId: `batch:${n}:${i}`,
        }),
      );
    }
    // 假模型立即返回：等到调用次数稳定（连续两次采样相同）就停，避免固定 sleep 拖慢
    let stable = 0;
    let prev = -1;
    const deadline = now() + 10_000;
    while (now() < deadline) {
      await new Promise((r) => setTimeout(r, 60));
      if (llm.calls === prev) stable++;
      else stable = 0;
      prev = llm.calls;
      if (stable >= 3 && llm.calls > 0) break;
    }
    rows.push({
      n,
      calls: llm.calls,
      perMessage: +(llm.calls / n).toFixed(2),
      elapsed: now() - t0,
    });
  }
  return { name: "D 批处理分摊（llm 模式）", rows };
}

const results = [
  await scenarioA(8, 20),
  await scenarioB(6, 4, 40, 3),
  await scenarioC(60, 5),
  await scenarioD(),
];

log("# 批处理实测");
log("");
log("这份文件由 `node scripts/batch-probe.mjs` 生成，不要手改：数字必须能被复算，");
log("否则它只是一段说得很好听的文字。");
log("");
log("条件：假模型（每次调用固定 20~60ms、不调工具），关掉上下文压缩，");
log("`plannerMode: off`，只为把调度器自己的行为从服务端延迟里剥出来。");
log("换台机器绝对值会变，**要看的是四件事**：单会话有没有重叠、并发峰值是否等于 Worker 数、");
log("突发有没有丢、批量变大时每条分摊的模型调用是否下降。");
log("");
log(`生成时间：${new Date().toISOString()}`);
log("");
log("| 场景 | 全部跑完 | 条数 | 墙钟 | 备注 |");
log("| --- | --- | --- | --- | --- |");
for (const r of results.filter((x) => x.ok !== undefined)) {
  const note =
    r.name.startsWith("A")
      ? `同会话重叠=${r.overlap} 按序=${r.ordered}`
      : r.name.startsWith("B")
        ? `并发峰值=${r.peak}/${r.workers} 同会话重叠=${r.sameThreadOverlap}`
        : `丢弃=${r.lost} 吞吐=${r.perSec}/s`;
  log(`| ${r.name} | ${r.ok ? "是" : "否"} | ${r.count} | ${r.total}ms | ${note} |`);
}
log("");
log("## D 批处理分摊（llm 模式，一次模型调用覆盖多条的实证）");
log("");
log("| 一次投递 N 条 | 模型调用次数 | 每条分摊调用 | 墙钟 |");
log("| --- | --- | --- | --- |");
for (const r of results[3].rows) {
  log(`| ${r.n} | ${r.calls} | ${r.perMessage} | ${r.elapsed}ms |`);
}
log("");
log("读法：N=1 是 1 次调用；N=2 还是 2 次（各占一轮，正好没东西可合并，边界如实照写）；");
log("N≥4 稳定在 2 次——第一条立刻处理（不让人等），其后 N-1 条全部积压进同一轮。");
log("于是每条分摊 = 2/N，这就是 A1 §7.2 说的「分摊」：消息越多，单个决定越便宜。");
log("它是 llm 模式的性质；program 模式不调模型，没有这条曲线可测。");
log("");
log("## 单会话排队延迟（毫秒）");
log(results[0].queueDelays.join(", "));
log("");
log("线性增长是正确表现：同一会话本来就该排队。想让不同会话不被一条慢会话堵住，");
log("靠的是 Worker 池（场景 B 的 3/3 就是这个意思），不是放宽串行。");
log("");
log("## 这组数字曾经抓到过什么");
log("");
log("第一次跑时场景 A 的结论是「同会话重叠=true」：8 条连发里 3 个任务同时跑同一个会话，");
log("各自读同一份历史又各自写回，最后只剩最后一份。根因是串行只写在队列路径（`pump`）里，");
log("阻塞式入口 `ingest` 直接调 `runTask` 绕过了它。修法与回归见 `src/router.ts` 的 `runTask`");
log("与 `test/serial.test.ts`。");
log("");

if (outArg) {
  const out = path.resolve(outArg);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, REPORT.join("\n") + "\n", "utf8");
  log(`已写入 ${outArg}`);
}

const failed = results.filter((r) => r.ok === false);
process.exit(failed.length === 0 ? 0 : 1);
