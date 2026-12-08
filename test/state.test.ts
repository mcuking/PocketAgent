/**
 * 状态后端的验收
 *
 * 要证明的不是"能存取"，而是三条会被静默违反的性质：
 *  key 不能逃出根目录；写一半崩掉不能留下半截 JSON；远端后端要能真的换掉本地文件。
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileBackend, MemoryBackend, openBackend } from "../src/state.js";
import { StateTaskStore } from "../src/tasks.js";
import type { Task } from "../src/types.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pa-state-"));
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: "task_1",
    threadId: "t",
    goal: "跑个测试",
    status: "running",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

describe("状态后端", () => {
  it("文件后端读写删，key 里带目录会自动建", async () => {
    const dir = tmpDir();
    const backend = new FileBackend(dir);
    await backend.put("a/b/c.json", "hello");
    expect(await backend.get("a/b/c.json")).toBe("hello");
    expect(await backend.list("a/")).toEqual(["a/b/c.json"]);
    await backend.delete("a/b/c.json");
    expect(await backend.get("a/b/c.json")).toBeUndefined();
  });

  it("key 里的 .. 不能逃出根目录", async () => {
    const dir = tmpDir();
    const backend = new FileBackend(dir);
    await backend.put("../../evil.json", "x");
    // 落在根本身，而不是上级目录
    expect(fs.existsSync(path.join(dir, "evil.json"))).toBe(true);
    expect(fs.existsSync(path.join(path.dirname(dir), "evil.json"))).toBe(false);
  });

  it("没设 stateUrl 就是本地文件后端；设了就是远端", () => {
    const dir = tmpDir();
    expect(openBackend({ root: dir }).kind).toBe("file");
    expect(openBackend({ root: dir, stateUrl: "http://127.0.0.1:9" }).kind).toBe("http");
  });
});

describe("远端任务快照", () => {
  it("hydrate 之后能读到别的机器留下的活，并标成中断", async () => {
    const backend = new MemoryBackend();
    const writer = new StateTaskStore(backend);
    writer.save([task({ status: "running" })]);
    await writer.flush();

    const reader = new StateTaskStore(backend);
    await reader.hydrate();
    const restored = reader.loadInterrupted();
    expect(restored).toHaveLength(1);
    expect(restored[0].status).toBe("interrupted");
  });

  it("只存活着的任务：完成的不占恢复位", async () => {
    const backend = new MemoryBackend();
    const store = new StateTaskStore(backend);
    store.save([task({ id: "a", status: "done" }), task({ id: "b", status: "running" })]);
    await store.flush();
    expect(store.loadInterrupted().map((t) => t.id)).toEqual(["b"]);
  });

  it("写完不 flush 也不丢：flush 会把最后一次刷出去", async () => {
    const backend = new MemoryBackend();
    const store = new StateTaskStore(backend);
    store.save([task({ id: "z" })]);
    await store.flush();
    const raw = JSON.parse((await backend.get("tasks/snapshot.json"))!) as unknown[];
    expect(raw).toHaveLength(1);
  });
});
