/**
 * 真实模型端到端探针：一次派多个耗时任务，看结果是否都回来了。
 *
 * 关注四件事：
 *  1. 并行任务下「等后台作业」会不会等错人（旧 bug：任务完成但结果丢失）；
 *  2. 长命令（跑得比一步还久）结束后，结果有没有补投；
 *  3. Router 有没有把结论真正转述出来，而不是只说「已派出」；
 *  4. 全程有没有异常、被拒、无谓重试。
 *
 * 用法：node --env-file-if-exists=.env scripts/real-probe.mjs
 */

import path from "node:path";
import fs from "node:fs";
import os from "node:os";

import { Router } from "../dist/router.js";
import { ReActWorker } from "../dist/worker.js";
import { DeepSeekLLM } from "../dist/llm.js";
import { FileLongTerm, InMemoryWorking } from "../dist/memory.js";
import { ToolRegistry } from "../dist/tools.js";
import { PermissionManager } from "../dist/permissions.js";
import { Watchdog } from "../dist/watchdog.js";
import { createModelJudge } from "../dist/watchdog-judge.js";

const BASE = path.resolve(import.meta.dirname, "..");
const LOG = [];

function log(...args) {
  const line = args.join(" ");
  LOG.push(line);
  console.log(line);
}

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-probe-state-"));
const workspace = BASE;

const llm = new DeepSeekLLM({
  apiKey: process.env.DEEPSEEK_API_KEY,
  baseUrl: process.env.DEEPSEEK_BASE_URL,
  model: process.env.DEEPSEEK_MODEL,
});
log(`模型：${llm.modelName} @ ${process.env.DEEPSEEK_BASE_URL}`);
log(`工作区：${workspace}`);

const registry = new ToolRegistry();
const approvals = [];
// 模拟用户一路点「本会话总是允许」，把审批从变量里排除掉
const permissions = new PermissionManager(
  { read_file: "allow", list_dir: "allow", write_file: "allow", run_shell: "ask", edit_file: "allow" },
  async (req) => {
    approvals.push(`${req.tool}: ${req.summary.slice(0, 70)}`);
    return "always";
  },
);

const toolContext = {
  workspace,
  commandTimeoutMs: 60_000,
  remember: () => {},
  recall: async () => undefined,
};

const longTerm = new FileLongTerm(path.join(stateDir, "memory"));
const replies = [];
const routerErrors = [];
const toolEvents = [];
const verdicts = [];

const repliesAt = [];

const router = new Router({
  llm,
  longTerm,
  working: new InMemoryWorking(),
  workers: [1, 2, 3, 4].map((i) => new ReActWorker(`w${i}`)),
  maxActiveThreads: 6,
  mode: "llm",
  onReply: (text) => {
    replies.push(text);
    repliesAt.push(Date.now());
    log(`\n[router ›] ${text}`);
  },
  onRouterError: (err) => {
    routerErrors.push(err.message);
    log(`\n[router 出错] ${err.message}`);
  },
  notes: () => [],
});

// Router 自己持有 JobManager；下发参数在构造之后补齐
router.setAgentDefaults({
  registry,
  permissions,
  toolContext,
  maxSteps: 10,
  jobs: router.jobs,
});

const judge = createModelJudge({
  llm,
  registry,
  permissions,
  toolContext: { ...toolContext, commandTimeoutMs: 20_000 },
});
const watchdog = new Watchdog({
  router,
  intervalMs: 5000,
  stuckMs: 90_000,
  abortMs: 420_000,
  judge,
  reviewCooldownMs: 90_000,
  maxReviews: 2,
  onVerdict: (task, v) => {
    const line = `${task.id} → ${v.verdict}: ${v.reason}${v.note ? ` / ${v.note}` : ""}`;
    verdicts.push(line);
    log(`\n[巡检] ${line}`);
  },
  onStuck: (task, idle) => log(`\n[巡检] ${task.id} ${Math.round(idle / 1000)}s 无进展`),
  onReviewExhausted: (task, n) => log(`\n[巡检] ${task.id} 已复核 ${n} 次，判为仍在推进`),
  onAbort: (task) => log(`\n[巡检] ${task.id} 已中止`),
});
watchdog.start();

// 抓工具事件：连续重试、失败、被拒都记下来
router.setAgentDefaults({
  onToolEvent: (e) => {
    toolEvents.push(e);
    if (e.phase === "error" || e.phase === "denied") {
      log(`  ! ${e.tool} ${e.phase}: ${(e.output ?? "").slice(0, 120)}`);
    }
  },
});

