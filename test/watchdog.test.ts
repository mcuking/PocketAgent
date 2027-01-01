/**
 * 模型化监督 + 立即纠偏 的验收
 *
 * 这里锁住四件事：
 *  1. 判官只认三种结论，解析器能从句末抠出 JSON、拒绝没给具体动作的 steer；
 *  2. Watchdog 有判官时把「慢」交给模型判，没有判官时退回阈值提醒；
 *  3. steer 走的是「下一步就生效」的注入，而不是排队等这一轮；
 *  4. 硬阈值仍是兜底：再慢也不能让任务无限养着。
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createModelJudge,
  parseVerdict,
  renderReviewContext,
  type WatchdogJudge,
} from "../src/watchdog-judge.js";
import { Watchdog } from "../src/watchdog.js";
import { TaskTrace, renderTrace } from "../src/trace.js";
import { GuidanceQueue, GUIDANCE_HEADER } from "../src/guidance.js";
import { ApprovalBroker } from "../src/approvals.js";
import { PermissionManager } from "../src/permissions.js";
import { ToolRegistry } from "../src/tools.js";
import type { ChatMessage, ChatOptions, ChatResponse, LLM, ToolCall } from "../src/llm.js";
import { Router } from "../src/router.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import { deriveStage } from "../src/stage.js";
import { createEvent } from "../src/events.js";
import type { RunOptions, WorkerHandle } from "../src/worker.js";
import type { WorkingMemory } from "../src/memory.js";
import type { Task } from "../src/types.js";

function task(over: Partial<Task> = {}): Task {
  return {
    id: "task_1",
    threadId: "default",
    goal: "把构建跑通",
    status: "running",
    createdAt: Date.now() - 600_000,
    updatedAt: Date.now() - 300_000,
    ...over,
  };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** 按脚本应答的假模型：每轮吐一个预设的 tool_calls 或最终文本（与 test/agent.test.ts 同款） */
class ScriptedLLM implements LLM {
  private turns: { content?: string; toolCalls?: ToolCall[] }[];
  calls = 0;

  constructor(turns: { content?: string; toolCalls?: ToolCall[] }[]) {
    this.turns = [...turns];
  }

  async complete(): Promise<string> {
    return "unused";
  }

  async chat(_messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
    this.calls++;
    const turn = this.turns.shift() ?? { content: "（脚本已用完）" };
    return { content: turn.content ?? "", toolCalls: turn.toolCalls ?? [] };
  }
}

function toolCall(name: string, args: Record<string, unknown>, id = `c_${name}`): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

describe("判官输出解析", () => {
  it("三种结论都能认", () => {
    expect(parseVerdict('{"verdict":"continue","reason":"在等构建"}')?.verdict).toBe("continue");
    expect(
      parseVerdict('{"verdict":"steer","reason":"重复失败","note":"改用 rg"}')?.note,
    ).toBe("改用 rg");
    expect(parseVerdict('{"verdict":"abort","reason":"没有任何动作"}')?.verdict).toBe("abort");
  });

  it("带代码块和解释也能抠出来", () => {
    const text = '我的判断：\n```json\n{"verdict":"abort","reason":"死循环"}\n```\n就这些。';
    expect(parseVerdict(text)?.verdict).toBe("abort");
  });

  it("steer 不给具体动作等于没纠，拒收", () => {
    expect(parseVerdict('{"verdict":"steer","reason":"方向不对"}')).toBeNull();
    expect(parseVerdict('{"verdict":"steer","reason":"方向不对","note":"   "}')).toBeNull();
  });

  it("乱码/非法结论返回 null，交给阈值兜底", () => {
    expect(parseVerdict("我觉得还行")).toBeNull();
    expect(parseVerdict('{"verdict":"kill","reason":"x"}')).toBeNull();
  });
});

describe("进展留痕", () => {
  it("重复同一动作不算实质进展", async () => {
    const trace = new TaskTrace();
    trace.push({ kind: "tool", name: "run_shell", summary: "npm test", failed: true });
    const firstProgress = trace.lastProgressAt;
    await tick(5);
    // 同一失败命令再跑两次：时间在走，但「进展」不应该推进
    trace.push({ kind: "tool", name: "run_shell", summary: "npm test", failed: true });
    trace.push({ kind: "tool", name: "run_shell", summary: "npm test", failed: true });
    expect(trace.lastProgressAt).toBe(firstProgress);
    expect(trace.looksRepetitive()).toBe(true);
  });

  it("换了做法就算进展", async () => {
    const trace = new TaskTrace();
    trace.push({ kind: "tool", name: "run_shell", summary: "npm test", failed: true });
    const first = trace.lastProgressAt;
    await tick(5);
    trace.push({ kind: "tool", name: "read_file", summary: "看 package.json" });
    expect(trace.lastProgressAt).toBeGreaterThan(first);
    expect(trace.looksRepetitive()).toBe(false);
  });

  it("渲染出可读的事实，空留痕有明确说明", () => {
    expect(renderTrace([])).toContain("还没有任何工具动作");
    const trace = new TaskTrace();
    trace.push({ kind: "tool", name: "run_shell", summary: "npm run build", output: "error TS1005" });
    expect(renderTrace(trace.all())).toContain("error TS1005");
  });
});

