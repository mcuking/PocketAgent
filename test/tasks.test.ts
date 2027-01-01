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

describe("按任务 id 重跑本进程失败任务", () => {
  function makeRouter(worker: WorkerHandle) {
    return new Router({
      llm: okLLM,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [worker],
      plannerMode: "off",
      maintenanceIntervalMs: 0,
    });
  }

  it("运行期失败的任务可 retry(task.id) 重跑：沿用目标与会话", async () => {
    let attempts = 0;
    class FlakyWorker implements WorkerHandle {
      constructor(readonly id = "w1") {}
      async run(task: Task): Promise<string> {
        attempts++;
        if (attempts === 1) throw new Error("首次必败");
        return `完成：${task.goal}`;
      }
    }
    const router = makeRouter(new FlakyWorker());
    const task = router.submit("先败后成", "default");
    await new Promise((r) => setTimeout(r, 50));
    expect(router.getTask(task.id)?.status).toBe("failed");

    const retried = router.retry(task.id);
    expect(retried).not.toBeNull();
    expect(retried!.id).not.toBe(task.id);
    expect(retried!.goal).toBe("先败后成");
    expect(retried!.threadId).toBe("default");

    await new Promise((r) => setTimeout(r, 50));
    expect(router.getTask(retried!.id)?.status).toBe("done");
    expect(attempts).toBe(2);
    router.dispose();
  });

  it("被人叫停（stoppedByPerson）的任务也可 retry(task.id) 重跑", async () => {
    const router = makeRouter(new HangingWorker());
    const task = router.submit("会被取消", "default");
    await new Promise((r) => setTimeout(r, 20));
    expect(router.abortTask(task.id, "用户手动取消")).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    const after = router.getTask(task.id)!;
    expect(after.status).toBe("failed");
    expect(after.stoppedByPerson).toBe(true);

    const retried = router.retry(task.id);
    expect(retried).not.toBeNull();
    expect(retried!.goal).toBe("会被取消");
    expect(retried!.threadId).toBe("default");
    await new Promise((r) => setTimeout(r, 20));
    expect(["queued", "running"]).toContain(router.getTask(retried!.id)?.status);
    // 新任务是全新记录，不继承旧任务的叫停标记
    expect(router.getTask(retried!.id)?.stoppedByPerson).toBeFalsy();
    // 收尾：取消重跑出来的挂起任务
    router.abortTask(retried!.id, "测试收尾");
    await new Promise((r) => setTimeout(r, 20));
    router.dispose();
  });

  it("done 的任务按 id retry 返回 null；纯数字 target 不会误命中任务表", async () => {
    const router = makeRouter(new DoneWorker());
    const task = router.submit("很快完成", "default");
    await new Promise((r) => setTimeout(r, 30));
    expect(router.getTask(task.id)?.status).toBe("done");
    expect(router.retry(task.id)).toBeNull();
    expect(router.retry("1")).toBeNull();
    router.dispose();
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

describe("任务表有界淘汰（maxFinishedTasks）", () => {
  it("跑完 10 个任务只保留最近 5 个，未采用草稿的关联任务不受淘汰", async () => {
    const router = new Router({
      llm: okLLM,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new DoneWorker()],
      plannerMode: "off",
      maxFinishedTasks: 5,
      // 本用例只验证任务收尾时的顺带淘汰，关掉维护定时器排除干扰
      maintenanceIntervalMs: 0,
    });

    // 先放一份未采用的投机草稿：它的关联任务是 done 但绝不能被淘汰，
    // 否则 adoptDraft 会找不到原任务转正
    const { draft, task: specTask } = router.speculate("先算个数", "spec-thread");
    await new Promise((r) => setTimeout(r, 50));
    expect(router.getTask(specTask.id)?.status).toBe("done");
    expect(router.drafts.get(draft.id)?.status).toBe("ready");

    const tasks: Task[] = [];
    for (let i = 0; i < 10; i++) {
      tasks.push(router.submit(`任务 ${i}`, `thread_${i}`));
      // 单 Worker 串行执行，等这个结束再发下一个，updatedAt 次序稳定
      await new Promise((r) => setTimeout(r, 30));
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const pending = tasks.filter((t) => {
        const cur = router.getTask(t.id);
        return cur && cur.status !== "done" && cur.status !== "failed";
      });
      if (pending.length === 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }

    // 10 个普通任务里只有最近 5 个留在任务表；受保护的隐藏草稿任务另行断言
    const remaining = router.listTasks().filter((t) => !t.hidden);
    expect(remaining).toHaveLength(5);
    expect(new Set(remaining.map((t) => t.id))).toEqual(
      new Set(tasks.slice(5).map((t) => t.id)),
    );
    // 最旧的已被淘汰：任务与留痕一并清掉
    expect(router.getTask(tasks[0].id)).toBeUndefined();
    expect(router.getTrace(tasks[0].id)).toEqual([]);

    // 草稿关联任务受保护：还在任务表里，草稿仍可正常采用转正
    expect(router.getTask(specTask.id)?.status).toBe("done");
    const adopted = router.adoptDraft(draft.id);
    expect(adopted.ok).toBe(true);
    router.dispose();
  });
});
