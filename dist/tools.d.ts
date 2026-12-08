/**
 * 工具层 —— 含异步工具能力
 *
 * 关键设计：工具可以标 async，表示它"接管执行、后台继续跑"，
 * 于是 Worker 的 ReAct Loop 不必被慢工具同步阻塞。这是 Super-agent
 * 「机动性」的实现基础之一。
 */
import type { Tool, ToolDefinition, ToolResult } from "./types.js";
/** 一个最简单的同步工具：回声 */
export declare class EchoTool implements Tool {
    readonly definition: ToolDefinition;
    invoke(args: unknown): ToolResult;
}
/**
 * 一个演示「异步工具」的样例：模拟耗时后台任务。
 * invoke 立即返回（前台不阻塞），真正结果经 setTimeout 后由
 * 调用方通过回调/轮询拿回。这里用 Promise finalOutput 表达。
 */
export declare class SlowAsyncTool implements Tool {
    readonly definition: ToolDefinition;
    invoke(args: unknown): ToolResult;
}
