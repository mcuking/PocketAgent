/**
 * Router —— 常驻协调中枢（Super-agent 的「统一性」与「统筹性」载体）
 *
 * 两种形态，由 mode 决定：
 *  - program：程序分发。按 threadId 找空闲 Worker，用词表判断要不要拆（planner.ts）。
 *    零成本、可预测，适合脚本与测试。
 *  - llm：常驻 LLM 会话（router-session.ts）。每轮看着积压的事件自己判断是直接回答、
 *    派 Worker、还是给在跑的任务追加要求；Worker 的结果回到它这里，由它统一对外说。
 *    这是 Super-agent 文章里 Router 的样子，代价是每条事件多一次模型调用。
 *
 * 两种形态共用的职责：
 *  1. 统一承接所有事件（用户/定时/回调）；
 *  2. 把任务分派给空闲 Worker，并发执行，同时保证同一会话不自我踩踏；
 *  3. 维护会话历史并落盘（连续性），维护活跃会话上限（人的注意力 3~5 个）。
 *
 * 两条并发规则，缺一不可：
 *  - 不同会话之间并行：这是 Worker 池存在的意义；
 *  - 同一会话内串行：否则两个任务同时读写同一份历史，上下文会互相污染。
 */

import { EventBus, createEvent, type Admission } from "./events.js";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_INTAKE,
  IntakeLedger,
  gate,
  policyVersion,
  revalidate,
  validateRules,
  type IntakePolicy,
} from "./intake.js";
import type { AgentEvent, Mandate, Task } from "./types.js";
import { BACKGROUND_GRACE_MS, deriveStage } from "./stage.js";
import { Inbox } from "./inbox.js";
import { DraftStore, type Draft } from "./speculative.js";
import type { ChatMessage, LLM } from "./llm.js";
import type { ModelHub } from "./models.js";
import type { RunOptions, WorkerHandle } from "./worker.js";
import type { LongTermMemory, WorkingMemory } from "./memory.js";
import type { PersonalMemoryStore } from "./memory-store.js";
import type { MemoryExtractor } from "./memory-extractor.js";
import type { PersonalTodoStore } from "./todos.js";
import type { Scheduler } from "./scheduler.js";
import type { SkillRegistry } from "./skills.js";
import type { ProactiveButler } from "./proactive.js";
import type { SessionStore } from "./sessions.js";
import type { TaskStore } from "./tasks.js";
import { planTasks, type PlannerMode, type TaskPlan } from "./planner.js";
import { compactHistory, DEFAULT_BUDGET, type ContextBudget } from "./context.js";
import { RouterSession, type RouterTurnInfo } from "./router-session.js";
import type { ObservedEvent } from "./router-session.js";
import type { DurableEventInbox } from "./event-inbox.js";
import { JobManager, renderJobEvent, type JobInfo } from "./jobs.js";
import { TaskTrace, type TraceEntry } from "./trace.js";
import { GuidanceQueue } from "./guidance.js";
import type { ToolEvent } from "./agent.js";

/** program = 程序分发（默认，兼容脚本）；llm = 常驻模型调度会话 */
export type RouterMode = "program" | "llm";

export interface RouterOptions {
  llm: LLM;
  /**
   * 多提供商分层模型中枢（可选）。
   * 传入后：Router 调度、历史压缩、规划默认走 `fast` 槽位；
   * Worker 执行按任务的 `modelTier`、会话绑定模型或 `smart` 槽位选模。
   * 不传时退回全部使用 `llm`，旧调用点与单测行为不变。
   */
  modelHub?: ModelHub;
  longTerm: LongTermMemory;
  working: WorkingMemory;
  /** 三层个人记忆库（P9，可选）：传入后自动按当前问题动态组装画像与相关记忆 */
  memoryStore?: PersonalMemoryStore;
  /** 后台无感记忆提炼与纠偏学习器（P9，可选） */
  memoryExtractor?: MemoryExtractor;
  /** 个人待办、目标与随手记库（P10，供 HTTP 接口与上下文注入使用） */
  todoStore?: PersonalTodoStore;
  /** 持久化日程提醒器（P10，供 HTTP 接口管理日程使用） */
  scheduler?: Scheduler;
  /** 个人场景技能包目录（P10，按需向 Worker 展示技能索引） */
  skills?: SkillRegistry;
  /** 主动式管家实例（P11，供早晚简报、目标心跳与免打扰查询/配置使用） */
  butler?: ProactiveButler;
  workers: WorkerHandle[];
  /** 活跃会话上限（默认 5，对应"人只能同时跟进 3~5 个会话"） */
  maxActiveThreads?: number;
  /** 默认下发给 Worker 的能力（工具/权限/步数），可被单次 submit 覆盖 */
  agentDefaults?: RunOptions;
  /** 会话历史持久化；不传则只在内存里 */
  sessions?: SessionStore;
  /** 会话级模型绑定的持久化文件路径（如 ~/.pocketagent/thread-models.json） */
  threadModelsFile?: string;
  /** 已归档会话集合的持久化文件路径（如 ~/.pocketagent/archived-sessions.json） */
  archivedSessionsFile?: string;
  /** 任务快照；传了才能在崩溃重启后提示「上次哪些没做完」 */
  tasks?: TaskStore;
  /** 任务拆分策略，默认启发式（零成本） */
  plannerMode?: PlannerMode;
  /** 上下文预算；传 false 关闭压缩（长会话会一直长下去） */
  contextBudget?: ContextBudget | false;
  /** 上下文被压缩时通知（UI 用来提示「历史已压成摘要」） */
  onCompact?: (threadId: string, info: CompactInfo) => void;
  /** 分发形态，默认 program（保持脚本与测试行为不变） */
  mode?: RouterMode;
  /** llm 模式下 Router 对用户说的话（CLI/IM 在这里输出） */
  onReply?: (text: string, info: RouterTurnInfo) => void;
  /** llm 模式下 Router 单轮最多几次模型调用（默认 6） */
  routerMaxSteps?: number;
  /**
   * 持久化事件收件箱（可选，llm 模式用）：交给常驻 RouterSession 做入队落盘、
   * 完成后标 done 与启动重放；不传时 RouterSession 仍是纯内存队列。
   */
  eventInbox?: DurableEventInbox;
  /** 每次派活前取一份上下文（长期记忆摘要），避免调度决策脱离事实 */
  notes?: (ctx?: { query?: string; threadId?: string }) => Promise<string[]> | string[];
  /** Router 会话本身出错时通知（模型不可用等）；不影响后续事件 */
  onRouterError?: (err: Error) => void;
  /** 每一轮调度结束（无论是否说话），UI 用来收尾提示符 */
  onRouterTurn?: (info: RouterTurnInfo) => void;
  /**
   * 程序层准入（Fast Path）。默认规则：空文本丢弃、meta.mute 只记录、
   * 其余进入语义层。要做来源白名单/群组范围就在这里覆盖。
   */
  admit?: (event: AgentEvent) => Admission;
  /**
   * 准入策略：谁说的话算明确请求、谁的只算候选（inferred）、以及候选要不要真的派活。
   * 与 admit 的分工：admit 决定单条事件的处置，intake 决定"多大资格"。
   * 单机场景全部默认值即"谁说话都算明确请求"，行为与不设准入完全一致。
   */
  intake?: IntakePolicy;
}

export interface CompactInfo {
  /** 被移出内联的原始条数 */
  dropped: number;
  /** 是否生成了摘要（false = 模型不可用时退化成截断） */
  summarized: boolean;
}

/** 任务状态变化通知（供 CLI/UI 呈现） */
export type TaskListener = (task: Task) => void;
export type ReplyListener = (event: {
  threadId: string;
  text: string;
  reasoning?: string;
  at: number;
}) => void;
export type ActivityEvent =
  | {
      type: "thinking";
      threadId: string;
      busy: boolean;
      detail?: string;
    }
  | {
      type: "stream_delta";
      threadId: string;
      content: string;
      reasoning: string;
    }
  | {
      type: "thread_model";
      threadId: string;
      model: string | null;
    }
  | {
      type: "session_archived";
      threadId: string;
      archived: boolean;
    }
  | {
      type: "session_renamed";
      oldThreadId: string;
      newThreadId: string;
    }
  | {
      type: "session_deleted";
      threadId: string;
    };
