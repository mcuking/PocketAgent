import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compactIntraRunToolOutputs, runAgent } from "../src/agent.js";
import { estimateChars } from "../src/context.js";
import { JobManager } from "../src/jobs.js";
import { ToolRegistry } from "../src/tools.js";
import { PermissionManager } from "../src/permissions.js";
import { resolveInsideWorkspace } from "../src/config.js";
import type { ChatMessage, ChatOptions, ChatResponse, LLM, ToolCall } from "../src/llm.js";

/** 按脚本应答的假模型：每轮吐一个预设的 tool_calls 或最终文本 */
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

function call(name: string, args: Record<string, unknown>, id = `c_${name}`): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

describe("路径沙箱", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pa-ws-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("允许工作区内路径", () => {
    expect(resolveInsideWorkspace(root, "a/b.txt")).toBe(path.join(fs.realpathSync(root), "a/b.txt"));
  });

  it("拒绝 ../ 越界", () => {
    expect(() => resolveInsideWorkspace(root, "../outside.txt")).toThrow(/越界/);
  });

  it("拒绝符号链接逃逸", () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pa-out-"));
    try {
      fs.symlinkSync(outside, path.join(root, "link"));
      expect(() => resolveInsideWorkspace(root, "link/secret.txt")).toThrow(/工作区外/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("权限三态", () => {
  it("allow 直接放行", async () => {
    const pm = new PermissionManager({ read_file: "allow" });
    const r = await pm.check({ tool: "read_file", summary: "读", args: {} });
    expect(r.decision).toBe("allow");
  });

  it("deny 直接拒绝", async () => {
    const pm = new PermissionManager({ run_shell: "deny" });
    const r = await pm.check({ tool: "run_shell", summary: "跑", args: { command: "ls" } });
    expect(r.decision).toBe("deny");
  });

  it("ask 走审批回调，选 always 后本会话不再询问", async () => {
    let asked = 0;
    const pm = new PermissionManager({ write_file: "ask" }, async () => {
      asked++;
      return "always";
    });
    expect((await pm.check({ tool: "write_file", summary: "写", args: {} })).decision).toBe("allow");
    expect((await pm.check({ tool: "write_file", summary: "写", args: {} })).decision).toBe("allow");
    expect(asked).toBe(1);
  });

  it("无审批通道时拒绝", async () => {
    const pm = new PermissionManager({ write_file: "ask" });
    expect((await pm.check({ tool: "write_file", summary: "写", args: {} })).decision).toBe("deny");
  });

  it("危险命令即使 allow 也被拦下", async () => {
    const pm = new PermissionManager({ run_shell: "allow" });
    const r = await pm.check({
      tool: "run_shell",
      summary: "跑",
      args: { command: "rm -rf / --no-preserve-root" },
    });
    expect(r.decision).toBe("deny");
    expect(r.reason).toMatch(/安全策略/);
  });
});

describe("ReAct 工具循环", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pa-agent-"));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const deps = (llm: LLM, policies: Record<string, "allow" | "ask" | "deny">) => ({
    llm,
    registry: new ToolRegistry(),
    permissions: new PermissionManager(policies),
    toolContext: { workspace: root, commandTimeoutMs: 10_000 },
    maxSteps: 6,
  });

  it("先写文件再读回，模型据此给出最终答案", async () => {
    const llm = new ScriptedLLM([
      { toolCalls: [call("write_file", { path: "hello.txt", content: "你好 PocketAgent" })] },
      { toolCalls: [call("read_file", { path: "hello.txt" })] },
      { content: "文件已创建并读取成功。" },
    ]);

    const events: string[] = [];
    const answer = await runAgent(
      "在工作区建 hello.txt 写入内容再读回来",
      deps(llm, { write_file: "allow", read_file: "allow" }),
      { onToolEvent: (e) => events.push(`${e.phase}:${e.tool}`) },
    );

    expect(answer).toBe("文件已创建并读取成功。");
    expect(fs.readFileSync(path.join(root, "hello.txt"), "utf8")).toBe("你好 PocketAgent");
    expect(events).toEqual([
      "request:write_file",
      "allowed:write_file",
      "done:write_file",
      "request:read_file",
      "allowed:read_file",
      "done:read_file",
    ]);
  });

  it("工具被拒绝时把原因回灌给模型，任务仍能收敛", async () => {
    const llm = new ScriptedLLM([
      { toolCalls: [call("write_file", { path: "x.txt", content: "x" })] },
      { content: "没有权限，未能创建文件。" },
    ]);

    const events: string[] = [];
    const answer = await runAgent("写个文件", deps(llm, { write_file: "deny" }), {
      onToolEvent: (e) => events.push(`${e.phase}:${e.tool}`),
    });

    expect(answer).toContain("没有权限");
    expect(fs.existsSync(path.join(root, "x.txt"))).toBe(false);
    expect(events).toContain("denied:write_file");
  });

  it("shell 工具真实执行并回传输出", async () => {
    const llm = new ScriptedLLM([
      { toolCalls: [call("run_shell", { command: "echo pocket-ok" })] },
      { content: "命令输出是 pocket-ok。" },
    ]);

    const seen: string[] = [];
    const answer = await runAgent("跑个 echo", deps(llm, { run_shell: "allow" }), {
      onToolEvent: (e) => {
        if (e.phase === "done") seen.push(e.output ?? "");
      },
    });

    expect(answer).toContain("pocket-ok");
    expect(seen.join("\n")).toContain("pocket-ok");
  });

  it("同一条命令被原样重试时，第三次之后直接拦住，不让它烧光步数", async () => {
    // 模型把同一条必然失败的命令连发 5 次，最后才收尾
    const same = call("run_shell", { command: "exit 7" }, "c_same");
    const llm = new ScriptedLLM([
      { toolCalls: [same] },
      { toolCalls: [same] },
      { toolCalls: [same] },
      { toolCalls: [same] },
      { toolCalls: [same] },
      { content: "命令一直失败，先汇报现状。" },
    ]);

    let runs = 0;
    const answer = await runAgent("跑个会失败的命令", deps(llm, { run_shell: "allow" }), {
      onToolEvent: (e) => {
        if (e.phase === "request") runs++;
      },
    });

    // 前 3 次真的执行，第 4、5 次被拦在权限检查之前
    expect(runs).toBe(3);
    expect(answer).toContain("先汇报现状");
  });

  it("job_output 会等作业结束，直接返回终态而不是「运行中」", async () => {
    const llm = new ScriptedLLM([
      { toolCalls: [call("run_shell", { command: "sleep 0.3 && echo LATE_DONE" }, "c_start")] },
      { toolCalls: [call("job_output", { jobId: "PLACEHOLDER", waitMs: 5000 }, "c_read")] },
      { content: "命令跑完了。" },
    ]);
    // job id 是运行期生成的，读之前把脚本里的占位符换掉
    const jobs = new JobManager();
    const recorded: string[] = [];
    const originalChat = llm.chat.bind(llm);
    llm.chat = async (messages, opts) => {
      const turn = await originalChat(messages, opts);
      const jobsSeen = jobs.list();
      for (const c of turn.toolCalls) {
        if (c.function.name === "job_output" && jobsSeen[0]) {
          c.function.arguments = JSON.stringify({ jobId: jobsSeen[0].id, waitMs: 5000 });
        }
      }
      return turn;
    };

    const answer = await runAgent("跑一条 0.3 秒的命令再读结果", deps(llm, { run_shell: "allow" }), {
      jobs,
      onToolEvent: (e) => {
        if (e.tool === "job_output" && e.phase === "done") recorded.push(e.output ?? "");
      },
    });

    // 关键：一次 job_output 就拿到了终态，没有反复轮询
    expect(recorded.join("\n")).toContain("LATE_DONE");
    expect(answer).toContain("命令跑完了");
    jobs.dispose();
  });

  it("后台作业不继承工具调用的 60s 超时，长命令按作业预算跑", async () => {
    const llm = new ScriptedLLM([
      { toolCalls: [call("run_shell", { command: "sleep 0.5 && echo LONG_OK", timeoutMs: 120_000 }, "c_l")] },
      { content: "跑完了。" },
    ]);
    const jobs = new JobManager();
    await runAgent("跑一条要 0.5 秒的命令", deps(llm, { run_shell: "allow" }), {
      jobs,
      jobWaitMs: 5000,
    });
    const [job] = jobs.list();
    // 关键：不是 ctx.commandTimeoutMs（10s 测试值），也不是被压到 60s
    expect(job.status).toBe("done");
    expect(job.output).toContain("LONG_OK");
    jobs.dispose();
  });

  it("纯等作业的轮次不消耗步数，长命令不会把 maxSteps 耗光", async () => {
    const llm = new ScriptedLLM([
      { toolCalls: [call("run_shell", { command: "sleep 0.4 && echo SLOW_OK" }, "c_start")] },
      { toolCalls: [call("list_jobs", {}, "c_l1")] },
      { toolCalls: [call("list_jobs", {}, "c_l2")] },
      { toolCalls: [call("list_jobs", {}, "c_l3")] },
      { toolCalls: [call("list_jobs", {}, "c_l4")] },
      { content: "长命令仍在后台跑，其余部分已完成。" },
    ]);
    const jobs = new JobManager();
    // 记录每一轮送进模型的消息，用来判断走的是「正常收尾」还是「步数耗尽」
    const seen: ChatMessage[][] = [];
    const originalChat = llm.chat.bind(llm);
    llm.chat = async (messages, opts) => {
      seen.push([...messages]);
      return originalChat(messages, opts);
    };

    const answer = await runAgent(
      "起一条慢命令，中间反复看清单",
      { ...deps(llm, { run_shell: "allow" }), maxSteps: 2 },
      { jobs, jobWaitMs: 5000 },
    );

    // maxSteps=2 但 4 轮轮询不该把它顶掉
    expect(answer).toContain("其余部分已完成");
    const exhausted = seen.some((msgs) =>
      msgs.some((m) => typeof m.content === "string" && m.content.includes("步数已达上限")),
    );
    expect(exhausted).toBe(false);
    jobs.dispose();
  });

  it("连续 8 轮 7,500 字工具输出：早期 tool 消息折叠在预算内且 tool_call_id 配对完整", async () => {
    // 头尾带标记的 7,500 字大输出（低于单次 MAX_TOOL_OUTPUT=8000 截断）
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

    const turns: { content?: string; toolCalls?: ToolCall[] }[] = Array.from(
      { length: 8 },
      (_, i) => ({ toolCalls: [call("big_output", { index: i + 1 }, `c_big_${i + 1}`)] }),
    );
    turns.push({ content: "八轮大输出全部处理完。" });
    const llm = new ScriptedLLM(turns);
    // 记录每一轮送进模型的消息（浅拷贝数组，消息对象与运行内共享，反映折叠后的最终状态）
    const seen: ChatMessage[][] = [];
    const originalChat = llm.chat.bind(llm);
    llm.chat = async (messages, opts) => {
      seen.push([...messages]);
      return originalChat(messages, opts);
    };

    const answer = await runAgent(
      "连续产生 8 轮大输出",
      {
        llm,
        registry,
        permissions: new PermissionManager({ big_output: "allow" }),
        toolContext: { workspace: root, commandTimeoutMs: 10_000 },
        maxSteps: 12,
      },
      {},
    );

    expect(answer).toBe("八轮大输出全部处理完。");
    const final = seen[seen.length - 1];

    // 生死线：一条消息都没删——8 条 tool 消息与 8 条带 tool_calls 的 assistant 一一配对
    const toolMsgs = final.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(8);
    let pairs = 0;
    for (let i = 0; i < final.length; i++) {
      const m = final[i];
      if (m.role === "assistant" && m.tool_calls?.length) {
        const follower = final[i + 1];
        expect(follower?.role).toBe("tool");
        expect(follower?.tool_call_id).toBe(m.tool_calls[0].id);
        pairs++;
      }
    }
    expect(pairs).toBe(8);

    // 早期轮已被折叠：带标记、注明原长、保留头 400 字与尾 300 字
    const compacted = toolMsgs.filter(
      (m) => typeof m.content === "string" && m.content.startsWith("【早期工具输出已折叠"),
    );
    expect(compacted.length).toBeGreaterThanOrEqual(1);
    for (const m of compacted) {
      expect(m.content).toContain("原长 7500 字符");
      expect((m.content ?? "").length).toBeLessThan(1200);
    }
    expect(compacted[0].content).toContain("H1:");
    expect(compacted[0].content).toContain(":T1");
    // 最近 2 轮（第 7、8 轮）属于活跃保护区，完全未动
    for (const m of toolMsgs.slice(-2)) {
      expect(m.content).toHaveLength(7500);
    }
    // 折叠后总字符回到 48,000 预算内
    expect(estimateChars(final)).toBeLessThanOrEqual(48_000);
  });
});

describe("循环内工具输出折叠（compactIntraRunToolOutputs）", () => {
  const bigMsg = (id: string, size: number): ChatMessage[] => [
    { role: "assistant", content: null, tool_calls: [call("big_output", {}, id)] },
    { role: "tool", tool_call_id: id, content: "x".repeat(size) },
  ];

  it("未超预算时不动手，返回 0", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      ...bigMsg("c1", 5000),
      ...bigMsg("c2", 5000),
      ...bigMsg("c3", 5000),
    ];
    expect(compactIntraRunToolOutputs(messages, 48_000, 2)).toBe(0);
    expect(messages[2].content).toBe("x".repeat(5000));
  });

  it("超预算时折叠保护区之前的超长 tool 消息，最近 2 轮不动，幂等不重复折叠", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      ...bigMsg("c1", 9000),
      ...bigMsg("c2", 9000),
      ...bigMsg("c3", 9000),
      ...bigMsg("c4", 9000),
      ...bigMsg("c5", 9000),
    ];
    const n = compactIntraRunToolOutputs(messages, 20_000, 2);
    expect(n).toBeGreaterThanOrEqual(1);
    // 最近 2 轮（c4、c5）是活跃保护区，原样保留
    expect(messages[8].content).toBe("x".repeat(9000));
    expect(messages[10].content).toBe("x".repeat(9000));
    // 被折叠的消息带标记且缩短到头尾片段
    const compactedContents = messages
      .filter((m) => m.role === "tool")
      .map((m) => String(m.content));
    const folded = compactedContents.filter((c) => c.startsWith("【早期工具输出已折叠"));
    expect(folded.length).toBe(n);
    for (const c of folded) {
      expect(c).toContain("原长 9000 字符");
      expect(c.length).toBeLessThan(1200);
    }
    // 消息条数与配对保持不变
    expect(messages).toHaveLength(11);
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.role === "assistant" && m.tool_calls?.length) {
        expect(messages[i + 1].role).toBe("tool");
        expect(messages[i + 1].tool_call_id).toBe(m.tool_calls[0].id);
      }
    }
    // 幂等：第二次调用不再折叠同一条（startsWith 守卫）
    const again = compactIntraRunToolOutputs(messages, 20_000, 2);
    expect(again).toBe(0);
    expect(
      messages
        .filter((m) => m.role === "tool")
        .map((m) => String(m.content))
        .filter((c) => c.startsWith("【早期工具输出已折叠")).length,
    ).toBe(folded.length);
  });

  it("降到 80% 水位线即停，不把上下文压得更狠", () => {
    // 6 轮 9,000 字（估算约 54,500），预算 48,000 → 目标 38,400
    // 每折一条省约 8,300：折完 c1 约 46,200、折完 c2 约 38,000 ≤ 38,400 即停，
    // 可折叠的 c3/c4 不再继续动（达标即停），c5/c6 属保护区完全不动
    const messages: ChatMessage[] = [
      { role: "system", content: "sys" },
      ...bigMsg("c1", 9000),
      ...bigMsg("c2", 9000),
      ...bigMsg("c3", 9000),
      ...bigMsg("c4", 9000),
      ...bigMsg("c5", 9000),
      ...bigMsg("c6", 9000),
    ];
    const n = compactIntraRunToolOutputs(messages);
    expect(n).toBe(2);
    const toolContents = messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(toolContents[0]).toContain("【早期工具输出已折叠");
    expect(toolContents[1]).toContain("【早期工具输出已折叠");
    // 达标即停：c3/c4 虽可折叠但被保留原文
    expect(toolContents[2]).toBe("x".repeat(9000));
    expect(toolContents[3]).toBe("x".repeat(9000));
    // 保护区：c5/c6 原文
    expect(toolContents[4]).toBe("x".repeat(9000));
    expect(toolContents[5]).toBe("x".repeat(9000));
    expect(estimateChars(messages)).toBeLessThanOrEqual(48_000 * 0.8);
  });
});
