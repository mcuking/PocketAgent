/**
 * 文件变化监听 —— 「主动性」的第二个入口
 *
 * 定时提醒解决「到点做事」，文件监听解决「等某件事发生」。两件都是用户交代一次、
 * 系统自己盯着，区别只是触发源不同。
 *
 * 刻意只做最小实现：
 *  - 用 `fs.watch`，不轮询（省钱省电）；
 *  - 同一文件的连续事件去抖（编辑器保存一次常触发多次 change）；
 *  - 不做递归监听（深层目录会拖出成百个 watcher），子目录请自己逐个加。
 */

import fs from "node:fs";
import path from "node:path";

export interface WatchItem {
  id: string;
  /** 监听的绝对路径 */
  target: string;
  /** 归属会话，事件发生时回到对应会话 */
  threadId: string;
  /** 去抖窗口（毫秒） */
  debounceMs: number;
}

export interface WatchEvent {
  item: WatchItem;
  /** 变成什么了：修改 / 新增 / 删除 */
  change: "change" | "appear" | "gone";
  at: number;
}

type Fire = (e: WatchEvent) => void;

export class Watcher {
  private items = new Map<string, WatchItem>();
  private handles = new Map<string, fs.FSWatcher>();
  private lastFired = new Map<string, number>();
  private seq = 0;

  /** 开始监听；路径不存在直接报错，避免“监听了但永远不会响” */
  watch(
    target: string,
    threadId: string,
    fire: Fire,
    opts: { debounceMs?: number } = {},
  ): { ok: true; item: WatchItem } | { ok: false; error: string } {
    const abs = path.resolve(target);
    if (!fs.existsSync(abs)) return { ok: false, error: `路径不存在：${abs}` };
    if (this.list().some((i) => i.target === abs)) {
      return { ok: false, error: `已经在监听 ${abs}` };
    }

    const item: WatchItem = {
      id: `wt_${++this.seq}`,
      target: abs,
      threadId,
      debounceMs: opts.debounceMs ?? 400,
    };

    try {
      const isDir = fs.statSync(abs).isDirectory();
      const watcher = fs.watch(abs, { persistent: false }, (eventType, filename) => {
        const now = Date.now();
        const key = `${item.id}:${filename ?? ""}`;
        const prev = this.lastFired.get(key) ?? 0;
        if (now - prev < item.debounceMs) return;
        this.lastFired.set(key, now);

        let change: WatchEvent["change"] = "change";
        const changedPath = isDir && filename ? path.join(abs, String(filename)) : abs;
        if (!fs.existsSync(changedPath)) change = "gone";
        else if (eventType === "rename") change = "appear";

        fire({ item, change, at: now });
      });
      watcher.on("error", () => this.unwatch(item.id));
      watcher.unref?.();
      this.handles.set(item.id, watcher);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    this.items.set(item.id, item);
    return { ok: true, item };
  }

  unwatch(id: string): WatchItem | null {
    const item = this.items.get(id);
    if (!item) return null;
    this.handles.get(id)?.close();
    this.handles.delete(id);
    this.items.delete(id);
    return item;
  }

  unwatchByIndex(index: number): WatchItem | null {
    const target = this.list()[index - 1];
    return target ? this.unwatch(target.id) : null;
  }

  list(): WatchItem[] {
    return [...this.items.values()].sort((a, b) => a.target.localeCompare(b.target));
  }

  clear(): void {
    for (const h of this.handles.values()) h.close();
    this.handles.clear();
    this.items.clear();
  }
}
