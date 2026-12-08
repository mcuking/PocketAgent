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

/**
 * 记忆的分层：角色 → 项目 → 全局
 *
 * 一开始大家把所有东西都塞进 `user` 命名空间，很快就撞墙：同一句「用 pnpm 不要用 npm」
 * 在 A 项目成立、在 B 项目就是错的；而「回复用中文」跟项目毫无关系。混在一起，
 * 记忆越长越不敢信。
 *
 * 所以按「越具体越优先」分三层：
 *
 *   项目层  project:<name>   这个仓库的约定（构建命令、目录结构、别碰的文件）
 *   角色层  role:<name>      这个身份的口径（对外回复措辞、审批习惯）
 *   全局层  (原样)           跨项目跨角色都成立的（语言、时区、称呼）
 *
 * 读的时候从近到远找，第一个有值的就是答案——近的覆盖远的，不需要"删除"，
 * 换个项目自然就看不到上一个项目的约定了。写的时候写进最具体的那层：
 * 默认落到项目层，这样它不会悄悄污染所有项目。
 */
export interface MemoryScope {
  /** 角色，如 code-reviewer / assistant */
  role?: string;
  /** 项目，如 pocketagent / web-node */
  project?: string;
}

/** 一个逻辑命名空间在某个作用域下实际对应的存储键，近的在前 */
export function scopedNamespaces(ns: string, scope: MemoryScope = {}): string[] {
  const out: string[] = [];
  if (scope.project) out.push(`project:${scope.project}/${ns}`);
  if (scope.role) out.push(`role:${scope.role}/${ns}`);
  out.push(ns);
  return out;
}

/**
 * 带作用域的记忆视图。`base` 负责真正的存取，这里只决定"写哪一层、读哪几层"。
 *
 * 关键取舍：`set` 只写最具体的一层。写穿三层看着"更保险"，实际会让
 * 「这条约定到底属于谁」永久说不清——以后想改项目层的值，全局层那份还在挡着。
 */
export class ScopedMemory implements LongTermMemory {
  constructor(
    private readonly base: LongTermMemory,
    private readonly scope: MemoryScope = {},
  ) {}

  async get(ns: string, key: string): Promise<unknown | undefined> {
    for (const full of scopedNamespaces(ns, this.scope)) {
      const value = await this.base.get(full, key);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  async set(ns: string, key: string, value: unknown): Promise<void> {
    await this.base.set(scopedNamespaces(ns, this.scope)[0], key, value);
  }

  /** 合并三层：近的覆盖远的（同 key 只留最近那份） */
  async all(ns: string): Promise<MemoryItem[]> {
    const merged = new Map<string, MemoryItem>();
    for (const full of scopedNamespaces(ns, this.scope)) {
      for (const item of await this.base.all(full)) {
        if (!merged.has(item.key)) merged.set(item.key, item);
      }
    }
    return [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }
}

/** 从配置/会话里推出的作用域；都没有时退化成全局，行为与以前一致 */
export function resolveScope(input: {
  role?: string;
  project?: string;
  threadId?: string;
}): MemoryScope {
  const scope: MemoryScope = {};
  if (input.project) scope.project = input.project;
  if (input.role) scope.role = input.role;
  return scope;
}
