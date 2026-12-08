/**
 * Worker —— 任务执行单元
 *
 * 对应 Super-agent 的「任务执行 Worker」。每个 Worker 是一个隔离的
 * 执行体，独立跑一条「观察→思考→行动」流程，多个 Worker 并发、互不干扰。
 *
 * 支持流式输出：传入 onDelta 时边生成边回调，前台可实时看到回复。
 */

import type { LLM, ChatMessage } from "./llm.js";
import type { Task } from "./types.js";
import type { WorkingMemory } from "./memory.js";

export interface RunOptions {
  /** 流式增量回调；不传则一次性返回 */
  onDelta?: (delta: string) => void;
  /** 该会话的历史对话（用于保持连续上下文） */
  history?: ChatMessage[];
}

export interface WorkerHandle {
  readonly id: string;
  run(task: Task, llm: LLM, memory: WorkingMemory, opts?: RunOptions): Promise<string>;
}

const SYSTEM_PROMPT = `你是 PocketAgent 的个人助理，运行在一个常驻的 Router/Worker 架构里。

行为准则：
1. 直接用中文回答，简洁、具体、可执行，不要客套话和铺垫。
2. 你能记住本会话之前的对话内容，回答时保持一致。
3. 不确定的事要说明不确定，不要编造。
4. 需要分步完成的长任务，先给结论再给关键步骤。`;

export class ReActWorker implements WorkerHandle {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  async run(
    task: Task,
    llm: LLM,
    memory: WorkingMemory,
    opts: RunOptions = {},
  ): Promise<string> {
    const messages: ChatMessage[] = [{ role: "system", content: SYSTEM_PROMPT }];

    // 带上前序对话，保证同一会话连续
    if (opts.history?.length) messages.push(...opts.history);

    messages.push({ role: "user", content: task.goal });

    let answer = "";
    if (opts.onDelta && typeof llm.stream === "function") {
      answer = await llm.stream(messages, opts.onDelta);
    } else {
      answer = await llm.complete(messages);
    }

    // 写入工作记忆（供会话内后续轮次参考）
    memory.set(task.threadId, "lastGoal", task.goal);
    memory.set(task.threadId, "lastAnswer", answer);
    return answer;
  }
}
