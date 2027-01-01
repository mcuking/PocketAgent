/**
 * ReAct 执行循环 —— Worker 的核心
 *
 * 「观察 → 思考 → 行动」不止一次：模型可以先读文件，再想，再改文件，
 * 直到它给出不需要工具的最终回答。这就是 Super-agent 里 Worker
 * 能真正"把事情做完"而不是"聊两句"的地方。
 *
 * 三道闸门，缺一不可：
 *  1. 步数上限：防止模型来回打转烧钱；
 *  2. 权限层：每次调用工具前先问过用户；
 *  3. 结果截断：工具输出过长时截断，避免撑爆上下文。
 */

import type { ChatMessage, LLM, OpenAITool, ToolCall } from "./llm.js";
import type { PermissionManager } from "./permissions.js";
import type { ToolContext, ToolRegistry } from "./tools.js";
import { renderJobEvent, type JobInfo, type JobManager } from "./jobs.js";
import { GUIDANCE_HEADER, type GuidanceQueue } from "./guidance.js";
import { estimateChars } from "./context.js";

/**
 * 工具调用的进度阶段。
 * `deferred` = ask 级工具已挂起为延迟审批票据：本轮不执行，ReAct 检查点保存后结束 Run，
 * 等审批结果作为事件回来再恢复（不是失败，也不是用户拒绝）。
 */
export type ToolPhase = "request" | "allowed" | "denied" | "deferred" | "done" | "error";

export interface ToolEvent {
  phase: ToolPhase;
  tool: string;
  summary: string;
  output?: string;
}

export interface AgentRunOptions {
  /** 流式文本增量 */
  onDelta?: (delta: string) => void;
  /** 推理模型的思考流增量（可选展示） */
  onReasoningDelta?: (delta: string) => void;
  /** 工具调用的进度事件，供 CLI 渲染与审批 */
  onToolEvent?: (event: ToolEvent) => void;
  /** 会话历史 */
  history?: ChatMessage[];
  /** 系统提示之外的补充上下文（记忆摘要等） */
  notes?: string[];
  /** 中止信号：每一步开始前与工具调用后检查，命中则抛错终止 */
  signal?: AbortSignal;
  /**
   * 后台作业管理器。传了才开启全双工：run_shell 变成 start()，
   * 立刻返回 Started，结果作为一条新消息投回本循环。
   */
  jobs?: JobManager;
  /** 等后台作业结果的上限；到点没结果就先收尾，避免任务永远挂着 */
  jobWaitMs?: number;
  /**
   * 中途指示队列。每一步开始前 drain 一次，把「纠偏/催办」作为一条 user
   * 消息注入——不打断当前步，但抢在下一步决策之前生效。
   */
  guidance?: GuidanceQueue;
  /** 谁在跑这次循环（Router 传任务 id）。后台作业靠它归属到具体任务 */
  ownerId?: string;
  /**
   * 延迟审批恢复状态（由 Router 从 DeferredCheckpointStore 取出后传入）。
   * 传了就沿用检查点里的完整 messages / pendingCalls 继续同一个 ReAct 循环，
   * 不重新拼 system/history/goal。
   */
  resume?: DeferredResumeState;
  /**
   * 循环内折叠（Intra-Run Compaction）的总字符预算：messages 估算超过它时，
   * 把早期超长 role:"tool" 消息的 content 原地缩短为头尾片段（默认 48_000）。
   * 只改 content，绝不删除消息或破坏 tool_call_id 配对（见 ADR-0012）。
   */
  intraRunMaxChars?: number;
  /** 循环内折叠保留的最近活跃助手轮数（带 tool_calls 的轮），默认 2 */
  keepRecentToolRounds?: number;
}

export interface AgentDeps {
  llm: LLM;
  registry: ToolRegistry;
  permissions: PermissionManager;
  toolContext: ToolContext;
  maxSteps: number;
}

