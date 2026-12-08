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
  type LLM,
  type ChatMessage,
} from "./index.js";

/** 无 API key 时的降级实现，保证 `pnpm start` 总能跑通 */
class MockLLM implements LLM {
  async complete(_messages: ChatMessage[]): Promise<string> {
    return "DONE mock-task 已完成（未配置 DEEPSEEK_API_KEY，走模拟模型）";
  }
}

async function main() {
  const apiKey = process.env.DEEPSEEK_API_KEY;

  let llm: LLM;
  if (apiKey) {
    llm = new DeepSeekLLM({
      apiKey,
      baseUrl: process.env.DEEPSEEK_BASE_URL,
      model: process.env.DEEPSEEK_MODEL,
    });
    console.log(
      `→ 使用真实模型 ${process.env.DEEPSEEK_MODEL ?? "deepseek-chat"} @ ${process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1"}`,
    );
  } else {
    llm = new MockLLM();
    console.log("！未找到 DEEPSEEK_API_KEY，降级为模拟模型（pnpm demo:real / pnpm start 仍可跑通）");
  }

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
