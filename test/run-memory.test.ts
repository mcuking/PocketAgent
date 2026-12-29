/**
 * 跨 Run 记忆文件层（RunMemoryStore / buildContext / run_memory 工具）测试
 *
 * 覆盖：指令增删去重与上限、已报告隔离/连续去重/裁剪/排序、任务进度生命周期与合并规则、
 * 上下文顺序/预算/降级、run_memory 工具各 action 与线程隔离、0600 权限与写入失败不破坏原件。
 * 全部使用临时目录，不触碰真实 ~/.pocketagent。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  RunMemoryStore,
  RUN_MEMORY_CONTEXT_BUDGET,
  progressFileName,
  runMemoryTool,
  runMemoryTools,
  sanitizeThreadId,
} from "../src/run-memory.js";
import { ToolRegistry } from "../src/tools.js";
import type { ToolContext } from "../src/tools.js";
import { runAgent } from "../src/agent.js";
import { PermissionManager } from "../src/permissions.js";
import type { ChatMessage, ChatOptions, ChatResponse, LLM, ToolCall } from "../src/llm.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pocketagent-run-memory-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 固定本地时间：2026-12-29 12:30（分钟对齐，落盘/回读后毫秒一致） */
const BASE = new Date(2026, 11, 29, 12, 30, 0).getTime();
const at = (minutes: number, base = BASE) => base + minutes * 60_000;

function makeStore(now: () => number = () => BASE, root = path.join(tmpDir, "run-memory")): RunMemoryStore {
  return new RunMemoryStore(root, { now });
}

function readStoreFile(store: RunMemoryStore, ...parts: string[]): string {
  return fs.readFileSync(path.join(store.rootDir, ...parts), "utf8");
}

function expectMode0600(file: string): void {
  if (process.platform === "win32") return;
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
}

/** 检测孤立代理项（半个 emoji）：预算/长度裁剪绝不能制造这种字符串 */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function lineContaining(segment: string, needle: string): string {
  const line = segment.split("\n").find((l) => l.includes(needle));
  expect(line, `未找到包含「${needle}」的行`).toBeDefined();
  return line!;
}

// ─────────────────────────────── 用户指令 ───────────────────────────────

describe("用户指令 instructions.md", () => {
  it("增/列/删、空白折叠、独立文件与 0600 权限、跨重启重载", () => {
    let clock = BASE;
    const store = makeStore(() => clock);

    const first = store.addInstruction("  报告先给结论，\n  再给数据。  ", "user");
    expect(first).toEqual({ ok: true, id: "ins_1" });
    const second = store.addInstruction("- 不要在深夜给我发消息");
    expect(second).toEqual({ ok: true, id: "ins_2" });

    expect(store.listInstructions()).toEqual([
      { id: "ins_1", text: "报告先给结论， 再给数据。" },
      { id: "ins_2", text: "不要在深夜给我发消息" },
    ]);

    // 文件人类可读、UTF-8、0600
    const raw = readStoreFile(store, "instructions.md");
    expect(raw).toContain("# 用户指令 · 每次 Run 必须遵守");
    expect(raw).toContain("- [ins_1] 报告先给结论， 再给数据。");
    expect(raw).toContain("- [ins_2] 不要在深夜给我发消息");
    expectMode0600(store.instructionsPath);

    // 跨重启：同一目录新建 store 仍能读到
    const restarted = makeStore(() => clock);
    expect(restarted.listInstructions()).toEqual(store.listInstructions());

    // 删除：按 id / 按文本 / 按 1 起始序号
    expect(restarted.removeInstruction("ins_2")).toBe(true);
    expect(restarted.listInstructions().map((i) => i.text)).toEqual(["报告先给结论， 再给数据。"]);
    expect(restarted.removeInstruction("不存在")).toBe(false);
    clock = at(1);
    restarted.addInstruction("第三条");
    // 删掉 ins_1 后，剩余 id 保持 ins_3；按序号 1 删除的应是当前第一条（ins_3）
    expect(restarted.removeInstruction("ins_1")).toBe(true);
    expect(restarted.listInstructions().map((i) => i.text)).toEqual(["第三条"]);
    expect(restarted.removeInstruction("第三条")).toBe(true);
    expect(restarted.listInstructions()).toEqual([]);
    expect(restarted.removeInstruction("1")).toBe(false);
    expect(readStoreFile(restarted, "instructions.md")).toContain("# 用户指令 · 每次 Run 必须遵守");

    // 清空后仍可继续添加，序号不回退造成歧义（当前无残留 id，从 ins_1 重新开始）
    expect(restarted.addInstruction("新的一条").ok).toBe(true);
    expect(restarted.listInstructions()[0].text).toBe("新的一条");

    // 删除也持久化
    const afterDelete = makeStore(() => clock);
    expect(afterDelete.listInstructions().map((i) => i.text)).toEqual(["新的一条"]);
  });

  it("完全重复去重：返回已有 id 且 ok=true，不重复写盘", () => {
    const store = makeStore();
    const first = store.addInstruction("每天 9 点汇报进度");
    expect(first.ok).toBe(true);
    const before = readStoreFile(store, "instructions.md");

    const dup = store.addInstruction("  每天   9 点汇报进度  ");
    expect(dup.ok).toBe(true);
    expect(dup.id).toBe(first.id);
    expect(dup.reason).toMatch(/已存在/);
    expect(store.listInstructions()).toHaveLength(1);
    expect(readStoreFile(store, "instructions.md")).toBe(before);
  });

  it("空内容拒绝、单条 500 字符上限、最多 50 条", () => {
    const store = makeStore();
    expect(store.addInstruction("   \n\t ")).toMatchObject({ ok: false });
    expect(store.addInstruction("- ")).toMatchObject({ ok: false });
    expect(store.addInstruction("x").ok).toBe(true);

    // 500 字符（含 emoji 按码点计）可接受；501 拒绝且不写盘
    const exact500 = "甲".repeat(499) + "😀";
    const exact = store.addInstruction(exact500);
    expect(exact.ok).toBe(true);
    expect([...store.listInstructions().find((i) => i.id === exact.id)!.text]).toHaveLength(500);

    const tooLong = store.addInstruction("甲".repeat(501));
    expect(tooLong.ok).toBe(false);
    expect(tooLong.reason).toMatch(/最多 500 字符/);
    expect(store.listInstructions()).toHaveLength(2);

    // 数量上限：50 条为界；重复项在满额时仍走“已存在”而不是报满
    const other = makeStore(() => BASE, path.join(tmpDir, "limits"));
    for (let i = 1; i <= 50; i++) {
      expect(other.addInstruction(`指令 ${i}`).ok).toBe(true);
    }
    expect(other.listInstructions()).toHaveLength(50);
    const over = other.addInstruction("第 51 条");
    expect(over.ok).toBe(false);
    expect(over.reason).toMatch(/最多保存 50 条/);
    expect(other.listInstructions()).toHaveLength(50);
    const dupAtCap = other.addInstruction("指令 1");
    expect(dupAtCap.ok).toBe(true);
    expect(dupAtCap.id).toBe("ins_1");
    expect(dupAtCap.reason).toMatch(/已存在/);
    expect(other.listInstructions()).toHaveLength(50);
  });

  it("手改 Markdown 兼容：无 id 的 `- 文本`、自定义 id、星号列表、无标题列表", () => {
    const store = makeStore();
    fs.mkdirSync(store.rootDir, { recursive: true });
    fs.writeFileSync(
      store.instructionsPath,
      [
        "# 用户指令 · 每次 Run 必须遵守",
        "",
        "<!-- 手工维护 -->",
        "- 手写没有编号的指令",
        "- [custom-1] 手写带编号的指令",
        "* 星号列表也接受",
        "",
      ].join("\n"),
      "utf8",
    );

    const items = store.listInstructions();
    expect(items.map((i) => i.text)).toEqual([
      "手写没有编号的指令",
      "手写带编号的指令",
      "星号列表也接受",
    ]);
    // 无 id 行补序号，且避开显式 id；显式 id 原样保留
    expect(items.map((i) => i.id)).toEqual(["ins_1", "custom-1", "ins_2"]);
    expect(store.removeInstruction("ins_2")).toBe(true);
    expect(store.listInstructions().map((i) => i.id)).toEqual(["ins_1", "custom-1"]);

    // 追加新指令：id 取现有 ins_<n> 最大值 + 1（ins_2 已删，可复用最小可用序号）
    const added = store.addInstruction("新增指令");
    expect(added).toEqual({ ok: true, id: "ins_2" });
    const raw = readStoreFile(store, "instructions.md");
    expect(raw).toContain("- [ins_1] 手写没有编号的指令");
    expect(raw).toContain("- [custom-1] 手写带编号的指令");
    expect(raw).toContain("- [ins_2] 新增指令");

    // 没有标题、只有列表也能读；顺序不受标题影响
    const plain = makeStore(() => BASE, path.join(tmpDir, "plain"));
    fs.mkdirSync(plain.rootDir, { recursive: true });
    fs.writeFileSync(plain.instructionsPath, "- 只有列表也行\n", "utf8");
    expect(plain.listInstructions()).toEqual([{ id: "ins_1", text: "只有列表也行" }]);
  });

  it("用户指令独立于 persona/自动偏好：buildContext 首段、每次重载、无时间字段", () => {
    const store = makeStore();
    store.addInstruction("报告先给结论，再给数据。");
    store.addInstruction("涉及金额必须保留两位小数。");
    const context = store.buildContext("default");
    expect(context[0].startsWith("【用户指令 · 每次运行必须遵守】")).toBe(true);
    expect(context[0]).toContain("- 报告先给结论，再给数据。");
    expect(context[0]).toContain("- 涉及金额必须保留两位小数。");

    // 新建 store（模拟进程重启）每次 Run 仍加载全部指令
    const restarted = makeStore();
    const nextRun = restarted.buildContext("default");
    expect(nextRun[0]).toBe(context[0]);
  });
});

// ─────────────────────────────── 已报告清单 ───────────────────────────────

