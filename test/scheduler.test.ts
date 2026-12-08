import { describe, it, expect, vi, afterEach } from "vitest";
import { parseWhen, parseWhenSpec, describeWait, Scheduler } from "../src/scheduler.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("时间解析", () => {
  const now = new Date("2026-12-08T10:00:00");

  it("相对时间", () => {
    expect(parseWhen("10m", now)! - now.getTime()).toBe(600_000);
    expect(parseWhen("2h", now)! - now.getTime()).toBe(7_200_000);
    expect(parseWhen("90秒", now)! - now.getTime()).toBe(90_000);
  });

  it("今天的时刻，未到则今天，已过则明天", () => {
    const fut = new Date(parseWhen("18:30", now)!);
    expect(fut.getDate()).toBe(now.getDate());
    expect(fut.getHours()).toBe(18);

    const past = new Date(parseWhen("09:00", now)!);
    expect(past.getDate()).toBe(now.getDate() + 1);
  });

  it("明天 HH:MM", () => {
    const d = new Date(parseWhen("明天 9:00", now)!);
    expect(d.getDate()).toBe(now.getDate() + 1);
    expect(d.getHours()).toBe(9);
  });

  it("无法识别时返回 null", () => {
    expect(parseWhen("下午茶时间", now)).toBeNull();
    expect(parseWhen("", now)).toBeNull();
  });

  it("每天 HH:MM 解析为重复任务", () => {
    const spec = parseWhenSpec("每天 9:00", now)!;
    expect(spec.daily).toEqual({ hour: 9, minute: 0 });
    // 10:00 已过 9:00，首次触发在明天
    expect(new Date(spec.at).getDate()).toBe(now.getDate() + 1);

    const later = parseWhenSpec("每天 18:00", now)!;
    expect(later.daily).toEqual({ hour: 18, minute: 0 });
    expect(new Date(later.at).getDate()).toBe(now.getDate());
  });

  it("每天不带分钟也能解析，非法时刻返回 null", () => {
    expect(parseWhenSpec("每天 9", now)!.daily).toEqual({ hour: 9, minute: 0 });
    expect(parseWhenSpec("每天 25:00", now)).toBeNull();
  });

  it("剩余时间描述", () => {
    expect(describeWait(30_000)).toBe("30 秒后");
    expect(describeWait(600_000)).toBe("10 分钟后");
    expect(describeWait(3_600_000)).toBe("1 小时后");
  });
});

describe("Scheduler", () => {
  it("到点触发且只触发一次", () => {
    vi.useFakeTimers();
    const s = new Scheduler();
    const fired: string[] = [];
    const r = s.schedule("10s", "喝水", "default", (rm) => fired.push(rm.text));
    expect(r.ok).toBe(true);
    expect(s.list()).toHaveLength(1);

    vi.advanceTimersByTime(9_000);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(2_000);
    expect(fired).toEqual(["喝水"]);
    expect(s.list()).toHaveLength(0);
  });

  it("可取消", () => {
    vi.useFakeTimers();
    const s = new Scheduler();
    const fired: string[] = [];
    const r = s.schedule("10s", "不该响", "default", (rm) => fired.push(rm.text));
    if (!r.ok) throw new Error("排定失败");
    expect(s.cancel(r.reminder.id)).toBe(true);
    vi.advanceTimersByTime(20_000);
    expect(fired).toEqual([]);
  });

  it("拒绝无法识别的时间", () => {
    const s = new Scheduler();
    const r = s.schedule("待会儿", "x", "default", () => {});
    expect(r.ok).toBe(false);
  });

  it("每天重复：触发后自动排下一次，不会从列表消失", () => {
    vi.useFakeTimers();
    const now = new Date("2026-12-08T10:00:00");
    vi.setSystemTime(now);
    const s = new Scheduler();
    const fired: string[] = [];
    const r = s.schedule("每天 10:01", "日报", "default", (rm) => fired.push(rm.text), now);
    if (!r.ok) throw new Error(r.error);
    expect(r.reminder.daily).toEqual({ hour: 10, minute: 1 });

    vi.advanceTimersByTime(60_000);
    expect(fired).toEqual(["日报"]);
    const list = s.list();
    expect(list).toHaveLength(1);
    // 下一次在前一天后一天的同一点
    expect(new Date(list[0].at).getDate()).toBe(now.getDate() + 1);

    vi.advanceTimersByTime(24 * 3600_000);
    expect(fired).toEqual(["日报", "日报"]);
  });

  it("可按序号取消", () => {
    const s = new Scheduler();
    s.schedule("10s", "first", "default", () => {});
    s.schedule("20s", "second", "default", () => {});
    const removed = s.cancelByIndex(1);
    expect(removed?.text).toBe("first");
    expect(s.list().map((r) => r.text)).toEqual(["second"]);
    expect(s.cancelByIndex(9)).toBeNull();
  });
});