describe("中途指示队列", () => {
  it("drain 取走全部，空白被丢掉", () => {
    const q = new GuidanceQueue();
    q.push("改用 pnpm");
    q.push("   ");
    q.push("别动 main 分支");
    expect(q.pending).toBe(2);
    expect(q.drain()).toEqual(["改用 pnpm", "别动 main 分支"]);
    expect(q.drain()).toEqual([]);
    expect(GUIDANCE_HEADER).toContain("不是新任务");
  });
});

/** 只暴露 Watchdog 需要的那几件事的假 Router */
function fakeRouter(task: Task, opts: { trace?: TaskTrace; guideResult?: boolean } = {}) {
  const guided: string[] = [];
  const aborted: string[] = [];
  const trace = opts.trace ?? new TaskTrace();
  const router = {
    listTasks: () => [task],
    getTask: (id: string) => (id === task.id ? task : undefined),
    getTrace: () => trace.all(),
    lastProgressAt: () => trace.lastProgressAt,
    looksStuck: () => trace.looksRepetitive(),
    guideTask: (_id: string, note: string) => {
      guided.push(note);
      return opts.guideResult ?? true;
    },
    abortTask: (id: string) => {
      aborted.push(id);
      // 真 Router 中止后任务状态会变，这里跟着变，否则下一轮巡检还会命中
      task.status = "aborted";
      return true;
    },
    jobs: { list: () => [] },
  } as unknown as Router;
  return { router, guided, aborted, trace };
}

