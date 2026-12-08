/**
 * Router Session —— 常驻的调度会话
 *
 * 之前 Router 只是个程序分发器：按 threadId 找空闲 Worker，用词表判断要不要拆。
 * 它读不懂用户在说什么，所以「这是接着上一件事，还是新的一件事」「这条消息值不值得
 * 动手」这类判断全被推给了用户。这里补上那一层：一个常驻的 LLM 会话，每轮看着
 * 积压的事件自己决定「直接回答 / 派 Worker / 给在跑的任务追加要求 / 查状态」。
 *
 * 三条来自实践的形状约束：
 *  1. 只留主干：落盘只存用户说了什么、Router 说了什么，中间工具往返全部丢弃；
 *     某次派活的细节要找回时，用 read_task 顺着 id 逐跳展开（链式召回）。
 *  2. 积压即批处理：上一轮推理期间到达的事件不会各触发一次调用，而是攒在队列里、
 *     下一轮合并成一条消息注入。模型在 Prefill 阶段并行吃下，单次耗时增长慢于批量。
 *  3. 说话即回答：模型输出文本就是对用户说话，不需要额外的 reply 工具；
 *     调度动作走工具，二者在同一轮里可以混用。
 */

import type { ChatMessage, ChatOptions, ChatResponse, LLM, OpenAITool, ToolCall } from "./llm.js";
import type { AgentEvent, Task } from "./types.js";
import type { SessionStore } from "./sessions.js";
import { compactHistory, DEFAULT_BUDGET, type ContextBudget } from "./context.js";

/** 一轮调度结束后的度量，供日志与测试观察批处理是否生效 */
export interface RouterTurnInfo {
  /** 本轮合并了几条事件（1 = 没有积压） */
  batch: number;
  /** 这一轮调用了几次模型 */
  steps: number;
  /** 本轮派出去的任务 id */
  dispatched: string[];
  /** 是否对用户说了话 */
  replied: boolean;
}

export interface RouterSessionDeps {
  llm: LLM;
  /** 派一个新任务，立刻返回（不等结果） */
  dispatch(goal: string, threadId?: string): Task;
  listTasks(): Task[];
  getTask(id: string): Task | undefined;
  /** 给在跑的任务追加要求，返回是否找到该任务 */
  steer(taskId: string, note: string): boolean;
  cancel(taskId: string): boolean;
  /** 对用户说话 */
  reply(text: string): void;
  sessions?: SessionStore;
  contextBudget?: ContextBudget | false;
  /** 单轮最多几次模型调用，默认 6 */
  maxSteps?: number;
  /** Router 自己的会话名，默认 router */
  threadId?: string;
  onTurn?: (info: RouterTurnInfo) => void;
  /** 模型异常时通知；不影响后续事件继续处理 */
  onError?: (err: Error) => void;
}

interface QueuedEvent {
  event: AgentEvent;
  at: number;
}

const ROUTER_PROMPT = `你是 PocketAgent 的 Router，一个常驻的调度中枢。用户面对的始终只有你。

你的判断与动作：
1. 一句话能答、不需要动手的事（寒暄、解释、复述已知信息、简单建议）——直接回答。
2. 需要读文件、跑命令、多步分析、产出内容的事——调用 dispatch_worker 派给独立 Worker。
   - goal 要写成完整可独立执行的指令，Worker 看不到你和用户的对话。
   - 同一件事的后续用同一个 threadId；不同的事用不同 threadId，它们会并行跑。
3. 用户在给正在跑的任务补充要求或改变方向——用 steer_task，不要重复派一遍。
4. 问进度、问有哪些任务——用 list_tasks 查现状再回答，不要凭印象。
5. 要旧任务的细节——用 read_task 按 id 取，不要猜。

说话纪律：
- 派完活用一句短话告诉用户你在做什么，例如「好，我去查一下」。
- 汇报克制：只在需要用户决策、验收或出错时说；没进展就不说话。
- 用中文，简短具体，不要复述工具返回的原始内容，不要客套。

Worker 完成后会以「来源=callback」的事件通知你，那时再决定是否向用户汇报结果。`;

