import { describe, it, expect, vi, afterEach } from "vitest";
import { parseWhen, describeWait, Scheduler } from "../src/scheduler.js";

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
});