describe("已报告清单 reported.md", () => {
  it("记录/列表/按 thread 隔离/kind 与时间；文件人类可读且 0600", () => {
    const store = makeStore();
    store.recordReported("default", "已发送周报摘要：本周完成 3 项", { at: at(0), kind: "report" });
    store.recordReported("thread-2", "已提醒明早 9 点开会", { at: at(1) });
    store.recordReported("default", "   \n  ", { at: at(2) }); // 空文本忽略

    const def = store.listReported("default");
    expect(def).toEqual([
      { text: "已发送周报摘要：本周完成 3 项", at: at(0), kind: "report", threadId: "default" },
    ]);
    expect(store.listReported("thread-2")).toEqual([
      { text: "已提醒明早 9 点开会", at: at(1), threadId: "thread-2" },
    ]);
    // 不指定 thread：跨 thread 按时间升序
    expect(store.listReported().map((e) => e.text)).toEqual([
      "已发送周报摘要：本周完成 3 项",
      "已提醒明早 9 点开会",
    ]);
    expect(store.listReported("missing")).toEqual([]);

    const raw = readStoreFile(store, "reported.md");
    expect(raw).toContain("# 已报告清单 · 避免重复告知");
    expect(raw).toContain("## default");
    expect(raw).toContain("- 2026-12-29 12:30 · [report] 已发送周报摘要：本周完成 3 项");
    expect(raw).toContain("## thread-2");
    expect(raw).toContain("- 2026-12-29 12:31 · 已提醒明早 9 点开会");
    expectMode0600(store.reportedPath);

    // 跨重启恢复
    const restarted = makeStore();
    expect(restarted.listReported()).toEqual(store.listReported());
  });

  it("空白折叠、单条 200 字符上限（按码点安全截断）、连续重复跳过、非连续允许", () => {
    const store = makeStore();
    store.recordReported("t", "第一条\n  内容\t带空白");
    expect(store.listReported("t")[0].text).toBe("第一条 内容 带空白");

    // 260 个字符截到 ≤200，保留开头且以省略号收尾
    const long = "长".repeat(260);
    store.recordReported("t", long);
    let entries = store.listReported("t");
    expect(entries[1].text.length).toBeLessThanOrEqual(200);
    expect(entries[1].text.startsWith("长".repeat(50))).toBe(true);
    expect(entries[1].text.endsWith("…")).toBe(true);

    // 250 个 emoji（500 个 UTF-16 单元）截断后不产生孤立代理项，码点数 ≤200
    store.recordReported("emoji", "😀".repeat(250));
    const emojiEntry = store.listReported("emoji")[0];
    expect([...emojiEntry.text].length).toBeLessThanOrEqual(200);
    expect(hasLoneSurrogate(emojiEntry.text)).toBe(false);

    // 连续重复（规范化后完全相同）跳过；中间夹了别的条目后可以再次记录
    const dup = makeStore(() => BASE, path.join(tmpDir, "dup"));
    dup.recordReported("t", "同一条");
    dup.recordReported("t", "同一条");
    dup.recordReported("t", "  同一条  ");
    expect(dup.listReported("t")).toHaveLength(1);
    dup.recordReported("t", "另一条");
    dup.recordReported("t", "同一条");
    expect(dup.listReported("t").map((e) => e.text)).toEqual(["同一条", "另一条", "同一条"]);
    // 不同 thread 的“上一条”互不影响
    dup.recordReported("u", "同一条");
    expect(dup.listReported("u")).toHaveLength(1);
    // 跨重启后仍按上一条去重
    const restarted = makeStore(() => BASE, dup.rootDir);
    restarted.recordReported("t", "同一条");
    expect(restarted.listReported("t")).toHaveLength(3);
  });

  it("时间排序与 limit：取最近 N 条但仍按时间升序返回", () => {
    const store = makeStore();
    // 故意乱序写入：第 3 条 → 第 1 条 → 第 2 条
    store.recordReported("t", "第三条", { at: at(2) });
    store.recordReported("t", "第一条", { at: at(0) });
    store.recordReported("t", "第二条", { at: at(1) });
    expect(store.listReported("t").map((e) => e.text)).toEqual(["第一条", "第二条", "第三条"]);
    expect(store.listReported("t", 2).map((e) => e.text)).toEqual(["第二条", "第三条"]);
    expect(store.listReported("t", 99).map((e) => e.text)).toEqual(["第一条", "第二条", "第三条"]);
    expect(store.listReported("t", 0)).toEqual([]);

    // 回读排序稳定
    const restarted = makeStore(() => BASE, store.rootDir);
    expect(restarted.listReported("t").map((e) => e.text)).toEqual(["第一条", "第二条", "第三条"]);
    expect(restarted.listReported("t", 1).map((e) => e.at)).toEqual([at(2)]);
  });

  it("每 thread 保留最近 30 条，全局最多 300 条并淘汰最旧", () => {
    const store = makeStore();
    for (let i = 0; i < 35; i++) {
      store.recordReported("busy", `第 ${i} 条`, { at: at(i) });
    }
    const busy = store.listReported("busy");
    expect(busy).toHaveLength(30);
    expect(busy[0].text).toBe("第 5 条");
    expect(busy[29].text).toBe("第 34 条");
    const raw = readStoreFile(store, "reported.md");
    expect(raw.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(30);

    // 全局 300：10 个 thread × 30 条正好 300；新 thread 追加一条 → 全局淘汰最旧的 t0-0
    const global = makeStore(() => BASE, path.join(tmpDir, "global-cap"));
    let seq = 0;
    for (let t = 0; t < 10; t++) {
      for (let i = 0; i < 30; i++) {
        global.recordReported(`t${t}`, `t${t}-${i}`, { at: at(seq++) });
      }
    }
    expect(global.listReported()).toHaveLength(300);
    global.recordReported("t10", "t10-0", { at: at(seq++) });
    const all = global.listReported();
    expect(all).toHaveLength(300);
    expect(all[0].text).toBe("t0-1");
    expect(all[all.length - 1].text).toBe("t10-0");
    expect(all.some((e) => e.text === "t0-0")).toBe(false);
    expect(global.listReported("t0")).toHaveLength(29);
    expect(global.listReported("t9")).toHaveLength(30);
    expect(global.listReported("t10")).toHaveLength(1);
    expect(global.listReported("t0")[0].text).toBe("t0-1");
    // 每个 thread 都不超过 30
    for (let t = 0; t <= 10; t++) expect(global.listReported(`t${t}`).length).toBeLessThanOrEqual(30);
  });

  it("手改 Markdown 兼容：无时间/无 kind/只有 kind；跨重启可追加；[ 开头文本不误读为 kind", () => {
    const store = makeStore();
    fs.mkdirSync(store.rootDir, { recursive: true });
    fs.writeFileSync(
      store.reportedPath,
      [
        "# 已报告清单 · 避免重复告知",
        "",
        "## hand",
        "- 没有时间的旧条目",
        "- 2026-12-29 12:30 · 带时间但没有 kind",
        "- [reminder] 只有 kind 没有时间",
        "- 2026-12-29 12:31 · [report] 全都有",
        "",
      ].join("\n"),
      "utf8",
    );
    // 按时间排序：无时间条目 at=0 视为最旧排在前；同为 0 时保持文件顺序
    const entries = store.listReported("hand");
    expect(entries.map((e) => e.text)).toEqual([
      "没有时间的旧条目",
      "只有 kind 没有时间",
      "带时间但没有 kind",
      "全都有",
    ]);
    expect(entries[0].at).toBe(0);
    expect(entries[0].kind).toBeUndefined();
    expect(entries[1].at).toBe(0);
    expect(entries[1].kind).toBe("reminder");
    expect(entries[2].at).toBe(at(0));
    expect(entries[2].kind).toBeUndefined();
    expect(entries[3]).toMatchObject({ at: at(1), kind: "report" });

    // 追加后手写条目仍在，新条目按规范格式落盘；跨重启可读
    store.recordReported("hand", "重启后新增", { at: at(2) });
    const restarted = makeStore();
    const after = restarted.listReported("hand");
    expect(after).toHaveLength(5);
    expect(after[0].text).toBe("没有时间的旧条目");
    expect(after[4]).toMatchObject({ text: "重启后新增", at: at(2), threadId: "hand" });
    const raw = readStoreFile(restarted, "reported.md");
    expect(raw).toContain("- 没有时间的旧条目");
    expect(raw).toContain("- 2026-12-29 12:32 · 重启后新增");

    // 无 kind 且文本以 [ 开头：round-trip 不丢字符、不被误认成 kind
    const brackets = makeStore(() => BASE, path.join(tmpDir, "brackets"));
    brackets.recordReported("t", "[重要] 需要先确认口径");
    expect(brackets.listReported("t")[0]).toMatchObject({ text: "[重要] 需要先确认口径" });
    expect(brackets.listReported("t")[0].kind).toBeUndefined();
    brackets.recordReported("t", "[重要] 带 report kind", { kind: "report" });
    const reloaded = makeStore(() => BASE, brackets.rootDir).listReported("t");
    expect(reloaded.map((e) => e.text)).toEqual(["[重要] 需要先确认口径", "[重要] 带 report kind"]);
    expect(reloaded[0].kind).toBeUndefined();
    expect(reloaded[1].kind).toBe("report");
  });

  it("隐私：凭据与本机用户路径不落盘（轻量脱敏）；写入的只有必要摘要", () => {
    const store = makeStore();
    store.recordReported("default", "已调用接口 token=sk-abcdef1234567890abcd，结果正常");
    store.recordReported("default", "结果文件在 /Users/alice/secret/report.pdf 里");
    store.addInstruction("调用时用 Authorization: Bearer abcdef1234567890xyz");
    store.updateProgress("default", {
      notes: ["api_key: abcdef123456", "路径 C:\\Users\\alice\\Desktop\\a.txt"],
    });
    const raw = [
      readStoreFile(store, "reported.md"),
      readStoreFile(store, "instructions.md"),
      readStoreFile(store, "progress", "default.md"),
      readStoreFile(store, "index.md"),
    ].join("\n");
    expect(raw).not.toContain("sk-abcdef1234567890abcd");
    expect(raw).not.toContain("abcdef1234567890xyz");
    expect(raw).not.toContain("abcdef123456");
    expect(raw).not.toContain("/Users/alice");
    expect(raw).not.toContain("C:\\Users\\alice");
    expect(raw).not.toContain("api_key: abcdef123456");
    expect(raw).toContain("[凭据已脱敏]");
    expect(raw).toContain("本机路径已脱敏");
    // 提醒模型时也看不到凭据原文
    const context = store.buildContext("default");
    expect(context.join("\n")).not.toContain("sk-abcdef1234567890abcd");
    expect(context.join("\n")).not.toContain("/Users/alice");
    expect(store.listReported("default")[0].text).toContain("token=[凭据已脱敏]");
    expect(store.listReported("default")[1].text).toContain("[本机路径已脱敏]");
  });
});

// ─────────────────────────────── 任务进度 ───────────────────────────────

describe("任务进度 progress/<thread>.md 与 index.md", () => {
  it("recordTask running → blocked → done → failed：字段合并、自动下一步、结果截断、幂等与历史", () => {
    let clock = BASE;
    const store = makeStore(() => clock);

    store.recordTask({
      id: "task_1",
      threadId: "default",
      goal: "整理本周周报",
      status: "running",
      updatedAt: BASE,
      modelTier: "fast",
      originThreadId: "mobile",
    });
    let view = store.getProgress("default")!;
    expect(view).toMatchObject({
      threadId: "default",
      taskId: "task_1",
      goal: "整理本周周报",
      status: "running",
      updatedAt: BASE,
      modelTier: "fast",
      originThreadId: "mobile",
    });
    expect(view.next).toEqual(["继续执行当前任务"]);
    expect(view.done).toEqual([]);
    expect(view.history).toEqual([]);

    // 文件与索引：人读格式 + 0600
    const progressFile = store.progressFilePath("default");
    expect(progressFile).toBe(path.join(store.progressDir, "default.md"));
    const rawRunning = fs.readFileSync(progressFile, "utf8");
    expect(rawRunning).toContain("# 任务进度 · default");
    expect(rawRunning).toContain("- 更新时间：2026-12-29 12:30");
    expect(rawRunning).toContain("- 当前目标：整理本周周报");
    expect(rawRunning).toContain("- 状态：running");
    expect(rawRunning).toContain("- 任务 ID：task_1");
    expect(rawRunning).toContain("- 模型档位：fast");
    expect(rawRunning).toContain("- 来源会话：mobile");
    expect(rawRunning).toContain("- 自动下一步：继续执行当前任务");
    expectMode0600(progressFile);
    expectMode0600(store.indexPath);
    let index = readStoreFile(store, "index.md");
    expect(index).toContain("# 跨 Run 记忆索引");
    expect(index).toContain("default · running");
    expect(index).toContain("目标：整理本周周报");

    // blocked：保留当前任务，下一步提示等待审批；同一 task 未传字段保持原值
    clock = at(1);
    store.recordTask({ id: "task_1", threadId: "default", goal: "整理本周周报", status: "blocked", updatedAt: clock });
    view = store.getProgress("default")!;
    expect(view.status).toBe("blocked");
    expect(view.next[0]).toContain("等待用户审批");
    expect(view.modelTier).toBe("fast");
    expect(view.originThreadId).toBe("mobile");
    expect(view.history).toHaveLength(0);
    expect(fs.readFileSync(progressFile, "utf8")).toContain("- 状态：blocked");

    // done：结果摘要超 300 字截断；自动下一步消失；同一任务不重复进历史
    const longResult = "结果".repeat(200); // 400 字
    clock = at(2);
    store.recordTask({ id: "task_1", threadId: "default", goal: "", status: "done", result: longResult, updatedAt: clock });
    view = store.getProgress("default")!;
    expect(view.status).toBe("done");
    expect(view.result).toBeDefined();
    expect([...view.result!].length).toBeLessThanOrEqual(300);
    expect(view.result!.startsWith("结果结果")).toBe(true);
    expect(view.result!.endsWith("…")).toBe(true);
    expect(view.autoNext).toBeUndefined();
    expect(view.next).toEqual([]);
    expect(view.history).toHaveLength(0);
    expect(view.goal).toBe("整理本周周报"); // 同一任务传空 goal 不覆盖旧目标
    expect(readStoreFile(store, "progress", "default.md")).toContain("- 结果摘要：结果结果");

    // 同一 task id 重复调用：幂等（不新增历史、不重复条目）
    store.recordTask({ id: "task_1", threadId: "default", goal: "整理本周周报", status: "done", result: longResult, updatedAt: clock });
    view = store.getProgress("default")!;
    expect(view.history).toHaveLength(0);
    expect(view.taskId).toBe("task_1");
    const historyHeadings = readStoreFile(store, "progress", "default.md").split("## 历史任务").length - 1;
    expect(historyHeadings).toBe(0);

    // 新任务：旧当前任务移入历史；failed 写结果摘要并提示失败
    clock = at(3);
    store.recordTask({
      id: "task_2",
      threadId: "default",
      goal: "预订周五会议室",
      status: "failed",
      result: "连接超时：会议室服务不可用",
      updatedAt: clock,
    });
    view = store.getProgress("default")!;
    expect(view.taskId).toBe("task_2");
    expect(view.status).toBe("failed");
    expect(view.goal).toBe("预订周五会议室");
    expect(view.result).toBe("连接超时：会议室服务不可用");
    expect(view.autoNext).toContain("失败");
    expect(view.history).toHaveLength(1);
    expect(view.history[0]).toMatchObject({ id: "task_1", status: "done", goal: "整理本周周报" });
    expect(view.history[0].result).toContain("结果结果");
    expect(view.history[0].updatedAt).toBe(at(2));

    // 重复 task_2 幂等：历史仍只有 1 条；旧任务快照落盘
    store.recordTask({
      id: "task_2",
      threadId: "default",
      goal: "预订周五会议室",
      status: "failed",
      result: "连接超时：会议室服务不可用",
      updatedAt: clock,
    });
    view = store.getProgress("default")!;
    expect(view.history).toHaveLength(1);
    const rawFinal = readStoreFile(store, "progress", "default.md");
    expect(rawFinal).toContain("## 历史任务");
    expect(rawFinal).toContain("[done] task_1 · 目标：整理本周周报");
    expect(rawFinal).toContain("- 状态：failed");
    expect(rawFinal).toContain("- 结果摘要：连接超时：会议室服务不可用");

    // 跨重启恢复
    const restarted = makeStore(() => clock);
    expect(restarted.getProgress("default")).toEqual(view);
    expect(restarted.listProgress()).toEqual([
      {
        threadId: "default",
        goal: "预订周五会议室",
        status: "failed",
        updatedAt: at(3),
        next: ["向用户说明失败原因，必要时调整后重试"],
      },
    ]);
  });

  it("同 thread 多任务接续：历史只保留最近 5 条，文件不无限增长", () => {
    const store = makeStore();
    for (let i = 1; i <= 8; i++) {
      store.recordTask({
        id: `t${i}`,
        threadId: "default",
        goal: `任务 ${i}`,
        status: "done",
        result: `结果 ${i}`,
        updatedAt: at(i),
      });
    }
    const view = store.getProgress("default")!;
    expect(view.taskId).toBe("t8");
    expect(view.history.map((h) => h.id)).toEqual(["t3", "t4", "t5", "t6", "t7"]);
    expect(view.history[0]).toMatchObject({ goal: "任务 3", status: "done", result: "结果 3" });
    const raw = readStoreFile(store, "progress", "default.md");
    expect(raw).toContain("[done] t3 · 目标：任务 3");
    expect(raw).toContain("[done] t7 · 目标：任务 7");
    expect(raw).not.toContain("[done] t1 ");
    expect(raw).not.toContain("[done] t2 ");
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(8 * 1024);

    // 重试旧任务（task id 回到历史中的某个）不会造成历史重复
    store.recordTask({ id: "t6", threadId: "default", goal: "任务 6 重跑", status: "running", updatedAt: at(9) });
    const retried = store.getProgress("default")!;
    expect(retried.taskId).toBe("t6");
    expect(retried.history.map((h) => h.id)).toEqual(["t3", "t4", "t5", "t7", "t8"]);
    expect(new Set(retried.history.map((h) => h.id)).size).toBe(retried.history.length);
  });

  it("手动 updateProgress 的 done/next/notes 不被自动记录覆盖；summary 与 result 合并；替换/清空语义", () => {
    const store = makeStore();
    store.updateProgress("default", {
      goal: "整理周报",
      status: "running",
      done: ["收集各项目进展", "起草摘要"],
      next: ["等待用户确认后发送"],
      notes: ["用户偏好：先给结论再给数据"],
      summary: "已起草初稿",
    });
    let view = store.getProgress("default")!;
    expect(view.goal).toBe("整理周报");
    expect(view.status).toBe("running");
    expect(view.result).toBe("已起草初稿");
    expect(view.done).toEqual(["收集各项目进展", "起草摘要"]);
    expect(view.manualNext).toEqual(["等待用户确认后发送"]);
    expect(view.next).toEqual(["继续执行当前任务", "等待用户确认后发送"]);
    expect(view.notes).toEqual(["用户偏好：先给结论再给数据"]);

    // 自动 running → blocked：覆盖状态/目标，但不覆盖手动字段与手动摘要
    store.recordTask({ id: "task_1", threadId: "default", goal: "整理周报", status: "running", updatedAt: at(1) });
    store.recordTask({ id: "task_1", threadId: "default", goal: "整理周报", status: "blocked", updatedAt: at(2) });
    view = store.getProgress("default")!;
    expect(view.status).toBe("blocked");
    expect(view.done).toEqual(["收集各项目进展", "起草摘要"]);
    expect(view.notes).toEqual(["用户偏好：先给结论再给数据"]);
    expect(view.manualNext).toEqual(["等待用户确认后发送"]);
    expect(view.next).toEqual(["等待用户审批/确认后继续执行", "等待用户确认后发送"]);
    expect(view.result).toBe("已起草初稿");

    // 自动 done 带结果：自动下一步撤销、手动下一步保留；结果摘要被自动结果更新
    store.recordTask({ id: "task_1", threadId: "default", goal: "整理周报", status: "done", result: "周报已发送", updatedAt: at(3) });
    view = store.getProgress("default")!;
    expect(view.status).toBe("done");
    expect(view.result).toBe("周报已发送");
    expect(view.done).toEqual(["收集各项目进展", "起草摘要"]);
    expect(view.notes).toEqual(["用户偏好：先给结论再给数据"]);
    expect(view.manualNext).toEqual(["等待用户确认后发送"]);
    expect(view.next).toEqual(["等待用户确认后发送"]);
    expect(view.autoNext).toBeUndefined();

    // 新任务到来：自动字段重置，手动 done/next/notes 仍是用户维护的那份
    store.recordTask({ id: "task_2", threadId: "default", goal: "新的任务", status: "running", updatedAt: at(4) });
    view = store.getProgress("default")!;
    expect(view.taskId).toBe("task_2");
    expect(view.goal).toBe("新的任务");
    expect(view.result).toBeUndefined();
    expect(view.done).toEqual(["收集各项目进展", "起草摘要"]);
    expect(view.manualNext).toEqual(["等待用户确认后发送"]);
    expect(view.notes).toEqual(["用户偏好：先给结论再给数据"]);
    expect(view.next).toEqual(["继续执行当前任务", "等待用户确认后发送"]);

    // updateProgress 的 done/next/notes 是替换语义：可改可清空；省略字段保持
    store.updateProgress("default", { done: ["新版步骤"], next: [], notes: ["只留一条备注"], status: "idle" });
    view = store.getProgress("default")!;
    expect(view.done).toEqual(["新版步骤"]);
    expect(view.manualNext).toEqual([]);
    expect(view.next).toEqual([]);
    expect(view.notes).toEqual(["只留一条备注"]);
    expect(view.status).toBe("idle");
    expect(view.goal).toBe("新的任务");
    expect(view.result).toBeUndefined();

    // summary 置空可清除结果摘要
    store.updateProgress("default", { summary: "临时结果" });
    expect(store.getProgress("default")!.result).toBe("临时结果");
    store.updateProgress("default", { summary: "" });
    expect(store.getProgress("default")!.result).toBeUndefined();

    // 跨重启恢复
    const restarted = makeStore();
    expect(restarted.getProgress("default")).toEqual(store.getProgress("default"));
  });

  it("长度/条数/文件大小上限：列表裁剪、160/240/300 字上限、整文件 ≤8KB；重启后可解析", () => {
    const store = makeStore();
    const doneItems = Array.from({ length: 16 }, (_, i) => `步骤${i + 1}：` + "完成细节".repeat(40));
    const nextItems = Array.from({ length: 12 }, (_, i) => `下一步 ${i + 1}：` + "继续推进".repeat(40));
    const noteItems = Array.from({ length: 12 }, (_, i) => `备注 ${i + 1}：` + "注意事项".repeat(50));
    store.updateProgress("default", {
      goal: "长任务目标",
      status: "running",
      done: doneItems,
      next: nextItems,
      notes: noteItems,
      summary: "结果摘要",
    });

    let view = store.getProgress("default")!;
    expect(view.goal).toBe("长任务目标");
    expect(view.status).toBe("running");
    expect(view.result).toBe("结果摘要");
    expect(view.done.length).toBeLessThanOrEqual(12);
    expect(view.manualNext.length).toBeLessThanOrEqual(8);
    expect(view.notes.length).toBeLessThanOrEqual(8);
    for (const item of view.done) expect([...item].length).toBeLessThanOrEqual(160);
    for (const item of view.manualNext) expect([...item].length).toBeLessThanOrEqual(160);
    for (const item of view.notes) expect([...item].length).toBeLessThanOrEqual(240);

    const file = store.progressFilePath("default");
    const raw = fs.readFileSync(file, "utf8");
    expect(Buffer.byteLength(raw, "utf8")).toBeLessThanOrEqual(8 * 1024);
    // 字节预算压力下均衡收缩：三类列表都仍保留内容，且最新/最高优先级的条目在
    expect(view.done.length).toBeGreaterThan(0);
    expect(view.notes.length).toBeGreaterThan(0);
    expect(view.manualNext.length).toBeGreaterThan(0);
    expect(view.done[view.done.length - 1]).toContain("步骤16");
    expect(view.notes[view.notes.length - 1]).toContain("备注 12");
    expect(view.manualNext[0]).toContain("下一步 1");

    // 重启后仍可解析且关键元数据不丢
    const restarted = makeStore();
    const restored = restarted.getProgress("default")!;
    expect(restored.goal).toBe("长任务目标");
    expect(restored.status).toBe("running");
    expect(restored.result).toBe("结果摘要");
    expect(restored.done).toEqual(view.done);
    expect(restored.manualNext).toEqual(view.manualNext);
    expect(restored.notes).toEqual(view.notes);
  });

  it("单条超长字段截断：goal/result 300 字、done 160 字、notes 240 字；列表去重", () => {
    const store = makeStore();
    store.updateProgress("default", {
      goal: "目".repeat(400),
      status: "状态".repeat(40),
      summary: "结".repeat(400),
      done: ["同一步骤", "  同一步骤  ", "甲".repeat(200)],
      next: ["下一步 ".repeat(80)],
      notes: ["备".repeat(300), "备".repeat(300)],
    });
    const view = store.getProgress("default")!;
    expect([...view.goal!].length).toBeLessThanOrEqual(300);
    expect([...view.status!].length).toBeLessThanOrEqual(32);
    expect([...view.result!].length).toBeLessThanOrEqual(300);
    expect(view.done).toHaveLength(2); // 完全相同（规范化后）去重
    expect([...view.done[1]].length).toBeLessThanOrEqual(160);
    expect([...view.manualNext[0]].length).toBeLessThanOrEqual(160);
    expect(view.notes).toHaveLength(1); // 重复备注去重
    expect([...view.notes[0]].length).toBeLessThanOrEqual(240);
  });

  it("手改进度 Markdown 兼容：全角/半角冒号、无时间、未知字段、手工历史", () => {
    const store = makeStore();
    fs.mkdirSync(store.progressDir, { recursive: true });
    fs.writeFileSync(
      store.progressFilePath("hand"),
      [
        "# 任务进度 · hand",
        "",
        "- 更新时间：2026-12-29 12:30",
        "- 当前目标: 手写目标（半角冒号）",
        "- 状态：blocked",
        "- 任务 ID：task_h",
        "- 结果摘要：手写结果",
        "- 未知字段：应当忽略",
        "",
        "## 已完成",
        "- 步骤一",
        "- 步骤二",
        "",
        "## 下一步",
        "- 手写下一步",
        "",
        "## 备注",
        "- 手写备注",
        "",
        "## 其他",
        "- 不应解析",
        "",
        "## 历史任务",
        "- 2026-12-29 11:00 · [done] old_task · 目标：旧目标 · 结果：旧结果",
        "- [failed] bare_task · 目标：无时间旧任务",
        "",
      ].join("\n"),
      "utf8",
    );
    const view = store.getProgress("hand")!;
    expect(view).toMatchObject({
      threadId: "hand",
      goal: "手写目标（半角冒号）",
      status: "blocked",
      taskId: "task_h",
      result: "手写结果",
      updatedAt: at(0),
    });
    expect(view.done).toEqual(["步骤一", "步骤二"]);
    expect(view.manualNext).toEqual(["手写下一步"]);
    expect(view.next).toEqual(["等待用户审批/确认后继续执行", "手写下一步"]);
    expect(view.notes).toEqual(["手写备注"]);
    expect(view.history).toHaveLength(2);
    expect(view.history[0]).toMatchObject({
      id: "old_task",
      status: "done",
      goal: "旧目标",
      result: "旧结果",
      updatedAt: new Date(2026, 11, 29, 11, 0, 0).getTime(),
    });
    expect(view.history[1]).toMatchObject({ id: "bare_task", status: "failed", goal: "无时间旧任务" });
    expect(view.history[1].updatedAt).toBeUndefined();

    // 在手工内容上继续自动记录：新任务成为当前，旧当前（手写的 task_h）快照进历史
    store.recordTask({ id: "auto_task", threadId: "hand", goal: "自动任务", status: "running", updatedAt: at(1) });
    const next = store.getProgress("hand")!;
    expect(next.taskId).toBe("auto_task");
    expect(next.history.map((h) => h.id)).toEqual(["old_task", "bare_task", "task_h"]);
    expect(next.history[2]).toMatchObject({ status: "blocked", goal: "手写目标（半角冒号）", result: "手写结果" });
    expect(next.done).toEqual(["步骤一", "步骤二"]);
    expect(next.notes).toEqual(["手写备注"]);
    expect(next.manualNext).toEqual(["手写下一步"]);
  });

  it("仅有标题的空进度文件不参与上下文/索引；缺失进度返回 undefined", () => {
    const store = makeStore();
    expect(store.getProgress("default")).toBeUndefined();
    fs.mkdirSync(store.progressDir, { recursive: true });
    fs.writeFileSync(store.progressFilePath("default"), "# 任务进度 · default\n\n", "utf8");
    const view = store.getProgress("default");
    expect(view).toBeDefined();
    expect(view!.goal).toBeUndefined();
    expect(store.listProgress()).toEqual([]);
    expect(store.buildContext("default")).toEqual([]);
  });

  it("thread 名路径穿越防护：清洗 + 哈希防撞名、文件不出 progress/、不产生 .. 或空名", () => {
    const store = makeStore();
    const weirdIds = [
      "../escape",
      "a/b",
      "..",
      ".",
      "a\\b",
      "恶意/../thread",
      "",
      "x".repeat(200),
      "a/b/../../c",
      "a_b",
    ];
    weirdIds.forEach((id, index) => {
      store.recordTask({
        id: `task_${index}`,
        threadId: id,
        goal: `目标 ${index}`,
        status: "running",
        updatedAt: at(index),
      });
    });

    const dir = path.resolve(store.progressDir);
    expect(path.dirname(dir)).toBe(path.resolve(store.rootDir));
    // 根目录之外没有产生任何文件（例如 ../escape.md）
    expect(fs.readdirSync(path.dirname(store.rootDir))).toEqual(["run-memory"]);

    const names = fs.readdirSync(store.progressDir);
    expect(names).toHaveLength(weirdIds.length); // a/b 与 a_b 经哈希区分，不撞名
    for (const name of names) {
      expect(name.endsWith(".md")).toBe(true);
      expect(name).not.toContain("/");
      expect(name).not.toContain("\\");
      expect(name).not.toContain("..");
      expect(name.startsWith(".")).toBe(false);
    }
    for (const id of weirdIds) {
      const file = store.progressFilePath(id);
      expect(path.dirname(file)).toBe(dir);
      const view = store.getProgress(id);
      expect(view).toBeDefined();
      expect(view!.goal).toMatch(/^目标 \d+$/);
    }

    // 10 个古怪 thread 都独立存在（包含 a/b 与 a_b 两个不同会话）
    const progress = store.listProgress();
    expect(progress).toHaveLength(weirdIds.length);
    const abView = store.getProgress("a/b")!;
    const aBView = store.getProgress("a_b")!;
    expect(abView.goal).not.toBe(aBView.goal);
    expect(store.progressFilePath("a/b")).not.toBe(store.progressFilePath("a_b"));
    // 空 thread 归入 default；超长 thread 截断后仍映射到同一文件
    expect(store.getProgress("")!.goal).toBe(store.getProgress("default")!.goal);
    expect(store.progressFilePath("x".repeat(200))).toBe(store.progressFilePath("x".repeat(120)));
    // 清洗函数本身：只含安全字符，且不会产生 . / .. / 空
    for (const id of weirdIds) {
      const safe = sanitizeThreadId(id);
      expect(safe).toMatch(/^[A-Za-z0-9._-]+$/);
      expect(safe).not.toBe(".");
      expect(safe).not.toBe("..");
      expect(safe.length).toBeGreaterThan(0);
      expect(progressFileName(id)).toMatch(/^[A-Za-z0-9._-]+\.md$/);
    }
    // 跨重启恢复
    const restarted = makeStore();
    expect(restarted.getProgress("a/b")!.goal).toBe(abView.goal);
    expect(restarted.getProgress("a_b")!.goal).toBe(aBView.goal);
    expect(restarted.listProgress()).toHaveLength(weirdIds.length);
  });

  it("index.md：列出指令数、已报告线程/条数、各 thread 进度概览；不重复正文；每次写入刷新", () => {
    const store = makeStore();
    store.rebuildIndex();
    let index = readStoreFile(store, "index.md");
    expect(index).toContain("# 跨 Run 记忆索引");
    expect(index).toContain("共 0 条 · 见 instructions.md");
    expect(index).toContain("共 0 个会话 · 见 progress/");
    expect(index).toContain("共 0 个会话 / 0 条 · 见 reported.md");

    store.addInstruction("指令一");
    store.addInstruction("指令二");
    store.recordTask({ id: "t1", threadId: "default", goal: "整理周报", status: "blocked", result: "已起草", updatedAt: at(0) });
    store.updateProgress("default", { notes: ["只属于正文的私密长备注：不应出现在索引里"] });
    store.recordTask({ id: "t2", threadId: "thread-2", goal: "预订会议室", status: "running", updatedAt: at(1) });
    store.recordReported("default", "已发送周报摘要", { at: at(0) });
    store.recordReported("thread-2", "已提醒开会", { at: at(1) });
    store.recordReported("thread-2", "已确认会议室", { at: at(2) });

    index = readStoreFile(store, "index.md");
    expect(index).toContain("共 2 条 · 见 instructions.md");
    expect(index).toContain("共 2 个会话 · 见 progress/");
    expect(index).toContain("default · blocked");
    expect(index).toContain("更新 2026-12-29 12:30");
    expect(index).toContain("目标：整理周报");
    expect(index).toContain("下一步：等待用户审批/确认后继续执行");
    expect(index).toContain("thread-2 · running");
    expect(index).toContain("目标：预订会议室");
    expect(index).toContain("共 2 个会话 / 3 条 · 见 reported.md");
    expect(index).toContain("thread-2：2 条");
    expect(index).toContain("default：1 条");
    // 索引不重复正文
    expect(index).not.toContain("只属于正文");
    expect(index).not.toContain("已起草");
    expectMode0600(store.indexPath);

    // 每次写入后刷新：删指令 → 计数变化；新 thread 的报告 → 统计变化
    expect(store.removeInstruction("ins_1")).toBe(true);
    expect(readStoreFile(store, "index.md")).toContain("共 1 条 · 见 instructions.md");
    store.recordReported("third", "第三个会话的报告", { at: at(3) });
    index = readStoreFile(store, "index.md");
    expect(index).toContain("共 3 个会话 / 4 条 · 见 reported.md");
    expect(index).toContain("third：1 条");
    // rebuildIndex 可重复调用，固定时钟下内容稳定
    const before = readStoreFile(store, "index.md");
    store.rebuildIndex();
    expect(readStoreFile(store, "index.md")).toBe(before);
  });
});

// ─────────────────────────────── 上下文 ───────────────────────────────

describe("buildContext 每轮注入", () => {
  it("空存储返回 []；未接入任何内容不产生空标题", () => {
    const store = makeStore();
    expect(store.buildContext()).toEqual([]);
    expect(store.buildContext("default")).toEqual([]);
    expect(store.buildContext("default", { query: "周报" })).toEqual([]);
  });

  it("段顺序与边界：指令 → 索引 → 当前进度 → 已报告；只注入当前 thread 的进度/已报告", () => {
    const store = makeStore();
    store.addInstruction("先给结论，再给数据。");
    store.addInstruction("不确定就先问，不要瞎猜。");
    store.recordTask({
      id: "t1",
      threadId: "default",
      goal: "整理周报",
      status: "blocked",
      result: "已起草，等待确认",
      updatedAt: at(0),
    });
    store.updateProgress("default", {
      done: ["收集进展"],
      next: ["确认后发送"],
      notes: ["先结论后数据"],
    });
    store.recordReported("default", "已发送周报摘要", { at: at(0), kind: "report" });
    store.recordReported("other", "另一个会话已报告内容", { at: at(1) });
    store.recordTask({ id: "t2", threadId: "other", goal: "另一个会话目标", status: "running", updatedAt: at(1) });

    const context = store.buildContext("default");
    expect(context).toHaveLength(4);
    expect(context[0].startsWith("【用户指令 · 每次运行必须遵守】")).toBe(true);
    expect(context[0]).toContain("- 先给结论，再给数据。");
    expect(context[0]).toContain("- 不确定就先问，不要瞎猜。");

    expect(context[1].startsWith("【跨 Run 索引】")).toBe(true);
    expect(context[1]).toContain("用户指令 2 条");
    expect(context[1]).toContain("任务进度 2 个会话");
    expect(context[1]).toContain("已报告 2 个会话/2 条");
    expect(context[1]).toContain("default");
    expect(context[1]).toContain("other");
    expect(context[1]).toContain("目标：整理周报");
    expect(context[1]).toContain("目标：另一个会话目标");

    expect(context[2].startsWith("【当前会话任务进度】")).toBe(true);
    expect(context[2]).toContain("当前目标：整理周报");
    expect(context[2]).toContain("状态：blocked");
    expect(context[2]).toContain("结果摘要：已起草，等待确认");
    expect(context[2]).toContain("已完成：收集进展");
    expect(context[2]).toContain("下一步：等待用户审批/确认后继续执行");
    expect(context[2]).toContain("下一步：确认后发送");
    expect(context[2]).toContain("备注：先结论后数据");
    expect(context[2]).not.toContain("另一个会话目标");

    expect(context[3].startsWith("【已报告清单 · 避免重复告知】")).toBe(true);
    expect(context[3]).toContain("不要原样重复发送");
    expect(context[3]).toContain("[report] 已发送周报摘要");
    expect(context[3]).not.toContain("另一个会话已报告内容");

    const joined = context.join("\n");
    expect(joined.length).toBeLessThanOrEqual(RUN_MEMORY_CONTEXT_BUDGET);
    expect(joined).not.toContain("【用户指令 · 每次运行必须遵守】【");
    // query 仅保留扩展位，不改变注入内容/不猜 thread
    expect(store.buildContext("default", { query: "周报" })).toEqual(context);

    // threadId 为空/未传：省略当前进度与已报告，只保留指令 + 索引
    const noThread = store.buildContext();
    expect(noThread).toHaveLength(2);
    expect(noThread[0].startsWith("【用户指令 · 每次运行必须遵守】")).toBe(true);
    expect(noThread[1].startsWith("【跨 Run 索引】")).toBe(true);
    expect(noThread.some((s) => s.startsWith("【当前会话任务进度】"))).toBe(false);
    expect(noThread.some((s) => s.startsWith("【已报告清单 · 避免重复告知】"))).toBe(false);
    expect(noThread.join("\n")).not.toContain("已发送周报摘要");

    // 当前 thread 无进度/已报告：不给空段，只保留指令 + 索引
    const unknown = store.buildContext("unknown-thread");
    expect(unknown).toHaveLength(2);
    expect(unknown.some((s) => s.startsWith("【当前会话任务进度】"))).toBe(false);
    expect(unknown.some((s) => s.startsWith("【已报告清单 · 避免重复告知】"))).toBe(false);
  });

  it("threadId 为空但存在进度/已报告：只返回索引统计（不猜 thread、不注入正文）", () => {
    const store = makeStore();
    store.recordTask({ id: "t1", threadId: "default", goal: "整理周报", status: "running", updatedAt: at(0) });
    store.recordReported("default", "已发送周报摘要", { at: at(0) });
    const context = store.buildContext();
    expect(context).toHaveLength(1);
    expect(context[0].startsWith("【跨 Run 索引】")).toBe(true);
    expect(context[0]).toContain("任务进度 1 个会话");
    expect(context[0]).toContain("已报告 1 个会话/1 条");
    expect(context.join("\n")).not.toContain("已发送周报摘要");
  });

  it("已报告只注入当前 thread 最近 8 条；预览 ≤120 字；更早条目与别的 thread 不出现", () => {
    const store = makeStore();
    for (let i = 1; i <= 10; i++) {
      store.recordReported("default", `已报告第 ${i} 条`, { at: at(i) });
    }
    store.recordReported("other", "别的会话的内容", { at: at(11) });
    const context = store.buildContext("default");
    const reported = context.find((s) => s.startsWith("【已报告清单 · 避免重复告知】"))!;
    expect(reported).toContain("已报告第 10 条");
    expect(reported).toContain("已报告第 3 条");
    expect(reported).not.toContain("已报告第 2 条");
    expect(reported).not.toContain("已报告第 1 条");
    expect(reported).not.toContain("别的会话的内容");
    // 时间正序输出
    expect(reported.indexOf("已报告第 3 条")).toBeLessThan(reported.indexOf("已报告第 10 条"));

    // 预览裁剪：落盘 200 字，上下文预览 ≤120 字且不切代理对
    const long = makeStore(() => BASE, path.join(tmpDir, "preview"));
    long.recordReported("default", "😀" + "甲".repeat(198), { at: at(0) });
    const previewCtx = long.buildContext("default");
    const line = lineContaining(previewCtx.join("\n"), "甲甲");
    expect(line).not.toContain("甲".repeat(130));
    expect(line.endsWith("…")).toBe(true);
    expect(hasLoneSurrogate(previewCtx.join("\n"))).toBe(false);
    const preview = line.slice(line.indexOf("· ") + 2);
    expect([...preview].length).toBeLessThanOrEqual(120);
  });

  it("预算裁剪：总长严格 ≤ budgetChars；指令完整优先；进度/已报告保留；索引压缩/省略；不切 emoji", () => {
    const store = makeStore();
    store.addInstruction("先给结论，再给数据。");
    store.addInstruction("所有金额保留两位小数。");
    store.updateProgress("default", {
      goal: "整理😀周报" + "·目标".repeat(40),
      status: "running",
      summary: "结果😀摘要".repeat(40),
      done: Array.from({ length: 12 }, (_, i) => `步骤${i}：` + "😀完成".repeat(35)),
      next: Array.from({ length: 8 }, (_, i) => `下一步${i}：` + "继续😀推进".repeat(25)),
      notes: Array.from({ length: 8 }, (_, i) => `备注${i}：` + "注意😀事项".repeat(35)),
    });
    for (let i = 1; i <= 8; i++) {
      store.recordReported("default", `已报告😀第 ${i} 条：` + "内容".repeat(60), { at: at(i) });
    }

    for (const budget of [300, 600]) {
      const context = store.buildContext("default", { budgetChars: budget });
      const joined = context.join("\n");
      expect(joined.length).toBeLessThanOrEqual(budget);
      expect(hasLoneSurrogate(joined)).toBe(false);
      // 指令优先且整条保留
      expect(context[0].startsWith("【用户指令 · 每次运行必须遵守】")).toBe(true);
      expect(context[0]).toContain("- 先给结论，再给数据。");
      expect(context[0]).toContain("- 所有金额保留两位小数。");
      // 其次当前进度与已报告都保留
      const progress = context.find((s) => s.startsWith("【当前会话任务进度】"));
      const reported = context.find((s) => s.startsWith("【已报告清单 · 避免重复告知】"));
      expect(progress, `budget=${budget} 应有当前进度段`).toBeDefined();
      expect(reported, `budget=${budget} 应有已报告段`).toBeDefined();
      expect(progress!).toContain("当前目标：整理😀周报");
      expect(reported!).toContain("已报告😀第 8 条");
      // 索引最低优先级：在这两个紧凑预算下被省略（而不是挤掉进度/已报告）
      expect(context.some((s) => s.startsWith("【跨 Run 索引】"))).toBe(false);
    }

    // 默认预算下应回到 4 段，且索引仍可完整/压缩存在
    const normal = store.buildContext("default");
    expect(normal.length).toBeGreaterThanOrEqual(3);
    expect(normal.join("\n").length).toBeLessThanOrEqual(RUN_MEMORY_CONTEXT_BUDGET);
    expect(normal.some((s) => s.startsWith("【跨 Run 索引】"))).toBe(true);
    expect(hasLoneSurrogate(normal.join("\n"))).toBe(false);
  });

  it("指令很长时：只纳入完整指令，绝不截断指令正文；并说明未展开条数", () => {
    const store = makeStore();
    const instructions: { id?: string; text: string }[] = [];
    for (let i = 0; i < 10; i++) {
      const res = store.addInstruction(`指令${i + 1}：` + "内容".repeat(99));
      expect(res.ok).toBe(true);
      instructions.push({ text: `指令${i + 1}：` + "内容".repeat(99) });
    }
    const budget = 700;
    const context = store.buildContext("default", { budgetChars: budget });
    const joined = context.join("\n");
    expect(joined.length).toBeLessThanOrEqual(budget);
    const included = instructions.filter((i) => joined.includes(i.text));
    expect(included.length).toBe(3);
    for (const item of included) {
      // 被纳入的指令必须整条完整出现（含开头的 `- `）
      expect(joined).toContain(`- ${item.text}`);
    }
    for (const item of instructions.slice(3)) {
      expect(joined).not.toContain(item.text);
    }
    expect(context[0]).toContain("另有 7 条指令因上下文预算未展开");
    // 除标题/完整指令/说明外没有半截指令行
    const lines = context[0].split("\n");
    expect(lines[0]).toBe("【用户指令 · 每次运行必须遵守】");
    expect(lines.slice(1, 4)).toEqual(instructions.slice(0, 3).map((i) => `- ${i.text}`));
    expect(lines[4]).toMatch(/^…|^- …另有 7 条指令/);
  });

  it("极小预算不抛错且不超过预算；预算下限收敛", () => {
    const store = makeStore();
    store.addInstruction("先给结论。");
    store.addInstruction("所有金额保留两位小数。");
    store.recordTask({ id: "t1", threadId: "default", goal: "整理周报", status: "running", notes: [] });
    for (const budget of [0, -10, 1, 20, 40, 60]) {
      const context = store.buildContext("default", { budgetChars: budget });
      const joined = context.join("\n");
      expect(joined.length).toBeLessThanOrEqual(Math.max(40, budget));
      expect(hasLoneSurrogate(joined)).toBe(false);
    }
    const tiny = store.buildContext("default", { budgetChars: 60 });
    expect(tiny.length).toBeGreaterThan(0);
    expect(tiny[0].startsWith("【用户指令 · 每次运行必须遵守】")).toBe(true);
    expect(tiny.join("\n")).toContain("先给结论。");
    expect(tiny.join("\n")).not.toContain("【跨 Run 索引】");
  });

  it("损坏文件降级：全损坏时返回 [] 不抛错；坏文件不阻塞其他段；下次写入前备份 .corrupt 且原件保留", () => {
    const store = makeStore();
    const garbage = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x80, 0x81]);
    const garbageText = "这不是合法结构，只是手写的乱码 {{{ ".repeat(2);
    fs.mkdirSync(store.rootDir, { recursive: true });
    fs.mkdirSync(store.progressDir, { recursive: true });
    fs.writeFileSync(store.instructionsPath, garbage);
    fs.writeFileSync(store.reportedPath, garbageText, "utf8");
    fs.writeFileSync(store.progressFilePath("default"), garbage);
    fs.writeFileSync(store.indexPath, garbage);

    expect(() => store.buildContext("default")).not.toThrow();
    expect(store.buildContext("default")).toEqual([]);
    expect(store.listInstructions()).toEqual([]);
    expect(store.listReported("default")).toEqual([]);
    expect(store.listReported()).toEqual([]);
    expect(store.getProgress("default")).toBeUndefined();
    expect(store.listProgress()).toEqual([]);
    expect(store.lastError).toBeDefined();
    // 只读操作不会覆盖坏文件
    expect(fs.readFileSync(store.instructionsPath).equals(garbage)).toBe(true);
    expect(fs.readFileSync(store.reportedPath, "utf8")).toBe(garbageText);
    expect(fs.readFileSync(store.progressFilePath("default")).equals(garbage)).toBe(true);

    // 写入指令：先备份原坏文件，再写新内容
    const added = store.addInstruction("恢复后的第一条指令");
    expect(added).toEqual({ ok: true, id: "ins_1" });
    expect(fs.existsSync(`${store.instructionsPath}.corrupt`)).toBe(true);
    expect(fs.readFileSync(`${store.instructionsPath}.corrupt`).equals(garbage)).toBe(true);
    expect(store.lastBackupPath).toBe(`${store.instructionsPath}.corrupt`);
    expect(store.listInstructions()).toEqual([{ id: "ins_1", text: "恢复后的第一条指令" }]);

    // 写入已报告：合法 UTF-8 但结构无法识别同样按损坏备份
    store.recordReported("default", "恢复后的已报告", { at: at(0) });
    expect(fs.readFileSync(`${store.reportedPath}.corrupt`, "utf8")).toBe(garbageText);
    expect(store.listReported("default")).toEqual([
      { text: "恢复后的已报告", at: at(0), threadId: "default" },
    ]);

    // 写入进度：备份坏文件后恢复可用
    store.recordTask({ id: "task_recover", threadId: "default", goal: "恢复后的进度", status: "running", updatedAt: at(1) });
    expect(fs.readFileSync(`${store.progressFilePath("default")}.corrupt`).equals(garbage)).toBe(true);
    expect(store.getProgress("default")).toMatchObject({ taskId: "task_recover", goal: "恢复后的进度" });
    // 索引是派生产物，重建后恢复可读
    expect(readStoreFile(store, "index.md")).toContain("# 跨 Run 记忆索引");
    expect(readStoreFile(store, "index.md")).toContain("目标：恢复后的进度");

    // 恢复后上下文正常
    const context = store.buildContext("default");
    expect(context[0]).toContain("恢复后的第一条指令");
    expect(context.some((s) => s.startsWith("【当前会话任务进度】"))).toBe(true);
    expect(context.some((s) => s.startsWith("【已报告清单 · 避免重复告知】"))).toBe(true);
  });

  it("单个文件损坏不影响其余段注入；仅该文件在下次写入时备份", () => {
    const store = makeStore();
    store.addInstruction("指令 A");
    store.recordReported("default", "已报告 A", { at: at(0) });
    store.recordTask({ id: "task_1", threadId: "default", goal: "目标 A", status: "running", updatedAt: at(0) });

    const bad = Buffer.from([0xff, 0xfe, 0xfd]);
    fs.writeFileSync(store.reportedPath, bad);

    const context = store.buildContext("default");
    expect(context.length).toBe(3);
    expect(context[0]).toContain("指令 A");
    expect(context[1].startsWith("【跨 Run 索引】")).toBe(true);
    expect(context[1]).toContain("目标 A");
    expect(context[1]).toContain("已报告 0 个会话/0 条");
    expect(context[2].startsWith("【当前会话任务进度】")).toBe(true);
    expect(context[2]).toContain("当前目标：目标 A");
    expect(context.some((s) => s.startsWith("【已报告清单 · 避免重复告知】"))).toBe(false);
    expect(store.lastError).toMatch(/不是合法 UTF-8/);
    // 读取/构建上下文不会破坏坏文件
    expect(fs.readFileSync(store.reportedPath).equals(bad)).toBe(true);
    expect(fs.existsSync(`${store.reportedPath}.corrupt`)).toBe(false);

    // 写入已报告时才备份
    store.recordReported("default", "新报告", { at: at(1) });
    expect(fs.readFileSync(`${store.reportedPath}.corrupt`).equals(bad)).toBe(true);
    expect(store.listReported("default")).toEqual([
      { text: "新报告", at: at(1), threadId: "default" },
    ]);
    // 其余文件未受影响
    expect(store.listInstructions()).toHaveLength(1);
    expect(store.getProgress("default")?.goal).toBe("目标 A");
  });

  it("有效 UTF-8 但结构无法识别的进度文件：降级跳过，下次写入前备份 .corrupt", () => {
    const store = makeStore();
    fs.mkdirSync(store.progressDir, { recursive: true });
    const original = "这不是进度 Markdown，只是随手写的文字\n";
    fs.writeFileSync(store.progressFilePath("default"), original, "utf8");

    expect(store.getProgress("default")).toBeUndefined();
    expect(() => store.buildContext("default")).not.toThrow();
    expect(store.buildContext("default")).toEqual([]);
    expect(fs.readFileSync(store.progressFilePath("default"), "utf8")).toBe(original);

    store.updateProgress("default", { goal: "恢复后的目标", notes: ["恢复后的备注"] });
    expect(fs.readFileSync(`${store.progressFilePath("default")}.corrupt`, "utf8")).toBe(original);
    const view = store.getProgress("default")!;
    expect(view.goal).toBe("恢复后的目标");
    expect(view.notes).toEqual(["恢复后的备注"]);
  });

  it("已有 .corrupt 备份不覆盖：改用带时间戳后缀的新备份；连续损坏按空重建", () => {
    const store = makeStore(() => 424242);
    fs.mkdirSync(store.rootDir, { recursive: true });
    fs.writeFileSync(store.instructionsPath, Buffer.from([0xff]));
    expect(store.addInstruction("第一条").ok).toBe(true);
    expect(store.lastBackupPath).toBe(`${store.instructionsPath}.corrupt`);
    expect(fs.readFileSync(`${store.instructionsPath}.corrupt`).equals(Buffer.from([0xff]))).toBe(true);

    // 再次损坏：旧 .corrupt 保留，新备份带时间戳后缀
    fs.writeFileSync(store.instructionsPath, Buffer.from([0xfe]));
    expect(store.addInstruction("第二条").ok).toBe(true);
    expect(store.lastBackupPath).toBe(`${store.instructionsPath}.corrupt.424242`);
    expect(fs.readFileSync(`${store.instructionsPath}.corrupt`).equals(Buffer.from([0xff]))).toBe(true);
    expect(fs.readFileSync(`${store.instructionsPath}.corrupt.424242`).equals(Buffer.from([0xfe]))).toBe(true);
    // 损坏文件按空重建：只剩损坏后写入的那条；原件在备份里可找回
    expect(store.listInstructions().map((i) => i.text)).toEqual(["第二条"]);
  });
});

