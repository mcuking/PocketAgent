/**
 * LLM 接入层 —— 多协议原生适配（零第三方 SDK）
 *
 * 统一实现 `LLM` 接口，屏蔽底层厂商协议差异：
 *  1. `openai-completions`（`/chat/completions`）：覆盖 DeepSeek、OpenAI、OpenRouter、
 *     Qwen、Moonshot、GLM、Ollama `/v1` 及各类兼容网关；
 *  2. `openai-responses`（`/responses`）：覆盖 OpenAI Responses API 及新型聚合网关；
 *  3. `anthropic-messages`（`/messages`）：覆盖 Anthropic Claude 原生接口及兼容代理。
 *
 * 原有的 `DeepSeekLLM` 完整保留并复用 `OpenAICompletionsLLM`，旧调用点与单测零改动兼容。
 */

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ImageAttachment {
  /** 图片地址（https://... 或 data:image/...;base64,...） */
  url?: string;
  /** 纯 Base64 字符串（不带 data: 前缀时配合 mediaType 拼装） */
  base64?: string;
  /** MIME 类型，默认 image/png */
  mediaType?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  /** 多模态图片输入（截图、拍照识图等） */
  images?: ImageAttachment[];
  /** assistant 发起工具调用时携带 */
  tool_calls?: ToolCall[];
  /** role=tool 时对应的调用 id */
  tool_call_id?: string;
  /** 推理模型的深度思考过程文本（供双端折叠展示与会话落盘恢复） */
  reasoning?: string;
  /** 消息时间戳（毫秒，可选） */
  at?: number;
}

export interface OpenAITool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type ReasoningEffort = "none" | "low" | "medium" | "high";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface ChatOptions {
  tools?: OpenAITool[];
  /** 是否让模型自己决定用不用工具；默认 auto */
  toolChoice?: "auto" | "none";
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  /** 推理模型的思考流增量（如 DeepSeek R1 / Claude Thinking / Responses reasoning） */
  onReasoningDelta?: (delta: string) => void;
  signal?: AbortSignal;
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  /** 思考/推理过程全文（若模型返回） */
  reasoning?: string;
  /** 本次调用的 Token 消耗（若服务端返回） */
  usage?: TokenUsage;
  /** 实际响应的模型名 */
  model?: string;
}

export interface LLM {
  /** 可选的模型标识（如 `openai/gpt-5` 或 `deepseek-chat`），供日志与统计展示 */
  readonly modelName?: string;
  /**
   * 最近一次真正发往上游的模型标识；执行前为 undefined，切换备选后更新为最后尝试者。
   * 与 `modelName` 的“计划/链首”语义区分，供任务回执使用。
   */
  readonly lastAttemptedModel?: string;
  complete(messages: ChatMessage[]): Promise<string>;
  /** 流式生成；onDelta 收到增量文本片段 */
  stream?(messages: ChatMessage[], onDelta: (delta: string) => void): Promise<string>;
  /** 带工具的对话；不实现时上层退化为纯文本 */
  chat?(messages: ChatMessage[], opts?: ChatOptions): Promise<ChatResponse>;
  /** 带工具的流式对话 */
  streamChat?(
    messages: ChatMessage[],
    opts: ChatOptions,
    onDelta: (delta: string) => void,
  ): Promise<ChatResponse>;
}

export type ProviderProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages";

export interface ProviderLLMConfig {
  protocol?: ProviderProtocol;
  apiKey?: string;
  baseUrl: string;
  model: string;
  /** 展示用名称（如 `codemaker/claude-sonnet-5-5`） */
  label?: string;
  headers?: Record<string, string>;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  /** 单次 HTTP 请求超时（毫秒）；流式连接建立后按分片读取 */
  timeoutMs?: number;
}

/** HTTP 层错误：保留状态码，供上层 ModelHub 判断是否属于可重试/可降级故障 */
export class LLMHttpError extends Error {
  readonly status: number;
  readonly providerLabel: string;
  /** 从结构化错误响应中提取的有限诊断字段，不保留完整响应体 */
  readonly upstreamCode?: string;
  readonly upstreamType?: string;
  readonly upstreamMessage?: string;

  constructor(providerLabel: string, status: number, detail: string) {
    super(`模型接口 [${providerLabel}] ${status}: ${detail.slice(0, 300)}`);
    this.name = "LLMHttpError";
    this.status = status;
    this.providerLabel = providerLabel;
    const fields = extractUpstreamError(detail);
    this.upstreamCode = fields.code;
    this.upstreamType = fields.type;
    this.upstreamMessage = fields.message;
  }
}

