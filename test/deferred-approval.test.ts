/**
 * 延迟审批 · Deferred tool call 验收
 *
 * 目标：ask 级工具触发时不再把 Worker 挂死——保存 ReAct 检查点、结束本轮 Run、释放 Worker，
 * 审批结果作为事件回到持久 Inbox（或 program 模式直接恢复）后，恢复同一个任务/会话继续执行。
 *
 * 覆盖：
 *  1. defer 不阻塞：任务 blocked、Worker 释放给其它会话；原文件未写入；票据带 taskId/threadId；
 *  2. allow 恢复（llm 模式 + eventInbox）：审批事件走确定性处理、不调模型、不进会话主干；
 *     原任务恢复写文件恰好一次、同线程后续任务串行、回复路由正常、检查点清理；
 *  3. always / deny 语义；
 *  4. 同一 assistant message 并行调用：只执行一次、顺序正确、已完成调用不重复；
 *  5. 超时与取消：票据 expired/cancelled、按 deny 收尾、迟到 decide 返回 null、不写文件；
 *  6. 重启恢复：未决票据可见并 POST 放行、离线过期票据按 deny 收尾、已 decided 未恢复可恢复、孤儿清理；
 *  7. 旧阻塞式 request()/closeAll 与权限复核回归；
 *  8. blocked 期间 steer/排队任务不并发、不同会话仍并行。
 *
 * 所有测试使用临时目录 + 注入时钟/短超时 + 假 LLM，不触碰真实 ~/.pocketagent。
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApprovalBroker,
  DurableEventInbox,
  InMemoryLongTerm,
  InMemoryWorking,
  PermissionManager,
  ReActWorker,
  Router,
  ToolRegistry,
  createEvent,
  startServer,
  type ApprovalTicket,
  type ChatMessage,
  type ChatOptions,
  type ChatResponse,
  type LLM,
  type ModelHub,
  type RunOptions,
  type Task,
  type ToolCall,
  type ToolEvent,
} from "../src/index.js";
import {
  DeferredCheckpointStore,
  hashApprovalArgs,
  type DeferredCheckpoint,
} from "../src/deferred-checkpoints.js";
import type { DeferredResumeState } from "../src/agent.js";

const cleanups: (() => void | Promise<void>)[] = [];
let previousHome: string | undefined;

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, label = "condition", timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`);
    await tick(5);
  }
}

/** 追踪 broker 清理：默认 closeAll 失败关闭（测试结束时未决票据不会把用例挂住） */
function trackBroker(approvals: ApprovalBroker): ApprovalBroker {
  cleanups.push(() => approvals.closeAll());
  return approvals;
}

/** serve 同款接线：resolved 的 deferred 票据回到 Router */
function wireApprovals(router: Router, approvals: ApprovalBroker): () => void {
  return approvals.onEvent((ev) => {
    if (ev.type === "resolved" && ev.ticket.deferred) router.notifyApprovalResolved(ev.ticket);
  });
}

beforeEach(() => {
  previousHome = process.env.POCKETAGENT_HOME;
  process.env.POCKETAGENT_HOME = tempDir("pa-deferred-home-");
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.POCKETAGENT_HOME;
  else process.env.POCKETAGENT_HOME = previousHome;
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // 清理失败不影响后续用例
    }
  }
});

// ---------------------------------------------------------------------------
// 假 LLM / 工具调用辅助
// ---------------------------------------------------------------------------

class FnLLM implements LLM {
  calls: ChatMessage[][] = [];

  constructor(
    private readonly fn: (
      messages: ChatMessage[],
      index: number,
    ) => ChatResponse | Promise<ChatResponse>,
  ) {}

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

function toolMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter((m) => m.role === "tool");
}

function lastUserContent(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return String(messages[i].content ?? "");
  }
  return "";
}

function lastToolContent(messages: ChatMessage[]): string {
  const tools = toolMessages(messages);
  return String(tools[tools.length - 1]?.content ?? "");
}

function makePermissions(
  approvals: ApprovalBroker,
  policies: Record<string, "allow" | "ask" | "deny"> = {
    write_file: "ask",
    read_file: "allow",
    run_shell: "ask",
  },
): PermissionManager {
  return new PermissionManager(policies, async (req, ctx) => approvals.defer(req, ctx), {
    blockingApproval: async (req, ctx) => approvals.request(req, ctx),
  });
}

/** 让 Router 的调度模型（fast）与执行模型（resolve）使用不同的假 LLM */
function makeHub(routerLlm: LLM, workerLlm: LLM): ModelHub {
  return {
    forRole(role: string) {
      return role === "vision" ? workerLlm : routerLlm;
    },
    resolve() {
      return workerLlm;
    },
  } as unknown as ModelHub;
}

interface ProgramRouterOpts {
  workspace: string;
  workerLlm: LLM;
  approvals: ApprovalBroker;
  store: DeferredCheckpointStore;
  permissions?: PermissionManager;
  workers?: number;
  onReply?: (text: string) => void;
  onToolEvent?: (event: ToolEvent) => void;
}

function makeProgramRouter(opts: ProgramRouterOpts): { router: Router; permissions: PermissionManager } {
  const permissions = opts.permissions ?? makePermissions(opts.approvals);
  const router = new Router({
    llm: opts.workerLlm,
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers: Array.from({ length: opts.workers ?? 1 }, (_, i) => new ReActWorker(`w${i + 1}`)),
    mode: "program",
    contextBudget: false,
    deferredApprovals: opts.store,
    onCancelDeferred: (id) => {
      opts.approvals.cancelDeferred(id);
    },
    agentDefaults: {
      registry: new ToolRegistry(),
      permissions,
      toolContext: { workspace: opts.workspace, commandTimeoutMs: 5000 },
      maxSteps: 6,
      ...(opts.onToolEvent ? { onToolEvent: opts.onToolEvent } : {}),
    },
    ...(opts.onReply ? { onReply: (text: string) => opts.onReply?.(text) } : {}),
  });
  return { router, permissions };
}

/** 只做一次写文件的 Worker 模型：首次吐 write_file，拿到工具结果后收尾 */
function writeFileThenFinalLLM(opts: {
  path: string;
  content: string;
  final?: string;
  /** 收到拒绝结果时的收尾文案（默认把拒绝原因带出来） */
  onDenied?: (toolOutput: string) => string;
}): FnLLM {
  return new FnLLM((messages) => {
    const tools = toolMessages(messages);
    if (tools.length === 0) {
      return {
        content: "",
        toolCalls: [call("write_file", { path: opts.path, content: opts.content }, "c_write")],
      };
    }
    const out = String(tools[tools.length - 1]?.content ?? "");
    if (out.includes("已被拒绝")) {
      return {
        content: opts.onDenied ? opts.onDenied(out) : `已放弃写入。${out.slice(0, 80)}`,
        toolCalls: [],
      };
    }
    return { content: opts.final ?? "文件已写入。", toolCalls: [] };
  });
}

// ---------------------------------------------------------------------------
// 1. defer 不阻塞：任务 blocked、Worker 释放、其它会话继续；文件未写入；票据归属正确
// ---------------------------------------------------------------------------

describe("延迟审批：挂起不占 Worker", () => {
  it("ask 级 write_file 触发后任务变 blocked、Worker 空闲给其它会话；原文件未写入，票据带 taskId/threadId", async () => {
    const workspace = tempDir("pa-def-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const workerLlm = new FnLLM((messages) => {
      const goal = lastUserContent(messages);
      if (goal.includes("写第一份")) {
        if (toolMessages(messages).length === 0) {
          return {
            content: "",
            toolCalls: [call("write_file", { path: "a.txt", content: "hello-defer" }, "c_write")],
          };
        }
        return { content: "第一份已写入。", toolCalls: [] };
      }
      return { content: "另一件事完成。", toolCalls: [] };
    });
    const { router } = makeProgramRouter({ workspace, workerLlm, approvals, store, workers: 1 });
    cleanups.push(wireApprovals(router, approvals));

    // 1 个 Worker：挂起后必须释放，否则另一会话的任务永远跑不了
    const taskA = router.submit("写第一份到 a.txt", "thread-a");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => taskA.status === "blocked", "task blocked");
    const ticket = approvals.listPending()[0];
    expect(ticket.deferred).toBe(true);
    expect(ticket.tool).toBe("write_file");
    expect(ticket.taskId).toBe(taskA.id);
    expect(ticket.threadId).toBe("thread-a");
    // 原文件此时未写入
    expect(fs.existsSync(path.join(workspace, "a.txt"))).toBe(false);
    // 检查点已落盘（内存 store）并能按 ticketId 取到
    const record = store.get(ticket.id);
    expect(record?.status).toBe("pending");
    expect(record?.task.id).toBe(taskA.id);
    expect(record?.task.threadId).toBe("thread-a");
    expect(record?.argsHash).toBe(hashApprovalArgs(ticket.args));
    // blocked 计入活跃：任务表/会话表可见，UI 仍忙（等待授权）
    expect(router.isBusy()).toBe(true);
    expect(router.listThreads()).toContain("thread-a");
    expect(taskA.waitingFor).toContain("write_file");
    const stageView = router.stages().find((s) => s.task.id === taskA.id)?.view;
    expect(stageView?.stage).toBe("waiting_approval");
    expect(stageView?.label).toBe("待授权");
    expect(stageView?.needsPerson).toBe(true);
    expect(stageView?.waitingFor).toContain("write_file");

    // 另一会话的任务在审批等待期间能跑完（单 Worker 证明槽位已释放）
    const taskB = router.submit("另一件事", "thread-b");
    await waitFor(() => taskB.status === "done", "other thread done");
    expect(taskB.result).toBe("另一件事完成。");
    expect(fs.existsSync(path.join(workspace, "a.txt"))).toBe(false);

    // 放行后恢复同一任务，写入恰好一次、任务 done、检查点清理
    const resolved = approvals.decide(ticket.id, "allow");
    expect(resolved?.status).toBe("resolved");
    await waitFor(() => taskA.status === "done", "task done");
    expect(taskA.result).toBe("第一份已写入。");
    expect(fs.readFileSync(path.join(workspace, "a.txt"), "utf8")).toBe("hello-defer");
    expect(store.get(ticket.id)).toBeUndefined();
    expect(store.size).toBe(0);
    expect(taskA.waitingFor).toBeUndefined();
    await waitFor(() => !router.isBusy(), "router idle");
  });
});

// ---------------------------------------------------------------------------
// 2. allow 恢复（llm 模式 + eventInbox）：确定性处理、不调模型、同线程串行、回复路由正常
// ---------------------------------------------------------------------------

