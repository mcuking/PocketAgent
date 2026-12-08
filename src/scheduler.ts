/**
 * 定时触发 —— 「主动性」的入口之一
 *
 * Super-agent 不该只在被 @ 时才动。最小可用形态是：用户交代一件到点要做的事
 * （提醒、巡检、催办），系统自己盯着时钟，到点主动发声。
 *
 * 时间表达能力刻意保持克制，避免把这里做成 cron 解析器：
 *   `10m` `2h` `90s`      相对时间
 *   `HH:MM`               今天该时刻，已过则顺延到明天
 *   `明天 HH:MM`           明天该时刻
 *   `每天 HH:MM`           每天该时刻，触发后自动排下一次
 */

export interface Reminder {
  id: string;
  /** 下次触发时间戳 */
  at: number;
  text: string;
  /** 归属会话，到点时回到对应会话 */
  threadId: string;
  /** 每天重复时记录 HH:MM，一次性提醒为 undefined */
  daily?: { hour: number; minute: number };
  timer: ReturnType<typeof setTimeout>;
}

/** 解析结果：一次性时刻 or 每天重复 */
export interface WhenParsed {
  /** 首次触发时间戳 */
  at: number;
  /** 每天重复的时钟点 */
  daily?: { hour: number; minute: number };
}

/** 计算“下一个 HH:MM” （今天已过则明天） */
function nextDaily(hour: number, minute: number, now: Date): number {
  const d = new Date(now);
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export function parseWhenSpec(input: string, now = new Date()): WhenParsed | null {
  const text = input.trim();

  // 每天 HH:MM / 每天 HH点 / 每天 HH:MM（也接受 天天的口头写法）
  const daily = text.match(/^(?:每天|天天|每日)\s*(\d{1,2})(?:[:：](\d{2}))?$/);
  if (daily) {
    const hour = Number(daily[1]);
    const minute = daily[2] ? Number(daily[2]) : 0;
    if (hour > 23 || minute > 59) return null;
    return { at: nextDaily(hour, minute, now), daily: { hour, minute } };
  }

  // “每天 9:00”后面还可能跟“开始”，宽容一点
  const dailyLoose = text.match(/^(?:每天|天天|每日)\s*(\d{1,2})(?:[:：](\d{2}))?\s*开始$/);
  if (dailyLoose) {
    const hour = Number(dailyLoose[1]);
    const minute = dailyLoose[2] ? Number(dailyLoose[2]) : 0;
    if (hour > 23 || minute > 59) return null;
    return { at: nextDaily(hour, minute, now), daily: { hour, minute } };
  }

  // 相对时间：90s / 10m / 2h，兼容中文单位
  const rel = text.match(/^(\d+)\s*(s|sec|秒|m|min|分钟|分|h|hour|小时|时)$/i);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const factor = /^(s|sec|秒)$/.test(unit)
      ? 1000
      : /^(h|hour|小时|时)$/.test(unit)
        ? 3600_000
        : 60_000;
    return { at: now.getTime() + n * factor };
  }

  // 明天 HH:MM
  const tomorrow = text.match(/^明天\s*(\d{1,2})[:：](\d{2})$/);
  if (tomorrow) {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(Number(tomorrow[1]), Number(tomorrow[2]), 0, 0);
    return { at: d.getTime() };
  }

  // 今天 HH:MM，已过则顺延
  const today = text.match(/^(\d{1,2})[:：](\d{2})$/);
  if (today) {
    const hour = Number(today[1]);
    const minute = Number(today[2]);
    if (hour > 23 || minute > 59) return null;
    return { at: nextDaily(hour, minute, now) };
  }

  return null;
}

/** 只要首次触发时刻的简化接口（一次性提醒的判断用） */
export function parseWhen(input: string, now = new Date()): number | null {
  return parseWhenSpec(input, now)?.at ?? null;
}

/** 剩余时间的自然语言描述，用于回执 */
export function describeWait(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒后`;
  if (ms < 3600_000) return `${Math.round(ms / 60_000)} 分钟后`;
  const h = Math.floor(ms / 3600_000);
  const m = Math.round((ms % 3600_000) / 60_000);
  return m ? `${h} 小时 ${m} 分钟后` : `${h} 小时后`;
}

export class Scheduler {
  private items = new Map<string, Reminder>();
  private seq = 0;

  /** 注册一个到点任务；返回回执信息 */
  schedule(
    when: string,
    text: string,
    threadId: string,
    fire: (r: Reminder) => void,
    now = new Date(),
  ): { ok: true; reminder: Reminder; waitMs: number } | { ok: false; error: string } {
    const parsed = parseWhenSpec(when, now);
    if (parsed === null) {
      return {
        ok: false,
        error: `无法识别的时间：${when}（支持 10m / 2h / 13:30 / 明天 9:00 / 每天 9:00）`,
      };
    }
    const delay = parsed.at - now.getTime();
    if (delay <= 0) return { ok: false, error: "时间已经过去了" };

    const id = `rm_${++this.seq}_${parsed.at}`;
    const arm = (at: number, waitMs: number): ReturnType<typeof setTimeout> => {
      const timer = setTimeout(() => {
        const current = this.items.get(id);
        // 每天重复：触发后立刻排下一次，再通知
        if (current?.daily) {
          const next = nextDaily(current.daily.hour, current.daily.minute, new Date());
          current.at = next;
          arm(next, next - Date.now());
          fire({ ...current });
          return;
        }
        this.items.delete(id);
        fire({ id, at, text, threadId, timer });
      }, waitMs);
      // 不让待办定时器拖住进程退出
      timer.unref?.();
      const item = this.items.get(id);
      if (item) item.timer = timer;
      return timer;
    };

    const timer = arm(parsed.at, delay);
    const reminder: Reminder = {
      id,
      at: parsed.at,
      text,
      threadId,
      daily: parsed.daily,
      timer,
    };
    this.items.set(id, reminder);
    return { ok: true, reminder, waitMs: delay };
  }

  cancel(id: string): boolean {
    const item = this.items.get(id);
    if (!item) return false;
    clearTimeout(item.timer);
    this.items.delete(id);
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

  clear(): void {
    for (const item of this.items.values()) clearTimeout(item.timer);
    this.items.clear();
  }
}
