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

export type ToolPhase = "request" | "allowed" | "denied" | "done" | "error";

export interface ToolEvent {
  phase: ToolPhase;
  tool: string;
  summary: string;
  output?: string;
}

export interface AgentRunOptions {
  /** 流式文本增量 */
  onDelta?: (delta: string) => void;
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
      description: "读取一个后台作业的完整输出（run_shell 启动后得到 job id）。",
      parameters: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "作业 id，形如 job_xxx" },
          offset: { type: "number", description: "从第几个字符开始读，默认 0" },
          limit: { type: "number", description: "最多读多少字符，默认 4000" },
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
/** 同一次工具调用最多执行几次；第 4 次起直接拦截，逼模型换路 */
const MAX_IDENTICAL_CALLS = 3;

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

  const messages: ChatMessage[] = [{ role: "system", content: BASE_PROMPT }];
  if (opts.notes?.length) {
    messages.push({ role: "system", content: `已知上下文：\n${opts.notes.join("\n")}` });
  }
  if (opts.history?.length) messages.push(...opts.history);
  messages.push({ role: "user", content: goal });

  const onDelta = opts.onDelta ?? (() => {});
  const emitTool = opts.onToolEvent ?? (() => {});
  const signal = opts.signal;
  const ensureAlive = () => {
    if (signal?.aborted) throw new Error("任务已被中止（可能是长时间无进展，或你手动取消）");
  };

  /** 中途说的话（例如"已开始，稍等"）也属于交付内容，最终一起返回 */
  const interim: string[] = [];
  const settle = (final: string): string =>
    interim.length ? [...interim, final].filter(Boolean).join("\n\n") : final;

  // 模型不支持工具调用时，退化为纯文本，保证任何实现都能跑
  if (!llm.streamChat && !llm.chat) {
    return llm.stream ? llm.stream(messages, onDelta) : llm.complete(messages);
  }

  // 本次运行起的作业与它们的结果。作业可能在自己还没说完话时就结束了，
  // 所以不能只看「还有没有在跑的」——已结束但没消费的结果也要补投一次。
  const myJobs = new Set<string>();
  const settled: JobInfo[] = [];
  /**
   * 同一调用重复了几次。
   * 日志里踩过的坑：一条命令超时/空输出后，模型会原样再发一遍，
   * 十几轮下来烧光步数，最后甚至去 rm -rf 清理。这里直接拦住第三次。
   */
  const attempts = new Map<string, number>();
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

  try {
    for (let step = 0; step < maxSteps; step++) {
      ensureAlive();
      // 纠偏优先于继续乱试：这一步开始前先把监督者/用户的指示塞进上下文
      const notes = opts.guidance?.drain() ?? [];
      if (notes.length > 0) {
        messages.push({ role: "user", content: `${GUIDANCE_HEADER}\n${notes.join("\n")}` });
      }
      const response = llm.streamChat
        ? await llm.streamChat(messages, { tools }, onDelta)
        : await llm.chat!(messages, { tools });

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
            await jobs.waitNext(opts.jobWaitMs ?? DEFAULT_JOB_WAIT_MS, (job) =>
              myJobs.has(job.id),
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

      for (const call of response.toolCalls) {
        ensureAlive();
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
          continue;
        }
        const before = new Set(jobs?.list().map((j) => j.id) ?? []);
        const result = await executeToolCall(call, deps, emitTool, jobs, opts.ownerId);
        for (const job of jobs?.list() ?? []) {
          if (!before.has(job.id)) myJobs.add(job.id);
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: result });
      }
    }

    // 步数耗尽：让模型基于已有信息收尾，而不是硬切断
    messages.push({
      role: "user",
      content: "工具调用步数已达上限。请基于目前掌握的信息直接给出结论，不要再调用工具。",
    });
    const final = llm.streamChat
      ? await llm.streamChat(messages, { tools, toolChoice: "none" }, onDelta)
      : await llm.chat!(messages, { tools, toolChoice: "none" });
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
): Promise<string> {
  const name = call.function.name;
  if (jobs && (name === "job_output" || name === "list_jobs" || name === "stop_job")) {
    return runJobTool(name, call, jobs, emit);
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

  const outcome = await deps.permissions.check({ tool: name, summary, args });
  if (outcome.decision === "deny") {
    emit({ phase: "denied", tool: name, summary, output: outcome.reason });
    return `已被拒绝：${outcome.reason ?? "用户不允许"}。请不要重复调用，改用其他方式或直接说明。`;
  }
  emit({ phase: "allowed", tool: name, summary });

  try {
    // 全双工：run_shell 改成 start()，立即返回，结果稍后作为新消息回来
    if (jobs && name === "run_shell") {
      return startShellJob(args, deps.toolContext, jobs, emit, ownerId);
    }
    const output = await spec.run(args, deps.toolContext);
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
  const job = jobs.start(command, {
    cwd,
    owner: ownerId ?? "worker",
    timeoutMs: ctx.commandTimeoutMs,
  });
  emit({ phase: "done", tool: "run_shell", summary: `后台启动 ${job.id}`, output: job.id });
  return [
    `已启动（Started）：${job.id}`,
    `命令：${command}`,
    "它正在后台跑，不会阻塞你。可以继续读文件或先回复用户；",
    "结束时会有「后台作业结果」消息进来，再用 job_output 看全文，或 stop_job 掐掉。",
  ].join("\n");
}

function runJobTool(
  name: string,
  call: ToolCall,
  jobs: JobManager,
  emit: (e: ToolEvent) => void,
): string {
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

  const job = jobs.get(jobId);
  if (!job) return `没有找到作业 ${jobId}`;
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
