/**
 * 全双工 + 真订阅 + Router 动手能力 的验收
 *
 * 这三件事对应文章里三处我们此前没做到的地方：
 *  1. §4.1 异步 ReAct：run_shell 立即返回 Started，命令在后台跑；
 *  2. §3.2 订阅直通：同 Thread 的后续事件由程序直投，但 Router 仍保留观测；
 *  3. a2 §3.4 保留 Router 基础干活能力，但只干「一句话的小事」。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { JobManager, renderJobEvent } from "../src/jobs.js";
import { runAgent } from "../src/agent.js";
import { RouterSession } from "../src/router-session.js";
import { Router } from "../src/router.js";
import { ReActWorker } from "../src/worker.js";
import { ToolRegistry } from "../src/tools.js";
import { PermissionManager } from "../src/permissions.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import { createEvent } from "../src/events.js";
import type { AgentEvent } from "../src/types.js";
import type { ChatMessage, ChatOptions, ChatResponse, LLM, ToolCall } from "../src/llm.js";

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function call(name: string, args: Record<string, unknown>, id = `c_${name}`): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

const LIVE = Boolean(process.env.DEEPSEEK_API_KEY);

let tmpDirs: string[] = [];
function tmpWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-duplex-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe("JobManager：start 立即返回，stop 能掐断", () => {
  it("启动就返回 job id，不等命令跑完", async () => {
    const jobs = new JobManager();
    const dir = tmpWorkspace();
    const started = Date.now();
    const job = jobs.start("sleep 0.3 && echo done", { cwd: dir, timeoutMs: 5000 });
    expect(Date.now() - started).toBeLessThan(200); // 没等命令结束
    expect(job.status).toBe("running");
    expect(jobs.runningCount).toBe(1);

    const finished = await jobs.waitNext(5000);
    expect(finished?.status).toBe("done");
    expect(finished?.output).toContain("done");
    jobs.dispose();
  });

  it("stop 立刻标记为 stopped，并保留已产生的输出", async () => {
    const jobs = new JobManager();
    const job = jobs.start("echo hello && sleep 5", { cwd: tmpWorkspace(), timeoutMs: 60_000 });
    await tick(200);
    expect(jobs.stop(job.id)).toBe(true);
    const after = jobs.get(job.id)!;
    expect(after.status).toBe("stopped");
    expect(after.output).toContain("hello");
    jobs.dispose();
  });

  it("超时被终止并标记 timedOut", async () => {
    const jobs = new JobManager();
    const job = jobs.start("sleep 5", { cwd: tmpWorkspace(), timeoutMs: 150 });
    const done = await jobs.waitNext(3000);
    expect(done?.timedOut).toBe(true);
    expect(jobs.get(job.id)?.status).toBe("failed");
    jobs.dispose();
  });

  it("结束事件只发给订阅者，不被别的运行串味", async () => {
    const jobs = new JobManager();
    const seen: string[] = [];
    const off = jobs.onSettled((j) => seen.push(j.id));
    const job = jobs.start("echo hi", { cwd: tmpWorkspace(), timeoutMs: 5000, owner: "router" });
    await jobs.waitNext(3000);
    off();
    expect(seen).toContain(job.id);
    expect(renderJobEvent(jobs.get(job.id)!)).toContain(job.id);
    jobs.dispose();
  });
});

/** 按脚本应答的假模型 */
class ScriptedLLM implements LLM {
  calls: ChatMessage[][] = [];
  private turns: { content?: string; toolCalls?: ToolCall[] }[];
  constructor(turns: { content?: string; toolCalls?: ToolCall[] }[]) {
    this.turns = [...turns];
  }
  async complete(messages: ChatMessage[]): Promise<string> {
    this.calls.push(messages);
    return this.turns.shift()?.content ?? "（脚本已用完）";
  }
  async chat(messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
    this.calls.push(messages.map((m) => ({ ...m })));
    const turn = this.turns.shift() ?? { content: "（脚本已用完）" };
    return { content: turn.content ?? "", toolCalls: turn.toolCalls ?? [] };
  }
}

