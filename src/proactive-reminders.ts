/**
 * 定时/周期提醒的统一分派：先经过 AttentionGate，再通知本地入口并外推。
 * serve 与 CLI 共用，避免一端绕过免打扰或遗漏外推。
 */

import type { ProactiveButler } from "./proactive.js";

export interface ScheduledReminderDispatch {
  id: string;
  text: string;
  /** 周期提醒为 true：内部降为 normal，单次提醒为 high；仅影响内部 gate。 */
  routine: boolean;
  /** 外推/展示标题（serve 可带 spec 后缀）。 */
  title?: string;
  /**
   * 可选：Outbox 去重键（如提醒的原始触发时刻 `rm.at`，跨重启/重复投递保持稳定）。
   * 缺省按 `sched:<id>:<nowMs>` 生成，保证同一次到点触发只外推一次；仅注入 outbox 时生效。
   */
  dedupeKey?: string;
  now?: Date;
}

export type ScheduledReminderOutcome = "quiet_hours" | "cooldown" | "dispatched";

export function reminderCopy(id: string, routine: boolean): { title: string; tag: string } {
  return {
    title: routine ? "⏰ 周期提醒" : "⏰ 定时提醒",
    tag: `sched:${id}`,
  };
}

/**
 * 放行后执行内部展示（可能抛错，已隔离），并等待外推完成。
 * 外推在夜间由 ProactiveButler 自身严格静默；这里仅负责触发与隔离异常。
 */
export async function dispatchScheduledReminder(
  butler: ProactiveButler,
  input: ScheduledReminderDispatch,
  onAllowed: (now: Date) => void | Promise<void>,
): Promise<ScheduledReminderOutcome> {
  const now = input.now ?? new Date();
  const copy = reminderCopy(input.id, input.routine);
  const title = input.title ?? copy.title;
  const urgency = input.routine ? "normal" : "high";
  const verdict = butler.gate.decide(copy.tag, title, input.text, urgency, now);
  if (!verdict.allowed) return verdict.reason;
  try {
    await onAllowed(now);
  } catch {
    // 某个内部入口失败不影响其它入口与外推
  }
  try {
    const dedupeKey = input.dedupeKey?.trim() || `sched:${input.id}:${now.getTime()}`;
    await butler.dispatchExternal({ title, body: input.text, urgency, dedupeKey }, now);
  } catch {
    // dispatchExternal 已隔离厂商失败；双重保护避免 fire-and-forget 产生 unhandled rejection
  }
  return "dispatched";
}