function shortErrorField(value: unknown, maxLength: number): string | undefined {
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function asErrorRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * 提取上游 HTTP 错误里的 code/type/message。分类时不能依赖被截断到 300 字的展示文案，
 * 也不应把整个业务响应体长期挂在 Error 上。
 */
function extractUpstreamError(detail: string): {
  code?: string;
  type?: string;
  message?: string;
} {
  const raw = detail.trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { message: raw.slice(0, 1200) };
  }
  const root = asErrorRecord(parsed);
  if (!root) return { message: raw.slice(0, 1200) };

  const errorRecord = asErrorRecord(root.error);
  const detailRecord = asErrorRecord(root.detail);
  const body = errorRecord ?? (detailRecord && asErrorRecord(detailRecord.error)) ?? detailRecord ?? root;
  const nestedError = asErrorRecord(body.error);
  const source = nestedError ?? body;
  return {
    code: shortErrorField(source.code ?? errorRecord?.code ?? root.code, 100),
    type: shortErrorField(source.type ?? errorRecord?.type ?? root.type, 100),
    message:
      shortErrorField(source.message, 1200) ??
      shortErrorField(errorRecord?.message, 1200) ??
      shortErrorField(root.error, 1200) ??
      shortErrorField(detailRecord?.error, 1200) ??
      shortErrorField(body.error, 1200) ??
      shortErrorField(root.message, 1200) ??
      shortErrorField(root.detail, 1200) ??
      raw.slice(0, 1200),
  };
}

function toImageDataUrl(img: ImageAttachment): string | null {
  if (img.url) return img.url;
  if (img.base64) {
    const mime = img.mediaType || "image/png";
    return img.base64.startsWith("data:") ? img.base64 : `data:${mime};base64,${img.base64}`;
  }
  return null;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function combineSignal(signal?: AbortSignal, timeoutMs?: number): {
  signal?: AbortSignal;
  cleanup: () => void;
} {
  if (!timeoutMs || timeoutMs <= 0) return { signal, cleanup: () => {} };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`模型请求超时（${timeoutMs}ms）`)), timeoutMs);
  timer.unref?.();
  const onAbort = () => ctrl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    },
  };
}

async function* readSseDataLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      yield payload;
    }
  }
  const tail = buffer.trim();
  if (tail.startsWith("data:")) {
    const payload = tail.slice(5).trim();
    if (payload && payload !== "[DONE]") yield payload;
  }
}

// ============================================================================
// 1. OpenAI Chat Completions 协议（/chat/completions）
// ============================================================================

export class OpenAICompletionsLLM implements LLM {
  protected readonly baseUrl: string;
  protected readonly model: string;
  protected readonly apiKey: string;
  protected readonly label: string;
  protected readonly headers: Record<string, string>;
  protected readonly defaultMaxTokens?: number;
  protected readonly defaultEffort?: ReasoningEffort;
  protected readonly timeoutMs?: number;

  constructor(config: Omit<ProviderLLMConfig, "protocol">) {
    this.apiKey = config.apiKey ?? "";
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.model = config.model;
    this.label = config.label ?? config.model;
    this.headers = config.headers ?? {};
    this.defaultMaxTokens = config.maxTokens;
    this.defaultEffort = config.reasoningEffort;
    this.timeoutMs = config.timeoutMs;
  }

  get modelName(): string {
    return this.label;
  }

  private formatMessages(messages: ChatMessage[]): unknown[] {
    return messages.map((m) => {
      if (m.role === "user" && m.images?.length) {
        const parts: unknown[] = [];
        if (m.content) parts.push({ type: "text", text: m.content });
        for (const img of m.images) {
          const url = toImageDataUrl(img);
          if (url) parts.push({ type: "image_url", image_url: { url } });
        }
        return { role: "user", content: parts };
      }
      const out: Record<string, unknown> = { role: m.role, content: m.content };
      if (m.tool_calls) out.tool_calls = m.tool_calls;
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
      return out;
    });
  }

