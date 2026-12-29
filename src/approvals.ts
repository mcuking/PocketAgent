/**
 * 异步远程授权中心（ApprovalBroker）—— P12
 *
 * 解决 `pocketagent serve` / 桌面端 / 手机端下的核心痛点：
 *  此前没有交互终端时，所有 `ask` 级工具（写文件、执行脚本、写外部知识库、调外部 MCP）
 *  只能一刀切拒绝。
 *
 *  现在 Worker 遇到 `ask` 权限时，向 `ApprovalBroker` 申请一张挂起票据（`ApprovalTicket`），
 *  通过 SSE 实时推送到在线的 macOS 桌面端或 Android 手机端：
 *   - 用户在任意一端点击「本次允许 (`allow`) / 本会话总是允许 (`always`) / 拒绝 (`deny`)」，
 *     挂起的 Worker 立即继续往下跑；
 *   - 超时无人响应（默认 5 分钟）自动按 `deny` 安全回退，绝不让后台任务永久僵尸化。
 */

import type { Decision, PermissionContext, PermissionRequest } from "./permissions.js";

export type ApprovalAnswer = Decision | "always";

export interface ApprovalTicket {
  id: string;
  tool: string;
  summary: string;
  args: unknown;
  /** 发起该工具调用的任务与会话：客户端据此把授权卡归到正确会话，取消时也据此撤销 */
  taskId?: string;
  threadId?: string;
  status: "pending" | "resolved" | "expired";
  decision?: ApprovalAnswer;
  createdAt: number;
  expiresAt: number;
  resolvedAt?: number;
  /** 非用户决定而结束时记录原因：超时 / 任务取消 / 服务关闭 */
  closedBy?: "timeout" | "cancelled" | "shutdown";
}

export type ApprovalEvent =
  | { type: "requested"; ticket: ApprovalTicket }
  | { type: "resolved"; ticket: ApprovalTicket };

export interface ApprovalBrokerOptions {
  /** 单张审批单最长等待时间（毫秒），默认 5 分钟 */
  timeoutMs?: number;
}

export class ApprovalBroker {
  private readonly timeoutMs: number;
  private seq = 0;
  private readonly tickets = new Map<string, ApprovalTicket>();
  private readonly resolvers = new Map<
    string,
    {
      resolve: (ans: ApprovalAnswer) => void;
      timer: ReturnType<typeof setTimeout>;
      cleanup: () => void;
    }
  >();
  private readonly listeners = new Set<(event: ApprovalEvent) => void>();

  constructor(opts: ApprovalBrokerOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  }

  onEvent(fn: (event: ApprovalEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(ev: ApprovalEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        // 单个订阅者（例如断开中的 SSE）出错不能影响审批结算与其它订阅者
      }
    }
  }

  /** 供 `PermissionManager` 调用的异步审批钩子 */
  request(req: PermissionRequest, ctx: PermissionContext = {}): Promise<ApprovalAnswer> {
    // 任务在登记审批单之前已经取消：不产生票据，直接失败关闭
    if (ctx.signal?.aborted) return Promise.resolve("deny");
    const now = Date.now();
    const id = `apr_${++this.seq}_${now.toString(36).slice(-4)}`;
    const ticket: ApprovalTicket = {
      id,
      tool: req.tool,
      summary: req.summary,
      args: req.args,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
      status: "pending",
      createdAt: now,
      expiresAt: now + this.timeoutMs,
    };
    this.tickets.set(id, ticket);

    return new Promise<ApprovalAnswer>((resolve) => {
      const onAbort = () => {
        if (!this.resolvers.has(id)) return;
        this.finish(id, "expired", "deny", { closedBy: "cancelled", resolve: false });
      };
      const cleanup = () => ctx.signal?.removeEventListener("abort", onAbort);
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        if (!this.resolvers.has(id)) return;
        this.finish(id, "expired", "deny", { closedBy: "timeout", resolve: false });
      }, this.timeoutMs);
      timer.unref?.();

      this.resolvers.set(id, { resolve, timer, cleanup });
      this.emit({ type: "requested", ticket: { ...ticket } });
    });
  }

  /** 由桌面端/手机端通过 `POST /approvals/:id` 回填用户的审批决定 */
  decide(id: string, decision: ApprovalAnswer): ApprovalTicket | null {
    const ticket = this.tickets.get(id);
    const pending = this.resolvers.get(id);
    if (!ticket || !pending) return null;

    const settled = this.finish(id, "resolved", decision, { resolve: true });
    this.pruneOld();
    return settled;
  }

  listPending(): ApprovalTicket[] {
    return [...this.tickets.values()]
      .filter((t) => t.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  listRecent(limit = 20): ApprovalTicket[] {
    return [...this.tickets.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  /** 服务停止时将所有未决审批单安全拒绝，释放挂起的 Promise */
  closeAll(): void {
    for (const id of [...this.resolvers.keys()]) {
      this.finish(id, "expired", "deny", { closedBy: "shutdown", resolve: false });
    }
  }

  /**
   * 结算一张仍 pending 的票据：清定时器与 abort 监听、写终态、广播 resolved，并按需兑现挂起的 Promise。
   * 只有 resolver 还在时才会生效，所以重复 decide / 取消后迟到的 allow 都是无操作（返回 null / 404）。
   */
  private finish(
    id: string,
    status: "resolved" | "expired",
    decision: ApprovalAnswer,
    opts: { closedBy?: ApprovalTicket["closedBy"]; resolve: boolean },
  ): ApprovalTicket | null {
    const ticket = this.tickets.get(id);
    const pending = this.resolvers.get(id);
    if (!ticket || !pending) return null;
    clearTimeout(pending.timer);
    pending.cleanup();
    this.resolvers.delete(id);
    ticket.status = status;
    ticket.decision = decision;
    ticket.resolvedAt = Date.now();
    if (opts.closedBy) ticket.closedBy = opts.closedBy;
    else delete ticket.closedBy;
    this.emit({ type: "resolved", ticket: { ...ticket } });
    if (opts.resolve) pending.resolve(decision);
    else pending.resolve("deny");
    return { ...ticket };
  }

  private pruneOld(): void {
    if (this.tickets.size <= 100) return;
    const done = [...this.tickets.values()]
      .filter((t) => t.status !== "pending")
      .sort((a, b) => a.createdAt - b.createdAt);
    while (this.tickets.size > 100 && done.length > 0) {
      const oldest = done.shift()!;
      this.tickets.delete(oldest.id);
    }
  }
}
