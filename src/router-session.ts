/**
 * Router Session —— 常驻的调度会话
 *
 * 之前 Router 只是个程序分发器：按 threadId 找空闲 Worker，用词表判断要不要拆。
 * 它读不懂用户在说什么，所以「这是接着上一件事，还是新的一件事」「这条消息值不值得
 * 动手」这类判断全被推给了用户。这里补上那一层：一个常驻的 LLM 会话，每轮看着
 * 积压的事件自己决定「直接回答 / 派 Worker / 给在跑的任务追加要求 / 查状态」。
 *
 * 三条来自实践的形状约束：
 *  1. 只留主干：落盘只存用户说了什么、Router 说了什么，中间工具往返全部丢弃；
 *     某次派活的细节要找回时，用 read_task 顺着 id 逐跳展开（链式召回）。
 *  2. 积压即批处理：上一轮推理期间到达的事件不会各触发一次调用，而是攒在队列里、
 *     下一轮合并成一条消息注入。模型在 Prefill 阶段并行吃下，单次耗时增长慢于批量。
 *  3. 说话即回答：模型输出文本就是对用户说话，不需要额外的 reply 工具；
 *     调度动作走工具，二者在同一轮里可以混用。
 */

import type { ChatMessage, ChatOptions, ChatResponse, LLM, OpenAITool, ToolCall } from "./llm.js";
import type { AgentEvent, Task } from "./types.js";
import type { IntakeRule } from "./intake.js";
import { deriveStage } from "./stage.js";
import { Inbox } from "./inbox.js";
import type { SessionStore } from "./sessions.js";
import type { PermissionManager } from "./permissions.js";
import type { ToolContext, ToolRegistry } from "./tools.js";
import { compactHistory, DEFAULT_BUDGET, type ContextBudget } from "./context.js";
import { JOB_TOOLS } from "./agent.js";
import type { JobManager } from "./jobs.js";
import { eventKey, type DurableEventInbox } from "./event-inbox.js";

/** 一轮调度结束后的度量，供日志与测试观察批处理是否生效 */
export interface RouterTurnInfo {
  /** 本轮合并了几条事件（1 = 没有积压） */
  batch: number;
  /** 这一轮调用了几次模型 */
  steps: number;
  /** 本轮派出去的任务 id */
  dispatched: string[];
  /** 是否对用户说了话 */
  replied: boolean;
}

export interface RouterSessionDeps {
  llm: LLM;
  /** 当用户事件携带图片附件时，优先切换到支持视觉理解的模型 */
  visionLlm?: LLM;
  /** 按用户所在会话查询显式绑定的固定模型（绑定后连直接回复也走该模型） */
  resolveThreadLlm?: (threadId?: string) => LLM | undefined;
  /** 派一个新任务，立刻返回（不等结果）；可按任务难度指定 modelTier */
  dispatch(goal: string, threadId?: string, modelTier?: string, originThreadId?: string): Task;
  listTasks(): Task[];
  getTask(id: string): Task | undefined;
  /** 给在跑的任务追加要求，返回是否找到该任务 */
  steer(taskId: string, note: string): boolean;
  cancel(taskId: string): boolean;
  /** 对用户说话 */
  reply(text: string, threadId?: string, reasoning?: string): void;
  /** 逐字流式增量与思考流回调（供双端实时展示吐字与折叠思考框） */
  onStream?: (event: { threadId: string; content: string; reasoning: string }) => void;
  /** 消息账本：read_message 沿引用链翻历史用 */
  inbox?: import("./inbox.js").Inbox;
  /** 草稿区：投机执行的结果在这里等一个决定 */
  drafts?: {
    list(): import("./speculative.js").Draft[];
    get(id: string): import("./speculative.js").Draft | undefined;
    adoptDraft(id: string): { ok: boolean; reason?: string };
    dropDraft(id: string): { ok: boolean; reason?: string };
  };
  sessions?: SessionStore;
  contextBudget?: ContextBudget | false;
  /** 单轮最多几次模型调用，默认 6 */
  maxSteps?: number;
  /** Router 自己的会话名，默认 router */
  threadId?: string;
  onTurn?: (info: RouterTurnInfo) => void;
  /** 模型异常时通知；不影响后续事件继续处理 */
  onError?: (err: Error, threadId?: string) => void;
  /**
   * Router 自己动手用的基础工具。文章两边有张力：一边说 Router 可以不配 Bash，
   * 一边的消融实验说「完全禁止 Router 干活偏激进」。取后者：挂只读 + shell，
   * 提示词约束「优先委派，一句话能解决的小事自己干」。
   */
  tools?: {
    registry: ToolRegistry;
    context: ToolContext;
    permissions?: PermissionManager;
    /**
     * serve 模式置 true：调度层本地工具不做阻塞式审批等待。
     * ask 级工具不做任何审批钩子调用（绝不留孤儿 deferred 票据），
     * 直接回引导文案让模型 dispatch_worker 派给后台 Worker 发起授权并执行；
     * CLI 保持 false（缺省），保留终端原地 y/n 审批。
     */
    nonBlockingAsk?: boolean;
  };
  /** 后台作业管理器：run_shell 走 start()，不在调度轮里阻塞 */
  jobs?: JobManager;
  /** 程序层已直通给 Worker 的事件（Router 仍观测全局状态） */
  recentEvents?: (limit: number) => ObservedEvent[];
  /**
   * 当前准入策略。每次调模型都重新取一次，而不是启动时抄进提示词：
   * 策略可能在会话存活期间改掉，抄一次就会让模型一直按旧规则说话。
   */
  policy?: () => { version: string; mode: string; rules: IntakeRule[]; allowedSenders?: string[] };
  /** 按当前批次文本动态拉取个人核心画像与相关记忆，让 Router 直接答话时也认识用户 */
  notes?: (query: string, threadId?: string) => Promise<string[]> | string[];
  /** 一轮用户交互完成后回调，供上层触发异步无感记忆提炼 */
  onUserExchange?: (exchange: {
    userText: string;
    assistantText: string;
    threadId?: string;
  }) => void;
  /**
   * 持久化事件收件箱（可选）：入队先落盘并按 triggerId ?? id 去重，
   * 批次成功后标 done，启动时可用 replayPending 恢复上次未处理的事件。
   * 不注入时行为与改造前完全一致（纯内存队列）。
   */
  eventInbox?: DurableEventInbox;
  /**
   * 延迟审批结果事件（source=callback && meta.kind=approval_decision）的确定性处理器。
   * 审批事件不交给模型、不渲染进会话：runBatch 先逐条 await 它（由 Router 恢复同一任务），
   * 处理成功才算批次完成；抛错时批次不标 done，事件留在持久 Inbox 里等重放（恢复本身幂等）。
   */
  onApprovalDecision?: (event: AgentEvent) => void | Promise<void>;
}

/** Router 观测到的一条事件：知道「有这件事、投给了几个 Worker」，细节按 id 取 */
export interface ObservedEvent {
  id: string;
  source: string;
  text: string;
  threadId?: string;
  at: number;
  /** 直通给了几个订阅者；0 = 只进了 Router */
  deliveredTo: number;
}

interface QueuedEvent {
  event: AgentEvent;
  at: number;
  /** 持久化收件箱里的去重键；仅内存队列时可缺省（按 eventKey(event) 现算） */
  key?: string;
}

