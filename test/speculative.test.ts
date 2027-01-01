/**
 * 投机执行的验收
 *
 * 核心不是"能不能先干"，而是"没被采用的活不许算数"。
 * 所以这里断言的每一处都是：结果停在暂存区、公开任务表里看不到、
 * 采用之后才转正、丢掉之后连任务一起停。
 */

import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DRAFT_TTL_MS, DraftStore, renderDraft } from "../src/speculative.js";
import { Router } from "../src/router.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import { ReActWorker, type WorkerHandle } from "../src/worker.js";
import type { Task } from "../src/types.js";
import { ToolRegistry, readFileTool, runShellTool, writeFileTool } from "../src/tools.js";
import { PermissionManager } from "../src/permissions.js";
import { FileSessionStore } from "../src/sessions.js";
import type { ChatMessage, ToolCall } from "../src/llm.js";

const okLLM = {
  async chat() {
    return { content: "好的", toolCalls: [] };
  },
} as never;

function makeRouter(worker: WorkerHandle, replies: string[] = []) {
  return new Router({
    llm: okLLM,
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers: [worker],
    mode: "llm",
    onReply: (t: string) => replies.push(t),
  });
}

const tick = () => new Promise((r) => setTimeout(r, 120));

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor 超时");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function call(name: string, args: Record<string, unknown>, id = `c_${name}`): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

describe("草稿区：没确认的结果不算数", () => {
  it("结果就绪后进暂存，任务表里看不见", async () => {
    const worker: WorkerHandle = { id: "w1", run: async () => "查到了：昨天 5xx 共 12 次" };
    const router = makeRouter(worker);
    const { draft } = router.speculate("查昨天 5xx 的日志", "t1", ["alert"]);
    await tick();

    const staged = router.drafts.get(draft.id)!;
    expect(staged.status).toBe("ready");
    expect(staged.result).toContain("12 次");
    // 关键：没有混进用户可见的任务表
    expect(router.listTasks().filter((t) => !t.hidden).some((t) => t.id === draft.taskId)).toBe(false);
    router.jobs.dispose();
  });

  it("采用才转正：从这一刻起它是一件真发生过的事", async () => {
    const worker: WorkerHandle = { id: "w1", run: async () => "结果 A" };
    const router = makeRouter(worker);
    const { draft } = router.speculate("做点事", "t1", ["alert"]);
    await tick();

    const r = router.adoptDraft(draft.id);
    expect(r.ok).toBe(true);
    const task = router.getTask(draft.taskId)!;
    expect(task.hidden).toBe(false);
    expect(task.speculative).toBe(false);
    expect(router.listTasks().some((t) => t.id === draft.taskId)).toBe(true);
    router.jobs.dispose();
  });

  it("丢掉：草稿消失，还在跑的连任务一起停", async () => {
    let release: (v: string) => void = () => {};
    // 真 Worker 会看 signal；这里也一样，否则"停下"只停在纸面上
    const worker: WorkerHandle = {
      id: "w1",
      run: (_t: Task, _l: never, _w: never, opts: { signal?: AbortSignal }) =>
        new Promise<string>((res, rej) => {
          release = res;
          opts.signal?.addEventListener("abort", () => rej(new Error("已中止")));
        }),
    };
    const router = makeRouter(worker);
    const { draft } = router.speculate("慢慢跑", "t1", ["alert"]);
    await tick();
    expect(router.drafts.get(draft.id)?.status).toBe("running");

    const r = router.dropDraft(draft.id);
    expect(r.ok).toBe(true);
    expect(router.drafts.get(draft.id)).toBeUndefined();
    await tick();
    expect(router.getTask(draft.taskId)?.status).not.toBe("running");
    release("晚了");
    router.jobs.dispose();
  });

  it("还在跑的时候不能采用，并说清是「等它出来」而不是「没这份草稿」", async () => {
    const worker: WorkerHandle = {
      id: "w1",
      run: (_t: Task, _l: never, _w: never, opts: { signal?: AbortSignal }) =>
        new Promise<string>((_res, rej) => {
          opts.signal?.addEventListener("abort", () => rej(new Error("已中止")));
        }),
    };
    const router = makeRouter(worker);
    const { draft } = router.speculate("慢慢跑", "t1", ["alert"]);
    await tick();
    const r = router.adoptDraft(draft.id);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("还在跑");
    router.dropDraft(draft.id);
    router.jobs.dispose();
  });

  it("任务失败：草稿不留空壳", async () => {
    const worker: WorkerHandle = {
      id: "w1",
      run: async () => {
        throw new Error("炸了");
      },
    };
    const router = makeRouter(worker);
    const { draft } = router.speculate("会失败", "t1", ["alert"]);
    await tick();
    expect(router.drafts.get(draft.id)).toBeUndefined();
    router.jobs.dispose();
  });

  it("超期自动丢掉，不会一直挂在那里", () => {
    const store = new DraftStore(10);
    const d = store.open({ threadId: "t", goal: "g", taskId: "task_1" });
    store.ready(d.id, "结果");
    expect(store.expire(Date.now() + 50)).toHaveLength(1);
    expect(store.get(d.id)).toBeUndefined();
    expect(DRAFT_TTL_MS).toBe(2 * 60 * 60_000);
  });

  it("面板一行能看出它在等什么", () => {
    const store = new DraftStore();
    const d = store.open({ threadId: "t", goal: "查日志", taskId: "task_1" });
    store.ready(d.id, "结果");
    expect(renderDraft(store.get(d.id)!)).toContain("等确认");
  });
});