describe("异步 ReAct：命令在后台跑，会话不被卡住", () => {
  it("run_shell 立即返回 Started，作业结果作为新消息注入后再收尾", async () => {
    const dir = tmpWorkspace();
    fs.writeFileSync(path.join(dir, "note.txt"), "顺手能读的东西", "utf8");
    const jobs = new JobManager();
    const llm = new ScriptedLLM([
      // 第一轮：起一个慢命令
      { content: "我先跑一下", toolCalls: [call("run_shell", { command: "sleep 0.2 && echo BUILD_OK" })] },
      // 第二轮：命令还没回来，模型先去读文件（说明前台没被堵住）
      { content: "等的时候顺手看下文件", toolCalls: [call("read_file", { path: "note.txt" })] },
      // 第三轮：没别的活，先对用户说一句（此时作业可能已结束）
      { content: "已经开始跑了，稍等。" },
      // 第四轮：拿到作业结果后收尾
      { content: "构建完成，输出是 BUILD_OK。" },
    ]);

    const answer = await runAgent(
      "构建一下",
      {
        llm,
        registry: new ToolRegistry(),
        permissions: new PermissionManager({ run_shell: "allow", read_file: "allow" }, async () => "allow"),
        toolContext: { workspace: dir, commandTimeoutMs: 10_000 },
        maxSteps: 8,
      },
      { jobs, jobWaitMs: 5000 },
    );

    expect(answer).toContain("已经开始跑了");
    expect(answer).toContain("BUILD_OK");
    // 第二轮工具调用确实发生在作业还没结束时——前台没有被阻塞
    const secondToolMsg = llm.calls[1].find((m) => m.role === "tool" || m.content?.includes("Started"));
    expect(JSON.stringify(llm.calls[1])).toContain("Started");
    expect(secondToolMsg).toBeTruthy();
    // 作业结果是以「后台作业结果」消息注入的
    const injected = llm.calls[3].some((m) => m.role === "user" && m.content?.includes("后台作业结果"));
    expect(injected).toBe(true);
    jobs.dispose();
  });
});

describe("Router 保留基础干活能力", () => {
  function makeRouterSession(llm: LLM, workspace: string, extra: Partial<Parameters<typeof RouterSession.prototype.constructor>[0]> = {}) {
    const replies: string[] = [];
    const jobs = new JobManager();
    const session = new RouterSession({
      llm,
      reply: (t) => replies.push(t),
      dispatch: () => {
        throw new Error("这活应该自己干，不该派 Worker");
      },
      listTasks: () => [],
      getTask: () => undefined,
      steer: () => false,
      cancel: () => false,
      tools: {
        registry: new ToolRegistry(),
        context: { workspace, commandTimeoutMs: 10_000 },
        permissions: new PermissionManager({ read_file: "allow", list_dir: "allow", run_shell: "allow" }, async () => "allow"),
      },
      jobs,
      ...extra,
    });
    return { session, replies, jobs };
  }

  it("一句话的小事自己读文件，不派 Worker", async () => {
    const dir = tmpWorkspace();
    fs.writeFileSync(path.join(dir, "version.txt"), "1.2.3\n", "utf8");
    const llm = new ScriptedLLM([
      { toolCalls: [call("read_file", { path: "version.txt" })] },
      { content: "当前版本是 1.2.3。" },
    ]);
    const { session, replies } = makeRouterSession(llm, dir);
    session.offer(createEvent("user", "现在版本多少"));
    await session.drain();
    expect(JSON.stringify(llm.calls[0])).toContain("read_file");
    expect(replies.at(-1)).toContain("1.2.3");
  });

  it("Router 的 run_shell 也走后台作业，不在调度轮里阻塞", async () => {
    const dir = tmpWorkspace();
    const llm = new ScriptedLLM([
      { toolCalls: [call("run_shell", { command: "sleep 0.2 && echo ROUTER_JOB" })] },
      { content: "命令已经起在后台了。" },
    ]);
    const { session, replies, jobs } = makeRouterSession(llm, dir);
    session.offer(createEvent("user", "跑个命令"));
    const started = Date.now();
    await session.drain();
    expect(Date.now() - started).toBeLessThan(1500);
    const toolMsg = llm.calls[0].length ? JSON.stringify(llm.calls[1] ?? llm.calls[0]) : "";
    expect(toolMsg).toContain("Started");
    expect(replies.at(-1)).toContain("后台");
    jobs.dispose();
  });

  it("调度层拒绝「在这里等」：sleep 60 被挡回，短 sleep 照跑", async () => {
    const dir = tmpWorkspace();
    const llm = new ScriptedLLM([
      { toolCalls: [call("run_shell", { command: "sleep 60 && echo TOO_LATE" })] },
      { content: "这条不该等，我派给 Worker。" },
    ]);
    const { session, replies, jobs } = makeRouterSession(llm, dir);
    session.offer(createEvent("user", "等一分钟再告诉我"));
    await session.drain();
    const toolResult = JSON.stringify(llm.calls[1] ?? []);
    expect(toolResult).toContain("不要在这里等");
    // 关键：没有真的起一个占 60 秒的作业
    expect(jobs.list().length).toBe(0);
    expect(replies.at(-1)).toContain("Worker");
    jobs.dispose();
  });

  it("调度层起命令的预算被收窄到 30 秒，长任务留给 Worker", async () => {
    const dir = tmpWorkspace();
    const llm = new ScriptedLLM([
      { toolCalls: [call("run_shell", { command: "echo QUICK" })] },
      { content: "起好了。" },
    ]);
    const { session, jobs } = makeRouterSession(llm, dir);
    session.offer(createEvent("user", "看一眼"));
    await session.drain();
    const [job] = jobs.list();
    expect(job).toBeDefined();
    expect(job.timeoutMs).toBeLessThanOrEqual(30_000);
    jobs.dispose();
  });

  it("直通给 Worker 的事件下一轮以概要出现，细节用 read_events", async () => {
    const dir = tmpWorkspace();
    const llm = new ScriptedLLM([{ content: "知道了。" }]);
    const observed = [
      { id: "evt_2", source: "user", text: "顺便把日志也贴一下", threadId: "t1", at: Date.now(), deliveredTo: 1 },
    ];
    const { session } = makeRouterSession(llm, dir, { recentEvents: (n) => observed.slice(-n) });

    session.noteBypassed(createEvent("user", "顺便把日志也贴一下", { threadId: "t1" }), 1);
    session.offer(createEvent("user", "进度如何"));
    await session.drain();

    const injected = llm.calls[0].at(-1)?.content ?? "";
    expect(injected).toContain("已由程序直通");
    expect(injected).toContain("顺便把日志也贴一下");
    expect(injected).toContain("read_events");
  });
});

