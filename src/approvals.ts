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

import type { Decision, PermissionRequest } from "./permissions.js";

export type ApprovalAnswer = Decision | "always";

export interface ApprovalTicket {
  id: string;
  tool: string;
  summary: string;
  args: unknown;
  status: "pending" | "resolved" | "expired";
  decision?: ApprovalAnswer;
  createdAt: number;
  expiresAt: number;
  resolvedAt?: number;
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
    { resolve: (ans: ApprovalAnswer) => void; timer: ReturnType<typeof setTimeout> }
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
    for (const fn of this.listeners) fn(ev);
  }

  /** 供 `PermissionManager` 调用的异步审批钩子 */
  request(req: PermissionRequest): Promise<ApprovalAnswer> {
    const now = Date.now();
    const id = `apr_${++this.seq}_${now.toString(36).slice(-4)}`;
    const ticket: ApprovalTicket = {
      id,
      tool: req.tool,
      summary: req.summary,
      args: req.args,
      status: "pending",
      createdAt: now,
      expiresAt: now + this.timeoutMs,
    };
    this.tickets.set(id, ticket);

    return new Promise<ApprovalAnswer>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.resolvers.has(id)) return;
        this.resolvers.delete(id);
        ticket.status = "expired";
        ticket.decision = "deny";
        ticket.resolvedAt = Date.now();
        this.emit({ type: "resolved", ticket: { ...ticket } });
        resolve("deny");
      }, this.timeoutMs);
      timer.unref?.();

      this.resolvers.set(id, { resolve, timer });
      this.emit({ type: "requested", ticket: { ...ticket } });
    });
  }

  /** 由桌面端/手机端通过 `POST /approvals/:id` 回填用户的审批决定 */
  decide(id: string, decision: ApprovalAnswer): ApprovalTicket | null {
    const ticket = this.tickets.get(id);
    const pending = this.resolvers.get(id);
    if (!ticket || !pending) return null;

    clearTimeout(pending.timer);
    this.resolvers.delete(id);
    ticket.status = "resolved";
    ticket.decision = decision;
    ticket.resolvedAt = Date.now();
    this.pruneOld();
    this.emit({ type: "resolved", ticket: { ...ticket } });
    pending.resolve(decision);
    return { ...ticket };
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
    for (const [id, pending] of this.resolvers.entries()) {
      clearTimeout(pending.timer);
      const t = this.tickets.get(id);
      if (t) {
        t.status = "expired";
        t.decision = "deny";
        t.resolvedAt = Date.now();
      }
      pending.resolve("deny");
    }
    this.resolvers.clear();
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
