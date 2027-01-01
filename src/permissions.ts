/**
 * 权限层 —— Agent 的刹车
 *
 * 三态模型（参考 Claude Code / Codex CLI 的审批分档）：
 *   allow  直接执行
 *   ask    每次询问，用户选「本次允许 / 本会话总是允许 / 拒绝」
 *   deny   拒绝，并把原因回灌给模型，让它换个做法
 *
 * 关键取舍：默认 ask 而不是默认 allow。个人助理接的是真实文件和真实命令，
 * 一次误删的代价远高于多按一次 y。
 */

import fs from "node:fs";
import { auditPath, type PermissionAction } from "./config.js";

export type Decision = "allow" | "deny";

export interface PermissionRequest {
  tool: string;
  /** 给用户看的一句话说明，例如「写入 hello.txt」 */
  summary: string;
  /** 完整参数，用于审计与用户判断 */
  args: unknown;
}

/** 一次权限判定附带的运行上下文：谁在请求、以及是否已经取消 */
export interface PermissionContext {
  /** 任务被中止（/cancel、Watchdog、服务关闭）时撤销仍在等待的审批 */
  signal?: AbortSignal;
  /** 发起工具调用的任务 id（审批票据与审计据此归属） */
  taskId?: string;
  /** 发起工具调用的会话 id */
  threadId?: string;
  /**
   * 审批模式偏好：
   *  - `defer`（默认）：走注入的审批钩子；serve 下 ask 工具会挂起为 deferred 票据并结束 Run；
   *  - `blocking`：没有 ReAct 检查点可保存的调用点（例如 Router 调度层自己动手调工具）强制走
   *    阻塞式审批（`PermissionManager` 的 blockingApproval，若配置了），保持改造前的等待语义。
   */
  approvalMode?: "defer" | "blocking";
}

/**
 * 审批结果：
 *  - `allow` / `deny` / `always`：用户当场给出决定（CLI 终端、旧调用点）；
 *  - `{ deferred: true; ticketId }`：审批被挂起为延迟票据，当前调用不执行、不等待，
 *    由上层保存检查点并结束 Run，审批结果稍后以事件回来再恢复。
 */
export type ApprovalDecision = Decision | "always" | { deferred: true; ticketId: string };

/** 由 CLI/UI 实现：弹出一次审批交互（或登记延迟审批票据） */
export type ApprovalHandler = (
  req: PermissionRequest,
  ctx?: PermissionContext,
) => Promise<ApprovalDecision>;

/** 判断审批结果是不是「已挂起为延迟票据」 */
export function isDeferredApproval(
  value: unknown,
): value is { deferred: true; ticketId: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { deferred?: unknown }).deferred === true
  );
}

export interface PermissionOutcome {
  decision: Decision;
  /** 拒绝原因（回灌给模型） */
  reason?: string;
  /**
   * 本次调用已被挂起等待用户确认（decision 恒为 deny，绝不执行）。
   * Worker 据此抛出 DeferredToolCallError 保存检查点；普通调用方忽略它即可按拒绝处理。
   */
  deferred?: { ticketId: string };
}

export interface PermissionManagerOptions {
  /**
   * 阻塞式审批钩子。仅当调用点显式传 `ctx.approvalMode === "blocking"` 时使用；
   * 不传则回退到主审批钩子（旧行为：主钩子本身就是阻塞式的）。
   */
  blockingApproval?: ApprovalHandler;
}

