/**
 * 最小可跑闭环演示。
 *
 * 用一个 mock LLM（不需要真实 DeepSeek key）把 Router → Worker → 记忆 →
 * Watchdog 串起来跑一遍，验证 Super-agent 双层架构真的能派活、并发、收敛。
 */
import { Router, ReActWorker, InMemoryLongTerm, InMemoryWorking, Watchdog, } from "./index.js";
/** Mock LLM：第一轮就 DONE，保证闭环确定性跑通 */
class MockLLM {
    async complete(_messages) {
        return "DONE mock-task 已完成（模拟结果）";
    }
}
async function main() {
    const longTerm = new InMemoryLongTerm();
    const working = new InMemoryWorking();
    // 两个 Worker，模拟并发执行
    const workers = [new ReActWorker("w1"), new ReActWorker("w2")];
    const router = new Router({
        llm: new MockLLM(),
        longTerm,
        working,
        workers,
        maxActiveThreads: 5,
    });
    const watchdog = new Watchdog({ router, intervalMs: 1000 });
    watchdog.start();
    // 一次性投两个不同会话的任务，验证并发
    const t1 = await router.ask("整理今天的待办", "thread_1");
    const t2 = await router.ask("查一下 DeepSeek 最新文档", "thread_2");
    // 等 Worker 跑完
    await new Promise((r) => setTimeout(r, 200));
    console.log("task1:", router.getTask(t1.id)?.status, "=>", router.getTask(t1.id)?.result);
    console.log("task2:", router.getTask(t2.id)?.status, "=>", router.getTask(t2.id)?.result);
    console.log("活跃任务数:", router.listTasks().length);
    watchdog.stop();
}
main().catch((e) => {
    console.error(e);
    process.exit(1);
});
//# sourceMappingURL=demo.js.map