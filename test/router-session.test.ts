import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RouterSession,
  claimsUnlandedDispatch,
  renderBatch,
  trunkOnly,
} from "../src/router-session.js";
import { Router } from "../src/router.js";
import { ReActWorker, type WorkerHandle } from "../src/worker.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import { createEvent } from "../src/events.js";
import { ToolRegistry, type ToolSpec } from "../src/tools.js";
import { PermissionManager } from "../src/permissions.js";
import { FileSessionStore } from "../src/sessions.js";
import { JobManager } from "../src/jobs.js";
import { loadSkillTool } from "../src/personal-tools.js";
import { SkillRegistry } from "../src/skills.js";
import type { AgentEvent, Task } from "../src/types.js";
import type { ChatMessage, ChatOptions, ChatResponse, LLM, ToolCall } from "../src/llm.js";

function call(name: string, args: Record<string, unknown>, id = `c_${name}`): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

/** 按脚本应答的假模型；gate 用来制造「上一轮还没结束」的窗口以测试批处理 */
class ScriptedLLM implements LLM {
  calls: ChatMessage[][] = [];
  private turns: { content?: string; toolCalls?: ToolCall[] }[];
  private gate?: Promise<void>;
  private openGate?: () => void;

  constructor(turns: { content?: string; toolCalls?: ToolCall[] }[], holdFirst = false) {
    this.turns = [...turns];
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

  async complete(messages: ChatMessage[]): Promise<string> {
    this.calls.push(messages);
    const turn = this.turns.shift();
    return turn?.content ?? "（脚本已用完）";
  }

  async chat(messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
    this.calls.push(messages.map((m) => ({ ...m })));
    if (this.gate) {
      const gate = this.gate;
      this.gate = undefined;
      await gate;
    }
    const turn = this.turns.shift() ?? { content: "（脚本已用完）" };
    return { content: turn.content ?? "", toolCalls: turn.toolCalls ?? [] };
  }
}

function event(text: string, extra?: Partial<AgentEvent>): AgentEvent {
  return createEvent("user", text, extra);
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSession(llm: LLM) {
  const replies: string[] = [];
  const dispatched: { goal: string; threadId?: string }[] = [];
  const tasks: Task[] = [];
  const session = new RouterSession({
    llm,
    reply: (text) => replies.push(text),
    dispatch: (goal, threadId) => {
      dispatched.push({ goal, threadId });
      const task: Task = {
        id: `task_${tasks.length + 1}`,
        threadId: threadId ?? `th_${tasks.length + 1}`,
        goal,
        status: "queued",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      tasks.push(task);
      return task;
    },
    listTasks: () => tasks,
    getTask: (id) => tasks.find((t) => t.id === id),
    steer: () => true,
    cancel: () => true,
  });
  return { session, replies, dispatched, tasks };
}

describe("RouterSession 上下文形状", () => {
  it("单条事件渲染出 id 与来源，保留原话", () => {
    const text = renderBatch([{ event: event("帮我看下 README", { threadId: "work" }), at: 0 }]);
    expect(text).toContain("来源=user");
    expect(text).toContain("会话=work");
    expect(text).toContain("帮我看下 README");
    expect(text).not.toContain("积压");
  });

  it("多条事件合并成一条消息，并标明积压条数", () => {
    const text = renderBatch([
      { event: event("查天气"), at: 0 },
      { event: event("写周报"), at: 1 },
      { event: event("看日程"), at: 2 },
    ]);
    expect(text).toContain("3 条事件");
    expect(text).toContain("查天气");
    expect(text).toContain("看日程");
  });

  it("回调事件带上任务 id 与状态，超长结果被截断", () => {
    const long = "x".repeat(5000);
    const text = renderBatch([
      {
        event: createEvent("callback", long, { threadId: "t1", meta: { taskId: "task_1", status: "done" } }),
        at: 0,
      },
    ]);
    expect(text).toContain("任务=task_1");
    expect(text).toContain("状态=done");
    expect(text.length).toBeLessThan(long.length);
    expect(text).toContain("read_task");
  });

  it("落盘只留主干：工具往返与空回复都被丢掉", () => {
    const trunk = trunkOnly([
      { role: "system", content: "prompt" },
      { role: "user", content: "帮我看下 README" },
      { role: "assistant", content: "好，我去看", tool_calls: [call("dispatch_worker", { goal: "读 README" })] },
      { role: "tool", tool_call_id: "c_dispatch_worker", content: "{\"taskId\":\"t1\"}" },
      { role: "assistant", content: "" },
    ]);
    expect(trunk).toEqual([
      { role: "user", content: "帮我看下 README" },
      { role: "assistant", content: "好，我去看" },
    ]);
  });
});

describe("RouterSession 决策", () => {
  it("简单问题直接回答，不派任务", async () => {
    const llm = new ScriptedLLM([{ content: "现在是下午五点。" }]);
    const { session, replies, dispatched } = makeSession(llm);
    session.offer(event("几点了"));
    await session.drain();
    expect(replies).toEqual(["现在是下午五点。"]);
    expect(dispatched).toHaveLength(0);
  });

  it("模型调 dispatch_worker 时把目标完整交给 Worker，并把 taskId 回填给它", async () => {
    const llm = new ScriptedLLM([
      { content: "好，我去查", toolCalls: [call("dispatch_worker", { goal: "统计 src 下 ts 文件数" })] },
      { content: "已经派下去了。" },
    ]);
    const { session, dispatched } = makeSession(llm);
    session.offer(event("帮我数一下 ts 文件"));
    await session.drain();

    expect(dispatched).toEqual([{ goal: "统计 src 下 ts 文件数", threadId: undefined }]);
    const toolMessage = llm.calls[1].find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain("task_1");
  });

  it("同一会话的后续事件在忙时积压，合并成一次模型调用", async () => {
    const llm = new ScriptedLLM([{ content: "收到" }, { content: "都收到" }], true);
    const { session } = makeSession(llm);

    session.offer(event("第一件"));
    await tick(10); // 第一轮已进入模型、尚未返回
    session.offer(event("第二件"));
    session.offer(event("第三件"));
    expect(session.pendingCount).toBe(2);

    llm.release();
    await session.drain();

    expect(llm.calls).toHaveLength(2);
    const second = llm.calls[1].at(-1)?.content ?? "";
    expect(second).toContain("2 条事件");
    expect(second).toContain("第二件");
    expect(second).toContain("第三件");
    expect(session.lastBatchSize).toBe(2);
  });

  it("派活后 Router 自己说过的话也要进主干，否则下一轮会失忆", async () => {
    const saved: Record<string, ChatMessage[]> = {};
    const sessions = {
      load: (id: string) => saved[id] ?? [],
      save: (id: string, messages: ChatMessage[]) => {
        saved[id] = messages.map((m) => ({ ...m }));
      },
      list: () => [],
      remove: () => true,
    };
    const llm = new ScriptedLLM([
      { content: "好，我去数", toolCalls: [call("dispatch_worker", { goal: "数 ts 文件" })] },
      { content: "已经派下去了。" },
    ]);
    // 用真实落盘路径跑一遍
    const withStore = new RouterSession({
      llm,
      sessions,
      reply: () => {},
      dispatch: (goal) => ({
        id: "task_1",
        threadId: "t1",
        goal,
        status: "queued" as const,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
      listTasks: () => [],
      getTask: () => undefined,
      steer: () => false,
      cancel: () => false,
      contextBudget: false,
    });
    withStore.offer(event("数一下 ts 文件"));
    await withStore.drain();

    const trunk = saved["router__default"] ?? [];
    expect(trunk.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(trunk[1].content).toBe("好，我去数");
    expect(trunk[2].content).toBe("已经派下去了。");
    expect(trunk.some((m) => m.role === "tool")).toBe(false);
  });

  it("模型异常不会让常驻会话停摆，后续事件照常处理", async () => {
    let boom = true;
    const replies: string[] = [];
    const errors: Error[] = [];
    const llm: LLM = {
      async complete() {
        return "";
      },
      async chat() {
        if (boom) {
          boom = false;
          throw new Error("模型不可用");
        }
        return { content: "恢复后正常回答", toolCalls: [] };
      },
    };
    const session = new RouterSession({
      llm,
      reply: (t) => replies.push(t),
      dispatch: () => {
        throw new Error("不该派活");
      },
      listTasks: () => [],
      getTask: () => undefined,
      steer: () => false,
      cancel: () => false,
      onError: (err) => errors.push(err),
    });

    session.offer(event("第一条"));
    await session.drain();
    session.offer(event("第二条"));
    await session.drain();

    expect(errors.map((e) => e.message)).toEqual(["模型不可用"]);
    expect(replies).toEqual(["恢复后正常回答"]);
  });
});

describe("派活声明与程序事实一致", () => {
  it("识别两类真实失败文本：编造 taskId、没调工具却称已换档重派", () => {
    // 2026-12-26 22:34 真实回复：没有 function_call，却编出了未来 14 秒的 taskId
    expect(
      claimsUnlandedDispatch(
        "已派出，任务 `task_1798295694621_903r`（reasoning 档，会话 life）。跑完我把结果发你；若仍报模型不存在的错，我会马上告诉你。",
        [],
        ["task_1798199281040_wes4"],
        false,
      ),
    ).toBe(true);
    // 2026-12-25 19:48 真实回复：只说「已经换档重新派了」，没有调用 dispatch_worker
    expect(
      claimsUnlandedDispatch(
        "上一个任务因为模型配置问题跑失败了，我换个档位重新派一次。\n\n\n\n刚才模型路由配置有问题（指定了一个不存在的模型），我已经换档重新派了，等结果出来发你。",
        [],
        ["task_1798199281040_wes4"],
        false,
      ),
    ).toBe(true);
  });

  it("真派发、将来意愿、否定与疑问都不误伤", () => {
    const realId = "task_1798199609907_rb5t";
    // 有真实任务 id 且有派活事实
    expect(
      claimsUnlandedDispatch(
        `唐工，这次是真派出去了（任务 \`${realId}\`，reasoning 档在跑）。跑完我把方案发你。`,
        [realId],
        [realId],
        true,
      ),
    ).toBe(false);
    // 将来意愿，不是在宣布已经完成
    expect(claimsUnlandedDispatch("我这就重新派一次。", [], [], false)).toBe(false);
    expect(claimsUnlandedDispatch("好，这次我派 Worker 来做。", [], [], false)).toBe(false);
    // 如实说没找到 / 没派出 / 回顾旧事
    expect(
      claimsUnlandedDispatch("没有找到任务 task_1798295694621_903r，应该没有创建成功。", [], [], false),
    ).toBe(false);
    expect(claimsUnlandedDispatch("抱歉，刚才没有真正派出任务。", [], [], false)).toBe(false);
    expect(claimsUnlandedDispatch("上次已经派出的任务失败了。", [], [], false)).toBe(false);
    // 已有活跃任务时，「任务还在查」可能是在如实汇报旧任务
    expect(claimsUnlandedDispatch("之前那个任务还在跑，我再等等。", [], [], true)).toBe(false);
  });

  it("模型声称已派活却没调工具：拦截不实回复，纠偏后真正派出", async () => {
    const realId = "task_1798300000000_real";
    const fakeId = "task_1798295694621_903r";
    const llm = new ScriptedLLM([
      { content: `已派出，任务 \`${fakeId}\`（reasoning 档，会话 life）。跑完我把方案发你。` },
      {
        content: "刚才还没真正派出去，我现在调用 dispatch_worker。",
        toolCalls: [
          call("dispatch_worker", { goal: "调研一条骑行路线", modelTier: "reasoning", threadId: "life" }),
        ],
      },
      { content: `已派出，任务 \`${realId}\`（reasoning 档，会话 life）。跑完我把结果发你。` },
    ]);
    const replies: string[] = [];
    const dispatched: { goal: string; threadId?: string; modelTier?: string }[] = [];
    const tasks: Task[] = [];
    const session = new RouterSession({
      llm,
      reply: (text) => replies.push(text),
      dispatch: (goal, threadId, modelTier) => {
        dispatched.push({ goal, threadId, modelTier });
        const task: Task = {
          id: realId,
          threadId: threadId ?? "th_1",
          goal,
          status: "queued",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          ...(modelTier ? { modelTier } : {}),
          originThreadId: "life",
        };
        tasks.push(task);
        return task;
      },
      listTasks: () => tasks,
      getTask: (id) => tasks.find((t) => t.id === id),
      steer: () => true,
      cancel: () => true,
      contextBudget: false,
    });

    session.offer(event("帮我调研一条骑行路线，这次调 worker 来做任务", { threadId: "life" }));
    await session.drain();

    expect(dispatched).toEqual([{ goal: "调研一条骑行路线", threadId: "life", modelTier: "reasoning" }]);
    expect(replies.some((r) => r.includes(fakeId))).toBe(false);
    expect(replies[0]).toBe("刚才还没真正派出去，我现在调用 dispatch_worker。");
    expect(replies.at(-1)).toContain(realId);
    expect(llm.calls).toHaveLength(3);
    const repair = llm.calls[1].find((m) => m.role === "system" && m.content.includes("程序校验"));
    expect(repair).toBeTruthy();
  });

  it("反复只说不派：重试用尽后给出诚实提示，不把编造的任务号交给用户", async () => {
    const llm = new ScriptedLLM([
      { content: "已派出，任务 `task_1798295694621_903r`（reasoning 档，会话 life）。" },
      { content: "已经换档重新派了，等结果出来发你。" },
      { content: "已经派给后台 Worker 了，跑完发你。" },
    ]);
    const { session, replies, dispatched } = makeSession(llm);
    session.offer(event("帮我调研一条骑行路线，这次调 worker 来做任务", { threadId: "life" }));
    await session.drain();

    expect(dispatched).toHaveLength(0);
    expect(llm.calls).toHaveLength(3);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain("没有真正派出任务");
    expect(replies[0]).not.toContain("1798295694621");
    expect(replies[0]).not.toMatch(/已派出，任务/);
  });

  it("流式吐出的编造 taskId 被拦截后，Router 侧流式草稿立即清为 null", async () => {
    const fabricated = "已派出，任务 `task_123_abc`（reasoning 档，会话 life）。跑完我把结果发你。";
    let calls = 0;
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((r) => (releaseSecond = r));
    const llm: LLM = {
      async complete() {
        return "";
      },
      async streamChat(_messages, _opts, onDelta) {
        calls++;
        if (calls === 1) {
          // 先逐字吐出编造的 taskId：拦截前客户端屏幕上已能看到半截假任务号
          for (const ch of fabricated) onDelta(ch);
          return { content: fabricated, toolCalls: [] };
        }
        // 纠偏后的第二轮挂在闸门后：此刻断言草稿必须已被清空
        await secondGate;
        return { content: "抱歉，刚才没有真正派出任务。", toolCalls: [] };
      },
    };
    const replies: string[] = [];
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
      onReply: (text) => replies.push(text),
    });

    router.post(createEvent("user", "帮我调研一条骑行路线", { threadId: "life" }));
    // 等第一轮流式回复被 DISPATCH-01 拦截、第二轮模型调用被闸门挡住
    for (let i = 0; i < 100 && calls < 2; i++) await tick(5);
    expect(calls).toBe(2);
    // 编造内容虽然曾流式外显，但拦截瞬间就被清屏，轮询侧拿不到半截假 taskId
    expect(router.getThreadStreaming("life")).toBeNull();

    releaseSecond();
    for (let i = 0; i < 100 && replies.length === 0; i++) await tick(5);
    expect(replies).toEqual(["抱歉，刚才没有真正派出任务。"]);
    expect(router.getThreadStreaming("life")).toBeNull();
  });
});

class GatedWorker implements WorkerHandle {
  readonly id = "w1";
  started = 0;
  private release!: () => void;
  private gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  async run(): Promise<string> {
    this.started++;
    await this.gate;
    return "ok";
  }

  finish(): void {
    this.release();
  }
}

/** Router 与 Worker 共用同一个模型时，按系统提示区分调用来源 */
class SplitLLM implements LLM {
  routerCalls = 0;
  workerCalls = 0;

  async complete(messages: ChatMessage[]): Promise<string> {
    this.workerCalls++;
    expect(messages[0]?.content ?? "").toContain("个人助理");
    return "6*7 等于 42";
  }

  async chat(messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
    this.routerCalls++;
    const last = messages.at(-1)?.content ?? "";
    if (last.includes("来源=callback")) {
      return { content: "算好了，等于 42。", toolCalls: [] };
    }
    // 同一轮里已经派过活（历史里有 tool 消息），不再重复派，收尾等回调
    if (messages.some((m) => m.role === "tool")) {
      return { content: "已派下去，等结果。", toolCalls: [] };
    }
    return { content: "好，我去算", toolCalls: [call("dispatch_worker", { goal: "算 6*7" })] };
  }
}

/** 验证来源会话背景注入：前两轮直答、第三轮派活；Worker 调用（BASE_PROMPT 开头）单独收进 workerCalls */
class OriginContextLLM implements LLM {
  workerCalls: ChatMessage[][] = [];

  async complete(): Promise<string> {
    return "";
  }

  async chat(messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
    const first = messages[0]?.content ?? "";
    // Worker 的 ReAct 循环以「个人助理」系统提示开头；Router 的常驻会话以「调度中枢」开头
    if (first.includes("个人助理")) {
      this.workerCalls.push(messages.map((m) => ({ ...m })));
      return { content: "骑行路线规划好了。", toolCalls: [] };
    }
    const last = messages.at(-1)?.content ?? "";
    if (last.includes("来源=callback")) {
      return { content: "路线出来了，发你了。", toolCalls: [] };
    }
    // 同一轮里已经派过活（历史里有 tool 消息），不再重复派，收尾等回调
    if (messages.some((m) => m.role === "tool")) {
      return { content: "已派下去，等结果。", toolCalls: [] };
    }
    // 提醒块会复述账本里的历史消息，关键词只匹配「用户这次说的话」之后的正文
    const said = last.split("用户这次说的话在下面。").at(-1) ?? last;
    if (said.includes("预算")) return { content: "记下了：总预算 500 元。", toolCalls: [] };
    if (said.includes("杭州")) return { content: "记下了：地点限定杭州。", toolCalls: [] };
    return {
      content: "好，我派 Worker 去规划",
      toolCalls: [call("dispatch_worker", { goal: "规划一条骑行路线", threadId: "th_1" })],
    };
  }
}

describe("Router 的 llm 形态", () => {
  it("派活 → Worker 跑完 → 结果回到 Router → Router 统一对用户汇报", async () => {
    const llm = new SplitLLM();
    const replies: string[] = [];
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
      onReply: (text) => replies.push(text),
    });

    router.post(createEvent("user", "6*7 等于多少", { threadId: "t1" }));

    for (let i = 0; i < 100 && !replies.some((r) => r.includes("42")); i++) await tick(10);

    expect(llm.routerCalls).toBeGreaterThanOrEqual(2);
    expect(llm.workerCalls).toBe(1);
    expect(replies[0]).toBe("好，我去算");
    expect(replies.at(-1)).toContain("42");
    expect(router.listTasks().some((t) => t.goal === "算 6*7" && t.status === "done")).toBe(true);
  });

  it("会话已有任务在跑时，后续事件直通该会话，不再问模型", async () => {
    const llm = new SplitLLM();
    const worker = new GatedWorker();
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [worker],
      mode: "llm",
      onReply: () => {},
    });

    router.submit("任务 A", "t1");
    for (let i = 0; i < 50 && worker.started === 0; i++) await tick(5);

    const before = llm.routerCalls;
    router.post(createEvent("user", "补充一句", { threadId: "t1" }));
    await tick(20);

    expect(llm.routerCalls).toBe(before);
    expect(router.listTasks().filter((t) => t.threadId === "t1")).toHaveLength(2);
    expect(router.isBusy()).toBe(true);

    worker.finish();
    for (let i = 0; i < 50 && router.isBusy(); i++) await tick(5);
  });

  it("派活时把来源会话前两轮对话背景注入 Worker 上下文", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-origin-note-"));
    try {
      const llm = new OriginContextLLM();
      const replies: string[] = [];
      const router = new Router({
        llm,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        workers: [new ReActWorker("w1")],
        mode: "llm",
        onReply: (text) => replies.push(text),
        // 挂上工具面，让 Worker 走完整 ReAct 循环（notes 只在 runAgent 路径注入系统消息）
        agentDefaults: {
          registry: new ToolRegistry(),
          permissions: new PermissionManager({ read_file: "allow" }),
          toolContext: { workspace: tmpDir, commandTimeoutMs: 5000 },
        },
      });

      // 前两轮直答交代背景约束
      router.post(createEvent("user", "先记住：总预算只有 500 元。", { threadId: "work" }));
      for (let i = 0; i < 100 && replies.length < 1; i++) await tick(10);
      router.post(createEvent("user", "还有：地点限定在杭州。", { threadId: "work" }));
      for (let i = 0; i < 100 && replies.length < 2; i++) await tick(10);
      expect(replies).toEqual(["记下了：总预算 500 元。", "记下了：地点限定杭州。"]);

      // 第三轮触发 dispatch_worker 到新子线程 th_1（originThreadId = "work"）
      router.post(createEvent("user", "帮我规划一条骑行路线", { threadId: "work" }));
      for (let i = 0; i < 100 && llm.workerCalls.length === 0; i++) await tick(10);

      const task = router.listTasks().find((t) => t.threadId === "th_1");
      expect(task?.originThreadId).toBe("work");
      expect(llm.workerCalls).toHaveLength(1);
      // Worker 模型收到的 system 消息里必须带来源会话前两轮对话背景
      const note = llm.workerCalls[0].find(
        (m) => m.role === "system" && m.content.includes("已知上下文"),
      );
      expect(note?.content).toContain("来源会话近期对话背景（仅供参考上下文，具体执行目标以当前 user 指令为准）");
      expect(note?.content).toContain("用户：先记住：总预算只有 500 元。");
      expect(note?.content).toContain("助理：记下了：总预算 500 元。");
      expect(note?.content).toContain("用户：还有：地点限定在杭州。");
      expect(note?.content).toContain("助理：记下了：地点限定杭州。");

      // 等回调汇报收尾，避免后台余波泄漏到后续用例
      for (let i = 0; i < 100 && replies.length < 5; i++) await tick(10);
      expect(replies.at(-1)).toBe("路线出来了，发你了。");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("program 形态完全不创建 Router 会话，行为与改造前一致", async () => {
    const llm = new SplitLLM();
    const replies: string[] = [];
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      onReply: (text) => replies.push(text),
    });
    expect(router.getMode()).toBe("program");

    const task = router.submit("你好", "t1");
    for (let i = 0; i < 50 && task.status !== "done"; i++) await tick(5);

    expect(task.status).toBe("done");
    expect(llm.routerCalls).toBe(0);
    expect(replies).toHaveLength(0);
  });
});

