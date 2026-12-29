/**
 * Worker —— 任务执行单元
 *
 * 对应 Super-agent 的「任务执行层」。每个 Worker 是隔离的执行体，
 * 独立跑一条 ReAct 循环，多个 Worker 并发、互不干扰。
 *
 * Worker 不直接面对用户：它的工具调用与中间过程只经回调上报，
 * 由 Router/CLI 统一呈现，避免多个会话各自说话造成的混乱。
 */

import type { LLM, ChatMessage } from "./llm.js";
import type { Task } from "./types.js";
import type { WorkingMemory } from "./memory.js";
import type { PermissionManager } from "./permissions.js";
import type { ToolContext, ToolRegistry } from "./tools.js";
import { runAgent, type DeferredResumeState, type ToolEvent } from "./agent.js";
import type { JobManager } from "./jobs.js";
import type { GuidanceQueue } from "./guidance.js";

export interface RunOptions {
  /** 流式增量回调；不传则一次性返回 */
  onDelta?: (delta: string) => void;
  /** 思考过程流式增量回调 */
  onReasoningDelta?: (delta: string) => void;
  /** 工具调用进度（含审批前的占位事件） */
  onToolEvent?: (event: ToolEvent) => void;
  /** 指定本次运行使用的模型档位或模型标识（配合 ModelHub 使用） */
  modelTier?: string;
  /** 该会话的历史对话（用于保持连续上下文） */
  history?: ChatMessage[];
  /** 追加到系统提示的上下文（记忆摘要等） */
  notes?: string[];
  /** 工具能力；不传则退化为纯文本对话 */
  registry?: ToolRegistry;
  permissions?: PermissionManager;
  toolContext?: ToolContext;
  /** 记忆作用域（角色/项目），由 Router 按会话给出 */
  scope?: { role?: string; project?: string };
  maxSteps?: number;
  /** 中止信号：Watchdog 判定卡死时下发，ReAct 循环在步与步之间检查 */
  signal?: AbortSignal;
  /** 后台作业管理器；传了 run_shell 就变成异步 start()，会话不再被命令卡住 */
  jobs?: JobManager;
  /** 中途指示：监督者/用户的纠偏在第 N 步之前注入 */
  guidance?: GuidanceQueue;
  /** 本轮的归属 id（Router 传任务 id），后台作业用它归属到具体任务 */
  ownerId?: string;
  /**
   * 延迟审批恢复状态：由 Router 从检查点取出后透传。传了就不重新拼 system/history/goal，
   * 沿用检查点里的模型上下文与未执行的并行调用继续原 ReAct 循环。
   */
  resume?: DeferredResumeState;
}

export interface WorkerHandle {
  readonly id: string;
  run(task: Task, llm: LLM, memory: WorkingMemory, opts?: RunOptions): Promise<string>;
}

const PLAIN_PROMPT = `你是 PocketAgent 的个人助理，运行在一个常驻的 Router/Worker 架构里。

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
    let answer: string;

    if (opts.registry && opts.permissions && opts.toolContext) {
      // 有工具：走完整 ReAct 循环
      answer = await runAgent(task.goal, {
        llm,
        registry: opts.registry,
        permissions: opts.permissions,
        // 带上会话与作用域：记忆要写进「这个项目/这个角色」那一层，
        // 否则一条项目约定会悄悄变成所有项目的约定
        toolContext: { ...opts.toolContext, threadId: task.threadId, scope: opts.scope ?? opts.toolContext.scope },
        maxSteps: opts.maxSteps ?? 12,
      }, {
        onDelta: opts.onDelta,
        onReasoningDelta: opts.onReasoningDelta,
        onToolEvent: opts.onToolEvent,
        history: opts.history,
        notes: opts.notes,
        signal: opts.signal,
        jobs: opts.jobs,
        guidance: opts.guidance,
        ownerId: opts.ownerId,
        resume: opts.resume,
      });
    } else {
      // 恢复必须走完整 ReAct 循环（需要工具/权限/工作区）；缺配置时宁可失败也不要重做一遍目标
      if (opts.resume) {
        throw new Error("恢复等待审批的任务需要工具、权限与工作区配置，当前运行缺少这些参数");
      }
      // 无工具：保持原有纯文本行为
      const messages: ChatMessage[] = [{ role: "system", content: PLAIN_PROMPT }];
      if (opts.history?.length) messages.push(...opts.history);
      messages.push({ role: "user", content: task.goal });
      answer =
        opts.onDelta && typeof llm.stream === "function"
          ? await llm.stream(messages, opts.onDelta)
          : await llm.complete(messages);
    }

    memory.set(task.threadId, "lastGoal", task.goal);
    memory.set(task.threadId, "lastAnswer", answer);
    return answer;
  }
}
