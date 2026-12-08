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
export declare class DeepSeekLLM implements LLM {
    private baseUrl;
    private model;
    private apiKey;
    constructor(config: DeepSeekConfig);
    complete(messages: ChatMessage[]): Promise<string>;
}