export type ActivityListener = (event: ActivityEvent) => void;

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
  /** 后台作业：Router 与 Worker 共用，全双工的执行底座 */
  readonly jobs = new JobManager();
  private llm: LLM;
  private modelHub?: ModelHub;
  /** 会话级固定的模型标识或档位（/model --thread 绑定） */
  private threadModels = new Map<string, string>();
  private threadModelsFile?: string;
  private archivedThreads = new Set<string>();
  private archivedSessionsFile?: string;
  private longTerm: LongTermMemory;
  private working: WorkingMemory;
  private memoryStore?: PersonalMemoryStore;
  private memoryExtractor?: MemoryExtractor;
  private todoStore?: PersonalTodoStore;
  private scheduler?: Scheduler;
  private skills?: SkillRegistry;
  private butler?: ProactiveButler;
  private workers: WorkerHandle[];
  private maxActiveThreads: number;
  private agentDefaults: RunOptions;
  private contextBudget: ContextBudget | false;
  private onCompact?: (threadId: string, info: CompactInfo) => void;
  private sessions?: SessionStore;
  private taskStore?: TaskStore;
  private plannerMode: PlannerMode;
  private mode: RouterMode;
  private onReply?: (text: string, info: RouterTurnInfo) => void;
  private routerMaxSteps: number;
  private notesProvider?: (ctx?: { query?: string; threadId?: string }) => Promise<string[]> | string[];
  private onRouterError?: (err: Error) => void;
  private onRouterTurn?: (info: RouterTurnInfo) => void;
  private routerSession?: RouterSession;
  private eventInbox?: DurableEventInbox;
  /** llm 模式下自动分配的会话序号 */
  private autoThreadSeq = 0;
  /** 事件观测环：直通给 Worker 的事件 Router 也留一份，用于 read_events */
  private observed: ObservedEvent[] = [];
  /**
   * 任务收尾时还没跑完的作业。
   * 任务一旦标成 done，Worker 就不再消费这些作业，它们的输出本来会永久失踪；
   * 这里接管，等它们结束时作为 callback 回到 Router，才有机会告诉用户。
   */
  private orphanJobs = new Map<string, { taskId: string; threadId: string; since: number }>();
  /** 会话还没建起来时先攒着，建好后一次交给它 */
  private pendingBypassed: ObservedEvent[] = [];
  private admit: (event: AgentEvent) => Admission;
  private intake: IntakePolicy;
  /**
   * 每个会话最近一次放行的授权凭据。任务创建时把当时的快照挂到 task 上，
   * 于是"这个任务凭什么可以做"变成可查的事实，而不是事后推理。
   */
  private mandates = new Map<string, Mandate>();
  /** 来源消息 id → 任务 id：同一来源重投要能找到原来那个任务，而不是再造一个 */
  private triggerTasks = new Map<string, string>();
  /** 当前策略版本：凭据里记的值与它不同，说明放行之后规则改过 */
  private intakeVersion = "";
  /** 每条事件被判成了什么。幂等、observe 观察、事后追问三件事都靠它 */
  readonly ledger = new IntakeLedger();
  /**
   * 消息账本：记 id 与"回复了谁"，供 read_message 沿引用链翻。
   * 它不参与上下文拼装——参与拼装就会跟着压缩策略一起改，那才是麻烦的地方。
   */
  readonly inbox = new Inbox();
  /**
   * 草稿区：投机执行的结果停在这里，等一个"要不要"。
   *
   * 它不是任务表的影子——任务表记"干了没"，这里记"这份结果算不算数"。
   * 分开的理由是采用率天然很低：大部分投机注定被丢掉，不该污染任务表。
   */
  readonly drafts = new DraftStore();
  /** 每个任务的进展留痕：监督者靠它判断「有没有实质进展」 */
  private traces = new Map<string, TaskTrace>();
  /** 每个任务的立即指示通道：纠偏下一步生效，不排队等这一轮结束 */
  private guidance = new Map<string, GuidanceQueue>();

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
  /** 会话 → 该会话最后一次运行。换了会话就能并行，同一个会话必须排队 */
  private threadChain = new Map<string, Promise<void>>();
  private listeners = new Set<TaskListener>();
  private replyListeners = new Set<ReplyListener>();
  private activityListeners = new Set<ActivityListener>();
  private thinkingThreads = new Set<string>();
  private thinkingDetails = new Map<string, string>();
  private streamingDrafts = new Map<string, { content: string; reasoning: string }>();
  /** 每个前端会话的完整对话记录（兼顾 llm 常驻回复与 Worker 任务结果，供桌面/移动端切换查看） */
  private transcripts = new Map<string, ChatMessage[]>();
  private groups = new Map<string, TaskGroup>();
  private groupSeq = 0;
  /** threadId -> 取消订阅（Worker 起来就订阅，会话收敛就退订） */
  private subs = new Map<string, () => void>();

  constructor(opts: RouterOptions) {
    this.llm = opts.llm;
    this.modelHub = opts.modelHub;
    this.longTerm = opts.longTerm;
    this.working = opts.working;
    this.memoryStore = opts.memoryStore;
    // P19：把 ModelHub 的远程 embed 能力注入记忆库，作为查询向量来源（维度不匹配时自动回退本地哈希）
    if (this.memoryStore && this.modelHub) {
      const hub = this.modelHub;
      this.memoryStore.setQueryEmbedder(async (texts) => hub.embed(texts));
    }
    this.memoryExtractor = opts.memoryExtractor;
    this.todoStore = opts.todoStore;
    this.scheduler = opts.scheduler;
    this.skills = opts.skills;
    this.butler = opts.butler;
    this.workers = opts.workers;
    this.maxActiveThreads = opts.maxActiveThreads ?? 5;
    this.agentDefaults = opts.agentDefaults ?? {};
    this.sessions = opts.sessions;
    this.threadModelsFile = opts.threadModelsFile;
    this.loadThreadModelsFromDisk();
    this.archivedSessionsFile = opts.archivedSessionsFile;
    this.loadArchivedSessionsFromDisk();
    this.taskStore = opts.tasks;
    this.plannerMode = opts.plannerMode ?? "heuristic";
    // 默认开启：未超预算时零成本（不调模型），超了才有动作
    this.contextBudget = opts.contextBudget === false ? false : (opts.contextBudget ?? DEFAULT_BUDGET);
    this.onCompact = opts.onCompact;
    this.mode = opts.mode ?? "program";
    this.onReply = opts.onReply;
    this.routerMaxSteps = opts.routerMaxSteps ?? 6;
    this.notesProvider = opts.notes;
    this.onRouterError = opts.onRouterError;
    this.onRouterTurn = opts.onRouterTurn;
    this.eventInbox = opts.eventInbox;
    this.interrupted = opts.tasks?.loadInterrupted() ?? [];
    this.admit = opts.admit ?? defaultAdmission;
    this.intake = { ...DEFAULT_INTAKE, ...(opts.intake ?? {}) };
    this.intakeVersion = policyVersion(this.intake);

    // Router 自己起的后台命令（owner=router）跑完后作为事件回到调度会话；
    // Worker 内部的命令由它自己的循环等结果，不往 Router 这里搅。
    this.jobs.onSettled((job) => {
      // 任务已经收尾、命令却还在跑的：结果必须补投，不能烂在内存里
      const orphan = this.orphanJobs.get(job.id);
      if (orphan) {
        this.orphanJobs.delete(job.id);
        this.deliverJobResult(job, orphan.taskId, orphan.threadId);
        return;
      }
      if (job.owner !== "router" || this.mode !== "llm") return;
      const replyThread = job.threadId ?? "default";
      this.emitThinking(replyThread, true, "正在汇总命令结果…");
      this.ensureRouterSession().offer(
        createEvent("callback", renderJobEvent(job), {
          threadId: replyThread,
          meta: { jobId: job.id, status: job.status },
        }),
      );
    });
  }

  setPlannerMode(mode: PlannerMode): void {
    this.plannerMode = mode;
  }

  /** 当前分发形态（HTTP 入口据此选择同步派发还是交给常驻会话） */
  getMode(): RouterMode {
    return this.mode;
  }

  /** 运行时切换分发形态；切回 program 时关掉常驻会话，避免它继续接管回调 */
  setMode(mode: RouterMode): void {
    this.mode = mode;
    if (mode === "program") {
      this.routerSession = undefined;
      for (const off of this.subs.values()) off();
      this.subs.clear();
    }
  }

  /**
   * 启动时恢复上次进程遗留的 pending 事件：仅 llm 形态需要常驻会话，
   * program 形态不创建会话、直接返回 0（事件仍留在磁盘上，等切到 llm 再恢复）。
   * 返回本次实际放回内存队列的条数；重放走正常 drain，回复经 onReply/SSE 广播。
   */
  resumePendingEvents(): number {
    if (this.mode !== "llm") return 0;
    return this.ensureRouterSession().replayPending();
  }

  /** 运行时补齐下发参数（CLI 先建 Router、后建权限与工具，只能后挂） */
  setAgentDefaults(patch: RunOptions): void {
    this.agentDefaults = { ...this.agentDefaults, ...patch };
  }

  getPlannerMode(): PlannerMode {
    return this.plannerMode;
  }

  getModelHub(): ModelHub | undefined {
    return this.modelHub;
  }

  getMemoryStore(): PersonalMemoryStore | undefined {
    return this.memoryStore;
  }

  getMemoryExtractor(): MemoryExtractor | undefined {
    return this.memoryExtractor;
  }

  getTodoStore(): PersonalTodoStore | undefined {
    return this.todoStore;
  }

  getScheduler(): Scheduler | undefined {
    return this.scheduler;
  }

  getButler(): ProactiveButler | undefined {
    return this.butler;
  }

  private async resolveNotes(query: string, threadId?: string): Promise<string[] | undefined> {
    if (this.notesProvider) {
      return await this.notesProvider({ query, threadId });
    }
    const lines: string[] = [];
    if (this.memoryStore) {
      const scope = threadId ? this.scopeFor(threadId) : undefined;
      // P19：异步预取远程查询向量；失败时静默降级为本地特征哈希
      if (query.trim()) {
        await this.memoryStore.primeQueryVector(query);
      }
      lines.push(...this.memoryStore.buildContextNotes(query, scope));
    }
    if (this.skills) {
      lines.push(...this.skills.buildCatalogLines());
    }
    return lines.length > 0 ? lines : undefined;
  }

  private loadThreadModelsFromDisk(): void {
    if (!this.threadModelsFile || !fs.existsSync(this.threadModelsFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.threadModelsFile, "utf8")) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "string" && v.trim()) this.threadModels.set(k, v.trim());
      }
    } catch {
      // 忽略损坏的绑定文件
    }
  }

  private saveThreadModelsToDisk(): void {
    if (!this.threadModelsFile) return;
    try {
      fs.mkdirSync(path.dirname(this.threadModelsFile), { recursive: true });
      const tmp = `${this.threadModelsFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.listThreadModels(), null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.threadModelsFile);
    } catch {
      // 忽略磁盘写入异常
    }
  }

  private loadArchivedSessionsFromDisk(): void {
    if (!this.archivedSessionsFile || !fs.existsSync(this.archivedSessionsFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.archivedSessionsFile, "utf8")) as unknown;
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item === "string" && item.trim() && item.trim() !== "default") {
            this.archivedThreads.add(item.trim());
          }
        }
      }
    } catch {
      // 忽略损坏的归档记录文件
    }
  }

  private saveArchivedSessionsToDisk(): void {
    if (!this.archivedSessionsFile) return;
    try {
      fs.mkdirSync(path.dirname(this.archivedSessionsFile), { recursive: true });
      const tmp = `${this.archivedSessionsFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify([...this.archivedThreads], null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.archivedSessionsFile);
    } catch {
      // 忽略磁盘写入异常
    }
  }

  /** 归档或恢复指定会话（default 主收件会话始终保持活跃不可归档） */
  setSessionArchived(threadId: string, archived: boolean): boolean {
    const clean = threadId.trim();
    if (!clean || clean === "router" || (clean === "default" && archived)) return false;
    if (archived) this.archivedThreads.add(clean);
    else this.archivedThreads.delete(clean);
    this.saveArchivedSessionsToDisk();
    for (const fn of this.activityListeners) {
      fn({ type: "session_archived", threadId: clean, archived });
    }
    return true;
  }

  isSessionArchived(threadId: string): boolean {
    return this.archivedThreads.has(threadId);
  }

  listArchivedSessions(): string[] {
    return [...this.archivedThreads];
  }

  /** 为指定会话绑定（或清除）固定模型/档位 */
  setThreadModel(threadId: string, specOrRole?: string): void {
    const trimmed = specOrRole?.trim();
    if (!trimmed) this.threadModels.delete(threadId);
    else this.threadModels.set(threadId, trimmed);
    this.saveThreadModelsToDisk();
    for (const fn of this.activityListeners) {
      fn({ type: "thread_model", threadId, model: trimmed || null });
    }
  }

  getThreadModel(threadId: string): string | undefined {
    return this.threadModels.get(threadId);
  }

  listThreadModels(): Record<string, string> {
    return Object.fromEntries(this.threadModels.entries());
  }

  /** 调度/压缩/拆单用的轻量模型：有 ModelHub 走 fast 槽位，否则退回默认 llm */
  private fastLLM(): LLM {
    return this.modelHub ? this.modelHub.forRole("fast") : this.llm;
  }

  /** 解析某个任务实际使用的执行模型 */
  private resolveTaskLLM(task: Task, opts: RunOptions): LLM {
    if (!this.modelHub) return this.llm;
    const requested =
      opts.modelTier?.trim() ||
      task.modelTier?.trim() ||
      this.threadModels.get(task.threadId) ||
      (task.originThreadId ? this.threadModels.get(task.originThreadId) : undefined);
    return this.modelHub.resolve(requested);
  }

  /** 订阅任务状态变化 */
  onTaskChange(listener: TaskListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 订阅对外回复（供 SSE 实时推送到桌面端与手机端） */
  onReplyMessage(listener: ReplyListener): () => void {
    this.replyListeners.add(listener);
    return () => this.replyListeners.delete(listener);
  }

  /** 订阅会话思考/工具活动态（供前端展示「发送中 / 正在思考 / 正在调工具」） */
  onActivity(listener: ActivityListener): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  private emitThinking(threadId: string, busy: boolean, detail?: string): void {
    if (!threadId || threadId === "router") return;
    if (busy) {
      this.thinkingThreads.add(threadId);
      if (detail) this.thinkingDetails.set(threadId, detail);
    } else {
      this.thinkingThreads.delete(threadId);
      this.thinkingDetails.delete(threadId);
      this.streamingDrafts.delete(threadId);
    }
    for (const fn of this.activityListeners) {
      fn({ type: "thinking", threadId, busy, detail });
    }
  }

  private emitStreamDelta(threadId: string, content: string, reasoning: string): void {
    if (!threadId || threadId === "router") return;
    this.streamingDrafts.set(threadId, { content, reasoning });
    for (const fn of this.activityListeners) {
      fn({ type: "stream_delta", threadId, content, reasoning });
    }
  }

  /** 获取指定会话正在流式吐字中的实时草稿与思考流（供 /sync 轮询与切页恢复） */
  getThreadStreaming(threadId: string): { content: string; reasoning: string } | null {
    return this.streamingDrafts.get(threadId) ?? null;
  }

  /** 指定会话当前是否有尚在处理中的推理或后台任务 */
  isThreadBusy(threadId: string): boolean {
    if (this.thinkingThreads.has(threadId)) return true;
    if (this.hasActiveTaskForUiThread(threadId)) return true;
    if (
      this.jobs
        .list()
        .some((j) => j.owner === "router" && j.status === "running" && (j.threadId ?? "default") === threadId)
    ) {
      return true;
    }
    return false;
  }

  /** 检查某个前端会话自身、或由它派出去的后台 Worker 是否仍在排队/运行 */
  private hasActiveTaskForUiThread(uiThread: string): boolean {
    for (const t of this.tasks.values()) {
      if (
        (t.status === "running" || t.status === "queued") &&
        (t.threadId === uiThread || t.originThreadId === uiThread)
      ) {
        return true;
      }
    }
    return false;
  }

  getThreadThinking(threadId: string): string | undefined {
    if (!this.isThreadBusy(threadId)) return undefined;
    return this.thinkingDetails.get(threadId) ?? "正在思考…";
  }

  private emitReply(threadId: string, text: string, reasoning?: string): void {
    const at = Date.now();
    this.streamingDrafts.delete(threadId);
    this.appendTranscript(threadId, {
      role: "assistant",
      content: text,
      ...(reasoning ? { reasoning } : {}),
      at,
    });
    for (const fn of this.replyListeners) fn({ threadId, text, reasoning, at });
  }

  private transcriptKey(threadId: string): string {
    return `ui__${threadId}`;
  }

  private loadTranscript(threadId: string): ChatMessage[] {
    let list = this.transcripts.get(threadId);
    if (!list) {
      const savedUi = this.sessions?.load(this.transcriptKey(threadId)) ?? [];
      list = savedUi.length > 0 ? savedUi : [...this.historyFor(threadId)];
      this.transcripts.set(threadId, list);
    }
    return list;
  }

  private appendTranscript(threadId: string, msg: ChatMessage): void {
    if (!threadId || threadId === "router") return;
    const list = this.loadTranscript(threadId);
    list.push(msg);
    this.transcripts.set(threadId, list);
    this.sessions?.save(this.transcriptKey(threadId), list);
  }

  /** 供客户端查询所有已知会话列表 */
  listSessionSummaries(): {
    threadId: string;
    updatedAt: number;
    messages: number;
    preview: string;
    archived: boolean;
  }[] {
    const map = new Map<
      string,
      { threadId: string; updatedAt: number; messages: number; preview: string; archived: boolean }
    >();
    for (const meta of this.sessions?.list() ?? []) {
      if (meta.threadId === "router") continue;
      const logical = meta.threadId.startsWith("ui__") ? meta.threadId.slice(4) : meta.threadId;
      if (logical.startsWith("th_") || logical.includes("__sub_")) continue;
      const existing = map.get(logical);
      if (!existing || meta.updatedAt > existing.updatedAt) {
        map.set(logical, { ...meta, threadId: logical, archived: this.archivedThreads.has(logical) });
      }
    }
    for (const [th, msgs] of this.transcripts.entries()) {
      if (th === "router" || th.startsWith("th_")) continue;
      const last = [...msgs].reverse().find((m) => m.role === "user") ?? msgs[msgs.length - 1];
      map.set(th, {
        threadId: th,
        updatedAt: Date.now(),
        messages: msgs.length,
        preview: (last?.content ?? "").slice(0, 60),
        archived: this.archivedThreads.has(th),
      });
    }
    return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 重命名会话（同步迁移聊天记录、Worker 历史、模型绑定与归档标记） */
  renameSession(
    oldThreadId: string,
    newThreadId: string,
  ): { ok: true } | { ok: false; error: string } {
    const from = oldThreadId.trim();
    const to = newThreadId.trim().replace(/^#+\s*/, "");
    if (!from || from === "default" || from === "router") {
      return { ok: false, error: "默认主会话不能重命名" };
    }
    if (!to || to === "router" || to.startsWith("th_") || to.startsWith("ui__")) {
      return { ok: false, error: "新会话名称不合法" };
    }
    if (from === to) return { ok: true };
    const existing = this.listSessionSummaries().some((s) => s.threadId === to);
    if (existing || this.transcripts.has(to)) {
      return { ok: false, error: `会话 #${to} 已存在` };
    }

    const uiMsgs = this.loadTranscript(from);
    this.transcripts.delete(from);
    this.transcripts.set(to, uiMsgs);
    this.sessions?.save(this.transcriptKey(to), uiMsgs);
    this.sessions?.remove(this.transcriptKey(from));

    const workerHist = this.historyFor(from);
    if (workerHist.length > 0) {
      this.histories.set(to, workerHist);
      this.sessions?.save(to, workerHist);
    }
    this.histories.delete(from);
    this.sessions?.remove(from);

    const boundModel = this.threadModels.get(from);
    if (boundModel) {
      this.threadModels.delete(from);
      this.threadModels.set(to, boundModel);
      this.saveThreadModelsToDisk();
    }
    if (this.archivedThreads.has(from)) {
      this.archivedThreads.delete(from);
      this.archivedThreads.add(to);
      this.saveArchivedSessionsToDisk();
    }
    for (const t of this.tasks.values()) {
      if (t.threadId === from) t.threadId = to;
      if (t.originThreadId === from) t.originThreadId = to;
    }
    for (const fn of this.activityListeners) {
      fn({ type: "session_renamed", oldThreadId: from, newThreadId: to });
    }
    return { ok: true };
  }

  /** 彻底删除会话（中止该会话在跑任务并物理清除磁盘聊天记录） */
  deleteSession(threadId: string): { ok: true } | { ok: false; error: string } {
    const clean = threadId.trim();
    if (!clean || clean === "default" || clean === "router") {
      return { ok: false, error: "默认主会话不能删除" };
    }
    for (const t of this.tasks.values()) {
      if (
        (t.threadId === clean || t.originThreadId === clean) &&
        (t.status === "running" || t.status === "queued")
      ) {
        this.abortTask(t.id, "会话已删除");
      }
    }
    this.transcripts.delete(clean);
    this.histories.delete(clean);
    this.sessions?.remove(this.transcriptKey(clean));
    this.sessions?.remove(clean);
    if (this.threadModels.delete(clean)) this.saveThreadModelsToDisk();
    if (this.archivedThreads.delete(clean)) this.saveArchivedSessionsToDisk();
    this.thinkingThreads.delete(clean);
    this.thinkingDetails.delete(clean);
    this.streamingDrafts.delete(clean);
    for (const fn of this.activityListeners) {
      fn({ type: "session_deleted", threadId: clean });
    }
    return { ok: true };
  }

  /** 供客户端拉取指定会话的完整展示消息 */
  getConversation(threadId: string): ChatMessage[] {
    return [...this.loadTranscript(threadId)];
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
    const task = this.createTask(
      origin.goal,
      origin.threadId,
      origin.modelTier ? { modelTier: origin.modelTier } : undefined,
    );
    this.taskOpts.set(task.id, opts);
    // 重跑后立刻把「剩下的中断任务」写回去，避免快照还指着已经重跑的那条
    this.persist();
    this.pump();
    return task;
  }

  /** 中止一个任务：在跑的下发中止信号，排队的直接标失败（否则它会一直占着会话） */
  abortTask(id: string, reason = "任务被中止"): boolean {
    const task = this.tasks.get(id);
    const controller = this.aborts.get(id);
    if (task) task.stoppedByPerson = true;
    if (controller) {
      controller.abort(reason);
      return true;
    }
    if (task && task.status === "queued") {
      task.status = "failed";
      task.result = reason;
      task.updatedAt = Date.now();
      this.emit(task);
      // 收尾时把自己的活交给 Router 兜底，免得「任务已完成、命令还在跑」时结果丢失
      this.handOffJobs(task);
      this.maybeConvergeThread(task.threadId);
      this.pump();
      return true;
    }
    return false;
  }

  /**
   * 事件入口（llm 形态的主路径），对应文章的 Fast Path / Slow Path：
   *
   *  程序层准入（零成本）→ 丢弃 / 仅记录 / 进候选
   *  候选事件先找订阅者：已订阅该 Thread 的 Worker 由程序直投（Fast Path）
   *  没有订阅者才唤醒 Router（Slow Path）
   *
   * 直通不唤醒 Router，但事件会留在观测环里，下一轮以概要出现——
   * 这是文章对「绕开 Router 会丢全局状态」那一处批评的补丁。
   */
  post(event: AgentEvent): void {
    // 先过来源闸：这条事件有多大资格当"工作依据"。
    // 闸在程序层，不花模型调用——群消息里 90% 的内容不该让助理思考一遍。
    // 已结束的任务能不能被这句话续起来。规则：人说话可以，bot/CI 不行；
    // 而且必须按**今天的**规则重新核对凭据——放宽过的条件不该被永久继承。
    // 先登记再判定：哪怕这条最后被丢弃，它也可能是别人要引用的那一句。
    // 只登记不参与判断，所以不影响准入。
    const messageId = this.inbox.record(event);
    if (event.source === "user" && event.text.trim()) {
      const targetTh = event.threadId ?? "default";
      if (this.archivedThreads.has(targetTh)) {
        this.setSessionArchived(targetTh, false);
      }
      this.appendTranscript(event.threadId ?? "default", {
        role: "user",
        content: event.text,
        ...(event.images?.length ? { images: event.images } : {}),
      });
      this.emitThinking(targetTh, true, "正在思考…");
    }
    // 事件带了项目就登记：同一个会话后续每一轮都沿用，不用每条消息都带
    if (event.threadId && typeof event.meta?.project === "string") {
      this.setScope(event.threadId, { project: event.meta.project });
    }
    void messageId;
    const resume = this.findResumable(event);
    const verdict = resume
      ? { strength: "explicit" as const, reason: resume.reason }
      : gate(event, this.intake, {
          hasOpenTicket: event.threadId ? this.hasActiveTask(event.threadId) : false,
        });
    if (verdict.strength === "none") {
      this.ledger.record({
        triggerId: event.triggerId ?? event.id,
        threadId: event.threadId,
        strength: verdict.strength,
        decision: "ignore",
        reason: verdict.reason,
      });
      return;
    }
    // 推断型候选先看开关：没建立信任时连评估都不做，免得"本会接受"变成实际动作
    if (verdict.strength === "inferred" && this.intake.mode === "off") {
      this.ledger.record({
        triggerId: event.triggerId ?? event.id,
        threadId: event.threadId,
        strength: verdict.strength,
        decision: "stop",
        reason: `${verdict.reason}；候选处置为 off`,
      });
      return;
    }
    // 幂等：同一来源消息被重连/webhook 重投时只能产生一个任务。
    // 交给模型判断是不可靠的——它每次都认为"这是个新请求"。
    if (!this.ledger.claim(event.triggerId ?? event.id)) {
      this.ledger.record({
        triggerId: event.triggerId ?? event.id,
        threadId: event.threadId,
        strength: verdict.strength,
        decision: "ignore",
        reason: "重复投递，已处理过",
      });
      return;
    }

    const admission = this.admit(event);
    if (admission === "ignore") {
      this.ledger.record({
        triggerId: event.triggerId ?? event.id,
        threadId: event.threadId,
        strength: verdict.strength,
        decision: "ignore",
        reason: "被程序层判为噪音",
      });
      return;
    }

    if (this.mode !== "llm") {
      if (admission === "observe") {
        this.record(event, 0);
        return;
      }
      void this.ingest(event).catch(() => {});
      return;
    }

    // 观察模式下的推断候选：只记"本会接受"，不真的派活。
    // 这是它有意义的唯一方式——否则观察模式和关闭没有区别，什么也看不到。
    if (verdict.strength === "inferred" && this.intake.mode === "observe") {
      this.ledger.record({
        triggerId: event.triggerId ?? event.id,
        threadId: event.threadId,
        strength: verdict.strength,
        decision: "accept",
        wouldAccept: true,
        reason: `${verdict.reason}；候选处置为 observe，仅记录不派活`,
      });
      return;
    }

    this.recordMandate(event, verdict);

    const delivered = admission === "observe" ? 0 : this.deliverToSubscribers(event);
    if (delivered === 0) {
      this.ledger.record({
        triggerId: event.triggerId ?? event.id,
        threadId: event.threadId,
        strength: verdict.strength,
        decision: admission === "observe" ? "stop" : "accept",
        reason: verdict.reason,
      });
    }
    this.record(event, delivered);
    if (delivered > 0) return; // Fast Path：程序已经送到，不再花一次模型调用
    if (admission === "observe") return; // 只记录，不打扰模型
    // 命中「可以先做一遍」的规则：不等模型判断，直接起一个投机任务。
    // 只在 auto 下发生——observe 的意义是"先看它想干什么"，那就不能真干。
    if (verdict.strength === "inferred" && this.intake.mode === "auto") {
      const rules = (this.intake.rules ?? []).filter(
        (r) => r.speculative === true && (verdict.ruleIds ?? []).includes(r.id),
      );
      if (rules.length > 0) {
        const { draft } = this.speculate(
          `先自己判断并做一遍：${event.text}`,
          event.threadId ?? "default",
          rules.map((r) => r.id),
        );
        this.ledger.record({
          triggerId: event.triggerId ?? event.id,
          threadId: event.threadId,
          strength: verdict.strength,
          decision: "accept",
          reason: `${verdict.reason}；命中 ${rules.map((r) => r.id).join("、")}，已投机执行（草稿 ${draft.id}）`,
        });
        return;
      }
    }
    this.ensureRouterSession().offer(event);
  }

  /**
   * 这句话是不是在续一个已经结束的任务。
   *
   * 三个条件缺一不可：同一个会话里有过任务、那句话是人说的（bot/CI 不唤醒
   * 已结束的活）、凭据按今天的规则仍然成立。被本人叫停过的不算——那是明确
   * 不想干了，不能因为他又说了一句话就自己复活。
   */
  private findResumable(event: AgentEvent): { reason: string } | undefined {
    if (!event.threadId) return undefined;
    if (event.meta?.bot === true) return undefined;
    const sender = typeof event.meta?.sender === "string" ? event.meta.sender : undefined;
    if (sender && /\[bot\]$/i.test(sender)) return undefined;
    if (event.source === "timer" || event.source === "watchdog" || event.source === "callback") return undefined;

    let found: Task | undefined;
    for (const task of this.tasks.values()) {
      if (task.threadId !== event.threadId || task.hidden) continue;
      if (task.status !== "done" && task.status !== "failed") continue;
      if (task.stoppedByPerson) continue;
      if (!task.mandate) continue;
      if (!found || task.updatedAt > found.updatedAt) found = task;
    }
    if (!found?.mandate) return undefined;

    const check = revalidate(found.mandate, this.intake);
    if (!check.ok) {
      // 续不上要说清为什么，否则用户只会看到"消息被无视了"
      this.ledger.record({
        triggerId: event.triggerId ?? event.id,
        threadId: event.threadId,
        strength: "none",
        decision: "stop",
        reason: `想续接 ${found.id} 但凭据复核失败：${check.reason}`,
      });
      return undefined;
    }
    return { reason: `续接该会话已结束的任务 ${found.id}（${check.reason}）` };
  }

  /**
   * 换一套准入策略。版本变了要告诉常驻会话哪些在办的活受影响——
   * 不是立刻撤销它们（正在干的事不该被无故打断），而是让它知道
   * "这条活是按旧规则放的，规则改过了"。
   */
  setIntake(policy: IntakePolicy): { version: string; affected: string[] } {
    // 先自检再落地：写错的规则要么恒不命中、要么恒命中，两种都是静默的，
    // 落地以后用户只会看到「配了规则反而不对」，查不出是哪条。
    const problems = validateRules(policy.rules ?? []);
    if (problems.length > 0) {
      throw new Error(`准入规则有 ${problems.length} 处问题，未生效：\n- ${problems.join("\n- ")}`);
    }
    const next = { ...DEFAULT_INTAKE, ...policy };
    const nextVersion = policyVersion(next);
    const changed = nextVersion !== this.intakeVersion;
    this.intake = next;
    this.intakeVersion = nextVersion;
    if (!changed) return { version: nextVersion, affected: [] };

    const affected: string[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== "queued" && task.status !== "running") continue;
      if (!task.mandate) continue;
      const check = revalidate(task.mandate, next);
      if (!check.ok) affected.push(`${task.id}（${check.reason}）`);
    }
    if (affected.length > 0) {
      this.ensureRouterSession().offer(
        createEvent("user", `[策略变更] 以下在办任务的授权凭据已不成立：${affected.join("；")}。它们可以继续做完，但不要据此派生新的动作。`, {
          meta: { policyChange: true, mute: false },
        }),
      );
    }
    return { version: nextVersion, affected };
  }

  /** 放行即留凭据：任务创建时取这份快照，事后能回答"凭什么" */
  private recordMandate(
    event: AgentEvent,
    verdict: { strength: string; reason: string; ruleIds?: string[] },
  ): void {
    this.mandates.set(event.threadId ?? "default", {
      triggerId: event.triggerId ?? event.id,
      strength: verdict.strength === "inferred" ? "inferred" : "explicit",
      reason: verdict.reason,
      // 命中哪条规则要落进凭据：续做时得确认这些规则现在还开着，
      // 否则「按旧规则放行的活」会被永久继承
      ruleIds: verdict.ruleIds,
      via: event.source,
      sender: typeof event.meta?.sender === "string" ? event.meta.sender : undefined,
      mode: this.intake.mode,
      policyVersion: this.intakeVersion,
      at: Date.now(),
    });
  }

  /** 会话 → 记忆作用域。由入口在事件带 project 时登记，没登记就用全局 */
  private scopes = new Map<string, { role?: string; project?: string }>();

  /** 登记一个会话的作用域（入口拿到 meta.project 时调用，只登记不覆盖已有更具体的） */
  setScope(threadId: string, scope: { role?: string; project?: string }): void {
    const prev = this.scopes.get(threadId);
    this.scopes.set(threadId, { role: scope.role ?? prev?.role, project: scope.project ?? prev?.project });
  }

  /**
   * 取这个会话的作用域。
   *
   * 优先用登记过的；没登记就退化为全局——不能凭会话名猜项目，
   * 猜错比不知道更坏（记忆会被写到别的项目名下）。
   */
  scopeFor(threadId: string): { role?: string; project?: string } {
    return this.scopes.get(threadId) ?? {};
  }

  /** 该会话是不是已有在办的活（准入表用它区分"跟进"和"新话题"） */
  hasOpenTicket(threadId: string): boolean {
    return this.hasActiveTask(threadId);
  }

  /** 最近的准入判定（CLI /intake、排查"这条为什么没理"用） */
  recentIntake(limit = 12) {
    return this.ledger.list(limit);
  }

  /**
   * 订阅：某个 Thread 有 Worker 在跑时，把它后续的事件交给程序直投。
   * 返回取消函数。同一个 Thread 允许多个订阅（多对多），也允许一个订阅关心多个 Thread。
   */
  subscribeThread(
    threadId: string,
    deliver: (event: AgentEvent) => void | Promise<void>,
    id = `sub_${threadId}_${Math.random().toString(36).slice(2, 6)}`,
  ): () => void {
    return this.eventBus.subscribe({ id, threadId, deliver });
  }

  /** 把事件交给订阅者；返回实际投递了几个（0 = 没人订阅，需要 Router 判断） */
  private deliverToSubscribers(event: AgentEvent): number {
    const subs = this.eventBus.subscriptionsFor(event.threadId);
    if (subs.length === 0) return 0;
    for (const sub of subs) {
      try {
        const out = sub.deliver(event);
        if (out && typeof (out as Promise<void>).catch === "function") {
          (out as Promise<void>).catch(() => {});
        }
      } catch {
        // 单个订阅者出错不能挡住其它订阅者
      }
    }
    return subs.length;
  }

  /** 记一条观测：Router 即使没参与判断，也知道发生过什么 */
  private record(event: AgentEvent, deliveredTo: number): void {
    const item: ObservedEvent = {
      id: event.id,
      source: event.source,
      text: event.text,
      threadId: event.threadId,
      at: event.createdAt,
      deliveredTo,
    };
    this.observed.push(item);
    if (this.observed.length > 200) this.observed.splice(0, this.observed.length - 200);
    if (deliveredTo === 0) return;
    if (this.routerSession) this.routerSession.noteBypassed(event, deliveredTo);
    else this.pendingBypassed.push(item);
  }

  /** 最近观测到的直通事件（RouterSession 的 read_events 用） */
  private recentEvents(limit: number): ObservedEvent[] {
    return this.observed.filter((e) => e.deliveredTo > 0).slice(-limit);
  }

  /** 某个会话最近一个任务（直通时沿用它的下发参数） */
  private lastTaskIdOf(threadId: string): string | undefined {
    let found: string | undefined;
    let latest = -1;
    for (const t of this.tasks.values()) {
      if (t.threadId !== threadId || t.groupId) continue;
      if (t.createdAt >= latest) {
        latest = t.createdAt;
        found = t.id;
      }
    }
    return found;
  }

  /** 懒创建常驻会话：program 形态下永远不会被创建 */
  private ensureRouterSession(): RouterSession {
    if (!this.routerSession) {
      const toolContext = this.agentDefaults.toolContext;
      const registry = this.agentDefaults.registry;
      this.routerSession = new RouterSession({
        llm: this.fastLLM(),
        visionLlm: this.modelHub ? this.modelHub.forRole("vision") : undefined,
        resolveThreadLlm: (th) => {
          if (!th || !this.modelHub) return undefined;
          const bound = this.threadModels.get(th);
          return bound ? this.modelHub.resolve(bound) : undefined;
        },
        sessions: this.sessions,
        contextBudget: this.contextBudget,
        maxSteps: this.routerMaxSteps,
        jobs: this.jobs,
        tools:
          registry && toolContext
            ? { registry, context: toolContext, permissions: this.agentDefaults.permissions }
            : undefined,
        recentEvents: (limit) => this.recentEvents(limit),
        policy: () => ({
          version: this.intakeVersion,
          mode: this.intake.mode,
          rules: this.intake.rules ?? [],
          allowedSenders: this.intake.allowedSenders,
        }),
        notes: async (query, threadId) => (await this.resolveNotes(query, threadId)) ?? [],
        onUserExchange: ({ userText, assistantText, threadId }) => {
          this.memoryExtractor?.scheduleExchange({
            userText,
            assistantText,
            threadId,
            scope: threadId ? this.scopeFor(threadId) : undefined,
          });
        },
        onStream: ({ threadId, content, reasoning }) => {
          this.emitStreamDelta(threadId, content, reasoning);
        },
        reply: (text, threadId, reasoning) => {
          const targetThread = threadId ?? "default";
          // 自己说的话也进账本：别人回它的时候，"回复了谁"才指得回来
          const id = `agent_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          this.inbox.add({
            id,
            threadId: targetThread,
            source: "user",
            text,
            at: Date.now(),
            outgoing: true,
          });
          this.emitReply(targetThread, text, reasoning);
          this.onReply?.(text, this.lastTurnInfo ?? { batch: 1, steps: 0, dispatched: [], replied: true });
        },
        inbox: this.inbox,
        drafts: {
          list: () => this.drafts.list(),
          get: (id: string) => this.drafts.get(id),
          adoptDraft: (id: string) => this.adoptDraft(id),
          dropDraft: (id: string) => this.dropDraft(id),
        },
        dispatch: (goal, threadId, modelTier, originThreadId) =>
          this.dispatchFromRouter(goal, threadId, modelTier, originThreadId),
        listTasks: () => [...this.tasks.values()].filter((t) => !t.hidden),
        getTask: (id) => this.tasks.get(id),
        // 任务在跑 → 立即注入（下一步就看得到）；还在排队 → 排进队列，等轮到它
        steer: (id, note) => this.guideTask(id, note) || this.steerTask(id, note),
        cancel: (id) => this.abortTask(id),
        onTurn: (info) => {
          this.lastTurnInfo = info;
          // 注意：onTurn 在 runBatch 内部触发时 routerSession.running 尚未置空，
          // 不能判断 routerSession.busy（恒为 true！），必须只看队列剩余事件与关联在跑任务。
          for (const th of [...this.thinkingThreads]) {
            const queued = this.routerSession?.hasQueuedForThread(th) ?? false;
            const routerJobRunning = this.jobs
              .list()
              .some((j) => j.owner === "router" && j.status === "running" && (j.threadId ?? "default") === th);
            if (!this.hasActiveTaskForUiThread(th) && !queued && !routerJobRunning) {
              this.emitThinking(th, false);
            }
          }
          this.onRouterTurn?.(info);
        },
        onError: (err, errThread) => {
          for (const th of [...this.thinkingThreads]) {
            if (!this.hasActiveTaskForUiThread(th)) this.emitThinking(th, false);
          }
          if (errThread) {
            this.emitReply(
              errThread,
              `⚠️ 模型请求失败：${err.message}\n（请检查 ~/.pocketagent/config.json 中模型提供商的 baseUrl 与密钥是否可用）`,
            );
          }
          this.onRouterError?.(err);
        },
        eventInbox: this.eventInbox,
      });
      for (const item of this.pendingBypassed.splice(0, this.pendingBypassed.length)) {
        this.routerSession.noteBypassed(
          createEvent((item.source as AgentEvent["source"]) ?? "user", item.text, {
            threadId: item.threadId,
            createdAt: item.at,
          }),
          item.deliveredTo,
        );
      }
    }
    return this.routerSession;
  }

  private lastTurnInfo?: RouterTurnInfo;

  /** 还有活没干完（含 Router 自己正在思考的那一轮） */
  isBusy(): boolean {
    if (this.routerSession?.busy) return true;
    for (const t of this.tasks.values()) {
      if (t.status === "running" || t.status === "queued") return true;
    }
    return false;
  }

  /** Router 派活：没指定会话就自动开一个，保证不同话题并行 */
  private dispatchFromRouter(
    goal: string,
    threadId?: string,
    modelTier?: string,
    originThreadId?: string,
  ): Task {
    const thread = threadId || `th_${++this.autoThreadSeq}`;
    const task = this.createTask(goal, thread, {
      ...(modelTier ? { modelTier } : {}),
      ...(originThreadId ? { originThreadId } : {}),
    });
    this.taskOpts.set(task.id, {
      ...this.agentDefaults,
      ...(modelTier ? { modelTier } : {}),
    });
    this.emitThinking(originThreadId ?? thread, true, "正在后台执行任务…");
    this.pump();
    return task;
  }

  /**
   * 给在跑的任务追加要求：不打断当前步，而是在同一会话里排一条后续指令。
   * 会话是串行的，所以它会拿到前一步的完整结果接着做。
   */
  steerTask(id: string, note: string): boolean {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (task.status !== "running" && task.status !== "queued") return false;
    this.memoryExtractor?.scheduleSteer({
      note,
      taskGoal: task.goal,
      threadId: task.threadId,
      scope: this.scopeFor(task.threadId),
    });
    const followTask = this.createTask(
      `补充要求（在上一件事的基础上调整）：${note}`,
      task.threadId,
      task.originThreadId ? { originThreadId: task.originThreadId } : undefined,
    );
    this.taskOpts.set(followTask.id, this.taskOpts.get(id) ?? this.agentDefaults);
    this.emitThinking(task.originThreadId ?? task.threadId, true, "正在执行补充要求…");
    this.pump();
    return true;
  }

  /**
   * 立即纠偏：不排新任务、不打断当前步，但下一次模型决策前一定看得到。
   * 与 steerTask 的区别要立住——排队适合「又想到一件事」，注入适合
   * 「你跑偏了/先别再试了」，后者等这一轮结束就太晚了。
   */
  guideTask(id: string, note: string): boolean {
    const queue = this.guidance.get(id);
    const task = this.tasks.get(id);
    if (!queue || !task || task.status !== "running") return false;
    queue.push(note);
    this.traceFor(id).push({ kind: "note", name: "steer", summary: note });
    this.memoryExtractor?.scheduleSteer({
      note,
      taskGoal: task.goal,
      threadId: task.threadId,
      scope: this.scopeFor(task.threadId),
    });
    return true;
  }

  /** 任务进展留痕（监督者与 read_task 取证用） */
  getTrace(id: string, limit?: number): TraceEntry[] {
    const trace = this.traces.get(id);
    if (!trace) return [];
    return limit ? trace.recent(limit) : trace.all();
  }

  /** 某个任务是否只是原地打转（程序可判的粗指标，供监督者参考） */
  looksStuck(id: string): boolean {
    return this.traces.get(id)?.looksRepetitive() ?? false;
  }

  /**
   * 上次「实质进展」的时间。
   * 注意不是「上次有动作」——反复重试同一条失败命令不算进展，
   * 否则一个死循环会一直显得很忙，Watchdog 永远不响。
   */
  lastProgressAt(id: string): number {
    return this.traces.get(id)?.lastProgressAt ?? 0;
  }

  private traceFor(id: string): TaskTrace {
    let trace = this.traces.get(id);
    if (!trace) {
      trace = new TaskTrace();
      this.traces.set(id, trace);
    }
    return trace;
  }

  /**
   * 任务收尾时把「还没人消费」的后台作业接管过来。
   * 在跑的登记成 orphan，等它结束时补投；已经结束但没读走的立刻补投。
   * 少了这一步，用户在「任务已完成、命令还在跑」的窗口里永远等不到结果。
   */
  private handOffJobs(task: Task): void {
    if (this.mode !== "llm") return;
    const replyThread = task.originThreadId ?? task.threadId;
    const done: JobInfo[] = [];
    for (const job of this.jobs.list()) {
      if (job.owner !== task.id || job.consumed) continue;
      if (job.status === "running") {
        this.orphanJobs.set(job.id, {
          taskId: task.id,
          threadId: replyThread,
          since: Date.now(),
        });
      } else {
        done.push(job);
      }
    }
    // 一次汇总成一条事件：三条结果分别投会把会话刷成三问三答
    if (done.length) this.deliverJobResults(done, task.id, replyThread);
  }

  /**
   * 每个任务现在在等什么（`/tasks` 与 read_task 用）。
   * 不是存下来的字段，是从任务状态与作业表现场算的——见 `src/stage.ts`。
   */
  stages(): { task: Task; view: ReturnType<typeof deriveStage> }[] {
    const all = this.jobs.list();
    return this.listTasks().map((task) => ({
      task,
      view: deriveStage(task, all.filter((j) => j.owner === task.id)),
    }));
  }

  /**
   * 收尾中的后台命令有个上限（`BACKGROUND_GRACE_MS`）。
   *
   * 主体已经结束、执行者已经走了，这些作业没有任何东西会来看它：不扫的话
   * 一个 `tail -f` 能挂到进程重启，而用户以为早就完事了。超时就掐掉并补投结果，
   * 让"超时被终止"这件事本身成为一条可见的事实，而不是悄悄消失。
   */
  reapBackground(capMs = BACKGROUND_GRACE_MS): string[] {
    const now = Date.now();
    const killed: string[] = [];
    for (const [jobId, orphan] of [...this.orphanJobs]) {
      if (now - orphan.since < capMs) continue;
      const job = this.jobs.get(jobId);
      if (!job || job.status !== "running") {
        // 已经结束的交给 onSettled 补投，这里只把账清了
        if (job && job.status !== "running") this.orphanJobs.delete(jobId);
        continue;
      }
      this.jobs.stop(jobId, "收尾期后台命令超过时间上限");
      killed.push(jobId);
    }
    return killed;
  }

  /** 补投一条没人认领的作业结果，交回常驻会话决定怎么说 */
  private deliverJobResult(job: JobInfo, taskId: string, threadId?: string): void {
    this.deliverJobResults([job], taskId, threadId);
  }

  private deliverJobResults(jobs: JobInfo[], taskId: string, threadId?: string): void {
    if (this.mode !== "llm") return;
    for (const job of jobs) {
      // 标记已认领：否则下一次 handOff 会重复投同一条
      this.jobs.claim(job.id);
    }
    const body = jobs.map((job) => renderJobEvent(job)).join("\n\n");
    this.ensureRouterSession().offer(
      createEvent(
        "callback",
        `任务 ${taskId} 收尾时仍有作业在跑，现已结束（共 ${jobs.length} 个）：\n${body}`,
        { threadId, meta: { jobIds: jobs.map((j) => j.id), taskId } },
      ),
    );
  }

  /** 把任务结果作为 callback 事件送回常驻会话，由它决定是否向用户汇报 */
  /**
   * 投机执行：先在后台干一遍，结果进草稿区。
   *
   * 只给 `readOnly` 的活开这个口子。理由很硬：采用率天然不高，而"改过的文件"
   * 没法靠一句"不要了"撤销——回滚逻辑永远比干活逻辑长，且一定会漏。
   *
   * 任务标 hidden：它不该出现在 /tasks 的任务表里冒充一件"用户要的事"，
   * 真正出面的是草稿区。
   */
  speculate(goal: string, threadId: string, ruleIds: string[] = []): { draft: Draft; task: Task } {
    const task = this.createTask(goal, threadId, { hidden: true, speculative: true });
    const draft = this.drafts.open({ threadId, goal, taskId: task.id, ruleIds });
    task.draftId = draft.id;
    task.mandate = {
      strength: "inferred",
      reason: `命中规则 ${ruleIds.join("、") || "（未命名）"}，按投机策略先做一遍`,
      via: "speculative",
      mode: this.intake.mode,
      policyVersion: this.intakeVersion,
      ruleIds,
      at: Date.now(),
    };
    this.taskOpts.set(task.id, {});
    this.pump();
    return { draft, task };
  }

  /**
   * 采用草稿：结果转正，作为一次正式结果交回会话。
   * 失败要说清为什么失败——"采用不了"和"没这份草稿"是两件事。
   */
  adoptDraft(draftId: string): { ok: boolean; reason?: string; draft?: Draft } {
    const draft = this.drafts.get(draftId);
    if (!draft) return { ok: false, reason: `没有草稿 ${draftId}（可能已过期或已处理）` };
    if (draft.status === "running") return { ok: false, reason: "还在跑，等它出来再说" };
    if (draft.status !== "ready") return { ok: false, reason: `草稿状态是 ${draft.status}，不能采用` };
    const adopted = this.drafts.adopt(draftId);
    if (!adopted) return { ok: false, reason: "采用失败" };
    const task = this.tasks.get(draft.taskId);
    if (task) {
      task.hidden = false; // 转正：从此是一件真的发生过的事
      task.speculative = false;
      this.emit(task);
      this.notifyRouter(task);
    }
    return { ok: true, draft: adopted };
  }

  /** 丢掉草稿：连带停掉还在跑的任务，别白烧算力 */
  dropDraft(draftId: string): { ok: boolean; reason?: string } {
    const draft = this.drafts.get(draftId);
    if (!draft) return { ok: false, reason: `没有草稿 ${draftId}` };
    if (draft.status === "running") this.abortTask(draft.taskId);
    this.drafts.drop(draftId);
    return { ok: true };
  }

  /** 草稿超期清理：挂在调度循环里顺带做，不另造定时器 */
  expireDrafts(): number {
    const gone = this.drafts.expire();
    for (const draft of gone) {
      if (draft.status === "running") this.abortTask(draft.taskId);
    }
    return gone.length;
  }

    private notifyRouter(task: Task, source: "task" | "follow-up" = "task"): void {
    if (this.mode !== "llm") return;
    const session = this.routerSession ?? this.ensureRouterSession();
    const replyThread = task.originThreadId ?? task.threadId;
    const ok = task.status === "done";
    const head =
      source === "follow-up"
        ? `用户往会话 ${task.threadId} 补了一条，已排入队列：${task.goal.slice(0, 120)}`
        : ok
          ? `任务完成（会话 ${task.threadId}）：${task.goal.slice(0, 120)}`
          : `任务失败（会话 ${task.threadId}）：${task.goal.slice(0, 120)}`;
    const body = ok ? task.result ?? "" : `错误：${task.result ?? "未知"}`;
    session.offer(
      createEvent("callback", `${head}\n${body}`, {
        threadId: replyThread,
        meta: { taskId: task.id, status: task.status },
      }),
    );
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

    const result = await compactHistory(history, this.fastLLM(), this.contextBudget);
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
      // 终端/脚本直接输入的没有外部事件，按"本人直接下达"记一份凭据，
      // 免得同一份任务表里一半有授权、一半没有，读的时候还得猜
      mandate: this.mandates.get(threadId) ?? {
        strength: "explicit",
        reason: "本人直接下达",
        via: "terminal",
        mode: this.intake.mode,
        at: Date.now(),
      },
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
    const task = this.createTask(
      text,
      threadId,
      opts.modelTier ? { modelTier: opts.modelTier } : undefined,
    );
    this.taskOpts.set(task.id, opts);
    if (!task.hidden) this.emitThinking(threadId, true, "正在执行任务…");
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
    origin?: AgentEvent,
  ): Promise<PlanSubmitResult> {
    // 带来源事件时先走去重与凭据登记：program 形态没有常驻会话，
    // 但不能因此变成"谁发来的都不知道"的入口。
    const triggerId = origin ? origin.triggerId ?? origin.id : undefined;
    if (origin && triggerId && !this.ledger.claim(triggerId)) {
      const existing = this.triggerTasks.get(triggerId);
      const task = existing ? this.tasks.get(existing) : undefined;
      this.ledger.record({
        triggerId,
        threadId,
        strength: "explicit",
        decision: task ? "stop" : "ignore",
        reason: "重复投递，已处理过",
      });
      // 重投不产生新计划，回一个单任务计划让调用方能照常渲染
      const plan: TaskPlan = { goals: [task?.goal ?? text], from: "single" };
      return { tasks: task ? [task] : [], plan };
    }
    if (origin) {
      const verdict = gate(origin, this.intake, { hasOpenTicket: this.hasActiveTask(threadId) });
      if (verdict.strength !== "none") this.recordMandate(origin, verdict);
    }
    const plan = await this.plan(text, opts.notes);
    const tasks = this.submitPlan(plan, text, threadId, opts);
    if (origin && triggerId && tasks[0]) this.triggerTasks.set(triggerId, tasks[0].id);
    return { tasks, plan };
  }

  /** 只做规划，不派发；UI 需要先知道会拆成几个任务再决定怎么渲染 */
  async plan(text: string, notes?: string[]): Promise<TaskPlan> {
    return planTasks(text, { mode: this.plannerMode, llm: this.fastLLM(), notes });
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
    const triggerId = event.triggerId ?? event.id;

    // 同步入口也要去重：webhook 重投、脚本重试都会把同一条消息再送一遍，
    // 再造一个任务等于让同一件事并行干两遍（还会互相覆盖同一份会话历史）。
    if (!this.ledger.claim(triggerId)) {
      const existing = this.triggerTasks.get(triggerId);
      const task = existing ? this.tasks.get(existing) : undefined;
      this.ledger.record({
        triggerId,
        threadId,
        strength: "explicit",
        decision: task ? "stop" : "ignore",
        reason: task ? `重复投递，返回已有任务 ${task.id}` : "重复投递，已处理过",
      });
      if (task) return task;
    }

    // 同步入口也过一遍准入：否则从 HTTP / 脚本进来的任务会缺授权凭据，
    // 任务表里一半有据可查、一半查无实据。
    const verdict = gate(event, this.intake, { hasOpenTicket: this.hasActiveTask(threadId) });
    if (verdict.strength !== "none") this.recordMandate(event, verdict);
    const task = this.createTask(event.text, threadId);
    this.triggerTasks.set(triggerId, task.id);
    await this.runTask(task, {});
    return task;
  }

  /** 找空闲 Worker 并把队列里能跑的任务都发出去 */
  private pump(): void {
    // 每次调度顺带清一次超期的收尾期作业：调度本来就在动，不必再造一个定时器，
    // 也就不用担心测试里忘了 dispose 一个 interval。
    this.reapBackground();
    this.expireDrafts();
    for (const task of this.tasks.values()) {
      if (task.status !== "queued") continue;
      // 同一会话内串行：前一个任务没结束就不发下一个
      if (this.threadBusy.has(task.threadId)) continue;
      const worker = this.workers.find((w) => !this.workerBusy.has(w.id));
      if (!worker) return;
      void this.runTask(task, this.taskOpts.get(task.id) ?? {}, worker);
    }
  }

  /**
   * 同一会话串行的唯一入口。
   *
   * 队列路径（`pump`）本来就会跳过忙着的会话，但阻塞式入口 `ingest` 是直接调
   * `runTask` 的，没有这道闸——实测 8 条连发会同时起 3 个任务跑同一个会话，
   * 各自读同一份历史、各自写回去，最后只剩最后一份，用户看到的就是"发了六条，回得乱"。
   *
   * 所以串行放在这里，而不是各个调用点各写一遍：前一个没结束就排到它后面，
   * 拿到 Worker 的时机也顺延到那时，不会白占一个 Worker 名额干等。
   */
  private async runTask(task: Task, opts: RunOptions, preset?: WorkerHandle): Promise<void> {
    const prev = this.threadChain.get(task.threadId);
    if (prev) {
      task.status = "queued";
      this.emit(task);
    }
    // 关键：先把队尾换成"我在前一个之后跑"，再等它。
    // 若像先前那样各调用点自己 await 同一个 prev，六条同时到了就会一起放行。
    const run = (prev ?? Promise.resolve()).then(async () => {
      // 等的时候前一个任务可能刚把 Worker 名额用掉/释放，交给下面重新挑
      return this.runTaskExclusive(task, opts, preset);
    });
    const settled = run.then(
      () => {},
      () => {},
    );
    this.threadChain.set(task.threadId, settled);
    try {
      await run;
    } finally {
      // 只清掉自己那一格：后面排队的任务可能已经把新的 promise 放进去了
      if (this.threadChain.get(task.threadId) === settled) {
        this.threadChain.delete(task.threadId);
      }
    }
  }

  private async runTaskExclusive(
    task: Task,
    opts: RunOptions,
    preset?: WorkerHandle,
  ): Promise<void> {
    // 排队期间名额可能已被别人拿走：preset 只在还空着时才算数
    const worker =
      (preset && !this.workerBusy.has(preset.id) ? preset : undefined) ??
      this.workers.find((w) => !this.workerBusy.has(w.id));
    if (!worker) {
      // 没抢到 Worker：回队列，等别人释放
      task.status = "queued";
      this.emit(task);
      return;
    }

    this.workerBusy.add(worker.id);
    this.threadBusy.add(task.threadId);
    // Worker 开始干活就订阅这个 Thread：后续事件由程序直投，不再经 Router 转发
    this.ensureThreadSubscription(task.threadId);
    task.status = "running";
    task.workerId = worker.id;
    task.updatedAt = Date.now();
    this.emit(task);

    // 超预算才动手压缩：把早已聊完的部分压成摘要内联回来，
    // 而不是像以前那样 slice(-24) 静默丢掉用户的早期约定
    const history = await this.compactThread(task.threadId, !task.hidden);
    const controller = new AbortController();
    this.aborts.set(task.id, controller);
    const guidance = new GuidanceQueue();
    this.guidance.set(task.id, guidance);
    const trace = this.traceFor(task.id);

    // 记忆摘要每次现取：长期记忆可能在两轮之间变了
    const runOpts: RunOptions = {
      ...this.agentDefaults,
      ...opts,
      history,
      signal: controller.signal,
      // 全双工：Worker 的 run_shell 走后台作业，命令跑着的同时还能继续读文件/思考
      jobs: this.jobs,
      // 纠偏立即注入，不必等这一轮结束
      guidance,
      ownerId: task.id,
      // 记忆作用域按会话推：先看事件带没带项目，再看会话名，最后落到全局
      scope: this.scopeFor(task.threadId),
    };
    // 留痕：把原回调包一层，既不改变外部行为，又让监督者拿到事实
    const outerToolEvent = runOpts.onToolEvent;
    runOpts.onToolEvent = (event: ToolEvent) => {
      const uiThread = task.originThreadId ?? task.threadId;
      if (event.phase === "request") {
        this.emitThinking(uiThread, true, `等待授权：${event.summary || event.tool}`);
      } else if (event.phase === "allowed") {
        this.emitThinking(uiThread, true, event.summary || `调用 ${event.tool}`);
      }
      if (event.phase === "done" || event.phase === "error") {
        trace.push({
          kind: "tool",
          name: event.tool,
          summary: event.summary,
          output: event.output,
          failed: event.phase === "error",
        });
      }
      outerToolEvent?.(event);
    };
    if (!runOpts.notes) {
      try {
        runOpts.notes = await this.resolveNotes(task.goal, task.threadId);
      } catch {
        // 取不到记忆不影响干活
      }
    }

    let workerLlm: LLM | undefined;
    try {
      workerLlm = this.resolveTaskLLM(task, runOpts);
      if (workerLlm.modelName) task.modelUsed = workerLlm.modelName;
      task.result = await worker.run(task, workerLlm, this.working, runOpts);
      task.status = "done";

      history.push({ role: "user", content: task.goal });
      history.push({ role: "assistant", content: task.result });
      // 不再按条数截断：体积控制交给下一次任务开始前的 compactThread，
      // 这里存完整历史，压缩产生的摘要才能稳定复用（不至于每次重写）
      this.histories.set(task.threadId, history);
      // 子任务会话只是并行执行的内部切片，不落盘，避免污染 /sessions 列表
      if (!task.hidden) this.sessions?.save(task.threadId, history);
      // program 形态下消息不经过常驻 RouterSession，在这里补齐后台隐式提炼
      if (this.mode !== "llm" && !task.hidden && !task.speculative) {
        this.emitReply(task.threadId, task.result);
        this.memoryExtractor?.scheduleExchange({
          userText: task.goal,
          assistantText: task.result,
          threadId: task.threadId,
          scope: this.scopeFor(task.threadId),
        });
      }
    } catch (err) {
      task.status = "failed";
      task.result = err instanceof Error ? err.message : String(err);
    } finally {
      // modelName 是计划/链首标签；任务回执必须记下真正走到最后一步的模型，
      // 包括容灾后成功接棒的备选，或末站返回业务错误/网络失败的实际尝试者。
      const attemptedModel = workerLlm?.lastAttemptedModel;
      if (attemptedModel) task.modelUsed = attemptedModel;
      task.updatedAt = Date.now();
      this.workerBusy.delete(worker.id);
      this.threadBusy.delete(task.threadId);
      this.aborts.delete(task.id);
      this.taskOpts.delete(task.id);
      this.guidance.delete(task.id);
      this.emit(task);
      // 任务结束≠结果交付完成：没人认领的作业结果要交回 Router 补投
      this.handOffJobs(task);
      this.maybeConvergeThread(task.threadId);
      if (task.groupId) this.settleGroup(task);
      // 投机任务：结果进草稿区，只报一句"草稿好了"，绝不直接当结果交出去
      else if (task.speculative && task.draftId) {
        const draft = task.status === "done"
          ? this.drafts.ready(task.draftId, task.result ?? "")
          : (this.drafts.fail(task.draftId), undefined);
        if (draft) {
          this.ensureRouterSession().offer(
            createEvent("callback", `我已经先做了一遍（草稿 ${draft.id}）：${task.goal.slice(0, 100)}
这份结果还没被你确认，所以不算数。要采用就说一声，我把它转正；不要就丢掉。`, {
              threadId: task.originThreadId ?? task.threadId,
              meta: { draftId: draft.id, taskId: task.id, status: "draft_ready" },
            }),
          );
        }
      }
      // 子任务的结果先由聚合任务统一呈现，不单独惊动 Router
      else if (!task.hidden) this.notifyRouter(task);
      if (this.mode !== "llm" && !this.hasActiveTask(task.threadId)) {
        this.emitThinking(task.threadId, false);
      }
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
    this.notifyRouter(summary);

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
    // 没有在跑的活了就退订：Thread 空着时不该继续直投（否则新话题会被当成跟进）
    const off = this.subs.get(threadId);
    if (off) {
      off();
      this.subs.delete(threadId);
    }
  }

  /** 懒订阅：同一 Thread 只建一条订阅，重复调用无副作用 */
  private ensureThreadSubscription(threadId: string): void {
    if (this.mode !== "llm" || this.subs.has(threadId)) return;
    const off = this.subscribeThread(
      threadId,
      (event) => {
        const prevId = this.lastTaskIdOf(threadId);
        this.submit(
          event.text,
          threadId,
          (prevId && this.taskOpts.get(prevId)) || this.agentDefaults,
        );
      },
      `sub_${threadId}`,
    );
    this.subs.set(threadId, off);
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

/**
 * 默认程序层准入。文章里这一层是用来挡掉大部分噪音的确定性规则，
 * 与「语义层」互补：这里只回答「值不值得往下走」，不做任何语义判断。
 */
function defaultAdmission(event: AgentEvent): Admission {
  if (!event.text?.trim()) return "ignore";
  if (event.meta?.mute === true) return "observe";
  return "admit";
}
