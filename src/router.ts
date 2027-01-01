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
import { eventKey, type DurableEventInbox } from "./event-inbox.js";
import type { RunMemoryStore } from "./run-memory.js";
import { JobManager, renderJobEvent, type JobInfo } from "./jobs.js";
import { TaskTrace, type TraceEntry } from "./trace.js";
import { GuidanceQueue } from "./guidance.js";
import { DeferredToolCallError, type DeferredResumeState, type ToolEvent } from "./agent.js";
import {
  DeferredCheckpointStore,
  hashApprovalArgs,
  type DeferredCheckpoint,
  type DeferredDecision,
} from "./deferred-checkpoints.js";
import type { ApprovalTicket } from "./approvals.js";
import { ToolRegistry } from "./tools.js";
import { PermissionManager } from "./permissions.js";

/**
 * 投机草稿任务只挂只读工具：写文件/改文件/跑命令这类有副作用的东西根本不进注册表，
 * 模型想调也只会得到「没有此工具」——这是程序强制，不靠提示词自觉（DRAFT-01）。
 */
const SPECULATIVE_READONLY_TOOLS = new Set([
  "read_file",
  "list_dir",
  "memory_search",
  "vault_list",
  "vault_search",
  "vault_read",
  "load_skill",
  "web_search",
  "web_fetch",
]);

/**
 * 双层长期指令去重的比较规范化：与 run-memory 的指令写入规范化同形
 * （折叠空白、剥掉前导列表符号、trim），只用于「完全相同才过滤」的精确比较。
 */
function normalizeForDedup(text: string): string {
  return text.replace(/\s+/g, " ").trim().replace(/^[-*+•](?:\s+|$)/, "").trim();
}

/**
 * 投机任务的权限包装：策略判定（allow/deny、危险命令黑名单、会话级放行）与原实例完全一致，
 * 但审批回调被强制换成「立即拒绝」——草稿在后台静默试做，没有确认通道，
 * 任何 ask 级工具立即按拒绝返回，绝不弹窗、绝不产生 deferred 票据。
 * 以原型克隆实现：只替换审批回调，策略表与会话放行集合仍共享同一事实来源。
 */
