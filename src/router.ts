/**
 * Router —— 常驻协调中枢（Super-agent 的「统一性」与「统筹性」载体）
 *
 * 职责：
 *  1. 统一承接所有事件（用户/定时/回调）；
 *  2. 判断一句话是一个任务还是几件事（见 planner.ts）；
 *  3. 把任务分派给空闲 Worker，并发执行，同时保证同一会话不自我踩踏；
 *  4. 维护会话历史并落盘（连续性），维护活跃会话上限（人的注意力 3~5 个）。
 *
 * 两条并发规则，缺一不可：
 *  - 不同会话之间并行：这是 Worker 池存在的意义；
 *  - 同一会话内串行：否则两个任务同时读写同一份历史，上下文会互相污染。
 */

import { EventBus, createEvent } from "./events.js";
import type { AgentEvent, Task } from "./types.js";
import type { ChatMessage, LLM } from "./llm.js";
import type { RunOptions, WorkerHandle } from "./worker.js";
import type { LongTermMemory, WorkingMemory } from "./memory.js";
import type { SessionStore } from "./sessions.js";
import type { TaskStore } from "./tasks.js";
import { planTasks, type PlannerMode, type TaskPlan } from "./planner.js";
import { compactHistory, DEFAULT_BUDGET, type ContextBudget } from "./context.js";

export interface RouterOptions {
  llm: LLM;
  longTerm: LongTermMemory;
  working: WorkingMemory;
  workers: WorkerHandle[];
  /** 活跃会话上限（默认 5，对应"人只能同时跟进 3~5 个会话"） */
  maxActiveThreads?: number;
  /** 默认下发给 Worker 的能力（工具/权限/步数），可被单次 submit 覆盖 */
  agentDefaults?: Omit<RunOptions, "onDelta" | "onToolEvent" | "history">;
  /** 会话历史持久化；不传则只在内存里 */
  sessions?: SessionStore;
  /** 任务快照；传了才能在崩溃重启后提示「上次哪些没做完」 */
  tasks?: TaskStore;
  /** 任务拆分策略，默认启发式（零成本） */
  plannerMode?: PlannerMode;
  /** 上下文预算；传 false 关闭压缩（长会话会一直长下去） */
  contextBudget?: ContextBudget | false;
  /** 上下文被压缩时通知（UI 用来提示「历史已压成摘要」） */
  onCompact?: (threadId: string, info: CompactInfo) => void;
}

export interface CompactInfo {
  /** 被移出内联的原始条数 */
  dropped: number;
  /** 是否生成了摘要（false = 模型不可用时退化成截断） */
  summarized: boolean;
}

/** 任务状态变化通知（供 CLI/UI 呈现） */
export type TaskListener = (task: Task) => void;

/** 一次拆分产生的并行任务组 */
interface TaskGroup {
  id: string;
  parentThread: string;
  /** 原始用户输入，聚合时写回父会话历史 */
  sourceText: string;
  goals: string[];
  /** taskId -> 结果 */
  results: Map<string, string>;
  pending: Set<string>;
}

export interface PlanSubmitResult {
  tasks: Task[];
  plan: TaskPlan;
}

export class Router {
  readonly eventBus = new EventBus();
  private llm: LLM;
  private longTerm: LongTermMemory;
  private working: WorkingMemory;
  private workers: WorkerHandle[];
  private maxActiveThreads: number;
  private agentDefaults: Omit<RunOptions, "onDelta" | "onToolEvent" | "history">;
  private contextBudget: ContextBudget | false;
  private onCompact?: (threadId: string, info: CompactInfo) => void;
  private sessions?: SessionStore;
  private taskStore?: TaskStore;
  private plannerMode: PlannerMode;

  private tasks = new Map<string, Task>();
  /** 每个任务的中止控制器（Watchdog 硬超时用） */
  private aborts = new Map<string, AbortController>();
  /** 上次进程残留的未完成任务 */
  private interrupted: Task[] = [];
  /** 每个任务的下发参数，pump 时取用 */
  private taskOpts = new Map<string, RunOptions>();
  /** 每个会话的对话历史，懒加载自 sessions */
  private histories = new Map<string, ChatMessage[]>();
  private workerBusy = new Set<string>();
  /** 正在执行任务的会话：同一会话串行，避免历史互相污染 */
  private threadBusy = new Set<string>();
  private listeners = new Set<TaskListener>();
  private groups = new Map<string, TaskGroup>();
  private groupSeq = 0;

