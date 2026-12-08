/**
 * 投机执行的验收
 *
 * 核心不是"能不能先干"，而是"没被采用的活不许算数"。
 * 所以这里断言的每一处都是：结果停在暂存区、公开任务表里看不到、
 * 采用之后才转正、丢掉之后连任务一起停。
 */

import { describe, it, expect, vi } from "vitest";
import { DRAFT_TTL_MS, DraftStore, renderDraft } from "../src/speculative.js";
import { Router } from "../src/router.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import type { WorkerHandle } from "../src/worker.js";
import type { Task } from "../src/types.js";

const okLLM = {
  async chat() {
    return { content: "好的", toolCalls: [] };
  },
} as never;

function makeRouter(worker: WorkerHandle, replies: string[] = []) {
  return new Router({
    llm: okLLM,
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers: [worker],
    mode: "llm",
    onReply: (t: string) => replies.push(t),
  });
}

const tick = () => new Promise((r) => setTimeout(r, 120));

describe("草稿区：没确认的结果不算数", () => {
  it("结果就绪后进暂存，任务表里看不见", async () => {
    const worker: WorkerHandle = { id: "w1", run: async () => "查到了：昨天 5xx 共 12 次" };
    const router = makeRouter(worker);
    const { draft } = router.speculate("查昨天 5xx 的日志", "t1", ["alert"]);
    await tick();

    const staged = router.drafts.get(draft.id)!;
    expect(staged.status).toBe("ready");
    expect(staged.result).toContain("12 次");
    // 关键：没有混进用户可见的任务表
    expect(router.listTasks().filter((t) => !t.hidden).some((t) => t.id === draft.taskId)).toBe(false);
    router.jobs.dispose();
  });

  it("采用才转正：从这一刻起它是一件真发生过的事", async () => {
    const worker: WorkerHandle = { id: "w1", run: async () => "结果 A" };
    const router = makeRouter(worker);
    const { draft } = router.speculate("做点事", "t1", ["alert"]);
    await tick();

    const r = router.adoptDraft(draft.id);
    expect(r.ok).toBe(true);
    const task = router.getTask(draft.taskId)!;
    expect(task.hidden).toBe(false);
    expect(task.speculative).toBe(false);
    expect(router.listTasks().some((t) => t.id === draft.taskId)).toBe(true);
    router.jobs.dispose();
  });

  it("丢掉：草稿消失，还在跑的连任务一起停", async () => {
    let release: (v: string) => void = () => {};
    // 真 Worker 会看 signal；这里也一样，否则"停下"只停在纸面上
    const worker: WorkerHandle = {
      id: "w1",
      run: (_t: Task, _l: never, _w: never, opts: { signal?: AbortSignal }) =>
        new Promise<string>((res, rej) => {
          release = res;
          opts.signal?.addEventListener("abort", () => rej(new Error("已中止")));
        }),
    };
    const router = makeRouter(worker);
    const { draft } = router.speculate("慢慢跑", "t1", ["alert"]);
    await tick();
    expect(router.drafts.get(draft.id)?.status).toBe("running");

    const r = router.dropDraft(draft.id);
    expect(r.ok).toBe(true);
    expect(router.drafts.get(draft.id)).toBeUndefined();
    await tick();
    expect(router.getTask(draft.taskId)?.status).not.toBe("running");
    release("晚了");
    router.jobs.dispose();
  });

  it("还在跑的时候不能采用，并说清是「等它出来」而不是「没这份草稿」", async () => {
    const worker: WorkerHandle = {
      id: "w1",
      run: (_t: Task, _l: never, _w: never, opts: { signal?: AbortSignal }) =>
        new Promise<string>((_res, rej) => {
          opts.signal?.addEventListener("abort", () => rej(new Error("已中止")));
        }),
    };
    const router = makeRouter(worker);
    const { draft } = router.speculate("慢慢跑", "t1", ["alert"]);
    await tick();
    const r = router.adoptDraft(draft.id);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("还在跑");
    router.dropDraft(draft.id);
    router.jobs.dispose();
  });

  it("任务失败：草稿不留空壳", async () => {
    const worker: WorkerHandle = {
      id: "w1",
      run: async () => {
        throw new Error("炸了");
      },
    };
    const router = makeRouter(worker);
    const { draft } = router.speculate("会失败", "t1", ["alert"]);
    await tick();
    expect(router.drafts.get(draft.id)).toBeUndefined();
    router.jobs.dispose();
  });

  it("超期自动丢掉，不会一直挂在那里", () => {
    const store = new DraftStore(10);
    const d = store.open({ threadId: "t", goal: "g", taskId: "task_1" });
    store.ready(d.id, "结果");
    expect(store.expire(Date.now() + 50)).toHaveLength(1);
    expect(store.get(d.id)).toBeUndefined();
    expect(DRAFT_TTL_MS).toBe(2 * 60 * 60_000);
  });

  it("面板一行能看出它在等什么", () => {
    const store = new DraftStore();
    const d = store.open({ threadId: "t", goal: "查日志", taskId: "task_1" });
    store.ready(d.id, "结果");
    expect(renderDraft(store.get(d.id)!)).toContain("等确认");
  });
});