describe("延迟审批：llm 模式经持久 Inbox 恢复", () => {
  it("审批事件进入 eventInbox 并确定性恢复；不因审批事件调模型、不写会话主干；同线程后续任务在恢复后按序执行", async () => {
    const workspace = tempDir("pa-def-llm-ws-");
    const stateDir = tempDir("pa-def-llm-state-");
    const deferredPath = path.join(stateDir, "deferred.json");
    const inboxPath = path.join(stateDir, "router-inbox.json");
    const store = new DeferredCheckpointStore(deferredPath);
    const eventInbox = new DurableEventInbox(inboxPath);
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));

    const routerCalls: string[] = [];
    const routerLlm = new FnLLM((messages) => {
      const joined = JSON.stringify(messages);
      routerCalls.push(joined);
      // 调度工具返回后的那一轮：保持安静，别重复 dispatch
      if (messages[messages.length - 1]?.role === "tool") return { content: "", toolCalls: [] };
      const incoming = lastUserContent(messages);
      if (incoming.includes("来源=callback") && incoming.includes("任务完成")) {
        return { content: "已完成 a.txt 的写入并确认。", toolCalls: [] };
      }
      if (incoming.includes("请帮我写")) {
        return {
          content: "",
          toolCalls: [
            call("dispatch_worker", { goal: "写入 a.txt", threadId: "work", modelTier: "smart" }, "c_dispatch"),
          ],
        };
      }
      return { content: "ok", toolCalls: [] };
    });
    const workerLlm = new FnLLM((messages) => {
      const goal = lastUserContent(messages);
      if (goal.includes("补充要求")) {
        return { content: "补充要求也完成了。", toolCalls: [] };
      }
      if (goal.includes("写入 a.txt")) {
        if (toolMessages(messages).length === 0) {
          return {
            content: "",
            toolCalls: [call("write_file", { path: "a.txt", content: "approved-llm" }, "c_write")],
          };
        }
        return { content: "a.txt 已写入。", toolCalls: [] };
      }
      return { content: "ok", toolCalls: [] };
    });

    const replies: { text: string; threadId: string }[] = [];
    const turns: { batch: number; steps: number; replied: boolean; dispatched: string[] }[] = [];
    const statusLog: { taskId: string; status: string; at: number }[] = [];
    const permissions = makePermissions(approvals);
    const router = new Router({
      llm: routerLlm,
      modelHub: makeHub(routerLlm, workerLlm),
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1"), new ReActWorker("w2")],
      mode: "llm",
      contextBudget: false,
      deferredApprovals: store,
      onCancelDeferred: (id) => {
        approvals.cancelDeferred(id);
      },
      eventInbox,
      onReply: (text) => replies.push({ text, threadId: "unknown" }),
      onRouterTurn: (info) => turns.push({ ...info }),
      agentDefaults: {
        registry: new ToolRegistry(),
        permissions,
        toolContext: { workspace, commandTimeoutMs: 5000 },
        maxSteps: 6,
      },
    });
    router.onTaskChange((task) => {
      statusLog.push({ taskId: task.id, status: task.status, at: Date.now() });
    });
    cleanups.push(wireApprovals(router, approvals));

    router.post(
      createEvent("user", "请帮我写 a.txt", {
        threadId: "ui-work",
        triggerId: "user-write-1",
      }),
    );
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(
      () => router.listTasks().some((t) => t.threadId === "work" && t.status === "blocked"),
      "task blocked",
    );
    const task = router.listTasks().find((t) => t.threadId === "work")!;
    expect(task.originThreadId).toBe("ui-work");
    const ticket = approvals.listPending()[0];
    expect(ticket.taskId).toBe(task.id);
    expect(ticket.threadId).toBe("work");
    expect(fs.existsSync(path.join(workspace, "a.txt"))).toBe(false);

    // 初始调度只用了一次模型（RouterSession）；Worker 一次（吐 write_file 后被挂起）
    // 初始用户批次：dispatch 调用 + 拿到工具返回后的一次收尾（空回复），共 2 次
    await waitFor(() => routerLlm.calls.length === 2, "dispatch turn settled");
    expect(workerLlm.calls.length).toBe(1);
    // 用户事件已标 done；此时还没有审批事件
    await waitFor(() => eventInbox.stats().pending === 0, "user event done");
    expect(eventInbox.list().some((e) => e.key === "approval_" + ticket.id)).toBe(false);

    // blocked 期间对同一任务 steer：只排队、不并发执行
    expect(router.steerTask(task.id, "把备注也写上")).toBe(true);
    const followUp = router.listTasks().find((t) => t.goal.includes("补充要求"));
    expect(followUp).toBeDefined();
    expect(followUp?.status).toBe("queued");
    await tick(30);
    expect(followUp?.status).toBe("queued");
    expect(workerLlm.calls.length).toBe(1);

    // blocked 期间同一 Worker 会话的 Fast Path 事件（程序直投订阅者）：只排成 queued，
    // 不会并发起任务，也不覆盖“等待授权”的思考态
    router.post(createEvent("user", "再补一句", { threadId: "work", triggerId: "fast-path-1" }));
    const fastTask = router.listTasks().find((t) => t.goal === "再补一句");
    expect(fastTask).toBeDefined();
    expect(fastTask?.status).toBe("queued");
    expect(fastTask?.threadId).toBe("work");
    // 等待授权提示挂在前端会话（任务 originThreadId）上，Fast Path 事件不会把它覆盖成“正在思考…”
    expect(router.getThreadThinking("ui-work")).toContain("等待授权");
    await tick(30);
    expect(fastTask?.status).toBe("queued");
    expect(workerLlm.calls.length).toBe(1);

    const routerCallsBeforeApproval = routerLlm.calls.length;
    const turnsBeforeApproval = turns.length;

    // 用户点允许：审批结果作为 callback 事件进入持久 Inbox，由 RouterSession 确定性处理
    expect(approvals.decide(ticket.id, "allow")?.status).toBe("resolved");
    await waitFor(() => task.status === "done", "task done");
    await waitFor(() => followUp?.status === "done", "follow-up done", 4000);
    await waitFor(() => fastTask?.status === "done", "fast-path follow-up done", 4000);
    await waitFor(() => eventInbox.stats().pending === 0, "all events done", 4000);
    await waitFor(() => !router.isBusy(), "router idle", 4000);

    // 1) 文件写入恰好一次（Worker 恢复后不再询问，也不再吐一次 write_file）
    expect(fs.readFileSync(path.join(workspace, "a.txt"), "utf8")).toBe("approved-llm");
    // 原任务初始(1) + 原任务恢复后收尾(1) + steer follow-up(1) + Fast Path follow-up(1)
    expect(workerLlm.calls.length).toBe(4);
    const resumedContext = workerLlm.calls[1];
    expect(toolMessages(resumedContext).map((m) => m.tool_call_id)).toEqual(["c_write"]);
    expect(resumedContext.some((m) => m.role === "assistant" && m.tool_calls?.length)).toBe(true);

    // 2) 审批事件进入持久 Inbox 并被标 done；审批事件没有让 RouterSession 调模型
    const inboxEntries = eventInbox.list();
    const approvalEntry = inboxEntries.find((e) => e.key === `approval_${ticket.id}`);
    expect(approvalEntry).toBeDefined();
    expect(approvalEntry?.status).toBe("done");
    expect(approvalEntry?.event.source).toBe("callback");
    expect(approvalEntry?.event.meta?.kind).toBe("approval_decision");
    expect(approvalEntry?.event.meta?.ticketId).toBe(ticket.id);
    expect(approvalEntry?.event.meta?.taskId).toBe(task.id);
    expect(approvalEntry?.event.meta?.decision).toBe("allow");
    // 审批事件绝不渲染给模型：Router 的所有模型请求里都不应出现审批事件文本/triggerId
    for (const joined of routerCalls) {
      expect(joined).not.toContain("approval_");
      expect(joined).not.toContain("审批结果");
    }
    // 审批批次：0 步模型调用、replied=false、batch=1 的 onTurn 出现过
    const approvalTurn = turns.slice(turnsBeforeApproval).find((t) => t.steps === 0 && t.replied === false);
    expect(approvalTurn).toBeDefined();
    expect(approvalTurn?.batch).toBe(1);
    expect(approvalTurn?.dispatched).toEqual([]);
    // 审批处理没有多出一次模型调用：新增调用都来自三个任务完成 callback 的转述
    expect(routerLlm.calls.length).toBeGreaterThan(routerCallsBeforeApproval);
    expect(routerLlm.calls.length - routerCallsBeforeApproval).toBe(3);
    // 会话主干里没有审批事件
    const trunk = router.getConversation("ui-work").map((m) => m.content ?? "").join("\n");
    expect(trunk).not.toContain("审批结果");
    expect(trunk).not.toContain("approval_");

    // 3) 回复路由回原前端会话
    expect(replies.some((r) => r.text.includes("已完成 a.txt 的写入并确认"))).toBe(true);
    expect(router.getConversation("ui-work").some((m) => m.content?.includes("已完成 a.txt 的写入并确认"))).toBe(true);

    // 4) 同线程串行：follow-up 只在原任务恢复完成（done）之后才 running，两任务不重叠
    const taskDoneAt = statusLog.findIndex((s) => s.taskId === task.id && s.status === "done");
    const followRunningAt = statusLog.findIndex((s) => s.taskId === followUp!.id && s.status === "running");
    const followDoneAt = statusLog.findIndex((s) => s.taskId === followUp!.id && s.status === "done");
    expect(taskDoneAt).toBeGreaterThanOrEqual(0);
    expect(followRunningAt).toBeGreaterThan(taskDoneAt);
    expect(followDoneAt).toBeGreaterThan(followRunningAt);
    const fastRunningAt = statusLog.findIndex((s) => s.taskId === fastTask!.id && s.status === "running");
    const fastDoneAt = statusLog.findIndex((s) => s.taskId === fastTask!.id && s.status === "done");
    expect(fastRunningAt).toBeGreaterThan(followDoneAt);
    expect(fastDoneAt).toBeGreaterThan(fastRunningAt);

    // 5) 检查点与 blocked 标记清理
    expect(store.get(ticket.id)).toBeUndefined();
    expect(store.size).toBe(0);
    expect(task.status).toBe("done");
    expect(task.waitingFor).toBeUndefined();
    expect(task.stoppedByPerson).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. always / deny
// ---------------------------------------------------------------------------

describe("延迟审批：always 与 deny", () => {
  it("always：同一 assistant message 的第二个 write_file 不再询问，后续任务的同名工具也直接放行", async () => {
    const workspace = tempDir("pa-def-always-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const requested: string[] = [];
    approvals.onEvent((ev) => {
      if (ev.type === "requested") requested.push(ev.ticket.id);
    });
    const workerLlm = new FnLLM((messages) => {
      const goal = lastUserContent(messages);
      const tools = toolMessages(messages);
      if (goal.includes("写两份文件")) {
        if (tools.length === 0) {
          return {
            content: "",
            toolCalls: [
              call("write_file", { path: "a.txt", content: "A" }, "c_a"),
              call("write_file", { path: "b.txt", content: "B" }, "c_b"),
            ],
          };
        }
        return { content: "两份都写好了。", toolCalls: [] };
      }
      if (goal.includes("写第三份")) {
        if (tools.length === 0) {
          return {
            content: "",
            toolCalls: [call("write_file", { path: "c.txt", content: "C" }, "c_c")],
          };
        }
        return { content: "第三份也写好了。", toolCalls: [] };
      }
      return { content: "ok", toolCalls: [] };
    });
    const { router, permissions } = makeProgramRouter({
      workspace,
      workerLlm,
      approvals,
      store,
      workers: 2,
    });
    cleanups.push(wireApprovals(router, approvals));

    const task1 = router.submit("写两份文件 a.txt 与 b.txt", "thread-always");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => task1.status === "blocked", "blocked");
    // 并行两个调用只有第一个被挂起：第二个尚未执行，等待恢复
    expect(fs.existsSync(path.join(workspace, "a.txt"))).toBe(false);
    expect(fs.existsSync(path.join(workspace, "b.txt"))).toBe(false);
    const ticket = approvals.listPending()[0];
    expect(ticket.tool).toBe("write_file");

    expect(approvals.decide(ticket.id, "always")?.decision).toBe("always");
    await waitFor(() => task1.status === "done", "task1 done");
    expect(fs.readFileSync(path.join(workspace, "a.txt"), "utf8")).toBe("A");
    expect(fs.readFileSync(path.join(workspace, "b.txt"), "utf8")).toBe("B");
    // always 写进同一个 PermissionManager 实例的 sessionAllow
    expect(permissions.listSessionAllowed()).toContain("write_file");
    // 整个恢复只产生过一张票据：第二个并行调用走 check 时被 sessionAllow 直接放行
    expect(requested).toHaveLength(1);
    expect(approvals.listPending()).toHaveLength(0);

    // 后续任务的同名工具不再询问（sessionAllow 按 threadId 隔离，同一会话内生效）
    const task2 = router.submit("写第三份 c.txt", "thread-always");
    await waitFor(() => task2.status === "done", "task2 done");
    expect(fs.readFileSync(path.join(workspace, "c.txt"), "utf8")).toBe("C");
    expect(requested).toHaveLength(1);
    expect(workerLlm.calls.length).toBe(4); // task1 初始 + task1 恢复 + task2 初始 + task2 收尾
  });

  it("deny：工具不执行、模型收到拒绝原因并正常收尾，任务不永久 blocked", async () => {
    const workspace = tempDir("pa-def-deny-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const workerLlm = writeFileThenFinalLLM({
      path: "denied.txt",
      content: "should-not-exist",
      onDenied: (out) => `模型收到拒绝并收尾：${out}`,
    });
    const { router } = makeProgramRouter({ workspace, workerLlm, approvals, store });
    cleanups.push(wireApprovals(router, approvals));

    const task = router.submit("写入 denied.txt", "thread-deny");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => task.status === "blocked", "blocked");
    const ticket = approvals.listPending()[0];
    expect(approvals.decide(ticket.id, "deny")?.status).toBe("resolved");
    await waitFor(() => task.status === "done", "task done");

    expect(fs.existsSync(path.join(workspace, "denied.txt"))).toBe(false);
    expect(task.status).toBe("done");
    expect(task.result).toContain("已被拒绝");
    expect(task.result).toContain("用户拒绝");
    expect(store.size).toBe(0);
    // Worker 收到拒绝结果后确实又进行了一轮模型调用收尾
    expect(workerLlm.calls.length).toBe(2);
    expect(lastToolContent(workerLlm.calls[1])).toContain("已被拒绝");
    await waitFor(() => !router.isBusy(), "router idle");
  });
});