const TOOLS: OpenAITool[] = [
  {
    type: "function",
    function: {
      name: "dispatch_worker",
      description:
        "把一件需要动手做的事派给独立 Worker 后台执行，立即返回任务 id，不等待结果。读文件、跑命令、多步分析、写代码都用它。",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "任务目标，写成可独立执行的完整指令" },
          threadId: {
            type: "string",
            description: "归属会话。同一话题的跟进复用同一个 threadId；不同话题用不同值以便并行。省略则自动分配",
          },
        },
        required: ["goal"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_tasks",
      description: "列出当前任务及状态，用于回答进度问题或判断是否已经派过。",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "read_task",
      description: "按任务 id 读取完整信息（目标、状态、结果、所属会话），用于链式召回旧任务细节。",
      parameters: {
        type: "object",
        properties: { taskId: { type: "string", description: "任务 id，形如 task_xxx" } },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "steer_task",
      description: "任务仍在跑时追加要求或修正方向；会在该任务之后向同一会话排一条新指令。",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          note: { type: "string", description: "要追加或修正的内容" },
        },
        required: ["taskId", "note"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_task",
      description: "中止一个跑偏或不再需要的任务。",
      parameters: {
        type: "object",
        properties: { taskId: { type: "string" } },
        required: ["taskId"],
      },
    },
  },
];

/** 单条回调结果内联进上下文时的上限：超出的部分留在窗口外，靠 read_task 取 */
const CALLBACK_CLIP = 1200;

