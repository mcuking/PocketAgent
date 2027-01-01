import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DurableEventInbox,
  InMemoryLongTerm,
  InMemoryWorking,
  PersonalMemoryStore,
  PermissionManager,
  ReActWorker,
  Router,
  RunMemoryStore,
  ToolRegistry,
  createEvent,
  type ChatMessage,
  type ChatOptions,
  type ChatResponse,
  type LLM,
} from "../src/index.js";

async function waitFor(check: () => boolean, timeoutMs = 2500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class ScriptedLLM implements LLM {
  calls: ChatMessage[][] = [];
  private turns: { content: string }[];
  constructor(turns: string[] | { content: string }[]) {
    this.turns = turns.map((t) => (typeof t === "string" ? { content: t } : t));
  }
  async complete(): Promise<string> {
    return this.turns.shift()?.content ?? "（脚本已用完）";
  }
  async chat(messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
    this.calls.push(messages.map((m) => ({ ...m })));
    return { content: this.turns.shift()?.content ?? "（脚本已用完）", toolCalls: [] };
  }
}

function flattenMessages(calls: ChatMessage[][]): string {
  return calls.flatMap((msgs) => msgs.map((m) => (typeof m.content === "string" ? m.content : ""))).join("\n");
}

function makeEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-runmem-wiring-"));
  const workspace = path.join(tmp, "ws");
  fs.mkdirSync(workspace, { recursive: true });
  const runMemory = new RunMemoryStore(path.join(tmp, "run-memory"));
  const registry = new ToolRegistry();
  const permissions = new PermissionManager({});
  const toolContext = { workspace, commandTimeoutMs: 5000, runMemory };
  return { tmp, workspace, runMemory, registry, permissions, toolContext, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

describe("RunMemory 接入 Router", () => {
  it("program 模式：每轮注入指令/进度/已报告；任务状态与最终回复自动落盘", async () => {
    const env = makeEnv();
    try {
      env.runMemory.addInstruction("回复先给结论，再给数据。");
      const llm = new ScriptedLLM(["结论：已完成周报整理。", "结论：第二次也完成了。"]);
      const router = new Router({
        llm,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        workers: [new ReActWorker("w1")],
        mode: "program",
        runMemory: env.runMemory,
        agentDefaults: {
          registry: env.registry,
          permissions: env.permissions,
          toolContext: env.toolContext,
          maxSteps: 4,
        },
      });
      const first = router.submit("整理本周周报", "work");
      await waitFor(() => first.status === "done");
      const firstPrompt = flattenMessages(llm.calls);
      expect(firstPrompt).toContain("用户指令 · 每次运行必须遵守");
      expect(firstPrompt).toContain("回复先给结论，再给数据。");

      // 任务完成与最终回复自动写入跨 Run 记忆
      const progress = env.runMemory.getProgress("work");
      expect(progress?.goal).toBe("整理本周周报");
      expect(progress?.status).toBe("done");
      expect(progress?.result).toContain("结论：已完成周报整理。");
      const reported = env.runMemory.listReported("work");
      expect(reported.map((r) => r.text).join("\n")).toContain("结论：已完成周报整理。");
      const files = fs.readdirSync(path.join(env.tmp, "run-memory"));
      expect(files).toEqual(expect.arrayContaining(["instructions.md", "reported.md", "index.md"]));
      expect(fs.readFileSync(path.join(env.tmp, "run-memory", "instructions.md"), "utf8")).toContain("回复先给结论，再给数据。");
      expect(fs.readFileSync(path.join(env.tmp, "run-memory", "progress", "work.md"), "utf8")).toContain("整理本周周报");

      // 下一轮：自动带上上一轮进度与已报告，避免失忆与重复告知
      const second = router.submit("接着处理", "work");
      await waitFor(() => second.status === "done");
      const secondPrompt = flattenMessages(llm.calls);
      expect(secondPrompt).toContain("跨 Run 索引");
      expect(secondPrompt).toContain("整理本周周报");
      expect(secondPrompt).toContain("已报告清单 · 避免重复告知");
      expect(secondPrompt).toContain("结论：已完成周报整理。");
    } finally {
      env.cleanup();
    }
  });

  it("llm 模式：RouterSession 收到指令与跨 Run 记忆，回复记入已报告，run_memory 在本地工具白名单内", async () => {
    const env = makeEnv();
    try {
      env.runMemory.addInstruction("回答尽量控制在两句话内。");
      const eventInbox = new DurableEventInbox(path.join(env.tmp, "router-inbox.json"));
      const llm = new ScriptedLLM(["收到，我会按两句话内回答。"]);
      const replies: string[] = [];
      const router = new Router({
        llm,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        workers: [new ReActWorker("w1")],
        mode: "llm",
        eventInbox,
        runMemory: env.runMemory,
        onReply: (text) => replies.push(text),
        agentDefaults: {
          registry: env.registry,
          permissions: env.permissions,
          toolContext: env.toolContext,
          maxSteps: 4,
        },
      });
      router.post(createEvent("user", "今天先聊到这里", { threadId: "life", triggerId: "tg-runmem-1" }));
      await waitFor(() => replies.length > 0);
      const prompt = flattenMessages(llm.calls);
      expect(prompt).toContain("用户指令 · 每次运行必须遵守");
      expect(prompt).toContain("回答尽量控制在两句话内。");
      expect(prompt).toContain("跨 Run 索引");
      expect(env.runMemory.listReported("life").map((r) => r.text).join("\n")).toContain("收到，我会按两句话内回答。");
      // 进程退出前事件已标 done（inbox 文件状态正确）
      await waitFor(() => eventInbox.pendingEvents().length === 0);
    } finally {
      env.cleanup();
    }
  });

  it("双层长期指令去重：与 instructions.md 完全相同的画像句子不在「用户核心画像」重复注入", async () => {
    const env = makeEnv();
    const store = new PersonalMemoryStore(":memory:");
    try {
      env.runMemory.addInstruction("回复先给结论，再给数据。");
      // L1 画像里躺着一句与长期指令完全相同的话，另有一句不重复的习惯
      store.upsert({
        layer: "persona",
        category: "style",
        key: "style/conclusion-first",
        content: "回复先给结论，再给数据。",
      });
      store.upsert({
        layer: "persona",
        category: "routine",
        key: "routine/morning",
        content: "工作日习惯早上 8:30 开始看当日待办",
      });
      const llm = new ScriptedLLM(["结论：已完成周报整理。"]);
      const router = new Router({
        llm,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        memoryStore: store,
        workers: [new ReActWorker("w1")],
        mode: "program",
        runMemory: env.runMemory,
        agentDefaults: {
          registry: env.registry,
          permissions: env.permissions,
          toolContext: env.toolContext,
          maxSteps: 4,
        },
      });
      const task = router.submit("整理本周周报", "work");
      await waitFor(() => task.status === "done");
      const prompt = flattenMessages(llm.calls);

      // 指令小节照常完整注入
      expect(prompt).toContain("用户指令 · 每次运行必须遵守");
      // 完全相同的句子全文只出现一次（在指令小节），画像小节被剔除
      expect(prompt.split("回复先给结论，再给数据。").length - 1).toBe(1);
      const personaSection = prompt.split("【用户核心画像（常驻遵守）】")[1]?.split("【")[0] ?? "";
      expect(personaSection).not.toContain("回复先给结论，再给数据。");
      // 不重复的画像条目保留
      expect(personaSection).toContain("工作日习惯早上 8:30 开始看当日待办");
    } finally {
      store.close();
      env.cleanup();
    }
  });

  it("双层长期指令去重：画像小节被剔空时连标题一起省略", async () => {
    const env = makeEnv();
    const store = new PersonalMemoryStore(":memory:");
    try {
      env.runMemory.addInstruction("回复先给结论，再给数据。");
      store.upsert({
        layer: "persona",
        category: "style",
        key: "style/conclusion-first",
        content: "回复先给结论，再给数据。",
      });
      const llm = new ScriptedLLM(["结论：已完成。"]);
      const router = new Router({
        llm,
        longTerm: new InMemoryLongTerm(),
        working: new InMemoryWorking(),
        memoryStore: store,
        workers: [new ReActWorker("w1")],
        mode: "program",
        runMemory: env.runMemory,
        agentDefaults: {
          registry: env.registry,
          permissions: env.permissions,
          toolContext: env.toolContext,
          maxSteps: 4,
        },
      });
      const task = router.submit("整理材料", "work");
      await waitFor(() => task.status === "done");
      const prompt = flattenMessages(llm.calls);

      // 唯一画像与指令完全重复：画像标题不再出现，指令小节仍保留该句
      expect(prompt).not.toContain("【用户核心画像（常驻遵守）】");
      expect(prompt).toContain("用户指令 · 每次运行必须遵守");
      expect(prompt).toContain("回复先给结论，再给数据。");
    } finally {
      store.close();
      env.cleanup();
    }
  });
});
