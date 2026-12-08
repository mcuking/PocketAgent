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
