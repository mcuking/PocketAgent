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
  /**
   * 来源系统的原始消息 id（IM messageId、邮件 Message-ID、webhook delivery id）。
   * 与 id 的区别：id 是本进程生成的，重连/重投会换一个；triggerId 是对方给的，
   * 重复投递时不变——幂等去重只能靠它。
   */
  triggerId?: string;
  source: EventSource;
  /** 事件携带的正文（用户消息文本 / 触发说明） */
  text: string;
  /** 若事件归属于某个已存在的任务会话，这里给 threadId */
  threadId?: string;
  /** 事件产生时间 */
  createdAt: number;
  /** 可选的多模态图片附件（桌面截图或手机拍照直传） */
  images?: import("./llm.js").ImageAttachment[];
  /** 附加的任意元数据 */
  meta?: Record<string, unknown>;
}

/**
 * 一个"任务" = 一枚需要 Worker 持续推进的并发单元。
 * Router 只负责创建与分派，不关心它的内部执行细节。
 */
export type TaskStatus = "queued" | "running" | "blocked" | "done" | "failed" | "interrupted";

/**
 * 授权凭据 —— "这件事凭什么可以做"
 *
 * 没有这层记录，系统事后无法回答两类问题：这个人有没有资格让助理动手？
 * 当时是按哪条规则放行的？而一旦出问题，这两句话就是全部的解释。
 *
 * 关键点：它是**快照**，不是引用。规则后来改了，也不影响当初那次放行的合法性，
 * 但下一个任务必须按新规则重新判。
 */
export interface Mandate {
  /** 放行它的那条来源消息（幂等去重用的同一个 id） */
  triggerId?: string;
  /** explicit = 明确请求，inferred = 推断候选 */
  strength: "explicit" | "inferred";
  /** 程序层判定给出的依据，原样保存 */
  reason: string;
  /** 从哪个入口进来的：terminal / http / im / timer / watchdog */
  via: string;
  /** 该来源上的发件人标识（不同来源的身份不互相对应） */
  sender?: string;
  /** 放行时生效的候选处置（off/observe/auto），事后可核对 */
  mode: string;
  /** 放行时生效的策略版本：改规则后据此算出哪些凭据该重新核对 */
  policyVersion?: string;
  /** 推断型凭据命中的规则 id（续做前要确认这些规则还开着） */
  ruleIds?: string[];
  at: number;
}

export interface Task {
  id: string;
  /** 任务归属的会话（thread）。同一会话可包含多个任务。 */
  threadId: string;
  /** 发起该任务的前端用户会话（当 Worker 使用独立子会话并行执行时，结果汇报与思考态归属回原会话） */
  originThreadId?: string;
  /** 任务目标的一句话描述，喂给 Worker 的 prompt 基调 */
  goal: string;
  status: TaskStatus;
  /** 归属的 Worker id */
  workerId?: string;
  /** 任务产出（最终结果或阶段性摘要） */
  result?: string;
  /**
   * 任务当前在等什么（仅瞬态展示用，不写入 tasks.json）：例如 blocked 等待审批时的
   * “等待你确认 write_file（写入 a.txt）”。由 Router 在挂起/恢复/取消时维护。
   */
  waitingFor?: string;
  createdAt: number;
  updatedAt: number;
  /** 属于哪个拆分任务组（Router 聚合用）；子任务才有 */
  groupId?: string;
  /** 在任务组里的顺序，聚合时排序用 */
  goalIndex?: number;
  /** 是否对用户隐藏（子任务的中间态不单独播报） */
  hidden?: boolean;
  /** 授权凭据：这次任务是被谁、按什么依据放行的 */
  mandate?: Mandate;
  /**
   * 是人主动叫停的（`/cancel`）。只有这种情况"这一摊活结束了"，
   * 后来的消息不该自动把它续起来；系统失败/正常结束都可以续。
   */
  stoppedByPerson?: boolean;
  /**
   * 投机任务：没有明确请求时先在后台干，结果进草稿区等确认。
   * 这种任务不能有副作用——不可回滚的活不许投机，见 `src/speculative.ts`。
   */
  speculative?: boolean;
  /** 投机任务对应的草稿 id */
  draftId?: string;
  /** 派发时请求使用的模型档位或具体模型标识（如 reasoning / fast / provider/model） */
  modelTier?: string;
  /**
   * 任务使用的真实模型标识，供 UI/日志与事后审计查看。
   * 运行中暂为计划的首选模型；收尾时更新为最后一次实际发往上游的模型
   * （成功即实际执行模型，失败即最后尝试的模型，含末站业务错误）。
   */
  modelUsed?: string;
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
