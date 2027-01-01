import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DurableEventInbox, eventKey } from "../src/event-inbox.js";
import { RouterSession, type RouterTurnInfo } from "../src/router-session.js";
import { Router } from "../src/router.js";
import { ReActWorker } from "../src/worker.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import { createEvent } from "../src/events.js";
import type { AgentEvent, Task } from "../src/types.js";
import type { ChatMessage, ChatOptions, ChatResponse, LLM } from "../src/llm.js";
import type { SessionStore } from "../src/sessions.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocketagent-run-inbox-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const inboxFile = (name = "router-inbox.json") => path.join(tmpDir, name);

function evt(text: string, extra?: Partial<AgentEvent>): AgentEvent {
  return createEvent("user", text, extra);
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await tick(5);
}

/** 按脚本应答的假模型；fail 表示该轮抛错，holdFirst 用来卡住第一轮制造批处理窗口 */
class ScriptedLLM implements LLM {
  calls: ChatMessage[][] = [];
  private turns: { content?: string; fail?: string }[];
  private gate?: Promise<void>;
  private openGate?: () => void;

  constructor(turns: ({ content?: string; fail?: string } | string)[], holdFirst = false) {
    this.turns = turns.map((t) => (typeof t === "string" ? { content: t } : t));
    if (holdFirst) {
      this.gate = new Promise((resolve) => {
        this.openGate = resolve;
      });
    }
  }

  release(): void {
    this.openGate?.();
    this.openGate = undefined;
    this.gate = undefined;
  }

  async complete(): Promise<string> {
    return "";
  }

  async chat(messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
    this.calls.push(messages.map((m) => ({ ...m })));
    if (this.gate) {
      const gate = this.gate;
      this.gate = undefined;
      await gate;
    }
    const turn = this.turns.shift() ?? { content: "（脚本已用完）" };
    if (turn.fail) throw new Error(turn.fail);
    return { content: turn.content ?? "", toolCalls: [] };
  }
}

interface SessionOpts {
  eventInbox?: DurableEventInbox;
  onError?: (err: Error, threadId?: string) => void;
  onTurn?: (info: RouterTurnInfo) => void;
  onUserExchange?: (exchange: { userText: string; assistantText: string; threadId?: string }) => void;
  sessions?: SessionStore;
}

function makeSession(llm: LLM, opts: SessionOpts = {}) {
  const replies: string[] = [];
  const session = new RouterSession({
    llm,
    contextBudget: false,
    reply: (text) => replies.push(text),
    dispatch: (): Task => {
      throw new Error("测试不应派活");
    },
    listTasks: () => [],
    getTask: () => undefined,
    steer: () => false,
    cancel: () => false,
    ...opts,
  });
  return { session, replies };
}

function makeRouter(llm: LLM, eventInbox: DurableEventInbox, onReply: (text: string) => void): Router {
  return new Router({
    llm,
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers: [new ReActWorker("w1")],
    mode: "llm",
    onReply: (text) => onReply(text),
    eventInbox,
  });
}

