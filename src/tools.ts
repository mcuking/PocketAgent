/**
 * 工具层 —— 含异步工具能力
 *
 * 关键设计：工具可以标 async，表示它"接管执行、后台继续跑"，
 * 于是 Worker 的 ReAct Loop 不必被慢工具同步阻塞。这是 Super-agent
 * 「机动性」的实现基础之一。
 */

import type { Tool, ToolDefinition, ToolResult } from "./types.js";

/** 一个最简单的同步工具：回声 */
export class EchoTool implements Tool {
  readonly definition: ToolDefinition = {
    name: "echo",
    description: "原样返回输入，用于连通性/最小闭环验证",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  };

  invoke(args: unknown): ToolResult {
    const text = (args as { text?: string })?.text ?? "";
    return { output: text };
  }
}

/**
 * 一个演示「异步工具」的样例：模拟耗时后台任务。
 * invoke 立即返回（前台不阻塞），真正结果经 setTimeout 后由
 * 调用方通过回调/轮询拿回。这里用 Promise finalOutput 表达。
 */
export class SlowAsyncTool implements Tool {
  readonly definition: ToolDefinition = {
    name: "slow_async",
    description: "模拟一个耗时后台任务：立即返回、若干毫秒后出最终结果",
    inputSchema: {
      type: "object",
      properties: { ms: { type: "number" }, text: { type: "string" } },
    },
  };

  invoke(args: unknown): ToolResult {
    const { ms = 1000, text = "" } = (args as { ms?: number; text?: string }) ?? {};
    const promise = new Promise<string>((resolve) => {
      setTimeout(() => resolve(`[done] ${text}`), ms);
    });
    return {
      output: `任务已受理（预计 ${ms}ms 后完成）`,
      async: true,
      // 通过 thenable 暴露最终结果（Worker 侧 await 它）
      finalOutput: undefined,
    } as ToolResult & {
      // 内部：挂一个拿最终结果的 promise
      _resultPromise?: Promise<string>;
      // 给 Worker 一个 await 入口
    };
  }
}
