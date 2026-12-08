import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileTaskStore } from "../src/tasks.js";
import { Router } from "../src/router.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import type { ChatMessage, LLM } from "../src/llm.js";
import type { Task } from "../src/types.js";
import type { RunOptions, WorkerHandle } from "../src/worker.js";
import type { WorkingMemory } from "../src/memory.js";

const okLLM: LLM = { complete: async () => "ok" };

function fakeTask(over: Partial<Task> = {}): Task {
  return {
    id: "task_x",
    threadId: "default",
    goal: "跑个任务",
    status: "running",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

/** 一直挂着的 Worker，用来验证中止 */
class HangingWorker implements WorkerHandle {
  constructor(readonly id = "w1") {}
  async run(_t: Task, _l: LLM, _m: WorkingMemory, opts?: RunOptions): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 5000);
      opts?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("任务已被中止"));
      });
    });
    return "never";
  }
}

class DoneWorker implements WorkerHandle {
  constructor(readonly id = "w1") {}
  async run(task: Task): Promise<string> {
    return `完成：${task.goal}`;
  }
}

describe("任务快照", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-task-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("只落盘未完成的任务", () => {
    const store = new FileTaskStore(path.join(dir, "tasks.json"));
    store.save([
      fakeTask({ id: "a", status: "running" }),
      fakeTask({ id: "b", status: "queued" }),
      fakeTask({ id: "c", status: "done" }),
      fakeTask({ id: "d", status: "failed" }),
    ]);
    const left = store.loadInterrupted();
    expect(left.map((t) => t.id).sort()).toEqual(["a", "b"]);
  });

  it("重启后读回来一律标记为 interrupted", () => {
    const file = path.join(dir, "tasks.json");
    new FileTaskStore(file).save([fakeTask({ id: "a", status: "running", goal: "看板导出" })]);
    const left = new FileTaskStore(file).loadInterrupted();
    expect(left).toHaveLength(1);
    expect(left[0].status).toBe("interrupted");
    expect(left[0].goal).toBe("看板导出");
  });

  it("文件损坏时返回空数组，不炸启动", () => {
    const file = path.join(dir, "tasks.json");
    fs.writeFileSync(file, "{ 这不是 JSON");
    expect(new FileTaskStore(file).loadInterrupted()).toEqual([]);
  });

  it("全部完成后再存，快照被清空", () => {
    const file = path.join(dir, "tasks.json");
    const store = new FileTaskStore(file);
    store.save([fakeTask({ id: "a", status: "running" })]);
    store.save([fakeTask({ id: "a", status: "done" })]);
    expect(store.loadInterrupted()).toEqual([]);
  });

  it("中断未重跑的任务不会被写没", () => {
    const file = path.join(dir, "tasks.json");
    const store = new FileTaskStore(file);
    store.save([
      fakeTask({ id: "a", status: "interrupted" }),
      fakeTask({ id: "b", status: "done" }),
    ]);
    const left = store.loadInterrupted();
    expect(left.map((t) => t.id)).toEqual(["a"]);
  });
});

describe("中断恢复与中止", () => {
  function makeRouter(worker: WorkerHandle, taskStore?: FileTaskStore) {
    return new Router({
      llm: okLLM,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [worker],
      plannerMode: "off",
      tasks: taskStore,
    });
  }

  it("retry 按序号重跑中断任务，并从列表移除", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-retry-"));
    const file = path.join(dir, "tasks.json");
    new FileTaskStore(file).save([
      { ...fakeTask({ id: "task_1", goal: "整理周报", threadId: "work" }), status: "running" },
    ]);

    const router = makeRouter(new DoneWorker(), new FileTaskStore(file));
    expect(router.listInterrupted()).toHaveLength(1);

    const task = router.retry("1");
    expect(task).not.toBeNull();
    expect(task!.goal).toBe("整理周报");
    expect(task!.threadId).toBe("work");
    expect(router.listInterrupted()).toHaveLength(0);

    await new Promise((r) => setTimeout(r, 30));
    expect(router.getTask(task!.id)?.status).toBe("done");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("retry 传入不存在的序号返回 null", () => {
    const router = makeRouter(new DoneWorker());
    expect(router.retry("9")).toBeNull();
  });

  it("abortTask 让挂着的任务以失败收场", async () => {
    const router = makeRouter(new HangingWorker());
    const task = router.submit("一直等下去", "default");
    await new Promise((r) => setTimeout(r, 20));
    expect(router.getTask(task.id)?.status).toBe("running");

    expect(router.abortTask(task.id, "测试中止")).toBe(true);
    await new Promise((r) => setTimeout(r, 30));

    const after = router.getTask(task.id)!;
    expect(after.status).toBe("failed");
    expect(after.result).toContain("中止");
  });

  it("对已结束的任务 abort 返回 false", async () => {
    const router = makeRouter(new DoneWorker());
    const task = router.submit("很快完成", "default");
    await new Promise((r) => setTimeout(r, 30));
    expect(router.abortTask(task.id)).toBe(false);
  });
});

describe("收尾期的后台命令", () => {
  it("任务结束后命令还在跑：阶段是「收尾」，超期被掐掉并留下原因", async () => {
    let router: Router;
    class JobStarter implements WorkerHandle {
      constructor(readonly id = "w1") {}
      async run(task: Task): Promise<string> {
        router.jobs.start("sleep 30", { owner: task.id, timeoutMs: 60_000 });
        return "主体完成";
      }
    }
    router = new Router({
      llm: okLLM,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new JobStarter()],
      mode: "llm",
      onReply: () => {},
    });
    const task = router.submit("跑个构建", "default");
    await new Promise((r) => setTimeout(r, 80));

    expect(router.getTask(task.id)?.status).toBe("done");
    const view = router.stages().find((x) => x.task.id === task.id);
    expect(view?.view.stage).toBe("background");
    expect(view?.view.label).toBe("收尾");

    const killed = router.reapBackground(0);
    expect(killed).toHaveLength(1);
    const job = router.jobs.get(killed[0])!;
    expect(job.status).toBe("stopped");
    expect(job.output).toContain("收尾期");
    router.jobs.dispose();
  });
});

describe("Watchdog 硬超时", () => {
  it("超过 abortMs 仍无进展就中止任务", async () => {
    const { Watchdog } = await import("../src/watchdog.js");
    const router = new Router({
      llm: okLLM,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new HangingWorker()],
      plannerMode: "off",
    });
    const aborted: string[] = [];
    const wd = new Watchdog({
      router,
      intervalMs: 10,
      stuckMs: 30,
      abortMs: 60,
      onStuck: () => {},
      onAbort: (t) => aborted.push(t.id),
    });

    const task = router.submit("挂住", "default");
    wd.start();
    await new Promise((r) => setTimeout(r, 200));
    wd.stop();

    expect(aborted).toContain(task.id);
    expect(router.getTask(task.id)?.status).toBe("failed");
  });
});