describe("DurableEventInbox 存储", () => {
  it("文件不存在视为空；enqueue 自动建目录并落盘，新实例按入队顺序读回 pending", () => {
    const file = path.join(tmpDir, "nested", "state", "router-inbox.json");
    const inbox = new DurableEventInbox(file);
    expect(inbox.pendingEvents()).toEqual([]);
    expect(inbox.recoverPending()).toEqual([]);
    expect(inbox.loadWarning).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);

    const first = evt("第一件事", { threadId: "work", triggerId: "tg-1" });
    const second = evt("第二件事", { threadId: "work" });
    expect(inbox.enqueue(first)).toMatchObject({ accepted: true, duplicate: false, key: "tg-1" });
    expect(inbox.enqueue(second)).toMatchObject({ accepted: true, duplicate: false, key: second.id });

    expect(fs.existsSync(file)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(inbox.pendingEvents().map((e) => e.text)).toEqual(["第一件事", "第二件事"]);
    expect(inbox.stats()).toMatchObject({ pending: 2, done: 0 });

    const reloaded = new DurableEventInbox(file);
    expect(reloaded.loadWarning).toBeUndefined();
    expect(reloaded.pendingEvents().map((e) => e.text)).toEqual(["第一件事", "第二件事"]);
    expect(reloaded.list().map((e) => e.status)).toEqual(["pending", "pending"]);
    expect(reloaded.recoverPending().map(eventKey)).toEqual(["tg-1", second.id]);
  });

  it("同 key 已 pending 或 done 时不重复入队、不重复写盘", () => {
    const file = inboxFile();
    const inbox = new DurableEventInbox(file);
    const first = evt("原始消息", { triggerId: "tg-dup" });
    expect(inbox.enqueue(first).accepted).toBe(true);
    const rawAfterFirst = fs.readFileSync(file, "utf8");

    // pending 重复：即使事件正文不同（重投被改写），也以 key 判重且不写盘
    const replay = evt("重投消息", { triggerId: "tg-dup" });
    expect(inbox.enqueue(replay)).toMatchObject({ accepted: false, duplicate: true, key: "tg-dup" });
    expect(inbox.pendingEvents().map((e) => e.text)).toEqual(["原始消息"]);
    expect(fs.readFileSync(file, "utf8")).toBe(rawAfterFirst);

    inbox.markDone(["tg-dup"]);
    const rawAfterDone = fs.readFileSync(file, "utf8");
    expect(inbox.enqueue(evt("完成后的重投", { triggerId: "tg-dup" }))).toMatchObject({
      accepted: false,
      duplicate: true,
      key: "tg-dup",
    });
    expect(inbox.pendingEvents()).toEqual([]);
    expect(fs.readFileSync(file, "utf8")).toBe(rawAfterDone);

    // 新实例同样能识别 done key
    const reloaded = new DurableEventInbox(file);
    expect(reloaded.enqueue(first)).toMatchObject({ accepted: false, duplicate: true, key: "tg-dup" });
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.list()[0].status).toBe("done");
  });

  it("markDone 持久化、幂等、忽略不存在 key；done 超上限裁剪最旧 done 且不动 pending", () => {
    let clock = 1000;
    const file = inboxFile();
    const inbox = new DurableEventInbox(file, { maxDone: 2, now: () => ++clock });
    const events = ["a", "b", "c", "d", "e"].map((k) => evt(`事件-${k}`, { triggerId: `tg-${k}` }));
    for (const e of events) inbox.enqueue(e);

    inbox.markDone(["tg-a", "tg-c", "tg-missing"]);
    const afterMark = new DurableEventInbox(file, { maxDone: 2 });
    expect(afterMark.pendingEvents().map(eventKey)).toEqual(["tg-b", "tg-d", "tg-e"]);
    expect(afterMark.list().filter((e) => e.status === "done").map((e) => e.key).sort()).toEqual(["tg-a", "tg-c"]);
    const doneA = afterMark.list().find((e) => e.key === "tg-a");
    expect(doneA?.doneAt).toBeTypeOf("number");

    // 幂等：重复标 done / 不存在的 key 不改状态、不重写文件
    const rawBefore = fs.readFileSync(file, "utf8");
    inbox.markDone(["tg-a", "tg-c"]);
    inbox.markDone(["tg-does-not-exist"]);
    inbox.markDone([]);
    expect(fs.readFileSync(file, "utf8")).toBe(rawBefore);

    // 再完成一条后 done 达 3 条 > maxDone=2：按完成时间裁掉最旧的 tg-a，pending 原样保留
    inbox.markDone(["tg-b"]);
    const trimmed = new DurableEventInbox(file, { maxDone: 2 });
    expect(trimmed.stats()).toMatchObject({ pending: 2, done: 2, total: 4 });
    expect(trimmed.pendingEvents().map(eventKey)).toEqual(["tg-d", "tg-e"]);
    expect(trimmed.list().filter((e) => e.status === "done").map((e) => e.key).sort()).toEqual(["tg-b", "tg-c"]);
  });

  it("损坏/非 JSON 文件降级为空并记录 loadWarning，下次写入前备份 .corrupt 且不覆盖已有备份", () => {
    const file = inboxFile();
    const garbage = "{ 这不是 JSON ]]";
    fs.writeFileSync(file, garbage, "utf8");
    const inbox = new DurableEventInbox(file);
    expect(inbox.pendingEvents()).toEqual([]);
    expect(inbox.loadWarning).toBeTruthy();
    // 仅加载时不丢原文件
    expect(fs.readFileSync(file, "utf8")).toBe(garbage);
    expect(fs.existsSync(`${file}.corrupt`)).toBe(false);

    const e1 = evt("恢复后的第一条", { triggerId: "tg-recover-1" });
    expect(inbox.enqueue(e1).accepted).toBe(true);
    expect(inbox.lastBackupPath).toBe(`${file}.corrupt`);
    expect(fs.readFileSync(`${file}.corrupt`, "utf8")).toBe(garbage);
    expect(new DurableEventInbox(file).pendingEvents().map(eventKey)).toEqual(["tg-recover-1"]);

    // 再次损坏：不覆盖已有 .corrupt，改用带后缀的备份路径
    const badShape = JSON.stringify({ version: 1, entries: [{ key: "x", status: "pending", event: { id: "x" } }] });
    fs.writeFileSync(file, badShape, "utf8");
    const inbox2 = new DurableEventInbox(file, { now: () => 424242 });
    expect(inbox2.pendingEvents()).toEqual([]);
    expect(inbox2.loadWarning).toContain("结构");
    inbox2.enqueue(evt("形状修复后的第一条", { triggerId: "tg-recover-2" }));
    expect(inbox2.lastBackupPath).toBe(`${file}.corrupt.424242`);
    expect(fs.readFileSync(`${file}.corrupt`, "utf8")).toBe(garbage);
    expect(fs.readFileSync(`${file}.corrupt.424242`, "utf8")).toBe(badShape);
    expect(new DurableEventInbox(file).pendingEvents().map(eventKey)).toEqual(["tg-recover-2"]);
  });

  it("pending 到上限时明确拒绝新增，不静默丢已有事件；腾出容量后可再入队", () => {
    const file = inboxFile();
    const inbox = new DurableEventInbox(file, { maxPending: 2 });
    expect(inbox.enqueue(evt("一", { triggerId: "tg-p1" })).accepted).toBe(true);
    expect(inbox.enqueue(evt("二", { triggerId: "tg-p2" })).accepted).toBe(true);
    const rejected = inbox.enqueue(evt("三", { triggerId: "tg-p3" }));
    expect(rejected).toMatchObject({ accepted: false, duplicate: false, key: "tg-p3" });
    expect(rejected.reason).toContain("pending-limit");
    expect(inbox.pendingEvents().map(eventKey)).toEqual(["tg-p1", "tg-p2"]);
    expect(new DurableEventInbox(file, { maxPending: 2 }).pendingEvents().map(eventKey)).toEqual(["tg-p1", "tg-p2"]);

    inbox.markDone(["tg-p1"]);
    expect(inbox.enqueue(evt("三", { triggerId: "tg-p3" })).accepted).toBe(true);
    const reloaded = new DurableEventInbox(file, { maxPending: 2 });
    expect(reloaded.pendingEvents().map(eventKey)).toEqual(["tg-p2", "tg-p3"]);
    expect(reloaded.stats()).toMatchObject({ pending: 2, done: 1 });
  });

  it("落盘失败时 enqueue 抛错、回滚内存新增，不破坏原路径内容", () => {
    // 把父目录位置占成普通文件：读文件 ENOTDIR、写/备份也必然失败
    const blocker = path.join(tmpDir, "blocked");
    fs.writeFileSync(blocker, "i am a file", "utf8");
    const inbox = new DurableEventInbox(path.join(blocker, "inbox.json"));
    expect(inbox.loadWarning).toBeTruthy();
    expect(() => inbox.enqueue(evt("写不进去", { triggerId: "tg-io" }))).toThrow();
    expect(inbox.pendingEvents()).toEqual([]);
    expect(inbox.stats().total).toBe(0);
    expect(fs.readFileSync(blocker, "utf8")).toBe("i am a file");
  });
});