/** 后台作业的三个工具：模型用它读结果、看清单、掐掉跑偏的命令 */
export const JOB_TOOLS: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "job_output",
      description:
        "读取一个后台作业的输出（run_shell 启动后得到 job id）。作业还在跑时会等一会儿，" +
        "等到结束就直接返回终态与输出——不要反复轮询，一次调用等结果即可。",
      parameters: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "作业 id，形如 job_xxx" },
          offset: { type: "number", description: "从第几个字符开始读，默认 0" },
          limit: { type: "number", description: "最多读多少字符，默认 4000" },
          waitMs: {
            type: "number",
            description: "作业还在跑时最多等多少毫秒，默认 30000，0 表示立刻返回",
          },
        },
        required: ["jobId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_jobs",
      description: "列出后台作业及状态，确认哪些还在跑。",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "stop_job",
      description: "终止一个跑太久或跑偏的后台作业。",
      parameters: {
        type: "object",
        properties: { jobId: { type: "string" } },
        required: ["jobId"],
      },
    },
  },
];

/** 恢复时回填给被挂起调用的审批答案 */
export type DeferredApprovalAnswer = "allow" | "always" | "deny";

/**
 * 一次延迟审批挂起时保存的 ReAct 恢复状态（持久化在 DeferredCheckpointStore 里）。
 *
 * 关键点：
 *  - `messages` 是**截止挂起时刻**的完整模型上下文：已含 assistant 的 tool_calls 与挂起调用之前
 *    已完成的前序工具结果，因此恢复时不用（也不能）重新拼 system/history/goal；
 *  - `pendingCalls` 从被挂起的那个调用开始，包含同一 assistant message 中排在它后面的并行调用，
 *    恢复时按序执行：第一个用审批结果走 PermissionManager.checkResolved 复核，其余正常走权限闸门
 *    （可能再次 defer 生成新票据/新检查点）；已完成的调用不会重复执行；
 *  - `attempts` 保留同一调用重复计数（MAX_IDENTICAL_CALLS），恢复后第一个已审批调用不重复计数；
 *  - `myJobs` 记录本任务起的后台作业：同进程恢复时已结束未消费的作业结果会补投，仍在跑的作业
 *    重新挂 onSettled / waitNext 等；**跨进程重启后 JobManager 内存丢失，不存在的作业直接跳过**
 *    （结果无法补投，这是内存作业管理器的诚实边界）。
 */
export interface DeferredResumeState {
  messages: ChatMessage[];
  pendingCalls: ToolCall[];
  /** 触发检查点的审批票据 id（应等于 pendingCalls[0] 对应的票据） */
  ticketId: string;
  /** 恢复时给 pendingCalls[0] 的审批结果；保存检查点时占位为 deny，恢复前由审批结果覆盖 */
  approval: DeferredApprovalAnswer;
  /** 审批被拒绝/过期/取消时给模型与审计的说明 */
  approvalReason?: string;
  interim: string[];
  steps: number;
  iterations: number;
  attempts: [string, number][];
  myJobs: string[];
  /** 被挂起那一轮是否只调用了作业管理工具（决定恢复后是否补记步数） */
  pollOnly: boolean;
}

/** executeToolCall 抛出的专用错误携带的信息 */
export interface DeferredToolCallInfo {
  ticketId: string;
  tool: string;
  summary: string;
  args: unknown;
  callId: string;
}

/**
 * 延迟审批挂起：ask 级工具被挂起为 deferred 票据，本轮不执行。
 * runAgent 捕获后会附上完整恢复状态（state）再抛给 Router；Router 据此保存检查点、
 * 把任务置为 blocked 并释放 Worker。绝不能被普通工具执行的 catch-all 当成失败吞掉。
 */
export class DeferredToolCallError extends Error {
  readonly ticketId: string;
  readonly tool: string;
  readonly summary: string;
  readonly args: unknown;
  readonly callId: string;
  /** 只有从 runAgent 抛出的错误才带完整可恢复状态 */
  readonly state?: DeferredResumeState;

  constructor(info: DeferredToolCallInfo, state?: DeferredResumeState) {
    super(`工具 ${info.tool} 等待用户确认（票据 ${info.ticketId}）`);
    this.name = "DeferredToolCallError";
    this.ticketId = info.ticketId;
    this.tool = info.tool;
    this.summary = info.summary;
    this.args = info.args;
    this.callId = info.callId;
    this.state = state;
  }
}