describe("Watchdog 模型化", () => {
  it("判官说 continue 就什么都不做", async () => {
    const t = task();
    const { router, guided, aborted } = fakeRouter(t);
    const judge: WatchdogJudge = async () => ({ verdict: "continue", reason: "在等构建" });
    const verdicts: string[] = [];
    const w = new Watchdog({
      router,
      intervalMs: 0,
      stuckMs: 1000,
      judge,
      reviewCooldownMs: 0,
      onVerdict: (_t, v) => verdicts.push(v.verdict),
    });
    w.start();
    await tick(20);
    w.stop();
    expect(guided).toHaveLength(0);
    expect(aborted).toHaveLength(0);
    expect(verdicts).toContain("continue");
  });

  it("判官说 steer 就把纠正注入，而不是排队", async () => {
    const t = task();
    const { router, guided } = fakeRouter(t);
    const judge: WatchdogJudge = async () => ({
      verdict: "steer",
      reason: "反复调用同一条失败命令",
      note: "改用 pnpm install 而不是 npm install",
    });
    // maxReviews:1 —— steer 之后任务状态不变，会继续被判「慢」，
    // 靠复审封顶保证只纠一次，不至于把同一句话刷进上下文十几遍
    const w = new Watchdog({
      router,
      intervalMs: 0,
      stuckMs: 1000,
      judge,
      reviewCooldownMs: 0,
      maxReviews: 1,
    });
    w.start();
    await tick(20);
    w.stop();
    expect(guided).toEqual(["改用 pnpm install 而不是 npm install"]);
  });

  it("判官说 abort 就中止任务", async () => {
    const t = task();
    const { router, aborted } = fakeRouter(t);
    const judge: WatchdogJudge = async () => ({ verdict: "abort", reason: "死循环且无产物" });
    let notified = false;
    const w = new Watchdog({
      router,
      intervalMs: 0,
      stuckMs: 1000,
      judge,
      reviewCooldownMs: 0,
      onAbort: () => (notified = true),
    });
    w.start();
    await tick(20);
    w.stop();
    expect(aborted).toEqual([t.id]);
    expect(notified).toBe(true);
  });

  it("判官自己抛错不杀任务，退回阈值提醒", async () => {
    const t = task();
    const { router, aborted } = fakeRouter(t);
    let stuckMs = 0;
    const judge: WatchdogJudge = async () => {
      throw new Error("模型 500");
    };
    const w = new Watchdog({
      router,
      intervalMs: 0,
      stuckMs: 1000,
      judge,
      reviewCooldownMs: 0,
      onStuck: (_t, idle) => (stuckMs = idle),
    });
    w.start();
    await tick(20);
    w.stop();
    expect(aborted).toHaveLength(0);
    expect(stuckMs).toBeGreaterThan(0);
  });

  it("同一任务复审次数封顶，之后不再花钱", async () => {
    const t = task();
    const { router } = fakeRouter(t);
    let calls = 0;
    const judge: WatchdogJudge = async () => {
      calls++;
      return { verdict: "continue", reason: "还在跑" };
    };
    const w = new Watchdog({
      router,
      intervalMs: 0,
      stuckMs: 1000,
      judge,
      reviewCooldownMs: 0,
      maxReviews: 2,
    });
    w.start();
    await tick(60);
    w.stop();
    expect(calls).toBeLessThanOrEqual(2);
  });

  it("复审用尽不谎报「无进展」，也不诱导用户中止", async () => {
    const t = task();
    const { router } = fakeRouter(t);
    const judge: WatchdogJudge = async () => ({ verdict: "continue", reason: "在抓网页" });
    const stuck: string[] = [];
    const exhausted: string[] = [];
    const w = new Watchdog({
      router,
      intervalMs: 0,
      stuckMs: 1000,
      judge,
      reviewCooldownMs: 0,
      maxReviews: 1,
      onStuck: (task) => stuck.push(task.id),
      onReviewExhausted: (task, reviews) => exhausted.push(`${task.id}:${reviews}`),
    });
    w.start();
    await tick(40);
    w.stop();
    expect(exhausted).toEqual([`${t.id}:1`]);
    expect(stuck).toEqual([]); // 关键：不能再喊「无进展，可 /cancel」
  });

  it("硬阈值是兜底：再久也中止，不受模型影响", async () => {
    const t = task({ updatedAt: Date.now() - 700_000, createdAt: Date.now() - 800_000 });
    const { router, aborted } = fakeRouter(t);
    let judgeCalls = 0;
    const judge: WatchdogJudge = async () => {
      judgeCalls++;
      return { verdict: "continue", reason: "很慢但正常" };
    };
    const w = new Watchdog({
      router,
      intervalMs: 0,
      stuckMs: 1000,
      abortMs: 600_000,
      judge,
      reviewCooldownMs: 0,
    });
    w.start();
    await tick(20);
    w.stop();
    expect(aborted).toEqual([t.id]);
    expect(judgeCalls).toBe(0); // 硬阈值先命中，不必再请判官
  });

  it("没有判官时保持旧行为：只提醒一次，不篡改任务状态", async () => {
    const t = task();
    const { router } = fakeRouter(t);
    let warnings = 0;
    const w = new Watchdog({ router, intervalMs: 0, stuckMs: 1000, onStuck: () => warnings++ });
    w.start();
    await tick(40);
    w.stop();
    expect(warnings).toBe(1);
    expect(t.status).toBe("running");
  });

  it("判官强制走无交互失败关闭权限：ask 工具静默拒绝、零审批票据，steer 正常注入", async () => {
    // 隔离审计日志与票据持久化，绝不触碰真实 ~/.pocketagent
    const prevHome = process.env.POCKETAGENT_HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pa-judge-home-"));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pa-judge-ws-"));
    process.env.POCKETAGENT_HOME = home;
    try {
      fs.writeFileSync(path.join(workspace, "note.txt"), "构建日志停在三小时前", "utf8");
      const approvals = new ApprovalBroker();
      // serve 形态的主权限器：ask 级工具一旦被判官直接使用就会 approvals.defer()
      // 挂起票据并抛 DeferredToolCallError 中断复审——本用例锁住「绝不发生」
      const permissions = new PermissionManager(
        { read_file: "allow", run_shell: "ask" },
        async (req, ctx) => approvals.defer(req, ctx),
      );
      const llm = new ScriptedLLM([
        { toolCalls: [toolCall("run_shell", { command: "touch SHOULD_NOT_EXIST" }, "c_shell")] },
        { toolCalls: [toolCall("read_file", { path: "note.txt" }, "c_read")] },
        { content: '{"verdict":"steer","reason":"卡住","note":"换方案"}' },
      ]);
      const judge = createModelJudge({
        llm,
        registry: new ToolRegistry(),
        permissions,
        toolContext: { workspace, commandTimeoutMs: 5_000 },
      });
      const t = task();
      const { router, guided, aborted } = fakeRouter(t);
      const verdicts: string[] = [];
      const w = new Watchdog({
        router,
        intervalMs: 0,
        stuckMs: 1000,
        judge,
        reviewCooldownMs: 0,
        maxReviews: 1,
        onVerdict: (_t, v) => verdicts.push(v.verdict),
      });
      w.start();
      await tick(60);
      w.stop();

      // 正常完成 steer 注入而不抛错
      expect(guided).toEqual(["换方案"]);
      expect(verdicts).toEqual(["steer"]);
      expect(aborted).toHaveLength(0);
      // 关键断言：run_shell 被静默拒绝——没有挂起任何审批票据，命令也没有真的执行
      expect(approvals.listPending()).toEqual([]);
      expect(fs.existsSync(path.join(workspace, "SHOULD_NOT_EXIST"))).toBe(false);
      expect(llm.calls).toBe(3);
    } finally {
      if (prevHome === undefined) delete process.env.POCKETAGENT_HOME;
      else process.env.POCKETAGENT_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("判官取证材料", () => {
  it("把任务、留痕、在跑的作业都写进提示词", () => {
    const trace = new TaskTrace();
    trace.push({ kind: "tool", name: "run_shell", summary: "npm test", failed: true });
    const text = renderReviewContext({
      task: task(),
      idleMs: 90_000,
      elapsedMs: 600_000,
      trace: trace.all(),
      jobs: [
        {
          id: "job_1",
          command: "npm run build",
          cwd: "/tmp",
          status: "running",
          output: "",
          code: null,
          startedAt: Date.now(),
        },
      ],
      repetitive: true,
    });
    expect(text).toContain("把构建跑通");
    expect(text).toContain("距上次动作：90s");
    expect(text).toContain("最近动作高度重复");
    expect(text).toContain("job_1 running");
  });
});

/**
 * 系统中止（Watchdog 硬阈值 / 判官 abort）不是人为叫停：
 * 不置 stoppedByPerson，阶段按失败显示，之后人话仍可续接。
 */
describe("系统中止不算人为叫停（byPerson: false）", () => {
  /** 挂住的 Worker：直到被中止才结束 */
  class HangingWorker implements WorkerHandle {
    constructor(readonly id = "w1") {}
    async run(_t: Task, _l: LLM, _m: WorkingMemory, opts?: RunOptions): Promise<string> {
      await new Promise<void>((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("任务已被中止")));
      });
      return "never";
    }
  }

  /** 只回一句话的假模型：续接事件进 RouterSession 后直接回话，不再派新任务 */
  class TalkerLLM implements LLM {
    async complete(): Promise<string> {
      return "知道了";
    }
    async chat(): Promise<ChatResponse> {
      return { content: "知道了", toolCalls: [] };
    }
  }

  function realRouter() {
    return new Router({
      llm: new TalkerLLM(),
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new HangingWorker()],
      plannerMode: "off",
      mode: "llm",
      onReply: () => {},
      maintenanceIntervalMs: 0,
    });
  }

  async function waitFailed(router: Router, id: string): Promise<Task> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const cur = router.getTask(id);
      if (cur && cur.status !== "running" && cur.status !== "queued") return cur;
      await tick(15);
    }
    throw new Error("任务没有按预期被中止");
  }

  async function expectResumableAfterSystemAbort(router: Router, task: Task) {
    const after = await waitFailed(router, task.id);
    expect(after.status).toBe("failed");
    // 关键断言：系统中止不置 stoppedByPerson
    expect(after.stoppedByPerson).toBeFalsy();
    // 阶段视图按失败显示，而不是「已停」
    expect(deriveStage(after).stage).toBe("failed");

    // 后续人话在同一会话触发 findResumable 续接（凭据仍成立）
    router.post(
      createEvent("user", "那接着把它跑完", {
        threadId: after.threadId,
        meta: { sender: "老王" },
        triggerId: `resume_${after.id}`,
      }),
    );
    await tick(80);
    expect(
      router.recentIntake(3).some((d) => d.reason.includes("续接该会话已结束的任务")),
    ).toBe(true);
  }

  it("判官 abort 的任务：stoppedByPerson 为假、阶段 failed、人话可续接", async () => {
    const router = realRouter();
    const judge: WatchdogJudge = async () => ({ verdict: "abort", reason: "死循环且无产物" });
    const w = new Watchdog({ router, intervalMs: 10, stuckMs: 20, judge, reviewCooldownMs: 0 });
    const t = router.submit("挂住的任务", "wd_judge");
    w.start();
    try {
      await expectResumableAfterSystemAbort(router, t);
    } finally {
      w.stop();
      router.dispose();
    }
  });

  it("硬阈值 abortMs 中止的任务：stoppedByPerson 为假、阶段 failed、人话可续接", async () => {
    const router = realRouter();
    const w = new Watchdog({ router, intervalMs: 10, stuckMs: 20, abortMs: 40, onStuck: () => {} });
    const t = router.submit("挂住的任务", "wd_abortms");
    w.start();
    try {
      await expectResumableAfterSystemAbort(router, t);
    } finally {
      w.stop();
      router.dispose();
    }
  });
});
