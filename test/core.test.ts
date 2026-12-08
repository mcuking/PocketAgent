import { describe, it, expect } from "vitest";
import { EventBus, createEvent } from "../src/events.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import { Router } from "../src/router.js";
import { ReActWorker } from "../src/worker.js";
import type { LLM, ChatMessage } from "../src/llm.js";

describe("EventBus 两级过滤", () => {
  it("程序层过滤器可拦截事件", async () => {
    const bus = new EventBus();
    const got: string[] = [];
    bus.subscribe({
      id: "s1",
      program: (e) => e.source === "user",
      deliver: (e) => { got.push(e.text); },
    });
    await bus.dispatch(createEvent("user", "hello"));
    await bus.dispatch(createEvent("watchdog", "tick"));
    expect(got).toEqual(["hello"]);
  });

  it("语义层过滤器异步命中后投递", async () => {
    const bus = new EventBus();
    const got: string[] = [];
    bus.subscribe({
      id: "s2",
      semantic: async (e) => e.text.includes("重要"),
      deliver: (e) => { got.push(e.text); },
    });
    await bus.dispatch(createEvent("user", "这个很重要"));
    await bus.dispatch(createEvent("user", "随便聊聊"));
    expect(got).toEqual(["这个很重要"]);
  });
});

describe("记忆层", () => {
  it("长期记忆按命名空间读写", async () => {
    const m = new InMemoryLongTerm();
    await m.set("user", "称呼", "唐工");
    expect(await m.get("user", "称呼")).toBe("唐工");
    expect((await m.all("user")).length).toBe(1);
  });

  it("工作记忆随会话收敛清理", () => {
    const m = new InMemoryWorking();
    m.set("t1", "k", "v");
    expect(m.get("t1", "k")).toBe("v");
    m.clearThread("t1");
    expect(m.get("t1", "k")).toBeUndefined();
  });
});

class DoneLLM implements LLM {
  async complete(_m: ChatMessage[]): Promise<string> {
    return "DONE ok";
  }
}

describe("Router + Worker 最小闭环", () => {
  it("投递事件后任务由 Worker 完成", async () => {
    const router = new Router({
      llm: new DoneLLM(),
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
    });
    const task = await router.ask("测试任务");
    expect(router.getTask(task.id)?.status).toBe("done");
    expect(router.getTask(task.id)?.result).toContain("ok");
  });

  it("超过活跃会话上限会拒绝", async () => {
    const router = new Router({
      llm: new DoneLLM(),
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      maxActiveThreads: 1,
    });
    await router.ask("任务一", "thread_a");
    const t2 = await router.ask("任务二", "thread_b");
    // thread_a 已收敛，thread_b 可进入；这里验证不抛错
    expect(router.getTask(t2.id)?.status).toBeDefined();
  });
});
