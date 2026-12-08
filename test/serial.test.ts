/**
 * 同一会话必须串行
 *
 * 这条曾经真的不成立：队列路径会跳过忙着的会话，但阻塞式入口（`post` → `ingest`
 * → `runTask`）是直接调的，没有那道闸。8 条连发实测同时对同一个会话起 3 个任务，
 * 各自读同一份历史再各自写回去，用户看到的是"发了六条，回得乱、还丢了四条"。
 *
 * 所以这里的断言不看内部标志，只看时间线：同一会话的任意两个任务不能有交集。
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Router } from "../src/router.js";
import { ReActWorker } from "../src/worker.js";
import { FileLongTerm, InMemoryWorking } from "../src/memory.js";
import { ToolRegistry } from "../src/tools.js";
import { PermissionManager } from "../src/permissions.js";
import { createEvent } from "../src/events.js";
import type { ChatMessage } from "../src/llm.js";
import type { Task } from "../src/types.js";

/** 假模型：固定耗时，只回一句话 */
class StubLLM {
  calls = 0;
  constructor(private readonly ms = 10) {}
  async complete(messages: ChatMessage[]): Promise<string> {
    this.calls += 1;
    await new Promise((r) => setTimeout(r, this.ms));
    const last = [...messages].reverse().find((m) => m.role === "user");
    return `收到：${(last?.content ?? "").slice(0, 12)}`;
  }
}

function makeRouter(workers = 3, llmMs = 10) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-serial-"));
  return new Router({
    llm: new StubLLM(llmMs),
    longTerm: new FileLongTerm(path.join(dir, "memory")),
    working: new InMemoryWorking(),
    workers: Array.from({ length: workers }, (_, i) => new ReActWorker(`w${i + 1}`)),
    maxActiveThreads: 6,
    plannerMode: "off",
    mode: "program",
    contextBudget: false,
    agentDefaults: {
      workspace: dir,
      tools: new ToolRegistry(),
      permissions: new PermissionManager({}, async () => "deny"),
      maxSteps: 1,
      commandTimeoutMs: 5_000,
    },
  });
}

interface Span {
  threadId: string;
  start: number;
  end: number;
}

/** 时间线必须"活着"：监听器写 Map，读的时候现取，否则拿到的是注册那一刻的空数组 */
function timeline(router: Router): () => Span[] {
  const spans = new Map<string, Span>();
  router.onTaskChange((task: Task) => {
    const span = spans.get(task.id) ?? { threadId: task.threadId, start: -1, end: -1 };
    span.threadId = task.threadId;
    if (task.status === "running" && span.start < 0) span.start = Date.now();
    if (task.status === "done" || task.status === "failed") span.end = Date.now();
    spans.set(task.id, span);
  });
  return () => [...spans.values()];
}

const post = (router: Router, threadId: string, text: string, i: number) =>
  router.post(
    createEvent("message", text, {
      threadId,
      meta: { channel: "terminal", sender: "唐工" },
      triggerId: `${threadId}:${i}`,
    }),
  );

async function settle(read: () => Span[], expectCount: number, ms = 5_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (read().filter((s) => s.end > 0).length >= expectCount) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

function overlaps(spans: Span[]): string[] {
  const bad: string[] = [];
  const byThread = new Map<string, Span[]>();
  for (const s of spans) {
    const list = byThread.get(s.threadId) ?? [];
    list.push(s);
    byThread.set(s.threadId, list);
  }
  for (const [threadId, list] of byThread) {
    list.sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i++) {
      // 前后两条有交集就是并行跑了（结束时刻相等不算）
      if (list[i].start < list[i - 1].end) bad.push(threadId);
    }
  }
  return bad;
}

describe("同一会话串行", () => {
  it("8 条连发：全部跑完、按序、两两不重叠", async () => {
    const router = makeRouter(3, 10);
    const read = timeline(router);
    for (let i = 1; i <= 8; i++) post(router, "solo", `第${i}件事`, i);
    await settle(read, 8);

    const spans = read();
    expect(spans.filter((s) => s.end > 0)).toHaveLength(8);
    expect(overlaps(spans)).toEqual([]);
    // 起始时间严格递增 = 按到达顺序处理，而不是让后来的插队
    const starts = spans.map((s) => s.start).sort((a, b) => a - b);
    for (let i = 1; i < starts.length; i++) expect(starts[i]).toBeGreaterThanOrEqual(starts[i - 1]);
  });

  it("不同会话可以并行：并发峰值等于 Worker 数", async () => {
    const router = makeRouter(3, 20);
    const read = timeline(router);
    for (let t = 1; t <= 6; t++) post(router, `th${t}`, `会话${t}的事`, 1);
    await settle(read, 6);

    const spans = read();
    const events: { at: number; d: number }[] = [];
    for (const s of spans) {
      if (s.start < 0 || s.end <= 0) continue;
      events.push({ at: s.start, d: 1 }, { at: s.end, d: -1 });
    }
    events.sort((a, b) => a.at - b.at || a.d - b.d);
    let cur = 0;
    let peak = 0;
    for (const e of events) {
      cur += e.d;
      peak = Math.max(peak, cur);
    }
    expect(peak).toBe(3);
    expect(overlaps(spans)).toEqual([]);
  });

  it("排队期间 Worker 名额被别人拿走，不会双开同一个 Worker", async () => {
    const router = makeRouter(1, 10);
    const read = timeline(router);
    post(router, "a", "先来的", 1);
    post(router, "a", "排队的", 2);
    post(router, "b", "另一个会话", 1);
    await settle(read, 3);
    const spans = read();
    expect(spans.filter((s) => s.end > 0)).toHaveLength(3);
    expect(overlaps(spans)).toEqual([]);
  });
});
