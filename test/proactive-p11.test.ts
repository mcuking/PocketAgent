import { afterEach, describe, expect, it } from "vitest";
import {
  AttentionGate,
  InMemoryWorking,
  PersonalMemoryStore,
  PersonalTodoStore,
  ProactiveButler,
  ReActWorker,
  Router,
  Scheduler,
  isInQuietHours,
  startServer,
  type ProactiveNotification,
} from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("P11 AttentionGate 免打扰时段与限频冷却", () => {
  it("准确判断跨零点与同日免打扰区间，深夜非紧急事件入收件箱，critical 紧急放行", () => {
    const night = new Date("2026-12-21T23:30:00");
    const dawn = new Date("2026-12-22T02:15:00");
    const day = new Date("2026-12-22T10:00:00");

    expect(isInQuietHours(night, { start: "23:00", end: "08:00" })).toBe(true);
    expect(isInQuietHours(dawn, { start: "23:00", end: "08:00" })).toBe(true);
    expect(isInQuietHours(day, { start: "23:00", end: "08:00" })).toBe(false);
    expect(isInQuietHours(new Date("2026-12-22T13:00:00"), { start: "12:30", end: "14:00" })).toBe(true);

    const gate = new AttentionGate({
      quietHours: { start: "23:00", end: "08:00" },
      cooldownMs: 60_000,
    });

    const quietRes = gate.decide("goal:1", "目标提醒", "进度 40%", "normal", dawn);
    expect(quietRes).toEqual({ allowed: false, reason: "quiet_hours" });
    expect(gate.listDeferred()).toHaveLength(1);

    const critRes = gate.decide("sys:alert", "紧急告警", "磁盘已满", "critical", dawn);
    expect(critRes.allowed).toBe(true);

    // 白天同源连续触发受冷却窗口限制
    expect(gate.decide("watch:file", "文件改动", "a.ts", "normal", day).allowed).toBe(true);
    expect(
      gate.decide("watch:file", "文件改动", "a.ts", "normal", new Date(day.getTime() + 10_000)),
    ).toEqual({ allowed: false, reason: "cooldown" });
  });
});

describe("P11 主动式管家（夜间目标心跳静默入盒 → 次日早间简报合并送达 + 晚间复盘）", () => {
  it("验收场景：跨周目标夜间触发静默入盒，次日 08:30 合并进早间简报主动送达", async () => {
    const mem = new PersonalMemoryStore(":memory:");
    const todos = new PersonalTodoStore(":memory:");
    const sched = new Scheduler();
    cleanups.push(() => {
      sched.stopTimers();
      todos.close();
      mem.close();
    });

    mem.upsert({
      layer: "persona",
      category: "focus",
      key: "focus/dec",
      content: "完成月底离职交接并上线 PocketAgent 双端",
    });

    const goal = todos.addGoal({
      title: "打磨 PocketAgent 桌面端与移动端",
      domain: "work",
      targetDate: "2026-12-30",
      checkEveryDays: 3,
    });
    todos.updateGoal(goal.id, { progress: 65 });
    todos.addTodo({
      title: "验证 macOS 菜单栏常驻与全局快捷键",
      priority: "high",
      domain: "work",
      dueAt: "2026-12-25",
      goalId: goal.id,
    });

    const notifications: ProactiveNotification[] = [];
    const butler = new ProactiveButler({
      todoStore: todos,
      memoryStore: mem,
      scheduler: sched,
      config: {
        quietHours: { start: "23:00", end: "08:00" },
        morningBriefingTime: "08:30",
        eveningReviewTime: "21:30",
      },
      onNotify: (n) => notifications.push(n),
    });

    // 4 天后的凌晨 02:00：目标心跳到期，但正处于免打扰时段，不该吵醒用户
    const fourDaysLaterNight = new Date(Date.now() + 4 * 86_400_000);
    fourDaysLaterNight.setHours(2, 0, 0, 0);
    const nightOut = await butler.tick(fourDaysLaterNight);
    expect(nightOut).toHaveLength(0);
    expect(notifications).toHaveLength(0);
    expect(butler.gate.listDeferred()).toHaveLength(1);

    // 同一天早上 08:30：早间简报准时生成，自动把隔夜静默的目标心跳合并进来
    const morning = new Date(fourDaysLaterNight);
    morning.setHours(8, 30, 0, 0);
    const morningOut = await butler.tick(morning);
    expect(morningOut).toHaveLength(1);
    expect(morningOut[0].kind).toBe("morning_briefing");
    expect(morningOut[0].body).toContain("完成月底离职交接并上线 PocketAgent 双端");
    expect(morningOut[0].body).toContain("隔夜静默收件箱（1 条）");
    expect(morningOut[0].body).toContain("打磨 PocketAgent 桌面端与移动端");
    expect(morningOut[0].body).toContain("验证 macOS 菜单栏常驻与全局快捷键");
    // 同一天 08:35 再次 tick 不会重复发第二份早报
    expect(await butler.tick(new Date(morning.getTime() + 5 * 60_000))).toHaveLength(0);
  });

  it("晚间复盘汇总今日完成待办与记账总额，并通过 HTTP /briefing 与 /proactive 暴露", async () => {
    const mem = new PersonalMemoryStore(":memory:");
    const todos = new PersonalTodoStore(":memory:");
    cleanups.push(() => {
      todos.close();
      mem.close();
    });

    const t = todos.addTodo({ title: "提交 P11 代码", priority: "high" });
    todos.updateTodo(t.id, { status: "done" });
    todos.addQuickLog({ category: "expense", summary: "晚餐沙拉", amount: 39, unit: "CNY" });

    const mockLlm = { complete: async () => "今晚早点休息，明天重点推进双端联调。" };
    const butler = new ProactiveButler({ todoStore: todos, memoryStore: mem, llm: mockLlm });
    const router = new Router({
      llm: mockLlm,
      longTerm: mem,
      memoryStore: mem,
      todoStore: todos,
      butler,
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
    });

    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    const res = await fetch(`${srv.url}/briefing?kind=evening&polish=1`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { briefing: { body: string } };
    expect(data.briefing.body).toContain("提交 P11 代码");
    expect(data.briefing.body).toContain("39 元");
    expect(data.briefing.body).toContain("晚间复盘小结");

    const cfgRes = await fetch(`${srv.url}/proactive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quietHours: { start: "22:30", end: "07:30" } }),
    });
    expect(cfgRes.status).toBe(200);
    expect(butler.getStatus().quietHours).toEqual({ start: "22:30", end: "07:30" });
  });
});
