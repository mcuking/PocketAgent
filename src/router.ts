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
import type { ChatMessage, LLM } from "./llm.js";
import type { RunOptions, WorkerHandle } from "./worker.js";
import type { LongTermMemory, WorkingMemory } from "./memory.js";

export interface RouterOptions {
  llm: LLM;
  longTerm: LongTermMemory;
  working: WorkingMemory;
  workers: WorkerHandle[];
  /** 活跃会话上限（默认 5，对应"人只能同时跟进 3~5 个会话"） */
  maxActiveThreads?: number;
  /** 默认下发给 Worker 的能力（工具/权限/步数），可被单次 submit 覆盖 */
  agentDefaults?: Omit<RunOptions, "onDelta" | "onToolEvent" | "history">;
}

/** 任务状态变化通知（供 CLI/UI 呈现） */
export type TaskListener = (task: Task) => void;

export class Router {
  readonly eventBus = new EventBus();
  private llm: LLM;
  private longTerm: LongTermMemory;
  private working: WorkingMemory;
  private workers: WorkerHandle[];
  private maxActiveThreads: number;
  private agentDefaults: Omit<RunOptions, "onDelta" | "onToolEvent" | "history">;
  private tasks = new Map<string, Task>();
  private threadToTask = new Map<string, string>();
  private workerBusy = new Set<string>();
  /** 每个会话的对话历史，用于保持上下文连续 */
  private histories = new Map<string, ChatMessage[]>();
  private listeners = new Set<TaskListener>();

  constructor(opts: RouterOptions) {
    this.llm = opts.llm;
    this.longTerm = opts.longTerm;
    this.working = opts.working;
    this.workers = opts.workers;
    this.maxActiveThreads = opts.maxActiveThreads ?? 5;
    this.agentDefaults = opts.agentDefaults ?? {};
  }

  /** 订阅任务状态变化 */
  onTaskChange(listener: TaskListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(task: Task): void {
    for (const l of this.listeners) l(task);
  }

  private createTask(text: string, threadId: string): Task {
    if (this.threadToTask.size >= this.maxActiveThreads && !this.threadToTask.has(threadId)) {
      throw new Error(`活跃会话已达上限 ${this.maxActiveThreads}，请先收敛部分任务`);
    }
    const task: Task = {
      id: `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      threadId,
      goal: text,
      status: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.tasks.set(task.id, task);
    this.threadToTask.set(threadId, task.id);
    if (!this.histories.has(threadId)) this.histories.set(threadId, []);
    return task;
  }

  /**
   * 非阻塞提交：立刻返回 task，Worker 在后台推进。
   * 这是 CLI/UI 能边输入边看多个会话并行推进的关键。
   */
  submit(text: string, threadId = "default", opts: RunOptions = {}): Task {
    const task = this.createTask(text, threadId);
    void this.dispatchToWorker(task, opts);
    return task;
  }

  /** 阻塞式入口（等 Worker 跑完再返回），供脚本/测试使用 */
  async ingest(event: AgentEvent): Promise<Task> {
    const threadId = event.threadId ?? `thread_${Date.now()}`;
    const task = this.createTask(event.text, threadId);
    await this.dispatchToWorker(task);
    return task;
  }

  private async dispatchToWorker(task: Task, opts: RunOptions = {}): Promise<void> {
    const worker = this.workers.find((w) => !this.workerBusy.has(w.id));
    if (!worker) {
      // 无空闲 Worker：留在队列，等后续事件释放后再派
      this.emit(task);
      return;
    }

    this.workerBusy.add(worker.id);
    task.status = "running";
    task.workerId = worker.id;
    task.updatedAt = Date.now();
    this.emit(task);

    const history = this.histories.get(task.threadId) ?? [];

    try {
      task.result = await worker.run(task, this.llm, this.working, {
        ...this.agentDefaults,
        ...opts,
        history,
        // Worker 内部会按 threadId 写工作记忆，这里保持会话隔离
      });
      task.status = "done";

      // 把这一轮写回会话历史，保证后续追问有上下文
      history.push({ role: "user", content: task.goal });
      history.push({ role: "assistant", content: task.result });
      this.histories.set(task.threadId, history.slice(-20));
    } catch (err) {
      task.status = "failed";
      task.result = err instanceof Error ? err.message : String(err);
    } finally {
      task.updatedAt = Date.now();
      this.workerBusy.delete(worker.id);
      this.emit(task);
      this.maybeConvergeThread(task.threadId);
      this.drainQueue();
    }
  }

  /** 有空闲 Worker 时，把队列里的任务接着派出去 */
  private drainQueue(): void {
    for (const t of this.tasks.values()) {
      if (t.status !== "queued") continue;
      if (this.workers.every((w) => this.workerBusy.has(w.id))) return;
      void this.dispatchToWorker(t);
    }
  }

  /** 会话收敛：该 thread 下任务都结束就清理工作记忆（历史保留用于连续对话） */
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

  /** 当前活跃会话列表 */
  listThreads(): string[] {
    const ids = new Set<string>();
    for (const t of this.tasks.values()) {
      if (t.status === "running" || t.status === "queued") ids.add(t.threadId);
    }
    return [...ids];
  }

  /** 便捷入口：直接把一段用户文本当事件投进来（阻塞到完成） */
  async ask(text: string, threadId?: string): Promise<Task> {
    return this.ingest(createEvent("user", text, threadId ? { threadId } : {}));
  }
}
