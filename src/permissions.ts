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
}

/** 由 CLI/UI 实现：弹出一次审批交互 */
export type ApprovalHandler = (
  req: PermissionRequest,
  ctx?: PermissionContext,
) => Promise<Decision | "always">;

export interface PermissionOutcome {
  decision: Decision;
  /** 拒绝原因（回灌给模型） */
  reason?: string;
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
  /** 本会话内「总是允许」的工具集合，不落盘 */
  private sessionAllow = new Set<string>();
  private approval?: ApprovalHandler;

  constructor(policies: Record<string, PermissionAction>, approval?: ApprovalHandler) {
    this.policies = policies;
    this.approval = approval;
  }

  setApprovalHandler(handler: ApprovalHandler | undefined): void {
    this.approval = handler;
  }

  setPolicy(tool: string, action: PermissionAction): void {
    this.policies[tool] = action;
  }

  /** 本会话已放行的工具，供 CLI 展示 */
  listSessionAllowed(): string[] {
    return [...this.sessionAllow];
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

    if (policy === "allow" || this.sessionAllow.has(req.tool)) {
      this.audit(req, "allow", policy === "allow" ? "策略允许" : "本会话已放行", started, ctx);
      return { decision: "allow" };
    }

    if (!this.approval) {
      // 无交互界面（脚本/测试）时按拒绝处理，绝不放行
      this.audit(req, "deny", "无审批通道", started, ctx);
      return { decision: "deny", reason: "当前环境无法弹出审批，已拒绝" };
    }

    const pending = Promise.resolve().then(() => this.approval!(req, ctx));
    const answer = await raceWithAbort(pending, ctx.signal);
    // 审批期间任务被取消：即使审批端稍后点了允许，也按失败关闭处理，绝不执行
    if (answer === "aborted" || ctx.signal?.aborted) {
      this.audit(req, "deny", "审批期间任务已中止", started, ctx);
      return { decision: "deny", reason: "任务已中止，未执行该操作" };
    }
    if (answer === "always") {
      this.sessionAllow.add(req.tool);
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

  private audit(
    req: PermissionRequest,
    decision: Decision,
    reason: string,
    started: number,
    ctx: PermissionContext = {},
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
