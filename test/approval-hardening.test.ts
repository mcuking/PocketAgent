import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApprovalBroker,
  InMemoryLongTerm,
  InMemoryWorking,
  PermissionManager,
  ReActWorker,
  Router,
  ToolRegistry,
  type ChatMessage,
  type ChatOptions,
  type ChatResponse,
  type LLM,
} from "../src/index.js";

const cleanups: (() => void)[] = [];
let previousHome: string | undefined;

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  previousHome = process.env.POCKETAGENT_HOME;
  process.env.POCKETAGENT_HOME = tempDir("pa-appr-home-");
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.POCKETAGENT_HOME;
  else process.env.POCKETAGENT_HOME = previousHome;
  while (cleanups.length > 0) cleanups.pop()!();
});

describe("审批票据归属与取消撤销", () => {
  it("票据携带 taskId/threadId；中止信号让等待立即按拒绝结束且迟到 allow 失效", async () => {
    const broker = new ApprovalBroker({ timeoutMs: 10_000 });
    const events: string[] = [];
    broker.onEvent((ev) => events.push(`${ev.type}:${ev.ticket.status}`));
    const ctrl = new AbortController();
    const waiting = broker.request(
      { tool: "write_file", summary: "写入 a.txt", args: { path: "a.txt" } },
      { signal: ctrl.signal, taskId: "task_1", threadId: "thread-a" },
    );
    const pending = broker.listPending();
    expect(pending).toHaveLength(1);
    expect(pending[0].taskId).toBe("task_1");
    expect(pending[0].threadId).toBe("thread-a");
    expect(events).toEqual(["requested:pending"]);

    ctrl.abort();
    await expect(waiting).resolves.toBe("deny");
    expect(broker.listPending()).toHaveLength(0);
    const recent = broker.listRecent(5)[0];
    expect(recent.status).toBe("expired");
    expect(recent.decision).toBe("deny");
    expect(recent.closedBy).toBe("cancelled");
    expect(events).toContain("resolved:expired");
    // 取消之后审批端再点 allow 也不能兑现或恢复执行
    expect(broker.decide(pending[0].id, "allow")).toBeNull();
    expect(broker.listRecent(5)[0].decision).toBe("deny");
  });

  it("请求前已中止的任务不生成审批票据", async () => {
    const broker = new ApprovalBroker({ timeoutMs: 10_000 });
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(
      broker.request({ tool: "write_file", summary: "写", args: {} }, { signal: ctrl.signal, taskId: "t" }),
    ).resolves.toBe("deny");
    expect(broker.listPending()).toHaveLength(0);
    expect(broker.listRecent(5)).toHaveLength(0);
  });

  it("超时与 closeAll 都会清理监听并标记结束原因；重复结算无副作用", async () => {
    const timeoutBroker = new ApprovalBroker({ timeoutMs: 20 });
    const timed = await timeoutBroker.request(
      { tool: "write_file", summary: "写", args: {} },
      { taskId: "t-timeout" },
    );
    expect(timed).toBe("deny");
    expect(timeoutBroker.listRecent(1)[0].closedBy).toBe("timeout");
    expect(timeoutBroker.decide(timeoutBroker.listRecent(1)[0].id, "allow")).toBeNull();

    const closeBroker = new ApprovalBroker({ timeoutMs: 10_000 });
    const ctrl = new AbortController();
    const waiting = closeBroker.request(
      { tool: "write_file", summary: "写", args: {} },
      { signal: ctrl.signal, taskId: "t-close" },
    );
    closeBroker.closeAll();
    await expect(waiting).resolves.toBe("deny");
    expect(closeBroker.listPending()).toHaveLength(0);
    expect(closeBroker.listRecent(1)[0].closedBy).toBe("shutdown");
    // 取消监听应已移除：之后 abort 不再重复触发结算/事件
    ctrl.abort();
    await tick(5);
    expect(closeBroker.listRecent(1)[0].closedBy).toBe("shutdown");
  });

  it("PermissionManager 在中止后不再询问审批，审批期间中止则按失败关闭并审计", async () => {
    let asked = 0;
    const pm = new PermissionManager({ write_file: "ask" }, async (_req, ctx) => {
      asked++;
      const broker = new ApprovalBroker({ timeoutMs: 10_000 });
      return broker.request({ tool: "write_file", summary: "写", args: {} }, ctx);
    });
    const already = new AbortController();
    already.abort();
    const denied = await pm.check(
      { tool: "write_file", summary: "写", args: {} },
      { signal: already.signal, taskId: "t-already", threadId: "th" },
    );
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toMatch(/中止/);
    expect(asked).toBe(0);

    const ctrl = new AbortController();
    const waiting = pm.check(
      { tool: "write_file", summary: "写", args: {} },
      { signal: ctrl.signal, taskId: "t-during", threadId: "th" },
    );
    await waitFor(() => asked === 1);
    ctrl.abort();
    const outcome = await waiting;
    expect(outcome.decision).toBe("deny");
    expect(outcome.reason).toMatch(/中止/);
    expect(pm.listSessionAllowed()).toEqual([]);
  });

  it("取消正在等审批的 Worker 任务：审批立即撤销、迟到 allow 不落盘、任务失败而非继续执行", async () => {
    const workspace = tempDir("pa-appr-ws-");
    const approvals = new ApprovalBroker({ timeoutMs: 10_000 });
    cleanups.push(() => approvals.closeAll());
    const permissions = new PermissionManager(
      { write_file: "ask", read_file: "allow" },
      (req, ctx) => approvals.request(req, ctx),
    );
    const registry = new ToolRegistry();
    const toolContext = { workspace, commandTimeoutMs: 5000 };

    let step = 0;
    const workerLlm: LLM = {
      async complete() {
        return "done";
      },
      async chat(_messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
        step++;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_w1",
                type: "function" as const,
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({ path: "should-not-exist.txt", content: "bad" }),
                },
              },
            ],
          };
        }
        return { content: "文件已写入。", toolCalls: [] };
      },
    };

    const router = new Router({
      llm: workerLlm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "program",
      agentDefaults: { registry, permissions, toolContext, maxSteps: 5 },
    });
    const task = router.submit("写入 should-not-exist.txt", "thread-cancel");
    await waitFor(() => approvals.listPending().length === 1);
    const ticket = approvals.listPending()[0];
    expect(ticket.taskId).toBe(task.id);
    expect(ticket.threadId).toBe("thread-cancel");

    const aborted = router.abortTask(task.id, "用户取消任务");
    expect(aborted).toBe(true);
    await waitFor(() => approvals.listPending().length === 0);
    expect(approvals.decide(ticket.id, "allow")).toBeNull();
    await waitFor(() => task.status === "failed");

    expect(task.result).toMatch(/中止/);
    expect(fs.existsSync(path.join(workspace, "should-not-exist.txt"))).toBe(false);
    expect(step).toBe(1);
    // 任务已结束，后续审批不残留、也不应再卡住 Worker 名额
    expect(approvals.listRecent(1)[0].closedBy).toBe("cancelled");
  });
});

