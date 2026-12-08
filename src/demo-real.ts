/**
 * 真实 DeepSeek 闭环演示。
 *
 * 需要三个环境变量（本机 ClawHive 代理即可满足）：
 *   DEEPSEEK_API_KEY   代理 token（CLAWHIVE_APP_PROXY_TOKEN）
 *   DEEPSEEK_BASE_URL  如 http://127.0.0.1:61057/v1
 *   DEEPSEEK_MODEL     DeepSeek-V4-1-Flash
 *
 * 跑法：pnpm build && pnpm demo:real
 */

import {
  Router,
  ReActWorker,
  DeepSeekLLM,
  InMemoryLongTerm,
  InMemoryWorking,
  Watchdog,
} from "./index.js";

async function main() {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    console.error("缺少 DEEPSEEK_API_KEY");
    process.exit(1);
  }

  const llm = new DeepSeekLLM({
    apiKey,
    baseUrl: process.env.DEEPSEEK_BASE_URL,
    model: process.env.DEEPSEEK_MODEL,
  });

  const router = new Router({
    llm,
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers: [new ReActWorker("w1"), new ReActWorker("w2")],
    maxActiveThreads: 5,
  });
  const watchdog = new Watchdog({ router, intervalMs: 5000 });
  watchdog.start();

  console.log("→ 并发投递两个会话的任务…");
  const [t1, t2] = await Promise.all([
    router.ask("用一句话说明什么是事件驱动架构", "thread_a"),
    router.ask("列出三种常见的 Agent 记忆类型，每个一行", "thread_b"),
  ]);

  watchdog.stop();

  for (const t of [t1, t2]) {
    const task = router.getTask(t.id)!;
    console.log(`\n[${task.threadId}] status=${task.status} worker=${task.workerId}`);
    console.log(`  ${task.result}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