  private buildBody(messages: ChatMessage[], opts: ChatOptions, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: this.formatMessages(messages),
      stream,
    };
    if (opts.tools?.length && opts.toolChoice !== "none") {
      body.tools = opts.tools;
      body.tool_choice = opts.toolChoice ?? "auto";
    } else if (opts.tools?.length && opts.toolChoice === "none") {
      body.tools = opts.tools;
      body.tool_choice = "none";
    }
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    const maxTokens = opts.maxTokens ?? this.defaultMaxTokens;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    const effort = opts.reasoningEffort ?? this.defaultEffort;
    if (effort && effort !== "none") body.reasoning_effort = effort;
    return body;
  }

  protected async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const timed = combineSignal(signal, this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: timed.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        throw new LLMHttpError(this.label, res.status, text);
      }
      return res;
    } finally {
      timed.cleanup();
    }
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    const res = await this.chat(messages);
    return res.content;
  }

  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResponse> {
    const body = this.buildBody(messages, opts, false);
    const res = await this.post(body, opts.signal);
    return this.parseChatJson(await res.json(), opts);
  }

  private parseChatJson(rawData: unknown, opts: ChatOptions = {}): ChatResponse {
    const data = (rawData ?? {}) as {
      model?: string;
      choices?: {
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
          tool_calls?: ToolCall[];
        };
      }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const msg = data.choices?.[0]?.message;
    const reasoning = msg?.reasoning_content ?? msg?.reasoning ?? undefined;
    if (reasoning) opts.onReasoningDelta?.(reasoning);
    const usage = data.usage
      ? {
          inputTokens: data.usage.prompt_tokens ?? 0,
          outputTokens: data.usage.completion_tokens ?? 0,
          totalTokens:
            data.usage.total_tokens ??
            (data.usage.prompt_tokens ?? 0) + (data.usage.completion_tokens ?? 0),
        }
      : undefined;
    return {
      content: msg?.content ?? "",
      toolCalls: msg?.tool_calls ?? [],
      reasoning: reasoning || undefined,
      usage,
      model: data.model ?? this.model,
    };
  }

  async stream(messages: ChatMessage[], onDelta: (delta: string) => void): Promise<string> {
    const res = await this.streamChat(messages, {}, onDelta);
    return res.content;
  }

  async streamChat(
    messages: ChatMessage[],
    opts: ChatOptions,
    onDelta: (delta: string) => void,
  ): Promise<ChatResponse> {
    const body = this.buildBody(messages, opts, true);
    const res = await this.post(body, opts.signal);
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!ct.includes("text/event-stream")) {
      const rawText = await res.text();
      if (!rawText.includes("data:")) {
        const parsed = this.parseChatJson(JSON.parse(rawText || "{}"), opts);
        if (parsed.content) onDelta(parsed.content);
        return parsed;
      }
      // 若虽未标 text/event-stream 但内容仍是 data: SSE 行，继续按流解析
      const fallbackBody = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(rawText));
          ctrl.close();
        },
      });
      return this.consumeCompletionsSse(fallbackBody, opts, onDelta);
    }
    if (!res.body) throw new Error("响应没有 body，无法流式读取");
    return this.consumeCompletionsSse(res.body, opts, onDelta);
  }

  private async consumeCompletionsSse(
    streamBody: ReadableStream<Uint8Array>,
    opts: ChatOptions,
    onDelta: (delta: string) => void,
  ): Promise<ChatResponse> {
    let content = "";
    let reasoning = "";
    let usage: TokenUsage | undefined;
    let respModel: string | undefined;
    /** 按 index 累积 tool_calls 分片 */
    const pending = new Map<number, { id?: string; name?: string; args: string }>();

    for await (const payload of readSseDataLines(streamBody)) {
      let json: {
        model?: string;
        choices?: {
          delta?: {
            content?: string;
            reasoning_content?: string;
            reasoning?: string;
            tool_calls?: {
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }[];
          };
        }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      if (json.model) respModel = json.model;
      if (json.usage) {
        usage = {
          inputTokens: json.usage.prompt_tokens ?? 0,
          outputTokens: json.usage.completion_tokens ?? 0,
          totalTokens:
            json.usage.total_tokens ??
            (json.usage.prompt_tokens ?? 0) + (json.usage.completion_tokens ?? 0),
        };
      }
      const delta = json.choices?.[0]?.delta;
      if (!delta) continue;

      const rDelta = delta.reasoning_content ?? delta.reasoning;
      if (rDelta) {
        reasoning += rDelta;
        opts.onReasoningDelta?.(rDelta);
      }
      if (delta.content) {
        content += delta.content;
        onDelta(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const i = tc.index ?? 0;
        const slot = pending.get(i) ?? { args: "" };
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name = tc.function.name;
        if (tc.function?.arguments) slot.args += tc.function.arguments;
        pending.set(i, slot);
      }
    }

    const toolCalls: ToolCall[] = [...pending.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, v]) => v.name)
      .map(([i, v]) => ({
        id: v.id ?? `call_${i}`,
        type: "function" as const,
        function: { name: v.name!, arguments: v.args || "{}" },
      }));

    return {
      content,
      toolCalls,
      reasoning: reasoning || undefined,
      usage,
      model: respModel ?? this.model,
    };
  }
}