describe("sessionAllow 按 threadId 隔离与生命周期回收", () => {
  it("always 只放行当前会话：其它会话与缺省上下文仍进入审批，无参列表返回去重并集", async () => {
    const asked: string[] = [];
    const pm = new PermissionManager({ write_file: "ask" }, async (_req, ctx) => {
      asked.push(ctx?.threadId?.trim() || "default");
      // 只有 work 会话的用户点「本会话总是允许」，其余入口只给一次性 allow
      return ctx?.threadId === "work" ? "always" : "allow";
    });
    const req = { tool: "write_file", summary: "写入 a.txt", args: { path: "a.txt" } };

    // 会话 work 首次调用进入审批并选 always；后续同名调用免审放行
    await expect(pm.check(req, { threadId: "work" })).resolves.toMatchObject({ decision: "allow" });
    await expect(pm.check(req, { threadId: "work" })).resolves.toMatchObject({ decision: "allow" });
    expect(asked).toEqual(["work"]);

    // 其它会话与 webhook 入口调用同一工具仍进入审批回调
    await expect(pm.check(req, { threadId: "life" })).resolves.toMatchObject({ decision: "allow" });
    await expect(pm.check(req, { threadId: "webhook" })).resolves.toMatchObject({ decision: "allow" });
    expect(asked).toEqual(["work", "life", "webhook"]);
    // 不传 ctx.threadId 时稳定落入 default 桶，不共享 work 的放行
    await expect(pm.check(req)).resolves.toMatchObject({ decision: "allow" });
    expect(asked).toEqual(["work", "life", "webhook", "default"]);

    // 列表语义：按会话各自独立，无参返回所有会话的去重并集
    expect(pm.listSessionAllowed("work")).toEqual(["write_file"]);
    expect(pm.listSessionAllowed("life")).toEqual([]);
    expect(pm.listSessionAllowed()).toContain("write_file");
  });

  it("Router 重命名会话迁移 sessionAllow 放行，删除会话回收放行", async () => {
    const pm = new PermissionManager({ write_file: "ask" }, async () => "always");
    const llm: LLM = {
      async complete() {
        return "";
      },
      async chat(): Promise<ChatResponse> {
        return { content: "", toolCalls: [] };
      },
    };
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "program",
      agentDefaults: { permissions: pm },
    });
    await pm.check(
      { tool: "write_file", summary: "写入 a.txt", args: { path: "a.txt" } },
      { threadId: "work" },
    );
    expect(pm.listSessionAllowed("work")).toEqual(["write_file"]);

    // 重命名：work2 继承放行，work 被清空
    expect(router.renameSession("work", "work2")).toEqual({ ok: true });
    expect(pm.listSessionAllowed("work2")).toEqual(["write_file"]);
    expect(pm.listSessionAllowed("work")).toEqual([]);

    // 删除：work2 的放行随会话一并回收
    expect(router.deleteSession("work2")).toEqual({ ok: true });
    expect(pm.listSessionAllowed("work2")).toEqual([]);
    expect(pm.listSessionAllowed()).toEqual([]);
  });
});
