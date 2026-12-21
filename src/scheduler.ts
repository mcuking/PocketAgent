/**
 * 持久化日程与定时触发器（Scheduler）—— P4 & P10
 *
 * 能力覆盖：
 *  1. 自然时间与周期表达：
 *     - 相对时间：`30s` / `10m` / `2h` / `3d`
 *     - 指定时刻：`13:30` / `明天 9:00` / `后天 14:00` / `2026-12-25 09:30` / `下周三 15:00`
 *     - 周期规则：`每天 9:00` / `工作日 9:00` / `每周五 16:30` / `每月 15号 10:00`
 *     - 标准 5 段 Cron：`30 16 * * 5`、`0 9 * * 1-5`、`0/30 9-18 * * 1-5`
 *  2. 原子落盘与离线恢复（可选 `storePath`）：
 *     - 每次增删或触发推进都原子写回 `schedules.json`，进程重启不丢提醒；
 *     - 离线期间错过的提醒，重启 `recover()` 时汇总返回补报，周期任务自动顺延到下一未来时刻；
 *  3. 超长延时安全分片：超过 20 天的提醒分段 `setTimeout`，避开 Node 32 位整数（24.8 天）溢出立即误触的坑。
 */

import fs from "node:fs";
import path from "node:path";

export type RecurrenceRule =
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "workdays"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; hour: number; minute: number } // 0=周日, 1..6=周一..周六
  | { kind: "monthly"; day: number; hour: number; minute: number }
  | { kind: "cron"; expr: string };

export interface Reminder {
  id: string;
  /** 下次触发时间戳（ms） */
  at: number;
  /** 原始时间规格（便于展示） */
  spec: string;
  text: string;
  /** 归属会话，到点时回到对应会话 */
  threadId: string;
  /** 兼容旧字段：每天重复时记录 HH:MM */
  daily?: { hour: number; minute: number };
  /** 通用周期规则；一次性提醒为 undefined */
  rule?: RecurrenceRule;
  createdAt: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface PersistedReminder {
  id: string;
  at: number;
  spec: string;
  text: string;
  threadId: string;
  rule?: RecurrenceRule;
  createdAt: number;
}

export interface MissedReminder {
  id: string;
  text: string;
  spec: string;
  threadId: string;
  scheduledAt: number;
  recurring: boolean;
}

/** 解析结果：首次触发时刻 + 可选周期规则 */
export interface WhenParsed {
  at: number;
  daily?: { hour: number; minute: number };
  rule?: RecurrenceRule;
}

/** Node setTimeout 超过 2^31-1 ms（约 24.8 天）会溢出成 1ms 立刻触发，这里卡在 20 天分段等待 */
const MAX_SAFE_TIMEOUT_MS = 20 * 24 * 3600_000;

const WEEKDAY_MAP: Record<string, number> = {
  日: 0,
  天: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
};

function validClock(hour: number, minute: number): boolean {
  return Number.isInteger(hour) && Number.isInteger(minute) && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

function nextDaily(hour: number, minute: number, after: Date): number {
  const d = new Date(after);
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= after.getTime()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function nextWorkday(hour: number, minute: number, after: Date): number {
  const d = new Date(after);
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= after.getTime()) d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6) {
    d.setDate(d.getDate() + 1);
  }
  return d.getTime();
}

function nextWeekly(weekday: number, hour: number, minute: number, after: Date): number {
  const d = new Date(after);
  d.setHours(hour, minute, 0, 0);
  const diff = (weekday - d.getDay() + 7) % 7;
  d.setDate(d.getDate() + diff);
  if (d.getTime() <= after.getTime()) d.setDate(d.getDate() + 7);
  return d.getTime();
}

function nextMonthly(day: number, hour: number, minute: number, after: Date): number {
  const clampSet = (year: number, month: number): Date => {
    const maxDay = new Date(year, month + 1, 0).getDate();
    return new Date(year, month, Math.min(day, maxDay), hour, minute, 0, 0);
  };
  let candidate = clampSet(after.getFullYear(), after.getMonth());
  if (candidate.getTime() <= after.getTime()) {
    candidate = clampSet(after.getFullYear(), after.getMonth() + 1);
  }
  return candidate.getTime();
}

// ============================================================================
// 轻量 5 段 Cron 解析器（分 时 日 月 周）
// ============================================================================

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const set = new Set<number>();
  for (const part of field.split(",")) {
    const stepParts = part.trim().split("/");
    if (stepParts.length > 2) return null;
    const step = stepParts[1] !== undefined ? Number(stepParts[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) return null;

    const rangePart = stepParts[0];
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-").map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) return null;
        start = a;
        end = b;
      } else {
        const single = Number(rangePart);
        if (!Number.isInteger(single)) return null;
        start = single;
        end = stepParts[1] !== undefined ? max : single;
      }
    }
    if (start < min || end > max) return null;
    for (let v = start; v <= end; v += step) {
      set.add(max === 7 && v === 7 ? 0 : v);
    }
  }
  return set.size > 0 ? set : null;
}