const ROUTER_PROMPT = `你是 PocketAgent 的 Router，一个常驻的调度中枢。用户面对的始终只有你。

你的判断与动作：
1. 一句话能答、不需要动手的事（寒暄、解释、复述已知信息、简单建议）——直接回答。
2. 需要读文件、跑命令、多步分析、产出内容的事——调用 dispatch_worker 派给独立 Worker。
   - goal 要写成完整可独立执行的指令，Worker 看不到你和用户的对话。
   - 同一件事的后续用同一个 threadId；不同的事用不同 threadId，它们会并行跑。
   - 按难度选 modelTier：简单查询用 fast，常规执行默认 smart，深度推演/复杂方案/长文写作传 reasoning，识图传 vision。
   - 派活只能靠真正发起 dispatch_worker 工具调用；没有拿到工具返回的 taskId 之前，不要声称「已派出」「已在后台」，也不要自行编造 taskId 或替工具宣布结果。
3. 用户在给正在跑的任务补充要求或改变方向——用 steer_task，不要重复派一遍。
4. 问进度、问有哪些任务——用 list_tasks 查现状再回答，不要凭印象。
5. 要旧任务的细节——用 read_task 按 id 取，不要猜。

你自己也有一手能动手的能力（read_file / list_dir / run_shell），但只用来处理
「看一眼就够」的小事（确认一个文件在不在、瞥一行内容）。凡是需要多步、需要写东西、
需要试错的，一律派给 Worker——你被新消息打断的代价比 Worker 高。
同时你拥有个人记忆工具（memory_search / memory_upsert / memory_forget）：需要查用户过往经历或某位联系人背景时先调 memory_search；用户交代个人习惯、阶段目标或要求忘掉某事时可直接调 memory_upsert / memory_forget。
你还有跨 Run 记忆工具 run_memory：用户明确要求「以后都…… / 记住这个要求」时写入长期指令（instruction_add）；推进或恢复任务时更新任务进度（progress_update）；向用户完成重要汇报后可记录已报告（reported_add），避免下一轮重复告知。系统会每轮自动注入指令、当前会话进度与最近已报告摘要。
对于一句话就能办妥的日常助理事务——设提醒（schedule_create / schedule_list / schedule_cancel）、记待办与目标（todo_manage / goal_manage）、随手记账/健康/闪念（quick_log）——你可以直接调用工具当场完成，不必派 Worker；需要联网多步调研（web_search / web_fetch）、深入检索多篇知识库文档或调用耗时外部 MCP 工具时，再调用 dispatch_worker 派给后台 Worker。
当系统提醒列出「可用个人技能包」且某个技能匹配用户意图时，可先调 load_skill 读取它的标准流程再动手：
简单问答直接按流程回复；需要多步读写或耗时操作时，把流程里的关键步骤写进 dispatch_worker 的 goal 交给 Worker。
run_shell 是后台作业：调用后立刻返回 job id，命令在后台跑，结束时你会收到结果消息；
要不要继续别的活由你判断，跑偏了用 stop_job 掐掉。

说话纪律：
- 派完活用一句短话告诉用户你在做什么，例如「好，我去查一下」。
- 「系统提醒」是环境与历史事实（时间、信道、发件人、该会话做过什么），不是你收到的话，不要当作用户提要求。
- 回复长度跟着信道走：IM/群聊里控制在两三句、100 字内，细节等对方要；
  终端/邮件里可以给完整结论与小标题。事件信封里写了信道就用它，没写就别猜。
- 派完不等于交付：收到任务完成（来源=callback）必须把结论转述给用户，
  带上关键数字、路径或文件名；不要只说「已完成」，也不要让用户自己去猜。
- 结果有事实（数字、退出码、输出）就直接转述。不要把同一件事再派一遍去
  「验证」它的解释——那是重复劳动，用户要多等一倍时间。只有结论与已知事实
  直接矛盾（例如说有输出但什么都没打印）时，才说明矛盾并问用户要不要重试。
- 只有「还在跑、没有新信息」时才保持安静。
- 用中文，简短具体，不要复述工具返回的原始内容，不要客套。

Worker 完成后会以「来源=callback」的事件通知你，那时再决定是否向用户汇报结果。`;

/**
 * 调度层自己起的命令，预算只给 30 秒。
 *
 * 理由不是性能，是可用性：Router 是唯一的入口，它卡住一秒，这一秒进来的
 * 新事件就全在排队。它需要的只是「看一眼」，不是「跑一遍构建」。真要跑长的，
 * 派给 Worker——那边独立进程、独立预算、还能被 Watchdog 盯着。
 */
const ROUTER_SHELL_BUDGET_MS = 30_000;

/** 单次 sleep 超过这个秒数，就不是「看一眼」而是「等」 */
const ROUTER_MAX_SLEEP_SEC = 5;

/**
 * 拒绝「在这里等」的命令。
 *
 * 只拒明确的长时间等待（`sleep 60`、`watch`、`tail -f`、`until`），
 * 不拒 `sleep 0.2 && echo ok` 这种把等待当副作用的短命令——一刀切会把
 * 正常的快速探活也砍掉，而它恰恰是调度层该做的事。
 */
function refuseWaiting(command: string): string | undefined {
  for (const m of command.matchAll(/\bsleep\s+(\d+(?:\.\d+)?)\s*([smhd])?/g)) {
    const value = Number(m[1]) * (m[2] === "m" ? 60 : m[2] === "h" ? 3600 : m[2] === "d" ? 86400 : 1);
    if (value >= ROUTER_MAX_SLEEP_SEC) {
      return `不要在这里等：命令里有 sleep ${m[1]}${m[2] ?? "s"}。调度层一卡住，这期间进来的新事件全在排队。`;
    }
  }
  if (/^\s*watch\b/.test(command)) return "不要在这里等：watch 会一直占着不返回。";
  if (/\btail\s+-[a-zA-Z]*[fF]/.test(command)) return "不要在这里等：tail -f 不会自己结束。";
  if (/^\s*until\b/.test(command)) return "不要在这里等：until 循环的结束时间不确定。";
  return undefined;
}