/** 循环内折叠的标记前缀：识别已折叠的旧工具输出，避免重复折叠 */
export const COMPACTED_TOOL_OUTPUT_PREFIX = "【早期工具输出已折叠";

/**
 * 循环内折叠（Intra-Run Compaction）：长任务循环里 tool 输出持续累积，
 * 超过 maxChars 后把早期超长 role:"tool" 消息的 content 原地缩短为头尾片段。
 *
 * 生死线（见 ADR-0012）：绝不删除 messages 里的任何元素，绝不触碰
 * assistant.tool_calls 或 tool.tool_call_id——否则 OpenAI/Anthropic 协议
 * 立即返回 HTTP 400，延迟审批检查点（DeferredResumeState.messages）恢复也会崩。
 *
 * @param messages 运行中的完整上下文（原地修改）
 * @param maxChars 触发折叠的总字符预算（estimateChars 粗估）
 * @param keepRecentAssistantTurns 保留不动的最近活跃助手轮数（带 tool_calls 的轮）
 * @returns 本次折叠了几条 tool 消息
 */
export function compactIntraRunToolOutputs(
  messages: ChatMessage[],
  maxChars = 48_000,
  keepRecentAssistantTurns = 2,
): number {
  if (estimateChars(messages) <= maxChars) return 0;

  // 最近 N 个带工具调用的 assistant 轮及其后的消息是活跃区，完全不动：
  // 最近几轮的工具结果是模型当前决策的直接依据，折叠它们等于打断正在进行的推理
  const assistantTurns: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "assistant" && m.tool_calls?.length) assistantTurns.push(i);
  }
  const protectedFrom =
    assistantTurns.length > keepRecentAssistantTurns
      ? assistantTurns[assistantTurns.length - keepRecentAssistantTurns]
      : 0;

  const target = maxChars * 0.8;
  let compacted = 0;
  for (let i = 0; i < protectedFrom; i++) {
    const m = messages[i];
    if (
      m.role === "tool" &&
      typeof m.content === "string" &&
      m.content.length > 1200 &&
      !m.content.startsWith(COMPACTED_TOOL_OUTPUT_PREFIX)
    ) {
      const original = m.content.length;
      const head = m.content.slice(0, 400);
      const tail = m.content.slice(-300);
      m.content =
        `${COMPACTED_TOOL_OUTPUT_PREFIX}（原长 ${original} 字符，需要细节请按偏移量重新读取）】\n` +
        `${head}\n…\n${tail}`;
      compacted++;
      if (estimateChars(messages) <= target) break;
    }
  }
  return compacted;
}

const BASE_PROMPT = `你是 PocketAgent 的个人助理，运行在常驻 Router/Worker 架构里。

工作方式：
1. 能用工具解决的事，直接动手做，不要只说"你可以这样做"。
2. 每次只调用必要的工具；多个独立操作可以连续调用。
3. 工具被拒绝时，不要反复重试同一个调用，换个办法或直接说明做不了。
4. 回答用中文，简洁具体。不要客套话，不要复述工具输出。
5. 做完了给结论；没做完说清卡在哪一步。
6. run_shell 是后台作业：调用后立刻返回 Started 与 job id，命令仍在跑。
   这期间你可以继续读文件、思考，或者先告诉用户已开始；命令结束时会有一条
   「后台作业结果」消息进来，再据此收尾。跑太久或跑偏就用 stop_job 掐掉。`;

const MAX_TOOL_OUTPUT = 8000;
const DEFAULT_JOB_WAIT_MS = 10 * 60_000;
/** job_output 默认等待时长：与其让模型空转轮询，不如一次调用就等它结束 */
const DEFAULT_JOB_OUTPUT_WAIT_MS = 30_000;
/** 后台作业默认时间预算（10 分钟）：长命令的主要场合，与同步工具调用的 60s 无关 */
const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;
/** 同一次工具调用最多执行几次；第 4 次起直接拦截，逼模型换路 */
const MAX_IDENTICAL_CALLS = 3;
/** 只管作业管理、不干实事的工具：用它们的那一轮不该消耗步数 */
const JOB_MGMT_TOOLS = new Set(["job_output", "list_jobs", "stop_job"]);