export function nextCronOccurrence(expr: string, after: Date): number | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const mins = parseCronField(parts[0], 0, 59);
  const hours = parseCronField(parts[1], 0, 23);
  const doms = parseCronField(parts[2], 1, 31);
  const months = parseCronField(parts[3], 1, 12);
  const dows = parseCronField(parts[4], 0, 7);
  if (!mins || !hours || !doms || !months || !dows) return null;

  const d = new Date(after.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);

  // 最多向前搜索 366 天（527,040 分钟），但按月/日/时跳步，微秒级完成
  const limit = after.getTime() + 366 * 86_400_000;
  while (d.getTime() <= limit) {
    if (!months.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!doms.has(d.getDate()) || !dows.has(d.getDay())) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!mins.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d.getTime();
  }
  return null;
}

/** 计算某个周期规则在 `after` 之后的下一次触发时刻 */
export function nextRuleOccurrence(rule: RecurrenceRule, after = new Date()): number | null {
  switch (rule.kind) {
    case "daily":
      return nextDaily(rule.hour, rule.minute, after);
    case "workdays":
      return nextWorkday(rule.hour, rule.minute, after);
    case "weekly":
      return nextWeekly(rule.weekday, rule.hour, rule.minute, after);
    case "monthly":
      return nextMonthly(rule.day, rule.hour, rule.minute, after);
    case "cron":
      return nextCronOccurrence(rule.expr, after);
  }
}