function speculativePermissions(base: PermissionManager): PermissionManager {
  const wrapped = Object.assign(Object.create(PermissionManager.prototype) as PermissionManager, base);
  wrapped.setApprovalHandler(async () => "deny");
  wrapped.setBlockingApprovalHandler(async () => "deny");
  return wrapped;
}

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
  /** 跨 Run 记忆文件层（可选）：instructions / progress / reported，每轮注入并自动记录 */
  runMemory?: RunMemoryStore;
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
  /**
   * 延迟审批检查点存储（serve 传文件型 `DeferredCheckpointStore(stateDir/deferred.json)`）。
   * 不传时退回纯内存实例：进程内仍可挂起/恢复，但重启后丢失（测试与无状态调用点友好）。
   */
  deferredApprovals?: DeferredCheckpointStore;
  /**
   * 撤销 pending 的 deferred 审批票据（serve 接 `ApprovalBroker.cancelDeferred`）。
   * blocked 任务被 abortTask/删除会话时调用，保证迟到审批无法恢复已取消的任务。
   */
  onCancelDeferred?: (ticketId: string) => void;
  /** 任务因 ask 工具挂起为 blocked 时通知（观测/CLI/UI） */
  onDeferred?: (task: Task, ticketId: string) => void;
  /**
   * 已结束任务（done/failed）在任务表中的保留上限（默认 200）：
   * 超过后按 updatedAt 从旧到新淘汰，常驻进程的任务表/轨迹表不长 unlimited。
   * 活跃任务组的子任务与未过期草稿关联的任务受保护，不参与淘汰。
   */
  maxFinishedTasks?: number;
  /**
   * 低频维护间隔（默认 60_000ms）：周期执行 reapBackground 与 expireDrafts，
   * 让「安静期」也能回收收尾期作业与超期草稿；传 0 关闭（测试友好）。
   * 定时器 unref，不拖住进程退出。
   */
  maintenanceIntervalMs?: number;
  /**
   * serve 模式置 true：调度层 RouterSession 本地工具不做阻塞式审批等待（ADR-0011）。
   * ask 级工具直接回引导文案让模型 dispatch_worker 派给后台 Worker 发起授权，
   * 绝不产生孤儿 deferred 票据；CLI 保持缺省 false，保留终端原地 y/n 审批。
   */
  routerNonBlockingAsk?: boolean;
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
  private runMemory?: RunMemoryStore;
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
  /** 透传给 RouterSession 本地工具：serve 下 ask 级工具非阻塞引导（ADR-0011） */
  private routerNonBlockingAsk: boolean;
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
  readonly drafts = new DraftStore(undefined, undefined, (draft) => {
    // 容量淘汰挤出草稿时，还在跑的关联任务一并停掉，别让它空跑
    const task = this.tasks.get(draft.taskId);
    if (task && (task.status === "running" || task.status === "queued" || task.status === "blocked")) {
      // 容量淘汰是系统行为，不是用户叫停：不置 stoppedByPerson
      this.abortTask(task.id, "投机草稿超出上限被淘汰", { byPerson: false });
    }
  });
  /** 每个任务的进展留痕：监督者靠它判断「有没有实质进展」 */
  private traces = new Map<string, TaskTrace>();
  /** 每个任务的立即指示通道：纠偏下一步生效，不排队等这一轮结束 */
  private guidance = new Map<string, GuidanceQueue>();
  /** 延迟审批检查点（见 src/deferred-checkpoints.ts） */
  private deferredApprovals: DeferredCheckpointStore;
  private onCancelDeferred?: (ticketId: string) => void;
  private onDeferred?: (task: Task, ticketId: string) => void;
  /**
   * threadId -> 正在等待用户审批的票据 id。
   * blocked 任务已结束本轮 Run、不在 threadBusy 里，所以串行保护要单独记：
   * pump 跳过这些会话，Fast Path 事件/steer 排出的同会话任务都必须等恢复/取消后再轮到。
   */
  private deferredThreads = new Map<string, string>();
  /** taskId -> 等待中/恢复中的票据 id：取消与清理时据此定位检查点 */
  private deferredTaskTickets = new Map<string, string>();
  /** 已决定恢复、正在等 Worker 或正在跑恢复 Run 的任务/会话（恢复期间同会话仍不可并发） */
  private resumingTasks = new Set<string>();
  private resumingThreads = new Set<string>();
  /** resumeDeferredApproval 的等待者：恢复 Run 结束（done/failed/再次 blocked）后兑现 */
  private recoveryWaiters = new Map<string, () => void>();
  /**
   * 极窄竞态兜底：审批结果在检查点落盘之前就被同步决定（decide 先于 save 完成）时，
   * 先把 resolved 票据暂存在这里；检查点保存后立刻补一次 notifyApprovalResolved。
   */
  private earlyApprovalResolutions = new Map<string, ApprovalTicket>();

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
  /** 已结束任务保留上限（见 RouterOptions.maxFinishedTasks） */
  private maxFinishedTasks: number;
  /** 低频维护定时器（unref）：安静期也回收收尾期作业与超期草稿 */
  private maintenanceTimer?: NodeJS.Timeout;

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
    this.runMemory = opts.runMemory;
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
    this.deferredApprovals = opts.deferredApprovals ?? new DeferredCheckpointStore();
    this.onCancelDeferred = opts.onCancelDeferred;
    this.onDeferred = opts.onDeferred;
    this.maxFinishedTasks = opts.maxFinishedTasks ?? 200;
    this.routerNonBlockingAsk = opts.routerNonBlockingAsk ?? false;
    const maintenanceIntervalMs = opts.maintenanceIntervalMs ?? 60_000;
    if (maintenanceIntervalMs > 0) {
      // 与 pump() 里顺手做的是同两件事；单靠 pump 时安静进程永远不回收。
      // 必须 unref：不拖住没调 dispose() 的进程/测试退出。
      this.maintenanceTimer = setInterval(() => {
        this.reapBackground();
        this.expireDrafts();
      }, maintenanceIntervalMs);
      this.maintenanceTimer.unref?.();
    }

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
    const lines: string[] = [];
    if (this.notesProvider) {
      lines.push(...((await this.notesProvider({ query, threadId })) ?? []));
    } else {
      if (this.memoryStore) {
        const scope = threadId ? this.scopeFor(threadId) : undefined;
        // P19：预取远程查询向量并显式传递（免共享状态依赖）；失败时静默降级为本地特征哈希
        const queryVector = query.trim() ? await this.memoryStore.primeQueryVector(query) : null;
        lines.push(
          ...this.dedupePersonaAgainstInstructions(
            this.memoryStore.buildContextNotes(query, scope, { queryVector }),
          ),
        );
      }
      if (this.skills) {
        lines.push(...this.skills.buildCatalogLines());
      }
    }
    // 跨 Run 记忆（独立指令 / 任务进度 / 已报告清单）：每次 Run 现读，失败绝不阻断调度或干活
    if (this.runMemory) {
      try {
        lines.push(...this.runMemory.buildContext(threadId, { query }));
      } catch {
        // 记忆文件损坏/读取失败时降级为无跨 Run 记忆
      }
    }
    return lines.length > 0 ? lines : undefined;
  }

  /**
   * 双层长期指令去重（注入侧）：run_memory 的 instructions.md 每次运行都会整段注入，
   * 若「用户核心画像」（L1 persona）里躺着完全相同的句子，两节会重复出现。
   * 这里把画像小节中规范化后与指令文本完全相同的条目剔除；小节被剔空时连标题一起去掉。
   * 只按精确匹配过滤，不做模糊去重；指令读取失败时不过滤，保持原有注入行为。
   */
  private dedupePersonaAgainstInstructions(notes: string[]): string[] {
    if (!this.runMemory) return notes;
    let instructionTexts: Set<string>;
    try {
      instructionTexts = new Set(
        this.runMemory
          .listInstructions()
          .map((i) => normalizeForDedup(i.text))
          .filter((t) => t.length > 0),
      );
    } catch {
      return notes;
    }
    if (instructionTexts.size === 0) return notes;

    const PERSONA_HEADING = "【用户核心画像（常驻遵守）】";
    const out: string[] = [];
    let inPersona = false;
    let personaHeading = -1;
    for (const line of notes) {
      if (line === PERSONA_HEADING) {
        inPersona = true;
        personaHeading = out.length;
        out.push(line);
        continue;
      }
      if (line.startsWith("【")) inPersona = false;
      if (inPersona && line.startsWith("- [")) {
        const closeIdx = line.indexOf("] ");
        if (closeIdx > 0) {
          const content = normalizeForDedup(line.slice(closeIdx + 2));
          if (content && instructionTexts.has(content)) continue; // 与长期指令完全重复，跳过
        }
      }
      out.push(line);
    }
    // 画像小节被剔空时连标题一起省略，避免留一个空段落
    if (
      personaHeading >= 0 &&
      (personaHeading + 1 >= out.length || out[personaHeading + 1].startsWith("【"))
    ) {
      out.splice(personaHeading, 1);
    }
    return out;
  }

  /**
   * 给派出的任务附上来源会话的近期对话背景。
   * 用户常在派活前几轮里先交代约束（预算、地点、口味……），Worker 只拿到一句 goal
   * 时这些约束全部丢失；这里把来源 UI 会话最近几轮问答压平截断后作为一条 note 注入。
   * 只在 llm 形态启用（program 形态没有常驻会话背景可借）；恢复延迟审批时严禁调用——
   * 检查点里已带完整 messages，不得重拼 notes（ADR-0009）。
   */
  private buildOriginConversationNote(task: Task): string | undefined {
    if (this.mode !== "llm") return undefined;
    const uiThread = task.originThreadId ?? task.threadId;
    const transcript = this.loadTranscript(uiThread);
    const MAX_MESSAGES = 6;
    const MAX_PER_MESSAGE = 200;
    const MAX_TOTAL = 1200;
    const picked: string[] = [];
    let total = 0;
    for (let i = transcript.length - 1; i >= 0 && picked.length < MAX_MESSAGES; i--) {
      const msg = transcript[i];
      if (msg.role !== "user" && msg.role !== "assistant") continue;
      const text = (msg.content ?? "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      const clipped = text.slice(0, MAX_PER_MESSAGE);
      if (total + clipped.length > MAX_TOTAL) break;
      total += clipped.length;
      picked.unshift(`${msg.role === "user" ? "用户" : "助理"}：${clipped}`);
    }
    if (picked.length === 0) return undefined;
    return `【来源会话近期对话背景（仅供参考上下文，具体执行目标以当前 user 指令为准）】\n${picked.join("\n")}`;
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
    // 空帧是「清屏」信号：DISPATCH-01 拦截幻觉草稿后，SSE 客户端据此清掉屏幕上的半截假 taskId。
    // 空帧仍要广播给 activityListeners，只不留在草稿区里。
    if (!content && !reasoning) this.streamingDrafts.delete(threadId);
    else this.streamingDrafts.set(threadId, { content, reasoning });
    for (const fn of this.activityListeners) {
      fn({ type: "stream_delta", threadId, content, reasoning });
    }
  }

  /**
   * 该会话（或它派出的任务）是否正卡在审批上/恢复中。
   * 用于避免新事件/排队任务把“等待授权”的思考态覆盖成“正在思考…/正在执行任务…”。
   */
  private threadWaitingApproval(threadId: string): boolean {
    if (this.deferredThreads.has(threadId) || this.resumingThreads.has(threadId)) return true;
    for (const t of this.tasks.values()) {
      if (
        (t.status === "blocked" || this.resumingTasks.has(t.id)) &&
        (t.threadId === threadId || t.originThreadId === threadId)
      ) {
        return true;
      }
    }
    return false;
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
        (t.status === "running" || t.status === "queued" || t.status === "blocked") &&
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
    // 已报告清单：终态回复统一出口（RouterSession 回复与 program 模式 Worker 结果都会经过这里）
    try {
      this.runMemory?.recordReported(threadId, text, { kind: "reply", at });
    } catch {
      // 跨 Run 记忆写入失败不能影响用户收到回复
    }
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
      // 内部调度主干（router__<threadId>，ADR-0011）只是调度状态，绝不出现在会话侧栏
      if (meta.threadId.startsWith("router__")) continue;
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
    // 延迟审批：blocked/恢复中的会话标记与检查点里的任务快照也要跟着改名，
    // 否则恢复出来的任务会回到旧会话名、同会话串行保护也会脱靶。
    const deferredTicket = this.deferredThreads.get(from);
    if (deferredTicket) {
      this.deferredThreads.delete(from);
      this.deferredThreads.set(to, deferredTicket);
    }
    if (this.resumingThreads.delete(from)) this.resumingThreads.add(to);
    for (const rec of this.deferredApprovals.list()) {
      if (rec.task.threadId !== from && rec.task.originThreadId !== from) continue;
      this.deferredApprovals.update(rec.ticketId, {
        task: {
          ...rec.task,
          ...(rec.task.threadId === from ? { threadId: to } : {}),
          ...(rec.task.originThreadId === from ? { originThreadId: to } : {}),
        },
      });
    }
    // 「本会话总是允许」的工具放行按 threadId 记账，也要跟随会话改名迁移
    this.agentDefaults.permissions?.renameSessionAllowed(from, to);
    // 调度层按会话隔离的主干（router__<threadId>）同步迁移，旧键物理清除（ADR-0011）
    this.routerSession?.renameThreadTrunk(from, to);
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
        (t.status === "running" || t.status === "queued" || t.status === "blocked")
      ) {
        this.abortTask(t.id, "会话已删除");
      }
    }
    // 兜底：任务表里已经没有对应任务（例如重启前残留）的检查点也一并清掉并撤销票据
    for (const rec of this.deferredApprovals.list()) {
      if (rec.task.threadId !== clean && rec.task.originThreadId !== clean) continue;
      if (this.deferredThreads.get(rec.task.threadId) === rec.ticketId) {
        this.deferredThreads.delete(rec.task.threadId);
      }
      this.deferredTaskTickets.delete(rec.task.id);
      this.deferredApprovals.remove(rec.ticketId);
      try {
        this.onCancelDeferred?.(rec.ticketId);
      } catch {
        // 撤销票据失败不影响会话删除
      }
    }
    this.transcripts.delete(clean);
    this.histories.delete(clean);
    this.sessions?.remove(this.transcriptKey(clean));
    this.sessions?.remove(clean);
    // 调度层按会话隔离的主干（router__<threadId>）一并物理清除（ADR-0011）
    this.routerSession?.deleteThreadTrunk(clean);
    if (this.threadModels.delete(clean)) this.saveThreadModelsToDisk();
    if (this.archivedThreads.delete(clean)) this.saveArchivedSessionsToDisk();
    this.thinkingThreads.delete(clean);
    this.thinkingDetails.delete(clean);
    this.streamingDrafts.delete(clean);
    // 「本会话总是允许」的工具放行按 threadId 记账，随会话删除一并回收
    this.agentDefaults.permissions?.clearSessionAllowed(clean);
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
    // 任务进度：状态变化时顺手更新跨 Run 进度文件（同 id 重复调用幂等；失败不影响任务流转）
    if (!task.hidden) {
      try {
        this.runMemory?.recordTask({
          id: task.id,
          threadId: task.threadId,
          goal: task.goal,
          status: task.status,
          result: task.result,
          updatedAt: task.updatedAt,
          ...(task.modelTier ? { modelTier: task.modelTier } : {}),
          ...(task.originThreadId ? { originThreadId: task.originThreadId } : {}),
        });
      } catch {
        // 进度写入失败不能阻断任务状态广播与持久化
      }
    }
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
   * 重跑一个任务：沿用原来的会话与目标，相当于“接着干”。
   * 先按 id 或序号（/tasks 列表中的顺序）在 interrupted 里找；
   * 找不到且 target 是显式任务 id（非纯数字）时，再在本进程任务表里
   * 找失败（含被叫停）的未隐藏任务重跑。
   */
  retry(target: string, opts: RunOptions = {}): Task | null {
    const byId = this.interrupted.find((t) => t.id === target);
    const byIndex = /^\d+$/.test(target) ? this.interrupted[Number(target) - 1] : undefined;
    const origin = byId ?? byIndex;
    if (origin) {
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
    // 本进程内失败的任务：按任务 id 重跑，沿用目标/会话/模型档位与来源会话
    if (!/^\d+$/.test(target)) {
      const failed = this.tasks.get(target);
      if (failed && failed.status === "failed" && !failed.hidden) {
        const task = this.createTask(failed.goal, failed.threadId, {
          ...(failed.modelTier ? { modelTier: failed.modelTier } : {}),
          ...(failed.originThreadId ? { originThreadId: failed.originThreadId } : {}),
        });
        this.taskOpts.set(task.id, opts);
        this.pump();
        return task;
      }
    }
    return null;
  }

  /**
   * 中止一个任务：在跑的下发中止信号，排队的直接标失败（否则它会一直占着会话）。
   *
   * byPerson 区分「人叫停」与「系统中止」：缺省按人叫停（/cancel、cancel_task、
   * 删除会话等显式动作不传第 3 参），置 stoppedByPerson——阶段显示「已停」、
   * 不会被后续人话自动续接；Watchdog 硬阈值/判官 abort、草稿淘汰/超期等系统
   * 中止传 { byPerson: false }，不置 stoppedByPerson，任务按普通失败处理、
   * 之后人话仍可续接。
   */
  abortTask(id: string, reason = "任务被中止", opts: { byPerson?: boolean } = {}): boolean {
    const byPerson = opts.byPerson ?? true;
    const task = this.tasks.get(id);
    const controller = this.aborts.get(id);
    if (task && byPerson) task.stoppedByPerson = true;
    if (controller) {
      controller.abort(reason);
      return true;
    }
    if (task && task.status === "blocked") {
      this.cancelBlockedTask(task, reason);
      return true;
    }
    if (task && task.status === "queued" && this.resumingTasks.has(task.id)) {
      // 已决定恢复但还没抢到 Worker：按 blocked 取消处理，否则迟到审批/排队会把它又拉起来
      this.cancelBlockedTask(task, reason);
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
   * 取消一个 blocked（或待恢复）任务：
   * 先置 stoppedByPerson 并移除检查点/deferredThreads，再撤销票据——cancelDeferred 会同步广播
   * resolved，监听方可能立刻回调 notifyApprovalResolved；此时检查点已不存在，迟到审批绝不会恢复它。
   */
  private cancelBlockedTask(task: Task, reason: string): void {
    const ticketId =
      this.deferredTaskTickets.get(task.id) ?? this.deferredThreads.get(task.threadId);
    if (ticketId && this.deferredThreads.get(task.threadId) === ticketId) {
      this.deferredThreads.delete(task.threadId);
    }
    this.deferredTaskTickets.delete(task.id);
    if (ticketId) this.deferredApprovals.remove(ticketId);
    this.finishRecovery(task);
    this.taskOpts.delete(task.id);
    this.guidance.delete(task.id);
    task.status = "failed";
    task.result = reason;
    task.waitingFor = undefined;
    task.updatedAt = Date.now();
    this.emit(task);
    // 与 queued 任务取消一致：没人认领的后台作业交给 Router 补投，会话空了就退订
    this.handOffJobs(task);
    this.maybeConvergeThread(task.threadId);
    if (ticketId) {
      try {
        this.onCancelDeferred?.(ticketId);
      } catch {
        // 撤销票据失败不影响任务终止：即使票据稍后超时/被点允许，检查点已不存在，不会恢复
      }
    }
    const uiThread = task.originThreadId ?? task.threadId;
    if (!this.hasActiveTaskForUiThread(uiThread)) this.emitThinking(uiThread, false);
    this.pump();
  }

  /** 恢复 Run 结束：释放“正在恢复”标记并兑现 resumeDeferredApproval 的等待者 */
  private finishRecovery(task: Task): void {
    if (!this.resumingTasks.delete(task.id)) return;
    this.resumingThreads.delete(task.threadId);
    const waiter = this.recoveryWaiters.get(task.id);
    this.recoveryWaiters.delete(task.id);
    waiter?.();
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

    // UI/归档副作用必须等消息真的被受理之后才发生：被闸丢弃（none/off）、重复投递、
    // 被判噪音或仅观察记录的消息，都不该恢复归档、写 UI 会话或亮起"正在思考…"。
    // 命中投机规则的候选是静默后台试做，同样不提前亮思考态。
    const speculativeRules =
      verdict.strength === "inferred" && this.intake.mode === "auto"
        ? (this.intake.rules ?? []).filter(
            (r) => r.speculative === true && (verdict.ruleIds ?? []).includes(r.id),
          )
        : [];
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
      // 该会话正在等审批时不要覆盖“等待授权”提示；事件会按 Fast Path 排进同会话队列，等恢复后再跑。
      // 仅记录不执行（observe 准入）与投机草稿都不是用户看得见的受理，不亮思考态。
      if (
        !this.threadWaitingApproval(targetTh) &&
        admission !== "observe" &&
        speculativeRules.length === 0
      ) {
        this.emitThinking(targetTh, true, "正在思考…");
      }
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
    if (speculativeRules.length > 0) {
      const { draft } = this.speculate(
        `先自己判断并做一遍：${event.text}`,
        event.threadId ?? "default",
        speculativeRules.map((r) => r.id),
      );
      this.ledger.record({
        triggerId: event.triggerId ?? event.id,
        threadId: event.threadId,
        strength: verdict.strength,
        decision: "accept",
        reason: `${verdict.reason}；命中 ${speculativeRules.map((r) => r.id).join("、")}，已投机执行（草稿 ${draft.id}）`,
      });
      return;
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

  /**
   * 当前生效的准入策略（深拷贝，供 HTTP `GET /intake` 与配置写回使用）。
   * 未配置过 `intake` 时就是 `DEFAULT_INTAKE`：mode "auto"、无名单、无规则。
   */
  getIntake(): IntakePolicy {
    return {
      mode: this.intake.mode,
      ...(this.intake.allowedSenders ? { allowedSenders: [...this.intake.allowedSenders] } : {}),
      ...(this.intake.botSenders ? { botSenders: [...this.intake.botSenders] } : {}),
      ...(this.intake.admission ? { admission: { ...this.intake.admission } } : {}),
      ...(this.intake.rules
        ? {
            rules: this.intake.rules.map((rule) => ({
              ...rule,
              ...(rule.match
                ? {
                    match: {
                      ...rule.match,
                      ...(rule.match.keywords ? { keywords: [...rule.match.keywords] } : {}),
                      ...(rule.match.channels ? { channels: [...rule.match.channels] } : {}),
                      ...(rule.match.senders ? { senders: [...rule.match.senders] } : {}),
                      ...(rule.match.sources ? { sources: [...rule.match.sources] } : {}),
                    },
                  }
                : {}),
            })),
          }
        : {}),
    };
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
            ? {
                registry,
                context: toolContext,
                permissions: this.agentDefaults.permissions,
                nonBlockingAsk: this.routerNonBlockingAsk,
              }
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
        // 延迟审批结果事件：确定性恢复同一任务，绝不交给模型。
        // 这里只负责把恢复任务排进调度器（检查点已持久化 decided，崩溃后由启动恢复接管），
        // 不等待整个恢复 Run 结束——否则一条长任务会把 RouterSession 的全局事件队列堵住，
        // 违背「审批等待期间 Worker 可以处理其它事件」的初衷。事件在排程后即可标 done。
        onApprovalDecision: (event) => {
          const meta = event.meta ?? {};
          const ticketId = typeof meta.ticketId === "string" ? meta.ticketId : "";
          if (!ticketId) return;
          const raw = meta.decision;
          const decision: DeferredDecision =
            raw === "allow" || raw === "always" || raw === "deny" ? raw : "deny";
          void this.resumeDeferredApproval(ticketId, decision).catch(() => {});
        },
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
      if (t.status === "running" || t.status === "queued" || t.status === "blocked") return true;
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
    // 派到正等审批/恢复中的会话时，别覆盖“等待授权”的提示（任务会排队等恢复后再跑）
    if (!this.threadWaitingApproval(originThreadId ?? thread)) {
      this.emitThinking(originThreadId ?? thread, true, "正在后台执行任务…");
    }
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
    // blocked 任务也可排队 follow-up：会话被阻塞，新任务先 queued，等原任务恢复/取消后再轮到
    if (task.status !== "running" && task.status !== "queued" && task.status !== "blocked") return false;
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
    // blocked 时保持“等待授权”的提示，别让用户以为补充要求已经开跑
    if (!this.threadWaitingApproval(task.originThreadId ?? task.threadId)) {
      this.emitThinking(task.originThreadId ?? task.threadId, true, "正在执行补充要求…");
    }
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
    this.taskOpts.set(task.id, this.speculativeRunOpts());
    this.pump();
    return { draft, task };
  }

  /**
   * 投机任务的下发参数：只读工具白名单 + 任何 ask 立即拒绝的权限包装，
   * 覆盖 runTaskExclusive 合并时 agentDefaults 里的全量工具与交互审批。
   * 未挂工具/权限的调用点（纯文本 Worker）保持空对象，行为不变。
   */
  private speculativeRunOpts(): RunOptions {
    const opts: RunOptions = {};
    if (this.agentDefaults.registry) {
      opts.registry = new ToolRegistry(
        this.agentDefaults.registry.list().filter((t) => SPECULATIVE_READONLY_TOOLS.has(t.name)),
      );
    }
    if (this.agentDefaults.permissions) {
      opts.permissions = speculativePermissions(this.agentDefaults.permissions);
    }
    return opts;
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
      // 草稿期间被隔离的问答在此刻补进会话历史并落盘：采用了，它就算数
      const hist = this.historyFor(task.threadId);
      hist.push({ role: "user", content: task.goal });
      hist.push({ role: "assistant", content: task.result ?? "" });
      this.histories.set(task.threadId, hist);
      this.sessions?.save(task.threadId, hist);
      this.emit(task);
      this.notifyRouter(task);
    }
    return { ok: true, draft: adopted };
  }

  /** 丢掉草稿：连带停掉还在跑的任务，别白烧算力 */
  dropDraft(draftId: string): { ok: boolean; reason?: string } {
    const draft = this.drafts.get(draftId);
    if (!draft) return { ok: false, reason: `没有草稿 ${draftId}` };
    if (draft.status === "running") this.abortTask(draft.taskId, undefined, { byPerson: false });
    this.drafts.drop(draftId);
    return { ok: true };
  }

  /** 草稿超期清理：挂在调度循环里顺带做，不另造定时器 */
  expireDrafts(): number {
    const gone = this.drafts.expire();
    for (const draft of gone) {
      // expire() 已把草稿状态改成 dropped：要不要停任务得查任务表，不能看草稿状态
      const task = this.tasks.get(draft.taskId);
      if (task && (task.status === "running" || task.status === "queued" || task.status === "blocked")) {
        // 超期清理同样是系统行为：不置 stoppedByPerson
        this.abortTask(task.id, "投机草稿超期丢弃", { byPerson: false });
      }
    }
    return gone.length;
  }

  /**
   * 任务表有界淘汰：常驻进程里任务只增不减会把 tasks/traces 拖成无底洞。
   *
   * 只动 done/failed 的任务；两类任务受保护不淘汰：
   *  - 仍在活跃的 TaskGroup 里的子任务（聚合还没完成，删了结果就丢了）；
   *  - DraftStore 里未删除草稿的关联任务（ready 待采用的草稿被删任务后
   *    adoptDraft 会找不到原任务转正）。
   * 超额时按 updatedAt 从旧到新删，顺带清掉 traces 与 taskOpts。
   */
  private pruneFinishedTasks(): void {
    const protectedIds = new Set<string>();
    for (const group of this.groups.values()) {
      for (const id of group.pending) protectedIds.add(id);
      for (const id of group.results.keys()) protectedIds.add(id);
    }
    for (const draft of this.drafts.list()) protectedIds.add(draft.taskId);

    const eligible: Task[] = [];
    for (const task of this.tasks.values()) {
      if (task.status !== "done" && task.status !== "failed") continue;
      if (protectedIds.has(task.id)) continue;
      eligible.push(task);
    }
    if (eligible.length <= this.maxFinishedTasks) return;
    eligible.sort((a, b) => a.updatedAt - b.updatedAt);
    for (const task of eligible.slice(0, eligible.length - this.maxFinishedTasks)) {
      this.tasks.delete(task.id);
      this.traces.delete(task.id);
      this.taskOpts.delete(task.id);
    }
  }

  /**
   * 进程退出收尾：停掉维护定时器，并终止所有还在跑的后台作业。
   * 幂等：重复调用安全（入口的多个退出路径可能先后触到）。
   */
  dispose(): void {
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = undefined;
    }
    this.jobs.dispose();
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
      if (
        t.threadId === threadId &&
        (t.status === "running" || t.status === "queued" || t.status === "blocked")
      ) {
        return true;
      }
    }
    return false;
  }

  private countActiveThreads(): number {
    const threads = new Set<string>();
    for (const t of this.tasks.values()) {
      if (t.groupId) continue; // 子任务不占会话名额
      if (t.status === "running" || t.status === "queued" || t.status === "blocked") {
        threads.add(t.threadId);
      }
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
    if (!task.hidden && !this.threadWaitingApproval(threadId)) {
      this.emitThinking(threadId, true, "正在执行任务…");
    }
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
      // program 形态没有常驻会话，同步入口不能成为准入旁路：
      // 判 none 的事件不建任务，台账口径与 post() 一致。
      if (verdict.strength === "none") {
        this.ledger.record({
          triggerId: origin.triggerId ?? origin.id,
          threadId,
          strength: verdict.strength,
          decision: "ignore",
          reason: verdict.reason,
        });
        return { tasks: [], plan: { goals: [], from: "single" } };
      }
      // 推断候选在 off/observe 下同样不拆单建任务（与 post() 的候选处置口径一致）
      if (verdict.strength === "inferred" && this.intake.mode !== "auto") {
        this.ledger.record({
          triggerId: origin.triggerId ?? origin.id,
          threadId,
          strength: verdict.strength,
          decision: this.intake.mode === "observe" ? "accept" : "stop",
          ...(this.intake.mode === "observe" ? { wouldAccept: true } : {}),
          reason: `${verdict.reason}；候选处置为 ${this.intake.mode}${this.intake.mode === "observe" ? "，仅记录不派活" : ""}`,
        });
        return { tasks: [], plan: { goals: [], from: "single" } };
      }
      this.recordMandate(origin, verdict);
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
    // 同步入口不能成为准入旁路：判 none 的事件（空文本、静默、未授权 bot、
    // 白名单外被拒）不建任务、不排队执行；依据留台账，回一个未执行的失败态任务说明。
    if (verdict.strength === "none") {
      this.ledger.record({
        triggerId,
        threadId,
        strength: verdict.strength,
        decision: "ignore",
        reason: verdict.reason,
      });
      const now = Date.now();
      return {
        id: `task_${now}_${Math.random().toString(36).slice(2, 6)}`,
        threadId,
        goal: event.text,
        status: "failed",
        result: `未通过准入策略：${verdict.reason}`,
        createdAt: now,
        updatedAt: now,
      };
    }
    this.recordMandate(event, verdict);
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
      // 同一会话内串行：前一个任务没结束就不发下一个；
      // blocked 等审批 / 正在恢复的会话同样不能起别的任务（只放行“恢复任务自己”）。
      const resuming = this.resumingTasks.has(task.id);
      if (this.threadBusy.has(task.threadId)) continue;
      if (
        !resuming &&
        (this.deferredThreads.has(task.threadId) || this.resumingThreads.has(task.threadId))
      ) {
        continue;
      }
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
    // 排队/等链路期间任务可能已被取消（stoppedByPerson）或已结束：绝不能把已取消的任务再拉起来
    if (task.stoppedByPerson || task.status === "failed" || task.status === "done") {
      this.finishRecovery(task);
      return;
    }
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

    const resume = opts.resume;
    this.workerBusy.add(worker.id);
    this.threadBusy.add(task.threadId);
    // Worker 开始干活就订阅这个 Thread：后续事件由程序直投，不再经 Router 转发
    this.ensureThreadSubscription(task.threadId);
    task.status = "running";
    task.workerId = worker.id;
    task.waitingFor = undefined;
    task.updatedAt = Date.now();
    this.emit(task);

    // 超预算才动手压缩：把早已聊完的部分压成摘要内联回来，
    // 而不是像以前那样 slice(-24) 静默丢掉用户的早期约定
    // 恢复延迟审批时不能用压缩后的历史重建模型上下文（检查点里已带完整 messages），
    // 直接取当前会话历史，仅用于任务完成后的续接与落盘。
    const history = resume
      ? this.historyFor(task.threadId)
      : await this.compactThread(task.threadId, !task.hidden);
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
      ...(resume ? { resume } : {}),
    };
    // 留痕：把原回调包一层，既不改变外部行为，又让监督者拿到事实
    const outerToolEvent = runOpts.onToolEvent;
    runOpts.onToolEvent = (event: ToolEvent) => {
      const uiThread = task.originThreadId ?? task.threadId;
      if (event.phase === "request") {
        this.emitThinking(uiThread, true, `等待授权：${event.summary || event.tool}`);
      } else if (event.phase === "allowed") {
        this.emitThinking(uiThread, true, event.summary || `调用 ${event.tool}`);
      } else if (event.phase === "deferred") {
        // 延迟审批不是失败：留一条“等待确认”的痕迹，并保持等待授权提示态（任务马上转 blocked）
        trace.push({
          kind: "tool",
          name: event.tool,
          summary: event.summary,
          output: `等待用户确认（${event.output ?? "审批挂起"}）`,
          failed: false,
        });
        this.emitThinking(uiThread, true, `等待授权：${event.summary || event.tool}`);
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
    // 恢复时不重新取记忆摘要（模型上下文来自检查点，notes 用不上）
    if (!runOpts.notes && !resume) {
      try {
        runOpts.notes = await this.resolveNotes(task.goal, task.threadId);
      } catch {
        // 取不到记忆不影响干活
      }
    }
    // 给派出的任务补上来源会话近期对话背景（llm 形态、非恢复、非投机草稿）；
    // 恢复延迟审批时严禁重拼 notes——模型上下文以检查点 messages 为准（ADR-0009）
    if (!resume && !task.speculative) {
      const originNote = this.buildOriginConversationNote(task);
      if (originNote) runOpts.notes = [...(runOpts.notes ?? []), originNote];
    }

    let workerLlm: LLM | undefined;
    /** 本次 Run 是否因延迟审批转 blocked；是则 finally 不走收尾/通知分支 */
    let deferredTicketId: string | undefined;
    try {
      workerLlm = this.resolveTaskLLM(task, runOpts);
      if (workerLlm.modelName) task.modelUsed = workerLlm.modelName;
      task.result = await worker.run(task, workerLlm, this.working, runOpts);
      task.status = "done";
      task.waitingFor = undefined;

      // 投机草稿未采用前不算数：目标与结果都不进会话历史（内存与磁盘都不留），
      // 等 adoptDraft 转正时再把这一轮问答补写回去
      if (!task.speculative) {
        history.push({ role: "user", content: task.goal });
        history.push({ role: "assistant", content: task.result });
        // 不再按条数截断：体积控制交给下一次任务开始前的 compactThread，
        // 这里存完整历史，压缩产生的摘要才能稳定复用（不至于每次重写）
        this.histories.set(task.threadId, history);
        // 子任务会话只是并行执行的内部切片，不落盘，避免污染 /sessions 列表
        if (!task.hidden) this.sessions?.save(task.threadId, history);
      }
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
      if (err instanceof DeferredToolCallError && err.state) {
        // 延迟审批：保存检查点、任务转 blocked、释放 Worker；不通知 Router 完成、不 settleGroup/草稿收尾
        if (this.blockTaskOnDeferred(task, err)) {
          if (task.stoppedByPerson) {
            // 取消恰好发生在 defer 返回与检查点保存之间：abortTask 当时只看到 running/controller，
            // 没走 blocked 取消分支；这里补做清理，绝不能把已取消的任务留在 blocked 等审批。
            if (this.deferredThreads.get(task.threadId) === err.ticketId) {
              this.deferredThreads.delete(task.threadId);
            }
            this.deferredTaskTickets.delete(task.id);
            this.deferredApprovals.remove(err.ticketId);
            task.status = "failed";
            task.result = "任务被中止";
            task.waitingFor = undefined;
            try {
              this.onCancelDeferred?.(err.ticketId);
            } catch {
              // 撤销票据失败不改变任务已取消的结论
            }
          } else {
            deferredTicketId = err.ticketId;
            task.status = "blocked";
          }
        } else {
          // 检查点保存失败：失败关闭，不让任务停在“看似在等审批”的状态
          task.status = "failed";
          task.result = `无法保存延迟审批检查点，未进入等待审批：${err.message}`;
          task.waitingFor = undefined;
          try {
            this.onCancelDeferred?.(err.ticketId);
          } catch {
            // 撤销票据失败不改变失败结论
          }
        }
      } else {
        task.status = "failed";
        task.result = err instanceof Error ? err.message : String(err);
        task.waitingFor = undefined;
      }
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
      const blocked = task.status === "blocked";
      if (!blocked) {
        // 恢复中的任务以 done/failed/取消收场：清掉它的检查点与票据标记（重复 defer 时新记录已替换旧记录）
        const tid = this.deferredTaskTickets.get(task.id);
        if (tid) {
          this.deferredTaskTickets.delete(task.id);
          this.deferredApprovals.remove(tid);
        }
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
      }
      // 先释放“正在恢复”标记再 pump：恢复成功/失败后同一会话排队的 follow-up 才能轮到；
      // 若本次又 defer 成 blocked，deferredThreads 仍在，pump 会继续跳过该会话。
      this.finishRecovery(task);
      // 顺带做任务表有界淘汰：每个任务收尾时顺手清，不必再造一条定时器
      this.pruneFinishedTasks();
      this.pump();
      if (deferredTicketId) {
        // 先通知观察者（此时任务仍是 blocked，waitingFor 可读），再消费可能早到的审批决定
        this.onDeferred?.(task, deferredTicketId);
        // 极窄竞态兜底：审批在检查点保存前就被同步 decide 了，此时补一次通知
        const early = this.earlyApprovalResolutions.get(deferredTicketId);
        if (early) {
          this.earlyApprovalResolutions.delete(deferredTicketId);
          this.notifyApprovalResolved(early);
        }
      }
    }
  }

  /**
   * 把被 ask 工具拦下的任务转成 blocked 并保存 ReAct 检查点。
   * 保存失败返回 false（调用方按 failed 收尾并撤销票据）——绝不让任务停在“看似在等审批”、
   * 实际上没有检查点可恢复的状态。成功后登记 deferredThreads / deferredTaskTickets 并置思考态。
   */
  private blockTaskOnDeferred(task: Task, err: DeferredToolCallError): boolean {
    const state = err.state;
    if (!state) return false;
    const now = Date.now();
    const waitingFor = `等待你确认 ${err.tool}（${err.summary}）`;
    const snapshot: Task = {
      ...task,
      status: "blocked",
      result: undefined,
      waitingFor,
      updatedAt: now,
    };
    try {
      this.deferredApprovals.save({
        ticketId: err.ticketId,
        tool: err.tool,
        summary: err.summary,
        args: err.args,
        callId: err.callId,
        task: snapshot,
        resume: { ...state, ticketId: err.ticketId, approval: "deny" },
      });
    } catch {
      return false;
    }
    // 重新 defer（恢复过程中又遇到需要审批的调用）：新检查点已落盘，旧票据的检查点可以清掉，
    // 避免旧记录被当成本任务的另一个恢复入口（旧票据此时已 resolved，不会再触发恢复）。
    const prevTicket = this.deferredTaskTickets.get(task.id);
    if (prevTicket && prevTicket !== err.ticketId) this.deferredApprovals.remove(prevTicket);
    const prevThreadTicket = this.deferredThreads.get(task.threadId);
    if (prevThreadTicket && prevThreadTicket !== err.ticketId) {
      this.deferredApprovals.remove(prevThreadTicket);
    }
    task.status = "blocked";
    task.result = undefined;
    task.waitingFor = waitingFor;
    task.updatedAt = now;
    this.deferredThreads.set(task.threadId, err.ticketId);
    this.deferredTaskTickets.set(task.id, err.ticketId);
    this.emitThinking(task.originThreadId ?? task.threadId, true, `等待授权：${err.summary || err.tool}`);
    return true;
  }

  /**
   * 审批结果回到 Router 的入口（public）：serve 订阅 ApprovalBroker 的 resolved 事件后调用，
   * 启动时已过期票据（takeStartupExpired）也交给它。
   *
   * 流程：检查点存在且票据 tool/argsHash 与记录匹配 → 把决定/关闭原因写进检查点 →
   * 构造审批结果 callback 事件（`triggerId = approval_<ticketId>`）：
   *  - llm 模式：offer 进 RouterSession（配置了 eventInbox 时先落盘），由 runBatch 确定性处理；
   *    若检查点尚未落盘（极窄同步竞态）先暂存，保存后补通知；
   *  - program 模式：直接 resumeDeferredApproval。
   *
   * 票据与检查点不匹配（tool/argsHash 不同）按 deny 处理并恢复收尾——审批只对原调用/原参数生效，
   * 绝不把一张放行票据套到另一个调用上。
   */
  notifyApprovalResolved(ticket: ApprovalTicket): void {
    if (ticket.deferred !== true) return;
    const record = this.deferredApprovals.get(ticket.id);
    if (!record) {
      const owner = ticket.taskId ? this.tasks.get(ticket.taskId) : undefined;
      // 极窄竞态：审批结果（同步 decide 或极短超时）早于检查点落盘。只要任务还在跑且没被取消，
      // 就先暂存整张票据；检查点保存后由 runTaskExclusive 的 finally 消费，按票据真实终态补通知
      // （用户决定恢复 / 超时等按 deny 收尾）。取消/关闭后的迟到结果没有待恢复任务，直接忽略。
      if (owner && !owner.stoppedByPerson && owner.status === "running") {
        this.earlyApprovalResolutions.set(ticket.id, { ...ticket });
        if (this.earlyApprovalResolutions.size > 100) {
          const oldest = this.earlyApprovalResolutions.keys().next().value;
          if (oldest !== undefined) this.earlyApprovalResolutions.delete(oldest);
        }
      }
      return;
    }
    // 幂等：重复 resolved 事件 / 已在恢复中不覆盖已记录的决定
    if (record.status === "decided") return;
    const matches =
      record.tool === ticket.tool && record.argsHash === hashApprovalArgs(ticket.args);
    const decision: DeferredDecision = matches ? (ticket.decision ?? "deny") : "deny";
    const closedBy = matches ? ticket.closedBy : "invalid";
    this.deferredApprovals.update(ticket.id, {
      status: "decided",
      decision,
      ...(closedBy ? { closedBy } : {}),
      decidedAt: Date.now(),
    });
    this.dispatchApprovalDecision(ticket.id, decision, closedBy);
  }

  /** 审批决定事件分发：llm 走持久 Inbox + RouterSession 确定性处理；program 直接恢复 */
  private dispatchApprovalDecision(
    ticketId: string,
    decision: DeferredDecision,
    closedBy?: string,
  ): void {
    const record = this.deferredApprovals.get(ticketId);
    if (!record) return;
    if (this.mode === "llm") {
      this.ensureRouterSession().offer(this.buildApprovalEvent(record, decision, closedBy));
    } else {
      void this.resumeDeferredApproval(ticketId, decision).catch(() => {});
    }
  }

  /** 构造审批结果事件：不是给模型看的内容，只用于确定性恢复（runBatch 会把它摘出模型批次） */
  private buildApprovalEvent(
    record: DeferredCheckpoint,
    decision: DeferredDecision,
    closedBy?: string,
  ): AgentEvent {
    return createEvent("callback", `审批结果：${decision}${closedBy ? `（${closedBy}）` : ""}`, {
      // 归属到前端用户会话：让审批事件与后续任务完成 callback 落在同一会话批次，
      // 且不会因为内部 Worker 会话名而把回复路由到别处
      threadId: record.task.originThreadId ?? record.task.threadId,
      triggerId: `approval_${record.ticketId}`,
      meta: {
        kind: "approval_decision",
        ticketId: record.ticketId,
        taskId: record.task.id,
        decision,
        ...(closedBy ? { closedBy } : {}),
      },
    });
  }

  /**
   * 按检查点恢复一个延迟审批任务（public：program 模式、启动恢复、测试直接调用）。
   *
   * 幂等与边界：
   *  - 检查点不存在（已恢复/已清理/未知票据）→ no-op（审批事件可安全重放）；
   *  - 任务已被本人叫停（stoppedByPerson）→ 清理检查点/标记后 no-op；
   *  - 任务已结束（done/failed）→ 清理后 no-op，绝不再跑一次；
   *  - 同一任务已有恢复在跑（resumingTasks）或任务本身 running/queued → 不重复启动；
   *  - 跨重启时任务不在 tasks Map：按检查点快照重建同一 id/thread/goal 并 emit，进入恢复。
   *
   * 恢复通过内部 pump 的“恢复任务豁免”启动，恢复期间 resumingThreads 保留同会话串行保护：
   * 同一 thread 的其它排队任务/Fast Path 事件都必须等本次恢复 Run 结束（或再次 blocked/取消）。
   * 返回的 Promise 在本次恢复 Run 结束（done / failed / 再次 blocked）后 resolve；
   * llm 模式下 RouterSession.runBatch 会 await 它，使审批事件标 done 与恢复完成对齐。
   */
  async resumeDeferredApproval(ticketId: string, decision?: DeferredDecision): Promise<void> {
    const record = this.deferredApprovals.get(ticketId);
    if (!record) return; // 已恢复/已清理/未知票据：no-op（事件可安全重放）
    const taskId = record.task.id;
    // 已有恢复在跑：不重复启动（首次调用负责等待完成）
    if (this.resumingTasks.has(taskId)) return;
    const existing = this.tasks.get(taskId);
    if (existing?.stoppedByPerson) {
      this.cleanupDeferredRecord(record, existing);
      return;
    }
    if (existing && (existing.status === "running" || existing.status === "queued")) {
      // 任务正在执行（不是 blocked）：不重复启动，也不改它的状态
      return;
    }
    if (existing && (existing.status === "done" || existing.status === "failed" || existing.status === "interrupted")) {
      // 已结束的任务不能再被恢复：清理残留检查点与标记
      this.cleanupDeferredRecord(record, existing);
      return;
    }
    let finalDecision: DeferredDecision;
    if (record.status === "decided") {
      finalDecision = record.decision ?? "deny";
    } else {
      // 直接调用（program/测试）且记录仍 pending：必须显式给出决定，否则仍在等用户答复
      if (!decision) return;
      finalDecision = decision;
      this.deferredApprovals.update(ticketId, {
        status: "decided",
        decision,
        decidedAt: Date.now(),
      });
    }

    // 复用 blocked 任务；跨重启则从检查点快照重建同一个任务（保留原 id/threadId/goal/modelTier 等）
    let task = existing;
    if (!task) {
      task = {
        ...record.task,
        status: "blocked",
        updatedAt: Date.now(),
      };
      delete task.workerId;
      this.tasks.set(task.id, task);
      this.historyFor(task.threadId);
      // 跨重启时任务快照可能也被 TaskStore 记成 interrupted：延迟审批恢复接管后从待重跑列表移除，
      // 避免 /retry 再创建一份重复任务
      this.dropInterrupted(task.id);
    }
    const replyThread = task.originThreadId ?? task.threadId;
    // 释放“等待审批”标记，改挂“正在恢复”标记：同会话串行保护不中断，但恢复任务自身能被 pump 启动
    if (this.deferredThreads.get(task.threadId) === ticketId) {
      this.deferredThreads.delete(task.threadId);
    }
    this.resumingTasks.add(task.id);
    this.resumingThreads.add(task.threadId);
    // 恢复期间保留 taskId→ticketId：取消/失败清理时据此删除检查点
    this.deferredTaskTickets.set(task.id, ticketId);

    const baseState: DeferredResumeState = { ...record.resume };
    delete baseState.approvalReason;
    const approvalReason = approvalReasonFor(finalDecision, record.closedBy);
    const resume: DeferredResumeState = {
      ...baseState,
      ticketId,
      approval: finalDecision,
      ...(approvalReason ? { approvalReason } : {}),
    };
    const runOpts: RunOptions = { ...this.agentDefaults, resume };
    this.taskOpts.set(task.id, runOpts);
    task.status = "queued";
    task.waitingFor = undefined;
    task.updatedAt = Date.now();
    this.emit(task);
    this.emitThinking(
      replyThread,
      true,
      finalDecision === "deny" ? "审批未通过，正在收尾任务…" : "正在恢复执行任务…",
    );
    const finished = new Promise<void>((resolve) => {
      this.recoveryWaiters.set(task.id, resolve);
    });
    // 走调度器启动：有 Worker 立即起；没有则留在 queued，等任一 Worker 释放后的 pump 拉起
    // （恢复任务在 pump 里享有豁免，不会被 deferredThreads/resumingThreads 拦住）。
    this.pump();
    await finished;
  }

  /**
   * 启动恢复（serve 在 ApprovalBroker/Router 接线后调用）：
   *  - 读取检查点 store 全部记录；同一任务多条记录只信最新一条，其余清掉（旧检查点可能含已完成调用）；
   *  - 已 decided 未恢复的：llm 模式重新走持久 Inbox 的审批事件（pending 则 replay，done 则直接恢复，
   *    否则 offer 新事件）；program 模式直接恢复；
   *  - 仍 pending 的：重建 blocked 任务、恢复 deferredThreads 与思考态，等待用户答复；
   *  - 找不到 pending 票据的孤儿记录（传了 pendingTicketIds 时判定）：安全按 deny 恢复收尾，工具不执行；
   *  - 任务已取消/已结束的残留记录：清理。
   * 只负责“摆回状态并启动恢复”，不等待恢复 Run 跑完（不会拖住服务启动）。
   */
  async recoverDeferredApprovals(opts: { pendingTicketIds?: Iterable<string> } = {}): Promise<void> {
    const pendingTickets = opts.pendingTicketIds ? new Set(opts.pendingTicketIds) : undefined;
    const records = this.deferredApprovals.list();
    const latestByTask = new Map<string, DeferredCheckpoint>();
    for (const record of records) {
      const prev = latestByTask.get(record.task.id);
      if (
        !prev ||
        record.updatedAt > prev.updatedAt ||
        (record.updatedAt === prev.updatedAt && record.createdAt > prev.createdAt)
      ) {
        latestByTask.set(record.task.id, record);
      }
    }
    for (const record of records) {
      if (latestByTask.get(record.task.id)?.ticketId === record.ticketId) continue;
      // 被新检查点取代的旧记录：直接清掉，避免旧检查点把已完成的调用再执行一遍
      this.deferredApprovals.remove(record.ticketId);
      if (this.deferredTaskTickets.get(record.task.id) === record.ticketId) {
        this.deferredTaskTickets.delete(record.task.id);
      }
      if (this.deferredThreads.get(record.task.threadId) === record.ticketId) {
        this.deferredThreads.delete(record.task.threadId);
      }
    }

    const ordered = [...latestByTask.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const record of ordered) {
      const { ticketId } = record;
      const existing = this.tasks.get(record.task.id);
      if (existing?.stoppedByPerson) {
        this.cleanupDeferredRecord(record, existing);
        continue;
      }
      if (this.resumingTasks.has(record.task.id)) continue;
      if (existing && (existing.status === "running" || existing.status === "queued")) {
        // 已有运行中的任务（恢复或正常执行）：不重复启动，也不改状态
        continue;
      }
      if (
        existing &&
        (existing.status === "done" || existing.status === "failed" || existing.status === "interrupted")
      ) {
        this.cleanupDeferredRecord(record, existing);
        continue;
      }
      const task: Task =
        existing ?? { ...record.task, status: "blocked", updatedAt: Date.now() };
      if (!existing) {
        delete task.workerId;
        this.tasks.set(task.id, task);
        this.historyFor(task.threadId);
        this.dropInterrupted(task.id);
      }
      task.status = "blocked";
      task.waitingFor = `等待你确认 ${record.tool}（${record.summary}）`;
      task.updatedAt = Date.now();
      this.deferredThreads.set(task.threadId, ticketId);
      this.deferredTaskTickets.set(task.id, ticketId);
      this.emit(task);
      this.emitThinking(
        task.originThreadId ?? task.threadId,
        true,
        `等待授权：${record.summary || record.tool}`,
      );

      if (record.status === "decided") {
        // 已决定但尚未恢复：重新走审批事件（或直接恢复），不等待运行完成
        this.startRecoveryFromRecord(record);
        continue;
      }
      if (pendingTickets && !pendingTickets.has(ticketId)) {
        // 孤儿记录：检查点还在，但审批票据已经不在（丢失/被外部清理/过期文件损坏）。
        // 安全降级为 deny 恢复收尾：原调用不会执行，模型收到拒绝原因后正常结束，任务不永久 blocked。
        const closedBy = "orphan";
        this.deferredApprovals.update(ticketId, {
          status: "decided",
          decision: "deny",
          closedBy,
          decidedAt: Date.now(),
        });
        this.startRecoveryFromRecord({ ...record, status: "decided", decision: "deny", closedBy });
      }
    }
    this.pump();
  }

  /** 启动一条已决定检查点的恢复：llm 走持久 Inbox 事件；program 直接 resume */
  private startRecoveryFromRecord(record: DeferredCheckpoint): void {
    const decision: DeferredDecision = record.decision ?? "deny";
    if (this.mode === "llm") {
      const event = this.buildApprovalEvent(record, decision, record.closedBy);
      const existing = this.eventInbox?.list().find((e) => e.key === eventKey(event));
      if (existing?.status === "done") {
        // 极端崩溃窗口：事件已标 done 但检查点还在 → 直接恢复（不再依赖不会重放的事件）
        void this.resumeDeferredApproval(record.ticketId, decision).catch(() => {});
      } else if (existing?.status === "pending") {
        // 持久 Inbox 里已有这条审批事件：交给 RouterSession 重放（已在队列/在途的去重跳过）
        this.ensureRouterSession().replayPending();
      } else {
        this.ensureRouterSession().offer(event);
      }
    } else {
      void this.resumeDeferredApproval(record.ticketId, decision).catch(() => {});
    }
  }

  /** 清理一条不再恢复的检查点与相关标记（取消/已结束/孤儿）；若票据还 pending 则顺手撤销 */
  private cleanupDeferredRecord(record: DeferredCheckpoint, task?: Task): void {
    if (this.deferredThreads.get(record.task.threadId) === record.ticketId) {
      this.deferredThreads.delete(record.task.threadId);
    }
    this.deferredTaskTickets.delete(record.task.id);
    this.deferredApprovals.remove(record.ticketId);
    try {
      this.onCancelDeferred?.(record.ticketId);
    } catch {
      // 撤销票据失败不影响清理
    }
    if (task && task.status === "blocked") {
      task.status = "failed";
      task.result = "审批票据已失效或任务已取消";
      task.waitingFor = undefined;
      task.updatedAt = Date.now();
      this.emit(task);
    }
  }

  /** 从“中断待重跑”列表移除已被延迟审批检查点接管的同一任务，避免 /retry 重复创建 */
  private dropInterrupted(taskId: string): void {
    if (this.interrupted.some((t) => t.id === taskId)) {
      this.interrupted = this.interrupted.filter((t) => t.id !== taskId);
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
      if (t.status === "running" || t.status === "queued" || t.status === "blocked") {
        ids.add(t.threadId);
      }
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
 * 恢复时给权限层/模型的拒绝原因：把“为什么没批”说清楚，模型才能正确收尾而不是反复重试。
 * 用户点拒绝（closedBy 为空）保持与 PermissionManager.check 一致的“用户拒绝执行该操作”。
 */
function approvalReasonFor(
  decision: DeferredDecision,
  closedBy?: string,
): string | undefined {
  if (decision !== "deny") return undefined;
  switch (closedBy) {
    case "timeout":
      return "审批超时未确认，已按拒绝处理，未执行该操作";
    case "cancelled":
      return "审批已被取消，未执行该操作";
    case "shutdown":
      return "服务关闭导致审批未完成，已按拒绝处理，未执行该操作";
    case "invalid":
      return "审批票据与等待中的检查点不匹配，已按拒绝处理，未执行该操作";
    case "orphan":
      return "审批票据已丢失或失效，已按拒绝处理，未执行该操作";
    default:
      return "用户拒绝执行该操作";
  }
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
