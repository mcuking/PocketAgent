import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Watcher, type WatchEvent } from "../src/watcher.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pa-watch-"));
}

function tick(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("文件监听", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it("路径不存在时明确失败，而不是静默监听", () => {
    const w = new Watcher();
    const r = w.watch("/definitely/not/here", "default", () => {});
    expect(r.ok).toBe(false);
    expect(w.list()).toHaveLength(0);
  });

  it("重复监听同一路径被拒绝", () => {
    const dir = tmpDir();
    dirs.push(dir);
    const file = path.join(dir, "a.txt");
    fs.writeFileSync(file, "1");

    const w = new Watcher();
    expect(w.watch(file, "default", () => {}).ok).toBe(true);
    const again = w.watch(file, "default", () => {});
    expect(again.ok).toBe(false);
    w.clear();
  });

  it("文件被修改时触发，且去抖不重复刷屏", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const file = path.join(dir, "b.txt");
    fs.writeFileSync(file, "1");

    const events: WatchEvent[] = [];
    const w = new Watcher();
    const r = w.watch(file, "t1", (e) => events.push(e), { debounceMs: 300 });
    expect(r.ok).toBe(true);

    fs.writeFileSync(file, "2");
    await tick(150);
    fs.writeFileSync(file, "3");
    await tick(600);

    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.length).toBeLessThanOrEqual(2);
    expect(events[0].item.threadId).toBe("t1");
    w.clear();
  });

  it("可按序号取消", () => {
    const dir = tmpDir();
    dirs.push(dir);
    const w = new Watcher();
    w.watch(path.join(dir), "default", () => {});
    expect(w.list()).toHaveLength(1);
    expect(w.unwatchByIndex(1)?.target).toBe(path.resolve(dir));
    expect(w.list()).toHaveLength(0);
    expect(w.unwatchByIndex(3)).toBeNull();
  });
});