export function parseWhenSpec(input: string, now = new Date()): WhenParsed | null {
  const text = input.trim();
  if (!text) return null;

  // 1. 每天 HH:MM
  const daily = text.match(/^(?:每天|天天|每日)\s*(\d{1,2})(?:[:：点](\d{1,2})?)?(?:\s*开始)?$/);
  if (daily) {
    const hour = Number(daily[1]);
    const minute = daily[2] ? Number(daily[2]) : 0;
    if (!validClock(hour, minute)) return null;
    const rule: RecurrenceRule = { kind: "daily", hour, minute };
    return { at: nextDaily(hour, minute, now), daily: { hour, minute }, rule };
  }

  // 2. 工作日 HH:MM
  const workdays = text.match(/^(?:每个?工作日|工作日)\s*(\d{1,2})(?:[:：点](\d{1,2})?)?$/);
  if (workdays) {
    const hour = Number(workdays[1]);
    const minute = workdays[2] ? Number(workdays[2]) : 0;
    if (!validClock(hour, minute)) return null;
    const rule: RecurrenceRule = { kind: "workdays", hour, minute };
    return { at: nextWorkday(hour, minute, now), rule };
  }

  // 3. 每周X HH:MM
  const weekly = text.match(/^每(?:周|星期|礼拜)([一二三四五六日天])\s*(\d{1,2})(?:[:：点](\d{1,2})?)?$/);
  if (weekly) {
    const weekday = WEEKDAY_MAP[weekly[1]];
    const hour = Number(weekly[2]);
    const minute = weekly[3] ? Number(weekly[3]) : 0;
    if (weekday === undefined || !validClock(hour, minute)) return null;
    const rule: RecurrenceRule = { kind: "weekly", weekday, hour, minute };
    return { at: nextWeekly(weekday, hour, minute, now), rule };
  }

  // 4. 每月 D号/日 HH:MM
  const monthly = text.match(/^每月\s*(\d{1,2})\s*[号日]\s*(\d{1,2})(?:[:：点](\d{1,2})?)?$/);
  if (monthly) {
    const day = Number(monthly[1]);
    const hour = Number(monthly[2]);
    const minute = monthly[3] ? Number(monthly[3]) : 0;
    if (day < 1 || day > 31 || !validClock(hour, minute)) return null;
    const rule: RecurrenceRule = { kind: "monthly", day, hour, minute };
    return { at: nextMonthly(day, hour, minute, now), rule };
  }

  // 5. 相对时间：90s / 10m / 2h / 3d
  const rel = text.match(/^(\d+)\s*(s|sec|秒|m|min|分钟|分|h|hour|小时|时|d|day|天)$/i);
  if (rel) {
    const n = Number(rel[1]);
    if (n <= 0) return null;
    const unit = rel[2].toLowerCase();
    const factor = /^(s|sec|秒)$/.test(unit)
      ? 1000
      : /^(h|hour|小时|时)$/.test(unit)
        ? 3600_000
        : /^(d|day|天)$/.test(unit)
          ? 86_400_000
          : 60_000;
    return { at: now.getTime() + n * factor };
  }

  // 6. 明天 / 后天 HH:MM
  const relDay = text.match(/^(明天|后天)\s*(\d{1,2})[:：](\d{2})$/);
  if (relDay) {
    const hour = Number(relDay[2]);
    const minute = Number(relDay[3]);
    if (!validClock(hour, minute)) return null;
    const d = new Date(now);
    d.setDate(d.getDate() + (relDay[1] === "后天" ? 2 : 1));
    d.setHours(hour, minute, 0, 0);
    return { at: d.getTime() };
  }

  // 7. 本周X / 周X / 下周X HH:MM（一次性）
  const oneWeekday = text.match(/^(下)?(?:本周|周|星期|礼拜)([一二三四五六日天])\s*(\d{1,2})(?:[:：点](\d{1,2})?)?$/);
  if (oneWeekday) {
    const isNextWeek = Boolean(oneWeekday[1]);
    const weekday = WEEKDAY_MAP[oneWeekday[2]];
    const hour = Number(oneWeekday[3]);
    const minute = oneWeekday[4] ? Number(oneWeekday[4]) : 0;
    if (weekday === undefined || !validClock(hour, minute)) return null;
    if (!isNextWeek) {
      return { at: nextWeekly(weekday, hour, minute, now) };
    }
    const d = new Date(now);
    const daysToMonday = ((8 - (d.getDay() || 7)) % 7) || 7;
    const offsetInNextWeek = weekday === 0 ? 6 : weekday - 1;
    d.setDate(d.getDate() + daysToMonday + offsetInNextWeek);
    d.setHours(hour, minute, 0, 0);
    return { at: d.getTime() };
  }

  // 8. 绝对日期 YYYY-MM-DD HH:MM
  const absDate = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2})[:：](\d{2})$/);
  if (absDate) {
    const [, y, mo, da, h, mi] = absDate.map(Number);
    if (!validClock(h, mi) || mo < 1 || mo > 12 || da < 1 || da > 31) return null;
    const d = new Date(y, mo - 1, da, h, mi, 0, 0);
    return { at: d.getTime() };
  }

  // 9. 今天 HH:MM（已过则顺延到明天）
  const today = text.match(/^(?:今天\s*)?(\d{1,2})[:：](\d{2})$/);
  if (today) {
    const hour = Number(today[1]);
    const minute = Number(today[2]);
    if (!validClock(hour, minute)) return null;
    return { at: nextDaily(hour, minute, now) };
  }

  // 10. 标准 5 段 Cron（支持可选前缀 `cron:`）
  const cronRaw = text.replace(/^cron:\s*/i, "");
  if (cronRaw.split(/\s+/).length === 5) {
    const next = nextCronOccurrence(cronRaw, now);
    if (next !== null) {
      return { at: next, rule: { kind: "cron", expr: cronRaw } };
    }
  }

  return null;
}