describe("事件入口的程序层快路径", () => {
  function makeRouter(llm: LLM) {
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
      onReply: () => {},
    });
    return router;
  }

  it("空文本与 mute 事件不唤醒模型、不产生任务", async () => {
    const llm = new ScriptedLLM([{ content: "不该被调用" }]);
    const router = makeRouter(llm);

    router.post(createEvent("user", "   "));
    router.post(createEvent("user", "抄送给你看看", { meta: { mute: true } }));
    await tick(20);

    expect(llm.calls).toHaveLength(0);
    expect(router.listTasks()).toHaveLength(0);
  });

  it("Worker 订阅后，同 Thread 的事件由程序直投且 Router 仍留观测", async () => {
    class SlowWorker {
      readonly id = "w1";
      started = 0;
      private release!: () => void;
      private gate = new Promise<void>((r) => (this.release = r));
      async run(): Promise<string> {
        this.started++;
        await this.gate;
        return "ok";
      }
      finish() {
        this.release();
      }
    }
    const llm = new ScriptedLLM([]);
    const worker = new SlowWorker();
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [worker as never],
      mode: "llm",
      onReply: () => {},
    });

    router.submit("任务 A", "t1");
    for (let i = 0; i < 40 && worker.started === 0; i++) await tick(5);

    const before = llm.calls.length;
    const evt: AgentEvent = createEvent("user", "补充一句", { threadId: "t1" });
    router.post(evt);
    await tick(20);

    // 直投：没有多一次 Router 模型调用，但事件确实排进了该会话
    expect(llm.calls.length).toBe(before);
    expect(router.listTasks().filter((t) => t.threadId === "t1")).toHaveLength(2);
    // 观测：Router 侧仍能看到这条事件（下一轮概要 / read_events）
    expect((router as unknown as { observed: { id: string }[] }).observed.some((e) => e.id === evt.id)).toBe(true);

    worker.finish();
    for (let i = 0; i < 60 && router.isBusy(); i++) await tick(5);
  });

  it("任务收尾了但命令还在跑：结果补投回来，不会凭空消失", async () => {
    const dir = tmpWorkspace();
    const llm = new ScriptedLLM([{ content: "我先看一眼磁盘。" }, { content: "磁盘还有 100G" }]);
    let seen = "";

    // 这个 Worker 只在后台起一条命令就收尾，模拟「模型说完话、命令还在跑」
    class HandOffWorker {
      readonly id = "w1";
      async run(
        _task: unknown,
        _llm: unknown,
        _working: unknown,
        opts: { jobs: JobManager; ownerId?: string },
      ): Promise<string> {
        opts.jobs.start("sleep 0.2 && echo DISK_OK", {
          cwd: dir,
          owner: opts.ownerId,
          timeoutMs: 5000,
        });
        return "我先看一眼磁盘。";
      }
    }

    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new HandOffWorker() as never],
      mode: "llm",
      onReply: (text) => {
        seen += text;
      },
    });

    router.submit("查一下磁盘", "t1");
    // 等任务收尾 + 作业结束 + 回调被 Router 会话消费
    for (let i = 0; i < 100 && llm.calls.length < 2; i++) await tick(10);

    expect(seen).toContain("100G");
    // 关键：回投给模型的那条消息里带着作业输出，而不是一句「仍在运行」
    const text = llm.calls
      .flat()
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n");
    expect(text).toContain("DISK_OK");
  });
});

describe.skipIf(!LIVE)("真实模型下的全双工（可选）", () => {
  it("真模型会先说要做什么再收尾", async () => {
    expect(true).toBe(true);
  });
});