  constructor(opts: RouterOptions) {
    this.llm = opts.llm;
    this.longTerm = opts.longTerm;
    this.working = opts.working;
    this.workers = opts.workers;
    this.maxActiveThreads = opts.maxActiveThreads ?? 5;
    this.agentDefaults = opts.agentDefaults ?? {};
    this.sessions = opts.sessions;
    this.taskStore = opts.tasks;
    this.plannerMode = opts.plannerMode ?? "heuristic";
    // 默认开启：未超预算时零成本（不调模型），超了才有动作
    this.contextBudget = opts.contextBudget === false ? false : (opts.contextBudget ?? DEFAULT_BUDGET);
    this.onCompact = opts.onCompact;
    this.interrupted = opts.tasks?.loadInterrupted() ?? [];
  }

  setPlannerMode(mode: PlannerMode): void {
    this.plannerMode = mode;
  }

  getPlannerMode(): PlannerMode {
    return this.plannerMode;
  }

  /** 订阅任务状态变化 */
  onTaskChange(listener: TaskListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(task: Task): void {
    for (const l of this.listeners) l(task);
    this.persist();
  }

  /** 把未完成任务写成快照，供下次启动识别中断 */
  private persist(): void {
    // 连同“中断但还没重跑”的任务一并写回，否则用户直接退出就丢了这份待办
    this.taskStore?.save([...this.tasks.values(), ...this.interrupted]);
  }

  /** 上次进程遗留、尚未重跑的任务 */
  listInterrupted(): Task[] {
    return [...this.interrupted];
  }

  /**
   * 重跑一个中断的任务：沿用原来的会话与目标，相当于“接着干”。
   * 按 id 或序号（/tasks 列表中的顺序）都行。
   */
  retry(target: string, opts: RunOptions = {}): Task | null {
    const byId = this.interrupted.find((t) => t.id === target);
    const byIndex = /^\d+$/.test(target) ? this.interrupted[Number(target) - 1] : undefined;
    const origin = byId ?? byIndex;
    if (!origin) return null;
    this.interrupted = this.interrupted.filter((t) => t.id !== origin.id);
    const task = this.createTask(origin.goal, origin.threadId);
    this.taskOpts.set(task.id, opts);
    // 重跑后立刻把「剩下的中断任务」写回去，避免快照还指着已经重跑的那条
    this.persist();
    this.pump();
    return task;
  }

  /** 中止一个正在跑的任务：ReAct 循环会在下一步入口抛错退出 */
  abortTask(id: string, reason = "任务被中止"): boolean {
    const controller = this.aborts.get(id);
    if (!controller) return false;
    controller.abort(reason);
    return true;
  }

  /** 会话历史：首次访问时从磁盘恢复 */
  private historyFor(threadId: string): ChatMessage[] {
    let history = this.histories.get(threadId);
    if (!history) {
      history = this.sessions?.load(threadId) ?? [];
      this.histories.set(threadId, history);
    }
    return history;
  }

  /**
   * 取会话历史，必要时压成摘要。返回的就是 Worker 要用的那条上下文，
   * 同时把结果回写内存与磁盘，避免下个任务重复摘一遍。
   */
  private async compactThread(threadId: string, persist = true): Promise<ChatMessage[]> {
    const history = this.historyFor(threadId);
    if (this.contextBudget === false) return history;

    const result = await compactHistory(history, this.llm, this.contextBudget);
    if (!result.compacted) return history;

    this.histories.set(threadId, result.messages);
    // 子任务会话是内部切片，不落盘，免得污染 /sessions 列表
    if (persist) this.sessions?.save(threadId, result.messages);
    this.onCompact?.(threadId, { dropped: result.dropped, summarized: result.summarized });
    return result.messages;
  }

  /** 读取某个会话的历史副本（CLI /resume 用） */
  getHistory(threadId: string): ChatMessage[] {
    return [...this.historyFor(threadId)];
  }

  private createTask(text: string, threadId: string, extra?: Partial<Task>): Task {
    const isSubTask = Boolean(extra?.groupId);
    if (
      !isSubTask &&
      this.countActiveThreads() >= this.maxActiveThreads &&
      !this.hasActiveTask(threadId)
    ) {
      throw new Error(`活跃会话已达上限 ${this.maxActiveThreads}，请先收敛部分任务`);
    }
    const task: Task = {
      id: `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      threadId,
      goal: text,
      status: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...extra,
    };
    this.tasks.set(task.id, task);
    this.historyFor(threadId);
    this.persist();
    return task;
  }

  private hasActiveTask(threadId: string): boolean {
    for (const t of this.tasks.values()) {
      if (t.threadId === threadId && (t.status === "running" || t.status === "queued")) return true;
    }
    return false;
  }

  private countActiveThreads(): number {
    const threads = new Set<string>();
    for (const t of this.tasks.values()) {
      if (t.groupId) continue; // 子任务不占会话名额
      if (t.status === "running" || t.status === "queued") threads.add(t.threadId);
    }
    return threads.size;
  }

  /**
   * 单任务提交：立刻返回 task，Worker 在后台推进。
   * 需要拆分多件事时用 planAndSubmit。
   */
  submit(text: string, threadId = "default", opts: RunOptions = {}): Task {
    const task = this.createTask(text, threadId);
    this.taskOpts.set(task.id, opts);
    this.pump();
    return task;
  }

  /**
   * 规划后提交：先判断一句话里有几件事，再决定派几个 Worker。
   * 拆出来的子任务各自独立会话上下文，跑完由 Router 聚合成一条回答。
   */
  async planAndSubmit(
    text: string,
    threadId = "default",
    opts: RunOptions = {},
  ): Promise<PlanSubmitResult> {
    const plan = await this.plan(text, opts.notes);
    const tasks = this.submitPlan(plan, text, threadId, opts);
    return { tasks, plan };
  }

  /** 只做规划，不派发；UI 需要先知道会拆成几个任务再决定怎么渲染 */
  async plan(text: string, notes?: string[]): Promise<TaskPlan> {
    return planTasks(text, { mode: this.plannerMode, llm: this.llm, notes });
  }

  /** 按已有规划派发（与 plan 配合使用） */
  submitPlan(
    plan: TaskPlan,
    sourceText: string,
    threadId = "default",
    opts: RunOptions = {},
  ): Task[] {
    if (plan.goals.length <= 1) {
      return [this.submit(plan.goals[0] ?? sourceText, threadId, opts)];
    }

    // 多任务：登记任务组，子任务各占一个独立会话名，才能真并行
    const groupId = `grp_${++this.groupSeq}_${Date.now()}`;
    const group: TaskGroup = {
      id: groupId,
      parentThread: threadId,
      sourceText,
      goals: plan.goals,
      results: new Map(),
      pending: new Set(),
    };
    this.groups.set(groupId, group);

    const tasks = plan.goals.map((goal, i) => {
      const subThread = `${threadId}·${i + 1}`;
      const task = this.createTask(goal, subThread, { groupId, goalIndex: i, hidden: true });
      this.taskOpts.set(task.id, opts);
      group.pending.add(task.id);
      return task;
    });

    this.pump();
    return tasks;
  }

  /** 阻塞式入口（等 Worker 跑完再返回），供脚本/测试使用 */
  async ingest(event: AgentEvent): Promise<Task> {
    const threadId = event.threadId ?? `thread_${Date.now()}`;
    const task = this.createTask(event.text, threadId);
    await this.runTask(task, {});
    return task;
  }

  /** 找空闲 Worker 并把队列里能跑的任务都发出去 */
  private pump(): void {
    for (const task of this.tasks.values()) {
      if (task.status !== "queued") continue;
      // 同一会话内串行：前一个任务没结束就不发下一个
      if (this.threadBusy.has(task.threadId)) continue;
      const worker = this.workers.find((w) => !this.workerBusy.has(w.id));
      if (!worker) return;
      void this.runTask(task, this.taskOpts.get(task.id) ?? {}, worker);
    }
  }

  private async runTask(task: Task, opts: RunOptions, preset?: WorkerHandle): Promise<void> {
    const worker = preset ?? this.workers.find((w) => !this.workerBusy.has(w.id));
    if (!worker) {
      // 没抢到 Worker：回队列，等别人释放
      task.status = "queued";
      this.emit(task);
      return;
    }

    this.workerBusy.add(worker.id);
    this.threadBusy.add(task.threadId);
    task.status = "running";
    task.workerId = worker.id;
    task.updatedAt = Date.now();
    this.emit(task);

    // 超预算才动手压缩：把早已聊完的部分压成摘要内联回来，
    // 而不是像以前那样 slice(-24) 静默丢掉用户的早期约定
    const history = await this.compactThread(task.threadId, !task.hidden);
    const controller = new AbortController();
    this.aborts.set(task.id, controller);

    try {
      task.result = await worker.run(task, this.llm, this.working, {
        ...this.agentDefaults,
        ...opts,
        history,
        signal: controller.signal,
      });
      task.status = "done";

      history.push({ role: "user", content: task.goal });
      history.push({ role: "assistant", content: task.result });
      // 不再按条数截断：体积控制交给下一次任务开始前的 compactThread，
      // 这里存完整历史，压缩产生的摘要才能稳定复用（不至于每次重写）
      this.histories.set(task.threadId, history);
      // 子任务会话只是并行执行的内部切片，不落盘，避免污染 /sessions 列表
      if (!task.hidden) this.sessions?.save(task.threadId, history);
    } catch (err) {
      task.status = "failed";
      task.result = err instanceof Error ? err.message : String(err);
    } finally {
      task.updatedAt = Date.now();
      this.workerBusy.delete(worker.id);
      this.threadBusy.delete(task.threadId);
      this.aborts.delete(task.id);
      this.taskOpts.delete(task.id);
      this.emit(task);
      this.maybeConvergeThread(task.threadId);
      if (task.groupId) this.settleGroup(task);
      this.pump();
    }
  }

  /** 子任务收尾：全部完成后聚合回父会话 */
  private settleGroup(task: Task): void {
    const group = task.groupId ? this.groups.get(task.groupId) : undefined;
    if (!group) return;

    group.results.set(task.id, task.result ?? "");
    group.pending.delete(task.id);
    if (group.pending.size > 0) return;

    this.groups.delete(group.id);

    const parts = group.goals.map((goal, i) => {
      const key = [...group.results.keys()].find((id) => this.tasks.get(id)?.goalIndex === i);
      const result = key ? group.results.get(key) ?? "" : "";
      return group.goals.length > 1 ? `${i + 1}. ${goal}\n${indent(result)}` : result;
    });

    const aggregated = parts.join("\n\n");
    const parentHistory = this.historyFor(group.parentThread);
    parentHistory.push({ role: "user", content: group.sourceText });
    parentHistory.push({ role: "assistant", content: aggregated });
    // 体积控制统一交给下一次任务开始前的 compactThread，这里不再按条数硬截
    this.histories.set(group.parentThread, parentHistory);
    this.sessions?.save(group.parentThread, parentHistory);

    // 合成一个"聚合任务"事件，让 UI 只需处理一种形状
    const summary: Task = {
      id: `task_agg_${group.id}`,
      threadId: group.parentThread,
      goal: group.sourceText,
      status: "done",
      result: aggregated,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.tasks.set(summary.id, summary);
    this.emit(summary);

    // 清掉子任务记录，避免 /threads 里长期堆积
    for (const id of group.results.keys()) {
      const sub = this.tasks.get(id);
      if (sub) sub.status = "done";
    }
  }

  /** 会话收敛：该 thread 下任务都结束就清理工作记忆（历史保留用于连续对话） */
  private maybeConvergeThread(threadId: string): void {
    if (this.hasActiveTask(threadId)) return;
    this.working.clearThread(threadId);
  }

  getTask(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  listTasks(): Task[] {
    return [...this.tasks.values()];
  }

  /** 当前活跃会话列表（不含子任务会话） */
  listThreads(): string[] {
    const ids = new Set<string>();
    for (const t of this.tasks.values()) {
      if (t.groupId) continue;
      if (t.status === "running" || t.status === "queued") ids.add(t.threadId);
    }
    return [...ids];
  }

  /** 便捷入口：直接把一段用户文本当事件投进来（阻塞到完成） */
  async ask(text: string, threadId?: string): Promise<Task> {
    return this.ingest(createEvent("user", text, threadId ? { threadId } : {}));
  }
}

function indent(text: string, prefix = "   "): string {
  return text
    .split("\n")
    .map((line) => (line.trim() ? prefix + line : line))
    .join("\n");
}
