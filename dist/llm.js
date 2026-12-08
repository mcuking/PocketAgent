/**
 * LLM 接入层 —— DeepSeek（OpenAI 兼容协议）
 *
 * Router 与 Worker 都靠它"思考"。这里只暴露一个最小接口：
 * complete(prompt) 返回文本。生产可加 tool-calling、流式、结构化输出。
 * 用原生 fetch，不引入 SDK，减少依赖面。
 */
export class DeepSeekLLM {
    baseUrl;
    model;
    apiKey;
    constructor(config) {
        this.apiKey = config.apiKey;
        this.baseUrl = config.baseUrl ?? "https://api.deepseek.com";
        this.model = config.model ?? "deepseek-chat";
    }
    async complete(messages) {
        const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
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
        const data = (await res.json());
        return data.choices?.[0]?.message?.content ?? "";
    }
}
//# sourceMappingURL=llm.js.map