// ─────────────────────────────── run_memory 工具 ───────────────────────────────

class ScriptedLLM implements LLM {
  private turns: { content?: string; toolCalls?: ToolCall[] }[];
  constructor(turns: { content?: string; toolCalls?: ToolCall[] }[]) {
    this.turns = [...turns];
  }
  async complete(): Promise<string> {
    return "unused";
  }
  async chat(_messages: ChatMessage[], _opts?: ChatOptions): Promise<ChatResponse> {
    const turn = this.turns.shift() ?? { content: "（脚本已用完）" };
    return { content: turn.content ?? "", toolCalls: turn.toolCalls ?? [] };
  }
}

function toolCall(name: string, args: Record<string, unknown>, id = `c_${name}`): ToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function toolFixture() {
  let clock = BASE;
  const store = makeStore(() => clock);
  const workspace = path.join(tmpDir, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const registry = new ToolRegistry([]);
  registry.registerAll(runMemoryTools);
  const spec = registry.get("run_memory")!;
  const ctx: ToolContext = {
    workspace,
    commandTimeoutMs: 5000,
    threadId: "thread-a",
    runMemory: store,
  };
  const run = (args: Record<string, unknown>, override: Partial<ToolContext> = {}) =>
    spec.run(args, { ...ctx, ...override });
  return {
    store,
    registry,
    spec,
    ctx,
    run,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("run_memory 工具", () => {
  it("注册形态与 schema：单工具、action 枚举、不暴露 threadId；默认注册表不含它", () => {
    expect(runMemoryTools).toHaveLength(1);
    expect(runMemoryTool.name).toBe("run_memory");
    const { registry, spec } = toolFixture();
    expect(registry.get("run_memory")).toBe(spec);
    expect(new ToolRegistry().get("run_memory")).toBeUndefined(); // 需由 lead 显式注册
    const schema = spec.parameters as {
      properties: Record<string, { enum?: string[] }>;
      required?: string[];
    };
    expect(schema.required).toEqual(["action"]);
    expect(schema.properties.action.enum).toEqual([
      "instructions_list",
      "instruction_add",
      "instruction_remove",
      "progress_get",
      "progress_update",
      "reported_list",
      "reported_add",
    ]);
    expect(schema.properties).not.toHaveProperty("threadId");
    expect(schema.properties).toHaveProperty("text");
    expect(schema.properties).toHaveProperty("id");
    expect(schema.properties).toHaveProperty("status");
    expect(schema.properties).toHaveProperty("done");
    expect(schema.properties).toHaveProperty("next");
    expect(schema.properties).toHaveProperty("notes");
    expect(schema.properties).toHaveProperty("limit");
    expect(registry.toOpenAI().map((t) => t.function.name)).toContain("run_memory");
    // summarize 一行摘要，绝不抛错
    expect(spec.summarize({ action: "instructions_list" })).toContain("查看用户长期指令");
    expect(spec.summarize({ action: "instruction_add", text: "先给结论" })).toContain("先给结论");
    expect(spec.summarize({ action: "progress_update", status: "blocked" })).toContain("blocked");
    expect(spec.summarize({ action: "reported_add", text: "已发送周报" })).toContain("已发送周报");
    expect(() => spec.summarize({})).not.toThrow();
    expect(() => spec.summarize({ action: "weird" })).not.toThrow();
  });

  it("指令 actions：增/列/删/重复/空输入/不存在", async () => {
    const { run, store } = toolFixture();
    let out = await run({ action: "instructions_list" });
    expect(out).toContain("当前没有长期用户指令");

    out = await run({ action: "instruction_add", text: "报告先给结论，再给数据。" });
    expect(out).toContain("已添加长期用户指令 [ins_1]");
    expect(out).toContain("每次 Run 会自动加载");
    expect(store.listInstructions()).toHaveLength(1);

    out = await run({ action: "instruction_add", text: "  报告先给结论，再给数据。 " });
    expect(out).toContain("已存在");
    expect(out).toContain("[ins_1]");
    expect(store.listInstructions()).toHaveLength(1);

    out = await run({ action: "instruction_add", text: "   " });
    expect(out).toMatch(/^错误：instruction_add/);
    expect(store.listInstructions()).toHaveLength(1);

    out = await run({ action: "instructions_list" });
    expect(out).toContain("[ins_1] 报告先给结论，再给数据。");

    out = await run({ action: "instruction_remove", id: "ins_1" });
    expect(out).toContain("已删除用户指令");
    expect(store.listInstructions()).toEqual([]);

    out = await run({ action: "instruction_remove", id: "ins_1" });
    expect(out).toContain("未找到匹配的用户指令");
    out = await run({ action: "instruction_remove" });
    expect(out).toMatch(/^错误：instruction_remove/);
  });

  it("progress actions：更新/读取/线程隔离/忽略模型传入的 threadId/自动字段不覆盖手动字段", async () => {
    const { run, store } = toolFixture();
    let out = await run({ action: "progress_get" });
    expect(out).toContain("当前会话（thread-a）暂无任务进度记录");

    out = await run({
      action: "progress_update",
      goal: "整理周报",
      status: "running",
      done: ["收集进展"],
      next: ["确认后发送"],
      notes: ["先结论后数据"],
      summary: "已起草初稿",
    });
    expect(out).toContain("已更新会话 thread-a 的任务进度");
    expect(out).toContain("当前目标：整理周报");
    expect(out).toContain("状态：running");
    expect(out).toContain("结果摘要：已起草初稿");
    expect(out).toContain("已完成：\n- 收集进展");
    expect(out).toContain("下一步：\n- 继续执行当前任务\n- 确认后发送");
    expect(out).toContain("备注：\n- 先结论后数据");
    expect(store.getProgress("thread-a")?.goal).toBe("整理周报");
    expect(store.getProgress("thread-b")).toBeUndefined();

    // 模型传 threadId=thread-b 也必须被忽略：只写当前 ctx.threadId
    out = await run({ action: "progress_update", goal: "线程B目标", status: "blocked", threadId: "thread-b" });
    expect(out).toContain("已更新会话 thread-a 的任务进度");
    expect(store.getProgress("thread-b")).toBeUndefined();
    expect(store.getProgress("thread-a")?.goal).toBe("线程B目标");
    expect(store.getProgress("thread-a")?.status).toBe("blocked");

    // 自动状态推进不覆盖手动 done/next/notes，自动下一步插入在手写下一步之前
    out = await run({ action: "progress_update", status: "done", summary: "全部完成" });
    expect(out).toContain("状态：done");
    expect(out).toContain("结果摘要：全部完成");
    expect(store.getProgress("thread-a")).toMatchObject({
      status: "done",
      result: "全部完成",
      done: ["收集进展"],
      manualNext: ["确认后发送"],
      notes: ["先结论后数据"],
      next: ["确认后发送"],
    });

    out = await run({ action: "progress_get" });
    expect(out).toContain("当前目标：线程B目标");
    expect(out).toContain("结果摘要：全部完成");
    expect(out).not.toContain("继续执行当前任务");

    // 只读 progress_get 传 threadId 也不能偷看别的会话
    store.recordTask({ id: "secret", threadId: "thread-b", goal: "另一个会话的秘密目标", status: "running" });
    out = await run({ action: "progress_get", threadId: "thread-b" });
    expect(out).toContain("会话：thread-a");
    expect(out).toContain("当前目标：线程B目标");
    expect(out).not.toContain("秘密目标");
  });

  it("progress_update 参数校验：非法/空参数返回错误文本且不写入、不抛异常", async () => {
    const { run, store } = toolFixture();
    await expect(run({ action: "progress_update" })).resolves.toMatch(/^错误：progress_update 至少需要/);
    await expect(run({ action: "progress_update", done: "不是数组" })).resolves.toContain(
      "done 必须是字符串数组",
    );
    await expect(run({ action: "progress_update", next: ["ok", 1] })).resolves.toContain(
      "next 必须是字符串数组",
    );
    await expect(run({ action: "progress_update", notes: { a: 1 } })).resolves.toContain(
      "notes 必须是字符串数组",
    );
    await expect(run({ action: "progress_update", goal: 123 })).resolves.toContain(
      "goal 必须是字符串",
    );
    await expect(run({ action: "progress_update", status: ["running"] })).resolves.toContain(
      "status 必须是字符串",
    );
    expect(store.getProgress("thread-a")).toBeUndefined();
  });

  it("reported actions：记录/重复跳过/列表 limit/线程隔离/忽略 threadId 参数", async () => {
    const { run, store, advance } = toolFixture();
    let out = await run({ action: "reported_list" });
    expect(out).toContain("暂无已报告记录");
    out = await run({ action: "reported_add", text: "  已发送周报摘要\n（本周 3 项） ", kind: "report" });
    expect(out).toContain("已记录已报告条目");
    expect(out).toContain("已发送周报摘要 （本周 3 项）");
    expect(store.listReported("thread-a")).toHaveLength(1);
    expect(store.listReported("thread-a")[0]).toMatchObject({
      text: "已发送周报摘要 （本周 3 项）",
      kind: "report",
    });

    advance(60_000);
    out = await run({ action: "reported_add", text: "已发送周报摘要 （本周 3 项）" });
    expect(out).toContain("未重复记录");
    expect(store.listReported("thread-a")).toHaveLength(1);

    out = await run({ action: "reported_add", text: "已提醒明早开会", threadId: "thread-b" });
    expect(out).toContain("已记录已报告条目（会话 thread-a");
    expect(store.listReported("thread-a")).toHaveLength(2);
    expect(store.listReported("thread-b")).toEqual([]);

    out = await run({ action: "reported_list", limit: 1 });
    expect(out).toContain("最近 1 条 / 共 2 条");
    expect(out).toContain("已提醒明早开会");
    expect(out).not.toContain("已发送周报摘要");

    out = await run({ action: "reported_list", threadId: "thread-b" });
    expect(out).toContain("会话 thread-a 的已报告清单");
    expect(out).toContain("已发送周报摘要");
    expect(out).not.toContain("thread-b");

    out = await run({ action: "reported_add", text: " \n " });
    expect(out).toMatch(/^错误：reported_add/);
    out = await run({ action: "reported_add" });
    expect(out).toMatch(/^错误：reported_add/);
    expect(store.listReported("thread-a")).toHaveLength(2);
  });

  it("空/非法 action 返回明确错误文本；无 runMemory 时返回「跨 Run 记忆未接入」且不抛错", async () => {
    const { registry, ctx, spec } = toolFixture();
    const run = (args: Record<string, unknown>, override: Partial<ToolContext> = {}) =>
      spec.run(args, { ...ctx, ...override });

    // 无 runMemory：任何 action 都返回固定降级文案，且不会创建任何文件
    for (const args of [
      { action: "instructions_list" },
      { action: "instruction_add", text: "先给结论" },
      { action: "progress_get" },
      { action: "progress_update", status: "done" },
      { action: "reported_list" },
      { action: "reported_add", text: "报告" },
      { action: "bogus" },
    ]) {
      const out = await registry.get("run_memory")!.run(args, { ...ctx, runMemory: undefined });
      expect(out).toBe("跨 Run 记忆未接入");
    }
    expect(fs.existsSync(ctx.runMemory!.rootDir)).toBe(false);

    await expect(run({})).resolves.toContain("错误：缺少 action");
    await expect(run({ action: "   " })).resolves.toContain("错误：缺少 action");
    await expect(run({ action: 42 })).resolves.toContain("错误：缺少 action");
    await expect(run({ action: "bogus" })).resolves.toContain("错误：未知 action「bogus」");
    await expect(run({ action: "progress_update", status: "running" })).resolves.toContain(
      "已更新会话 thread-a",
    );
  });

  it("ToolContext.threadId 缺省时归入 default 会话", async () => {
    const { run, store } = toolFixture();
    let out = await run({ action: "progress_update", goal: "默认会话目标", status: "running" }, { threadId: undefined });
    expect(out).toContain("已更新会话 default 的任务进度");
    expect(store.getProgress("default")?.goal).toBe("默认会话目标");
    out = await run({ action: "reported_add", text: "默认会话报告" }, { threadId: undefined });
    expect(out).toContain("已记录已报告条目（会话 default");
    expect(store.listReported("default")).toHaveLength(1);
    out = await run({ action: "progress_get" }, { threadId: undefined });
    expect(out).toContain("当前目标：默认会话目标");
  });

  it("输出有界 ≤2000 字符（列表截断），不抛异常", async () => {
    const { run, store } = toolFixture();
    // 20 条长指令
    for (let i = 0; i < 20; i++) {
      expect(store.addInstruction(`指${String(i).padStart(2, "0")}：` + "甲".repeat(190)).ok).toBe(true);
    }
    // 30 条长已报告
    for (let i = 0; i < 30; i++) {
      store.recordReported("thread-a", `报${String(i).padStart(2, "0")}：` + "乙".repeat(180), {
        at: at(i),
        kind: "report",
      });
    }
    // 长进度（ASCII 撑长度、但在 8KB 内）
    store.updateProgress("thread-a", {
      goal: "目标",
      status: "running",
      done: Array.from({ length: 12 }, (_, i) => `done-${i}-` + "x".repeat(140)),
      next: Array.from({ length: 8 }, (_, i) => `next-${i}-` + "y".repeat(140)),
      notes: Array.from({ length: 8 }, (_, i) => `note-${i}-` + "z".repeat(220)),
    });
    expect(fs.statSync(store.progressFilePath("thread-a")).size).toBeLessThanOrEqual(8 * 1024);

    const cases: Record<string, unknown>[] = [
      { action: "instructions_list" },
      { action: "instructions_list", limit: 50 },
      { action: "progress_get" },
      { action: "progress_update", notes: ["最后一条备注"] },
      { action: "reported_list" },
      { action: "reported_list", limit: 30 },
      { action: "reported_add", text: "丙".repeat(500) },
    ];
    for (const args of cases) {
      const out = await run(args);
      expect(typeof out).toBe("string");
      expect(out.length).toBeLessThanOrEqual(2000);
      expect(hasLoneSurrogate(out)).toBe(false);
    }
    expect(await run({ action: "instructions_list" })).toContain("输出超过上限，已截断");
    expect(await run({ action: "reported_list" })).toContain("输出超过上限，已截断");
    expect(await run({ action: "progress_get" })).toContain("输出超过上限，已截断");
    // reported_add 超 200 字：落盘截断并提示
    await run({ action: "reported_add", text: "丁".repeat(500) });
    const added = store.listReported("thread-a").at(-1)!;
    expect([...added.text].length).toBeLessThanOrEqual(200);
  });

  it("经 runAgent + PermissionManager 端到端：allow 时写入，deny 时不执行", async () => {
    const { store, registry, ctx } = toolFixture();

    const allowLlm = new ScriptedLLM([
      { toolCalls: [toolCall("run_memory", { action: "instruction_add", text: "回复先给结论" })] },
      { content: "记住了。" },
    ]);
    const events: string[] = [];
    const answer = await runAgent(
      "以后回复先给结论",
      {
        llm: allowLlm,
        registry,
        permissions: new PermissionManager({ run_memory: "allow" }),
        toolContext: ctx,
        maxSteps: 4,
      },
      { onToolEvent: (e) => events.push(`${e.phase}:${e.tool}`) },
    );
    expect(answer).toBe("记住了。");
    expect(events).toContain("done:run_memory");
    expect(store.listInstructions().map((i) => i.text)).toEqual(["回复先给结论"]);

    const denyLlm = new ScriptedLLM([
      { toolCalls: [toolCall("run_memory", { action: "instruction_add", text: "不应被写入" })] },
      { content: "没有权限，未写入。" },
    ]);
    const denyEvents: string[] = [];
    const answer2 = await runAgent(
      "再加一条",
      {
        llm: denyLlm,
        registry,
        permissions: new PermissionManager({ run_memory: "deny" }),
        toolContext: ctx,
        maxSteps: 4,
      },
      { onToolEvent: (e) => denyEvents.push(`${e.phase}:${e.tool}`) },
    );
    expect(answer2).toBe("没有权限，未写入。");
    expect(denyEvents).toContain("denied:run_memory");
    expect(store.listInstructions().map((i) => i.text)).toEqual(["回复先给结论"]);
  });
});

// ─────────────────────────────── 文件权限与失败隔离 ───────────────────────────────

describe("文件权限与原子写失败隔离", () => {
  it("非 Windows：Markdown 文件 0600、目录 0700、写入后不残留 .tmp", () => {
    const store = makeStore();
    store.addInstruction("指令");
    store.recordReported("default", "已报告", { at: at(0) });
    store.recordTask({ id: "t1", threadId: "default", goal: "目标", status: "running", updatedAt: at(0) });

    for (const file of [
      store.instructionsPath,
      store.reportedPath,
      store.progressFilePath("default"),
      store.indexPath,
    ]) {
      expect(fs.existsSync(file)).toBe(true);
      expectMode0600(file);
    }
    if (process.platform !== "win32") {
      expect(fs.statSync(store.rootDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(store.progressDir).mode & 0o777).toBe(0o700);
    }
    // 无残留 tmp
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
      );
    const files = walk(store.rootDir);
    expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
    // 内容为合法 UTF-8 文本
    for (const file of files) {
      expect(() => new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file))).not.toThrow();
    }
  });

  const canTestReadonlyDir =
    process.platform !== "win32" &&
    (typeof process.getuid !== "function" || process.getuid() !== 0);

  it.skipIf(!canTestReadonlyDir)("写入失败：只读目录不破坏原文件、不残留 tmp、不抛错；恢复后可继续写", () => {
    const store = makeStore();
    store.addInstruction("原始指令");
    store.recordTask({ id: "task_1", threadId: "default", goal: "原始目标", status: "running", updatedAt: at(0) });
    const progressFile = store.progressFilePath("default");
    const originalProgress = fs.readFileSync(progressFile, "utf8");
    const originalInstructions = readStoreFile(store, "instructions.md");

    // 只读 progress 目录：updateProgress 写入失败被吞掉
    fs.chmodSync(store.progressDir, 0o500);
    try {
      expect(() => store.updateProgress("default", { goal: "不应写入", notes: ["不应出现"] })).not.toThrow();
      expect(fs.readFileSync(progressFile, "utf8")).toBe(originalProgress);
      expect(store.lastError).toMatch(/写入任务进度失败/);
      expect(fs.readdirSync(store.progressDir)).toEqual(["default.md"]);
      expect(store.getProgress("default")?.goal).toBe("原始目标");
      expect(() => store.recordTask({ id: "task_2", threadId: "default", goal: "新任务", status: "running" })).not.toThrow();
      expect(fs.readFileSync(progressFile, "utf8")).toBe(originalProgress);
    } finally {
      fs.chmodSync(store.progressDir, 0o700);
    }
    store.updateProgress("default", { goal: "恢复后可写" });
    expect(store.getProgress("default")?.goal).toBe("恢复后可写");
    expect(store.lastError).toBeUndefined();

    // 只读根目录：addInstruction 返回 ok=false（不抛错），原文件不变，不残留 tmp
    fs.chmodSync(store.rootDir, 0o500);
    try {
      const res = store.addInstruction("不应写入的指令");
      expect(res.ok).toBe(false);
      expect(res.reason).toMatch(/写入用户指令失败/);
      expect(readStoreFile(store, "instructions.md")).toBe(originalInstructions);
      expect(store.listInstructions().map((i) => i.text)).toEqual(["原始指令"]);
      const leftovers = fs.readdirSync(store.rootDir).filter((n) => n.endsWith(".tmp"));
      expect(leftovers).toEqual([]);
      // 只读根目录下 rebuildIndex 失败也只记 lastError，不抛错
      expect(() => store.rebuildIndex()).not.toThrow();
      expect(store.lastError).toMatch(/写入.*索引失败/);
    } finally {
      fs.chmodSync(store.rootDir, 0o700);
    }
    expect(store.addInstruction("恢复后新增").ok).toBe(true);
    expect(store.listInstructions().map((i) => i.text)).toEqual(["原始指令", "恢复后新增"]);
    expect(readStoreFile(store, "index.md")).toContain("共 2 条");
  });
});
