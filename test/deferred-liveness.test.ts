import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApprovalBroker,
  DeferredCheckpointStore,
  DurableEventInbox,
  InMemoryLongTerm,
  InMemoryWorking,
  PermissionManager,
  ReActWorker,
  Router,
  ToolRegistry,
  createEvent,
  type ChatMessage,
  type ChatOptions,
  type ChatResponse,
  type LLM,
  type ModelHub,
  type ToolCall,
} from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
let previousHome: string | undefined;

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(check: () => boolean, label = "condition", timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

class FnLLM implements LLM {
  calls: ChatMessage[][] = [];
  constructor(private readonly fn: (messages: ChatMessage[], index: number) => ChatResponse | Promise<ChatResponse>) {}
  async complete(): Promise<string> {
    return "";
  }
  async chat(messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
    this.calls.push(messages.map((m) => ({ ...m })));
    return await this.fn(messages, this.calls.length - 1);
  }
}

function call(name: string, args: Record<string, unknown>, id: string): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function lastUserContent(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return String(messages[i].content ?? "");
  }
  return "";
}

function toolMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m) => m.role === "tool");
}

beforeEach(() => {
  previousHome = process.env.POCKETAGENT_HOME;
  process.env.POCKETAGENT_HOME = tempDir("pa-deferred-live-home-");
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.POCKETAGENT_HOME;
  else process.env.POCKETAGENT_HOME = previousHome;
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
});

describe("延迟审批恢复不阻塞常驻调度会话", () => {
  it("审批事件完成排程后即释放 RouterSession；恢复中的长任务运行期间仍能处理其它会话事件", async () => {
    const workspace = tempDir("pa-deferred-live-ws-");
    const store = new DeferredCheckpointStore();
    const eventInbox = new DurableEventInbox(path.join(tempDir("pa-deferred-live-state-"), "inbox.json"));
    const approvals = new ApprovalBroker({ timeoutMs: 10_000 });
    cleanups.push(() => approvals.closeAll());

    const permissions = new PermissionManager(
      { write_file: "ask", read_file: "allow" },
      async (req, ctx) => approvals.defer(req, ctx),
      { blockingApproval: async (req, ctx) => approvals.request(req, ctx) },
    );

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let resumed = false;
    const workerLlm = new FnLLM(async (messages) => {
      if (toolMessages(messages).length === 0) {
        return {
          content: "",
          toolCalls: [call("write_file", { path: "slow.txt", content: "approved" }, "c_write")],
        };
      }
      // 放行后继续执行：这里模拟一个长任务，在门打开前一直占用 Worker
      resumed = true;
      await gate;
      return { content: "长任务完成。", toolCalls: [] };
    });
    const routerLlm = new FnLLM((messages) => {
      if (messages[messages.length - 1]?.role === "tool") return { content: "", toolCalls: [] };
      const incoming = lastUserContent(messages);
      // 注意：现场提醒里会列出历史消息摘要，回调批次也可能带出旧文本；
      // 因此先按本轮 callback/新事件判断，再回退到首次派活分支。
      if (incoming.includes("来源=callback") && incoming.includes("任务完成")) {
        return { content: "长任务结果已转述。", toolCalls: [] };
      }
      if (incoming.includes("顺便问一下")) {
        return { content: "另一个会话的问题已直接回答。", toolCalls: [] };
      }
      if (incoming.includes("开始长任务")) {
        return {
          content: "",
          toolCalls: [call("dispatch_worker", { goal: "执行长任务", threadId: "work", modelTier: "smart" }, "c_dispatch")],
        };
      }
      return { content: "ok", toolCalls: [] };
    });
    const hub = {
      forRole: () => routerLlm,
      resolve: () => workerLlm,
    } as unknown as ModelHub;

    const replies: string[] = [];
    const router = new Router({
      llm: routerLlm,
      modelHub: hub,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
      contextBudget: false,
      deferredApprovals: store,
      onCancelDeferred: (id) => approvals.cancelDeferred(id),
      eventInbox,
      onReply: (text) => replies.push(text),
      agentDefaults: {
        registry: new ToolRegistry(),
        permissions,
        toolContext: { workspace, commandTimeoutMs: 5000 },
        maxSteps: 6,
      },
    });
    cleanups.push(() => approvals.closeAll());
    approvals.onEvent((ev) => {
      if (ev.type === "resolved" && ev.ticket.deferred) router.notifyApprovalResolved(ev.ticket);
    });

    router.post(createEvent("user", "开始长任务", { threadId: "ui-work", triggerId: "live-user-1" }));
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    const ticket = approvals.listPending()[0];
    const task = router.listTasks().find((t) => t.threadId === "work")!;
    expect(task.status).toBe("blocked");

    // 放行：审批事件先进入 Inbox，RouterSession 确定性排程恢复任务
    approvals.decide(ticket.id, "allow");
    await waitFor(() => resumed, "worker resumed after approval");
    await waitFor(() => eventInbox.pendingEvents().length === 0, "approval event done");
    expect(router.listTasks().find((t) => t.id === task.id)?.status).toBe("running");

    // 恢复中的长任务仍在跑（门未开），此时另一会话的新事件必须能被 RouterSession 立即处理
    router.post(createEvent("user", "顺便问一下天气", { threadId: "ui-chat", triggerId: "live-user-2" }));
    await waitFor(
      () => replies.includes("另一个会话的问题已直接回答。"),
      "other event answered while resumed task still running",
    );
    expect(router.listTasks().find((t) => t.id === task.id)?.status).toBe("running");
    expect(fs.existsSync(path.join(workspace, "slow.txt"))).toBe(true);

    // 释放长任务，完成收尾
    releaseGate();
    await waitFor(() => router.listTasks().find((t) => t.id === task.id)?.status === "done", "task done");
    await waitFor(() => !router.isBusy(), "router idle");
    await tick(10);
  });
});