describe("RouterSession 本地工具 load_skill", () => {
  it("模型发出的 load_skill 调用返回技能 Markdown 正文，而非「没有名为 load_skill 的工具」", async () => {
    // 在临时目录造一份技能包，经 SkillRegistry + ToolRegistry 挂进 Router 的 agentDefaults，
    // 模拟真实部署里 RouterSession 拿到完整注册表与工具上下文的路径
    const skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-router-skills-"));
    try {
      fs.writeFileSync(
        path.join(skillsDir, "weekly-report.md"),
        [
          "---",
          "name: 周报整理",
          "description: 每周五汇总一周工作产出",
          "---",
          "# 周报整理标准流程",
          "1. 汇总本周 git 提交与待办完成情况",
          "2. 按「进展 / 风险 / 下周计划」三个板块输出",
        ].join("\n"),
        "utf8",
      );
      const registry = new ToolRegistry([loadSkillTool]);
      const llm = new ScriptedLLM([
        { content: "好，我先读一下技能流程", toolCalls: [call("load_skill", { name: "周报整理" })] },
        { content: "按流程两个板块整理。" },
      ]);
      const replies: string[] = [];
      const router = new Router({
        llm,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        workers: [new ReActWorker("w1")],
        mode: "llm",
        onReply: (text) => replies.push(text),
        agentDefaults: {
          registry,
          toolContext: {
            workspace: skillsDir,
            commandTimeoutMs: 5000,
            skills: new SkillRegistry(skillsDir),
          },
        },
      });

      router.post(createEvent("user", "帮我整理本周周报", { threadId: "t1" }));
      for (let i = 0; i < 100 && replies.length < 2; i++) await tick(10);

      const toolMessage = llm.calls
        .flat()
        .find((m) => m.role === "tool" && m.tool_call_id === "c_load_skill");
      expect(toolMessage).toBeTruthy();
      expect(toolMessage?.content).not.toContain("没有名为 load_skill 的工具");
      expect(toolMessage?.content).toContain("# 技能包：周报整理");
      expect(toolMessage?.content).toContain("汇总本周 git 提交");
      expect(replies).toEqual(["好，我先读一下技能流程", "按流程两个板块整理。"]);
    } finally {
      fs.rmSync(skillsDir, { recursive: true, force: true });
    }
  });
});

