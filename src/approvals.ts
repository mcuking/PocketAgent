/**
 * 异步远程授权中心（ApprovalBroker）—— P12 / 延迟审批（Deferred tool call）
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
 *
 * 两种票据形态（同一张票据表、同一套 decide/超时/取消语义）：
 *  1. blocking（`request()`）：CLI 终端审批与旧调用点使用。返回一个 Promise，调用方一直等到
 *     `decide()` 兑现；语义与改造前逐字一致。
 *  2. deferred（`defer()`）：后台 Worker 的延迟审批。不返回等待 Promise，只登记待批票据、
 *     落盘（仅 pending 的 deferred 票据）、挂超时定时器并广播 requested。Worker 据此保存
 *     ReAct 检查点并结束本轮 Run，释放 Worker；审批结果稍后以 resolved 事件回来，由上层
 *     恢复同一任务。进程重启后未过期的 deferred 票据会被重新加载并重新挂上剩余超时。
 *
 * 失败关闭原则：
 *  - 超时 / 取消 / 服务关闭 / 任务取消都会让票据进入终态（decision=deny），迟到 decide 返回 null；
 *  - 票据持久化只保存 pending 的 deferred 票据，绝不把已放行的票据当成“下次也放行”；
 *  - 损坏的持久化文件不阻断启动：按空票据启动并记录 loadWarning，下一次写入前先备份为
 *    `.corrupt`（与 event-inbox/outbox 同一套风格）。
 */

import fs from "node:fs";
import path from "node:path";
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
  /**
   * 延迟审批票据（`defer()` / 重启恢复）：没有内存等待者，决定通过 resolved 事件交给上层恢复任务。
   * blocking 的 `request()` 票据不设此字段（保持旧票据形状与旧测试不变）。
   */
  deferred?: boolean;
}

export type ApprovalEvent =
  | { type: "requested"; ticket: ApprovalTicket }
  | { type: "resolved"; ticket: ApprovalTicket };

export interface ApprovalBrokerOptions {
  /** 单张审批单最长等待时间（毫秒），默认 5 分钟 */
  timeoutMs?: number;
  /** 仅持久化 pending 的 deferred 票据的路径；不传则纯内存（blocking 票据永不落盘） */
  persistPath?: string;
  /** 时钟注入（测试用），默认 Date.now */
  now?: () => number;
}

