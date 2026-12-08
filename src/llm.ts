/**
 * LLM 接入层 —— DeepSeek（OpenAI 兼容协议）
 *
 * Router 与 Worker 都靠它"思考"。这里只暴露一个最小接口：
 * complete(prompt) 返回文本。生产可加 tool-calling、流式、结构化输出。
 * 用原生 fetch，不引入 SDK，减少依赖面。
 */

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLM {
  complete(messages: ChatMessage[]): Promise<string>;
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
    this.baseUrl = (config.baseUrl ?? "https://api.deepseek.com/v1").replace(/\/+$/, "");
    this.model = config.model ?? "deepseek-chat";
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages,
        stream: false,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`DeepSeek API ${res.status}: ${body.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      choices: { message: { content: string } }[];
    };
    return data.choices?.[0]?.message?.content ?? "";
  }
}