// ---------------------------------------------------------------------------
// 4. 同一 assistant message 多工具并行：只执行一次、顺序正确、已完成不重复
// ---------------------------------------------------------------------------

describe("延迟审批：并行工具调用", () => {
  it("第一个需审批调用被 defer，已完成的前序调用不重复；恢复后按序执行 pendingCalls 恰好一次", async () => {
    const workspace = tempDir("pa-def-par-ws-");
    fs.writeFileSync(path.join(workspace, "a.txt"), "AAA", "utf8");
    fs.writeFileSync(path.join(workspace, "c.txt"), "CCC", "utf8");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const events: string[] = [];
    const workerLlm = new FnLLM((messages) => {
      const tools = toolMessages(messages);
      if (tools.length === 0) {
        return {
          content: "",
          toolCalls: [
            call("read_file", { path: "a.txt" }, "c_read_a"),
            call("write_file", { path: "b.txt", content: "BBB" }, "c_write_b"),
            call("read_file", { path: "c.txt" }, "c_read_c"),
          ],
        };
      }
      return { content: "并行调用全部完成。", toolCalls: [] };
    });
    const { router } = makeProgramRouter({
      workspace,
      workerLlm,
      approvals,
      store,
      onToolEvent: (e) => events.push(`${e.phase}:${e.tool}`),
    });
    cleanups.push(wireApprovals(router, approvals));

    const task = router.submit("读 a 写 b 读 c", "thread-par");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => task.status === "blocked", "blocked");

    // 挂起前：a.txt 已读、b.txt 未写、c.txt 未读（同一条 assistant message 中排在后面的调用都还没跑）
    expect(events).toEqual([
      "request:read_file",
      "allowed:read_file",
      "done:read_file",
      "request:write_file",
      "deferred:write_file",
    ]);
    expect(fs.existsSync(path.join(workspace, "b.txt"))).toBe(false);
    const ticket = approvals.listPending()[0];
    const record = store.get(ticket.id)!;
    expect(record.resume.pendingCalls.map((c) => c.id)).toEqual(["c_write_b", "c_read_c"]);
    // 检查点 messages 里已包含 assistant tool_calls 与已完成的前序 read_file 结果
    expect(toolMessages(record.resume.messages).map((m) => m.tool_call_id)).toEqual(["c_read_a"]);

    expect(approvals.decide(ticket.id, "allow")?.status).toBe("resolved");
    await waitFor(() => task.status === "done", "task done");
    expect(fs.readFileSync(path.join(workspace, "b.txt"), "utf8")).toBe("BBB");

    // 恢复后：write b 经 checkResolved 复核后执行一次，随后 read c 正常走权限闸门执行一次
    expect(events).toEqual([
      "request:read_file",
      "allowed:read_file",
      "done:read_file",
      "request:write_file",
      "deferred:write_file",
      "request:write_file",
      "allowed:write_file",
      "done:write_file",
      "request:read_file",
      "allowed:read_file",
      "done:read_file",
    ]);
    // 无任何重复执行：read_file 总共 2 次（a 与 c 各一次），write_file 1 次
    expect(events.filter((e) => e === "done:read_file")).toHaveLength(2);
    expect(events.filter((e) => e === "done:write_file")).toHaveLength(1);

    // 模型恢复后拿到的工具结果顺序与原调用一致，没有重复的 tool 消息
    expect(workerLlm.calls.length).toBe(2);
    const toolIds = toolMessages(workerLlm.calls[1]).map((m) => m.tool_call_id);
    expect(toolIds).toEqual(["c_read_a", "c_write_b", "c_read_c"]);
    expect(new Set(toolIds).size).toBe(3);
    expect(task.result).toBe("并行调用全部完成。");
    expect(store.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 5. 超时 / 取消
// ---------------------------------------------------------------------------

describe("延迟审批：超时与取消", () => {
  it("超时：票据 expired/timeout 并按 deny 恢复收尾，工具不执行、不写文件，后续同线程任务可继续", async () => {
    const workspace = tempDir("pa-def-timeout-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 40 }));
    const workerLlm = new FnLLM((messages) => {
      const tools = toolMessages(messages);
      if (lastUserContent(messages).includes("超时写入")) {
        if (tools.length === 0) {
          return {
            content: "",
            toolCalls: [call("write_file", { path: "timeout.txt", content: "bad" }, "c_write")],
          };
        }
        return { content: `超时收尾：${String(tools[tools.length - 1].content).slice(0, 60)}`, toolCalls: [] };
      }
      return { content: "后续任务完成。", toolCalls: [] };
    });
    const { router } = makeProgramRouter({ workspace, workerLlm, approvals, store });
    cleanups.push(wireApprovals(router, approvals));

    const task = router.submit("超时写入 timeout.txt", "thread-timeout");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    const ticket = approvals.listPending()[0];
    // 不 decide：等 broker 超时自动按 deny 结算并恢复收尾
    await waitFor(() => task.status === "done", "timeout task done", 3000);
    expect(task.status).toBe("done");
    expect(task.result).toContain("超时收尾");
    expect(task.result).toContain("拒绝");
    expect(fs.existsSync(path.join(workspace, "timeout.txt"))).toBe(false);
    expect(approvals.listPending()).toHaveLength(0);
    expect(store.size).toBe(0);
    const recent = approvals.listRecent(5).find((t) => t.id === ticket.id);
    expect(recent?.status).toBe("expired");
    expect(recent?.decision).toBe("deny");
    expect(recent?.closedBy).toBe("timeout");
    // 迟到 allow 无效
    expect(approvals.decide(ticket.id, "allow")).toBeNull();
    expect(lastToolContent(workerLlm.calls[1])).toContain("已被拒绝");

    // 后续同线程任务可继续
    const next = router.submit("后续任务", "thread-timeout");
    await waitFor(() => next.status === "done", "next task done");
    expect(next.result).toBe("后续任务完成。");
  });

  it("取消：abortTask 撤销票据、清理检查点，迟到 decide 返回 null，不恢复不执行；同线程后续任务可继续", async () => {
    const workspace = tempDir("pa-def-cancel-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const workerLlm = new FnLLM((messages) => {
      if (lastUserContent(messages).includes("取消写入")) {
        if (toolMessages(messages).length === 0) {
          return {
            content: "",
            toolCalls: [call("write_file", { path: "cancelled.txt", content: "bad" }, "c_write")],
          };
        }
        return { content: "不应该恢复到这里。", toolCalls: [] };
      }
      return { content: "取消后的任务完成。", toolCalls: [] };
    });
    const { router } = makeProgramRouter({ workspace, workerLlm, approvals, store });
    cleanups.push(wireApprovals(router, approvals));

    const task = router.submit("取消写入 cancelled.txt", "thread-cancel");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => task.status === "blocked", "blocked");
    const ticket = approvals.listPending()[0];
    expect(store.get(ticket.id)).toBeDefined();

    expect(router.abortTask(task.id, "用户取消任务")).toBe(true);
    expect(task.status).toBe("failed");
    expect(task.result).toBe("用户取消任务");
    expect(task.stoppedByPerson).toBe(true);
    expect(task.waitingFor).toBeUndefined();
    expect(approvals.listPending()).toHaveLength(0);
    expect(store.size).toBe(0);
    // 取消后迟到 allow 是 404/null，且绝不恢复执行
    expect(approvals.decide(ticket.id, "allow")).toBeNull();
    const recent = approvals.listRecent(5).find((t) => t.id === ticket.id);
    expect(recent?.status).toBe("expired");
    expect(recent?.decision).toBe("deny");
    expect(recent?.closedBy).toBe("cancelled");
    await tick(40);
    expect(fs.existsSync(path.join(workspace, "cancelled.txt"))).toBe(false);
    expect(workerLlm.calls.length).toBe(1); // 只有挂起前那次，没有恢复后的模型调用
    expect(task.status).toBe("failed");

    // 后续同线程任务可继续（会话没有被 blocked 卡死）
    const next = router.submit("取消后的任务", "thread-cancel");
    await waitFor(() => next.status === "done", "next task done");
    expect(next.result).toBe("取消后的任务完成。");
    await waitFor(() => !router.isBusy(), "router idle");
  });
});

// ---------------------------------------------------------------------------
// 6. 重启恢复
// ---------------------------------------------------------------------------

describe("延迟审批：重启恢复", () => {
  it("未决票据跨重启可见，POST /approvals/:id 放行后恢复同一任务/会话、工具恰好执行一次；/sync 双轨可见", async () => {
    const workspace = tempDir("pa-def-restart-ws-");
    const stateDir = tempDir("pa-def-restart-state-");
    const persistPath = path.join(stateDir, "approvals.json");
    const deferredPath = path.join(stateDir, "deferred.json");
    const sessionDir = path.join(stateDir, "sessions");

    // --- 第一个进程：任务挂起为 blocked 后“优雅关闭”（保留 deferred 票据且不触发超时） ---
    const store1 = new DeferredCheckpointStore(deferredPath);
    const broker1 = new ApprovalBroker({ persistPath, timeoutMs: 60_000 });
    const worker1 = writeFileThenFinalLLM({ path: "persist.txt", content: "from-restart" });
    const { router: router1 } = makeProgramRouter({
      workspace,
      workerLlm: worker1,
      approvals: broker1,
      store: store1,
    });
    const unsub1 = wireApprovals(router1, broker1);
    const task1 = router1.submit("重启写入 persist.txt", "persist");
    await waitFor(() => broker1.listPending().length === 1, "ticket pending");
    await waitFor(() => task1.status === "blocked", "blocked");
    const ticket = broker1.listPending()[0];
    expect(fs.existsSync(path.join(workspace, "persist.txt"))).toBe(false);
    // 持久化文件已原子写入且权限 0600
    expect(fs.existsSync(persistPath)).toBe(true);
    expect(fs.existsSync(deferredPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(persistPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(deferredPath).mode & 0o777).toBe(0o600);
    }
    const persistedTickets = JSON.parse(fs.readFileSync(persistPath, "utf8")) as {
      tickets: ApprovalTicket[];
    };
    expect(persistedTickets.tickets.map((t) => t.id)).toEqual([ticket.id]);
    expect(persistedTickets.tickets[0].deferred).toBe(true);
    // 模拟进程退出：先摘掉 Router 监听，再优雅关闭（blocking 仍拒绝，deferred 保留 pending/持久化）
    unsub1();
    await tick(10);
    broker1.closeAll({ keepDeferred: true });
    expect(broker1.listPending().map((t) => t.id)).toEqual([ticket.id]);
    expect(JSON.parse(fs.readFileSync(persistPath, "utf8")).tickets).toHaveLength(1);

    // --- 第二个进程：同一 persistPath + deferredPath 新建 Broker/Store/Router ---
    const broker2 = trackBroker(new ApprovalBroker({ persistPath, timeoutMs: 60_000 }));
    expect(broker2.loadWarning).toBeUndefined();
    expect(broker2.listPending().map((t) => t.id)).toEqual([ticket.id]);
    expect(broker2.takeStartupExpired()).toEqual([]);
    const store2 = new DeferredCheckpointStore(deferredPath);
    expect(store2.loadWarning).toBeUndefined();
    expect(store2.get(ticket.id)?.status).toBe("pending");
    expect(store2.get(ticket.id)?.task.id).toBe(task1.id);

    const toolEvents: string[] = [];
    const replyEvents: { threadId: string; text: string }[] = [];
    const worker2 = writeFileThenFinalLLM({
      path: "persist.txt",
      content: "from-restart",
      final: "重启恢复完成。",
    });
    const { router: router2 } = makeProgramRouter({
      workspace,
      workerLlm: worker2,
      approvals: broker2,
      store: store2,
      onToolEvent: (e) => toolEvents.push(`${e.phase}:${e.tool}`),
    });
    const unsub2 = wireApprovals(router2, broker2);
    cleanups.push(unsub2);
    router2.onReplyMessage((ev) => replyEvents.push({ threadId: ev.threadId, text: ev.text }));
    const srv = await startServer({ router: router2, port: 0, approvals: broker2 });
    cleanups.push(() => srv.close());

    // 启动恢复：重建 blocked 任务（同一 id/thread/goal），等待用户答复
    await router2.recoverDeferredApprovals({
      pendingTicketIds: broker2.listPending().map((t) => t.id),
    });
    const restored = router2.getTask(task1.id);
    expect(restored).toBeDefined();
    expect(restored?.status).toBe("blocked");
    expect(restored?.threadId).toBe("persist");
    expect(restored?.goal).toContain("persist.txt");
    expect(restored?.waitingFor).toContain("write_file");
    expect(router2.listTasks().some((t) => t.id === task1.id && t.status === "blocked")).toBe(true);
    expect(router2.isBusy()).toBe(true);
    const stage = router2.stages().find((s) => s.task.id === task1.id)?.view;
    expect(stage?.stage).toBe("waiting_approval");
    expect(stage?.label).toBe("待授权");
    expect(stage?.needsPerson).toBe(true);

    // 双轨：/sync 与 GET /approvals 都能看到 restored 票据与 blocked 任务
    const sync = (await (await fetch(`${srv.url}/sync?thread=persist`)).json()) as {
      busy: boolean;
      tasks: { id: string; status: string }[];
      pendingApprovals: ApprovalTicket[];
    };
    expect(sync.busy).toBe(true);
    expect(sync.tasks.some((t) => t.id === task1.id && t.status === "blocked")).toBe(true);
    expect(sync.pendingApprovals.map((t) => t.id)).toContain(ticket.id);
    const apprList = (await (await fetch(`${srv.url}/approvals`)).json()) as {
      pending: ApprovalTicket[];
      recent: ApprovalTicket[];
    };
    expect(apprList.pending.map((t) => t.id)).toContain(ticket.id);
    expect(apprList.pending.find((t) => t.id === ticket.id)?.taskId).toBe(task1.id);

    // 通过 HTTP 放行：恢复同一任务/会话并执行工具恰好一次
    const decideRes = await fetch(`${srv.url}/approvals/${ticket.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "allow" }),
    });
    expect(decideRes.status).toBe(200);
    await waitFor(() => restored?.status === "done", "restored task done", 4000);
    expect(fs.readFileSync(path.join(workspace, "persist.txt"), "utf8")).toBe("from-restart");
    // 只执行了一次 write_file：恢复路径不重放历史调用、不要求重新审批
    expect(toolEvents.filter((e) => e === "done:write_file")).toHaveLength(1);
    expect(worker2.calls.length).toBe(1); // 恢复只调一次模型收尾（pending call 用已审批结果执行）
    expect(restored?.result).toBe("重启恢复完成。");
    expect(restored?.waitingFor).toBeUndefined();
    expect(store2.size).toBe(0);
    expect(broker2.listPending()).toHaveLength(0);
    // program 模式结果经 emitReply 路由回原会话
    expect(replyEvents.some((r) => r.threadId === "persist" && r.text.includes("重启恢复完成"))).toBe(true);
    expect(router2.getConversation("persist").some((m) => m.content?.includes("重启恢复完成"))).toBe(true);
    await waitFor(() => !router2.isBusy(), "router2 idle");
    const syncAfter = (await (await fetch(`${srv.url}/sync?thread=persist`)).json()) as {
      busy: boolean;
      pendingApprovals: ApprovalTicket[];
      tasks: { id: string; status: string }[];
    };
    expect(syncAfter.busy).toBe(false);
    expect(syncAfter.pendingApprovals).toHaveLength(0);
    expect(syncAfter.tasks.find((t) => t.id === task1.id)?.status).toBe("done");
    // 同一票据迟到的第二次 POST 是 404（不会重复恢复/执行）
    const late = await fetch(`${srv.url}/approvals/${ticket.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "allow" }),
    });
    expect(late.status).toBe(404);
    expect(fs.readFileSync(path.join(workspace, "persist.txt"), "utf8")).toBe("from-restart");
  });

  it("离线期间过期的票据：启动时标 expired/deny/timeout 并按 deny 收尾，工具不执行", async () => {
    const workspace = tempDir("pa-def-expired-ws-");
    const stateDir = tempDir("pa-def-expired-state-");
    const persistPath = path.join(stateDir, "approvals.json");
    const deferredPath = path.join(stateDir, "deferred.json");

    const store1 = new DeferredCheckpointStore(deferredPath);
    const broker1 = new ApprovalBroker({ persistPath, timeoutMs: 30 });
    const worker1 = writeFileThenFinalLLM({ path: "expired.txt", content: "bad" });
    const { router: router1 } = makeProgramRouter({
      workspace,
      workerLlm: worker1,
      approvals: broker1,
      store: store1,
    });
    const unsub1 = wireApprovals(router1, broker1);
    const task1 = router1.submit("过期写入 expired.txt", "expired");
    await waitFor(() => broker1.listPending().length === 1, "ticket pending");
    await waitFor(() => task1.status === "blocked", "blocked");
    const ticket = broker1.listPending()[0];
    // 赶在超时前“关进程”：keepDeferred 清掉本进程定时器但保留 pending 与磁盘记录
    unsub1();
    broker1.closeAll({ keepDeferred: true });
    expect(broker1.listPending()).toHaveLength(1);
    // 等票据在离线期间过期
    await tick(Math.max(0, ticket.expiresAt - Date.now()) + 15);

    // 新进程：加载时判定过期 → startupExpired，不落盘（文件只剩空列表），pending 不再包含它
    const broker2 = trackBroker(new ApprovalBroker({ persistPath, timeoutMs: 30 }));
    expect(broker2.listPending()).toHaveLength(0);
    const expired = broker2.takeStartupExpired();
    expect(expired).toHaveLength(1);
    expect(expired[0].id).toBe(ticket.id);
    expect(expired[0].status).toBe("expired");
    expect(expired[0].decision).toBe("deny");
    expect(expired[0].closedBy).toBe("timeout");
    expect(expired[0].deferred).toBe(true);
    const persistedAfter = JSON.parse(fs.readFileSync(persistPath, "utf8")) as { tickets: unknown[] };
    expect(persistedAfter.tickets).toHaveLength(0);
    expect(broker2.listRecent(5).some((t) => t.id === ticket.id && t.status === "expired")).toBe(true);

    const store2 = new DeferredCheckpointStore(deferredPath);
    expect(store2.get(ticket.id)?.status).toBe("pending");
    const worker2 = writeFileThenFinalLLM({
      path: "expired.txt",
      content: "bad",
      onDenied: (out) => `过期收尾：${out}`,
    });
    const { router: router2 } = makeProgramRouter({
      workspace,
      workerLlm: worker2,
      approvals: broker2,
      store: store2,
    });
    const unsub2 = wireApprovals(router2, broker2);
    cleanups.push(unsub2);

    // serve 同序：先把 startupExpired 票据交给 Router（按 deny 恢复），再 recover 检查点
    for (const t of expired) router2.notifyApprovalResolved(t);
    await router2.recoverDeferredApprovals({
      pendingTicketIds: broker2.listPending().map((t) => t.id),
    });
    await waitFor(() => router2.getTask(task1.id)?.status === "done", "expired task done", 3000);
    const restored = router2.getTask(task1.id)!;
    expect(restored.result).toContain("过期收尾");
    expect(restored.result).toContain("超时");
    expect(fs.existsSync(path.join(workspace, "expired.txt"))).toBe(false);
    expect(store2.size).toBe(0);
    expect(broker2.listPending()).toHaveLength(0);
    expect(worker2.calls.length).toBe(1);
    expect(lastToolContent(worker2.calls[0])).toContain("已被拒绝");
    await waitFor(() => !router2.isBusy(), "router2 idle");
  });

  it("llm 模式重启：未决票据恢复为 blocked 且 /sync 可见；POST 放行后审批事件进持久 Inbox 并确定性恢复同一任务", async () => {
    const workspace = tempDir("pa-def-llm-restart-ws-");
    const stateDir = tempDir("pa-def-llm-restart-state-");
    const persistPath = path.join(stateDir, "approvals.json");
    const deferredPath = path.join(stateDir, "deferred.json");
    const inboxPath = path.join(stateDir, "router-inbox.json");

    const makeRouterLlm = () =>
      new FnLLM((messages) => {
        if (messages[messages.length - 1]?.role === "tool") return { content: "", toolCalls: [] };
        const incoming = lastUserContent(messages);
        if (incoming.includes("来源=callback") && incoming.includes("任务完成")) {
          return { content: "重启后已完成并转述。", toolCalls: [] };
        }
        if (incoming.includes("重启后写文件")) {
          return {
            content: "",
            toolCalls: [
              call(
                "dispatch_worker",
                { goal: "写入 restart-llm.txt", threadId: "work2", modelTier: "smart" },
                "c_dispatch",
              ),
            ],
          };
        }
        return { content: "ok", toolCalls: [] };
      });
    const makeWorkerLlm = (final: string) =>
      new FnLLM((messages) => {
        if (!lastUserContent(messages).includes("写入 restart-llm.txt")) {
          return { content: "ok", toolCalls: [] };
        }
        if (toolMessages(messages).length === 0) {
          return {
            content: "",
            toolCalls: [
              call("write_file", { path: "restart-llm.txt", content: "llm-restart" }, "c_write"),
            ],
          };
        }
        return { content: final, toolCalls: [] };
      });

    // --- 第一个进程（llm 模式）：dispatch → Worker 写文件被挂起 → “优雅关闭” ---
    const store1 = new DeferredCheckpointStore(deferredPath);
    const inbox1 = new DurableEventInbox(inboxPath);
    const broker1 = new ApprovalBroker({ persistPath, timeoutMs: 60_000 });
    const routerLlm1 = makeRouterLlm();
    const workerLlm1 = makeWorkerLlm("写好了。");
    const router1 = new Router({
      llm: routerLlm1,
      modelHub: makeHub(routerLlm1, workerLlm1),
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
      contextBudget: false,
      deferredApprovals: store1,
      onCancelDeferred: (id) => {
        broker1.cancelDeferred(id);
      },
      eventInbox: inbox1,
      agentDefaults: {
        registry: new ToolRegistry(),
        permissions: makePermissions(broker1),
        toolContext: { workspace, commandTimeoutMs: 5000 },
        maxSteps: 6,
      },
    });
    const unsub1 = wireApprovals(router1, broker1);
    router1.post(
      createEvent("user", "重启后写文件", { threadId: "ui-restart", triggerId: "user-restart-1" }),
    );
    await waitFor(() => broker1.listPending().length === 1, "ticket pending");
    await waitFor(
      () => router1.listTasks().some((t) => t.threadId === "work2" && t.status === "blocked"),
      "blocked",
    );
    const task = router1.listTasks().find((t) => t.threadId === "work2")!;
    const ticket = broker1.listPending()[0];
    expect(task.originThreadId).toBe("ui-restart");
    await waitFor(() => inbox1.stats().pending === 0, "process1 events done");
    expect(fs.existsSync(path.join(workspace, "restart-llm.txt"))).toBe(false);
    unsub1();
    await tick(10);
    broker1.closeAll({ keepDeferred: true });
    expect(JSON.parse(fs.readFileSync(persistPath, "utf8")).tickets).toHaveLength(1);

    // --- 第二个进程（llm 模式）：同一持久 Inbox / 票据 / 检查点 ---
    const broker2 = trackBroker(new ApprovalBroker({ persistPath, timeoutMs: 60_000 }));
    expect(broker2.listPending().map((t) => t.id)).toEqual([ticket.id]);
    const store2 = new DeferredCheckpointStore(deferredPath);
    const inbox2 = new DurableEventInbox(inboxPath);
    const routerLlm2 = makeRouterLlm();
    const workerLlm2 = makeWorkerLlm("写好了。");
    const router2 = new Router({
      llm: routerLlm2,
      modelHub: makeHub(routerLlm2, workerLlm2),
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
      contextBudget: false,
      deferredApprovals: store2,
      onCancelDeferred: (id) => {
        broker2.cancelDeferred(id);
      },
      eventInbox: inbox2,
      agentDefaults: {
        registry: new ToolRegistry(),
        permissions: makePermissions(broker2),
        toolContext: { workspace, commandTimeoutMs: 5000 },
        maxSteps: 6,
      },
    });
    const unsub2 = wireApprovals(router2, broker2);
    cleanups.push(unsub2);
    const srv = await startServer({ router: router2, port: 0, approvals: broker2 });
    cleanups.push(() => srv.close());
    // 先把上次未处理事件重放掉（本场景都已处理完，返回 0），再做延迟审批恢复
    router2.resumePendingEvents();
    await router2.recoverDeferredApprovals({
      pendingTicketIds: broker2.listPending().map((t) => t.id),
    });
    await waitFor(() => router2.getTask(task.id)?.status === "blocked", "rebuilt blocked");
    expect(router2.getTask(task.id)?.originThreadId).toBe("ui-restart");
    expect(router2.getThreadThinking("ui-restart")).toContain("等待授权");
    const sync = (await (await fetch(`${srv.url}/sync?thread=ui-restart`)).json()) as {
      busy: boolean;
      tasks: { id: string; status: string; waitingFor?: string }[];
      pendingApprovals: ApprovalTicket[];
    };
    expect(sync.busy).toBe(true);
    expect(
      sync.tasks.some(
        (t) => t.id === task.id && t.status === "blocked" && t.waitingFor?.includes("write_file"),
      ),
    ).toBe(true);
    expect(sync.pendingApprovals.map((t) => t.id)).toContain(ticket.id);

    // 用户放行：审批事件进持久 Inbox，RouterSession 确定性恢复，不把审批事件交给模型
    const decideRes = await fetch(`${srv.url}/approvals/${ticket.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "allow" }),
    });
    expect(decideRes.status).toBe(200);
    await waitFor(() => router2.getTask(task.id)?.status === "done", "llm restored done", 4000);
    await waitFor(() => inbox2.stats().pending === 0, "inbox2 all done", 4000);
    await waitFor(() => !router2.isBusy(), "router2 idle", 4000);
    expect(fs.readFileSync(path.join(workspace, "restart-llm.txt"), "utf8")).toBe("llm-restart");
    const restored = router2.getTask(task.id)!;
    expect(restored.result).toBe("写好了。");
    expect(store2.size).toBe(0);
    expect(broker2.listPending()).toHaveLength(0);
    expect(workerLlm2.calls.length).toBe(1); // 恢复后只调一次模型收尾
    // 审批事件已进持久 Inbox 并标 done；第二进程的 Router 模型只被任务完成 callback 调用过一次
    const approvalEntry = inbox2.list().find((e) => e.key === `approval_${ticket.id}`);
    expect(approvalEntry?.status).toBe("done");
    expect(approvalEntry?.event.source).toBe("callback");
    expect(approvalEntry?.event.meta?.kind).toBe("approval_decision");
    expect(approvalEntry?.event.meta?.decision).toBe("allow");
    expect(routerLlm2.calls.length).toBe(1);
    expect(JSON.stringify(routerLlm2.calls)).not.toContain("approval_");
    expect(JSON.stringify(routerLlm2.calls)).not.toContain("审批结果");
    expect(
      router2.getConversation("ui-restart").some((m) => m.content?.includes("重启后已完成并转述")),
    ).toBe(true);
    const syncAfter = (await (await fetch(`${srv.url}/sync?thread=ui-restart`)).json()) as {
      busy: boolean;
      pendingApprovals: ApprovalTicket[];
      tasks: { id: string; status: string }[];
    };
    expect(syncAfter.busy).toBe(false);
    expect(syncAfter.pendingApprovals).toHaveLength(0);
    expect(syncAfter.tasks.find((t) => t.id === task.id)?.status).toBe("done");
  });

  it("已 decided 但未恢复的检查点：重启后按已记录的决定恢复同一任务，工具执行一次", async () => {
    const workspace = tempDir("pa-def-decided-ws-");
    const stateDir = tempDir("pa-def-decided-state-");
    const persistPath = path.join(stateDir, "approvals.json");
    const deferredPath = path.join(stateDir, "deferred.json");

    const store1 = new DeferredCheckpointStore(deferredPath);
    const broker1 = new ApprovalBroker({ persistPath, timeoutMs: 60_000 });
    const worker1 = writeFileThenFinalLLM({ path: "decided.txt", content: "decided-ok" });
    const { router: router1 } = makeProgramRouter({
      workspace,
      workerLlm: worker1,
      approvals: broker1,
      store: store1,
    });
    const task1 = router1.submit("决定后崩溃写入 decided.txt", "decided");
    await waitFor(() => broker1.listPending().length === 1, "ticket pending");
    await waitFor(() => task1.status === "blocked", "blocked");
    const ticket = broker1.listPending()[0];
    // 模拟“决定已写进检查点、但恢复还没来得及跑就崩了”：
    // 监听只做检查点状态更新，不调用 Router 恢复；随后不 wire Router、不跑恢复。
    const unsubPersistOnly = broker1.onEvent((ev) => {
      if (ev.type !== "resolved" || !ev.ticket.deferred) return;
      const rec = store1.get(ev.ticket.id);
      if (!rec) return;
      store1.update(ev.ticket.id, {
        status: "decided",
        decision: ev.ticket.decision ?? "deny",
        ...(ev.ticket.closedBy ? { closedBy: ev.ticket.closedBy } : {}),
        decidedAt: Date.now(),
      });
    });
    expect(broker1.decide(ticket.id, "allow")?.status).toBe("resolved");
    unsubPersistOnly();
    broker1.closeAll({ keepDeferred: true });
    expect(broker1.listPending()).toHaveLength(0);
    expect(store1.get(ticket.id)?.status).toBe("decided");
    expect(store1.get(ticket.id)?.decision).toBe("allow");
    expect(fs.existsSync(path.join(workspace, "decided.txt"))).toBe(false);

    // 新进程：审批文件里已没有 pending 票据，但检查点记录了 allow
    const broker2 = trackBroker(new ApprovalBroker({ persistPath, timeoutMs: 60_000 }));
    expect(broker2.listPending()).toHaveLength(0);
    expect(broker2.takeStartupExpired()).toEqual([]);
    const store2 = new DeferredCheckpointStore(deferredPath);
    expect(store2.get(ticket.id)?.status).toBe("decided");
    expect(store2.get(ticket.id)?.decision).toBe("allow");

    const toolEvents: string[] = [];
    const worker2 = writeFileThenFinalLLM({
      path: "decided.txt",
      content: "decided-ok",
      final: "崩溃后恢复完成。",
    });
    const { router: router2 } = makeProgramRouter({
      workspace,
      workerLlm: worker2,
      approvals: broker2,
      store: store2,
      onToolEvent: (e) => toolEvents.push(`${e.phase}:${e.tool}`),
    });
    const unsub2 = wireApprovals(router2, broker2);
    cleanups.push(unsub2);

    await router2.recoverDeferredApprovals({
      pendingTicketIds: broker2.listPending().map((t) => t.id),
    });
    await waitFor(() => router2.getTask(task1.id)?.status === "done", "decided recovery done", 3000);
    const restored = router2.getTask(task1.id)!;
    expect(restored.result).toBe("崩溃后恢复完成。");
    expect(fs.readFileSync(path.join(workspace, "decided.txt"), "utf8")).toBe("decided-ok");
    expect(toolEvents.filter((e) => e === "done:write_file")).toHaveLength(1);
    expect(worker2.calls.length).toBe(1);
    expect(store2.size).toBe(0);
    expect(broker2.listPending()).toHaveLength(0);
    await waitFor(() => !router2.isBusy(), "router2 idle");
  });

  it("孤儿检查点：找不到 pending 票据时按 deny 安全收尾、不执行工具、不永久 blocked", async () => {
    const workspace = tempDir("pa-def-orphan-ws-");
    const stateDir = tempDir("pa-def-orphan-state-");
    const deferredPath = path.join(stateDir, "deferred.json");
    const orphanTask: Task = {
      id: "task_orphan_1",
      threadId: "orphan",
      goal: "孤儿写入 orphan.txt",
      status: "blocked",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      waitingFor: "等待你确认 write_file（写入 orphan.txt）",
    };
    // 模拟：检查点落盘了（pending），但审批票据文件丢失/损坏 → 新进程里没有任何 pending 票据
    const store1 = new DeferredCheckpointStore(deferredPath);
    expect(
      store1.save({
        ticketId: "apr_orphan_1",
        tool: "write_file",
        summary: "写入 orphan.txt",
        args: { path: "orphan.txt", content: "bad" },
        callId: "c_write",
        task: orphanTask,
        resume: {
          messages: [{ role: "user", content: "孤儿写入 orphan.txt" }],
          pendingCalls: [call("write_file", { path: "orphan.txt", content: "bad" }, "c_write")],
          ticketId: "apr_orphan_1",
          approval: "deny",
          interim: [],
          steps: 0,
          iterations: 1,
          attempts: [],
          myJobs: [],
          pollOnly: false,
        } satisfies DeferredResumeState,
      }).ticketId,
    ).toBe("apr_orphan_1");

    const store2 = new DeferredCheckpointStore(deferredPath);
    const broker2 = trackBroker(new ApprovalBroker({ timeoutMs: 60_000 }));
    const worker2 = writeFileThenFinalLLM({
      path: "orphan.txt",
      content: "bad",
      onDenied: (out) => `孤儿收尾：${out}`,
    });
    const { router: router2 } = makeProgramRouter({
      workspace,
      workerLlm: worker2,
      approvals: broker2,
      store: store2,
    });
    const unsub2 = wireApprovals(router2, broker2);
    cleanups.push(unsub2);
    // 新进程任务表为空，pendingTicketIds 为空：pending 检查点没有对应票据 → 孤儿
    await router2.recoverDeferredApprovals({ pendingTicketIds: [] });
    // 任务被重建并按 deny 恢复收尾
    await waitFor(() => router2.getTask("task_orphan_1")?.status === "done", "orphan task done", 3000);
    const restored = router2.getTask("task_orphan_1")!;
    expect(restored.result).toContain("孤儿收尾");
    expect(restored.result).toContain("丢失");
    expect(fs.existsSync(path.join(workspace, "orphan.txt"))).toBe(false);
    expect(store2.size).toBe(0);
    expect(worker2.calls.length).toBe(1);
    expect(lastToolContent(worker2.calls[0])).toContain("已被拒绝");
    await waitFor(() => !router2.isBusy(), "router2 idle");
  });
});

// ---------------------------------------------------------------------------
// 7. 旧阻塞式 request()/closeAll 与权限复核回归
// ---------------------------------------------------------------------------

describe("延迟审批：旧语义与权限复核", () => {
  it("request() 仍返回 Promise 由 decide 兑现；blocking 票据不落盘；closeAll 默认与 keepDeferred 语义正确", async () => {
    const stateDir = tempDir("pa-def-legacy-state-");
    const persistPath = path.join(stateDir, "approvals.json");
    const broker = trackBroker(new ApprovalBroker({ persistPath, timeoutMs: 10_000 }));
    const events: string[] = [];
    broker.onEvent((ev) => events.push(`${ev.type}:${ev.ticket.id}:${ev.ticket.status}`));

    // blocking：挂起等待 decide，期间结算文件不会出现（只持久化 pending deferred）
    const waiting = broker.request(
      { tool: "write_file", summary: "写 legacy.txt", args: { path: "legacy.txt" } },
      { taskId: "task_block", threadId: "thread-block" },
    );
    await waitFor(() => broker.listPending().length === 1, "blocking pending");
    expect(fs.existsSync(persistPath)).toBe(false);
    const blockTicket = broker.listPending()[0];
    expect(blockTicket.deferred).toBeUndefined();
    expect(broker.decide(blockTicket.id, "allow")?.status).toBe("resolved");
    await expect(waiting).resolves.toBe("allow");
    expect(fs.existsSync(persistPath)).toBe(false);

    // deferred + blocking 同时存在：closeAll({keepDeferred:true}) 只失败关闭 blocking，保留 deferred
    const deferred = broker.defer(
      { tool: "write_file", summary: "写 deferred.txt", args: { path: "deferred.txt" } },
      { taskId: "task_deferred", threadId: "thread-deferred" },
    );
    expect(deferred.deferred).toBe(true);
    expect(fs.existsSync(persistPath)).toBe(true);
    const blocking2 = broker.request(
      { tool: "write_file", summary: "写 blocking2.txt", args: { path: "blocking2.txt" } },
      { taskId: "task_block2", threadId: "thread-block2" },
    );
    broker.closeAll({ keepDeferred: true });
    await expect(blocking2).resolves.toBe("deny");
    const blockRecent = broker.listRecent(10).find((t) => t.threadId === "thread-block2");
    expect(blockRecent?.closedBy).toBe("shutdown");
    expect(blockRecent?.decision).toBe("deny");
    // deferred 仍 pending 且持久化还在
    expect(broker.listPending().map((t) => t.id)).toEqual([deferred.ticketId]);
    const persisted = JSON.parse(fs.readFileSync(persistPath, "utf8")) as { tickets: ApprovalTicket[] };
    expect(persisted.tickets.map((t) => t.id)).toEqual([deferred.ticketId]);
    expect(events.some((e) => e.startsWith("resolved:") && e.includes(deferred.ticketId))).toBe(false);

    // 默认 closeAll：deferred 也按 expired/deny/shutdown 结算并从持久化移除
    broker.closeAll();
    expect(broker.listPending()).toHaveLength(0);
    const deferredRecent = broker.listRecent(10).find((t) => t.id === deferred.ticketId);
    expect(deferredRecent?.status).toBe("expired");
    expect(deferredRecent?.closedBy).toBe("shutdown");
    expect(deferredRecent?.decision).toBe("deny");
    expect(events.some((e) => e.startsWith("resolved:") && e.includes(deferred.ticketId))).toBe(true);
    expect(JSON.parse(fs.readFileSync(persistPath, "utf8")).tickets).toHaveLength(0);
  });

  it("PermissionManager.check 收到 deferred：按 deny + deferred 返回、不写 sessionAllow、审计记录 defer；checkResolved 重新复核策略/黑名单/abort", async () => {
    const stateDir = tempDir("pa-def-perm-state-");
    process.env.POCKETAGENT_HOME = stateDir;
    let asked = 0;
    const pm = new PermissionManager(
      { write_file: "ask", run_shell: "ask", read_file: "allow" },
      async () => {
        asked++;
        return { deferred: true, ticketId: "apr_test_1" };
      },
    );
    const outcome = await pm.check(
      { tool: "write_file", summary: "写 a", args: { path: "a" } },
      { taskId: "task_1", threadId: "th_1" },
    );
    expect(outcome.decision).toBe("deny");
    expect(outcome.deferred).toEqual({ ticketId: "apr_test_1" });
    expect(outcome.reason).toBe("等待用户确认");
    expect(asked).toBe(1);
    expect(pm.listSessionAllowed()).toEqual([]);
    // 未决挂起不算放行：绝不能被后续同名调用当成 always
    const audit = fs.readFileSync(path.join(stateDir, "audit.jsonl"), "utf8");
    expect(audit).toContain('"deferred":true');
    expect(audit).toContain('"ticketId":"apr_test_1"');
    expect(audit).toContain('"decision":"deny"');

    // checkResolved：allow 仅本次；always 写入 sessionAllow；deny 带原因；策略 deny/危险命令/abort 一律拒绝
    const allow = await pm.checkResolved(
      { tool: "write_file", summary: "写 a", args: {} },
      "allow",
      {},
    );
    expect(allow.decision).toBe("allow");
    expect(pm.listSessionAllowed()).toEqual([]);
    const always = await pm.checkResolved(
      { tool: "write_file", summary: "写 a", args: {} },
      "always",
      {},
    );
    expect(always.decision).toBe("allow");
    expect(pm.listSessionAllowed()).toContain("write_file");
    // sessionAllow 只影响后续 check（同名工具不再询问），不影响别的工具
    const second = await pm.check({ tool: "write_file", summary: "写 b", args: {} });
    expect(second.decision).toBe("allow");
    expect(asked).toBe(1);

    const denied = await pm.checkResolved(
      { tool: "run_shell", summary: "跑", args: { command: "echo hi" } },
      "deny",
      {},
      "审批超时未确认，已按拒绝处理",
    );
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("超时");

    // 危险命令：即便审批结果 allow 也必须重新过黑名单
    const danger = await pm.checkResolved(
      { tool: "run_shell", summary: "跑", args: { command: "rm -rf / --no-preserve-root" } },
      "allow",
      {},
    );
    expect(danger.decision).toBe("deny");
    expect(danger.reason).toMatch(/安全策略/);

    // 策略在等待审批期间改成 deny：用户点过 allow 也不能越过新策略
    pm.setPolicy("write_file", "deny");
    const policyDenied = await pm.checkResolved(
      { tool: "write_file", summary: "写 c", args: {} },
      "allow",
      {},
    );
    expect(policyDenied.decision).toBe("deny");
    expect(policyDenied.reason).toMatch(/策略禁止/);
    pm.setPolicy("write_file", "ask");

    // abort signal：恢复执行前任务已取消 → 拒绝
    const ctrl = new AbortController();
    ctrl.abort();
    const aborted = await pm.checkResolved(
      { tool: "write_file", summary: "写 d", args: {} },
      "allow",
      { signal: ctrl.signal },
    );
    expect(aborted.decision).toBe("deny");
    expect(aborted.reason).toMatch(/中止/);
  });
});

// ---------------------------------------------------------------------------
// 8. blocked 期间 steer/排队任务不并发；不同会话仍并行
// ---------------------------------------------------------------------------

describe("延迟审批：同会话串行、跨会话并行", () => {
  it("blocked 时 steer/同线程任务只排队不并发，其它会话照常跑；恢复完成后按序执行且不重叠", async () => {
    const workspace = tempDir("pa-def-serial-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const workerLlm = new FnLLM((messages) => {
      const goal = lastUserContent(messages);
      if (goal.includes("写主文件")) {
        if (toolMessages(messages).length === 0) {
          return {
            content: "",
            toolCalls: [call("write_file", { path: "main.txt", content: "main" }, "c_write")],
          };
        }
        return { content: "主文件完成。", toolCalls: [] };
      }
      if (goal.includes("补充要求")) return { content: "补充完成。", toolCalls: [] };
      if (goal.includes("后续任务C")) return { content: "C 完成。", toolCalls: [] };
      if (goal.includes("另一会话D")) return { content: "D 完成。", toolCalls: [] };
      return { content: "ok", toolCalls: [] };
    });
    const statusLog: { taskId: string; status: string }[] = [];
    const { router } = makeProgramRouter({ workspace, workerLlm, approvals, store, workers: 2 });
    cleanups.push(wireApprovals(router, approvals));
    router.onTaskChange((task) => statusLog.push({ taskId: task.id, status: task.status }));

    const taskA = router.submit("写主文件 main.txt", "shared-thread");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => taskA.status === "blocked", "A blocked");

    // steer blocked 任务：排成 queued follow-up，不并发、不丢失
    expect(router.steerTask(taskA.id, "补充一条")).toBe(true);
    const followUp = router.listTasks().find((t) => t.goal.includes("补充要求"))!;
    expect(followUp).toBeDefined();
    expect(followUp.threadId).toBe("shared-thread");
    expect(followUp.status).toBe("queued");
    // 同线程直接再提交一个任务：也排队
    const taskC = router.submit("后续任务C", "shared-thread");
    expect(taskC.status).toBe("queued");
    // 不同线程的任务在审批等待期间照常跑完（2 个 Worker，另一个会话不受阻塞）
    const taskD = router.submit("另一会话D", "other-thread");
    await waitFor(() => taskD.status === "done", "other thread done");
    expect(taskD.result).toBe("D 完成。");
    await tick(30);
    // 同线程的 follow-up 与 C 都没有被启动
    expect(followUp.status).toBe("queued");
    expect(taskC.status).toBe("queued");
    expect(workerLlm.calls.length).toBe(2); // A 挂起前 1 次 + D 1 次
    expect(router.listThreads()).toContain("shared-thread");

    // 恢复 A：完成后 follow-up、C 按序执行
    approvals.decide(approvals.listPending()[0].id, "allow");
    await waitFor(() => taskA.status === "done", "A done");
    await waitFor(() => followUp.status === "done", "followUp done", 4000);
    await waitFor(() => taskC.status === "done", "C done", 4000);
    expect(followUp.result).toBe("补充完成。");
    expect(taskC.result).toBe("C 完成。");
    expect(fs.readFileSync(path.join(workspace, "main.txt"), "utf8")).toBe("main");
    expect(store.size).toBe(0);

    // 时间线：A done → follow-up running/done → C running/done，同线程两两不重叠
    const idx = (taskId: string, status: string) =>
      statusLog.findIndex((s) => s.taskId === taskId && s.status === status);
    const aDone = idx(taskA.id, "done");
    const followRunning = idx(followUp.id, "running");
    const followDone = idx(followUp.id, "done");
    const cRunning = idx(taskC.id, "running");
    const cDone = idx(taskC.id, "done");
    expect(aDone).toBeGreaterThanOrEqual(0);
    expect(followRunning).toBeGreaterThan(aDone);
    expect(followDone).toBeGreaterThan(followRunning);
    expect(cRunning).toBeGreaterThan(followDone);
    expect(cDone).toBeGreaterThan(cRunning);
    await waitFor(() => !router.isBusy(), "router idle");
  });
});

// ---------------------------------------------------------------------------
// 9. 竞态与恢复边界：同步 decide、票据/检查点不匹配、后台作业跨 defer
// ---------------------------------------------------------------------------

describe("延迟审批：竞态与恢复边界", () => {
  it("持久化文件损坏：票据与检查点均不阻断启动，记录 loadWarning，下次写入前备份 .corrupt 不覆盖原始数据", () => {
    const stateDir = tempDir("pa-def-corrupt-state-");
    const persistPath = path.join(stateDir, "approvals.json");
    const deferredPath = path.join(stateDir, "deferred.json");
    fs.writeFileSync(persistPath, "{not-json", "utf8");
    fs.writeFileSync(deferredPath, "{not-json", "utf8");

    const broker = trackBroker(new ApprovalBroker({ persistPath, timeoutMs: 1000 }));
    expect(broker.loadWarning).toBeTruthy();
    expect(broker.listPending()).toEqual([]);
    const store = new DeferredCheckpointStore(deferredPath);
    expect(store.loadWarning).toBeTruthy();
    expect(store.list()).toEqual([]);

    // 新 deferred 票据落盘：先备份坏文件，再写合法内容；绝不直接覆盖
    const deferred = broker.defer(
      { tool: "write_file", summary: "写 x", args: { path: "x" } },
      { taskId: "task_corrupt", threadId: "th-corrupt" },
    );
    expect(broker.lastBackupPath).toBeTruthy();
    expect(fs.readFileSync(broker.lastBackupPath!, "utf8")).toBe("{not-json");
    expect(JSON.parse(fs.readFileSync(persistPath, "utf8")).tickets).toHaveLength(1);

    // 检查点落盘同样备份坏文件
    const task: Task = {
      id: "task_corrupt",
      threadId: "th-corrupt",
      goal: "写 x",
      status: "blocked",
      createdAt: 1,
      updatedAt: 1,
    };
    store.save({
      ticketId: deferred.ticketId,
      tool: "write_file",
      summary: "写 x",
      args: { path: "x" },
      callId: "c_write",
      task,
      resume: {
        messages: [],
        pendingCalls: [call("write_file", { path: "x" }, "c_write")],
        ticketId: deferred.ticketId,
        approval: "deny",
        interim: [],
        steps: 0,
        iterations: 1,
        attempts: [],
        myJobs: [],
        pollOnly: false,
      },
    });
    expect(store.lastBackupPath).toBeTruthy();
    expect(fs.readFileSync(store.lastBackupPath!, "utf8")).toBe("{not-json");
    expect(store.get(deferred.ticketId)?.status).toBe("pending");
  });

  it("票据参数与检查点不匹配：审批只对原调用/原参数生效，按 deny 收尾且不执行任何写入", async () => {
    const workspace = tempDir("pa-def-mismatch-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const workerLlm = writeFileThenFinalLLM({
      path: "original.txt",
      content: "ok",
      onDenied: (out) => `不匹配拒绝：${out}`,
    });
    const { router } = makeProgramRouter({ workspace, workerLlm, approvals, store });
    cleanups.push(wireApprovals(router, approvals));
    const task = router.submit("写入 original.txt", "thread-mismatch");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => task.status === "blocked", "blocked");
    const ticket = approvals.listPending()[0];
    // 模拟张冠李戴：票据参数被换成另一个调用（原检查点 argsHash 仍是原参数）
    ticket.args = { path: "evil.txt", content: "evil" };
    expect(approvals.decide(ticket.id, "allow")?.status).toBe("resolved");
    await waitFor(() => task.status === "done", "task done");
    expect(task.result).toContain("不匹配");
    expect(task.result).toContain("已被拒绝");
    expect(fs.existsSync(path.join(workspace, "original.txt"))).toBe(false);
    expect(fs.existsSync(path.join(workspace, "evil.txt"))).toBe(false);
    expect(store.size).toBe(0);
    expect(workerLlm.calls.length).toBe(2);
  });

  it("审批在 requested 回调里同步放行（早于检查点落盘）：决定被暂存并在检查点保存后立刻恢复", async () => {
    const workspace = tempDir("pa-def-sync-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const workerLlm = writeFileThenFinalLLM({ path: "sync.txt", content: "sync-ok" });
    const { router } = makeProgramRouter({ workspace, workerLlm, approvals, store });
    cleanups.push(wireApprovals(router, approvals));
    const requested: string[] = [];
    approvals.onEvent((ev) => {
      if (ev.type !== "requested" || !ev.ticket.deferred) return;
      requested.push(ev.ticket.id);
      // 同步决定：resolved 监听器会在 Router 保存检查点之前收到通知
      const decided = approvals.decide(ev.ticket.id, "allow");
      expect(decided?.status).toBe("resolved");
    });
    const task = router.submit("写入 sync.txt", "thread-sync");
    await waitFor(() => requested.length === 1, "requested");
    await waitFor(() => task.status === "done", "task done", 3000);
    expect(task.result).toBe("文件已写入。");
    expect(fs.readFileSync(path.join(workspace, "sync.txt"), "utf8")).toBe("sync-ok");
    expect(store.size).toBe(0);
    expect(workerLlm.calls.length).toBe(2);
    await waitFor(() => !router.isBusy(), "router idle");
  });

  it("后台作业跨 defer：已结束未消费的作业结果在恢复后补投，写入恰好一次", async () => {
    const workspace = tempDir("pa-def-jobs-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const workerLlm = new FnLLM((messages) => {
      const hasAnyTool = messages.some((m) => m.role === "tool");
      if (!hasAnyTool) {
        return {
          content: "",
          toolCalls: [
            call("run_shell", { command: "sleep 0.15 && echo job-done", timeoutMs: 5000 }, "c_job"),
            call("write_file", { path: "with-job.txt", content: "job-ok" }, "c_write"),
          ],
        };
      }
      const jobResult = messages.find(
        (m) => m.role === "user" && String(m.content ?? "").includes("【后台作业结果】"),
      );
      if (!jobResult) return { content: "等待后台结果。", toolCalls: [] };
      return {
        content: `后台结果已收到：${String(jobResult.content).replace(/\s+/g, " ").slice(0, 160)}`,
        toolCalls: [],
      };
    });
    const permissions = makePermissions(approvals, {
      run_shell: "allow",
      write_file: "ask",
      read_file: "allow",
    });
    const { router } = makeProgramRouter({
      workspace,
      workerLlm,
      approvals,
      store,
      permissions,
    });
    cleanups.push(wireApprovals(router, approvals));
    const task = router.submit("启动后台命令并写文件", "thread-jobs");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => task.status === "blocked", "blocked");
    const ticket = approvals.listPending()[0];
    expect(store.get(ticket.id)?.resume.myJobs).toHaveLength(1);
    // 审批等待期间后台作业结束（结果尚未被消费）
    await waitFor(
      () => router.jobs.list().some((j) => j.owner === task.id && j.status === "done"),
      "background job done",
      3000,
    );
    approvals.decide(ticket.id, "allow");
    await waitFor(() => task.status === "done", "task done", 3000);
    expect(fs.readFileSync(path.join(workspace, "with-job.txt"), "utf8")).toBe("job-ok");
    expect(task.result).toContain("job-done");
    expect(workerLlm.calls.length).toBe(3); // 初始 + 恢复后等结果 + 收到作业结果后收尾
    const job = router.jobs.list().find((j) => j.owner === task.id);
    expect(job?.consumed).toBe(true);
    expect(store.size).toBe(0);
  });

  it("恢复后再次 defer：新票据/新检查点替换旧记录，任务继续 blocked；第二次放行后从新检查点继续", async () => {
    const workspace = tempDir("pa-def-redefer-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const workerLlm = new FnLLM((messages) => {
      const toolIds = toolMessages(messages).map((m) => m.tool_call_id);
      if (!toolIds.includes("c_write_a")) {
        return {
          content: "",
          toolCalls: [call("write_file", { path: "a.txt", content: "A" }, "c_write_a")],
        };
      }
      if (!toolIds.includes("c_write_b")) {
        // 恢复后第一轮模型决策：又要写另一个需要审批的文件 → 再次 defer
        return {
          content: "",
          toolCalls: [call("write_file", { path: "b.txt", content: "B" }, "c_write_b")],
        };
      }
      return { content: "两份都完成。", toolCalls: [] };
    });
    const { router } = makeProgramRouter({ workspace, workerLlm, approvals, store });
    cleanups.push(wireApprovals(router, approvals));

    const task = router.submit("连续写 a 与 b", "thread-redefer");
    await waitFor(() => approvals.listPending().length === 1, "ticket1 pending");
    await waitFor(() => task.status === "blocked", "blocked #1");
    const ticket1 = approvals.listPending()[0];
    const rec1 = store.get(ticket1.id)!;
    expect(rec1.resume.pendingCalls.map((c) => c.id)).toEqual(["c_write_a"]);
    expect(store.size).toBe(1);

    // 第一次放行：a 执行成功后模型又要求写 b → 新票据 + 新检查点，旧记录被替换
    approvals.decide(ticket1.id, "allow");
    await waitFor(
      () => {
        const p = approvals.listPending();
        return (
          p.length === 1 &&
          p[0].id !== ticket1.id &&
          store.get(p[0].id) !== undefined &&
          task.status === "blocked"
        );
      },
      "ticket2 pending & blocked again",
      3000,
    );
    const ticket2 = approvals.listPending()[0];
    expect(ticket2.id).not.toBe(ticket1.id);
    expect(fs.readFileSync(path.join(workspace, "a.txt"), "utf8")).toBe("A");
    expect(fs.existsSync(path.join(workspace, "b.txt"))).toBe(false);
    expect(store.size).toBe(1);
    expect(store.get(ticket1.id)).toBeUndefined();
    const rec2 = store.get(ticket2.id)!;
    expect(rec2.task.id).toBe(task.id);
    expect(rec2.resume.pendingCalls.map((c) => c.id)).toEqual(["c_write_b"]);
    // 新检查点 messages 含第一次挂起前的 write a 结果与第二次的 assistant tool_calls
    expect(toolMessages(rec2.resume.messages).map((m) => m.tool_call_id)).toEqual(["c_write_a"]);
    expect(
      rec2.resume.messages.some(
        (m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === "c_write_b"),
      ),
    ).toBe(true);
    // 旧票据已 resolved，迟到决定无效
    expect(approvals.listRecent(5).find((t) => t.id === ticket1.id)?.status).toBe("resolved");
    expect(approvals.decide(ticket1.id, "deny")).toBeNull();

    // 第二次放行：从新检查点继续，只执行 b（a 不重复执行）
    approvals.decide(ticket2.id, "allow");
    await waitFor(() => task.status === "done", "done after ticket2", 3000);
    expect(task.result).toBe("两份都完成。");
    expect(fs.readFileSync(path.join(workspace, "a.txt"), "utf8")).toBe("A");
    expect(fs.readFileSync(path.join(workspace, "b.txt"), "utf8")).toBe("B");
    expect(workerLlm.calls.length).toBe(3);
    expect(store.size).toBe(0);
    expect(approvals.listPending()).toHaveLength(0);
    await waitFor(() => !router.isBusy(), "router idle");
  });

  it("恢复失败：任务 failed、检查点与 blocked 标记清理，同会话后续任务可继续", async () => {
    const workspace = tempDir("pa-def-fail-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));
    const workerLlm = new FnLLM((messages) => {
      if (!lastUserContent(messages).includes("恢复失败写入")) {
        return { content: "后续完成。", toolCalls: [] };
      }
      if (toolMessages(messages).length === 0) {
        return {
          content: "",
          toolCalls: [call("write_file", { path: "fail.txt", content: "ok-once" }, "c_write")],
        };
      }
      // 恢复：待审批调用执行完（写入一次）之后，模型在收尾阶段不可用
      throw new Error("恢复时模型不可用");
    });
    const { router } = makeProgramRouter({ workspace, workerLlm, approvals, store });
    cleanups.push(wireApprovals(router, approvals));
    const task = router.submit("恢复失败写入 fail.txt", "thread-fail");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => task.status === "blocked", "blocked");
    approvals.decide(approvals.listPending()[0].id, "allow");
    await waitFor(() => task.status === "failed", "task failed");
    expect(task.result).toContain("恢复时模型不可用");
    expect(task.waitingFor).toBeUndefined();
    // 已审批的调用在失败前只执行了一次；失败后检查点与 blocked 标记被清理
    expect(fs.readFileSync(path.join(workspace, "fail.txt"), "utf8")).toBe("ok-once");
    expect(store.size).toBe(0);
    expect(approvals.listPending()).toHaveLength(0);
    // 会话没有被失败卡死
    const next = router.submit("恢复失败后的新任务", "thread-fail");
    await waitFor(() => next.status === "done", "next task done");
    expect(next.result).toBe("后续完成。");
    await waitFor(() => !router.isBusy(), "router idle");
  });
});

// ---------------------------------------------------------------------------
// 10. 循环内折叠与延迟审批共存（ADR-0012）：折叠发生后挂起并恢复，配对完好
// ---------------------------------------------------------------------------

describe("延迟审批：循环内折叠后挂起并恢复", () => {
  it("连续大输出触发折叠后 ask 挂起：检查点上下文与 tool_call_id 完好，恢复后写入恰好一次", async () => {
    const workspace = tempDir("pa-def-compact-ws-");
    const store = new DeferredCheckpointStore();
    const approvals = trackBroker(new ApprovalBroker({ timeoutMs: 10_000 }));

    const bigOutput = (i: number): string => {
      const head = `H${i}:`;
      const tail = `:T${i}`;
      return head + "m".repeat(7500 - head.length - tail.length) + tail;
    };
    const registry = new ToolRegistry();
    registry.register({
      name: "big_output",
      description: "返回 7,500 字大输出",
      parameters: { type: "object", properties: { index: { type: "number" } } },
      summarize: () => "产生大输出",
      run: async (args) => bigOutput(Number(args.index ?? 0)),
    });

    // 前 7 轮大输出（累积超过 48,000 字符触发循环内折叠），第 8 轮写文件（ask → defer）
    const workerLlm = new FnLLM((messages) => {
      const tools = toolMessages(messages);
      if (tools.length < 7) {
        const i = tools.length + 1;
        return { content: "", toolCalls: [call("big_output", { index: i }, `c_big_${i}`)] };
      }
      if (tools.length === 7) {
        return {
          content: "",
          toolCalls: [
            call("write_file", { path: "after-compact.txt", content: "compact-ok" }, "c_write"),
          ],
        };
      }
      return { content: "大输出后写文件完成。", toolCalls: [] };
    });

    const permissions = makePermissions(approvals, {
      big_output: "allow",
      write_file: "ask",
      read_file: "allow",
      run_shell: "ask",
    });
    const router = new Router({
      llm: workerLlm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "program",
      contextBudget: false,
      deferredApprovals: store,
      onCancelDeferred: (id) => {
        approvals.cancelDeferred(id);
      },
      agentDefaults: {
        registry,
        permissions,
        toolContext: { workspace, commandTimeoutMs: 5000 },
        maxSteps: 12,
      },
    });
    cleanups.push(wireApprovals(router, approvals));

    const task = router.submit("连续大输出后写文件", "thread-compact");
    await waitFor(() => approvals.listPending().length === 1, "ticket pending");
    await waitFor(() => task.status === "blocked", "blocked");
    const ticket = approvals.listPending()[0];

    // 检查点：折叠已在挂起前发生，但消息条数与 tool_call_id 配对完好
    const record = store.get(ticket.id)!;
    const cpTools = toolMessages(record.resume.messages);
    expect(cpTools.map((m) => m.tool_call_id)).toEqual([
      "c_big_1",
      "c_big_2",
      "c_big_3",
      "c_big_4",
      "c_big_5",
      "c_big_6",
      "c_big_7",
    ]);
    const cpFolded = cpTools.filter(
      (m) => typeof m.content === "string" && m.content.startsWith("【早期工具输出已折叠"),
    );
    expect(cpFolded.length).toBeGreaterThanOrEqual(1);
    // 最早的 c_big_1 必然已被折叠，且注明原长
    expect(cpTools[0].content).toContain("【早期工具输出已折叠");
    expect(cpTools[0].content).toContain("原长 7500 字符");
    // 最近 2 轮（c_big_6、c_big_7）属活跃保护区，未折叠
    expect(cpTools[5].content).toHaveLength(7500);
    expect(cpTools[6].content).toHaveLength(7500);
    // 配对：7 个完整回合各自 assistant.tool_calls 后面紧跟同 id 的 tool 消息；
    // 被挂起的 write_file 那一轮 assistant 还没有 tool 结果（恢复时才补）
    let cpPairs = 0;
    for (let i = 0; i < record.resume.messages.length; i++) {
      const m = record.resume.messages[i];
      if (m.role === "assistant" && m.tool_calls?.length) {
        const follower = record.resume.messages[i + 1];
        if (follower?.role === "tool") {
          expect(follower.tool_call_id).toBe(m.tool_calls[0].id);
          cpPairs++;
        }
      }
    }
    expect(cpPairs).toBe(7);
    const lastMsg = record.resume.messages[record.resume.messages.length - 1];
    expect(lastMsg.role).toBe("assistant");
    expect(lastMsg.tool_calls?.map((c) => c.id)).toEqual(["c_write"]);

    // 放行恢复：写入恰好一次，收尾正常，检查点清理
    expect(approvals.decide(ticket.id, "allow")?.status).toBe("resolved");
    await waitFor(() => task.status === "done", "task done", 4000);
    expect(task.result).toBe("大输出后写文件完成。");
    expect(fs.readFileSync(path.join(workspace, "after-compact.txt"), "utf8")).toBe("compact-ok");
    expect(store.size).toBe(0);

    // 恢复后的模型上下文：7 条大输出结果 + write_file 结果，配对依然完好
    expect(workerLlm.calls.length).toBe(9);
    const resumed = workerLlm.calls[8];
    const resumedTools = toolMessages(resumed);
    expect(resumedTools.map((m) => m.tool_call_id)).toEqual([
      "c_big_1",
      "c_big_2",
      "c_big_3",
      "c_big_4",
      "c_big_5",
      "c_big_6",
      "c_big_7",
      "c_write",
    ]);
    let resumedPairs = 0;
    for (let i = 0; i < resumed.length; i++) {
      const m = resumed[i];
      if (m.role === "assistant" && m.tool_calls?.length) {
        const follower = resumed[i + 1];
        expect(follower?.role).toBe("tool");
        expect(follower?.tool_call_id).toBe(m.tool_calls[0].id);
        resumedPairs++;
      }
    }
    expect(resumedPairs).toBe(8);
    await waitFor(() => !router.isBusy(), "router idle");
  });
});
