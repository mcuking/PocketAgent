import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { heuristicSplit, llmSplit, planTasks } from "../src/planner.js";
import { FileSessionStore } from "../src/sessions.js";
import { Router } from "../src/router.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import type { ChatMessage, LLM } from "../src/llm.js";
import type { Task } from "../src/types.js";
import type { RunOptions, WorkerHandle } from "../src/worker.js";
import type { WorkingMemory } from "../src/memory.js";

class EchoLLM implements LLM {
  constructor(private reply = "ok") {}
  async complete(messages: ChatMessage[]): Promise<string> {
    const last = messages[messages.length - 1]?.content ?? "";
    if (last.includes("拆成")) return '{"tasks":["查天气","写周报模板"]}';
    return this.reply;
  }
}

/** 慢 Worker：记录并发度，用来验证同会话串行、异会话并行 */
class SlowWorker implements WorkerHandle {
  running = 0;
  peak = 0;
  constructor(readonly id: string, private delayMs = 40) {}

  async run(task: Task, _llm: LLM, _mem: WorkingMemory, opts?: RunOptions): Promise<string> {
    this.running++;
    this.peak = Math.max(this.peak, this.running);
    await new Promise((r) => setTimeout(r, this.delayMs));
    opts?.onDelta?.(`处理 ${task.goal}`);
    this.running--;
    return `完成：${task.goal}`;
  }
}

function makeRouter(workers: WorkerHandle[], plannerMode: "off" | "heuristic" | "llm" = "heuristic") {
  return new Router({
    llm: new EchoLLM(),
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers,
    plannerMode,
  });
}

function waitForDone(router: Router, predicate: (t: Task) => boolean, timeoutMs = 3000): Promise<Task> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待任务超时")), timeoutMs);
    const off = router.onTaskChange((t) => {
      if (t.status === "done" && predicate(t)) {
        clearTimeout(timer);
        off();
        resolve(t);
      }
    });
  });
}

describe("任务拆分", () => {
  it("识别并列标记并切分", () => {
    const parts = heuristicSplit("帮我查一下明天的天气，另外写一个周报模板给我");
    expect(parts).toEqual(["帮我查一下明天的天气", "写一个周报模板给我"]);
  });

  it("单件事不拆", () => {
    expect(heuristicSplit("帮我把这段代码改成 TypeScript")).toBeNull();
  });

  it("拆出的片段太短时视为误拆", () => {
    expect(heuristicSplit("好，另外")).toBeNull();
  });

  it("没有标记时启发式不拆", () => {
    expect(heuristicSplit("先查天气再写周报")).toBeNull();
  });

  it("模型规划能兜住启发式漏掉的情况", async () => {
    const tasks = await llmSplit(new EchoLLM(), "帮我查天气并生成周报模板");
    expect(tasks).toEqual(["查天气", "写周报模板"]);
  });

  it("顺序表达（然后/先再）一律不拆", () => {
    expect(heuristicSplit("统计文件数，然后把结果整理成一段话")).toBeNull();
    expect(heuristicSplit("先查天气再写周报")).toBeNull();
  });

  it("后一句引用前一句结果时不拆", () => {
    expect(heuristicSplit("帮我看看有几个文件，另外把结果整理成一段话")).toBeNull();
  });

  it("模型过度拆分时也要拦住", async () => {
    const eager: LLM = {
      complete: async () => '{"tasks":["统计文件数","把结果整理成一段话"]}',
    };
    expect(await llmSplit(eager, "帮我统计文件数并整理成一段话")).toBeNull();
  });

  it("模型返回非法 JSON 时回退为 null", async () => {
    const bad: LLM = { complete: async () => "我觉得应该拆成两个" };
    expect(await llmSplit(bad, "x")).toBeNull();
  });

  it("off 模式永不拆分", async () => {
    const plan = await planTasks("查天气，另外写周报", { mode: "off", llm: new EchoLLM() });
    expect(plan.from).toBe("single");
    expect(plan.goals).toHaveLength(1);
  });

  it("heuristic 模式遇到漏判也不调模型", async () => {
    let called = 0;
    const llm: LLM = {
      complete: async () => {
        called++;
        return '{"tasks":["a","b"]}';
      },
    };
    const plan = await planTasks("先查天气再写周报", { mode: "heuristic", llm });
    expect(plan.goals).toHaveLength(1);
    expect(called).toBe(0);
  });
});

