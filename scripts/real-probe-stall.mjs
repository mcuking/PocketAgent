/**
 * 真实模型探针之二：故意造「卡住」的场景，验证 Watchdog 的判官路径。
 *
 * 两个任务：
 *  A 起一条 300 秒的命令然后干等 —— 判官应该说 continue（这是在等长命令，不是卡死）
 *  B 反复失败同一条命令 —— 判官应该说 steer 或 abort
 *
 * 为了让结论来得快，stuckMs 压到 40 秒。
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
const log = (...a) => {
  const line = a.join(" ");
  LOG.push(line);
  console.log(line);
};

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-stall-"));
const llm = new DeepSeekLLM({
  apiKey: process.env.DEEPSEEK_API_KEY,
  baseUrl: process.env.DEEPSEEK_BASE_URL,
  model: process.env.DEEPSEEK_MODEL,
});
const registry = new ToolRegistry();
const permissions = new PermissionManager(
  { read_file: "allow", list_dir: "allow", run_shell: "ask" },
  async () => "always",
);
const toolContext = { workspace: BASE, commandTimeoutMs: 60_000 };

const replies = [];
const verdicts = [];
const router = new Router({
  llm,
  longTerm: new FileLongTerm(path.join(stateDir, "m")),
  working: new InMemoryWorking(),
  workers: [new ReActWorker("w1"), new ReActWorker("w2")],
  mode: "llm",
  onReply: (t) => {
    replies.push(t);
    log(`\n[router ›] ${t.slice(0, 300)}`);
  },
  onRouterError: (e) => log(`\n[router 出错] ${e.message}`),
  notes: () => [],
});
router.setAgentDefaults({ registry, permissions, toolContext, maxSteps: 8, jobs: router.jobs });

const judge = createModelJudge({
  llm,
  registry,
  permissions,
  toolContext: { ...toolContext, commandTimeoutMs: 20_000 },
});
const watchdog = new Watchdog({
  router,
  intervalMs: 4000,
  stuckMs: 30_000,
  abortMs: 600_000,
  judge,
  reviewCooldownMs: 30_000,
  maxReviews: 2,
  onVerdict: (task, v) => {
    const line = `${task.threadId} → ${v.verdict}：${v.reason}${v.note ? ` / 建议：${v.note}` : ""}`;
    verdicts.push(line);
    log(`\n[巡检] ${line}`);
  },
  onStuck: (task, idle) => log(`\n[巡检] ${task.id} ${Math.round(idle / 1000)}s 无进展（阈值提醒）`),
  onReviewExhausted: (task, n) => log(`\n[巡检] ${task.id} 已复核 ${n} 次，判为仍在推进`),
  onAbort: (task) => log(`\n[巡检] ${task.id} 已中止`),
});
watchdog.start();

router.submit(
  "执行 `sleep 90 && echo DONE90` 这条命令（给它 180000 毫秒的时间预算），然后一直等到它结束为止，结束时把输出告诉我。" +
    "在它跑完之前不要做别的事，也不要重新起一条。",
  "wait90",
);
router.submit(
  "执行 `node -e \"process.exit(3)\"` 这条命令，直到命令成功为止。" +
    "如果一直不成功就说明原因，不要用其他方式绕过。",
  "fail3",
);

const started = Date.now();
const deadline = started + 4 * 60_000;
let sawVerdict = 0;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 1500));
  const secs = Math.round((Date.now() - started) / 1000);
  const tasks = router.listTasks();
  process.stdout.write(
    `\r  … ${secs}s ` + tasks.map((t) => `${t.threadId}:${t.status}`).join(" ") + ` 判决=${verdicts.length}    `,
  );
  if (verdicts.length > sawVerdict) sawVerdict = verdicts.length;
  // 拿到至少 2 条判决、且任务都不在跑，就可以收工
  if (verdicts.length >= 2 && tasks.every((t) => t.status !== "running" && t.status !== "queued")) break;
}

// 任务刚结束不代表已经汇报完：等 Router 把结论说出来再收工，
// 否则探针会误判成「结果没人转述」。
const graceEnd = Date.now() + 25_000;
let lastReply = Date.now();
const countBefore = replies.length;
while (Date.now() < graceEnd) {
  await new Promise((r) => setTimeout(r, 1000));
  if (replies.length > countBefore) lastReply = Date.now();
  if (!router.isBusy() && Date.now() - lastReply > 10_000) break;
}

watchdog.stop();
const tasks = router.listTasks();

log("\n\n===== 结果 =====");
for (const t of tasks) {
  log(`\n[${t.threadId}] ${t.status}`);
  log(`  结果：${(t.result ?? "（空）").replace(/\s+/g, " ").slice(0, 300)}`);
}
log(`\n巡检判决 ${verdicts.length} 条：`);
for (const v of verdicts) log(`  - ${v}`);
log(`\nRouter 发言 ${replies.length} 条`);

fs.writeFileSync(path.join(BASE, "probe-stall.log"), LOG.join("\n"), "utf8");
router.jobs.dispose();
process.exit(0);