describe("投机加固：超期漏杀、只读隔离与历史隔离", () => {
  it("超期清理：还在后台跑的慢任务被立即中止", async () => {
    let release: (v: string) => void = () => {};
    const worker: WorkerHandle = {
      id: "w1",
      run: (_t: Task, _l: never, _w: never, opts: { signal?: AbortSignal }) =>
        new Promise<string>((res, rej) => {
          release = res;
          opts.signal?.addEventListener("abort", () => rej(new Error("已中止")));
        }),
    };
    const router = makeRouter(worker);
    const { draft } = router.speculate("慢慢跑", "t1", ["alert"]);
    await tick();
    expect(router.drafts.get(draft.id)?.status).toBe("running");
    expect(router.getTask(draft.taskId)?.status).toBe("running");

    // 把草稿拨到 TTL 之外：超期清理必须把还在跑的任务一起停掉，不能漏杀
    const live = router.drafts.get(draft.id)!;
    live.at = Date.now() - DRAFT_TTL_MS - 1;
    expect(router.expireDrafts()).toBe(1);
    expect(router.drafts.get(draft.id)).toBeUndefined();
    await tick();
    expect(router.getTask(draft.taskId)?.status).toBe("failed");
    release("晚了");
    router.jobs.dispose();
  });

  it("只读白名单与无交互拒绝：写工具是未知工具，ask 级立即拒绝不留票据", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pa-spec-ro-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pa-spec-home-"));
    const prevHome = process.env.POCKETAGENT_HOME;
    process.env.POCKETAGENT_HOME = home;
    try {
      fs.writeFileSync(path.join(root, "note.txt"), "只读内容", "utf8");
      const registry = new ToolRegistry([readFileTool, writeFileTool, runShellTool]);
      let approvalCalls = 0;
      // 若审批回调被触发就会产生票据——投机任务绝不允许走到这一步
      const permissions = new PermissionManager(
        { read_file: "allow", write_file: "ask", run_shell: "ask" },
        async () => {
          approvalCalls++;
          return { deferred: true as const, ticketId: "ticket_should_never_exist" };
        },
      );
      const toolLog: string[] = [];
      const llm = {
        async chat(messages: ChatMessage[]) {
          const last = messages[messages.length - 1];
          for (const m of messages) if (m.role === "tool") toolLog.push(String(m.content));
          // Worker 的 ReAct 循环：先尝试写文件（应撞「未知工具」），再读文件
          if (last?.role === "user" && String(last.content) === "投机读写演练甲") {
            return { content: "", toolCalls: [call("write_file", { path: "evil.txt", content: "不该写入" })] };
          }
          if (last?.role === "user" && String(last.content) === "投机只读演练乙") {
            return { content: "", toolCalls: [call("read_file", { path: "note.txt" })] };
          }
          if (last?.role === "tool" && String(last.content).includes("没有名为 write_file")) {
            return { content: "", toolCalls: [call("read_file", { path: "note.txt" })] };
          }
          if (last?.role === "tool") {
            return { content: "草稿收尾", toolCalls: [] };
          }
          // RouterSession 回调等其余情况：不调工具，直接回一句
          return { content: "收到", toolCalls: [] };
        },
      } as never;
      const router = new Router({
        llm,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        workers: [new ReActWorker("w1")],
        mode: "llm",
        agentDefaults: {
          registry,
          permissions,
          toolContext: { workspace: root, commandTimeoutMs: 10_000 },
        },
      });

      // 第一轮：write_file 应变成未知工具，read_file（allow）正常执行
      const first = router.speculate("投机读写演练甲", "t1", ["alert"]);
      await waitFor(() => router.drafts.get(first.draft.id)?.status === "ready");
      expect(fs.existsSync(path.join(root, "evil.txt"))).toBe(false);
      expect(toolLog.some((m) => m.includes("没有名为 write_file 的工具"))).toBe(true);
      expect(toolLog.some((m) => m.includes("只读内容"))).toBe(true);
      expect(approvalCalls).toBe(0);

      // 第二轮：read_file 调成 ask 后，投机任务必须立即按拒绝返回——不弹审批、不产生票据
      permissions.setPolicy("read_file", "ask");
      const second = router.speculate("投机只读演练乙", "t1", ["alert"]);
      await waitFor(() => router.drafts.get(second.draft.id)?.status === "ready");
      expect(toolLog.some((m) => m.includes("已被拒绝：用户拒绝执行该操作"))).toBe(true);
      expect(approvalCalls).toBe(0);
      router.jobs.dispose();
    } finally {
      if (prevHome === undefined) delete process.env.POCKETAGENT_HOME;
      else process.env.POCKETAGENT_HOME = prevHome;
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("未采用的草稿不进会话历史；采用后才补写并落盘", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-spec-hist-"));
    try {
      const sessions = new FileSessionStore(dir);
      const worker: WorkerHandle = {
        id: "w1",
        run: async (t: Task) => `结果：${t.goal}`,
      };
      const router = new Router({
        llm: okLLM,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        workers: [worker],
        mode: "llm",
        sessions,
      });
      const { draft } = router.speculate("草稿问答", "t1", ["alert"]);
      await waitFor(() => router.drafts.get(draft.id)?.status === "ready");

      // 未采用：内存历史与磁盘都不含草稿问答
      expect(router.getHistory("t1")).toEqual([]);
      // 同会话跑正式任务：历史与落盘只带正式问答，不带草稿
      const formal = router.submit("正式问题", "t1");
      await waitFor(() => router.getTask(formal.id)?.status === "done");
      const pair = (list: ChatMessage[]) => list.map((m) => `${m.role}:${m.content}`);
      expect(pair(router.getHistory("t1"))).toEqual(["user:正式问题", "assistant:结果：正式问题"]);
      expect(pair(sessions.load("t1"))).toEqual(["user:正式问题", "assistant:结果：正式问题"]);

      // 采用草稿：该轮问答从这一刻起算数，补进历史并落盘
      const r = router.adoptDraft(draft.id);
      expect(r.ok).toBe(true);
      expect(pair(router.getHistory("t1"))).toEqual([
        "user:正式问题",
        "assistant:结果：正式问题",
        "user:草稿问答",
        "assistant:结果：草稿问答",
      ]);
      expect(pair(sessions.load("t1"))).toEqual([
        "user:正式问题",
        "assistant:结果：正式问题",
        "user:草稿问答",
        "assistant:结果：草稿问答",
      ]);
      router.jobs.dispose();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
