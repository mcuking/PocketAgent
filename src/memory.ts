/**
 * 记忆层
 *
 * 对应 Super-agent 的「长短期工作记忆」。Super-agent 的定义核心是
 * "打破 Agent 与单次手动会话的绑定、跨会话保持上下文"，所以：
 *  - LongTermMemory：跨会话稳定事实（用户偏好、身份、项目约定），持久化；
 *  - WorkingMemory：一个 thread 进行中的临时上下文，随会话结束收敛/清理。
 */

import fs from "node:fs";
import path from "node:path";

export interface MemoryItem {
  /** 所属命名空间（如 "user" 存用户偏好，"project" 存项目约定） */
  ns: string;
  key: string;
  value: unknown;
  updatedAt: number;
}

/** 长期记忆：稳定、可复用、跨会话成立 */
export interface LongTermMemory {
  get(ns: string, key: string): Promise<unknown | undefined>;
  set(ns: string, key: string, value: unknown): Promise<void>;
  all(ns: string): Promise<MemoryItem[]>;
}

/** 短期工作记忆：一个会话（thread）进行中的临时状态 */
export interface WorkingMemory {
  get(threadId: string, key: string): unknown | undefined;
  set(threadId: string, key: string, value: unknown): void;
  /** 会话收敛时清理（任务都 done/failed 后由 Router 触发） */
  clearThread(threadId: string): void;
}

/** 内存实现（最小可跑闭环）。生产可换成 SQLite/向量库。 */
export class InMemoryLongTerm implements LongTermMemory {
  private store = new Map<string, Map<string, MemoryItem>>();

  async get(ns: string, key: string): Promise<unknown | undefined> {
    return this.store.get(ns)?.get(key)?.value;
  }

  async set(ns: string, key: string, value: unknown): Promise<void> {
    if (!this.store.has(ns)) this.store.set(ns, new Map());
    this.store.get(ns)!.set(key, { ns, key, value, updatedAt: Date.now() });
  }

  async all(ns: string): Promise<MemoryItem[]> {
    const map = this.store.get(ns);
    return map ? [...map.values()] : [];
  }
}

export class InMemoryWorking implements WorkingMemory {
  private store = new Map<string, Map<string, unknown>>();

  get(threadId: string, key: string): unknown | undefined {
    return this.store.get(threadId)?.get(key);
  }

  set(threadId: string, key: string, value: unknown): void {
    if (!this.store.has(threadId)) this.store.set(threadId, new Map());
    this.store.get(threadId)!.set(key, value);
  }

  clearThread(threadId: string): void {
    this.store.delete(threadId);
  }
}

/** 文件实现：一个命名空间一个 JSON 文件，启动即加载，重启不失忆。 */
export class FileLongTerm implements LongTermMemory {
  constructor(private dir: string) {}

  private file(ns: string): string {
    return path.join(this.dir, `${ns.replace(/[^\w.-]/g, "_")}.json`);
  }

  private read(ns: string): Map<string, MemoryItem> {
    const map = new Map<string, MemoryItem>();
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(ns), "utf8")) as MemoryItem[];
      for (const item of raw) map.set(item.key, item);
    } catch {
      // 文件不存在或损坏时从空开始，不让记忆层拖垮启动
    }
    return map;
  }

  private write(ns: string, map: Map<string, MemoryItem>): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file(ns), JSON.stringify([...map.values()], null, 2) + "\n", "utf8");
  }

  async get(ns: string, key: string): Promise<unknown | undefined> {
    return this.read(ns).get(key)?.value;
  }

  async set(ns: string, key: string, value: unknown): Promise<void> {
    const map = this.read(ns);
    map.set(key, { ns, key, value, updatedAt: Date.now() });
    this.write(ns, map);
  }

  async all(ns: string): Promise<MemoryItem[]> {
    return [...this.read(ns).values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }
}