export async function runAgent(
  goal: string,
  deps: AgentDeps,
  opts: AgentRunOptions = {},
): Promise<string> {
  const { llm, registry, permissions, toolContext, maxSteps } = deps;
  const jobs = opts.jobs;
  const jobEnabled = Boolean(jobs);
  const tools: OpenAITool[] = registry.toOpenAI();
  if (jobEnabled) tools.push(...JOB_TOOLS);

  const resume = opts.resume;
  let messages: ChatMessage[];
  let interim: string[];
  /** 中途说的话（例如"已开始，稍等"）也属于交付内容，最终一起返回 */
  let steps: number;
  let iterations: number;
  let attempts: Map<string, number>;
  let pollOnly = resume?.pollOnly ?? false;
  const myJobs = new Set<string>(resume?.myJobs ?? []);

  if (resume) {
    // 恢复：不重新拼 system/history/goal，直接沿用检查点里截止挂起时的完整上下文
    messages = resume.messages;
    interim = resume.interim;
    steps = resume.steps;
    iterations = resume.iterations;
    attempts = new Map(resume.attempts);
  } else {
    messages = [{ role: "system", content: BASE_PROMPT }];
    if (opts.notes?.length) {
      messages.push({ role: "system", content: `已知上下文：\n${opts.notes.join("\n")}` });
    }
    if (opts.history?.length) messages.push(...opts.history);
    messages.push({ role: "user", content: goal });
    interim = [];
    steps = 0;
    iterations = 0;
    attempts = new Map();
  }

  const onDelta = opts.onDelta ?? (() => {});
  const emitTool = opts.onToolEvent ?? (() => {});
  const signal = opts.signal;
  const ensureAlive = () => {
    if (signal?.aborted) throw new Error("任务已被中止（可能是长时间无进展，或你手动取消）");
  };

  const settle = (final: string): string =>
    interim.length ? [...interim, final].filter(Boolean).join("\n\n") : final;

  // 模型不支持工具调用时，退化为纯文本，保证任何实现都能跑
  if (!llm.streamChat && !llm.chat) {
    if (resume) throw new Error("当前模型不支持工具调用，无法恢复等待审批的任务");
    return llm.stream ? llm.stream(messages, onDelta) : llm.complete(messages);
  }

  // 本次运行起的作业与它们的结果。作业可能在自己还没说完话时就结束了，
  // 所以不能只看「还有没有在跑的」——已结束但没消费的结果也要补投一次。
  const settled: JobInfo[] = [];
  // 恢复：检查点只记了 myJobs id。同进程里 JobManager 还在，已结束但未消费的作业结果要补投；
  // 仍在跑的作业通过下面的 onSettled 与 waitNext 等。跨进程重启后 JobManager 内存丢失，
  // 不存在的作业直接跳过（结果无法补投，这是内存作业管理器的诚实边界）。
  if (resume && jobs) {
    for (const id of myJobs) {
      const job = jobs.get(id);
      if (job && job.status !== "running" && !job.consumed) settled.push(job);
    }
  }
  const offSettled = jobs?.onSettled((job) => {
    if (myJobs.has(job.id)) settled.push(job);
  });
  /** 把已结束的作业结果注入上下文；返回注入了几条 */
  const drainSettled = (): number => {
    let n = 0;
    while (settled.length) {
      const job = settled.shift()!;
      // 标记已消费：任务收尾时上层据此判断哪些结果还需要补投
      jobs!.claim(job.id);
      messages.push({ role: "user", content: `【后台作业结果】\n${renderJobEvent(job)}` });
      n++;
    }
    return n;
  };
  const hasRunningMine = (): boolean =>
    Boolean(jobs) && [...myJobs].some((id) => jobs!.get(id)?.status === "running");

  /**
   * 执行一个工具调用并把结果写回 messages。
   * - 普通调用：先做同一调用重复计数（MAX_IDENTICAL_CALLS），再走权限闸门；
   * - 恢复后的第一个 pending call：不再重复计数，权限层改用 checkResolved 复核已审批结果；
   * - 命中延迟审批：executeToolCall 抛 DeferredToolCallError，由外层附上完整状态后继续上抛。
   */
  const runOneCall = async (
    call: ToolCall,
    approved?: { decision: DeferredApprovalAnswer; reason?: string },
  ): Promise<void> => {
    ensureAlive();
    if (!approved) {
      const key = `${call.function.name}:${call.function.arguments}`;
      const times = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, times);
      if (times > MAX_IDENTICAL_CALLS) {
        // 不再执行，直接把「这条路走不通」告诉模型，逼它换方式或收尾
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content:
            `同一次调用已经重复 ${MAX_IDENTICAL_CALLS} 次，已阻止再次执行。` +
            "原样重试不会改变结果：换一种做法（改参数、缩小范围、分批），" +
            "或者基于现有信息直接给出结论并说明卡在哪。",
        });
        return;
      }
    }
    const before = new Set(jobs?.list().map((j) => j.id) ?? []);
    const result = await executeToolCall(
      call,
      deps,
      emitTool,
      jobs,
      opts.ownerId,
      opts.signal,
      approved,
    );
    for (const job of jobs?.list() ?? []) {
      if (!before.has(job.id)) myJobs.add(job.id);
    }
    messages.push({ role: "tool", tool_call_id: call.id, content: result });
  };

  /** 把“被挂起”的专用错误附上此刻的完整 ReAct 状态：pendingCalls 从被 defer 的调用开始 */
  const withResumeState = (err: DeferredToolCallError, remaining: ToolCall[]): DeferredToolCallError => {
    const state: DeferredResumeState = {
      messages,
      pendingCalls: remaining,
      ticketId: err.ticketId,
      // 决定尚未产生：保存检查点时占位为 deny（真正恢复时由审批结果覆盖），失败关闭
      approval: "deny",
      interim,
      steps,
      iterations,
      attempts: [...attempts.entries()],
      myJobs: [...myJobs],
      pollOnly,
    };
    return new DeferredToolCallError(
      {
        ticketId: err.ticketId,
        tool: err.tool,
        summary: err.summary,
        args: err.args,
        callId: err.callId,
      },
      state,
    );
  };

  try {
    // 恢复：先把被挂起那一轮尚未执行的并行调用按序跑完。
    // 第一个调用（被 defer 的那个）用已审批结果走 checkResolved 复核；其余调用正常走权限闸门
    // （可能再次 defer，生成新票据/新检查点）。已完成的前序调用不在 pendingCalls 里，不会重复执行。
    if (resume) {
      const pending = resume.pendingCalls;
      for (let i = 0; i < pending.length; i++) {
        try {
          await runOneCall(
            pending[i],
            i === 0
              ? {
                  decision: resume.approval,
                  ...(resume.approvalReason ? { reason: resume.approvalReason } : {}),
                }
              : undefined,
          );
        } catch (err) {
          if (err instanceof DeferredToolCallError) throw withResumeState(err, pending.slice(i));
          throw err;
        }
      }
      // 被挂起那一轮的步数还没记：与正常循环一致，非纯作业管理轮补记一步
      if (!pollOnly) steps++;
    }

    // 不能用 for 计数：纯粹等作业/查作业的那几轮不该消耗步数，否则一条 20 秒的
    // 命令就能把 maxSteps 耗光，任务带着「结束状态未知」收尾——真正跑着的作业还在后台。
    const maxIterations = maxSteps * 3 + 6;
    while (steps < maxSteps && iterations < maxIterations) {
      iterations++;
      ensureAlive();
      // 纠偏优先于继续乱试：这一步开始前先把监督者/用户的指示塞进上下文
      const notes = opts.guidance?.drain() ?? [];
      if (notes.length > 0) {
        messages.push({ role: "user", content: `${GUIDANCE_HEADER}\n${notes.join("\n")}` });
      }
      // 循环内折叠：每轮调模型前把早期超长工具输出压回预算内。
      // 只原地改旧 tool 消息的 content，绝不删消息、不动 tool_call_id 配对（ADR-0012）
      compactIntraRunToolOutputs(
        messages,
        opts.intraRunMaxChars ?? 48_000,
        opts.keepRecentToolRounds ?? 2,
      );
      const chatOpts = {
        tools,
        signal,
        onReasoningDelta: opts.onReasoningDelta,
      };
      const response = llm.streamChat
        ? await llm.streamChat(messages, chatOpts, onDelta)
        : await llm.chat!(messages, chatOpts);

      if (response.toolCalls.length === 0) {
        // 全双工的关键分支：手上有后台作业，就先让出前台，等结果回来再收尾
        if (jobs && (settled.length > 0 || hasRunningMine())) {
          if (response.content?.trim()) {
            interim.push(response.content.trim());
            messages.push({ role: "assistant", content: response.content });
          }
          // 手上只有「在跑」没有「已结束」的，等下一个作业结束再收
          if (settled.length === 0) {
            // 必须只等自己的作业：别的任务/会话的命令结束不该把我叫醒，
            // 否则醒来发现没有自己的结果就提前收尾，命令还在跑、结果没了
            await jobs.waitNext(
              opts.jobWaitMs ?? DEFAULT_JOB_WAIT_MS,
              (job) => myJobs.has(job.id),
              signal,
            );
          }
          if (drainSettled() > 0) continue;
          // 等到上限还没结束：先收尾，作业继续在后台跑
          return settle(
            `${response.content || ""}\n\n（后台作业仍在运行：${
              [...myJobs]
                .filter((id) => jobs.get(id)?.status === "running")
                .join("、") || "无"
            }）`.trim(),
          );
        }
        return settle(response.content);
      }

      messages.push({
        role: "assistant",
        content: response.content || null,
        tool_calls: response.toolCalls,
      });
      if (response.content?.trim()) interim.push(response.content.trim());

      pollOnly = Boolean(jobs) && response.toolCalls.every((c) => JOB_MGMT_TOOLS.has(c.function.name));

      for (let i = 0; i < response.toolCalls.length; i++) {
        try {
          await runOneCall(response.toolCalls[i]);
        } catch (err) {
          if (err instanceof DeferredToolCallError) {
            throw withResumeState(err, response.toolCalls.slice(i));
          }
          throw err;
        }
      }
      if (!pollOnly) steps++;
    }

    // 步数耗尽时，如果自己的命令还在跑：先等它（有上限），把结果收进上下文再收尾。
    // 否则就会出现「命令确实起来了、结论是未知」这种半成品交付。
    if (jobs && hasRunningMine()) {
      const until = Date.now() + Math.min(opts.jobWaitMs ?? DEFAULT_JOB_WAIT_MS, 120_000);
      while (hasRunningMine() && Date.now() < until) {
        await jobs.waitNext(Math.min(15_000, until - Date.now()), (job) => myJobs.has(job.id), signal);
        drainSettled();
      }
      drainSettled();
    }

    // 步数耗尽：让模型基于已有信息收尾，而不是硬切断
    messages.push({
      role: "user",
      content: "工具调用步数已达上限。请基于目前掌握的信息直接给出结论，不要再调用工具。",
    });
    const finalOpts = {
      tools,
      toolChoice: "none" as const,
      signal,
      onReasoningDelta: opts.onReasoningDelta,
    };
    const final = llm.streamChat
      ? await llm.streamChat(messages, finalOpts, onDelta)
      : await llm.chat!(messages, finalOpts);
    return settle(final.content);
  } finally {
    offSettled?.();
  }
}