const JOBS = [
  {
    thread: "disk",
    goal:
      "查这台 Mac 的存储与内存现状：用 df -h 看各分区已用/可用，" +
      "用 sysctl -n hw.memsize 和 vm_stat 估算物理内存总量与可用。" +
      "给三行结论：磁盘总量/可用、内存总量/可用、工作区（当前目录）占用。",
  },
  {
    thread: "code",
    goal:
      "统计当前工作区 src 目录的 TypeScript 代码规模：文件数、总行数、平均每文件行数，" +
      "并列出最长的 3 个文件（含行数）。只看 src，不要统计 node_modules 和 dist。",
  },
  {
    thread: "slow",
    goal:
      "先执行 `sleep 20 && echo SLOW_TASK_DONE` 观察后台作业行为（这条命令要跑 20 秒，属于长任务），" +
      "起完继续做别的：统计工作区根目录下 .ts / .md / .json 文件各多少个。" +
      "最后把两件事结果一起汇报，并说明睡眠命令是否正常结束。",
  },
];

log("\n派发任务：");
for (const job of JOBS) {
  router.submit(job.goal, job.thread);
  log(`  ${job.thread}: ${job.goal.slice(0, 50)}…`);
}

const started = Date.now();
const deadline = started + 8 * 60_000;
const mark = { completedAt: {} };

while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 1000));
  const tasks = router.listTasks();
  for (const t of tasks) {
    if (t.status === "done" || t.status === "failed") {
      if (!mark.completedAt[t.threadId]) mark.completedAt[t.threadId] = Date.now();
    }
  }
  const busy = tasks.some((t) => t.status === "running" || t.status === "queued");
  const running = router.jobs.list().filter((j) => j.status === "running");
  const secs = Math.round((Date.now() - started) / 1000);
  process.stdout.write(
    `\r  … ${secs}s  ` +
      tasks.map((t) => `${t.threadId}:${t.status}`).join(" ") +
      `  在跑作业=${running.length} 会话忙=${router.isBusy()}      `,
  );
  if (!busy && running.length === 0 && !router.isBusy()) break;
}

// 留时间给「作业晚于任务收尾」的补投和汇报
const afterAll = Date.now();
while (Date.now() - afterAll < 20_000) {
  await new Promise((r) => setTimeout(r, 500));
  if (!router.isBusy() && router.jobs.list().every((j) => j.status !== "running")) {
    const last = repliesAt.at(-1) ?? 0;
    if (Date.now() - last > 12_000) break;
  }
}
watchdog.stop();

const tasks = router.listTasks();
const jobs = router.jobs.list();

log("\n\n===== 结果 =====");
for (const t of tasks) {
  const dur = Math.round(((mark.completedAt[t.threadId] ?? t.updatedAt) - t.createdAt) / 1000);
  log(`\n[${t.threadId}] ${t.status}  耗时 ${dur}s`);
  const r = (t.result ?? "").replace(/\s+/g, " ").trim();
  log(`  目标: ${t.goal.slice(0, 60)}`);
  log(`  结果: ${r.slice(0, 400) || "（空）"}`);
}

log(`\n作业 ${jobs.length} 个：`);
for (const j of jobs) {
  log(`  ${j.id} ${j.status} owner=${j.owner} consumed=${j.consumed} cmd=${j.command.slice(0, 50)}`);
}

log(`\nRouter 发言 ${replies.length} 条 / 工具事件 ${toolEvents.length} 个 / 审批 ${approvals.length} 次`);
const failed = toolEvents.filter((e) => e.phase === "error" || e.phase === "denied");
log(`工具失败或被拒 ${failed.length} 个`);
log(`Router 报错 ${routerErrors.length} 条${routerErrors.length ? "：" + routerErrors.join(" | ") : ""}`);
log(`巡检判决 ${verdicts.length} 条`);

const empty = tasks.filter((t) => !(t.result ?? "").trim());
const allText = replies.join("\n") + "\n" + tasks.map((t) => t.result ?? "").join("\n");
log(
  `\n覆盖检查：磁盘=${/磁盘|df -h|可用/i.test(allText)} 代码规模=${
    /行|文件数|\.ts/i.test(allText)
  } 长命令=${/SLOW_TASK_DONE/i.test(allText)}`,
);
log(`空结果任务 ${empty.length} 个${empty.length ? "：" + empty.map((t) => t.threadId).join(",") : ""}`);

fs.writeFileSync(path.join(BASE, "probe-report.log"), LOG.join("\n"), "utf8");
router.jobs.dispose();
process.exit(0);