/** 只要首次触发时刻的简化接口 */
export function parseWhen(input: string, now = new Date()): number | null {
  return parseWhenSpec(input, now)?.at ?? null;
}

/** 剩余时间的自然语言描述，用于回执 */
export function describeWait(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒后`;
  if (ms < 3600_000) return `${Math.round(ms / 60_000)} 分钟后`;
  if (ms < 86_400_000) {
    const h = Math.floor(ms / 3600_000);
    const m = Math.round((ms % 3600_000) / 60_000);
    return m ? `${h} 小时 ${m} 分钟后` : `${h} 小时后`;
  }
  const d = Math.floor(ms / 86_400_000);
  const h = Math.round((ms % 86_400_000) / 3600_000);
  return h ? `${d} 天 ${h} 小时后` : `${d} 天后`;
}

export interface SchedulerOptions {
  /** 持久化 JSON 路径（如 `~/.pocketagent/schedules.json`）；省略则仅存内存 */
  storePath?: string;
  /** 默认触发回调（模型通过工具创建提醒、以及重启恢复周期任务时调用） */
  onFire?: (r: Reminder) => void;
}

export class Scheduler {
  private items = new Map<string, Reminder>();
  private seq = 0;
  private readonly storePath?: string;
  private defaultFire?: (r: Reminder) => void;

  constructor(opts: SchedulerOptions = {}) {
    this.storePath = opts.storePath;
    this.defaultFire = opts.onFire;
  }

  setDefaultFire(fn: (r: Reminder) => void): void {
    this.defaultFire = fn;
  }

  /**
   * 从磁盘恢复上次保存的提醒列表。
   * - 离线期间已错过的提醒收集到返回值 `missed` 中（调用方据此向用户补报，绝不静默吞掉）；
   * - 周期任务自动推进到下一个未来时刻并重新挂上定时器。
   */
  recover(now = new Date()): MissedReminder[] {
    if (!this.storePath || !fs.existsSync(this.storePath)) return [];
    let saved: PersistedReminder[] = [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8"));
      if (Array.isArray(raw)) saved = raw as PersistedReminder[];
    } catch {
      return [];
    }

    const missed: MissedReminder[] = [];
    const nowMs = now.getTime();

    for (const p of saved) {
      if (!p || typeof p.id !== "string" || typeof p.text !== "string") continue;
      if (p.at <= nowMs) {
        missed.push({
          id: p.id,
          text: p.text,
          spec: p.spec || "",
          threadId: p.threadId || "default",
          scheduledAt: p.at,
          recurring: Boolean(p.rule),
        });
        if (!p.rule) continue;
        const nextAt = nextRuleOccurrence(p.rule, now);
        if (!nextAt) continue;
        this.mountReminder({ ...p, at: nextAt }, undefined, now);
      } else {
        this.mountReminder(p, undefined, now);
      }
    }

    this.saveToDisk();
    return missed;
  }

  /** 注册一个到点任务；返回回执信息 */
  schedule(
    when: string,
    text: string,
    threadId = "default",
    fire?: (r: Reminder) => void,
    now = new Date(),
  ): { ok: true; reminder: Reminder; waitMs: number } | { ok: false; error: string } {
    const parsed = parseWhenSpec(when, now);
    if (parsed === null) {
      return {
        ok: false,
        error:
          `无法识别的时间：${when}（支持 10m / 2h / 13:30 / 明天 9:00 / 下周三 15:00 / ` +
          `每天 9:00 / 工作日 9:00 / 每周五 16:30 / 每月 15号 10:00 / 5 段 Cron）`,
      };
    }
    const delay = parsed.at - now.getTime();
    if (delay <= 0) return { ok: false, error: "时间已经过去了" };

    const id = `rm_${++this.seq}_${parsed.at}`;
    const reminder = this.mountReminder(
      {
        id,
        at: parsed.at,
        spec: when.trim(),
        text: text.trim(),
        threadId,
        rule: parsed.rule,
        createdAt: now.getTime(),
      },
      fire,
      now,
    );
    this.saveToDisk();
    return { ok: true, reminder, waitMs: delay };
  }

  private mountReminder(
    p: PersistedReminder,
    customFire: ((r: Reminder) => void) | undefined,
    now: Date,
  ): Reminder {
    const invokeFire = (r: Reminder) => {
      if (customFire) customFire(r);
      else this.defaultFire?.(r);
    };

    const arm = (targetAt: number, baseNowMs: number): ReturnType<typeof setTimeout> => {
      const remaining = Math.max(1, targetAt - baseNowMs);
      const chunk = Math.min(remaining, MAX_SAFE_TIMEOUT_MS);
      const timer = setTimeout(() => {
        const current = this.items.get(p.id);
        if (!current) return;
        const realNow = Date.now();
        // 超长周期任务还没到目标时刻：继续下一段等待
        if (targetAt - realNow > 1000 && chunk === MAX_SAFE_TIMEOUT_MS) {
          current.timer = arm(targetAt, realNow);
          return;
        }
        if (current.rule) {
          const next = nextRuleOccurrence(current.rule, new Date(Math.max(realNow, targetAt)));
          if (next) {
            current.at = next;
            current.timer = arm(next, realNow);
            this.saveToDisk();
            invokeFire({ ...current });
            return;
          }
        }
        this.items.delete(p.id);
        this.saveToDisk();
        invokeFire({ ...current });
      }, chunk);
      timer.unref?.();
      return timer;
    };

    const daily = p.rule?.kind === "daily" ? { hour: p.rule.hour, minute: p.rule.minute } : undefined;
    const reminder: Reminder = {
      id: p.id,
      at: p.at,
      spec: p.spec,
      text: p.text,
      threadId: p.threadId,
      daily,
      rule: p.rule,
      createdAt: p.createdAt,
      timer: arm(p.at, now.getTime()),
    };
    this.items.set(p.id, reminder);
    return reminder;
  }

  private saveToDisk(): void {
    if (!this.storePath) return;
    try {
      fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
      const list: PersistedReminder[] = this.list().map((r) => ({
        id: r.id,
        at: r.at,
        spec: r.spec,
        text: r.text,
        threadId: r.threadId,
        rule: r.rule,
        createdAt: r.createdAt,
      }));
      const tmp = `${this.storePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, this.storePath);
    } catch {
      // 落盘异常不阻塞内存定时器
    }
  }

  cancel(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    clearTimeout(item.timer);
    this.items.delete(id);
    this.saveToDisk();
    return true;
  }

  /** 支持按序号前缀取消：/unremind 2 */
  cancelByIndex(index: number): Reminder | null {
    const sorted = this.list();
    const target = sorted[index - 1];
    if (!target) return null;
    this.cancel(target.id);
    return target;
  }

  list(): Reminder[] {
    return [...this.items.values()].sort((a, b) => a.at - b.at);
  }

  /** 仅清理内存中的定时器句柄（进程退出时调用，不清空磁盘上的持久化提醒！） */
  stopTimers(): void {
    for (const item of this.items.values()) clearTimeout(item.timer);
    this.items.clear();
  }

  /** 清空全部提醒（含持久化文件） */
  clear(): void {
    this.stopTimers();
    this.saveToDisk();
  }
}