describe("RouterSession 按会话隔离调度主干（ADR-0011）", () => {
  function makeTrunkSession(llm: LLM, store: FileSessionStore, contextBudget: false | { maxChars: number; keepRecent: number; summaryMaxChars: number } = false) {
    return new RouterSession({
      llm,
      sessions: store,
      contextBudget,
      reply: () => {},
      dispatch: () => {
        throw new Error("测试不应派活");
      },
      listTasks: () => [],
      getTask: () => undefined,
      steer: () => false,
      cancel: () => false,
    });
  }

  it("work/life 各自读写独立文件，压缩摘要互不串味", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-trunks-"));
    try {
      const store = new FileSessionStore(dir);
      const llm = new ScriptedLLM([
        { content: "work 回答一" },
        { content: "life 回答一" },
        // work 第二轮先触发压缩（complete），再正常对话（chat）
        { content: "work 历史摘要" },
        { content: "work 回答二" },
      ]);
      // 极小预算强制第二轮压缩，验证摘要只来自本会话主干
      const session = makeTrunkSession(llm, store, { maxChars: 10, keepRecent: 1, summaryMaxChars: 50 });

      session.offer(event("work 的问题一", { threadId: "work" }));
      await session.drain();
      session.offer(event("life 的问题一", { threadId: "life" }));
      await session.drain();

      // 落盘 user 消息是渲染后的提醒+信封文本，断言关键内容与角色结构
      const workTrunk = store.load("router__work");
      const lifeTrunk = store.load("router__life");
      expect(workTrunk.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(workTrunk[0]?.content).toContain("work 的问题一");
      expect(workTrunk[1]?.content).toBe("work 回答一");
      expect(lifeTrunk.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(lifeTrunk[0]?.content).toContain("life 的问题一");
      expect(lifeTrunk[1]?.content).toBe("life 回答一");
      // 单一 router.json 主干不再产生
      expect(fs.existsSync(path.join(dir, "router.json"))).toBe(false);

      session.offer(event("work 的问题二", { threadId: "work" }));
      await session.drain();

      // 压缩用的转录只含 work 主干，绝不混入 life 的内容
      const summaryPrompt = llm.calls.find((msgs) =>
        msgs.some((m) => m.role === "user" && m.content.includes("压缩成不超过")),
      );
      expect(summaryPrompt).toBeTruthy();
      const transcript = JSON.stringify(summaryPrompt);
      expect(transcript).toContain("work 的问题一");
      expect(transcript).not.toContain("life 的问题一");
      // work 主干被压出摘要；life 主干原样保留、没有摘要注入
      const workAfter = store.load("router__work");
      expect(workAfter[0]?.content).toContain("work 历史摘要");
      const lifeAfter = store.load("router__life");
      expect(lifeAfter.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(lifeAfter[0]?.content).toContain("life 的问题一");
      expect(lifeAfter[1]?.content).toBe("life 回答一");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("default 会话一次性迁移历史遗留的单一 router 主干文件", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-trunk-migrate-"));
    try {
      const store = new FileSessionStore(dir);
      // 模拟旧版本留下的单一调度主干
      store.save("router", [
        { role: "user", content: "旧主干问题" },
        { role: "assistant", content: "旧主干回答" },
      ]);
      const llm = new ScriptedLLM([{ content: "新回答" }]);
      const session = makeTrunkSession(llm, store);

      session.offer(event("新问题"));
      await session.drain();

      // 旧主干被一次性读到 router__default 并继续累加；模型确实看到了迁移内容
      const migrated = store.load("router__default");
      expect(migrated.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(migrated[0]?.content).toBe("旧主干问题");
      expect(migrated[1]?.content).toBe("旧主干回答");
      expect(migrated[2]?.content).toContain("新问题");
      expect(migrated[3]?.content).toBe("新回答");
      expect(JSON.stringify(llm.calls[0])).toContain("旧主干问题");
      // 旧文件保留不删（只读遗留，由列表过滤忽略）
      expect(store.load("router").map((m) => m.content)).toEqual(["旧主干问题", "旧主干回答"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deleteThreadTrunk / renameThreadTrunk 由 Router 删除、重命名会话同步调用", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-trunk-rename-"));
    try {
      const sessions = new FileSessionStore(dir);
      const llm: LLM = {
        async complete() {
          return "ok";
        },
        async chat() {
          return { content: "回答内容", toolCalls: [] };
        },
      };
      const router = new Router({
        llm,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        workers: [new ReActWorker("w1")],
        sessions,
        mode: "llm",
      });
      router.post(createEvent("user", "记一件事", { threadId: "work" }));
      const until = Date.now() + 3000;
      while (router.isBusy() && Date.now() < until) await tick(15);

      const workTrunkFile = path.join(dir, "router__work.json");
      const lifeTrunkFile = path.join(dir, "router__life.json");
      expect(fs.existsSync(workTrunkFile)).toBe(true);

      // 重命名：主干迁移到新键，旧键物理清除
      expect(router.renameSession("work", "life")).toEqual({ ok: true });
      expect(fs.existsSync(workTrunkFile)).toBe(false);
      expect(fs.existsSync(lifeTrunkFile)).toBe(true);
      expect(sessions.load("router__life").some((m) => m.content.includes("记一件事"))).toBe(true);

      // 删除：主干文件物理清除
      expect(router.deleteSession("life")).toEqual({ ok: true });
      expect(fs.existsSync(lifeTrunkFile)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("listSessionSummaries 不暴露 router__ 前缀的内部调度主干", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-trunk-sidebar-"));
    try {
      const sessions = new FileSessionStore(dir);
      const llm: LLM = {
        async complete() {
          return "ok";
        },
        async chat() {
          return { content: "回答内容", toolCalls: [] };
        },
      };
      const router = new Router({
        llm,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        workers: [new ReActWorker("w1")],
        sessions,
        mode: "llm",
      });
      router.post(createEvent("user", "聊一句", { threadId: "work" }));
      const until = Date.now() + 3000;
      while (router.isBusy() && Date.now() < until) await tick(15);

      // 磁盘上确实存在内部调度主干文件……
      expect(sessions.list().some((m) => m.threadId === "router__work")).toBe(true);
      // ……但它绝不出现在会话侧栏
      const summaries = router.listSessionSummaries();
      expect(summaries.some((s) => s.threadId === "work")).toBe(true);
      expect(summaries.some((s) => s.threadId.startsWith("router__"))).toBe(false);
      expect(summaries.some((s) => s.threadId === "router")).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("RouterSession 本地工具 nonBlockingAsk（ADR-0011）", () => {
  function makeNonBlockingSession(
    llm: LLM,
    options: {
      registry: ToolRegistry;
      permissions: PermissionManager;
      jobs?: JobManager;
      workspace: string;
    },
  ) {
    return new RouterSession({
      llm,
      reply: () => {},
      dispatch: () => {
        throw new Error("测试不应派活");
      },
      listTasks: () => [],
      getTask: () => undefined,
      steer: () => false,
      cancel: () => false,
      tools: {
        registry: options.registry,
        context: { workspace: options.workspace, commandTimeoutMs: 5000 },
        permissions: options.permissions,
        nonBlockingAsk: true,
      },
      ...(options.jobs ? { jobs: options.jobs } : {}),
    });
  }

  it("ask 级工具返回引导文案，不产生孤儿 pending 票据、不执行工具", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-nonblock-"));
    try {
      const executed: string[] = [];
      const upsertTool: ToolSpec = {
        name: "memory_upsert",
        description: "写入一条记忆",
        parameters: { type: "object", properties: { key: { type: "string" } } },
        summarize: () => "写入一条记忆",
        async run() {
          executed.push("memory_upsert");
          return "已写入";
        },
      };
      // serve 的主审批钩子是 approvals.defer()：一旦被调用就会产生孤儿票据，
      // 这里用探针证明两条审批通道都绝不被触碰
      const approvalCalls: string[] = [];
      const permissions = new PermissionManager(
        { memory_upsert: "ask" },
        async () => {
          approvalCalls.push("main");
          return "allow" as const;
        },
        {
          blockingApproval: async () => {
            approvalCalls.push("blocking");
            return "allow" as const;
          },
        },
      );
      const llm = new ScriptedLLM([
        { toolCalls: [call("memory_upsert", { key: "偏好" })] },
        { content: "好，我派 Worker 去办。" },
      ]);
      const session = makeNonBlockingSession(llm, {
        registry: new ToolRegistry([upsertTool]),
        permissions,
        workspace: dir,
      });

      session.offer(event("帮我记一条偏好", { threadId: "work" }));
      await session.drain();

      const toolMsg = llm.calls
        .flat()
        .find((m) => m.role === "tool" && m.tool_call_id === "c_memory_upsert");
      expect(toolMsg?.content).toContain("需要用户授权：调度层不直接阻塞等待审批");
      expect(toolMsg?.content).toContain("dispatch_worker");
      expect(approvalCalls).toEqual([]);
      expect(executed).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("run_shell 走同一预判：不启动后台作业、不产生票据", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-nonblock-shell-"));
    const jobs = new JobManager();
    try {
      const approvalCalls: string[] = [];
      const permissions = new PermissionManager({ run_shell: "ask" }, async () => {
        approvalCalls.push("main");
        return "allow" as const;
      });
      const llm = new ScriptedLLM([
        { toolCalls: [call("run_shell", { command: "echo hi" })] },
        { content: "好，我派 Worker 去跑。" },
      ]);
      const session = makeNonBlockingSession(llm, {
        registry: new ToolRegistry(),
        permissions,
        jobs,
        workspace: dir,
      });

      session.offer(event("跑个命令看看", { threadId: "work" }));
      await session.drain();

      const toolMsg = llm.calls
        .flat()
        .find((m) => m.role === "tool" && m.tool_call_id === "c_run_shell");
      expect(toolMsg?.content).toContain("需要用户授权：调度层不直接阻塞等待审批");
      expect(toolMsg?.content).toContain("dispatch_worker");
      expect(approvalCalls).toEqual([]);
      expect(jobs.list()).toEqual([]);
    } finally {
      jobs.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
