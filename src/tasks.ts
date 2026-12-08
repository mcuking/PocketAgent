/**
 * 任务快照 —— 「持久在线」的最小实现
 *
 * 进程被杀掉时，正在跑的任务就断了。下次启动如果什么都不说，用户只会觉得
 * 「刚才让它做的事消失了」。所以每次任务状态变化都落一份快照，启动时把
 * 上次没来得及完成的任务标成 `interrupted`，让用户决定是否重跑。
 *
 * 只存恢复所需的最小字段，不存对话全文（历史另有 sessions/）。
 */

import fs from "node:fs";
import path from "node:path";
import type { Task, TaskStatus } from "./types.js";

/** 落盘的任务形态：去掉 workerId 这类只在本次进程内有意义的字段 */
interface TaskRecord {
  id: string;
  threadId: string;
  goal: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  result?: string;
  groupId?: string;
  goalIndex?: number;
}

export interface TaskStore {
  /** 覆盖保存当前全部未完成任务 */
  save(tasks: Task[]): void;
  /** 读取上次残留的任务（已标记为 interrupted） */
  loadInterrupted(): Task[];
  clear(): void;
}

function toRecord(t: Task): TaskRecord {
  return {
    id: t.id,
    threadId: t.threadId,
    goal: t.goal,
    status: t.status,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    result: t.result,
    groupId: t.groupId,
    goalIndex: t.goalIndex,
  };
}

export class FileTaskStore implements TaskStore {
  constructor(private file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  save(tasks: Task[]): void {
    try {
      // 只留活着的任务：完成/失败的不需要恢复；中断未处理的要保留，
      // 否则用户没点 /retry 就退出，这份待办就丢了
      const alive = tasks
        .filter((t) => t.status === "queued" || t.status === "running" || t.status === "interrupted")
        .map(toRecord);
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(alive, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.file);
    } catch {
      // 快照写不进去不影响正常运行
    }
  }

  loadInterrupted(): Task[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as TaskRecord[];
      if (!Array.isArray(raw)) return [];
      return raw.map((r) => ({
        ...r,
        // 上次进程里的 running/queued 一律视为中断
        status: "interrupted" as TaskStatus,
      }));
    } catch {
      return [];
    }
  }

  clear(): void {
    try {
      fs.unlinkSync(this.file);
    } catch {
      // 本来就不存在
    }
  }
}

/**
 * 状态后端上的任务快照（存算分离的第一块）
 *
 * 与 `FileTaskStore` 的区别只有一处：快照不写在本地磁盘，而写在 `StateBackend` 上。
 * 于是"这台机器在跑"与"任务记录在哪儿"解耦了——换一台机器起来，读到的仍是同一份。
 *
 * 接口保持同步，是因为调用方（`Router`）在状态变化时顺手存一下，不该为此变成异步。
 * 所以这里做写回（write-behind）：`save()` 只更新内存快照并排一次刷写，
 * 真正落远端在后台完成。崩在刷写前的代价是丢一次快照，与本地文件后端写失败同量级。
 */
export class StateTaskStore implements TaskStore {
  private latest: TaskRecord[] = [];
  private hydrating?: Promise<void>;
  private flushing?: Promise<void>;
  private dirty = false;

  constructor(
    private readonly backend: {
      get(key: string): Promise<string | undefined>;
      put(key: string, value: string): Promise<void>;
      delete(key: string): Promise<void>;
    },
    private readonly key = "tasks/snapshot.json",
  ) {}

  /** 启动时先读远端快照。必须在 Router 构造前 await 完，否则看不到上次的活 */
  hydrate(): Promise<void> {
    this.hydrating ??= (async () => {
      try {
        const raw = await this.backend.get(this.key);
        if (!raw) return;
        const parsed = JSON.parse(raw) as TaskRecord[];
        if (Array.isArray(parsed)) this.latest = parsed;
      } catch {
        // 远端读不到就当没有：起不来比少几条待办更糟
      }
    })();
    return this.hydrating;
  }

  save(tasks: Task[]): void {
    this.latest = tasks
      .filter((t) => t.status === "queued" || t.status === "running" || t.status === "interrupted")
      .map(toRecord);
    this.dirty = true;
    void this.flush();
  }

  loadInterrupted(): Task[] {
    return this.latest.map((r) => ({
      ...r,
      status: "interrupted" as TaskStatus,
    }));
  }

  clear(): void {
    this.latest = [];
    this.dirty = false;
    void this.backend.delete(this.key).catch(() => {});
  }

  /** 把排队的刷写跑完。退出前调一次，别把最后一次快照留在内存里 */
  async flush(): Promise<void> {
    if (!this.dirty) return this.flushing ?? Promise.resolve();
    this.dirty = false;
    const payload = JSON.stringify(this.latest, null, 2) + "\n";
    this.flushing = this.backend.put(this.key, payload).catch(() => {
      // 写不进去不影响正在跑的任务；下一条状态变化会再试
    });
    return this.flushing;
  }
}