/** 启动时发现已过期（或损坏文件恢复出的）deferred 票据：不落盘，交给上层按失败关闭收尾 */
interface PersistedApprovals {
  version: 1;
  tickets: ApprovalTicket[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 解析落盘内容；任何一条形状不对都视为整份文件损坏，由调用方降级为空并备份 */
function parseApprovalsFile(raw: unknown): ApprovalTicket[] | undefined {
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (isRecord(raw) && Array.isArray(raw.tickets)) {
    list = raw.tickets;
  } else {
    return undefined;
  }
  const seen = new Set<string>();
  const out: ApprovalTicket[] = [];
  for (const item of list) {
    if (!isRecord(item)) return undefined;
    const { id, tool, summary, createdAt, expiresAt, taskId, threadId } = item;
    if (typeof id !== "string" || !id || seen.has(id)) return undefined;
    if (typeof tool !== "string" || !tool) return undefined;
    if (typeof summary !== "string") return undefined;
    if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return undefined;
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
    if (taskId !== undefined && typeof taskId !== "string") return undefined;
    if (threadId !== undefined && typeof threadId !== "string") return undefined;
    // 持久化文件里只可能是 pending 的 deferred 票据；其余状态一律视为形状不对
    if (item.status !== "pending" && item.status !== undefined) return undefined;
    seen.add(id);
    out.push({
      id,
      tool,
      summary,
      args: item.args,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      status: "pending",
      deferred: true,
      createdAt,
      expiresAt,
    });
  }
  return out;
}

export class ApprovalBroker {
  private readonly timeoutMs: number;
  private readonly persistPath?: string;
  private readonly now: () => number;
  /** 加载时发现持久化文件损坏/读不出来的说明；正常为空 */
  loadWarning?: string;
  /** 最近一次坏文件备份的实际路径（已存在 .corrupt 时可能带时间戳后缀） */
  lastBackupPath?: string;
  private seq = 0;
  private readonly tickets = new Map<string, ApprovalTicket>();
  /** blocking 票据的等待者：有 resolver 才兑现 Promise；deferred 票据不在这里 */
  private readonly resolvers = new Map<
    string,
    {
      resolve: (ans: ApprovalAnswer) => void;
      timer: ReturnType<typeof setTimeout>;
      cleanup: () => void;
    }
  >();
  /** deferred pending 票据的超时定时器与 abort 监听清理函数 */
  private readonly deferredTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deferredCleanups = new Map<string, () => void>();
  /** 启动时已过期、等待上层按失败关闭收尾的票据（`takeStartupExpired()` 取走） */
  private readonly startupExpired: ApprovalTicket[] = [];
  /** 坏文件待备份路径：下一次写入前先重命名，绝不直接覆盖原始数据 */
  private corruptSource?: string;
  private readonly listeners = new Set<(event: ApprovalEvent) => void>();

  constructor(opts: ApprovalBrokerOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 5 * 60_000;
    this.persistPath = opts.persistPath;
    this.now = opts.now ?? (() => Date.now());
    this.loadPersisted();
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

  /** 生成不会与已加载票据冲突的 id（重启后 seq 归零，仍靠时间后缀 + 冲突重试保证唯一） */
  private nextId(now: number): string {
    let id: string;
    do {
      id = `apr_${++this.seq}_${now.toString(36).slice(-4)}`;
    } while (this.tickets.has(id));
    return id;
  }

  private buildTicket(req: PermissionRequest, ctx: PermissionContext, now: number, deferred: boolean): ApprovalTicket {
    const id = this.nextId(now);
    return {
      id,
      tool: req.tool,
      summary: req.summary,
      args: req.args,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
      status: "pending",
      createdAt: now,
      expiresAt: now + this.timeoutMs,
      ...(deferred ? { deferred: true } : {}),
    };
  }

  /** 供 `PermissionManager` 调用的异步审批钩子（阻塞式，语义与改造前一致） */
  request(req: PermissionRequest, ctx: PermissionContext = {}): Promise<ApprovalAnswer> {
    // 任务在登记审批单之前已经取消：不产生票据，直接失败关闭
    if (ctx.signal?.aborted) return Promise.resolve("deny");
    const now = this.now();
    const ticket = this.buildTicket(req, ctx, now, false);
    const id = ticket.id;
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

  /**
   * 延迟审批：登记 pending deferred 票据、落盘、挂超时并在失败关闭路径上广播 requested。
   *
   * 与 `request()` 的区别是**不返回等待 Promise**：Worker 拿到票据 id 后保存 ReAct 检查点并
   * 结束本轮 Run，Worker 名额立即释放。审批结果稍后由 `decide()` / 超时 / 取消结算并广播
   * resolved，上层据此恢复同一任务。
   *
   * 任务在登记前已取消时不产生票据（返回空 ticketId，由权限层按失败关闭处理）；
   * 持久化写失败时回滚内存票据并抛错——连票据都存不下来就不能让任务进入“看似在等审批”的状态。
   */
  defer(req: PermissionRequest, ctx: PermissionContext = {}): { deferred: true; ticketId: string } {
    if (ctx.signal?.aborted) return { deferred: true, ticketId: "" };
    const now = this.now();
    const ticket = this.buildTicket(req, ctx, now, true);
    const id = ticket.id;
    this.tickets.set(id, ticket);
    try {
      this.persistDeferred();
    } catch (err) {
      this.tickets.delete(id);
      throw new Error(`审批票据持久化失败，未挂起等待：${errorMessage(err)}`);
    }
    this.armDeferred(id, ticket.expiresAt - now);
    if (ctx.signal) {
      const signal = ctx.signal;
      const onAbort = () => {
        if (this.tickets.get(id)?.status !== "pending") return;
        this.finish(id, "expired", "deny", { closedBy: "cancelled", resolve: false });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.deferredCleanups.set(id, () => signal.removeEventListener("abort", onAbort));
    }
    this.emit({ type: "requested", ticket: { ...ticket } });
    return { deferred: true, ticketId: id };
  }

  /** 给 deferred 票据挂上（剩余）超时定时器；到点自动按 timeout/deny 结算 */
  private armDeferred(id: string, delayMs: number): void {
    const timer = setTimeout(
      () => {
        this.deferredTimers.delete(id);
        if (this.tickets.get(id)?.status !== "pending") return;
        this.finish(id, "expired", "deny", { closedBy: "timeout", resolve: false });
      },
      Math.max(0, delayMs),
    );
    timer.unref?.();
    this.deferredTimers.set(id, timer);
  }

  /**
   * 由桌面端/手机端通过 `POST /approvals/:id` 回填用户的审批决定。
   * 对 restored deferred 票据同样生效（没有内存 resolver 也能结算并广播 resolved）。
   */
  decide(id: string, decision: ApprovalAnswer): ApprovalTicket | null {
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.status !== "pending") return null;
    const pending = this.resolvers.get(id);
    // blocking 票据必须有等待者；deferred 票据允许没有（含重启恢复的票据）
    if (!pending && ticket.deferred !== true) return null;

    const settled = this.finish(id, "resolved", decision, { resolve: true });
    if (settled) this.pruneOld();
    return settled;
  }

  /**
   * 取消一张 pending 的 deferred 票据（任务被 `/cancel` 或会话删除时调用）。
   * 标记 expired/deny/cancelled、从持久化移除并广播 resolved；迟到 decide 返回 null。
   */
  cancelDeferred(ticketId: string, _reason?: string): ApprovalTicket | null {
    const ticket = this.tickets.get(ticketId);
    if (!ticket || ticket.status !== "pending" || ticket.deferred !== true) return null;
    return this.finish(ticketId, "expired", "deny", { closedBy: "cancelled", resolve: false });
  }

  /** 启动时已过期（或损坏恢复）的 deferred 票据队列：上层一次性取走并按 deny 收尾 */
  takeStartupExpired(): ApprovalTicket[] {
    return this.startupExpired.splice(0, this.startupExpired.length);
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

  /**
   * 服务停止时的统一收尾：
   *  - blocking 票据保持原语义（expired/deny/shutdown，释放挂起的 Promise，失败关闭）；
   *  - deferred 票据：`keepDeferred: true` 时保留 pending 与持久化（优雅关闭，等待重启后用户答复），
   *    默认 false 时同样按 expired/deny/shutdown 结算并移除持久化（旧测试与脚本语义不变）。
   */
  closeAll(opts: { keepDeferred?: boolean } = {}): void {
    for (const id of [...this.resolvers.keys()]) {
      this.finish(id, "expired", "deny", { closedBy: "shutdown", resolve: false });
    }
    for (const ticket of [...this.tickets.values()]) {
      if (ticket.deferred !== true || ticket.status !== "pending") continue;
      if (opts.keepDeferred) {
        // 保留票据与磁盘记录，只清掉本进程的定时器/监听，避免退出前误触发超时事件
        const timer = this.deferredTimers.get(ticket.id);
        if (timer) clearTimeout(timer);
        this.deferredTimers.delete(ticket.id);
        this.deferredCleanups.get(ticket.id)?.();
        this.deferredCleanups.delete(ticket.id);
        continue;
      }
      this.finish(ticket.id, "expired", "deny", { closedBy: "shutdown", resolve: false });
    }
  }

  /**
   * 结算一张仍 pending 的票据：清定时器与 abort 监听、写终态、广播 resolved，
   * blocking 票据再按需兑现挂起的 Promise；deferred 票据同步更新持久化。
   * 只有票据仍 pending 时才生效，所以重复 decide / 取消后迟到的 allow 都是无操作（返回 null / 404）。
   */
  private finish(
    id: string,
    status: "resolved" | "expired",
    decision: ApprovalAnswer,
    opts: { closedBy?: ApprovalTicket["closedBy"]; resolve: boolean },
  ): ApprovalTicket | null {
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.status !== "pending") return null;
    const pending = this.resolvers.get(id);
    const deferred = ticket.deferred === true;
    // blocking 票据必须存在等待者；deferred 票据没有 resolver 是正常形态
    if (!pending && !deferred) return null;

    if (pending) {
      clearTimeout(pending.timer);
      pending.cleanup();
      this.resolvers.delete(id);
    }
    if (deferred) {
      const timer = this.deferredTimers.get(id);
      if (timer) clearTimeout(timer);
      this.deferredTimers.delete(id);
      this.deferredCleanups.get(id)?.();
      this.deferredCleanups.delete(id);
    }
    ticket.status = status;
    ticket.decision = decision;
    ticket.resolvedAt = this.now();
    if (opts.closedBy) ticket.closedBy = opts.closedBy;
    else delete ticket.closedBy;
    if (deferred) {
      // 已结算的 deferred 票据不再落盘：重启后只应看到真正还 pending 的票据
      try {
        this.persistDeferred();
      } catch {
        // 磁盘写失败不能阻断已完成的结算；内存终态仍然生效（最坏情况重启后此票据被当作过期处理）
      }
    }
    this.emit({ type: "resolved", ticket: { ...ticket } });
    if (pending) {
      if (opts.resolve) pending.resolve(decision);
      else pending.resolve("deny");
    }
    return { ...ticket };
  }

  /** 加载持久化的 pending deferred 票据：未过期恢复并重挂剩余超时，已过期标记 timeout 交上层收尾 */
  private loadPersisted(): void {
    if (!this.persistPath) return;
    let raw: string;
    try {
      raw = fs.readFileSync(this.persistPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return; // 文件不存在视为空
      this.loadWarning = `读取审批票据失败，按空票据启动（原文件将在下次写入前备份）：${errorMessage(err)}`;
      this.corruptSource = this.persistPath;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.loadWarning = `审批票据文件不是合法 JSON，已按空票据启动（原文件将在下次写入前备份为 .corrupt）：${errorMessage(err)}`;
      this.corruptSource = this.persistPath;
      return;
    }
    const tickets = parseApprovalsFile(parsed);
    if (!tickets) {
      this.loadWarning =
        "审批票据文件结构不符合预期，已按空票据启动（原文件将在下次写入前备份为 .corrupt）";
      this.corruptSource = this.persistPath;
      return;
    }
    const now = this.now();
    let dirty = false;
    for (const ticket of tickets) {
      ticket.deferred = true;
      this.tickets.set(ticket.id, ticket);
      // 让后续生成的 id 不会与恢复票据冲突（即使时间后缀巧合）
      const seqMatch = /^apr_(\d+)_/.exec(ticket.id);
      if (seqMatch) this.seq = Math.max(this.seq, Number(seqMatch[1]));
      if (ticket.expiresAt <= now) {
        // 离线期间已过期：标 expired/deny/timeout、不落盘，交给上层按失败关闭收尾
        ticket.status = "expired";
        ticket.decision = "deny";
        ticket.closedBy = "timeout";
        ticket.resolvedAt = now;
        this.startupExpired.push({ ...ticket });
        dirty = true;
        continue;
      }
      this.armDeferred(ticket.id, ticket.expiresAt - now);
    }
    if (dirty) {
      try {
        this.persistDeferred();
      } catch {
        // 清理过期票据失败不影响启动；下次写入会再试
      }
    }
  }

  /**
   * 原子落盘（仅 pending deferred 票据）：写同目录 tmp（0600）→ fsync → rename；
   * 坏文件先改名备份为 `.corrupt`（已存在则加时间戳后缀），备份失败则抛错不覆盖原始数据。
   */
  private persistDeferred(): void {
    if (!this.persistPath) return;
    this.backupCorruptIfNeeded();
    fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
    const payload: PersistedApprovals = {
      version: 1,
      tickets: [...this.tickets.values()]
        .filter((t) => t.deferred === true && t.status === "pending")
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((t) => ({
          ...t,
          deferred: true,
        })),
    };
    const json = JSON.stringify(payload, null, 2) + "\n";
    const tmp = `${this.persistPath}.tmp`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(tmp, "w", 0o600);
      fs.writeFileSync(fd, json, "utf8");
      try {
        fs.fsyncSync(fd);
      } catch {
        // 某些文件系统不支持 fsync；写入本身已完成，不阻断 rename
      }
      fs.closeSync(fd);
      fd = undefined;
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        // 权限尽量 0600，chmod 失败不阻断落盘
      }
      fs.renameSync(tmp, this.persistPath);
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // 忽略清理失败
        }
      }
      try {
        fs.unlinkSync(tmp);
      } catch {
        // tmp 可能根本没创建；原文件保持原样
      }
      throw err;
    }
  }

  private backupCorruptIfNeeded(): void {
    const source = this.corruptSource;
    if (!source) return;
    let backup = `${source}.corrupt`;
    if (fs.existsSync(backup)) {
      // 保留此前的备份，不覆盖
      const stamp = this.now();
      backup = `${source}.corrupt.${stamp}`;
      let n = 1;
      while (fs.existsSync(backup)) backup = `${source}.corrupt.${stamp}.${n++}`;
    }
    fs.renameSync(source, backup);
    this.corruptSource = undefined;
    this.lastBackupPath = backup;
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
