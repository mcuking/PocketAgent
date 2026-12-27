import { describe, expect, it } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import { ProactiveButler, type ProactiveButlerDeps } from "../src/proactive.js";
import { PersonalTodoStore, type PersonalGoal } from "../src/todos.js";

async function withHooks(run: (base: string, hits: string[]) => Promise<void>): Promise<void> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"code":200}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  try {
    await run(`http://127.0.0.1:${addr.port}`, hits);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function goal(id: string, title: string, createdAt = 0): PersonalGoal {
  return {
    id,
    title,
    domain: "work",
    status: "active",
    progress: 50,
    checkEveryDays: 1,
    createdAt,
    updatedAt: createdAt,
  };
}

describe("P23 proactive delivery reliability", () => {
  it("onNotify failure does not suppress queued outbound or later due goals", async () => {
    await withHooks(async (base, hits) => {
      const store = new PersonalTodoStore(":memory:");
      const first = store.addGoal({ title: "复习英语", checkEveryDays: 1 });
      const second = store.addGoal({ title: "完成周报", checkEveryDays: 1 });
      const butler = new ProactiveButler({
        todoStore: store,
        config: {
          morningBriefingTime: false,
          eveningReviewTime: false,
          quietHours: false,
          outboundChannels: [{ kind: "bark", webhook: `${base}/hook` }],
        },
        onNotify: () => {
          throw new Error("UI callback crashed");
        },
      });
      try {
        const now = new Date(Date.now() + 3 * 86_400_000);
        now.setHours(10, 0, 0, 0);
        const delivered = butler.checkGoalHeartbeats(now);
        assert.deepEqual(delivered.map((n) => n.goalId).sort(), [first.id, second.id].sort());
        await butler.flushOutbound();
        assert.equal(hits.length, 2);
        assert.ok(store.listGoals("active").every((g) => g.lastCheckedAt === now.getTime()));
        // 已巡检的目标不会在同一时刻被重复计费
        assert.equal(butler.checkGoalHeartbeats(now).length, 0);
      } finally {
        butler.stop();
        store.close();
      }
    });
  });

  it("isolates per-goal store and gate failures while still delivering and flushing healthy goals", async () => {
    await withHooks(async (base, hits) => {
      const goals = [
        goal("list-fails", "待办读取失败"),
        goal("update-fails", "更新时间失败"),
        goal("healthy-a", "健康目标甲"),
        goal("gate-fails", "判定失败"),
        goal("healthy-b", "健康目标乙"),
      ];
      const updated: string[] = [];
      const store = {
        listGoals: () => goals,
        listTodos: (query: { goalId?: string }) => {
          if (query.goalId === "list-fails") throw new Error("todo db unavailable");
          return [];
        },
        updateGoal: (id: string) => {
          updated.push(id);
          if (id === "update-fails") throw new Error("write failed");
          return goals.find((g) => g.id === id) ?? null;
        },
      } as unknown as PersonalTodoStore;
      const butler = new ProactiveButler({
        todoStore: store,
        config: {
          morningBriefingTime: false,
          eveningReviewTime: false,
          quietHours: false,
          outboundChannels: [{ kind: "bark", webhook: `${base}/hook` }],
        },
        onNotify: () => {
          throw new Error("display failed");
        },
      });
      const originalDecide = butler.gate.decide.bind(butler.gate);
      butler.gate.decide = ((key: string, ...rest: Parameters<typeof originalDecide> extends [string, ...infer T] ? T : never) => {
        if (key === "goal:gate-fails") throw new Error("gate crashed");
        return originalDecide(key, ...rest);
      }) as typeof butler.gate.decide;
      try {
        const now = new Date(2026, 5, 1, 10, 0, 0);
        const delivered = butler.checkGoalHeartbeats(now);
        assert.deepEqual(delivered.map((n) => n.goalId), ["healthy-a", "healthy-b"]);
        assert.equal(updated.includes("list-fails"), false);
        assert.equal(updated.includes("update-fails"), true);
        assert.equal(updated.includes("healthy-a"), true);
        assert.equal(updated.includes("healthy-b"), true);
        await butler.flushOutbound();
        assert.equal(hits.length, 2);
      } finally {
        butler.stop();
      }
    });
  });

  it("skips overlapping ticks and releases the lock after the running tick settles", async () => {
    const butler = new ProactiveButler({ config: { morningBriefingTime: "08:30", eveningReviewTime: false, quietHours: false } });
    const now = new Date(2026, 5, 1, 8, 30, 0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const original = butler.generateBriefing.bind(butler);
    butler.generateBriefing = async (kind, opts) => {
      calls += 1;
      await gate;
      return original(kind, opts);
    };
    try {
      const first = butler.tick(now);
      // 等第一次 tick 进入 generateBriefing 的等待点
      await Promise.resolve();
      assert.equal(calls, 1);
      assert.deepEqual(await butler.tick(now), []);
      assert.equal(calls, 1);
      release();
      const result = await first;
      assert.equal(result.length, 1);
      // 锁在 finally 中释放；下一日可再次生成
      const nextDay = new Date(now.getTime() + 86_400_000);
      assert.equal((await butler.tick(nextDay)).length, 1);
      assert.equal(calls, 2);
    } finally {
      butler.stop();
    }
  });

  it("retries a due goal on the next scan when its gate rejects with an exception", () => {
    const store = new PersonalTodoStore(":memory:");
    try {
      const created = store.addGoal({ title: "复盘本周实验", checkEveryDays: 1 });
      const butler = new ProactiveButler({
        todoStore: store,
        config: { morningBriefingTime: false, eveningReviewTime: false, quietHours: false },
      });
      const originalDecide = butler.gate.decide.bind(butler.gate);
      let rejectOnce = true;
      butler.gate.decide = ((key: string, ...rest: Parameters<typeof originalDecide> extends [string, ...infer T] ? T : never) => {
        if (rejectOnce && key === `goal:${created.id}`) {
          rejectOnce = false;
          throw new Error("gate temporarily unavailable");
        }
        return originalDecide(key, ...rest);
      }) as typeof butler.gate.decide;
      const now = new Date(Date.now() + 2 * 86_400_000);

      expect(butler.checkGoalHeartbeats(now)).toEqual([]);
      assert.equal(store.getGoal(created.id)?.lastCheckedAt ?? created.createdAt, created.createdAt);

      const retried = butler.checkGoalHeartbeats(now);
      assert.deepEqual(retried.map((n) => n.goalId), [created.id]);
      assert.equal(store.getGoal(created.id)?.lastCheckedAt, now.getTime());
      expect(butler.checkGoalHeartbeats(now)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("retries a due goal when persisting its scan time fails once", () => {
    const store = new PersonalTodoStore(":memory:");
    try {
      const created = store.addGoal({ title: "整理客户反馈", checkEveryDays: 1 });
      const originalUpdate = store.updateGoal.bind(store);
      let failOnce = true;
      store.updateGoal = ((id: string, patch: Parameters<PersonalTodoStore["updateGoal"]>[1]) => {
        if (failOnce && id === created.id) {
          failOnce = false;
          throw new Error("database busy");
        }
        return originalUpdate(id, patch);
      }) as PersonalTodoStore["updateGoal"];
      const butler = new ProactiveButler({
        todoStore: store,
        config: { morningBriefingTime: false, eveningReviewTime: false, quietHours: false },
      });
      const now = new Date(Date.now() + 2 * 86_400_000);

      expect(butler.checkGoalHeartbeats(now)).toEqual([]);
      assert.equal(store.getGoal(created.id)?.lastCheckedAt, undefined);

      const retried = butler.checkGoalHeartbeats(now);
      assert.deepEqual(retried.map((n) => n.goalId), [created.id]);
      assert.equal(store.getGoal(created.id)?.lastCheckedAt, now.getTime());
    } finally {
      store.close();
    }
  });

  it("acknowledges deferred notices after a polished morning briefing degrades to local content", async () => {
    const store = new PersonalTodoStore(":memory:");
    try {
      const butler = new ProactiveButler({
        todoStore: store,
        llm: { complete: async () => { throw new Error("model unavailable"); } } as unknown as ProactiveButlerDeps["llm"],
        config: { quietHours: { start: "23:00", end: "08:00" } },
      });
      const overnight = new Date(2026, 5, 1, 23, 30, 0);
      const morning = new Date(2026, 5, 2, 8, 30, 0);
      assert.equal(butler.gate.decide("todo:night", "夜间截止", "明早确认交付清单", "normal", overnight).allowed, false);
      assert.equal(butler.gate.listDeferred().length, 1);

      const notice = await butler.generateBriefing("morning", { now: morning, polish: true });
      assert.match(notice?.body ?? "", /隔夜静默收件箱/);
      assert.match(notice?.body ?? "", /明早确认交付清单/);
      assert.doesNotMatch(notice?.body ?? "", /早间优先行动建议/);
      expect(butler.gate.listDeferred()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("keeps tick pending until a slow heartbeat delivery settles", async () => {
    let arrived!: () => void;
    let release!: () => void;
    const requestArrived = new Promise<void>((resolve) => { arrived = resolve; });
    const holdResponse = new Promise<void>((resolve) => { release = resolve; });
    const server = http.createServer(async (_req, res) => {
      arrived();
      await holdResponse;
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"code":200}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const store = new PersonalTodoStore(":memory:");
    const butler = new ProactiveButler({
      todoStore: store,
      config: {
        morningBriefingTime: false,
        eveningReviewTime: false,
        quietHours: false,
        outboundChannels: [{ kind: "bark", webhook: `http://127.0.0.1:${addr.port}/slow` }],
      },
    });
    store.addGoal({ title: "准备分享稿", checkEveryDays: 1 });
    const now = new Date(Date.now() + 2 * 86_400_000);
    let settled = false;
    const firstTick = butler.tick(now).then((notices) => {
      settled = true;
      return notices;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        requestArrived,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("heartbeat delivery never started")), 2_000);
        }),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(settled, false);
      expect(await butler.tick(now)).toEqual([]);
      assert.equal(settled, false);

      release();
      const notices = await firstTick;
      assert.equal(settled, true);
      assert.equal(notices.length, 1);
      assert.equal(notices[0].kind, "goal_heartbeat");
    } finally {
      if (timer) clearTimeout(timer);
      release();
      await firstTick.catch(() => []);
      butler.stop();
      store.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("preserves deferred notices on morning generation failure and only acknowledges after success", async () => {
    let fail = true;
    const store = {
      listTodos: () => {
        if (fail) throw new Error("todos unavailable");
        return [];
      },
      listQuickLogs: () => [],
      listGoals: () => [],
    } as unknown as PersonalTodoStore;
    const butler = new ProactiveButler({ todoStore: store, config: { morningBriefingTime: false, eveningReviewTime: false } });
    const night = new Date(2026, 5, 1, 2, 0, 0);
    const morning = new Date(2026, 5, 1, 8, 30, 0);
    const denied = butler.gate.decide("overnight", "夜间提醒", "明早处理", "normal", night);
    assert.deepEqual(denied, { allowed: false, reason: "quiet_hours" });
    await expect(butler.generateBriefing("morning", { now: morning })).rejects.toThrow("todos unavailable");
    assert.equal(butler.gate.listDeferred().length, 1);
    fail = false;
    const first = await butler.generateBriefing("morning", { now: morning });
    assert.match(first.body, /隔夜静默收件箱/);
    assert.match(first.body, /夜间提醒/);
    assert.equal(butler.gate.listDeferred().length, 0);
  });

  it("keeps deferred notices intact when morning generation fails while another generation succeeds", async () => {
    let failNext = false;
    const store = {
      listTodos: () => {
        if (failNext) {
          failNext = false;
          throw new Error("transient failure");
        }
        return [];
      },
      listQuickLogs: () => [],
      listGoals: () => [],
    } as unknown as PersonalTodoStore;
    const butler = new ProactiveButler({ todoStore: store, config: { morningBriefingTime: false, eveningReviewTime: false } });
    const night = new Date(2026, 5, 1, 2, 0, 0);
    const morning = new Date(2026, 5, 1, 8, 30, 0);
    butler.gate.decide("overnight", "收件箱条目", "仅应出现一次", "normal", night);
    failNext = true;
    const failed = butler.generateBriefing("morning", { now: morning });
    const failedChecked = expect(failed).rejects.toThrow("transient failure");
    const succeeded = butler.generateBriefing("morning", { now: morning });
    await failedChecked;
    const briefing = await succeeded;
    assert.match(briefing.body, /收件箱条目/);
    assert.equal(butler.gate.listDeferred().length, 0);
  });
});