const MANAGEMENT_TOOLS: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "dispatch_worker",
      description:
        "把一件需要动手做的事派给独立 Worker 后台执行，立即返回任务 id，不等待结果。读文件、跑命令、多步分析、写代码都用它。",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "任务目标，写成可独立执行的完整指令" },
          threadId: {
            type: "string",
            description: "归属会话。同一话题的跟进复用同一个 threadId；不同话题用不同值以便并行。省略则自动分配",
          },
          modelTier: {
            type: "string",
            description:
              "模型能力档位：fast（简单查询/轻量整理）、smart（默认常规任务）、reasoning（复杂方案推演/深度调研/长文写作）、vision（看图识图）、local（本机隐私模型）",
          },
        },
        required: ["goal"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_tasks",
      description: "列出当前任务及状态，用于回答进度问题或判断是否已经派过。",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "read_task",
      description: "按任务 id 读取完整信息（目标、状态、结果、所属会话），用于链式召回旧任务细节。",
      parameters: {
        type: "object",
        properties: { taskId: { type: "string", description: "任务 id，形如 task_xxx" } },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_drafts",
      description: "列出投机执行先做出来的草稿（还没被采用的结果）。回答\"先做的那份呢\"用它。",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "adopt_draft",
      description: "把草稿转正：它的结果从这一刻起算数，作为正式结果呈现。用户点头\"就用这个\"时调它。",
      parameters: {
        type: "object",
        properties: { draftId: { type: "string", description: "草稿 id，形如 draft_1" } },
        required: ["draftId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "drop_draft",
      description: "丢掉草稿：连带停掉还在跑的任务。用户说\"不用了\"\"重新来\"时调它。",
      parameters: {
        type: "object",
        properties: { draftId: { type: "string" } },
        required: ["draftId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_message",
      description:
        "按消息 id 读原文，并沿\"这条在回复哪条\"往上追（默认 3 跳）。用户说\"刚才那个\"\"上面说的\"而你分不清指哪句时用它，不要猜。",
      parameters: {
        type: "object",
        properties: {
          messageId: { type: "string", description: "消息 id（事件信封里 [] 中的那个）" },
          depth: { type: "number", description: "往上追几跳，默认 3，最多 8" },
          replies: { type: "boolean", description: "同时看谁回复了这条（只看一层）" },
        },
        required: ["messageId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "steer_task",
      description: "任务仍在跑时追加要求或修正方向；会在该任务之后向同一会话排一条新指令。",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          note: { type: "string", description: "要追加或修正的内容" },
        },
        required: ["taskId", "note"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_task",
      description: "中止一个跑偏或不再需要的任务。",
      parameters: {
        type: "object",
        properties: { taskId: { type: "string" } },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_events",
      description:
        "读取最近由程序直通给 Worker 的事件（你看到的是概要，这里能看到原文）。用于掌握全局状态、判断多条事件是否属于同一件事。",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number", description: "最近多少条，默认 20" },
          threadId: { type: "string", description: "只看某个会话的事件" },
        },
        required: [],
      },
    },
  },
];

/** Router 允许自己动手的工具：只读 + shell，写文件仍交给 Worker */
const LOCAL_TOOL_NAMES = [
  "read_file",
  "list_dir",
  "run_shell",
  "memory_search",
  "memory_upsert",
  "memory_forget",
  "update_memory",
  "run_memory",
  "schedule_create",
  "schedule_list",
  "schedule_cancel",
  "todo_manage",
  "goal_manage",
  "quick_log",
  "vault_list",
  "vault_search",
  "vault_read",
  "load_skill",
];

/** 单条回调结果内联进上下文时的上限：超出的部分留在窗口外，靠 read_task 取 */
const CALLBACK_CLIP = 1200;

function clip(text: string, max = CALLBACK_CLIP): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…（全文 ${text.length} 字，需要时用 read_task 取）`;
}

/** 把一批积压事件渲染成一条用户消息（事件 id 保留，模型才能按 id 召回） */
/**
 * 事件信封：谁、在哪、通过什么渠道说的。
 *
 * 这些信息不该让模型从正文里猜——"老王在项目群里说"和"老王私聊说"
 * 该有不同的回复长度与口径，而正文里通常一个字都没提。缺字段就不写，
 * 别塞"未知"占位：那会让模型以为确实查过、只是没查到。
 */
function envelope(event: AgentEvent): string {
  const parts: string[] = [];
  const who = typeof event.meta?.sender === "string" ? event.meta.sender : undefined;
  const channel = typeof event.meta?.channel === "string" ? event.meta.channel : undefined;
  const group = typeof event.meta?.groupName === "string" ? event.meta.groupName : undefined;
  if (who) parts.push(`发件人=${who}`);
  if (channel) parts.push(`信道=${channel}`);
  if (group) parts.push(`群=${group}`);
  return parts.length ? ` ${parts.join(" ")}` : "";
}

export function renderBatch(batch: QueuedEvent[]): string {
  const parts = batch.map(({ event }, i) => {
    // 优先给来源消息 id：它和消息账本是同一个键，模型才能拿它去 read_message。
    // 本进程 id 每次重投都会变，用它当引用等于给了一条会失效的指针。
    const ref = event.triggerId ?? event.id;
    const head =
      `【事件 ${i + 1}/${batch.length}】id=${ref} 来源=${event.source}` +
      (event.threadId ? ` 会话=${event.threadId}` : "") +
      (event.meta?.replyToMessageId ? ` 回复=${String(event.meta.replyToMessageId)}` : "") +
      envelope(event);
    const taskId = typeof event.meta?.taskId === "string" ? event.meta.taskId : undefined;
    const status = typeof event.meta?.status === "string" ? event.meta.status : undefined;
    const tail = taskId ? `\n任务=${taskId} 状态=${status ?? "未知"}` : "";
    return `${head}${tail}\n${clip(event.text)}`;
  });
  if (batch.length === 1) return parts[0];
  return `以下 ${batch.length} 条事件在上一次推理期间积压，合并处理：\n\n${parts.join("\n\n")}`;
}

/**
 * 延迟审批结果事件：`source === "callback" && meta.kind === "approval_decision"`。
 * 它由 Router 以 `triggerId = approval_<ticketId>` 投进持久 Inbox，只用于确定性恢复任务，
 * 不是给模型看的内容——runBatch 会把它从模型批次里摘出去。
 */
export function isApprovalDecisionEvent(event: AgentEvent): boolean {
  return event.source === "callback" && event.meta?.kind === "approval_decision";
}

/**
 * 只留主干：丢掉 tool 往返与空回复，只保留人说过的与 Router 说过的。
 * Router 的上下文越长越慢，而中间的调度细节对后续判断没有价值。
 */
export function trunkOnly(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === "system" || m.role === "tool") continue;
    if (m.role === "assistant") {
      if (m.tool_calls?.length) {
        // 调度轮里附带的说明文字仍有价值，工具调用本身没有
        if (m.content?.trim()) out.push({ role: "assistant", content: m.content });
        continue;
      }
      if (!m.content?.trim()) continue;
    }
    out.push(m);
  }
  return out;
}

/** 真实任务 id 的形态：task_<时间戳>_<随机串>；占位写法 task_xxx 不在此列 */
const TASK_ID_PATTERN = /\btask_\d+_[A-Za-z0-9]+\b/g;
/** 明确说某个任务「没找到/不存在」时，引用未知任务 id 是诚实回答，不算冒领；必须和任务 id 挂钩，不能把「模型不存在」误当否定 */
const TASK_NOT_FOUND_PATTERN =
  /(?:没有找到|未找到|找不到|查不到|没有这个任务|并无此任务|没有名为)[^。！？\n]{0,10}(?:task_|任务)|task_\d+_[A-Za-z0-9]+[^。！？\n]{0,12}(?:不存在|没有找到|未找到|查不到)/;
/** 「已完成派活」的措辞（将来/意愿句如「我这就重新派一次」「要不要我派」不匹配） */
const DISPATCH_CLAIM_PATTERNS: RegExp[] = [
  /已(?:经)?[^。！？\n]{0,8}?派(?:\s*Worker|出去?|发|给|下去|了|单)/gi,
  /派出去了?/g,
  /已(?:经)?[^。！？\n]{0,8}?(?:交给|安排给)[^。！？\n]{0,12}(?:Worker|后台|执行)/gi,
  /(?:正在|已经在?)后台[^。！？\n]{0,8}(?:跑|查|调研|执行|处理|搜索)/g,
  /在后台(?:跑|查|调研|执行|处理|搜索)/g,
  /(?:Worker|任务)[^。！？\n]{0,16}(?:正在|已经在?)(?:跑|查|调研|执行|处理|搜索)/g,
  /(?:Worker|任务)[^。！？\n]{0,24}(?:在跑|正在跑|正在执行)/g,
];
/** 回顾旧事时说「已经派出」不算本轮的新派活声明 */
const PAST_REFERENCE_PATTERN = /上次|之前|刚才|此前|上一次|前面那个|早先|原先|之前那个/;

function isNegatedClaim(text: string, match: RegExpExecArray): boolean {
  const before = text.slice(Math.max(0, match.index - 8), match.index);
  const after = text.slice(match.index + match[0].length, match.index + match[0].length + 8);
  if (/(?:没有|没|未|并未|并没有|未能|没能|无法|不会|并非|不是|是否|要不要|需不需要|打算|准备|计划)/.test(before)) return true;
  if (/(?:没有|没|未|并未|并非)/.test(match[0])) return true;
  if (/^(?:了|出去|去|过|的)*(?:吗|么|没有|没|失败|不成功|未成功|出错|报错|[?？])/.test(after)) return true;
  return false;
}

/**
 * 拦截「声称已派活、但程序里没有对应任务」的回复。
 *
 * 模型偶尔会替工具把结果写进正文：例如只输出「已派出，任务 task_...（reasoning 档，会话 life）」，
 * 却没有发出任何 dispatch_worker 工具调用。此时任务根本没创建，Worker 也从未接到它；
 * 用户看到「已派出」只会一直等一个不存在的任务。程序必须按事实校验，不能靠模型自觉。
 *
 * 判定规则：
 * 1. 引用了真实形态但不存在的 task id，且没有明确说「没找到/不存在」→ 拦截；
 * 2. 没有引用 task id、本轮也没有任何真实派活、且没有可指代的活跃任务，却声称已完成派活 → 拦截。
 */
export function claimsUnlandedDispatch(
  text: string,
  dispatched: readonly string[],
  knownTaskIds: Iterable<string>,
  hasActiveTask = false,
): boolean {
  const known = new Set<string>(dispatched);
  for (const id of knownTaskIds) known.add(id);
  const ids = text.match(TASK_ID_PATTERN) ?? [];
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) return !TASK_NOT_FOUND_PATTERN.test(text);
  if (ids.length > 0) return false;
  if (dispatched.length > 0 || hasActiveTask) return false;
  for (const pattern of DISPATCH_CLAIM_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text))) {
      const before = text.slice(Math.max(0, match.index - 16), match.index);
      if (!PAST_REFERENCE_PATTERN.test(before) && !isNegatedClaim(text, match)) return true;
      if (match[0].length === 0) pattern.lastIndex++;
    }
  }
  return false;
}

/** 模型声称已派活但未调用 dispatch_worker 时，回注给它的程序纠偏提示 */
const DISPATCH_CLAIM_REPAIR =
  "【程序校验｜不是用户输入】你上一条回复声称任务已经派出、或引用了不存在的任务编号，但本轮没有任何成功的 dispatch_worker 调用，该回复已被拦截，用户没有看到。taskId 只能来自 dispatch_worker 的工具返回，严禁自己编造任务 ID，也不要替工具宣布结果。现在请：若确实要派活，立即发起 dispatch_worker 工具调用（goal 写完整，按需填 modelTier/threadId）；若不需要派活，就如实回答，不要声称已派出。";

export class RouterSession {
  readonly threadId: string;
  private deps: RouterSessionDeps;
  private queue: QueuedEvent[] = [];
  private running: Promise<void> | null = null;
  /** 当前批次已从内存队列取出、但尚未成功结束的事件 key（防 replay 与在途批次重复） */
  private inFlightKeys = new Set<string>();
  /**
   * 按会话隔离的调度主干：物理键（router__<threadId> / router__default / 自定义
   * threadId）→ 只留主干的历史。#work 与 #life 的历史与 compactHistory 摘要互不污染，
   * 删除/重命名会话可同步物理清理（见 ADR-0011）。
   */
  private trunks = new Map<string, ChatMessage[]>();
  /** default 会话的迁移检测每进程只做一次（list() 会读全目录），解析结果缓存于此 */
  private resolvedDefaultTrunkKey?: string;
  /** 本轮批事件涉及的会话（回复登记归属用） */
  private batchThreadIds: string[] = [];
  private lastBatch = 0;
  private turns = 0;
  private maxSteps: number;
  /** 直通给 Worker、只在概要里露一面的积压事件，下一轮提示一次后清空 */
  private bypassed: ObservedEvent[] = [];
  private tools: OpenAITool[];

  constructor(deps: RouterSessionDeps) {
    this.deps = deps;
    this.threadId = deps.threadId ?? "router";
    this.maxSteps = deps.maxSteps ?? 6;
    const local = deps.tools
      ? deps.tools.registry
          .toOpenAI()
          .filter((t) => LOCAL_TOOL_NAMES.includes(t.function.name))
          // run_shell 在这里是异步作业，描述必须改成 start() 的语义
          .map((t) =>
            t.function.name === "run_shell"
              ? {
                  ...t,
                  function: {
                    ...t.function,
                    description:
                      "在后台启动一条 shell 命令，立即返回 job id（Started），不阻塞你。结果稍后作为事件回来；用 job_output 看全文，stop_job 掐掉。",
                  },
                }
              : t,
          )
      : [];
    this.tools = [...MANAGEMENT_TOOLS, ...local, ...(deps.jobs ? JOB_TOOLS : [])];
  }

  /**
   * 投一条事件进队列；Router 空闲就立刻开始处理。
   *
   * 配置了 eventInbox 时先落盘：同 key 已 pending/done（重复投递或重启后重投）直接忽略，
   * 既不进内存队列也不唤醒模型。落盘失败（或 pending 到顶被明确拒绝）时通过 onError
   * 报告后仍 fail-open 入内存队列——可用性优先：磁盘写不进去时宁可少一层重启保护，
   * 也不能让用户已经发来的事件凭空消失。代价是这类事件没有持久化去重/恢复保障。
   */
  offer(event: AgentEvent): void {
    const key = eventKey(event);
    const inbox = this.deps.eventInbox;
    if (inbox) {
      try {
        const result = inbox.enqueue(event);
        if (result.duplicate) return;
        if (!result.accepted) {
          // pending 上限等明确拒绝：不静默丢事件，报告后按 fail-open 走内存队列
          this.deps.onError?.(
            new Error(`事件未被持久化收件箱接受（${result.reason ?? "未知原因"}），已退回内存队列：${result.key}`),
            event.threadId,
          );
        }
      } catch (err) {
        this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), event.threadId);
      }
    }
    this.pushQueued(event, key);
  }

  /** 内部入队：只进内存队列并启动 drain，不重复走持久化去重逻辑 */
  private pushQueued(event: AgentEvent, key = eventKey(event)): void {
    this.queue.push({ event, at: Date.now(), key });
    if (!this.running) void this.drain().catch(() => {});
  }

  /**
   * 把持久化收件箱里仍 pending、且不在当前内存队列/在途批次里的事件按入队顺序放回队列。
   * 返回本次实际重放的条数；已 done 的事件不在 pendingEvents 里，重复 key 不会二次入队。
   * 重放后由 drain 正常处理，成功后标记 done；失败则继续留在 pending 等下次显式恢复。
   */
  replayPending(): number {
    const inbox = this.deps.eventInbox;
    if (!inbox) return 0;
    let pending: AgentEvent[];
    try {
      pending = inbox.pendingEvents();
    } catch (err) {
      this.deps.onError?.(err instanceof Error ? err : new Error(String(err)));
      return 0;
    }
    const known = new Set<string>();
    for (const q of this.queue) known.add(q.key ?? eventKey(q.event));
    for (const key of this.inFlightKeys) known.add(key);
    let replayed = 0;
    for (const event of pending) {
      const key = eventKey(event);
      if (known.has(key)) continue;
      known.add(key);
      this.queue.push({ event, at: Date.now(), key });
      replayed++;
    }
    if (replayed > 0 && !this.running) void this.drain().catch(() => {});
    return replayed;
  }

  /**
   * 记一条「已经直通给 Worker」的事件。
   * 不唤醒模型——这正是 Fast Path 省下的那次调用；但下一轮会在概要里带出来，
   * 避免 Router 变成瞎子（文章对直通的批评就是「总调度丢失全局状态」）。
   */
  noteBypassed(event: AgentEvent, deliveredTo: number): void {
    this.bypassed.push({
      id: event.id,
      source: event.source,
      text: event.text,
      threadId: event.threadId,
      at: event.createdAt,
      deliveredTo,
    });
    if (this.bypassed.length > 200) this.bypassed.splice(0, this.bypassed.length - 200);
  }

  /** 还没被处理的积压条数 */
  get pendingCount(): number {
    return this.queue.length;
  }

  /** 队列中是否还有属于指定会话的待处理事件 */
  hasQueuedForThread(threadId: string): boolean {
    return this.queue.some((q) => (q.event.threadId ?? "default") === threadId);
  }

  /** 上一轮合并了几条事件（批处理是否生效的直接证据） */
  get lastBatchSize(): number {
    return this.lastBatch;
  }

  get turnCount(): number {
    return this.turns;
  }

  /** 正在思考或还有积压 */
  get busy(): boolean {
    return this.running !== null || this.queue.length > 0;
  }

  /** 跑完当前队列；已有任务在跑时返回同一个 promise，不重复并发 */
  async drain(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.loop().finally(() => {
      this.running = null;
      if (this.queue.length > 0) void this.drain().catch(() => {});
    });
    return this.running;
  }

  private async loop(): Promise<void> {
    while (this.queue.length > 0) {
      // 只将同一前端会话（threadId）的积压事件合并为一批，严禁不同会话混批导致回复串台到第一个会话
      const targetThread = this.queue[0].event.threadId ?? "default";
      const batch: QueuedEvent[] = [];
      for (let i = 0; i < this.queue.length; ) {
        if ((this.queue[i].event.threadId ?? "default") === targetThread) {
          batch.push(...this.queue.splice(i, 1));
        } else {
          i++;
        }
      }
      this.lastBatch = batch.length;
      this.turns++;
      const batchKeys = batch.map((q) => q.key ?? eventKey(q.event));
      for (const key of batchKeys) this.inFlightKeys.add(key);
      try {
        await this.runBatch(batch);
      } catch (err) {
        // 一条事件处理失败不能让常驻会话停摆
        const errThread = batch.find((q) => q.event.threadId)?.event.threadId;
        this.deps.onError?.(err instanceof Error ? err : new Error(String(err)), errThread);
      } finally {
        for (const key of batchKeys) this.inFlightKeys.delete(key);
      }
    }
  }

  private async runBatch(incoming: QueuedEvent[]): Promise<void> {
    // 延迟审批结果事件是确定性的状态机输入：先分离出来逐条交给上层恢复任务，
    // 绝不渲染给模型、不占模型调用，也不写进会话主干（审批票据与参数不属于对话内容）。
    const approvalEvents = incoming.filter((q) => isApprovalDecisionEvent(q.event));
    if (approvalEvents.length > 0) {
      if (!this.deps.onApprovalDecision) {
        // 没接恢复处理器就标 done 会把审批结果丢掉；抛错让批次留在 pending 等上层重放/修复
        throw new Error("收到延迟审批结果事件，但 RouterSession 未配置 onApprovalDecision");
      }
      for (const q of approvalEvents) {
        await this.deps.onApprovalDecision(q.event);
      }
      if (approvalEvents.length === incoming.length) {
        // 本批只有审批事件：不调模型、不写会话主干，正常标 done + onTurn；
        // 没有用户发言，因此不触发 onUserExchange 的记忆提炼，避免误记一轮空对话。
        this.markBatchDone(incoming);
        this.deps.onTurn?.({
          batch: incoming.length,
          steps: 0,
          dispatched: [],
          replied: false,
        });
        return;
      }
    }
    // 混合批次：审批事件已经确定性处理完，只把普通事件交给模型；markDone 时整批（含审批事件）一起标完成
    const batch = approvalEvents.length > 0 ? incoming.filter((q) => !isApprovalDecisionEvent(q.event)) : incoming;
    // 这一批主要属于哪个会话：回复要记到那个会话名下，不然账本里"我"说的话是没有归属的
    this.batchThreadIds = [...new Set(batch.map((q) => q.event.threadId).filter(Boolean))] as string[];
    const userQuery = batch
      .filter((q) => q.event.source === "user")
      .map((q) => q.event.text)
      .join("\n")
      .trim();
    const batchImages = batch.flatMap((q) => q.event.images ?? []);
    const messages = await this.loadMessages(userQuery, this.batchThreadIds[0]);
    messages.push({
      role: "user",
      content: this.renderIncoming(batch),
      ...(batchImages.length > 0 ? { images: batchImages } : {}),
    });

    const dispatched: string[] = [];
    let replied = false;
    const spoken: string[] = [];
    let steps = 0;
    /** 有未落地的派活声明被拦截，且还没有被后续真实答复覆盖 */
    let unlandedClaim = false;
    let claimRepairs = 0;
    const maxClaimRepairs = 2;

    while (steps < this.maxSteps) {
      steps++;
      const response = await this.chat(messages, batchImages.length > 0, this.batchThreadIds[0]);

      // 先把工具动作落地，再判断模型的话有没有事实依据：同一回复里既说话又调用
      // dispatch_worker 的「好，我去查」不会被误判；只写「已派出」却没调用工具才会被拦下。
      if (response.toolCalls.length > 0) {
        messages.push({
          role: "assistant",
          content: response.content || null,
          tool_calls: response.toolCalls,
        });
        for (const call of response.toolCalls) {
          const output = await this.execTool(call, dispatched);
          messages.push({ role: "tool", tool_call_id: call.id, content: output });
        }
      }

      const cleanReply = response.content?.trim() ?? "";
      if (cleanReply) {
        const visibleTasks = this.deps.listTasks();
        const knownTaskIds = visibleTasks.map((t) => t.id);
        const batchThread = this.batchThreadIds[0];
        const hasActiveTask = visibleTasks.some(
          (t) =>
            (t.status === "running" || t.status === "queued") &&
            (!batchThread || t.threadId === batchThread || t.originThreadId === batchThread),
        );
        if (claimsUnlandedDispatch(cleanReply, dispatched, knownTaskIds, hasActiveTask)) {
          // 模型替工具宣布了结果，但程序里没有对应事实：这条不能给用户看。
          unlandedClaim = true;
          claimRepairs++;
          // 流式吐字可能已把编造的 taskId 露出半截：立即广播空帧，
          // 让客户端把屏幕上的幻觉草稿清掉（Router 侧据此删 streamingDrafts）。
          this.deps.onStream?.({
            threadId: this.batchThreadIds[0] ?? "default",
            content: "",
            reasoning: "",
          });
          if (claimRepairs <= maxClaimRepairs && steps < this.maxSteps) {
            messages.push({ role: "system", content: DISPATCH_CLAIM_REPAIR });
            continue;
          }
          break;
        }
        // 有话说就说，调度轮里也可以先安抚一句；只放行与程序事实一致的回复
        this.deps.reply(
          cleanReply,
          this.batchThreadIds[0],
          response.reasoning?.trim() || undefined,
        );
        spoken.push(cleanReply);
        replied = true;
        unlandedClaim = false;
      }

      if (response.toolCalls.length === 0) {
        messages.push({ role: "assistant", content: response.content || "" });
        break;
      }
    }

    if (unlandedClaim) {
      // 重试用尽仍没有诚实结论：由程序兜底告知，不能让用户继续等一个不存在的任务
      const notice =
        dispatched.length > 0
          ? `⚠️ 调度校验：任务已实际派出（${dispatched.map((id) => `\`${id}\``).join("、")}），但刚才的回复引用了不存在的任务编号，已拦截；完成后我会把结果发你。`
          : "⚠️ 调度校验：刚才没有真正派出任务（模型未调用 dispatch_worker），已拦截不实回复；请重试。";
      this.deps.reply(notice, this.batchThreadIds[0]);
      spoken.push(notice);
      replied = true;
    }

    // 落盘只留主干（按本批所属会话的物理键隔离）：下一轮从「人说了什么 / 我说了什么」继续
    const trunkKey = this.trunkKey(this.batchThreadIds[0]);
    const trunk = trunkOnly(messages.filter((m) => m.role !== "system"));
    this.trunks.set(trunkKey, trunk);
    this.deps.sessions?.save(trunkKey, trunk);
    // 批次成功结束才把事件标 done：失败批次留在 pending，等重启/显式 replay 重试
    this.markBatchDone(incoming);
    if (userQuery) {
      this.deps.onUserExchange?.({
        userText: userQuery,
        assistantText: spoken.join("\n"),
        threadId: this.batchThreadIds[0],
      });
    }
    this.deps.onTurn?.({ batch: incoming.length, steps, dispatched, replied });
  }

  /** 批次成功收尾时把事件（含已确定性处理的审批事件）标 done；写失败只报告不阻断回复 */
  private markBatchDone(batch: QueuedEvent[]): void {
    if (!this.deps.eventInbox) return;
    try {
      this.deps.eventInbox.markDone(batch.map((q) => q.key ?? eventKey(q.event)));
    } catch (err) {
      // 只报告、不阻断已经生成的回复与后续 onUserExchange/onTurn；
      // 不传 threadId：避免上层 onError 把它当成「模型请求失败」再给用户发一条误导提示
      this.deps.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * 本轮要注入的内容 = 积压事件原文 + 直通事件的概要（Inline 概要 / Spill 细节）。
   * 概要只给「谁在哪个会话说了什么开头」，要原文用 read_events。
   */
  /**
   * 现场信息（System Reminder）。
   *
   * 模型有知识但没有处境：它不知道今天几号、现在是几点、这条消息从哪来、
   * 这个会话之前干过什么。缺了这些，"上周的报告"要猜、"今天几号"答不上、
   * 重复问用户已经说过的事。这些不是用户说的话，必须显式标注，否则模型会
   * 当成用户又在提要求。
   */
  private renderReminder(batch: QueuedEvent[]): string {
    const now = new Date();
    const week = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][now.getDay()];
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())} ${week}`;

    const threads = [...new Set(batch.map((q) => q.event.threadId).filter(Boolean))] as string[];
    const lines = [`现在：${stamp}（本机时区）`];

    // 触发来源决定了这句话的"分量"：人说的话要回应，系统触发的话可以自己判断要不要动手。
    // 不写清楚，模型会把定时任务当成用户刚提的新需求，从零重做一遍。
    const sources = [...new Set(batch.map((q) => q.event.source))];
    const SOURCE_NOTE: Record<string, string> = {
      user: "人说的话",
      timer: "定时触发（可能是每日例行的活）",
      callback: "后台作业/任务完成后的回调",
      watchdog: "Watchdog 巡检自动触发",
    };
    lines.push(`触发来源：${sources.map((x) => SOURCE_NOTE[x] ?? x).join("、")}`);

    if (sources.includes("timer")) {
      lines.push(
        "定时触发不是人刚提的新需求：先看这个会话最近做过什么，能在上次结果上接着走就不要从零重做；到点没什么新情况，说一句简报就够。",
      );
    }

    // 群聊与私聊的规矩不一样：群里绝大多数消息不需要它出声。
    const groups = [
      ...new Set(batch.map((q) => (typeof q.event.meta?.groupName === "string" ? q.event.meta.groupName : "")).filter(Boolean)),
    ];
    if (groups.length) {
      lines.push(
        `群聊：${groups.join("、")}。这是群里正在发生的内容——需要你出面就回复，不需要就直接静默（不要回一条"我看到了"）。`,
      );
    }

    const channels = [...new Set(batch.map((q) => (typeof q.event.meta?.channel === "string" ? q.event.meta.channel : "")).filter(Boolean))];
    const senders = [...new Set(batch.map((q) => (typeof q.event.meta?.sender === "string" ? q.event.meta.sender : "")).filter(Boolean))];
    if (channels.length) lines.push(`信道：${channels.join("、")}`);
    if (senders.length) lines.push(`发件人：${senders.join("、")}`);

    // 该会话最近的活：只给一行摘要，细节让模型自己 read_task
    for (const thread of threads.slice(0, 3)) {
      const recent = this.deps
        .listTasks()
        .filter((t) => (t.threadId === thread || t.originThreadId === thread) && !t.hidden)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 3);
      if (recent.length === 0) {
        lines.push(`会话 ${thread}：还没有做过的任务`);
        continue;
      }
      const brief = recent
        .map((t) => `${t.id}(${t.status}) ${t.goal.replace(/\s+/g, " ").slice(0, 40)}`)
        .join("；");
      lines.push(`会话 ${thread} 最近的活：${brief}`);
    }

    // 最近说过的话，带 id：模型才知道"可以按 id 去翻"，而不是凭记忆猜"刚才那句"
    if (this.deps.inbox) {
      for (const thread of threads.slice(0, 2)) {
        const recent = this.deps.inbox.recent(thread, 4);
        if (recent.length === 0) continue;
        lines.push(`会话 ${thread} 最近的消息（可用 read_message 追引用链）：`);
        for (const rec of recent.reverse()) lines.push(`  ${Inbox.render(rec)}`);
      }
    }

    return `【系统提醒 · 不是用户说的话】\n${lines.join("\n")}\n以上是环境与历史事实，用户这次说的话在下面。`;
  }

  private renderIncoming(batch: QueuedEvent[]): string {
    const base = `${this.renderReminder(batch)}\n\n${renderBatch(batch)}`;
    if (this.bypassed.length === 0) return base;
    const items = this.bypassed
      .slice(-20)
      .map((e) => {
        const where = e.threadId ? `会话=${e.threadId}` : "无会话";
        const head = e.text.replace(/\s+/g, " ").slice(0, 60);
        return `- [${e.id}] ${where} 来源=${e.source} 已投给 ${e.deliveredTo} 个 Worker：${head}`;
      })
      .join("\n");
    const more =
      this.bypassed.length > 20 ? `\n（另有 ${this.bypassed.length - 20} 条更早的，用 read_events 查）` : "";
    const count = this.bypassed.length;
    this.bypassed = [];
    return `${base}\n\n【另有 ${count} 条事件已由程序直通给正在跑的 Worker，你没有参与判断，以下是概要；要原文用 read_events 取】\n${items}${more}`;
  }

  /**
   * 该批事件归属会话的主干物理键（ADR-0011）：
   * 自定义 threadId（单测兼容）沿用自身键；默认部署下 default 会话用
   * `router__default`，其余会话用 `router__<targetThread>`，磁盘与内存都按会话隔离。
   */
  private trunkKey(targetThread?: string): string {
    if (this.threadId !== "router") return this.threadId;
    const thread = targetThread?.trim() || "default";
    if (thread !== "default") return `router__${thread}`;
    if (!this.resolvedDefaultTrunkKey) {
      this.resolvedDefaultTrunkKey = this.resolveDefaultTrunkKey();
    }
    return this.resolvedDefaultTrunkKey;
  }

  /**
   * default 主干键的一次性解析：`router__default` 已在磁盘（或本进程内存）时直接用它；
   * 磁盘上没有新键、但存在历史遗留的单一 `router` 主干文件时，一次性读出迁移到
   * `router__default`（旧文件保留不删、不再更新，列表过滤继续忽略它）。
   */
  private resolveDefaultTrunkKey(): string {
    const next = "router__default";
    if (this.trunks.has(next)) return next;
    const metas = this.deps.sessions?.list() ?? [];
    if (metas.some((m) => m.threadId === next)) return next;
    if (metas.some((m) => m.threadId === this.threadId)) {
      const migrated = this.deps.sessions?.load(this.threadId) ?? [];
      this.trunks.set(next, migrated);
      this.deps.sessions?.save(next, migrated);
    }
    return next;
  }

  /** 会话删除时同步清除对应调度主干（内存 + 磁盘），由 Router.deleteSession 调用 */
  deleteThreadTrunk(threadId: string): void {
    if (this.threadId !== "router") return;
    const key = this.trunkKey(threadId);
    this.trunks.delete(key);
    this.deps.sessions?.remove(key);
    if ((threadId?.trim() || "default") === "default") this.resolvedDefaultTrunkKey = undefined;
  }

  /** 会话重命名时把对应调度主干迁到新键（内存 + 磁盘），由 Router.renameSession 调用 */
  renameThreadTrunk(from: string, to: string): void {
    if (this.threadId !== "router") return;
    const fromKey = this.trunkKey(from);
    const toKey = this.trunkKey(to);
    const trunk = this.trunks.get(fromKey) ?? this.deps.sessions?.load(fromKey) ?? [];
    if (trunk.length > 0) {
      this.trunks.set(toKey, trunk);
      this.deps.sessions?.save(toKey, trunk);
    }
    this.trunks.delete(fromKey);
    this.deps.sessions?.remove(fromKey);
  }

  /** Router 的历史从磁盘恢复，并按预算压缩（与 Worker 用同一套压缩逻辑） */
  private async loadMessages(query = "", threadId?: string): Promise<ChatMessage[]> {
    const key = this.trunkKey(threadId);
    let trunk = this.trunks.get(key);
    if (!trunk) {
      trunk = this.deps.sessions?.load(key) ?? [];
      this.trunks.set(key, trunk);
    }
    let history = trunk;
    if (this.deps.contextBudget !== false) {
      const budget = this.deps.contextBudget ?? DEFAULT_BUDGET;
      const result = await compactHistory(history, this.deps.llm, budget);
      if (result.compacted) {
        history = result.messages;
        this.trunks.set(key, history);
        this.deps.sessions?.save(key, history);
      }
    }
    const sys: ChatMessage[] = [
      { role: "system", content: `${ROUTER_PROMPT}${this.renderPolicy()}` },
    ];
    if (this.deps.notes) {
      try {
        const notes = await this.deps.notes(query, threadId);
        if (notes?.length) {
          sys.push({ role: "system", content: notes.join("\n") });
        }
      } catch {
        // 取记忆失败绝不阻断调度主流程
      }
    }
    return [...sys, ...history];
  }

  /**
   * 策略段（每次都重新拼）。
   *
   * 为什么放在系统提示词最后：策略是唯一会随配置变的部分，放末尾意味着
   * 改策略只影响这一段，前面的角色与纪律文本逐字不变——缓存能命中，
   * 也便于对照两次请求到底差在哪。
   *
   * 为什么一定要写进提示词：闸门只决定"事件有没有资格进来"，进来之后
   * 「这条消息要不要动手、值不值得打扰人」仍要模型判断。它得知道当前是
   * auto 还是 observe，否则会按默认的激进程度行事，与配置不一致。
   */
  private renderPolicy(): string {
    const policy = this.deps.policy?.();
    if (!policy) return "";
    const rules = policy.rules.filter((r) => r.enabled !== false);
    const lines = [
      "",
      "【当前策略】",
      `版本：${policy.version}；候选处置：${policy.mode}`,
      "明确请求（有人直接要求你做某件事）不受候选处置限制。",
    ];
    if (policy.allowedSenders && policy.allowedSenders.length > 0) {
      lines.push(`允许发起工作的人：${policy.allowedSenders.join("、")}（其他人只有明确 @ 才算请求）。`);
    }
    if (rules.length === 0) {
      lines.push("没有启用任何准入规则：除了明确请求，不要自己判断某条消息值得动手。");
    } else {
      lines.push("准入规则（判断一条消息是否值得动手时按这些规则；命中哪条要在心里说清楚）：");
      for (const r of rules) lines.push(`- ${r.name}（${r.id}）：${r.instruction}`);
    }
    if (policy.mode === "observe") {
      lines.push("当前是观察模式：候选不会真的派活，你只需要说明「本会怎么处理」，不要动手。");
    } else if (policy.mode === "off") {
      lines.push("当前候选处置为 off：候选一律不动手，只有明确请求才回应。");
    }
    return lines.join("\n");
  }

  /**
   * 调模型。模型不支持工具时退化成一次纯文本回答——
   * 这种情况下 Router 只能说话，派不了活，明确说出来比假装调度了更诚实。
   */
  private async chat(
    messages: ChatMessage[],
    hasImages = false,
    threadId?: string,
  ): Promise<ChatResponse> {
    const bound = threadId ? this.deps.resolveThreadLlm?.(threadId) : undefined;
    const llm =
      hasImages && this.deps.visionLlm && !bound
        ? this.deps.visionLlm
        : (bound ?? this.deps.llm);
    const targetTh = threadId ?? "default";
    let liveContent = "";
    let liveReasoning = "";
    let lastEmit = 0;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const emitDraft = (force = false) => {
      if (!this.deps.onStream) return;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      const now = Date.now();
      if (!force && now - lastEmit < 35) {
        flushTimer = setTimeout(() => emitDraft(true), 35);
        flushTimer.unref?.();
        return;
      }
      lastEmit = now;
      this.deps.onStream({
        threadId: targetTh,
        content: liveContent,
        reasoning: liveReasoning,
      });
    };

    const opts: ChatOptions = {
      tools: this.tools,
      onReasoningDelta: this.deps.onStream
        ? (delta) => {
            liveReasoning += delta;
            emitDraft(false);
          }
        : undefined,
    };
    // 当底层模型实现了 streamChat 且上层订阅了流式回调时，优先走流式对话以实现双端逐字吐字
    if (llm.streamChat && this.deps.onStream) {
      try {
        const res = await llm.streamChat(messages, opts, (delta) => {
          liveContent += delta;
          emitDraft(false);
        });
        if (liveContent || liveReasoning) emitDraft(true);
        return res;
      } finally {
        if (flushTimer) clearTimeout(flushTimer);
      }
    }
    if (llm.chat) return llm.chat(messages, opts);
    if (llm.streamChat) return llm.streamChat(messages, opts, () => {});
    const content = llm.stream
      ? await llm.stream(messages, () => {})
      : await llm.complete(messages);
    return { content, toolCalls: [] };
  }

  private async execTool(call: ToolCall, dispatched: string[]): Promise<string> {
    const name = call.function.name;
    let args: Record<string, unknown>;
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      return "错误：参数不是合法 JSON，请重新生成";
    }

    const str = (key: string): string =>
      typeof args[key] === "string" ? (args[key] as string).trim() : "";

    try {
      switch (name) {
        case "dispatch_worker": {
          const goal = str("goal");
          if (!goal) return "错误：goal 不能为空";
          const task = this.deps.dispatch(
            goal,
            str("threadId") || undefined,
            str("modelTier") || undefined,
            this.batchThreadIds[0] || undefined,
          );
          dispatched.push(task.id);
          return JSON.stringify({
            taskId: task.id,
            threadId: task.threadId,
            status: task.status,
            modelTier: task.modelTier,
            note: "已派出，结果会以 callback 事件回来",
          });
        }
        case "list_tasks": {
          const tasks = this.deps.listTasks().map((t) => ({
            taskId: t.id,
            threadId: t.threadId,
            status: t.status,
            goal: t.goal.slice(0, 100),
            result: t.result ? clip(t.result, 200) : undefined,
          }));
          return tasks.length ? JSON.stringify(tasks) : "当前没有任务";
        }
        case "list_drafts": {
          const store = this.deps.drafts;
          if (!store) return "草稿区没接上（这次运行没有投机执行）";
          const list = store.list();
          if (list.length === 0) return "没有草稿";
          return JSON.stringify(
            list.map((d) => ({
              draftId: d.id,
              status: d.status,
              goal: d.goal.slice(0, 100),
              // 结果只在 ready 之后才有，别让模型以为"没结果=失败了"
              result: d.result ? clip(d.result, 300) : undefined,
              at: d.at,
            })),
          );
        }
        case "adopt_draft": {
          const store = this.deps.drafts;
          if (!store) return "草稿区没接上";
          const r = store.adoptDraft(str("draftId"));
          return r.ok ? `已采用 ${str("draftId")}，结果从这一刻起算数。` : `采用不了：${r.reason}`;
        }
        case "drop_draft": {
          const store = this.deps.drafts;
          if (!store) return "草稿区没接上";
          const r = store.dropDraft(str("draftId"));
          return r.ok ? `已丢掉 ${str("draftId")}` : `丢不掉：${r.reason}`;
        }
        case "read_message": {
          const inbox = this.deps.inbox;
          if (!inbox) return "消息账本没接上（这次运行没有记账）";
          const id = str("messageId");
          const depth = Math.min(Math.max(Number(args.depth ?? 3) || 3, 1), 8);
          const { records, gap } = inbox.chain(id, depth);
          if (records.length === 0) {
            const why = inbox.status(id);
            return why === "evicted"
              ? `消息 ${id} 已经被挤出账本（只保留最近若干条），原文取不回来了。`
              : `账本里没有消息 ${id}。`;
          }
          const out: Record<string, unknown> = {
            messageId: id,
            chain: records.map((r) => Inbox.render(r)),
          };
          // 断链要说清为什么断：不说，模型会以为上面就没有了，把半条链当全链
          if (gap) out.chainStopsAt = `${gap.at}：${gap.why}`;
          if (args.replies === true) {
            out.repliedBy = inbox.repliesTo(id).map((r) => Inbox.render(r));
          }
          return JSON.stringify(out);
        }
        case "read_task": {
          const id = str("taskId");
          const task = this.deps.getTask(id);
          if (!task) return `没有找到任务 ${id}`;
          // 链式召回的一跳：本任务 → 同会话的其它任务 → 它们的 id。
          // 每次只内联"下一跳的 id 与一句话摘要"，需要细节再按 id 取，
          // 而不是把整段历史一次灌进上下文。
          const siblings = this.deps
            .listTasks()
            .filter((t) => t.threadId === task.threadId && t.id !== task.id)
            .slice(-5)
            .map((t) => ({
              taskId: t.id,
              goal: t.goal.slice(0, 60),
              status: t.status,
              at: t.createdAt,
            }));
          return JSON.stringify({
            taskId: task.id,
            threadId: task.threadId,
            status: task.status,
            goal: task.goal,
            result: task.result ?? "",
            updatedAt: task.updatedAt,
            mandate: task.mandate ?? null,
            // 现在在等什么：状态说"进度到哪"，这个说"卡在谁身上"
            stage: (() => {
              const view = deriveStage(task, this.deps.jobs?.list().filter((j) => j.owner === task.id) ?? []);
              return { stage: view.stage, label: view.label, waitingFor: view.waitingFor };
            })(),
            sameThread: siblings,
          });
        }
        case "steer_task": {
          const id = str("taskId");
          const note = str("note");
          if (!id || !note) return "错误：taskId 与 note 都不能为空";
          return this.deps.steer(id, note)
            ? `已把追加要求排入任务 ${id} 所在会话`
            : `没有找到任务 ${id}，可用 dispatch_worker 重新派发`;
        }
        case "cancel_task": {
          const id = str("taskId");
          return this.deps.cancel(id) ? `已请求中止任务 ${id}` : `没有找到可中止的任务 ${id}`;
        }
        case "read_events": {
          const limit = Math.max(1, Math.min(100, Number(args.limit ?? 20)));
          const threadId = str("threadId") || undefined;
          const events = (this.deps.recentEvents?.(limit) ?? []).filter(
            (e) => !threadId || e.threadId === threadId,
          );
          if (events.length === 0) return "最近没有被直通的事件";
          return events
            .map(
              (e) =>
                `[${e.id}] 来源=${e.source}${e.threadId ? ` 会话=${e.threadId}` : ""} 投给=${e.deliveredTo}\n${clip(e.text, 600)}`,
            )
            .join("\n\n");
        }
        case "job_output": {
          const job = this.deps.jobs?.get(str("jobId"));
          if (!job) return `没有找到作业 ${str("jobId")}`;
          return clip(job.output || "（无输出）", 4000);
        }
        case "list_jobs": {
          const list = this.deps.jobs?.list() ?? [];
          if (list.length === 0) return "当前没有后台作业";
          return list.map((j) => `${j.id} ${j.status} ${j.command.slice(0, 80)}`).join("\n");
        }
        case "stop_job": {
          const id = str("jobId");
          return this.deps.jobs?.stop(id) ? `已终止 ${id}` : `没有在跑的作业 ${id}`;
        }
        default:
          if (LOCAL_TOOL_NAMES.includes(name)) {
            return await this.runLocalTool(name, args);
          }
          return `错误：没有名为 ${name} 的工具`;
      }
    } catch (err) {
      return `工具执行失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /**
   * Router 自己动手：只读工具同步跑，shell 一律后台起作业。
   * 这样即使 Router 亲自动手，也不会被一条慢命令拖住整个调度层。
   */
  private async runLocalTool(name: string, args: Record<string, unknown>): Promise<string> {
    const local = this.deps.tools;
    if (!local) return `错误：当前没有挂载 ${name}`;

    const spec = local.registry.get(name);
    if (!spec) return `错误：没有名为 ${name} 的工具`;

    if (name === "run_shell") {
      const jobs = this.deps.jobs;
      const command = typeof args.command === "string" ? args.command : "";
      if (!command.trim()) return "错误：command 不能为空";
      const waiting = refuseWaiting(command);
      if (waiting) {
        return `${waiting}\n要做的事派给 Worker（它有独立预算、不挡新消息），或者直接告诉用户稍等、稍后再来查。`;
      }
      if (!jobs) return await spec.run(args, local.context);
      // 与 Worker 走同一道闸门：危险命令照样拦、该审批照样问。
      // 绕过它等于给调度层开了一个没有审批的后门。
      const blocked = await this.localToolVerdict(local, name, args, `执行命令：${command.slice(0, 120)}`);
      if (blocked !== undefined) return blocked;
      const { resolveInsideWorkspace } = await import("./config.js");
      const cwd = resolveInsideWorkspace(
        local.context.workspace,
        typeof args.cwd === "string" && args.cwd ? args.cwd : ".",
      );
      // 调度层的命令预算单独收窄：长任务属于 Worker，不属于这里
      const budget = Math.min(
        local.context.jobTimeoutMs ?? local.context.commandTimeoutMs,
        ROUTER_SHELL_BUDGET_MS,
      );
      const job = jobs.start(command, {
        cwd,
        owner: "router",
        threadId: this.batchThreadIds[0] ?? local.context.threadId,
        timeoutMs: budget,
      });
      return `已启动（Started）：${job.id}\n命令：${command}\n它正在后台跑（预算 ${Math.round(
        budget / 1000,
      )}s，调度层只跑短命令），你先继续；结束时会有结果事件，细节用 job_output 取，跑偏了用 stop_job。`;
    }

    let summary = `${name} ${JSON.stringify(args).slice(0, 80)}`;
    try {
      summary = spec.summarize(args);
    } catch {
      // 摘要失败不影响执行
    }
    const blocked = await this.localToolVerdict(local, name, args, summary);
    if (blocked !== undefined) return blocked;
    return await spec.run(args, {
      ...local.context,
      threadId: this.batchThreadIds[0] ?? local.context.threadId,
    });
  }

  /**
   * 调度层本地工具的权限闸门：返回 undefined 表示放行，返回字符串则直接回给模型。
   *
   * nonBlockingAsk（serve，见 ADR-0011）下绝不做阻塞等待，也绝不调用任何审批钩子——
   * serve 的主钩子是 approvals.defer()，一调就会产生一张没有 ReAct 检查点可挂起的
   * 孤儿 pending 票据（防呆红线）。改用无副作用预判：deny 策略直接拒绝；策略既非
   * allow 又不在 listSessionAllowed(threadId) 内的 ask 级工具，直接回固定引导文案让
   * 模型 dispatch_worker 派给后台 Worker 发起授权并执行。allow 策略或本会话已放行的
   * 工具仍经 PermissionManager.check() 过闸（该路径不触发审批钩子），危险命令黑名单
   * 照旧拦截。
   */
  private async localToolVerdict(
    local: NonNullable<RouterSessionDeps["tools"]>,
    name: string,
    args: Record<string, unknown>,
    summary: string,
  ): Promise<string | undefined> {
    const perms = local.permissions;
    const threadId = this.batchThreadIds[0] ?? local.context.threadId;
    if (local.nonBlockingAsk && perms) {
      const policy = perms.getPolicies()[name] ?? "ask";
      if (policy === "deny") {
        return `已被拒绝：工具 ${name} 已被策略禁止。不要重复调用，换个方式或说明做不了。`;
      }
      const sessionAllowed = perms.listSessionAllowed(threadId).includes(name);
      if (policy !== "allow" && !sessionAllowed) {
        return "需要用户授权：调度层不直接阻塞等待审批，请调用 dispatch_worker 将该操作派给后台 Worker 发起授权并执行";
      }
      const verdict = await perms.check({ tool: name, summary, args }, { threadId });
      if (verdict.decision === "deny") {
        return `已被拒绝：${verdict.reason ?? "用户不允许"}。不要重复调用，换个方式或说明做不了。`;
      }
      return undefined;
    }
    const verdict = await perms?.check(
      { tool: name, summary, args },
      // 调度层自己动手没有 ReAct 检查点可挂起：强制走阻塞审批（serve 配了 blockingApproval）
      { threadId, approvalMode: "blocking" },
    );
    if (verdict?.deferred) {
      return "需要用户授权：调度层没有可挂起的检查点，不能在这里等审批。请把这类需要授权的操作派给 Worker（dispatch_worker），由它在后台发起授权并在获批后继续。";
    }
    if (verdict?.decision === "deny") {
      return `已被拒绝：${verdict.reason ?? "用户不允许"}。不要重复调用，换个方式或说明做不了。`;
    }
    return undefined;
  }
}