async function executeToolCall(
  call: ToolCall,
  deps: AgentDeps,
  emit: (e: ToolEvent) => void,
  jobs?: JobManager,
  ownerId?: string,
  signal?: AbortSignal,
  /** 延迟审批恢复时传入：已审批结果，交给 PermissionManager.checkResolved 重新复核后执行 */
  approved?: { decision: DeferredApprovalAnswer; reason?: string },
): Promise<string> {
  const name = call.function.name;
  if (jobs && (name === "job_output" || name === "list_jobs" || name === "stop_job")) {
    return runJobTool(name, call, jobs, emit, signal);
  }
  const spec = deps.registry.get(name);
  if (!spec) {
    emit({ phase: "error", tool: name, summary: "未知工具" });
    return `错误：没有名为 ${name} 的工具`;
  }

  let args: Record<string, unknown>;
  try {
    args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
  } catch {
    emit({ phase: "error", tool: name, summary: "参数不是合法 JSON" });
    return "错误：工具参数不是合法 JSON，请重新生成";
  }

  let summary: string;
  try {
    summary = spec.summarize(args);
  } catch {
    summary = `${name} ${JSON.stringify(args).slice(0, 80)}`;
  }
  emit({ phase: "request", tool: name, summary });

  // 把任务/会话归属与中止信号带进权限层：审批单据此归属到正确会话，任务取消时立即撤销
  const req = { tool: name, summary, args };
  const ctx = { signal, taskId: ownerId, threadId: deps.toolContext.threadId };
  const outcome = approved
    ? await deps.permissions.checkResolved(req, approved.decision, ctx, approved.reason)
    : await deps.permissions.check(req, ctx);
  if (outcome.deferred) {
    // 延迟审批：本次不执行。抛专用错误让 runAgent 保存检查点并结束 Run；
    // 这一步在工具执行的 try/catch 之外，绝不会被当成普通失败吞掉。
    emit({ phase: "deferred", tool: name, summary, output: outcome.reason });
    throw new DeferredToolCallError({
      ticketId: outcome.deferred.ticketId,
      tool: name,
      summary,
      args,
      callId: call.id,
    });
  }
  if (outcome.decision === "deny") {
    emit({ phase: "denied", tool: name, summary, output: outcome.reason });
    return `已被拒绝：${outcome.reason ?? "用户不允许"}。请不要重复调用，改用其他方式或直接说明。`;
  }
  // 审批返回之后、真正执行之前再核对一次中止：避免「刚点允许就被取消」仍产生副作用
  if (signal?.aborted) {
    emit({ phase: "denied", tool: name, summary, output: "任务已中止" });
    return "任务已被中止，未执行该操作。";
  }
  emit({ phase: "allowed", tool: name, summary });

  try {
    // 全双工：run_shell 改成 start()，立即返回，结果稍后作为新消息回来
    if (jobs && name === "run_shell") {
      return startShellJob(args, deps.toolContext, jobs, emit, ownerId);
    }
    // 把任务级中止信号透传给工具：长等待工具（如联网抓取）可据此立即收尾
    const output = await spec.run(args, { ...deps.toolContext, signal });
    const clipped =
      output.length > MAX_TOOL_OUTPUT
        ? output.slice(0, MAX_TOOL_OUTPUT) + `\n…（输出过长，已截断，共 ${output.length} 字符）`
        : output;
    emit({ phase: "done", tool: name, summary, output: clipped });
    return clipped || "（无输出）";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emit({ phase: "error", tool: name, summary, output: message });
    return `工具执行失败：${message}`;
  }
}

