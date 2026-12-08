/**
 * PocketAgent 核心类型
 *
 * 对应 Super-agent 模式的双层结构：常驻 Router（统一承接、全局协调、分派）
 * + 隔离 Worker（并发执行具体任务）。这里的类型是该结构的"共同语言"。
 */

/** 一条来自用户或环境的事件（对话消息、定时触发、外部回调等） */
export type EventSource = "user" | "watchdog" | "timer" | "callback";

export interface AgentEvent {
  /** 全系统唯一的事件 id */
  id: string;
  source: EventSource;
  /** 事件携带的正文（用户消息文本 / 触发说明） */
  text: string;
  /** 若事件归属于某个已存在的任务会话，这里给 threadId */
  threadId?: string;
  /** 事件产生时间 */
  createdAt: number;
  /** 附加的任意元数据 */
  meta?: Record<string, unknown>;
}

/**
 * 一个"任务" = 一枚需要 Worker 持续推进的并发单元。
 * Router 只负责创建与分派，不关心它的内部执行细节。
 */
export type TaskStatus = "queued" | "running" | "blocked" | "done" | "failed" | "interrupted";

export interface Task {
  id: string;
  /** 任务归属的会话（thread）。同一会话可包含多个任务。 */
  threadId: string;
  /** 任务目标的一句话描述，喂给 Worker 的 prompt 基调 */
  goal: string;
  status: TaskStatus;
  /** 归属的 Worker id */
  workerId?: string;
  /** 任务产出（最终结果或阶段性摘要） */
  result?: string;
  createdAt: number;
  updatedAt: number;
  /** 属于哪个拆分任务组（Router 聚合用）；子任务才有 */
  groupId?: string;
  /** 在任务组里的顺序，聚合时排序用 */
  goalIndex?: number;
  /** 是否对用户隐藏（子任务的中间态不单独播报） */
  hidden?: boolean;
}

/**
 * 工具：Worker 在异步 ReAct Loop 中可调用的能力。
 * 关键点：工具支持 start()/stop() 异步语义（见 AsyncTool），
 * 前台响应与后台执行解耦，避免单会话同步阻塞。
 */
export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema 形式的入参约束 */
  inputSchema: Record<string, unknown>;
}

export interface ToolResult {
  output: string;
  /** 工具是否以异步方式接管执行（返回后任务仍在后台跑） */
  async?: boolean;
  /** 异步工具执行完成后，由这里回填的收尾信息 */
  finalOutput?: string;
}

export interface Tool {
  readonly definition: ToolDefinition;
  invoke(args: unknown): Promise<ToolResult> | ToolResult;
}
