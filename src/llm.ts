/**
 * LLM 接入层 —— DeepSeek（OpenAI 兼容协议）
 *
 * Router 与 Worker 都靠它"思考"。提供两个能力：
 *  - complete(messages)：一次性返回完整文本；
 *  - stream(messages, onDelta)：流式返回，边生成边回调增量。
 * 用原生 fetch，不引入 SDK，减少依赖面。
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLM {
  complete(messages: ChatMessage[]): Promise<string>;
  /** 流式生成；onDelta 收到增量文本片段 */
  stream?(messages: ChatMessage[], onDelta: (delta: string) => void): Promise<string>;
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

  private async post(body: Record<string, unknown>): Promise<Response> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`DeepSeek API ${res.status}: ${text.slice(0, 300)}`);
    }
    return res;
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    const res = await this.post({ model: this.model, messages, stream: false });
    const data = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    return data.choices?.[0]?.message?.content ?? "";
  }

  async stream(messages: ChatMessage[], onDelta: (delta: string) => void): Promise<string> {
    const res = await this.post({ model: this.model, messages, stream: true });
    if (!res.body) throw new Error("响应没有 body，无法流式读取");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE：按行解析 data: {...}
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          const json = JSON.parse(payload) as {
            choices?: { delta?: { content?: string } }[];
          };
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) {
            full += delta;
            onDelta(delta);
          }
        } catch {
          // 忽略无法解析的心跳/分片
        }
      }
    }

    return full;
  }
}