/**
 * 启动后台命令。返回的是一句「已启动」，不是命令输出——
 * 这样模型这一次调用不会被命令耗时卡住，可以继续做别的事。
 */
async function startShellJob(
  args: Record<string, unknown>,
  ctx: ToolContext,
  jobs: JobManager,
  emit: (e: ToolEvent) => void,
  ownerId?: string,
): Promise<string> {
  const { resolveInsideWorkspace } = await import("./config.js");
  const command = typeof args.command === "string" ? args.command : "";
  if (!command.trim()) return "错误：command 不能为空";
  const cwd = resolveInsideWorkspace(
    ctx.workspace,
    typeof args.cwd === "string" && args.cwd ? args.cwd : ".",
  );
  // 后台作业的时间预算单独算：默认十分钟，模型可以按活的长短自己声明，
  // 但一律不许超过上限——否则一条写错的命令会永久占着进程。
  const cap = ctx.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const asked = Number(args.timeoutMs);
  const timeoutMs = Number.isFinite(asked) && asked > 0 ? Math.min(asked, cap) : cap;
  const job = jobs.start(command, {
    cwd,
    owner: ownerId ?? "worker",
    timeoutMs,
  });
  emit({ phase: "done", tool: "run_shell", summary: `后台启动 ${job.id}`, output: job.id });
  return [
    `已启动（Started）：${job.id}`,
    `命令：${command}`,
    `超时上限：${Math.round(timeoutMs / 1000)}s${asked > cap ? `（你要求的 ${Math.round(asked / 1000)}s 已按上限收敛）` : ""}`,
    "它正在后台跑，不会阻塞你。可以继续读文件或先回复用户；",
    "结束时会有「后台作业结果」消息进来，再用 job_output 看全文，或 stop_job 掐掉。",
  ].join("\n");
}