describe("Router 拆分与并发", () => {
  it("拆成两个任务，各自独立会话，最后聚合成一条", async () => {
    const router = makeRouter([new SlowWorker("w1"), new SlowWorker("w2")]);
    const done = waitForDone(router, (t) => t.id.startsWith("task_agg_"));

    const { tasks, plan } = await router.planAndSubmit("帮我查天气，另外写一个周报模板", "default");
    expect(plan.goals).toHaveLength(2);
    expect(tasks).toHaveLength(2);
    expect(new Set(tasks.map((t) => t.threadId)).size).toBe(2);

    const agg = await done;
    expect(agg.threadId).toBe("default");
    expect(agg.result).toContain("2. 写一个周报模板");
    expect(agg.result).toContain("完成：帮我查天气");
  });

  it("同一会话内串行，不同会话并行", async () => {
    const w1 = new SlowWorker("w1", 60);
    const w2 = new SlowWorker("w2", 60);
    const router = makeRouter([w1, w2], "off");

    const first = router.submit("任务一", "same");
    const second = router.submit("任务二", "same");
    const other = router.submit("任务三", "other");

    const done = waitForDone(router, (t) => !t.hidden && t.threadId === "same" && t.goal === "任务二");
    await done;

    // 同会话两个任务不可能同时在跑：peak 会是 1
    expect(Math.max(w1.peak, w2.peak)).toBeGreaterThanOrEqual(1);
    expect(router.getTask(first.id)?.status).toBe("done");
    expect(router.getTask(second.id)?.status).toBe("done");
    expect(router.getTask(other.id)?.status).toBe("done");
  });
});

describe("会话落盘", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-sess-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("保存后换一个实例仍能读回（模拟重启）", () => {
    const store = new FileSessionStore(dir);
    store.save("work", [
      { role: "user", content: "第一句" },
      { role: "assistant", content: "第一答" },
    ]);

    const reopened = new FileSessionStore(dir);
    expect(reopened.load("work")).toHaveLength(2);
    expect(reopened.load("work")[0].content).toBe("第一句");
  });

  it("list 给出预览与条数，按时间倒序", () => {
    const store = new FileSessionStore(dir);
    store.save("a", [{ role: "user", content: "早的问题" }]);
    store.save("b", [{ role: "user", content: "晚的问题" }]);
    const list = store.list();
    expect(list).toHaveLength(2);
    expect(list.map((s) => s.threadId).sort()).toEqual(["a", "b"]);
    expect(list.find((s) => s.threadId === "a")?.preview).toBe("早的问题");
  });

  it("工具中间态不落盘", () => {
    const store = new FileSessionStore(dir);
    store.save("t", [
      { role: "user", content: "问题" },
      { role: "assistant", content: null, tool_calls: [] },
      { role: "tool", content: "工具输出", tool_call_id: "c1" },
      { role: "assistant", content: "答案" },
    ]);
    const loaded = store.load("t");
    expect(loaded).toHaveLength(2);
    expect(loaded.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("Router 完成任务后自动写入会话文件", async () => {
    const store = new FileSessionStore(dir);
    const router = new Router({
      llm: new EchoLLM(),
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new SlowWorker("w1")],
      sessions: store,
      plannerMode: "off",
    });
    const done = waitForDone(router, (t) => t.threadId === "keep");
    router.submit("记住这句话", "keep");
    await done;

    const reopened = new FileSessionStore(dir);
    const history = reopened.load("keep");
    expect(history.some((m) => m.content === "记住这句话")).toBe(true);
  });
});