function clip(text: string, max = CALLBACK_CLIP): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…（全文 ${text.length} 字，需要时用 read_task 取）`;
}

/** 把一批积压事件渲染成一条用户消息（事件 id 保留，模型才能按 id 召回） */
export function renderBatch(batch: QueuedEvent[]): string {
  const parts = batch.map(({ event }, i) => {
    const head =
      `【事件 ${i + 1}/${batch.length}】id=${event.id} 来源=${event.source}` +
      (event.threadId ? ` 会话=${event.threadId}` : "");
    const taskId = typeof event.meta?.taskId === "string" ? event.meta.taskId : undefined;
    const status = typeof event.meta?.status === "string" ? event.meta.status : undefined;
    const tail = taskId ? `\n任务=${taskId} 状态=${status ?? "未知"}` : "";
    return `${head}${tail}\n${clip(event.text)}`;
  });
  if (batch.length === 1) return parts[0];
  return `以下 ${batch.length} 条事件在上一次推理期间积压，合并处理：\n\n${parts.join("\n\n")}`;
}

/**
 * 只留主干：丢掉 tool 往返与空回复，只保留人说过的与 Router 说过的。
 * Router 的上下文越长越慢，而中间的调度细节对后续判断没有价值。
 */
export function trunkOnly(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === "system" || m.role === "tool") continue;
    if (m.role === "assistant") {
      if (m.tool_calls?.length) {
        // 调度轮里附带的说明文字仍有价值，工具调用本身没有
        if (m.content?.trim()) out.push({ role: "assistant", content: m.content });
        continue;
      }
      if (!m.content?.trim()) continue;
    }
    out.push(m);
  }
  return out;
}

export class RouterSession {
  readonly threadId: string;
  private deps: RouterSessionDeps;
  private queue: QueuedEvent[] = [];
  private running: Promise<void> | null = null;
  private messages: ChatMessage[] | null = null;
  private lastBatch = 0;
  private turns = 0;
  private maxSteps: number;

  constructor(deps: RouterSessionDeps) {
    this.deps = deps;
    this.threadId = deps.threadId ?? "router";
    this.maxSteps = deps.maxSteps ?? 6;
  }

  /** 投一条事件进队列；Router 空闲就立刻开始处理 */
  offer(event: AgentEvent): void {
    this.queue.push({ event, at: Date.now() });
    if (!this.running) void this.drain().catch(() => {});
  }

  /** 还没被处理的积压条数 */
  get pendingCount(): number {
    return this.queue.length;
  }

  /** 上一轮合并了几条事件（批处理是否生效的直接证据） */
  get lastBatchSize(): number {
    return this.lastBatch;
  }

  get turnCount(): number {
    return this.turns;
  }

  /** 正在思考或还有积压 */
  get busy(): boolean {
    return this.running !== null || this.queue.length > 0;
  }

  /** 跑完当前队列；已有任务在跑时返回同一个 promise，不重复并发 */
  async drain(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.loop().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async loop(): Promise<void> {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, this.queue.length);
      this.lastBatch = batch.length;
      this.turns++;
      try {
        await this.runBatch(batch);
      } catch (err) {
        // 一条事件处理失败不能让常驻会话停摆
        this.deps.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  private async runBatch(batch: QueuedEvent[]): Promise<void> {
    const messages = await this.loadMessages();
    messages.push({ role: "user", content: renderBatch(batch) });

    const dispatched: string[] = [];
    let replied = false;
    let steps = 0;

    while (steps < this.maxSteps) {
      steps++;
      const response = await this.chat(messages);

      // 有话说就说，调度轮里也可以先安抚一句
      if (response.content?.trim()) {
        this.deps.reply(response.content.trim());
        replied = true;
      }

      if (response.toolCalls.length === 0) {
        messages.push({ role: "assistant", content: response.content || "" });
        break;
      }

      messages.push({
        role: "assistant",
        content: response.content || null,
        tool_calls: response.toolCalls,
      });

      for (const call of response.toolCalls) {
        const output = this.execTool(call, dispatched);
        messages.push({ role: "tool", tool_call_id: call.id, content: output });
      }
    }

    // 落盘只留主干：下一轮从「人说了什么 / 我说了什么」继续
    this.messages = trunkOnly(messages.filter((m) => m.role !== "system"));
    this.deps.sessions?.save(this.threadId, this.messages);
    this.deps.onTurn?.({ batch: batch.length, steps, dispatched, replied });
  }

  /** Router 的历史从磁盘恢复，并按预算压缩（与 Worker 用同一套压缩逻辑） */
  private async loadMessages(): Promise<ChatMessage[]> {
    if (!this.messages) {
      this.messages = this.deps.sessions?.load(this.threadId) ?? [];
    }
    let history = this.messages;
    if (this.deps.contextBudget !== false) {
      const budget = this.deps.contextBudget ?? DEFAULT_BUDGET;
      const result = await compactHistory(history, this.deps.llm, budget);
      if (result.compacted) {
        history = result.messages;
        this.messages = history;
        this.deps.sessions?.save(this.threadId, history);
      }
    }
    return [{ role: "system", content: ROUTER_PROMPT }, ...history];
  }

  /**
   * 调模型。模型不支持工具时退化成一次纯文本回答——
   * 这种情况下 Router 只能说话，派不了活，明确说出来比假装调度了更诚实。
   */
  private async chat(messages: ChatMessage[]): Promise<ChatResponse> {
    const { llm } = this.deps;
    const opts: ChatOptions = { tools: TOOLS };
    if (llm.chat) return llm.chat(messages, opts);
    if (llm.streamChat) return llm.streamChat(messages, opts, () => {});
    const content = llm.stream
      ? await llm.stream(messages, () => {})
      : await llm.complete(messages);
    return { content, toolCalls: [] };
  }

  private execTool(call: ToolCall, dispatched: string[]): string {
    const name = call.function.name;
    let args: Record<string, unknown>;
    try {
      args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    } catch {
      return "错误：参数不是合法 JSON，请重新生成";
    }

    const str = (key: string): string =>
      typeof args[key] === "string" ? (args[key] as string).trim() : "";

    try {
      switch (name) {
        case "dispatch_worker": {
          const goal = str("goal");
          if (!goal) return "错误：goal 不能为空";
          const task = this.deps.dispatch(goal, str("threadId") || undefined);
          dispatched.push(task.id);
          return JSON.stringify({
            taskId: task.id,
            threadId: task.threadId,
            status: task.status,
            note: "已派出，结果会以 callback 事件回来",
          });
        }
        case "list_tasks": {
          const tasks = this.deps.listTasks().map((t) => ({
            taskId: t.id,
            threadId: t.threadId,
            status: t.status,
            goal: t.goal.slice(0, 100),
            result: t.result ? clip(t.result, 200) : undefined,
          }));
          return tasks.length ? JSON.stringify(tasks) : "当前没有任务";
        }
        case "read_task": {
          const id = str("taskId");
          const task = this.deps.getTask(id);
          if (!task) return `没有找到任务 ${id}`;
          return JSON.stringify({
            taskId: task.id,
            threadId: task.threadId,
            status: task.status,
            goal: task.goal,
            result: task.result ?? "",
            updatedAt: task.updatedAt,
          });
        }
        case "steer_task": {
          const id = str("taskId");
          const note = str("note");
          if (!id || !note) return "错误：taskId 与 note 都不能为空";
          return this.deps.steer(id, note)
            ? `已把追加要求排入任务 ${id} 所在会话`
            : `没有找到任务 ${id}，可用 dispatch_worker 重新派发`;
        }
        case "cancel_task": {
          const id = str("taskId");
          return this.deps.cancel(id) ? `已请求中止任务 ${id}` : `没有找到可中止的任务 ${id}`;
        }
        default:
          return `错误：没有名为 ${name} 的工具`;
      }
    } catch (err) {
      return `工具执行失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }
}