async function runJobTool(
  name: string,
  call: ToolCall,
  jobs: JobManager,
  emit: (e: ToolEvent) => void,
  signal?: AbortSignal,
): Promise<string> {
  let args: Record<string, unknown>;
  try {
    args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
  } catch {
    return "错误：工具参数不是合法 JSON，请重新生成";
  }
  const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
  const summary =
    name === "list_jobs" ? "查看后台作业" : name === "stop_job" ? `终止作业 ${jobId}` : `读取作业 ${jobId}`;
  emit({ phase: "allowed", tool: name, summary });

  if (name === "list_jobs") {
    const list = jobs.list();
    const out = list.length
      ? list
          .map((j: JobInfo) => `${j.id}  ${j.status}  ${j.command.slice(0, 80)}`)
          .join("\n")
      : "当前没有后台作业";
    emit({ phase: "done", tool: name, summary, output: out });
    return out;
  }

  if (name === "stop_job") {
    const ok = jobs.stop(jobId);
    const out = ok ? `已终止 ${jobId}` : `没有在跑的作业 ${jobId}`;
    emit({ phase: "done", tool: name, summary, output: out });
    return out;
  }

  let job = jobs.get(jobId);
  if (!job) return `没有找到作业 ${jobId}`;
  // 还在跑就等它：模型最常犯的错是不停轮询，每轮浪费一次工具调用，
  // 步数耗光时给出「状态未知」。一次调用等到终态，问题就消失了。
  if (job.status === "running") {
    const raw = Number(args.waitMs ?? DEFAULT_JOB_OUTPUT_WAIT_MS);
    const waitMs = Number.isFinite(raw) ? Math.max(0, Math.min(300_000, raw)) : DEFAULT_JOB_OUTPUT_WAIT_MS;
    if (waitMs > 0) {
      const startedAt = Date.now();
      emit({ phase: "allowed", tool: name, summary: `${summary}（等待中）` });
      await jobs.waitNext(waitMs, (j) => j.id === jobId, signal);
      job = jobs.get(jobId) ?? job;
      if (job.status === "running") {
        const out = `作业 ${job.id} 仍在运行（已等 ${Math.round(
          (Date.now() - startedAt) / 1000,
        )}s）。命令本身没出错，只是还没结束；不要反复轮询，稍后再读或用 stop_job 终止。\n${
          job.output.slice(-1200) || "（暂无输出）"
        }`;
        emit({ phase: "done", tool: name, summary, output: out });
        return out;
      }
    }
  }
  const offset = Math.max(0, Number(args.offset ?? 0));
  const limit = Math.max(1, Math.min(20_000, Number(args.limit ?? 4000)));
  const slice = job.output.slice(offset, offset + limit);
  const more =
    offset + limit < job.output.length
      ? `\n…（还有 ${job.output.length - offset - limit} 字，用 offset 继续读）`
      : "";
  const out = `作业 ${job.id} 状态=${job.status} 退出码=${job.code ?? "运行中"}\n${slice || "（无输出）"}${more}`;
  emit({ phase: "done", tool: name, summary, output: out });
  return out || "（无输出）";
}
