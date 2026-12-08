import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAgent } from "../src/agent.js";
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
});