export interface DeepSeekConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
}

/** 保持向后兼容的默认类名：本质是默认指向 DeepSeek 地址的 OpenAI 兼容客户端 */
export class DeepSeekLLM extends OpenAICompletionsLLM {
  constructor(config: DeepSeekConfig) {
    super({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl ?? "https://api.deepseek.com/v1",
      model: config.model ?? "deepseek-chat",
    });
  }
}

// ============================================================================
// 2. OpenAI Responses API 协议（/responses）
// ============================================================================

export class OpenAIResponsesLLM implements LLM {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly label: string;
  private readonly headers: Record<string, string>;
  private readonly defaultMaxTokens?: number;
  private readonly defaultEffort?: ReasoningEffort;
  private readonly timeoutMs?: number;

  constructor(config: Omit<ProviderLLMConfig, "protocol">) {
    this.apiKey = config.apiKey ?? "";
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.model = config.model;
    this.label = config.label ?? config.model;
    this.headers = config.headers ?? {};
    this.defaultMaxTokens = config.maxTokens;
    this.defaultEffort = config.reasoningEffort;
    this.timeoutMs = config.timeoutMs;
  }

  get modelName(): string {
    return this.label;
  }

  private buildBody(messages: ChatMessage[], opts: ChatOptions, stream: boolean): Record<string, unknown> {
    const instructions: string[] = [];
    const input: unknown[] = [];

    for (const m of messages) {
      if (m.role === "system") {
        if (m.content?.trim()) instructions.push(m.content.trim());
        continue;
      }
      if (m.role === "user") {
        if (m.images?.length) {
          const parts: unknown[] = [];
          if (m.content) parts.push({ type: "input_text", text: m.content });
          for (const img of m.images) {
            const url = toImageDataUrl(img);
            if (url) parts.push({ type: "input_image", image_url: url });
          }
          input.push({ role: "user", content: parts });
        } else {
          input.push({ role: "user", content: m.content ?? "" });
        }
        continue;
      }
      if (m.role === "assistant") {
        if (m.content) {
          input.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: m.content }],
          });
        }
        for (const tc of m.tool_calls ?? []) {
          input.push({
            type: "function_call",
            call_id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments || "{}",
          });
        }
        continue;
      }
      if (m.role === "tool") {
        input.push({
          type: "function_call_output",
          call_id: m.tool_call_id ?? "",
          output: m.content ?? "",
        });
      }
    }

    const body: Record<string, unknown> = {
      model: this.model,
      input,
      stream,
    };
    if (instructions.length > 0) body.instructions = instructions.join("\n\n");
    if (opts.tools?.length && opts.toolChoice !== "none") {
      body.tools = opts.tools.map((t) => ({
        type: "function",
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters,
      }));
      body.tool_choice = opts.toolChoice ?? "auto";
    }
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    const maxTokens = opts.maxTokens ?? this.defaultMaxTokens;
    if (maxTokens !== undefined) body.max_output_tokens = maxTokens;
    const effort = opts.reasoningEffort ?? this.defaultEffort;
    if (effort) body.reasoning = { effort };
    return body;
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const timed = combineSignal(signal, this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/responses`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: timed.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        throw new LLMHttpError(this.label, res.status, text);
      }
      return res;
    } finally {
      timed.cleanup();
    }
  }

  private parseOutputPayload(data: {
    model?: string;
    output_text?: string;
    output?: {
      type?: string;
      id?: string;
      call_id?: string;
      name?: string;
      arguments?: string;
      summary?: { text?: string }[];
      content?: { type?: string; text?: string }[];
    }[];
    usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
  }): ChatResponse {
    let content = "";
    let reasoning = "";
    const toolCalls: ToolCall[] = [];

    for (const item of data.output ?? []) {
      if (item.type === "reasoning") {
        for (const s of item.summary ?? []) if (s.text) reasoning += s.text;
        for (const c of item.content ?? []) if (c.text) reasoning += c.text;
      } else if (item.type === "message") {
        for (const c of item.content ?? []) {
          if ((c.type === "output_text" || c.type === "text" || !c.type) && c.text) {
            content += c.text;
          }
        }
      } else if (item.type === "function_call" && item.name) {
        toolCalls.push({
          id: item.call_id || item.id || `call_${toolCalls.length}`,
          type: "function",
          function: { name: item.name, arguments: item.arguments || "{}" },
        });
      }
    }
    if (!content && typeof data.output_text === "string") content = data.output_text;

    const usage = data.usage
      ? {
          inputTokens: data.usage.input_tokens ?? 0,
          outputTokens: data.usage.output_tokens ?? 0,
          totalTokens:
            data.usage.total_tokens ??
            (data.usage.input_tokens ?? 0) + (data.usage.output_tokens ?? 0),
        }
      : undefined;

    return {
      content,
      toolCalls,
      reasoning: reasoning || undefined,
      usage,
      model: data.model ?? this.model,
    };
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    const res = await this.chat(messages);
    return res.content;
  }

  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResponse> {
    const body = this.buildBody(messages, opts, false);
    const res = await this.post(body, opts.signal);
    const data = (await res.json()) as Parameters<OpenAIResponsesLLM["parseOutputPayload"]>[0];
    const parsed = this.parseOutputPayload(data);
    if (parsed.reasoning) opts.onReasoningDelta?.(parsed.reasoning);
    return parsed;
  }

  async stream(messages: ChatMessage[], onDelta: (delta: string) => void): Promise<string> {
    const res = await this.streamChat(messages, {}, onDelta);
    return res.content;
  }

  async streamChat(
    messages: ChatMessage[],
    opts: ChatOptions,
    onDelta: (delta: string) => void,
  ): Promise<ChatResponse> {
    const body = this.buildBody(messages, opts, true);
    const res = await this.post(body, opts.signal);
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!ct.includes("text/event-stream")) {
      const rawText = await res.text();
      if (!rawText.includes("data:")) {
        const parsed = this.parseOutputPayload(JSON.parse(rawText || "{}"));
        if (parsed.reasoning) opts.onReasoningDelta?.(parsed.reasoning);
        if (parsed.content) onDelta(parsed.content);
        return parsed;
      }
      const fallbackBody = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(rawText));
          ctrl.close();
        },
      });
      return this.consumeResponsesSse(fallbackBody, opts, onDelta);
    }
    if (!res.body) throw new Error("响应没有 body，无法流式读取");
    return this.consumeResponsesSse(res.body, opts, onDelta);
  }

  private async consumeResponsesSse(
    streamBody: ReadableStream<Uint8Array>,
    opts: ChatOptions,
    onDelta: (delta: string) => void,
  ): Promise<ChatResponse> {
    let content = "";
    let reasoning = "";
    let usage: TokenUsage | undefined;
    let respModel: string | undefined;
    const calls = new Map<number, { id?: string; name?: string; args: string; finalized?: boolean }>();
    let completedFallback: ChatResponse | undefined;

    for await (const payload of readSseDataLines(streamBody)) {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = String(ev.type ?? "");
      if (type === "response.output_text.delta" && typeof ev.delta === "string") {
        content += ev.delta;
        onDelta(ev.delta);
        continue;
      }
      if (
        (type === "response.reasoning_text.delta" ||
          type === "response.reasoning_summary_text.delta") &&
        typeof ev.delta === "string"
      ) {
        reasoning += ev.delta;
        opts.onReasoningDelta?.(ev.delta);
        continue;
      }
      if (type === "response.output_item.added" && ev.item && typeof ev.item === "object") {
        const item = ev.item as { type?: string; id?: string; call_id?: string; name?: string; arguments?: string };
        if (item.type === "function_call") {
          const idx = typeof ev.output_index === "number" ? ev.output_index : calls.size;
          calls.set(idx, {
            id: item.call_id || item.id,
            name: item.name,
            args: item.arguments ?? "",
          });
        }
        continue;
      }
      if (type === "response.function_call_arguments.delta" && typeof ev.delta === "string") {
        const idx = typeof ev.output_index === "number" ? ev.output_index : 0;
        const slot = calls.get(idx) ?? { args: "" };
        slot.args += ev.delta;
        calls.set(idx, slot);
        continue;
      }
      if (type === "response.output_item.done" && ev.item && typeof ev.item === "object") {
        const item = ev.item as { type?: string; id?: string; call_id?: string; name?: string; arguments?: string };
        if (item.type === "function_call") {
          const idx = typeof ev.output_index === "number" ? ev.output_index : calls.size;
          const prev = calls.get(idx);
          calls.set(idx, {
            id: item.call_id || item.id || prev?.id,
            name: item.name || prev?.name,
            args: item.arguments || prev?.args || "{}",
            finalized: true,
          });
        }
        continue;
      }
      if (type === "response.completed" && ev.response && typeof ev.response === "object") {
        const parsed = this.parseOutputPayload(
          ev.response as Parameters<OpenAIResponsesLLM["parseOutputPayload"]>[0],
        );
        completedFallback = parsed;
        respModel = parsed.model;
        usage = parsed.usage ?? usage;
      }
    }

    const toolCalls: ToolCall[] = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, v]) => v.name)
      .map(([i, v]) => ({
        id: v.id ?? `call_${i}`,
        type: "function" as const,
        function: { name: v.name!, arguments: v.args || "{}" },
      }));

    // 某些网关流式只在 response.completed 一次性带回文本或工具调用，这里兜底补齐
    if (!content && completedFallback?.content) {
      content = completedFallback.content;
      onDelta(content);
    }
    const finalCalls =
      toolCalls.length > 0 ? toolCalls : (completedFallback?.toolCalls ?? []);

    return {
      content,
      toolCalls: finalCalls,
      reasoning: (reasoning || completedFallback?.reasoning) ?? undefined,
      usage,
      model: respModel ?? this.model,
    };
  }
}

// ============================================================================
// 3. Anthropic Messages API 协议（/messages）
// ============================================================================

export class AnthropicMessagesLLM implements LLM {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly label: string;
  private readonly headers: Record<string, string>;
  private readonly defaultMaxTokens: number;
  private readonly timeoutMs?: number;

  constructor(config: Omit<ProviderLLMConfig, "protocol">) {
    this.apiKey = config.apiKey ?? "";
    const trimmed = config.baseUrl.replace(/\/+$/, "");
    // 兼容既传 https://api.anthropic.com 又传 https://api.anthropic.com/v1 的写法
    this.baseUrl = /\/v\d+$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
    this.model = config.model;
    this.label = config.label ?? config.model;
    this.headers = config.headers ?? {};
    this.defaultMaxTokens = config.maxTokens ?? 8192;
    this.timeoutMs = config.timeoutMs;
  }

  get modelName(): string {
    return this.label;
  }

  private buildBody(messages: ChatMessage[], opts: ChatOptions, stream: boolean): Record<string, unknown> {
    const systems: string[] = [];
    const converted: { role: "user" | "assistant"; content: unknown[] }[] = [];

    const pushBlocks = (role: "user" | "assistant", blocks: unknown[]) => {
      if (blocks.length === 0) return;
      const last = converted[converted.length - 1];
      // Anthropic 严禁连续两条同角色消息（尤其是并行工具返回的多条 tool_result）
      if (last && last.role === role) {
        last.content.push(...blocks);
      } else {
        converted.push({ role, content: [...blocks] });
      }
    };

    for (const m of messages) {
      if (m.role === "system") {
        if (m.content?.trim()) systems.push(m.content.trim());
        continue;
      }
      if (m.role === "user") {
        const blocks: unknown[] = [];
        for (const img of m.images ?? []) {
          if (img.base64) {
            const raw = img.base64.replace(/^data:[^;]+;base64,/, "");
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: img.mediaType || "image/png", data: raw },
            });
          } else if (img.url?.startsWith("data:")) {
            const match = img.url.match(/^data:([^;]+);base64,(.+)$/);
            if (match) {
              blocks.push({
                type: "image",
                source: { type: "base64", media_type: match[1], data: match[2] },
              });
            }
          } else if (img.url) {
            blocks.push({ type: "image", source: { type: "url", url: img.url } });
          }
        }
        blocks.push({ type: "text", text: m.content || " " });
        pushBlocks("user", blocks);
        continue;
      }
      if (m.role === "assistant") {
        const blocks: unknown[] = [];
        if (m.content) blocks.push({ type: "text", text: m.content });
        for (const tc of m.tool_calls ?? []) {
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.function.name,
            input: parseJsonObject(tc.function.arguments),
          });
        }
        pushBlocks("assistant", blocks);
        continue;
      }
      if (m.role === "tool") {
        pushBlocks("user", [
          {
            type: "tool_result",
            tool_use_id: m.tool_call_id ?? "",
            content: m.content ?? "",
          },
        ]);
      }
    }

    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: opts.maxTokens ?? this.defaultMaxTokens,
      messages: converted,
      stream,
    };
    if (systems.length > 0) body.system = systems.join("\n\n");
    if (opts.tools?.length && opts.toolChoice !== "none") {
      body.tools = opts.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: t.function.parameters,
      }));
      body.tool_choice = { type: "auto" };
    }
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    return body;
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      ...this.headers,
    };
    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
      if (!headers.Authorization) headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const timed = combineSignal(signal, this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: timed.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        throw new LLMHttpError(this.label, res.status, text);
      }
      return res;
    } finally {
      timed.cleanup();
    }
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    const res = await this.chat(messages);
    return res.content;
  }

  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResponse> {
    const body = this.buildBody(messages, opts, false);
    const res = await this.post(body, opts.signal);
    const data = (await res.json()) as {
      model?: string;
      content?: {
        type?: string;
        text?: string;
        thinking?: string;
        id?: string;
        name?: string;
        input?: unknown;
      }[];
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    let content = "";
    let reasoning = "";
    const toolCalls: ToolCall[] = [];
    for (const block of data.content ?? []) {
      if (block.type === "text" && block.text) content += block.text;
      else if (block.type === "thinking" && block.thinking) reasoning += block.thinking;
      else if (block.type === "tool_use" && block.name) {
        toolCalls.push({
          id: block.id ?? `call_${toolCalls.length}`,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }
    }
    if (reasoning) opts.onReasoningDelta?.(reasoning);
    const inTok = data.usage?.input_tokens ?? 0;
    const outTok = data.usage?.output_tokens ?? 0;
    const usage = data.usage
      ? { inputTokens: inTok, outputTokens: outTok, totalTokens: inTok + outTok }
      : undefined;

    return {
      content,
      toolCalls,
      reasoning: reasoning || undefined,
      usage,
      model: data.model ?? this.model,
    };
  }

  async stream(messages: ChatMessage[], onDelta: (delta: string) => void): Promise<string> {
    const res = await this.streamChat(messages, {}, onDelta);
    return res.content;
  }

  async streamChat(
    messages: ChatMessage[],
    opts: ChatOptions,
    onDelta: (delta: string) => void,
  ): Promise<ChatResponse> {
    const body = this.buildBody(messages, opts, true);
    const res = await this.post(body, opts.signal);
    if (!res.body) throw new Error("响应没有 body，无法流式读取");

    let content = "";
    let reasoning = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let hasUsage = false;
    let respModel: string | undefined;
    const blocks = new Map<number, { id: string; name: string; json: string }>();

    for await (const payload of readSseDataLines(res.body)) {
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = String(ev.type ?? "");
      if (type === "message_start" && ev.message && typeof ev.message === "object") {
        const msg = ev.message as { model?: string; usage?: { input_tokens?: number; output_tokens?: number } };
        if (msg.model) respModel = msg.model;
        if (msg.usage) {
          hasUsage = true;
          inputTokens += msg.usage.input_tokens ?? 0;
          outputTokens += msg.usage.output_tokens ?? 0;
        }
        continue;
      }
      if (type === "content_block_start" && ev.content_block && typeof ev.content_block === "object") {
        const block = ev.content_block as { type?: string; id?: string; name?: string; input?: unknown };
        if (block.type === "tool_use" && block.name) {
          const idx = typeof ev.index === "number" ? ev.index : blocks.size;
          const preset =
            block.input && typeof block.input === "object" && Object.keys(block.input as object).length > 0
              ? JSON.stringify(block.input)
              : "";
          blocks.set(idx, {
            id: block.id ?? `call_${idx}`,
            name: block.name,
            json: preset,
          });
        }
        continue;
      }
      if (type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
        const delta = ev.delta as { type?: string; text?: string; thinking?: string; partial_json?: string };
        if (delta.type === "text_delta" && delta.text) {
          content += delta.text;
          onDelta(delta.text);
        } else if (delta.type === "thinking_delta" && delta.thinking) {
          reasoning += delta.thinking;
          opts.onReasoningDelta?.(delta.thinking);
        } else if (delta.type === "input_json_delta" && delta.partial_json) {
          const idx = typeof ev.index === "number" ? ev.index : 0;
          const slot = blocks.get(idx);
          if (slot) slot.json += delta.partial_json;
        }
        continue;
      }
      if (type === "message_delta" && ev.usage && typeof ev.usage === "object") {
        const u = ev.usage as { output_tokens?: number };
        hasUsage = true;
        if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
      }
    }

    const toolCalls: ToolCall[] = [...blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, b]) => ({
        id: b.id,
        type: "function" as const,
        function: { name: b.name, arguments: b.json || "{}" },
      }));

    return {
      content,
      toolCalls,
      reasoning: reasoning || undefined,
      usage: hasUsage
        ? { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
        : undefined,
      model: respModel ?? this.model,
    };
  }
}

/** 按协议名构造对应的原生 LLM 客户端 */
export function createProviderLLM(config: ProviderLLMConfig): LLM {
  switch (config.protocol ?? "openai-completions") {
    case "openai-responses":
      return new OpenAIResponsesLLM(config);
    case "anthropic-messages":
      return new AnthropicMessagesLLM(config);
    case "openai-completions":
    default:
      return new OpenAICompletionsLLM(config);
  }
}

// ============================================================================
// 4. OpenAI 兼容 Embeddings 协议（/embeddings）—— P19
// ============================================================================

export interface EmbeddingsClientConfig {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** 展示用名称 */
  label?: string;
  headers?: Record<string, string>;
  /** 单次请求超时（毫秒），默认 20s */
  timeoutMs?: number;
  /** 单批最大输入条数，默认 32（防止个别网关对超长 input 数组报错） */
  batchSize?: number;
}

export interface EmbeddingsResult {
  vectors: Float32Array[];
  model: string;
}

/**
 * 原生 fetch 实现的 OpenAI 兼容 Embeddings 客户端。
 * 覆盖 OpenAI `text-embedding-3-*`、硅基流动 `BAAI/bge-m3`、通义千问、
 * OpenRouter 以及本地 Ollama `/v1/embeddings`。
 * 输出统一做 L2 归一化转为 `Float32Array[]`，与本地特征向量余弦打分口径一致。
 */
export class OpenAIEmbeddingsClient {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly label: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly batchSize: number;

  constructor(config: EmbeddingsClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.model = config.model;
    this.apiKey = config.apiKey ?? "";
    this.label = config.label ?? config.model;
    this.headers = config.headers ?? {};
    this.timeoutMs = config.timeoutMs ?? 20_000;
    this.batchSize = Math.max(1, Math.min(96, config.batchSize ?? 32));
  }

  get specName(): string {
    return this.label;
  }

  private async postBatch(input: string[], signal?: AbortSignal): Promise<EmbeddingsResult> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const timed = combineSignal(signal, this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: this.model, input }),
        signal: timed.signal,
      });
      if (!res.ok) {
        const text = await res.text();
        throw new LLMHttpError(this.label, res.status, text);
      }
      const json = (await res.json()) as {
        model?: string;
        data?: { index?: number; embedding?: number[] }[];
      };
      const list = Array.isArray(json.data) ? json.data : [];
      // 按 index 归位；部分网关不返回 index 时按数组顺序兜底
      const sorted = [...list].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors = sorted.map((d) => {
        const raw = Array.isArray(d.embedding) ? d.embedding : [];
        const vec = new Float32Array(raw.length);
        let norm = 0;
        for (let i = 0; i < raw.length; i++) {
          const v = Number(raw[i]) || 0;
          vec[i] = v;
          norm += v * v;
        }
        if (norm > 0) {
          const inv = 1 / Math.sqrt(norm);
          for (let i = 0; i < vec.length; i++) vec[i] *= inv;
        }
        return vec;
      });
      if (vectors.length !== input.length) {
        throw new Error(
          `Embeddings 接口返回条数（${vectors.length}）与请求条数（${input.length}）不一致`,
        );
      }
      return { vectors, model: json.model ?? this.model };
    } finally {
      timed.cleanup();
    }
  }

  /** 批量嵌入；自动按 batchSize 切段，返回与输入等长、L2 归一化后的向量组 */
  async embed(texts: string[], signal?: AbortSignal): Promise<EmbeddingsResult> {
    if (texts.length === 0) return { vectors: [], model: this.model };
    const out: Float32Array[] = [];
    let model = this.model;
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const chunk = texts.slice(i, i + this.batchSize);
      const r = await this.postBatch(chunk, signal);
      out.push(...r.vectors);
      model = r.model;
    }
    return { vectors: out, model };
  }
}