/** 危险命令黑名单：不进审批，直接拒绝 */
const DANGEROUS: { pattern: RegExp; reason: string }[] = [
  { pattern: /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rf]/i, reason: "递归或强制删除" },
  { pattern: /\bmkfs(\.\w+)?\b/i, reason: "格式化磁盘" },
  { pattern: /\bdd\s+.*of=\/dev\//i, reason: "直接写块设备" },
  { pattern: /\bsudo\b|\bdoas\b/i, reason: "提权执行" },
  { pattern: /\b(shutdown|reboot|halt|poweroff)\b/i, reason: "关机或重启" },
  { pattern: /:\s*\(\s*\)\s*\{.*\}\s*;?\s*:/, reason: "fork 炸弹" },
  { pattern: /\bchmod\s+777\s+\//, reason: "修改根目录权限" },
  { pattern: />\s*\/dev\/sd[a-z]/i, reason: "覆盖磁盘设备" },
  { pattern: /\bcurl\b[^|]*\|\s*(ba)?sh\b/i, reason: "下载后直接执行远程脚本" },
];

export function screenCommand(command: string): { ok: true } | { ok: false; reason: string } {
  for (const rule of DANGEROUS) {
    if (rule.pattern.test(command)) return { ok: false, reason: rule.reason };
  }
  return { ok: true };
}

export class PermissionManager {
  private policies: Record<string, PermissionAction>;
  /** 各会话内「总是允许」的工具集合：按 threadId 隔离的内存态，不落盘、重启清空 */
  private sessionAllow = new Map<string, Set<string>>();
  private approval?: ApprovalHandler;
  private blockingApproval?: ApprovalHandler;

  constructor(
    policies: Record<string, PermissionAction>,
    approval?: ApprovalHandler,
    opts: PermissionManagerOptions = {},
  ) {
    this.policies = policies;
    this.approval = approval;
    this.blockingApproval = opts.blockingApproval;
  }

  setApprovalHandler(handler: ApprovalHandler | undefined): void {
    this.approval = handler;
  }

  setBlockingApprovalHandler(handler: ApprovalHandler | undefined): void {
    this.blockingApproval = handler;
  }

  setPolicy(tool: string, action: PermissionAction): void {
    this.policies[tool] = action;
  }

  /**
   * 当前策略表的只读浅拷贝：供派生专用权限器（如 Watchdog 判官的无交互
   * 失败关闭副本）完整继承用户的 deny/allow 配置，调用方改返回值不影响本实例。
   */
  getPolicies(): Record<string, PermissionAction> {
    return { ...this.policies };
  }

  /** 会话键：未传或空白 threadId 统一落入 "default" 桶 */
  private threadKey(threadId?: string): string {
    return threadId?.trim() || "default";
  }

  /** 把工具记入指定会话的「总是允许」集合 */
  private grantSessionAllow(tool: string, threadId?: string): void {
    const key = this.threadKey(threadId);
    let bucket = this.sessionAllow.get(key);
    if (!bucket) {
      bucket = new Set<string>();
      this.sessionAllow.set(key, bucket);
    }
    bucket.add(tool);
  }

  /**
   * 已放行的工具，供 CLI 展示：传 threadId 时返回该会话的集合副本；
   * 无参时返回所有会话已放行工具的去重并集。
   */
  listSessionAllowed(threadId?: string): string[] {
    if (threadId !== undefined) return [...(this.sessionAllow.get(this.threadKey(threadId)) ?? [])];
    return [...new Set([...this.sessionAllow.values()].flatMap((s) => [...s]))];
  }

  /** 会话删除时回收其「总是允许」记录 */
  clearSessionAllowed(threadId: string): void {
    this.sessionAllow.delete(this.threadKey(threadId));
  }

  /** 会话重命名时把旧会话的放行合并迁移到新会话并删除旧键 */
  renameSessionAllowed(fromThreadId: string, toThreadId: string): void {
    const fromKey = this.threadKey(fromThreadId);
    const toKey = this.threadKey(toThreadId);
    if (fromKey === toKey) return;
    const fromSet = this.sessionAllow.get(fromKey);
    if (!fromSet) return;
    const toSet = this.sessionAllow.get(toKey);
    if (toSet) {
      for (const tool of fromSet) toSet.add(tool);
    } else {
      this.sessionAllow.set(toKey, new Set(fromSet));
    }
    this.sessionAllow.delete(fromKey);
  }

  async check(req: PermissionRequest, ctx: PermissionContext = {}): Promise<PermissionOutcome> {
    const started = Date.now();
    const policy = this.policies[req.tool] ?? "ask";

    // 已经取消的任务不应该再触发任何新动作（包括本该 allow 的工具）
    if (ctx.signal?.aborted) {
      this.audit(req, "deny", "任务已中止", started, ctx);
      return { decision: "deny", reason: "任务已中止，未执行该操作" };
    }

    if (policy === "deny") {
      this.audit(req, "deny", "策略禁止", started, ctx);
      return { decision: "deny", reason: `工具 ${req.tool} 已被策略禁止` };
    }

    if (req.tool === "run_shell") {
      const command = String((req.args as { command?: string })?.command ?? "");
      const screen = screenCommand(command);
      if (!screen.ok) {
        this.audit(req, "deny", `危险命令：${screen.reason}`, started, ctx);
        return { decision: "deny", reason: `命令被安全策略拒绝（${screen.reason}）` };
      }
    }

    if (policy === "allow" || this.sessionAllow.get(this.threadKey(ctx.threadId))?.has(req.tool) === true) {
      this.audit(req, "allow", policy === "allow" ? "策略允许" : "本会话已放行", started, ctx);
      return { decision: "allow" };
    }

    // 没有检查点可挂起的调用点（Router 调度层自己调工具）强制走阻塞审批；
    // 其余情况走主审批钩子（serve 下是 deferred）。
    const handler =
      ctx.approvalMode === "blocking" && this.blockingApproval ? this.blockingApproval : this.approval;
    if (!handler) {
      // 无交互界面（脚本/测试）时按拒绝处理，绝不放行
      this.audit(req, "deny", "无审批通道", started, ctx);
      return { decision: "deny", reason: "当前环境无法弹出审批，已拒绝" };
    }

    const pending = Promise.resolve().then(() => handler(req, ctx));
    const answer = await raceWithAbort(pending, ctx.signal);
    // 审批期间任务被取消：即使审批端稍后点了允许，也按失败关闭处理，绝不执行
    if (answer === "aborted" || ctx.signal?.aborted) {
      this.audit(req, "deny", "审批期间任务已中止", started, ctx);
      return { decision: "deny", reason: "任务已中止，未执行该操作" };
    }
    if (isDeferredApproval(answer)) {
      // 审批被挂起为延迟票据：本次不执行、不写 sessionAllow，把票据 id 交给上层保存检查点
      if (!answer.ticketId) {
        this.audit(req, "deny", "审批期间任务已中止", started, ctx);
        return { decision: "deny", reason: "任务已中止，未执行该操作" };
      }
      this.audit(req, "deny", `已挂起等待用户确认（票据 ${answer.ticketId}）`, started, ctx, {
        deferred: true,
        ticketId: answer.ticketId,
      });
      return { decision: "deny", deferred: { ticketId: answer.ticketId }, reason: "等待用户确认" };
    }
    if (answer === "always") {
      this.grantSessionAllow(req.tool, ctx.threadId);
      this.audit(req, "allow", "用户选择本会话总是允许", started, ctx);
      return { decision: "allow" };
    }
    if (answer === "allow") {
      this.audit(req, "allow", "用户本次允许", started, ctx);
      return { decision: "allow" };
    }
    this.audit(req, "deny", "用户拒绝", started, ctx);
    return { decision: "deny", reason: "用户拒绝执行该操作" };
  }

  /**
   * 恢复已挂起的调用时的权限复核：审批结果从检查点/事件回来，但真正执行前仍必须重过一遍闸门。
   *
   * 绝不只是“凭检查点直接执行”：
   *  - 任务已中止 → 拒绝；
   *  - 策略在这期间被改成 deny → 拒绝（用户放行过也不能越过新策略）；
   *  - run_shell 危险命令黑名单 → 拒绝（即使审批端点了允许）；
   *  - `always` 写入同一 PermissionManager 实例中该会话的 sessionAllow 桶，同会话后续同名工具不再询问；
   *  - `allow` 仅本次生效，不写 sessionAllow；
   *  - `deny` 返回可回灌给模型的原因（用户拒绝 / 审批超时 / 已取消说明由 reason 传入）。
   */
  async checkResolved(
    req: PermissionRequest,
    answer: ApprovalDecision,
    ctx: PermissionContext = {},
    reason?: string,
  ): Promise<PermissionOutcome> {
    const started = Date.now();
    const policy = this.policies[req.tool] ?? "ask";

    if (ctx.signal?.aborted) {
      this.audit(req, "deny", "任务已中止", started, ctx);
      return { decision: "deny", reason: "任务已中止，未执行该操作" };
    }
    if (policy === "deny") {
      this.audit(req, "deny", "策略禁止", started, ctx);
      return { decision: "deny", reason: `工具 ${req.tool} 已被策略禁止` };
    }
    if (req.tool === "run_shell") {
      const command = String((req.args as { command?: string })?.command ?? "");
      const screen = screenCommand(command);
      if (!screen.ok) {
        this.audit(req, "deny", `危险命令：${screen.reason}`, started, ctx);
        return { decision: "deny", reason: `命令被安全策略拒绝（${screen.reason}）` };
      }
    }

    if (isDeferredApproval(answer)) {
      // 恢复路径不接受新的挂起：按失败关闭处理（正常调用链不会走到这里）
      if (!answer.ticketId) {
        this.audit(req, "deny", "审批结果无效", started, ctx);
        return { decision: "deny", reason: "审批结果无效，已拒绝" };
      }
      // 已是 deferred 结果不再二次挂起：本次按 deny 结束，票据保持原样交由上层处理
      this.audit(req, "deny", "审批结果仍为挂起状态，未执行", started, ctx, {
        deferred: true,
        ticketId: answer.ticketId,
      });
      return {
        decision: "deny",
        deferred: { ticketId: answer.ticketId },
        reason: "等待用户确认",
      };
    }
    if (answer === "deny") {
      const why = reason?.trim() || "用户拒绝执行该操作";
      this.audit(req, "deny", why, started, ctx);
      return { decision: "deny", reason: why };
    }
    if (answer === "always") {
      this.grantSessionAllow(req.tool, ctx.threadId);
      this.audit(req, "allow", "用户选择本会话总是允许（恢复审批）", started, ctx);
      return { decision: "allow" };
    }
    if (answer === "allow") {
      this.audit(req, "allow", "用户本次允许（恢复审批）", started, ctx);
      return { decision: "allow" };
    }
    this.audit(req, "deny", "审批结果无效", started, ctx);
    return { decision: "deny", reason: "审批结果无效，已拒绝" };
  }

  private audit(
    req: PermissionRequest,
    decision: Decision,
    reason: string,
    started: number,
    ctx: PermissionContext = {},
    extra?: Record<string, unknown>,
  ): void {
    try {
      const line = JSON.stringify({
        at: new Date().toISOString(),
        tool: req.tool,
        summary: req.summary,
        args: truncateArgs(req.args),
        decision,
        reason,
        ms: Date.now() - started,
        ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
        ...(extra ?? {}),
      });
      fs.appendFileSync(auditPath(), line + "\n", "utf8");
    } catch {
      // 审计失败不能影响主流程
    }
  }
}

/** 等待审批时同时监听中止信号；任务取消后立即按拒绝返回，不再等 5 分钟超时 */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | "aborted"> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve("aborted");
  return new Promise<T | "aborted">((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      resolve("aborted");
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

function truncateArgs(args: unknown): unknown {
  if (args === null || args === undefined) return args;
  if (typeof args === "string") return args.length > 500 ? args.slice(0, 500) + "…" : args;
  try {
    const json = JSON.stringify(args);
    if (json.length <= 500) return args;
    return { _truncated: json.slice(0, 500) + "…" };
  } catch {
    return String(args);
  }
}
