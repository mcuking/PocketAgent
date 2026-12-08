/**
 * LLM 接入层 —— DeepSeek（OpenAI 兼容协议）
 *
 * 三个能力，按需选用：
 *  - complete(messages)            一次性文本，最简；
 *  - stream(messages, onDelta)     纯文本流式；
 *  - streamChat(messages, opts)    带工具调用的流式：文本增量实时回调，
 *                                  同时把 tool_calls 的分片拼装完整。
 *
 * 用原生 fetch，不引 SDK，减少依赖面。
 */

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  /** assistant 发起工具调用时携带 */
  tool_calls?: ToolCall[];
  /** role=tool 时对应的调用 id */
  tool_call_id?: string;
}

export interface OpenAITool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatOptions {
  tools?: OpenAITool[];
  /** 是否让模型自己决定用不用工具；默认 auto */
  toolChoice?: "auto" | "none";
  temperature?: number;
  signal?: AbortSignal;
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
}

export interface LLM {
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

export interface DeepSeekConfig {
  apiKey: string;
  baseUrl?: string;
  model?: string;
}

export class DeepSeekLLM implements LLM {
  private baseUrl: string;
  private model: string;
  private apiKey: string;

  constructor(config: DeepSeekConfig) {
    this.apiKey = config.apiKey;
    // baseUrl 约定：已含版本前缀，如 https://api.deepseek.com/v1
    this.baseUrl = (config.baseUrl ?? "https://api.deepseek.com/v1").replace(/\/+$/, "");
    this.model = config.model ?? "deepseek-chat";
  }

  get modelName(): string {
    return this.model;
  }

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`模型接口 ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    const res = await this.post({ model: this.model, messages, stream: false });
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return data.choices?.[0]?.message?.content ?? "";
  }

  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResponse> {
    const body: Record<string, unknown> = { model: this.model, messages, stream: false };
    if (opts.tools?.length) {
      body.tools = opts.tools;
      body.tool_choice = opts.toolChoice ?? "auto";
    }
    if (opts.temperature !== undefined) body.temperature = opts.temperature;

    const res = await this.post(body, opts.signal);
    const data = (await res.json()) as {
      choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] } }[];
    };
    const msg = data.choices?.[0]?.message;
    return { content: msg?.content ?? "", toolCalls: msg?.tool_calls ?? [] };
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
    const body: Record<string, unknown> = { model: this.model, messages, stream: true };
    if (opts.tools?.length) {
      body.tools = opts.tools;
      body.tool_choice = opts.toolChoice ?? "auto";
    }
    if (opts.temperature !== undefined) body.temperature = opts.temperature;

    const res = await this.post(body, opts.signal);
    if (!res.body) throw new Error("响应没有 body，无法流式读取");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    /** 按 index 累积 tool_calls 分片 */
    const pending = new Map<number, { id?: string; name?: string; args: string }>();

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
        if (payload === "[DONE]") continue;
        let json: {
          choices?: {
            delta?: {
              content?: string;
              tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
            };
          }[];
        };
        try {
          json = JSON.parse(payload);
        } catch {
          continue; // 心跳或半包
        }
        const delta = json.choices?.[0]?.delta;
        if (!delta) continue;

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
    }

    const toolCalls: ToolCall[] = [...pending.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, v]) => v.name)
      .map(([i, v]) => ({
        id: v.id ?? `call_${i}`,
        type: "function" as const,
        function: { name: v.name!, arguments: v.args || "{}" },
      }));

    return { content, toolCalls };
  }
}
