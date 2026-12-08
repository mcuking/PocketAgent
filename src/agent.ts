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
}

export interface AgentDeps {
  llm: LLM;
  registry: ToolRegistry;
  permissions: PermissionManager;
  toolContext: ToolContext;
  maxSteps: number;
}

const BASE_PROMPT = `你是 PocketAgent 的个人助理，运行在常驻 Router/Worker 架构里。

工作方式：
1. 能用工具解决的事，直接动手做，不要只说"你可以这样做"。
2. 每次只调用必要的工具；多个独立操作可以连续调用。
3. 工具被拒绝时，不要反复重试同一个调用，换个办法或直接说明做不了。
4. 回答用中文，简洁具体。不要客套话，不要复述工具输出。
5. 做完了给结论；没做完说清卡在哪一步。`;

const MAX_TOOL_OUTPUT = 8000;

export async function runAgent(
  goal: string,
  deps: AgentDeps,
  opts: AgentRunOptions = {},
): Promise<string> {
  const { llm, registry, permissions, toolContext, maxSteps } = deps;
  const tools: OpenAITool[] = registry.toOpenAI();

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

  // 模型不支持工具调用时，退化为纯文本，保证任何实现都能跑
  if (!llm.streamChat && !llm.chat) {
    return llm.stream ? llm.stream(messages, onDelta) : llm.complete(messages);
  }

  for (let step = 0; step < maxSteps; step++) {
    ensureAlive();
    const response = llm.streamChat
      ? await llm.streamChat(messages, { tools }, onDelta)
      : await llm.chat!(messages, { tools });

    if (response.toolCalls.length === 0) {
      return response.content;
    }

    messages.push({
      role: "assistant",
      content: response.content || null,
      tool_calls: response.toolCalls,
    });

    for (const call of response.toolCalls) {
      ensureAlive();
      const result = await executeToolCall(call, deps, emitTool);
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
  return final.content;
}

async function executeToolCall(
  call: ToolCall,
  deps: AgentDeps,
  emit: (e: ToolEvent) => void,
): Promise<string> {
  const name = call.function.name;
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
