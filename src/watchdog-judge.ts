/**
 * 模型化监督：判「有没有实质进展」，而不是数秒表
 *
 * 阈值型监工只有两个动作：等够久就提醒、等更久就杀。它看不出两件完全
 * 不同的事：一个任务在反复重试同一条失败命令（在动，但没进展），
 * 另一个在等一个真的要跑十分钟的构建（也是「没动」，但完全正常）。
 *
 * 这里给监督者一个独立会话和一套工具，让它自己去取证：看任务到底做了
 * 什么、产物在不在、是不是在等一个后台作业。然后只回答三种结论：
 *   continue —— 在推进，别管
 *   steer    —— 方向偏了，给一句具体纠正（立即注入到下一步）
 *   abort    —— 确实卡死，停掉
 *
 * 硬阈值仍然是兜底：模型不可用、判不出来、或有任务久到离谱，仍按老规则处理。
 */

import { runAgent } from "./agent.js";
import type { LLM } from "./llm.js";
import { PermissionManager } from "./permissions.js";
import { ToolRegistry, type ToolContext } from "./tools.js";
import type { JobInfo } from "./jobs.js";
import type { Task } from "./types.js";
import { renderTrace, type TraceEntry } from "./trace.js";

export type WatchdogVerdictKind = "continue" | "steer" | "abort";

export interface WatchdogVerdict {
  verdict: WatchdogVerdictKind;
  /** 一句话理由，进日志与 CLI 提示 */
  reason: string;
  /** verdict=steer 时必填：要注入给 Worker 的具体纠正 */
  note?: string;
}

export interface WatchdogReviewContext {
  task: Task;
  idleMs: number;
  elapsedMs: number;
  trace: TraceEntry[];
  jobs: JobInfo[];
  /** 程序层粗判：最近动作高度重复 */
  repetitive: boolean;
}

export type WatchdogJudge = (ctx: WatchdogReviewContext) => Promise<WatchdogVerdict>;

export interface ModelJudgeOptions {
  llm: LLM;
  registry?: ToolRegistry;
  /**
   * 基础权限器：只取其策略表派生判官专用副本，绝不直接使用原实例——
   * 原实例的审批钩子在 CLI 会弹终端交互框、在 serve 会触发 approvals.defer()
   * 抛 DeferredToolCallError，两者都会打断取证复审或打扰用户。
   */
  permissions?: PermissionManager;
  toolContext?: ToolContext;
  /** 取证最多几步（默认 4）；监督者不该比被监督者还费钱 */
  maxSteps?: number;
}

const JUDGE_PROMPT = `你是一个任务监督者。有一个 Agent 任务跑了很久没有新动作，你要判断它是在正常推进、方向偏了、还是真的卡死。

判断依据只能是事实，不要猜测：
1. 看「最近动作」——它调了什么工具、拿到什么、有没有失败循环。
2. 必要时自己用工具核实：产物文件是否真的存在、内容是否在变、后台作业是否还在跑。
3. 区分三种「慢」：
   - 在等一个真的需要很久的命令/构建 → continue；
   - 动作重复、报错反复、方向明显偏离目标 → steer（给一句具体纠正）；
   - 长时间没有任何动作、也没有在跑的作业、产物没变化 → abort。

纪律：
- 不要因为「你觉得还能更好」就 steer，只有当它确实偏离目标或卡在死循环时才纠正。
- steer 的 note 要能直接执行，例如「改用 rg 而不是 grep -r」，不要写「请更仔细一点」。
- 只输出一行 JSON，不要解释、不要代码块：
  {"verdict":"continue|steer|abort","reason":"一句话理由","note":"verdict 为 steer 时必填"}`;

/** 从模型输出里抠出最后一个 JSON 对象（模型常带解释或代码块） */
export function parseVerdict(text: string): WatchdogVerdict | null {
  const cleaned = text.replace(/```json/gi, "```").replace(/```/g, "");
  const matches = [...cleaned.matchAll(/\{[\s\S]*?\}/g)];
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      const raw = JSON.parse(matches[i][0]) as Partial<WatchdogVerdict>;
      const verdict = raw.verdict;
      if (verdict !== "continue" && verdict !== "steer" && verdict !== "abort") continue;
      const reason = typeof raw.reason === "string" ? raw.reason : "";
      const note = typeof raw.note === "string" ? raw.note.trim() : "";
      if (verdict === "steer" && !note) continue; // steer 没给具体动作等于没纠
      return { verdict, reason: reason || "（模型未给理由）", note: note || undefined };
    } catch {
      // 继续找更早的 JSON
    }
  }
  return null;
}

export function renderReviewContext(ctx: WatchdogReviewContext, clip = 1600): string {
  const { task } = ctx;
  const jobs = ctx.jobs.length
    ? ctx.jobs
        .map((j) => `- ${j.id} ${j.status} 退出码=${j.code ?? "-"} ${j.command.slice(0, 80)}`)
        .join("\n")
    : "（没有后台作业）";
  const result = task.result ? task.result.slice(0, clip) : "（还没有产出）";
  return [
    `任务：${task.goal}`,
    `会话：${task.threadId}  状态：${task.status}  已跑 ${Math.round(ctx.elapsedMs / 1000)}s`,
    `距上次动作：${Math.round(ctx.idleMs / 1000)}s${ctx.repetitive ? "（最近动作高度重复）" : ""}`,
    `当前产出：${result}`,
    `后台作业：\n${jobs}`,
    `最近动作：\n${renderTrace(ctx.trace)}`,
  ].join("\n\n");
}

/** 造一个模型判官；取证用与 Worker 相同的工具，只是多一层「只判三种结论」的约束 */
export function createModelJudge(opts: ModelJudgeOptions): WatchdogJudge {
  return async (ctx) => {
    // 监督者不写文件、不改东西，只允许取证类工具
    const allowed = new Set(["read_file", "list_dir", "run_shell"]);
    const source = opts.registry ?? new ToolRegistry();
    const registry = new ToolRegistry(source.list().filter((t) => allowed.has(t.name)));
    // 判官专用无交互权限器：完整继承用户的 deny/allow 策略表（screenCommand
    // 危险命令黑名单照常生效），但任何 ask 级工具立即静默拒绝——绝不产生
    // ApprovalTicket、绝不抛 DeferredToolCallError、绝不打断终端用户。
    const permissions = opts.permissions
      ? new PermissionManager(opts.permissions.getPolicies(), async () => "deny")
      : // 未传权限器的嵌入调用（测试/自担风险）：保留宽松允许兜底
        new PermissionManager({}, async () => "allow");

    const answer = await runAgent(
      `${JUDGE_PROMPT}\n\n===== 待判断的任务 =====\n${renderReviewContext(ctx)}`,
      {
        llm: opts.llm,
        registry,
        permissions,
        toolContext: opts.toolContext ?? { workspace: process.cwd(), commandTimeoutMs: 30_000 },
        maxSteps: opts.maxSteps ?? 4,
      },
      // 故意不传 jobs：判官取证要同步拿结果，不能在后台挂着等
    );
    const verdict = parseVerdict(answer);
    if (!verdict) {
      // 判不出来就不动：宁可回到阈值兜底，也不要凭一句猜疑杀任务
      return { verdict: "continue", reason: "监督者未给出可解析结论，按无异常处理" };
    }
    return verdict;
  };
}