describe("RouterSession 持久化与恢复", () => {
  it("首轮模型失败事件保持 pending；新会话 replayPending 后重新处理并标 done；再次 replay 不调模型", async () => {
    const file = inboxFile();
    const llm1 = new ScriptedLLM([{ fail: "模型不可用" }]);
    const errors1: Error[] = [];
    const inbox1 = new DurableEventInbox(file);
    const { session: session1, replies: replies1 } = makeSession(llm1, {
      eventInbox: inbox1,
      onError: (err) => errors1.push(err),
    });
    session1.offer(evt("帮我记住：周五交报告", { threadId: "work", triggerId: "tg-retry-1" }));
    await session1.drain();

    expect(errors1.map((e) => e.message)).toEqual(["模型不可用"]);
    expect(replies1).toEqual([]);
    expect(llm1.calls).toHaveLength(1);
    // 失败批次不标 done：磁盘上仍是 pending
    const afterCrash = new DurableEventInbox(file);
    expect(afterCrash.pendingEvents().map(eventKey)).toEqual(["tg-retry-1"]);
    expect(afterCrash.stats()).toMatchObject({ pending: 1, done: 0 });
    expect(afterCrash.list()[0].status).toBe("pending");

    // 模拟进程重启：新 store / 新 RouterSession / 新 LLM
    const llm2 = new ScriptedLLM([{ content: "记下了，周五交报告。" }]);
    const inbox2 = new DurableEventInbox(file);
    const { session: session2, replies: replies2 } = makeSession(llm2, { eventInbox: inbox2 });
    expect(session2.replayPending()).toBe(1);
    await session2.drain();

    expect(llm2.calls).toHaveLength(1);
    const userMsg = llm2.calls[0].find((m) => m.role === "user")?.content ?? "";
    expect(userMsg).toContain("帮我记住：周五交报告");
    expect(replies2).toEqual(["记下了，周五交报告。"]);
    const afterRecovery = new DurableEventInbox(file);
    expect(afterRecovery.pendingEvents()).toEqual([]);
    expect(afterRecovery.list().map((e) => e.key)).toEqual(["tg-retry-1"]);
    expect(afterRecovery.list()[0].status).toBe("done");
    expect(afterRecovery.list()[0].doneAt).toBeTypeOf("number");

    // 再次 replay（同会话 / 新会话）都没有可重放事件，模型不再被调用
    const callsBefore = llm2.calls.length;
    expect(session2.replayPending()).toBe(0);
    await session2.drain();
    expect(llm2.calls).toHaveLength(callsBefore);
    const llm3 = new ScriptedLLM([{ content: "不该出现" }]);
    const { session: session3 } = makeSession(llm3, { eventInbox: new DurableEventInbox(file) });
    expect(session3.replayPending()).toBe(0);
    await session3.drain();
    expect(llm3.calls).toHaveLength(0);
  });

  it("跨重启去重：已 done 的同 triggerId 被忽略且不唤醒模型；不同 triggerId 正常处理", async () => {
    const file = inboxFile();
    const llm1 = new ScriptedLLM([{ content: "第一件事收到" }]);
    const { session: session1, replies: replies1 } = makeSession(llm1, {
      eventInbox: new DurableEventInbox(file),
    });
    session1.offer(evt("第一件事", { threadId: "t1", triggerId: "tg-dedup-1" }));
    await session1.drain();
    expect(replies1).toEqual(["第一件事收到"]);

    // 重启后同一 triggerId 重投（事件 id 变了也没关系）：duplicate，不进内存队列、不调模型
    const llm2 = new ScriptedLLM([{ content: "第二件事收到" }]);
    const { session: session2, replies: replies2 } = makeSession(llm2, {
      eventInbox: new DurableEventInbox(file),
    });
    session2.offer(evt("第一件事（重投）", { threadId: "t1", triggerId: "tg-dedup-1" }));
    await tick(20);
    expect(session2.pendingCount).toBe(0);
    expect(session2.turnCount).toBe(0);
    expect(llm2.calls).toHaveLength(0);
    expect(replies2).toEqual([]);

    // 不同 triggerId：正常入队并处理
    session2.offer(evt("第二件事", { threadId: "t1", triggerId: "tg-dedup-2" }));
    await session2.drain();
    expect(llm2.calls).toHaveLength(1);
    expect(replies2).toEqual(["第二件事收到"]);
    const after = new DurableEventInbox(file);
    expect(after.pendingEvents()).toEqual([]);
    expect(after.list().filter((e) => e.status === "done").map((e) => e.key).sort()).toEqual([
      "tg-dedup-1",
      "tg-dedup-2",
    ]);
  });

  it("同 thread 多条事件合并成功时全部标 done；在途/排队中的事件不会被 replay 重复入队", async () => {
    const file = inboxFile();
    const llm = new ScriptedLLM([{ content: "第一批回答" }, { content: "第二批回答" }], true);
    const turns: RouterTurnInfo[] = [];
    const inbox = new DurableEventInbox(file);
    const { session, replies } = makeSession(llm, {
      eventInbox: inbox,
      onTurn: (info) => turns.push(info),
    });

    session.offer(evt("甲", { threadId: "t1", triggerId: "tg-b1" }));
    await waitFor(() => llm.calls.length >= 1);
    expect(llm.calls).toHaveLength(1);

    session.offer(evt("乙", { threadId: "t1", triggerId: "tg-b2" }));
    session.offer(evt("丙", { threadId: "t1", triggerId: "tg-b3" }));
    // 三条都在磁盘 pending，但甲在途、乙丙在内存队列：本次 replay 不应重复放回任何一条
    expect(new DurableEventInbox(file).pendingEvents().map(eventKey)).toEqual(["tg-b1", "tg-b2", "tg-b3"]);
    expect(session.replayPending()).toBe(0);
    expect(session.pendingCount).toBe(2);

    llm.release();
    await session.drain();

    expect(turns.map((t) => t.batch)).toEqual([1, 2]);
    expect(llm.calls).toHaveLength(2);
    // 第二批请求的消息里带着上一轮历史，本批内容在最后一条 user 消息
    const secondMsg = llm.calls[1].at(-1)?.content ?? "";
    expect(secondMsg).toContain("乙");
    expect(secondMsg).toContain("丙");
    expect(replies).toEqual(["第一批回答", "第二批回答"]);
    const after = new DurableEventInbox(file);
    expect(after.pendingEvents()).toEqual([]);
    expect(after.stats()).toMatchObject({ pending: 0, done: 3 });
    expect(after.list().map((e) => e.key).sort()).toEqual(["tg-b1", "tg-b2", "tg-b3"]);
    expect(after.list().every((e) => e.status === "done")).toBe(true);
  });

  it("失败批次不误标 done：成功的首批正常 done，随后失败的多事件批次全部保持 pending", async () => {
    const file = inboxFile();
    // 首轮卡住以制造积压，第二轮（合并两条事件）抛错
    const llm = new ScriptedLLM([{ content: "首批正常" }, { fail: "上游 502" }], true);
    const errors: Error[] = [];
    const inbox = new DurableEventInbox(file);
    const { session, replies } = makeSession(llm, {
      eventInbox: inbox,
      onError: (err) => errors.push(err),
    });
    session.offer(evt("一", { threadId: "t1", triggerId: "tg-f1" }));
    await waitFor(() => llm.calls.length >= 1);
    session.offer(evt("二", { threadId: "t1", triggerId: "tg-f2" }));
    session.offer(evt("三", { threadId: "t1", triggerId: "tg-f3" }));
    llm.release();
    await session.drain();

    expect(replies).toEqual(["首批正常"]);
    expect(errors.map((e) => e.message)).toEqual(["上游 502"]);
    expect(llm.calls).toHaveLength(2);
    expect((llm.calls[1].at(-1)?.content ?? "")).toContain("二");
    expect((llm.calls[1].at(-1)?.content ?? "")).toContain("三");
    const after = new DurableEventInbox(file);
    // 首批 tg-f1 已 done；失败批次的两条仍是 pending，重启/显式 replay 才会重试
    expect(after.pendingEvents().map(eventKey)).toEqual(["tg-f2", "tg-f3"]);
    expect(after.stats()).toMatchObject({ pending: 2, done: 1 });
    expect(after.list().find((e) => e.key === "tg-f1")?.status).toBe("done");
  });

  it("markDone 抛错只经 onError 报告，不阻断回复、会话保存与 onTurn", async () => {
    const file = inboxFile();
    const inbox = new DurableEventInbox(file);
    inbox.markDone = () => {
      throw new Error("磁盘只读");
    };
    const llm = new ScriptedLLM([{ content: "照常回复" }]);
    const errors: { err: Error; threadId?: string }[] = [];
    const turns: RouterTurnInfo[] = [];
    const saved: Record<string, ChatMessage[]> = {};
    const sessions: SessionStore = {
      load: (id) => saved[id] ?? [],
      save: (id, messages) => {
        saved[id] = messages.map((m) => ({ ...m }));
      },
      list: () => [],
      remove: () => true,
    };
    const { session, replies } = makeSession(llm, {
      eventInbox: inbox,
      sessions,
      onError: (err, threadId) => errors.push({ err, threadId }),
      onTurn: (info) => turns.push(info),
    });

    session.offer(evt("照常处理", { threadId: "t1", triggerId: "tg-md-err" }));
    await session.drain();

    expect(replies).toEqual(["照常回复"]);
    expect(turns).toHaveLength(1);
    expect(saved["router__t1"]?.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(errors.map((e) => e.err.message)).toContain("磁盘只读");
    // 不把内部标记失败伪装成「模型请求失败」发给用户
    const markErr = errors.find((e) => e.err.message === "磁盘只读");
    expect(markErr?.threadId).toBeUndefined();
    // 标记失败时磁盘事件仍是 pending，重启后还会重试（至少一次）
    expect(new DurableEventInbox(file).pendingEvents().map(eventKey)).toEqual(["tg-md-err"]);
  });

  it("enqueue 抛错 fail-open 入内存队列并报告 onError；pending 上限拒绝也不静默丢事件", async () => {
    // A. 落盘直接抛错：可用性优先，事件仍被模型处理
    const fileA = inboxFile("fail-open.json");
    const inboxA = new DurableEventInbox(fileA);
    inboxA.enqueue = () => {
      throw new Error("EACCES: 只读文件系统");
    };
    const llmA = new ScriptedLLM([{ content: "仍然回答" }]);
    const errorsA: Error[] = [];
    const { session: sessionA, replies: repliesA } = makeSession(llmA, {
      eventInbox: inboxA,
      onError: (err) => errorsA.push(err),
    });
    sessionA.offer(evt("写盘失败也不能丢", { threadId: "t1", triggerId: "tg-fail-open" }));
    await sessionA.drain();
    expect(errorsA.map((e) => e.message)).toContain("EACCES: 只读文件系统");
    expect(repliesA).toEqual(["仍然回答"]);
    expect(llmA.calls).toHaveLength(1);
    expect((llmA.calls[0].find((m) => m.role === "user")?.content ?? "")).toContain("写盘失败也不能丢");

    // B. pending 到上限被明确拒绝：报告 onError 后 fail-open 处理，不悄悄消失
    const fileB = inboxFile("limit.json");
    const inboxB = new DurableEventInbox(fileB, { maxPending: 1 });
    expect(inboxB.enqueue(evt("已有待处理", { triggerId: "tg-existing" })).accepted).toBe(true);
    const llmB = new ScriptedLLM([{ content: "超限也回答" }]);
    const errorsB: Error[] = [];
    const { session: sessionB, replies: repliesB } = makeSession(llmB, {
      eventInbox: inboxB,
      onError: (err) => errorsB.push(err),
    });
    sessionB.offer(evt("超限事件", { threadId: "t1", triggerId: "tg-limit" }));
    await sessionB.drain();
    expect(errorsB.some((e) => e.message.includes("pending-limit"))).toBe(true);
    expect(repliesB).toEqual(["超限也回答"]);
    expect(llmB.calls).toHaveLength(1);
    // 磁盘上原有的 pending 原样保留，没有被新事件挤掉
    const afterB = new DurableEventInbox(fileB, { maxPending: 1 });
    expect(afterB.pendingEvents().map(eventKey)).toEqual(["tg-existing"]);
    expect(afterB.stats()).toMatchObject({ pending: 1, done: 0 });
  });
});

describe("Router.resumePendingEvents", () => {
  it("llm 模式重放 pending 并正常回复、标 done", async () => {
    const file = inboxFile();
    const seed = new DurableEventInbox(file);
    seed.enqueue(evt("上次没回的消息", { threadId: "t1", triggerId: "tg-resume-1" }));

    const llm = new ScriptedLLM([{ content: "补上了：收到上次的消息" }]);
    const replies: string[] = [];
    const router = makeRouter(llm, new DurableEventInbox(file), (text) => replies.push(text));
    expect(router.resumePendingEvents()).toBe(1);
    await waitFor(() => replies.length > 0 && !router.isBusy());

    expect(replies).toEqual(["补上了：收到上次的消息"]);
    expect(llm.calls).toHaveLength(1);
    expect((llm.calls[0].find((m) => m.role === "user")?.content ?? "")).toContain("上次没回的消息");
    const after = new DurableEventInbox(file);
    expect(after.pendingEvents()).toEqual([]);
    expect(after.list().map((e) => ({ key: e.key, status: e.status }))).toEqual([
      { key: "tg-resume-1", status: "done" },
    ]);
    // 再次调用没有可重放的事件，不调模型
    expect(router.resumePendingEvents()).toBe(0);
    await tick(10);
    expect(llm.calls).toHaveLength(1);
  });

  it("program 模式返回 0、不创建会话、不调模型，pending 留在磁盘", async () => {
    const file = inboxFile();
    const seed = new DurableEventInbox(file);
    seed.enqueue(evt("等切到 llm 再恢复", { threadId: "t1", triggerId: "tg-prog-1" }));

    const llm = new ScriptedLLM([{ content: "不该被调用" }]);
    const replies: string[] = [];
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      onReply: (text) => replies.push(text),
      eventInbox: new DurableEventInbox(file),
    });
    expect(router.getMode()).toBe("program");
    expect(router.resumePendingEvents()).toBe(0);
    await tick(20);
    expect(llm.calls).toHaveLength(0);
    expect(replies).toEqual([]);
    expect(new DurableEventInbox(file).pendingEvents().map(eventKey)).toEqual(["tg-prog-1"]);
  });

  it("Router.post 端到端跨重启去重：完成后的 triggerId 重投不再调模型，新事件正常处理", async () => {
    const file = inboxFile();
    const llm1 = new ScriptedLLM([{ content: "第一次处理完成" }]);
    const replies1: string[] = [];
    const router1 = makeRouter(llm1, new DurableEventInbox(file), (text) => replies1.push(text));
    router1.post(createEvent("user", "请处理这件事", { threadId: "t1", triggerId: "tg-router-dedup" }));
    await waitFor(() => replies1.length > 0 && !router1.isBusy());
    expect(replies1).toEqual(["第一次处理完成"]);
    expect(new DurableEventInbox(file).pendingEvents()).toEqual([]);

    // 模拟重启：新 Router 的 IntakeLedger 是空的，去重必须靠持久化收件箱接住
    // duplicate 被忽略、不消耗脚本轮次；唯一的模型调用留给后面的新事件
    const llm2 = new ScriptedLLM([{ content: "另一件事收到" }]);
    const replies2: string[] = [];
    const router2 = makeRouter(llm2, new DurableEventInbox(file), (text) => replies2.push(text));
    router2.post(createEvent("user", "请处理这件事（重投）", { threadId: "t1", triggerId: "tg-router-dedup" }));
    await tick(30);
    expect(llm2.calls).toHaveLength(0);
    expect(replies2).toEqual([]);
    expect(router2.isBusy()).toBe(false);

    router2.post(createEvent("user", "另一件事", { threadId: "t1", triggerId: "tg-router-2" }));
    await waitFor(() => replies2.length > 0 && !router2.isBusy());
    expect(replies2).toEqual(["另一件事收到"]);
    expect(llm2.calls).toHaveLength(1);
    const after = new DurableEventInbox(file);
    expect(after.pendingEvents()).toEqual([]);
    expect(after.stats()).toMatchObject({ pending: 0, done: 2 });
    expect(after.list().map((e) => e.key).sort()).toEqual(["tg-router-2", "tg-router-dedup"]);
  });
});
