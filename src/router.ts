/**
 * Router —— 常驻协调中枢（Super-agent 的「统一性」与「统筹性」载体）
 *
 * 职责：
 *  1. 统一承接所有事件（用户/定时/回调）；
 *  2. 事件分发（两级 Filter）到该事件归属的 Thread；
 *  3. 把 Thread 里的意图转成 Task，分派给空闲 Worker 并发执行；
 *  4. 维护长短期记忆、并发上限（人的注意力 ~3-5 个活跃会话）。
 *
 * Router 自身常驻，不绑定任何单次会话。
 */

import { EventBus, createEvent } from "./events.js";
import type { AgentEvent, Task } from "./types.js";
import type { LLM } from "./llm.js";
import type { WorkerHandle } from "./worker.js";
import type { LongTermMemory, WorkingMemory } from "./memory.js";

export interface RouterOptions {
  llm: LLM;
  longTerm: LongTermMemory;
  working: WorkingMemory;
  workers: WorkerHandle[];
  /** 活跃会话上限（默认 5，对应"人只能同时跟进 3~5 个会话"） */
  maxActiveThreads?: number;
}

export class Router {
  readonly eventBus = new EventBus();
  private llm: LLM;
  private longTerm: LongTermMemory;
  private working: WorkingMemory;
  private workers: WorkerHandle[];
  private maxActiveThreads: number;
  private tasks = new Map<string, Task>();
  private threadToTask = new Map<string, string>();
  private workerBusy = new Set<string>();

  constructor(opts: RouterOptions) {
    this.llm = opts.llm;
    this.longTerm = opts.longTerm;
    this.working = opts.working;
    this.workers = opts.workers;
    this.maxActiveThreads = opts.maxActiveThreads ?? 5;
  }

  /** 统一入口：接收一条事件，走分发 → 建任务 → 派 Worker */
  async ingest(event: AgentEvent): Promise<Task> {
    // 程序层快路径：直接命中已有 thread 就追加，否则新建
    const threadId = event.threadId ?? `thread_${Date.now()}`;

    if (this.threadToTask.size >= this.maxActiveThreads && !this.threadToTask.has(threadId)) {
      throw new Error(`活跃会话已达上限 ${this.maxActiveThreads}，请先收敛部分任务`);
    }

    const task: Task = {
      id: `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      threadId,
      goal: event.text,
      status: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.tasks.set(task.id, task);
    this.threadToTask.set(threadId, task.id);

    // 语义层慢路径：让模型判断是否需要拆解（最小闭环先直接透传 goal）
    // 生产可在这里做意图识别/任务拆解。

    await this.dispatchToWorker(task);
    return task;
  }

  private async dispatchToWorker(task: Task): Promise<void> {
    const worker = this.workers.find((w) => !this.workerBusy.has(w.id));
    if (!worker) {
      // 无空闲 Worker：留在队列，等 Watchdog/后续触发再派
      return;
    }

    this.workerBusy.add(worker.id);
    task.status = "running";
    task.workerId = worker.id;
    task.updatedAt = Date.now();

    try {
      task.result = await worker.run(task, this.llm, this.working);
      task.status = "done";
    } catch (err) {
      task.status = "failed";
      task.result = String(err);
    } finally {
      task.updatedAt = Date.now();
      this.workerBusy.delete(worker.id);
      this.maybeConvergeThread(task.threadId);
    }
  }

  /** 会话收敛：该 thread 下任务都结束就清理工作记忆 */
  private maybeConvergeThread(threadId: string): void {
    const anyRunning = [...this.tasks.values()].some(
      (t) => t.threadId === threadId && (t.status === "running" || t.status === "queued"),
    );
    if (!anyRunning) {
      this.working.clearThread(threadId);
      this.threadToTask.delete(threadId);
    }
  }

  getTask(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  listTasks(): Task[] {
    return [...this.tasks.values()];
  }

  /** 便捷入口：直接把一段用户文本当事件投进来 */
  async ask(text: string, threadId?: string): Promise<Task> {
    return this.ingest(createEvent("user", text, threadId ? { threadId } : {}));
  }
}
