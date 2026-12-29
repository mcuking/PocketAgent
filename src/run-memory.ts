/**
 * 跨 Run 记忆文件层（Run Memory）—— 让常驻助理在多次 Run 之间真正接续
 *
 * 参考 Anthropic《Building always-on agents》的 memory 思路，只落盘四类
 * 「无法重新查到」的信息，其余一律不存：
 *  1. instructions.md   用户明确要求长期遵守的指令（独立于 persona / 自动提炼偏好，每次 Run 必加载）；
 *  2. reported.md       已经告诉过用户的摘要（按 thread 分节，后续 Run 避免重复告知）；
 *  3. progress/<thread>.md  每个会话的任务进度（当前目标/状态/结果摘要/已完成/下一步/备注 + 最近任务摘要）；
 *  4. index.md          自动生成的人类可读索引（只放概览，不重复正文；不参与上下文注入判定）。
 *
 * 设计约束（与 event-inbox / outbox 同一套风格）：
 *  - 全部 UTF-8 Markdown，人可以直接读、直接手改；解析宽松，手写没有 id / 时间 / kind 也能读；
 *  - 写入走「同目录唯一 tmp（0600、wx）→ fsync → chmod → rename」，0600 权限，目录 0700；
 *  - 读/解析失败（非法 UTF-8、二进制、无法识别的结构、无权限读取）一律安全降级为空段，
 *    绝不抛错阻断 Run；坏文件在下一次写入前先改名备份为 `<file>.corrupt`（已有备份则加时间戳，
 *    不覆盖旧备份），备份失败则放弃本次写入，原始内容永远不被静默覆盖；
 *  - 读写全部同步串行（Node 单线程），不做内存缓存：每次读盘，天然兼容手改与跨重启；
 *  - 隐私：只存必要摘要；错误信息里的本机路径用 `<run-memory>` 脱敏；不写真实用户路径与凭据。
 *
 * 接入方式（由 serve/cli/router 负责接线，本模块不反向依赖它们）：
 *  - `new RunMemoryStore(path.join(stateDir, "run-memory"))`；
 *  - `ToolContext.runMemory = store`（src/tools.ts 仅新增该可选字段）；
 *  - 每轮 notes 合并 `store.buildContext(threadId, { query })`；
 *  - 工具通过 `runMemoryTools` 注册进 `ToolRegistry`（不放进 ALL_TOOLS，避免未接入环境误暴露）。
 */

import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { TextDecoder } from "node:util";
import type { ToolContext, ToolSpec } from "./tools.js";

// ─────────────────────────────── 常量 ───────────────────────────────

/** 每轮注入上下文的默认字符预算（含标题与换行，严格不超过） */
export const RUN_MEMORY_CONTEXT_BUDGET = 2800;

const MIN_CONTEXT_BUDGET = 40;
const MAX_CONTEXT_BUDGET = 20_000;

const MAX_INSTRUCTION_CHARS = 500;
const MAX_INSTRUCTIONS = 50;

const MAX_REPORTED_CHARS = 200;
const MAX_REPORTED_PER_THREAD = 30;
const MAX_REPORTED_TOTAL = 300;
/** 每轮最多注入当前 thread 的最近几条已报告 */
const REPORTED_CONTEXT_ITEMS = 8;
const REPORTED_PREVIEW_CHARS = 120;
/** 有已报告条目时，当前进度段最多占「指令之后剩余预算」的比例，避免把已报告/索引挤没 */
const PROGRESS_BUDGET_SHARE = 0.55;

const MAX_PROGRESS_BYTES = 8 * 1024;
const MAX_PROGRESS_GOAL_CHARS = 300;
const MAX_PROGRESS_RESULT_CHARS = 300;
const MAX_PROGRESS_STATUS_CHARS = 32;
const MAX_PROGRESS_TASK_ID_CHARS = 80;
const MAX_PROGRESS_TIER_CHARS = 32;
const MAX_PROGRESS_ORIGIN_CHARS = 64;
const MAX_DONE_ITEMS = 12;
const MAX_DONE_CHARS = 160;
const MAX_NEXT_ITEMS = 8;
const MAX_NEXT_CHARS = 160;
const MAX_NOTES_ITEMS = 8;
const MAX_NOTES_CHARS = 240;
const MAX_HISTORY_ITEMS = 5;
const MAX_HISTORY_GOAL_CHARS = 120;
const MAX_HISTORY_RESULT_CHARS = 180;
const MAX_HISTORY_STATUS_CHARS = 24;
const MAX_HISTORY_CONTEXT_ITEMS = 3;

const MAX_THREAD_ID_CHARS = 120;
const INDEX_MAX_PROGRESS_THREADS = 20;
const INDEX_MAX_REPORTED_THREADS = 20;

const TOOL_OUTPUT_MAX_CHARS = 2000;

const HEADING_INSTRUCTIONS = "【用户指令 · 每次运行必须遵守】";
const HEADING_INDEX = "【跨 Run 索引】";
const HEADING_PROGRESS = "【当前会话任务进度】";
const HEADING_REPORTED = "【已报告清单 · 避免重复告知】";
const REPORTED_CONTEXT_INTRO =
  "以下内容已告知用户；除非用户追问或信息有更新，不要原样重复发送：";

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

// ─────────────────────────────── 公共类型 ───────────────────────────────

export interface RunMemoryOptions {
  /** 时钟注入（测试用）；默认 Date.now */
  now?: () => number;
  /** 每轮上下文默认字符预算；默认 RUN_MEMORY_CONTEXT_BUDGET */
  contextBudgetChars?: number;
}

export interface InstructionItem {
  id: string;
  text: string;
  /** 预留字段：当前文件格式不落盘时间，解析时为 undefined */
  at?: number;
}

export interface AddInstructionResult {
  ok: boolean;
  id?: string;
  reason?: string;
}

export interface ReportedMeta {
  at?: number;
  kind?: string;
}

export interface ReportedEntry {
  text: string;
  /** 记录时间（毫秒）；手改的无时间条目为 0，排序时视为最旧 */
  at: number;
  kind?: string;
  threadId: string;
}

export interface ProgressTaskInput {
  id: string;
  threadId: string;
  goal: string;
  /** queued / running / blocked / done / failed / idle 等，也接受自定义字符串 */
  status: string;
  /** 最近结果摘要，写入时截断到 300 字 */
  result?: string;
  updatedAt?: number;
  modelTier?: string;
  originThreadId?: string;
}

export interface ProgressPatch {
  goal?: string;
  status?: string;
  done?: string[];
  next?: string[];
  notes?: string[];
  /** 结果摘要；与 recordTask 的 result 写同一个字段 */
  summary?: string;
}

export interface ProgressHistoryItem {
  id: string;
  goal: string;
  status: string;
  result?: string;
  updatedAt?: number;
  modelTier?: string;
  originThreadId?: string;
}

export interface ProgressView {
  threadId: string;
  goal?: string;
  status?: string;
  taskId?: string;
  result?: string;
  modelTier?: string;
  originThreadId?: string;
  done: string[];
  /** 由当前状态推导的自动下一步（running/queued/blocked/failed） */
  autoNext?: string;
  /** 上下文/展示用：autoNext + 手动 next */
  next: string[];
  /** 手动维护的下一步（不含 autoNext） */
  manualNext: string[];
  notes: string[];
  updatedAt?: number;
  /** 最近任务摘要，旧 → 新，最多 5 条 */
  history: ProgressHistoryItem[];
}

export interface ProgressSummary {
  threadId: string;
  goal?: string;
  status?: string;
  updatedAt?: number;
  next?: string[];
}

export interface BuildContextOptions {
  /** 预留给后续相关性排序；当前不按 query 猜 thread，避免把别的会话内容注入 */
  query?: string;
  /** 覆盖本次上下文总字符预算（含标题与换行） */
  budgetChars?: number;
}

interface ProgressState {
  threadId: string;
  goal?: string;
  status?: string;
  taskId?: string;
  result?: string;
  modelTier?: string;
  originThreadId?: string;
  done: string[];
  manualNext: string[];
  notes: string[];
  updatedAt?: number;
  history: ProgressHistoryItem[];
}

interface StoredReportedEntry {
  threadId: string;
  text: string;
  at: number;
  kind?: string;
}

// ─────────────────────────────── 纯文本工具 ───────────────────────────────

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 轻量隐私脱敏：只拦明显像凭据/密钥的片段与本机用户目录，避免把凭据或真实路径写进长期记忆。
 * 宁可少存几个字，也不把 API Key / Bearer Token / ~/.pocketagent 这类东西落盘成 Markdown。
 */
const SENSITIVE_PATTERNS: { pattern: RegExp; replacement: string }[] = [
  { pattern: /\bsk-[A-Za-z0-9_-]{12,}\b/g, replacement: "[凭据已脱敏]" },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, replacement: "[凭据已脱敏]" },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[凭据已脱敏]" },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: "[凭据已脱敏]" },
  { pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replacement: "$1[凭据已脱敏]" },
  {
    pattern: /\b((?:api[_-]?key|access[_-]?token|secret|password|passwd|token)\s*[:=：]\s*)[^\s，。；;]{6,}/gi,
    replacement: "$1[凭据已脱敏]",
  },
  { pattern: /(?:\/Users\/|\/home\/|\/root\/)[^\s，。；;、"'<>]+/g, replacement: "[本机路径已脱敏]" },
  { pattern: /[A-Za-z]:\\Users\\[^\s，。；;、"'<>]+/g, replacement: "[本机路径已脱敏]" },
];

function redactSensitive(text: string): string {
  let out = text;
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** 空白折叠 + 去控制字符 + 轻量脱敏：所有落盘的单行文本都先过这里 */
function normalizeInline(value: unknown): string {
  if (typeof value !== "string") return "";
  return redactSensitive(
    value
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

/** 指令文本规范化：折叠空白，并剥掉误输入的前导列表符号 */
function normalizeInstructionText(value: unknown): string {
  // `- ` 或只有一个 `-`（空列表项）都剥掉，避免把列表符号本身存成一条指令
  return normalizeInline(value).replace(/^[-*+•](?:\s+|$)/, "").trim();
}

function countCodePoints(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

/**
 * 按 Unicode 码点安全截断（绝不切在代理对中间）；超长时补省略号，结果长度 ≤ max。
 * 用于落盘字段的硬上限。
 */
function clipCodePoints(text: string, max: number, ellipsis = "…"): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const suffix = ellipsis.length <= max ? ellipsis : "";
  const limit = max - suffix.length;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  return out + suffix;
}

/**
 * 面向上下文的截断：码点安全，并尽量在句末/分句标点处收尾，
 * 避免把一句话从中间劈开；结果长度 ≤ max。
 */
function clipSentence(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max <= 1) return "…".slice(0, max);
  const limit = max - 1; // 给省略号留 1 位
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  const minKeep = Math.floor(out.length * 0.6);
  let cut = out.length;
  for (let i = out.length - 1; i >= minKeep; i--) {
    if ("。！？!?；;".includes(out[i])) {
      cut = i + 1;
      break;
    }
  }
  if (cut === out.length) {
    for (let i = out.length - 1; i >= minKeep; i--) {
      if ("，,、".includes(out[i])) {
        cut = i + 1;
        break;
      }
    }
  }
  // out 按码点拼出，标点均为 BMP 字符，slice 到标点后不会切开代理对
  return out.slice(0, cut) + "…";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 本地时间 `YYYY-MM-DD HH:mm`（人类可读；用于 instructions 之外的落盘时间） */
function formatLocalTimestamp(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  const d = new Date(at);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 紧凑时间 `MM-DD HH:mm`（上下文/索引里省空间） */
function formatShortTimestamp(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return "";
  const d = new Date(at);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 解析本地时间 `YYYY-MM-DD HH:mm[:ss]`；解析失败返回 0（视为无时间） */
function parseLocalTimestamp(value: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!m) return 0;
  const d = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6] ?? 0),
  );
  const t = d.getTime();
  return Number.isFinite(t) && t > 0 ? t : 0;
}

function validTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** threadId 规范化：折叠空白，空值归 "default"，超长截断（保证同一 thread 的映射稳定） */
function normalizeThreadId(value: unknown): string {
  const text = normalizeInline(value);
  // 截断不加省略号：让同一超长 id 的前缀稳定映射到同一个文件/分节
  let clipped = "";
  for (const ch of text) {
    if (clipped.length + ch.length > MAX_THREAD_ID_CHARS) break;
    clipped += ch;
  }
  return clipped || "default";
}

/**
 * 进度文件名用的安全片段：非 [A-Za-z0-9._-] 替换为 `_`，前导点替换为 `_`，
 * 防 `.` / `..` / 空名 / 路径穿越。
 */
export function sanitizeThreadId(threadId: string): string {
  const normalized = normalizeThreadId(threadId);
  const safe = normalized
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .replace(/\.{2,}/g, "_")
    .slice(0, 48);
  return safe || "_";
}

/**
 * threadId → 进度文件名：
 *  - 简单安全的 id（如 default、thread-2、web_1）直接 `id.md`，人类可读；
 *  - 其他 id（含 `/`、`..`、中文、超长等）先 sanitize 再加 8 位内容哈希后缀，
 *    既不会穿越目录，也避免 `a/b` 与 `a_b` 这类清洗后撞名。
 * 真正拼路径时 progressFilePath() 还会校验解析结果仍在 progress/ 目录内。
 */
export function progressFileName(threadId: string): string {
  const normalized = normalizeThreadId(threadId);
  const simple =
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(normalized) &&
    !normalized.endsWith(".") &&
    !normalized.includes("..");
  if (simple) return `${normalized}.md`;
  const safe = sanitizeThreadId(normalized);
  const hash = createHash("sha1").update(normalized).digest("hex").slice(0, 8);
  return `${safe}-${hash}.md`;
}

/** 状态 → 自动下一步提示；不要覆盖用户手写的下一步，展示时拼在手动项之前 */
function autoNextForStatus(status?: string): string | undefined {
  const s = (status ?? "").toLowerCase();
  if (!s) return undefined;
  if (s.startsWith("running")) return "继续执行当前任务";
  if (s.startsWith("queued")) return "等待调度后继续执行当前任务";
  if (s.startsWith("blocked") || s.includes("waiting") || s.includes("approval")) {
    return "等待用户审批/确认后继续执行";
  }
  if (s.startsWith("failed") || s === "error") return "向用户说明失败原因，必要时调整后重试";
  return undefined;
}

// ─────────────────────────────── 指令文件 ───────────────────────────────

function parseInstructionsText(text: string): { items: InstructionItem[]; recognized: boolean } {
  const pending: { id?: string; text: string }[] = [];
  let recognized = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#\s*用户指令/.test(line)) {
      recognized = true;
      continue;
    }
    if (line.startsWith("<!--")) {
      recognized = true;
      continue;
    }
    if (line.startsWith(">") || line.startsWith("#")) continue;
    // 兼容手写：`- 文本`、`* 文本`、`- [id] 文本`；id 缺省时在下面生成
    const m = /^[-*+]\s+(?:\[([A-Za-z0-9_.-]+)\]\s*)?(.+?)\s*$/.exec(line);
    if (!m) continue;
    recognized = true;
    const body = normalizeInstructionText(m[2]);
    if (!body) continue;
    pending.push({ id: m[1], text: clipCodePoints(body, MAX_INSTRUCTION_CHARS) });
  }
  // 显式 id 优先保留；没有 id 的行按序号补 ins_<n>，并避开所有显式 id 防冲突
  const reserved = new Set(pending.map((p) => p.id).filter((x): x is string => Boolean(x)));
  const used = new Set<string>();
  const items: InstructionItem[] = [];
  for (const p of pending) {
    let id = p.id && !used.has(p.id) ? p.id : "";
    if (!id) {
      let n = 1;
      while (used.has(`ins_${n}`) || reserved.has(`ins_${n}`)) n++;
      id = `ins_${n}`;
    }
    used.add(id);
    items.push({ id, text: p.text });
  }
  return { items, recognized };
}

function nextInstructionId(items: InstructionItem[]): string {
  const used = new Set(items.map((i) => i.id));
  let max = 0;
  for (const item of items) {
    const m = /^ins_(\d+)$/.exec(item.id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  let n = max + 1;
  while (used.has(`ins_${n}`)) n++;
  return `ins_${n}`;
}

function serializeInstructions(items: InstructionItem[]): string {
  const lines = [
    "# 用户指令 · 每次 Run 必须遵守",
    "",
    "<!-- 用户明确要求长期遵守的指令；每行一条，可手动编辑；单条上限 500 字、最多 50 条。 -->",
    "",
  ];
  for (const item of items) lines.push(`- [${item.id}] ${item.text}`);
  return `${lines.join("\n")}\n`;
}

// ─────────────────────────────── 已报告清单 ───────────────────────────────

function normalizeKind(value: unknown): string | undefined {
  const k = normalizeInline(value).replace(/[\[\]]/g, "").trim();
  if (!k) return undefined;
  return clipCodePoints(k, 24);
}

/**
 * 解析一条已报告正文（`-` 之后的部分）：
 *   `2026-12-29 12:30 · [report] 文本` / `[report] 文本` / `文本` 均兼容。
 * 无 kind 且文本以 `[` 开头时，写入侧会转义为 `\[`，这里还原，避免被误认成 kind。
 */
function parseReportedBody(body: string): { at: number; kind?: string; text: string } | null {
  let rest = body.trim();
  let at = 0;
  const ts = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)\s*·\s*/.exec(rest);
  if (ts) {
    at = parseLocalTimestamp(ts[1]);
    rest = rest.slice(ts[0].length);
  }
  let kind: string | undefined;
  const km = /^\[([^\[\]\r\n]{1,24})\]\s*/.exec(rest);
  if (km) {
    kind = normalizeKind(km[1]);
    rest = rest.slice(km[0].length);
  }
  if (rest.startsWith("\\[")) rest = rest.slice(1);
  const text = clipCodePoints(normalizeInline(rest), MAX_REPORTED_CHARS);
  if (!text) return null;
  return kind ? { at, kind, text } : { at, text };
}

function parseReportedText(text: string): { entries: StoredReportedEntry[]; recognized: boolean } {
  const entries: StoredReportedEntry[] = [];
  let current: string | undefined;
  let recognized = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#\s*已报告清单/.test(line)) {
      recognized = true;
      continue;
    }
    if (line.startsWith("<!--")) {
      recognized = true;
      continue;
    }
    if (line.startsWith(">")) continue;
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = normalizeThreadId(heading[1]);
      recognized = true;
      continue;
    }
    if (line.startsWith("#") || !current) continue;
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (!bullet) continue;
    const parsed = parseReportedBody(bullet[1]);
    if (!parsed) continue;
    recognized = true;
    entries.push({ threadId: current, ...parsed });
  }
  return { entries, recognized };
}

function serializeReported(entries: StoredReportedEntry[]): string {
  const lines = [
    "# 已报告清单 · 避免重复告知",
    "",
    "<!-- 记录已经告诉用户的内容摘要（仅摘要，不含凭据）；后续 Run 据此避免重复告知。 -->",
    "",
  ];
  const groups = new Map<string, StoredReportedEntry[]>();
  for (const entry of entries) {
    const list = groups.get(entry.threadId);
    if (list) list.push(entry);
    else groups.set(entry.threadId, [entry]);
  }
  if (groups.size === 0) {
    lines.push("> 暂无已报告记录。");
    return `${lines.join("\n")}\n`;
  }
  for (const [threadId, list] of groups) {
    lines.push(`## ${threadId}`, "");
    for (const entry of list) {
      const ts = entry.at > 0 ? `${formatLocalTimestamp(entry.at)} · ` : "";
      const kind = entry.kind ? `[${entry.kind}] ` : "";
      // 无 kind 且文本以 `[` 开头：转义首字符，保证 round-trip 不被误读成 kind
      const body = !entry.kind && entry.text.startsWith("[") ? `\\${entry.text}` : entry.text;
      lines.push(`- ${ts}${kind}${body}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

/**
 * 有界保留：每个 thread 只留最近 30 条；全局最多 300 条，按时间淘汰最旧（等时按写入顺序）。
 * 输出保持原有相对顺序（同一 thread 内仍是记录顺序）。
 */
function pruneReported(entries: StoredReportedEntry[]): StoredReportedEntry[] {
  const perThread = new Map<string, number>();
  const keptRev: StoredReportedEntry[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const n = perThread.get(entry.threadId) ?? 0;
    if (n >= MAX_REPORTED_PER_THREAD) continue;
    perThread.set(entry.threadId, n + 1);
    keptRev.push(entry);
  }
  let kept = keptRev.reverse();
  if (kept.length > MAX_REPORTED_TOTAL) {
    const order = kept
      .map((entry, index) => ({ index, at: entry.at > 0 ? entry.at : 0 }))
      .sort((a, b) => a.at - b.at || a.index - b.index);
    const drop = new Set(order.slice(0, kept.length - MAX_REPORTED_TOTAL).map((o) => o.index));
    kept = kept.filter((_, index) => !drop.has(index));
  }
  return kept;
}

// ─────────────────────────────── 任务进度文件 ───────────────────────────────

function emptyProgressState(threadId: string): ProgressState {
  return { threadId: normalizeThreadId(threadId), done: [], manualNext: [], notes: [], history: [] };
}

function normalizeItemList(
  items: string[] | undefined,
  maxItems: number,
  maxChars: number,
  keep: "head" | "tail",
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items ?? []) {
    if (typeof raw !== "string") continue;
    const text = clipCodePoints(normalizeInline(raw), maxChars);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  if (out.length <= maxItems) return out;
  return keep === "tail" ? out.slice(-maxItems) : out.slice(0, maxItems);
}

function normalizeHistoryItem(input: ProgressHistoryItem): ProgressHistoryItem | undefined {
  const id = clipCodePoints(normalizeInline(input.id).replace(/\s+/g, "_"), MAX_PROGRESS_TASK_ID_CHARS);
  if (!id) return undefined;
  const goal = clipCodePoints(normalizeInline(input.goal), MAX_HISTORY_GOAL_CHARS);
  const status = clipCodePoints(normalizeInline(input.status), MAX_HISTORY_STATUS_CHARS) || "unknown";
  const result = clipCodePoints(normalizeInline(input.result ?? ""), MAX_HISTORY_RESULT_CHARS) || undefined;
  const updatedAt = validTimestamp(input.updatedAt);
  const modelTier = clipCodePoints(normalizeInline(input.modelTier ?? ""), MAX_PROGRESS_TIER_CHARS) || undefined;
  const originThreadId =
    clipCodePoints(normalizeInline(input.originThreadId ?? ""), MAX_PROGRESS_ORIGIN_CHARS) || undefined;
  const out: ProgressHistoryItem = { id, goal, status };
  if (result) out.result = result;
  if (updatedAt) out.updatedAt = updatedAt;
  if (modelTier) out.modelTier = modelTier;
  if (originThreadId) out.originThreadId = originThreadId;
  return out;
}

function normalizeProgressState(input: ProgressState): ProgressState {
  const state: ProgressState = {
    threadId: normalizeThreadId(input.threadId),
    done: normalizeItemList(input.done, MAX_DONE_ITEMS, MAX_DONE_CHARS, "tail"),
    manualNext: normalizeItemList(input.manualNext, MAX_NEXT_ITEMS, MAX_NEXT_CHARS, "head"),
    notes: normalizeItemList(input.notes, MAX_NOTES_ITEMS, MAX_NOTES_CHARS, "tail"),
    history: input.history
      .map(normalizeHistoryItem)
      .filter((item): item is ProgressHistoryItem => Boolean(item))
      .slice(-MAX_HISTORY_ITEMS),
  };
  const goal = clipCodePoints(normalizeInline(input.goal ?? ""), MAX_PROGRESS_GOAL_CHARS);
  if (goal) state.goal = goal;
  const status = clipCodePoints(normalizeInline(input.status ?? ""), MAX_PROGRESS_STATUS_CHARS);
  if (status) state.status = status;
  const taskId = clipCodePoints(normalizeInline(input.taskId ?? "").replace(/\s+/g, "_"), MAX_PROGRESS_TASK_ID_CHARS);
  if (taskId) state.taskId = taskId;
  const result = clipCodePoints(normalizeInline(input.result ?? ""), MAX_PROGRESS_RESULT_CHARS);
  if (result) state.result = result;
  const modelTier = clipCodePoints(normalizeInline(input.modelTier ?? ""), MAX_PROGRESS_TIER_CHARS);
  if (modelTier) state.modelTier = modelTier;
  const originThreadId = clipCodePoints(normalizeInline(input.originThreadId ?? ""), MAX_PROGRESS_ORIGIN_CHARS);
  if (originThreadId) state.originThreadId = originThreadId;
  const updatedAt = validTimestamp(input.updatedAt);
  if (updatedAt) state.updatedAt = updatedAt;
  return state;
}

function applyProgressMeta(state: ProgressState, rawKey: string, rawValue: string): boolean {
  const key = rawKey.replace(/\s+/g, "").toLowerCase();
  const value = normalizeInline(rawValue);
  switch (key) {
    case "更新时间": {
      const at = parseLocalTimestamp(value);
      if (at > 0) state.updatedAt = at;
      return true;
    }
    case "当前目标":
      if (value) state.goal = clipCodePoints(value, MAX_PROGRESS_GOAL_CHARS);
      return true;
    case "状态":
      if (value) state.status = clipCodePoints(value, MAX_PROGRESS_STATUS_CHARS);
      return true;
    case "任务id":
      if (value) state.taskId = clipCodePoints(value.replace(/\s+/g, "_"), MAX_PROGRESS_TASK_ID_CHARS);
      return true;
    case "模型档位":
      if (value) state.modelTier = clipCodePoints(value, MAX_PROGRESS_TIER_CHARS);
      return true;
    case "来源会话":
      if (value) state.originThreadId = clipCodePoints(value, MAX_PROGRESS_ORIGIN_CHARS);
      return true;
    case "结果摘要":
      if (value) state.result = clipCodePoints(value, MAX_PROGRESS_RESULT_CHARS);
      return true;
    case "自动下一步":
      // 自动下一步由状态实时推导，不采信文件里的旧值（避免手改状态后残留旧提示）
      return true;
    default:
      return false;
  }
}

function parseHistoryLine(body: string): ProgressHistoryItem | null {
  const m =
    /^(?:(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s*·\s*)?\[([^\[\]]{1,24})\]\s*([^\s·]+)\s*·\s*目标：(.*?)(?:\s*·\s*结果：([\s\S]*))?$/.exec(
      body.trim(),
    );
  if (!m) return null;
  const item: ProgressHistoryItem = { id: m[3], goal: m[4] ?? "", status: m[2] };
  const at = m[1] ? parseLocalTimestamp(m[1]) : 0;
  if (at > 0) item.updatedAt = at;
  if (m[5]) item.result = m[5];
  return item;
}

function parseProgressText(
  text: string,
  fallbackThreadId: string,
): { state: ProgressState; recognized: boolean } {
  const state = emptyProgressState(fallbackThreadId);
  let section: "meta" | "done" | "next" | "notes" | "history" | "other" = "meta";
  let recognized = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("<!--")) {
      recognized = true;
      continue;
    }
    if (line.startsWith(">")) continue;
    const title = /^#\s*任务进度\s*(.*)$/.exec(line);
    if (title) {
      recognized = true;
      const rest = title[1].trim().replace(/^[·・:：\-—]\s*/, "").trim();
      if (rest) state.threadId = normalizeThreadId(rest);
      section = "meta";
      continue;
    }
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const name = heading[1].replace(/\s+/g, "");
      if (name === "已完成") {
        section = "done";
        recognized = true;
      } else if (name === "下一步") {
        section = "next";
        recognized = true;
      } else if (name === "备注") {
        section = "notes";
        recognized = true;
      } else if (name === "历史任务") {
        section = "history";
        recognized = true;
      } else {
        section = "other";
      }
      continue;
    }
    if (line.startsWith("#")) continue;
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (!bullet) continue;
    const body = bullet[1].trim();
    if (!body) continue;
    switch (section) {
      case "meta": {
        // 元数据区：`- 键：值`（全角/半角冒号均可）；未知键忽略
        const idx = body.search(/[：:]/);
        if (idx > 0) {
          const key = body.slice(0, idx).trim();
          const value = body.slice(idx + 1).trim();
          if (applyProgressMeta(state, key, value)) recognized = true;
        }
        break;
      }
      case "done": {
        const item = clipCodePoints(normalizeInline(body), MAX_DONE_CHARS);
        if (item) {
          state.done.push(item);
          recognized = true;
        }
        break;
      }
      case "next": {
        const item = clipCodePoints(normalizeInline(body), MAX_NEXT_CHARS);
        if (item) {
          state.manualNext.push(item);
          recognized = true;
        }
        break;
      }
      case "notes": {
        const item = clipCodePoints(normalizeInline(body), MAX_NOTES_CHARS);
        if (item) {
          state.notes.push(item);
          recognized = true;
        }
        break;
      }
      case "history": {
        const item = parseHistoryLine(body);
        if (item) {
          state.history.push(item);
          recognized = true;
        }
        break;
      }
      default:
        break;
    }
  }
  return { state, recognized };
}

function serializeProgress(state: ProgressState): string {
  const lines: string[] = [
    `# 任务进度 · ${state.threadId}`,
    "",
    "<!-- 跨 Run 接续：自动记录任务状态/结果，与手动维护的已完成/下一步/备注合并；不放凭据。 -->",
    "",
    `- 更新时间：${state.updatedAt ? formatLocalTimestamp(state.updatedAt) : "未知"}`,
  ];
  if (state.goal) lines.push(`- 当前目标：${state.goal}`);
  if (state.status) lines.push(`- 状态：${state.status}`);
  if (state.taskId) lines.push(`- 任务 ID：${state.taskId}`);
  if (state.modelTier) lines.push(`- 模型档位：${state.modelTier}`);
  if (state.originThreadId) lines.push(`- 来源会话：${state.originThreadId}`);
  if (state.result) lines.push(`- 结果摘要：${state.result}`);
  const auto = autoNextForStatus(state.status);
  if (auto) lines.push(`- 自动下一步：${auto}`);
  const sections: [string, string[]][] = [
    ["已完成", state.done],
    ["下一步", state.manualNext],
    ["备注", state.notes],
  ];
  for (const [title, items] of sections) {
    if (items.length === 0) continue;
    lines.push("", `## ${title}`, ...items.map((item) => `- ${item}`));
  }
  if (state.history.length > 0) {
    lines.push("", "## 历史任务");
    for (const h of state.history) {
      const ts = h.updatedAt ? `${formatLocalTimestamp(h.updatedAt)} · ` : "";
      const res = h.result ? ` · 结果：${h.result}` : "";
      lines.push(`- ${ts}[${h.status}] ${h.id} · 目标：${h.goal || "（未命名）"}${res}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 生成进度文件内容并压到字节上限内（防提示词/磁盘无限膨胀）。
 * 裁剪策略：每次从当前字节占用最大的列表里丢一条（历史任务丢最旧、
 * 已完成/备注丢最旧、下一步丢末尾），让各列表均衡收缩而不是把某一个清空；
 * 元数据（目标/状态/结果摘要）最后才在极端兜底时截短。
 */
function fitProgressToByteLimit(input: ProgressState, limit = MAX_PROGRESS_BYTES): string {
  const state = normalizeProgressState(input);
  let text = serializeProgress(state);
  const textBytes = (value: string) => Buffer.byteLength(value, "utf8");
  const listBytes = (items: string[]) => items.reduce((sum, item) => sum + textBytes(item) + 4, 0);
  let guard = 0;
  while (Buffer.byteLength(text, "utf8") > limit && guard++ < 500) {
    const buckets: { kind: "history" | "done" | "notes" | "next"; size: number }[] = [
      {
        kind: "history",
        size: state.history.reduce(
          (sum, h) => sum + textBytes(h.goal) + textBytes(h.result ?? "") + 40,
          0,
        ),
      },
      { kind: "done", size: listBytes(state.done) },
      { kind: "notes", size: listBytes(state.notes) },
      { kind: "next", size: listBytes(state.manualNext) },
    ];
    let target = buckets[0];
    for (const bucket of buckets) if (bucket.size > target.size) target = bucket;
    if (target.size <= 0) break;
    if (target.kind === "history") state.history.shift();
    else if (target.kind === "done") state.done.shift();
    else if (target.kind === "notes") state.notes.shift();
    else state.manualNext.pop();
    text = serializeProgress(state);
  }
  if (Buffer.byteLength(text, "utf8") > limit) {
    for (const maxChars of [200, 120, 80, 40, 16]) {
      if (state.goal) state.goal = clipCodePoints(state.goal, maxChars);
      if (state.result) state.result = clipCodePoints(state.result, maxChars);
      text = serializeProgress(state);
      if (Buffer.byteLength(text, "utf8") <= limit) break;
    }
  }
  return text;
}

function toProgressView(state: ProgressState): ProgressView {
  const autoNext = autoNextForStatus(state.status);
  const view: ProgressView = {
    threadId: state.threadId,
    done: [...state.done],
    next: autoNext ? [autoNext, ...state.manualNext] : [...state.manualNext],
    manualNext: [...state.manualNext],
    notes: [...state.notes],
    history: state.history.map((h) => ({ ...h })),
  };
  if (state.goal) view.goal = state.goal;
  if (state.status) view.status = state.status;
  if (state.taskId) view.taskId = state.taskId;
  if (state.result) view.result = state.result;
  if (state.modelTier) view.modelTier = state.modelTier;
  if (state.originThreadId) view.originThreadId = state.originThreadId;
  if (autoNext) view.autoNext = autoNext;
  if (state.updatedAt) view.updatedAt = state.updatedAt;
  return view;
}

function hasProgressContent(view: ProgressView): boolean {
  return Boolean(
    view.goal ||
      view.status ||
      view.result ||
      view.updatedAt ||
      view.done.length > 0 ||
      view.next.length > 0 ||
      view.notes.length > 0 ||
      view.history.length > 0,
  );
}

// ─────────────────────────────── 上下文渲染 ───────────────────────────────

/** 按预算装填「标题 + 若干完整行」；放不下时只在句读边界截断并提示，尽量不切句子 */
function fitHeadingLines(
  heading: string,
  lines: string[],
  maxLen: number,
  truncateNote: string,
): string | undefined {
  if (maxLen < heading.length) return undefined;
  const out: string[] = [heading];
  let length = heading.length;
  let omitted = false;
  for (const line of lines) {
    if (length + 1 + line.length <= maxLen) {
      out.push(line);
      length += 1 + line.length;
    } else {
      const remaining = maxLen - length - 1;
      if (remaining >= 24) {
        const clipped = clipSentence(line, remaining);
        if (clipped) {
          out.push(clipped);
          length += 1 + clipped.length;
        }
      }
      omitted = true;
      break;
    }
  }
  if (out.length === 1) return undefined;
  if (omitted && length + 1 + truncateNote.length <= maxLen) out.push(truncateNote);
  return out.join("\n");
}

function progressContextLines(view: ProgressView): string[] {
  const lines: string[] = [];
  if (view.goal) lines.push(`- 当前目标：${view.goal}`);
  if (view.status) lines.push(`- 状态：${view.status}`);
  if (view.updatedAt) lines.push(`- 更新时间：${formatLocalTimestamp(view.updatedAt)}`);
  if (view.result) lines.push(`- 结果摘要：${view.result}`);
  for (const item of view.done) lines.push(`- 已完成：${item}`);
  for (const item of view.next) lines.push(`- 下一步：${item}`);
  for (const item of view.notes) lines.push(`- 备注：${item}`);
  for (const h of view.history.slice(-MAX_HISTORY_CONTEXT_ITEMS)) {
    lines.push(`- 历史任务（${h.status}）：${h.goal || "（未命名）"}${h.result ? `；结果：${h.result}` : ""}`);
  }
  return lines;
}

function renderProgressContext(view: ProgressView, maxLen: number): string | undefined {
  return fitHeadingLines(
    HEADING_PROGRESS,
    progressContextLines(view),
    maxLen,
    "- …（更多进度内容已按上下文预算省略）",
  );
}

function buildInstructionsContext(items: InstructionItem[], budget: number): string | undefined {
  if (items.length === 0) return undefined;
  if (HEADING_INSTRUCTIONS.length > budget) return undefined;
  const lines: string[] = [HEADING_INSTRUCTIONS];
  let length = HEADING_INSTRUCTIONS.length;
  let omitted = 0;
  for (let i = 0; i < items.length; i++) {
    // 指令是最高优先级：整条保留，绝不截断指令正文；放不下就停在这里并说明剩余条数
    const line = `- ${items[i].text}`;
    if (length + 1 + line.length <= budget) {
      lines.push(line);
      length += 1 + line.length;
    } else {
      omitted = items.length - i;
      break;
    }
  }
  if (omitted > 0) {
    const note = `- …另有 ${omitted} 条指令因上下文预算未展开，可用 run_memory 查看`;
    if (length + 1 + note.length <= budget) {
      lines.push(note);
      length += 1 + note.length;
    }
  }
  if (lines.length === 1) return undefined;
  return lines.join("\n");
}

function reportedPreviewLine(entry: ReportedEntry): string {
  const time = entry.at > 0 ? `${formatShortTimestamp(entry.at)} · ` : "";
  const kind = entry.kind ? `[${entry.kind}] ` : "";
  return `- ${time}${kind}${clipSentence(entry.text, REPORTED_PREVIEW_CHARS)}`;
}

/** 已报告段：从最新往旧挑，尽量塞进预算；输出仍按时间正序 */
function renderReportedContext(entries: ReportedEntry[], maxLen: number): string | undefined {
  if (entries.length === 0) return undefined;
  const fixedLen = HEADING_REPORTED.length + 1 + REPORTED_CONTEXT_INTRO.length;
  if (fixedLen + 1 + 24 > maxLen) return undefined;
  const previews = entries.map(reportedPreviewLine);
  const chosen: string[] = [];
  let length = fixedLen;
  let omitted = false;
  for (let i = previews.length - 1; i >= 0; i--) {
    const line = previews[i];
    if (length + 1 + line.length <= maxLen) {
      chosen.unshift(line);
      length += 1 + line.length;
    } else {
      const remaining = maxLen - length - 1;
      if (remaining >= 24) {
        const clipped = clipSentence(line, remaining);
        if (clipped) {
          chosen.unshift(clipped);
          length += 1 + clipped.length;
        }
      }
      omitted = true;
      break;
    }
  }
  if (chosen.length === 0) return undefined;
  const lines = [HEADING_REPORTED, REPORTED_CONTEXT_INTRO, ...chosen];
  if (omitted) {
    const note = "- …（更早的已报告条目已省略）";
    if (length + 1 + note.length <= maxLen) lines.push(note);
  }
  return lines.join("\n");
}

function buildIndexCandidates(args: {
  instructionCount: number;
  progress: ProgressSummary[];
  reported: ReportedEntry[];
}): string[] {
  const { instructionCount, progress, reported } = args;
  const groups = new Map<string, { count: number; latest: number }>();
  for (const entry of reported) {
    const g = groups.get(entry.threadId);
    if (g) {
      g.count++;
      if (entry.at > g.latest) g.latest = entry.at;
    } else {
      groups.set(entry.threadId, { count: 1, latest: entry.at > 0 ? entry.at : 0 });
    }
  }
  const reportedThreads = [...groups.entries()].sort(
    (a, b) => b[1].latest - a[1].latest || a[0].localeCompare(b[0]),
  );
  const counts = `- 用户指令 ${instructionCount} 条 · 任务进度 ${progress.length} 个会话 · 已报告 ${reportedThreads.length} 个会话/${reported.length} 条`;
  const full: string[] = [HEADING_INDEX, counts];
  for (const p of progress.slice(0, 5)) {
    const bits = [
      `- 进度 ${clipSentence(p.threadId, 32)}`,
      p.status ? clipSentence(p.status, 24) : "状态未知",
      p.updatedAt ? `更新 ${formatShortTimestamp(p.updatedAt)}` : undefined,
      p.goal ? `目标：${clipSentence(p.goal, 40)}` : undefined,
    ].filter((x): x is string => Boolean(x));
    full.push(bits.join(" · "));
  }
  if (progress.length > 5) full.push(`- …另有 ${progress.length - 5} 个会话进度`);
  if (reportedThreads.length > 0) {
    const parts = reportedThreads
      .slice(0, 3)
      .map(([threadId, g]) => `${clipSentence(threadId, 24)} ${g.count} 条`);
    full.push(
      `- 已报告：${parts.join("、")}${reportedThreads.length > 3 ? ` 等 ${reportedThreads.length} 个会话` : ""}`,
    );
  }
  const compact = [HEADING_INDEX, counts].join("\n");
  const minimal = `${HEADING_INDEX}指令 ${instructionCount} 条 · 进度 ${progress.length} 个会话 · 已报告 ${reported.length} 条`;
  return [...new Set([full.join("\n"), compact, minimal])];
}

// ─────────────────────────────── 存储类 ───────────────────────────────

export class RunMemoryStore {
  readonly rootDir: string;
  readonly instructionsPath: string;
  readonly reportedPath: string;
  readonly progressDir: string;
  readonly indexPath: string;
  /** 最近一次被吞掉的失败/损坏说明（供日志、工具输出与测试观测）；成功写入后清空 */
  lastError?: string;
  /** 最近一次坏文件备份的实际路径（已有 `.corrupt` 时会带时间戳后缀） */
  lastBackupPath?: string;

  private readonly clock: () => number;
  private readonly contextBudgetChars: number;
  /** 最近一次读取判定为损坏、等待下次写入前备份的文件；每次读盘都会刷新 */
  private readonly corruptFiles = new Set<string>();

  constructor(rootDir: string, opts: RunMemoryOptions = {}) {
    this.rootDir = path.resolve(rootDir);
    this.instructionsPath = path.join(this.rootDir, "instructions.md");
    this.reportedPath = path.join(this.rootDir, "reported.md");
    this.progressDir = path.join(this.rootDir, "progress");
    this.indexPath = path.join(this.rootDir, "index.md");
    this.clock = opts.now ?? (() => Date.now());
    this.contextBudgetChars = resolveContextBudget(opts.contextBudgetChars, RUN_MEMORY_CONTEXT_BUDGET);
  }

  // ============================ 指令 ============================

  /** 列出全部用户长期指令（按文件顺序）；文件损坏/不可读时返回 []，不抛错 */
  listInstructions(): InstructionItem[] {
    try {
      return this.readInstructionsState().items.map((item) => ({ ...item }));
    } catch (err) {
      this.lastError = `读取用户指令失败：${this.sanitizeError(err)}`;
      return [];
    }
  }

  /**
   * 追加一条用户长期指令。
   * - 先 trim 并折叠空白，剥掉误输入的前导列表符号；空文本拒绝；
   * - 单条最多 500 字符（按码点计），最多 50 条；
   * - 完全重复（规范化后文本相同）不重复写入，返回已有 id 且 ok=true；
   * - 写盘失败返回 ok=false + reason（不抛错）。
   */
  addInstruction(text: string, source?: string): AddInstructionResult {
    void source; // 预留来源标记；当前文件格式不记录，保持人类可读
    try {
      if (typeof text !== "string") return { ok: false, reason: "指令内容必须是字符串" };
      const normalized = normalizeInstructionText(text);
      if (!normalized) return { ok: false, reason: "指令内容为空" };
      if (countCodePoints(normalized) > MAX_INSTRUCTION_CHARS) {
        return { ok: false, reason: `单条指令最多 ${MAX_INSTRUCTION_CHARS} 字符` };
      }
      const { items } = this.readInstructionsState();
      const duplicate = items.find((item) => item.text === normalized);
      if (duplicate) return { ok: true, id: duplicate.id, reason: "已存在相同指令，未重复添加" };
      if (items.length >= MAX_INSTRUCTIONS) {
        return { ok: false, reason: `最多保存 ${MAX_INSTRUCTIONS} 条指令，请先删除旧指令` };
      }
      const id = nextInstructionId(items);
      const next = [...items, { id, text: normalized }];
      this.writeAtomic(this.instructionsPath, serializeInstructions(next));
      this.lastError = undefined;
      this.rebuildIndex();
      return { ok: true, id };
    } catch (err) {
      const reason = `写入用户指令失败：${this.sanitizeError(err)}`;
      this.lastError = reason;
      return { ok: false, reason };
    }
  }

  /**
   * 删除指令：支持 id（ins_x）、规范化后的完整文本、或 1 起始的序号。
   * 匹配顺序：id → 文本 → 序号；未找到或写盘失败返回 false（不抛错）。
   */
  removeInstruction(idOrTextOrIndex: string): boolean {
    try {
      if (typeof idOrTextOrIndex !== "string") return false;
      const raw = idOrTextOrIndex.trim();
      if (!raw) return false;
      const { items } = this.readInstructionsState();
      if (items.length === 0) return false;
      let index = items.findIndex((item) => item.id === raw);
      if (index < 0) {
        const normalized = normalizeInstructionText(raw);
        if (normalized) index = items.findIndex((item) => item.text === normalized);
      }
      if (index < 0 && /^\d+$/.test(raw)) {
        const n = Number(raw);
        if (n >= 1 && n <= items.length) index = n - 1;
      }
      if (index < 0) return false;
      const next = items.filter((_, i) => i !== index);
      this.writeAtomic(this.instructionsPath, serializeInstructions(next));
      this.lastError = undefined;
      this.rebuildIndex();
      return true;
    } catch (err) {
      this.lastError = `删除用户指令失败：${this.sanitizeError(err)}`;
      return false;
    }
  }

  // ============================ 已报告清单 ============================

  /**
   * 记录一条已告诉用户的内容摘要。
   * - 空白折叠并 trim，单条上限 200 字符（超出按码点截断），空文本忽略；
   * - 与同一 thread 的上一条完全相同（规范化后）则跳过，不重复写盘；
   * - 每 thread 保留最近 30 条，全局最多 300 条（淘汰最旧）；
   * - 写盘/解析失败被吞掉并记入 lastError，绝不抛错拖垮 Run。
   */
  recordReported(threadId: string, text: string, meta: ReportedMeta = {}): void {
    try {
      const thread = normalizeThreadId(threadId);
      const normalized = normalizeInline(text);
      if (!normalized) return;
      const clipped = clipCodePoints(normalized, MAX_REPORTED_CHARS);
      const at = validTimestamp(meta.at) ?? this.clock();
      const kind = normalizeKind(meta.kind);
      const { entries } = this.readReportedState();
      // 与同 thread 上一条（按记录顺序的最后一条）完全相同：跳过
      let lastIndex = -1;
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].threadId === thread) {
          lastIndex = i;
          break;
        }
      }
      if (lastIndex >= 0 && entries[lastIndex].text === clipped) return;
      const next = pruneReported([...entries, { threadId: thread, text: clipped, at, ...(kind ? { kind } : {}) }]);
      this.writeAtomic(this.reportedPath, serializeReported(next));
      this.lastError = undefined;
      this.rebuildIndex();
    } catch (err) {
      this.lastError = `写入已报告清单失败：${this.sanitizeError(err)}`;
    }
  }

  /**
   * 列已报告条目（按时间升序，等时保持记录顺序）。
   * - `threadId` 省略：跨 thread 全部；提供：只看该 thread；
   * - `limit` 省略：全部；提供正整数 N：只取最近 N 条（仍是升序返回，方便直接渲染）。
   */
  listReported(threadId?: string, limit?: number): ReportedEntry[] {
    try {
      const { entries } = this.readReportedState();
      const filter = threadId === undefined ? undefined : normalizeThreadId(threadId);
      const indexed = entries
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => !filter || entry.threadId === filter)
        .sort((a, b) => a.entry.at - b.entry.at || a.index - b.index);
      const mapped: ReportedEntry[] = indexed.map(({ entry }) => {
        const out: ReportedEntry = { text: entry.text, at: entry.at, threadId: entry.threadId };
        if (entry.kind) out.kind = entry.kind;
        return out;
      });
      if (limit !== undefined && Number.isFinite(limit)) {
        const n = Math.max(0, Math.floor(limit));
        return n === 0 ? [] : mapped.slice(-n);
      }
      return mapped;
    } catch (err) {
      this.lastError = `读取已报告清单失败：${this.sanitizeError(err)}`;
      return [];
    }
  }

  // ============================ 任务进度 ============================

  /** threadId 对应的进度文件绝对路径；文件名经过清洗/哈希，并二次校验不越出 progress/ */
  progressFilePath(threadId: string): string {
    const dir = path.resolve(this.progressDir);
    const abs = path.resolve(dir, progressFileName(threadId));
    if (path.dirname(abs) !== dir) throw new Error("非法 threadId：进度文件路径越出 progress 目录");
    return abs;
  }

  /**
   * 自动记录任务状态/目标/结果摘要，合并进该 thread 的进度。
   * 合并规则：
   *  - 同一个 task id 重复调用是幂等更新：不新增历史、不重复条目；goal/result 只在提供时更新；
   *  - 新 task id：旧「当前任务」快照移入历史（最多 5 条），新任务成为当前任务；
   *  - done/failed 仍保留为当前任务（带结果摘要），直到下一个任务到来才移入历史；
   *  - 手动维护的已完成 / 下一步 / 备注（updateProgress）永远不被自动记录覆盖；
   *  - 自动下一步由 status 推导（running/queued/blocked/failed），展示时排在手写下一步之前；
   *  - 写盘失败被吞掉并记入 lastError，不抛错。
   */
  recordTask(task: ProgressTaskInput): void {
    try {
      if (!task || typeof task !== "object") return;
      const now = this.clock();
      const threadId = normalizeThreadId(task.threadId);
      const rawId = normalizeInline(task.id).replace(/\s+/g, "_");
      const id = clipCodePoints(rawId, MAX_PROGRESS_TASK_ID_CHARS) || `task_${now.toString(36)}`;
      const status = clipCodePoints(normalizeInline(task.status), MAX_PROGRESS_STATUS_CHARS) || "unknown";
      const goal = clipCodePoints(normalizeInline(task.goal), MAX_PROGRESS_GOAL_CHARS);
      const result =
        task.result === undefined
          ? undefined
          : clipCodePoints(normalizeInline(task.result), MAX_PROGRESS_RESULT_CHARS);
      const updatedAt = validTimestamp(task.updatedAt) ?? now;
      const modelTier = clipCodePoints(normalizeInline(task.modelTier), MAX_PROGRESS_TIER_CHARS) || undefined;
      const originThreadId =
        clipCodePoints(normalizeInline(task.originThreadId), MAX_PROGRESS_ORIGIN_CHARS) || undefined;

      const state = this.readProgressState(threadId);
      if (!state.taskId) {
        // 首次记录：直接成为当前任务
        state.taskId = id;
        if (goal) state.goal = goal;
        state.status = status;
        if (result) state.result = result;
        if (modelTier) state.modelTier = modelTier;
        if (originThreadId) state.originThreadId = originThreadId;
        state.updatedAt = updatedAt;
      } else if (state.taskId === id) {
        // 同一任务状态推进：幂等合并，不清空手动字段
        if (goal) state.goal = goal;
        state.status = status;
        if (result !== undefined) {
          if (result) state.result = result;
          else delete state.result;
        }
        if (modelTier) state.modelTier = modelTier;
        if (originThreadId) state.originThreadId = originThreadId;
        state.updatedAt = updatedAt;
      } else {
        // 新任务：旧当前任务快照进历史（同 id 去重防重试/回退造成重复）
        const previous: ProgressHistoryItem = {
          id: state.taskId,
          goal: state.goal ?? "",
          status: state.status ?? "unknown",
        };
        if (state.result) previous.result = state.result;
        if (state.updatedAt) previous.updatedAt = state.updatedAt;
        if (state.modelTier) previous.modelTier = state.modelTier;
        if (state.originThreadId) previous.originThreadId = state.originThreadId;
        state.history = [...state.history.filter((h) => h.id !== previous.id && h.id !== id), previous].slice(
          -MAX_HISTORY_ITEMS,
        );
        state.taskId = id;
        state.goal = goal || undefined;
        state.status = status;
        if (result) state.result = result;
        else delete state.result;
        if (modelTier) state.modelTier = modelTier;
        else delete state.modelTier;
        if (originThreadId) state.originThreadId = originThreadId;
        else delete state.originThreadId;
        state.updatedAt = updatedAt;
      }

      const content = fitProgressToByteLimit(normalizeProgressState(state), MAX_PROGRESS_BYTES);
      this.writeAtomic(this.progressFilePath(threadId), content);
      this.lastError = undefined;
      this.rebuildIndex();
    } catch (err) {
      this.lastError = `写入任务进度失败：${this.sanitizeError(err)}`;
    }
  }

  /**
   * 手动更新会话进度。仅覆盖 patch 中显式给出的字段：
   *  - goal / status / summary 设置对应元数据（summary 写「结果摘要」，与 recordTask.result 同字段）；
   *  - done / next / notes 是替换语义（传 [] 可清空）；省略则保持原值；
   *  - next 只维护手写下一步，不会干掉基于 status 推导的自动下一步；
   *  - 自动记录的 recordTask 不会反向覆盖这些手动字段；
   *  - 每次写入都会做条数/长度/字节上限裁剪并刷新 index；失败记入 lastError，不抛错。
   */
  updateProgress(threadId: string, patch: ProgressPatch): void {
    try {
      if (!patch || typeof patch !== "object") return;
      const thread = normalizeThreadId(threadId);
      const state = this.readProgressState(thread);
      if (patch.goal !== undefined) {
        const goal = clipCodePoints(normalizeInline(patch.goal), MAX_PROGRESS_GOAL_CHARS);
        if (goal) state.goal = goal;
        else delete state.goal;
      }
      if (patch.status !== undefined) {
        const status = clipCodePoints(normalizeInline(patch.status), MAX_PROGRESS_STATUS_CHARS);
        if (status) state.status = status;
        else delete state.status;
      }
      if (patch.summary !== undefined) {
        const result = clipCodePoints(normalizeInline(patch.summary), MAX_PROGRESS_RESULT_CHARS);
        if (result) state.result = result;
        else delete state.result;
      }
      if (patch.done !== undefined) {
        state.done = normalizeItemList(patch.done, MAX_DONE_ITEMS, MAX_DONE_CHARS, "tail");
      }
      if (patch.next !== undefined) {
        state.manualNext = normalizeItemList(patch.next, MAX_NEXT_ITEMS, MAX_NEXT_CHARS, "head");
      }
      if (patch.notes !== undefined) {
        state.notes = normalizeItemList(patch.notes, MAX_NOTES_ITEMS, MAX_NOTES_CHARS, "tail");
      }
      state.updatedAt = this.clock();
      const content = fitProgressToByteLimit(normalizeProgressState(state), MAX_PROGRESS_BYTES);
      this.writeAtomic(this.progressFilePath(thread), content);
      this.lastError = undefined;
      this.rebuildIndex();
    } catch (err) {
      this.lastError = `写入任务进度失败：${this.sanitizeError(err)}`;
    }
  }

  /** 读取某 thread 的结构化进度；文件缺失/损坏/不可读返回 undefined（不抛错） */
  getProgress(threadId: string): ProgressView | undefined {
    try {
      const thread = normalizeThreadId(threadId);
      const file = this.progressFilePath(thread);
      const r = this.readText(file);
      if (r.missing || r.corrupt) return undefined;
      const parsed = parseProgressText(r.text, thread);
      if (!parsed.recognized && r.text.trim()) {
        this.markCorrupt(
          file,
          `任务进度文件 ${path.basename(file)} 结构无法识别，已忽略该段（下次写入前会备份为 .corrupt）`,
        );
        return undefined;
      }
      const state = normalizeProgressState(parsed.state);
      // 以请求的 thread 为准（路径映射确定；手改标题不会把内容串到别的会话）
      state.threadId = thread;
      return toProgressView(state);
    } catch (err) {
      this.lastError = `读取任务进度失败：${this.sanitizeError(err)}`;
      return undefined;
    }
  }

  /**
   * 列出所有有实质内容的 thread 进度摘要（更新时间倒序），供索引/观测/工具使用。
   * 跳过损坏、空文件与备份文件；读取失败降级为空/跳过，不抛错。
   */
  listProgress(): ProgressSummary[] {
    try {
      let names: string[];
      try {
        names = fs.readdirSync(this.progressDir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
        throw err;
      }
      const out: ProgressSummary[] = [];
      for (const name of names) {
        if (!name.endsWith(".md")) continue;
        const file = path.join(this.progressDir, name);
        try {
          const r = this.readText(file);
          if (r.missing || r.corrupt) continue;
          const parsed = parseProgressText(r.text, name.slice(0, -3));
          if (!parsed.recognized && r.text.trim()) {
            this.markCorrupt(
              file,
              `任务进度文件 ${path.basename(file)} 结构无法识别，已忽略该段（下次写入前会备份为 .corrupt）`,
            );
            continue;
          }
          const view = toProgressView(normalizeProgressState(parsed.state));
          if (!hasProgressContent(view)) continue;
          const summary: ProgressSummary = { threadId: view.threadId };
          if (view.goal) summary.goal = view.goal;
          if (view.status) summary.status = view.status;
          if (view.updatedAt) summary.updatedAt = view.updatedAt;
          if (view.next.length > 0) summary.next = [...view.next];
          out.push(summary);
        } catch (err) {
          this.lastError = `读取任务进度失败：${this.sanitizeError(err)}`;
          continue;
        }
      }
      out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.threadId.localeCompare(b.threadId));
      return out;
    } catch (err) {
      this.lastError = `读取任务进度目录失败：${this.sanitizeError(err)}`;
      return [];
    }
  }

  // ============================ 索引与上下文 ============================

  /**
   * 重写 index.md 概览：指令数、已报告线程/条数、各 thread 进度文件与当前目标/状态/更新时间。
   * 只放索引，不重复正文（备注/已完成等正文只在 progress/<thread>.md）。
   * 任何读取/写入失败被吞掉并记入 lastError，不抛错。
   */
  rebuildIndex(): void {
    try {
      const instructions = this.listInstructions();
      const reported = this.listReported();
      const progress = this.listProgress();
      const lines: string[] = [
        "# 跨 Run 记忆索引",
        "",
        "> 自动生成的概览，不重复正文；正文见 instructions.md、reported.md 与 progress/。",
        "",
        `- 更新时间：${formatLocalTimestamp(this.clock())}`,
        "",
        "## 用户指令",
        `- 共 ${instructions.length} 条 · 见 instructions.md`,
        "",
        "## 任务进度",
        `- 共 ${progress.length} 个会话 · 见 progress/`,
      ];
      const shownProgress = progress.slice(0, INDEX_MAX_PROGRESS_THREADS);
      for (const p of shownProgress) {
        const bits = [
          clipSentence(p.threadId, 40),
          p.status ? clipSentence(p.status, 24) : "状态未知",
          p.updatedAt ? `更新 ${formatLocalTimestamp(p.updatedAt)}` : undefined,
          p.goal ? `目标：${clipCodePoints(p.goal, 60)}` : undefined,
          p.next?.[0] ? `下一步：${clipCodePoints(p.next[0], 40)}` : undefined,
        ].filter((x): x is string => Boolean(x));
        lines.push(`- ${bits.join(" · ")}`);
      }
      if (shownProgress.length === 0) lines.push("- （暂无进度记录）");
      if (progress.length > shownProgress.length) {
        lines.push(`- …另有 ${progress.length - shownProgress.length} 个会话未列出`);
      }
      lines.push("", "## 已报告清单");
      const groups = new Map<string, { count: number; latest: number }>();
      for (const entry of reported) {
        const g = groups.get(entry.threadId);
        if (g) {
          g.count++;
          if (entry.at > g.latest) g.latest = entry.at;
        } else {
          groups.set(entry.threadId, { count: 1, latest: entry.at > 0 ? entry.at : 0 });
        }
      }
      const sortedGroups = [...groups.entries()].sort(
        (a, b) => b[1].latest - a[1].latest || a[0].localeCompare(b[0]),
      );
      lines.push(`- 共 ${sortedGroups.length} 个会话 / ${reported.length} 条 · 见 reported.md`);
      for (const [threadId, g] of sortedGroups.slice(0, INDEX_MAX_REPORTED_THREADS)) {
        lines.push(
          `- ${clipSentence(threadId, 40)}：${g.count} 条${g.latest ? ` · 最近 ${formatLocalTimestamp(g.latest)}` : ""}`,
        );
      }
      if (sortedGroups.length > INDEX_MAX_REPORTED_THREADS) {
        lines.push(`- …另有 ${sortedGroups.length - INDEX_MAX_REPORTED_THREADS} 个会话未列出`);
      }
      this.writeAtomic(this.indexPath, `${lines.join("\n")}\n`);
    } catch (err) {
      this.lastError = `写入跨 Run 记忆索引失败：${this.sanitizeError(err)}`;
    }
  }

  /**
   * 构建每轮注入 notes 的若干段文本，顺序固定：
   *  1) 【用户指令 · 每次运行必须遵守】全部指令（上限内完整；超预算时整条保留、绝不切句子）
   *  2) 【跨 Run 索引】精简摘要（指令数、最近进度 thread、已报告统计；空间不足时压缩或省略）
   *  3) 【当前会话任务进度】当前 threadId 的进度 excerpt（无内容/未传 threadId 则省略）
   *  4) 【已报告清单 · 避免重复告知】当前 thread 最近 8 条（每条预览 ≤120 字；无则省略）
   * 总长度（含标题与换行）严格 ≤ budgetChars。任何读取/解析异常都降级为剩余内容或 []，绝不抛出。
   * 预算优先级：指令 > 当前进度/已报告（进度最多占剩余预算的 55%，给已报告留位）> 索引；
   * 索引最后用剩余预算，放不下时从完整版压缩到计数行，再放不下就省略。
   */
  buildContext(threadId?: string, opts: BuildContextOptions = {}): string[] {
    const budget = resolveContextBudget(opts?.budgetChars, this.contextBudgetChars);
    try {
      const thread =
        typeof threadId === "string" && threadId.trim() ? normalizeThreadId(threadId) : undefined;
      const instructions = this.safeList(() => this.listInstructions());
      const progressList = this.safeList(() => this.listProgress());
      const reportedAll = this.safeList(() => this.listReported());
      let progressView: ProgressView | undefined;
      if (thread) {
        try {
          const view = this.getProgress(thread);
          if (view && hasProgressContent(view)) progressView = view;
        } catch (err) {
          this.lastError = `读取任务进度失败：${this.sanitizeError(err)}`;
        }
      }
      const recentReported = thread
        ? this.safeList(() => this.listReported(thread, REPORTED_CONTEXT_ITEMS))
        : [];

      if (
        instructions.length === 0 &&
        progressList.length === 0 &&
        reportedAll.length === 0 &&
        !progressView &&
        recentReported.length === 0
      ) {
        return [];
      }

      let total = 0;
      let count = 0;
      const add = (segment: string | undefined): boolean => {
        if (!segment) return false;
        const extra = (count > 0 ? 1 : 0) + segment.length;
        if (total + extra > budget) return false;
        total += extra;
        count++;
        return true;
      };

      // 1) 指令：最高优先级，先吃预算（但只整条纳入）
      const instructionsSeg = buildInstructionsContext(instructions, budget);
      const hasInstructions = add(instructionsSeg);

      // 2) 当前进度：与已报告同属第二优先级；有已报告时最多占剩余的 55%，避免把它挤没
      let progressSeg: string | undefined;
      if (progressView) {
        const avail = budget - total - (count > 0 ? 1 : 0);
        if (avail > 0) {
          const cap =
            recentReported.length > 0
              ? Math.min(avail, Math.max(120, Math.floor(avail * PROGRESS_BUDGET_SHARE)))
              : avail;
          progressSeg = renderProgressContext(progressView, cap);
          add(progressSeg);
        }
      }

      // 3) 已报告：当前 thread 最近条目，按剩余预算从新到旧保留
      let reportedSeg: string | undefined;
      if (recentReported.length > 0) {
        const avail = budget - total - (count > 0 ? 1 : 0);
        if (avail > 0) {
          reportedSeg = renderReportedContext(recentReported, avail);
          add(reportedSeg);
        }
      }

      // 4) 索引：最低优先级，用剩余预算选最完整的候选；放不下就省略
      let indexSeg: string | undefined;
      if (instructions.length > 0 || progressList.length > 0 || reportedAll.length > 0) {
        const avail = budget - total - (count > 0 ? 1 : 0);
        if (avail > 0) {
          const candidates = buildIndexCandidates({
            instructionCount: instructions.length,
            progress: progressList,
            reported: reportedAll,
          });
          indexSeg = candidates.find((candidate) => candidate.length <= avail);
          add(indexSeg);
        }
      }

      const segments = [
        hasInstructions ? instructionsSeg : undefined,
        indexSeg,
        progressSeg,
        reportedSeg,
      ].filter((s): s is string => Boolean(s));

      // 预算兜底校验（按上面的记账应恒成立；万一失配则宁可返回空，也不给模型超预算上下文）
      const joinedLength =
        segments.reduce((sum, s) => sum + s.length, 0) + Math.max(0, segments.length - 1);
      if (joinedLength > budget) {
        this.lastError = "构建跨 Run 记忆上下文失败：超出预算校验";
        return [];
      }
      return segments;
    } catch (err) {
      this.lastError = `构建跨 Run 记忆上下文失败：${this.sanitizeError(err)}`;
      return [];
    }
  }

  // ============================ 读盘 / 落盘内部实现 ============================

  private readInstructionsState(): { items: InstructionItem[] } {
    const r = this.readText(this.instructionsPath);
    if (r.missing || r.corrupt) return { items: [] };
    try {
      const parsed = parseInstructionsText(r.text);
      if (!parsed.recognized && r.text.trim()) {
        this.markCorrupt(
          this.instructionsPath,
          `用户指令文件 ${path.basename(this.instructionsPath)} 结构无法识别，已忽略该段（下次写入前会备份为 .corrupt）`,
        );
        return { items: [] };
      }
      return { items: parsed.items };
    } catch (err) {
      this.markCorrupt(this.instructionsPath, `解析用户指令文件失败，已忽略该段：${this.sanitizeError(err)}`);
      return { items: [] };
    }
  }

  private readReportedState(): { entries: StoredReportedEntry[] } {
    const r = this.readText(this.reportedPath);
    if (r.missing || r.corrupt) return { entries: [] };
    try {
      const parsed = parseReportedText(r.text);
      if (!parsed.recognized && r.text.trim()) {
        this.markCorrupt(
          this.reportedPath,
          `已报告清单 ${path.basename(this.reportedPath)} 结构无法识别，已忽略该段（下次写入前会备份为 .corrupt）`,
        );
        return { entries: [] };
      }
      return { entries: parsed.entries };
    } catch (err) {
      this.markCorrupt(this.reportedPath, `解析已报告清单失败，已忽略该段：${this.sanitizeError(err)}`);
      return { entries: [] };
    }
  }

  private readProgressState(threadId: string): ProgressState {
    const thread = normalizeThreadId(threadId);
    const file = this.progressFilePath(thread);
    const r = this.readText(file);
    if (r.missing || r.corrupt) return emptyProgressState(thread);
    try {
      const parsed = parseProgressText(r.text, thread);
      if (!parsed.recognized && r.text.trim()) {
        this.markCorrupt(
          file,
          `任务进度文件 ${path.basename(file)} 结构无法识别，已忽略该段（下次写入前会备份为 .corrupt）`,
        );
        return emptyProgressState(thread);
      }
      const state = normalizeProgressState(parsed.state);
      // 文件内容以请求的 thread 为准（文件名映射确定），确保写回标题与请求一致
      state.threadId = thread;
      return state;
    } catch (err) {
      this.markCorrupt(file, `解析任务进度失败，已忽略该段：${this.sanitizeError(err)}`);
      return emptyProgressState(thread);
    }
  }

  private markCorrupt(filePath: string, message: string): void {
    this.corruptFiles.add(filePath);
    this.lastError = message;
  }

  /**
   * 读取 UTF-8 Markdown 文本：ENOENT → 空；非法 UTF-8/含 NUL/读失败 → 标记损坏并按空处理。
   * 每次读盘都会刷新 corruptFiles：文件被修好/删掉后，下一次写入不会误备份有效内容。
   */
  private readText(filePath: string): { text: string; missing: boolean; corrupt: boolean } {
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.corruptFiles.delete(filePath);
        return { text: "", missing: true, corrupt: false };
      }
      this.markCorrupt(
        filePath,
        `读取跨 Run 记忆文件 ${path.basename(filePath)} 失败，已忽略该段：${this.sanitizeError(err)}`,
      );
      return { text: "", missing: false, corrupt: true };
    }
    let text: string;
    try {
      text = utf8Decoder.decode(buffer);
    } catch {
      this.markCorrupt(
        filePath,
        `跨 Run 记忆文件 ${path.basename(filePath)} 不是合法 UTF-8，已忽略该段（下次写入前会备份为 .corrupt）`,
      );
      return { text: "", missing: false, corrupt: true };
    }
    if (text.includes("\u0000")) {
      this.markCorrupt(
        filePath,
        `跨 Run 记忆文件 ${path.basename(filePath)} 含二进制内容，已忽略该段（下次写入前会备份为 .corrupt）`,
      );
      return { text: "", missing: false, corrupt: true };
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    this.corruptFiles.delete(filePath);
    return { text, missing: false, corrupt: false };
  }

  /**
   * 坏文件先改名备份再写新文件（与 event-inbox/outbox 一致）：
   * 已存在 `.corrupt` 时不覆盖旧备份，改用带时间戳后缀的新备份；备份失败则抛错、放弃写入。
   */
  private backupCorruptIfNeeded(filePath: string): void {
    if (!this.corruptFiles.has(filePath)) return;
    let backup = `${filePath}.corrupt`;
    if (fs.existsSync(backup)) {
      const stamp = this.clock();
      backup = `${filePath}.corrupt.${stamp}`;
      let n = 1;
      while (fs.existsSync(backup)) backup = `${filePath}.corrupt.${stamp}.${n++}`;
    }
    fs.renameSync(filePath, backup);
    this.corruptFiles.delete(filePath);
    this.lastBackupPath = backup;
  }

  /** 原子落盘：同目录唯一 tmp（0600、wx）→ fsync → chmod → rename → 0600；失败清理 tmp、不动原文件 */
  private writeAtomic(filePath: string, content: string): void {
    // 损坏文件在下一次写入前先备份（失败则放弃本次写入，绝不让新内容覆盖原始坏文件）
    this.backupCorruptIfNeeded(filePath);
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(tmp, "wx", 0o600);
      fs.writeFileSync(fd, content, "utf8");
      try {
        fs.fsyncSync(fd);
      } catch {
        // 某些文件系统不支持 fsync；写入本身已完成，不阻断 rename
      }
      fs.closeSync(fd);
      fd = undefined;
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        // 非 POSIX 文件系统：权限尽量 0600，失败不阻断落盘
      }
      fs.renameSync(tmp, filePath);
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // 非 POSIX 文件系统
      }
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // 忽略清理失败
        }
      }
      try {
        fs.unlinkSync(tmp);
      } catch {
        // tmp 可能根本没创建；原文件保持原样
      }
      throw err;
    }
  }

  /** 错误信息脱敏：把本机存储根路径换成占位符，避免工具输出/日志泄露用户目录 */
  private sanitizeError(err: unknown): string {
    const message = errorMessage(err);
    return this.rootDir ? message.split(this.rootDir).join("<run-memory>") : message;
  }

  private safeList<T>(fn: () => T[]): T[] {
    try {
      const value = fn();
      return Array.isArray(value) ? value : [];
    } catch (err) {
      this.lastError = `读取跨 Run 记忆失败：${this.sanitizeError(err)}`;
      return [];
    }
  }
}

function resolveContextBudget(value: number | undefined, fallback: number): number {
  const raw = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(MIN_CONTEXT_BUDGET, Math.min(MAX_CONTEXT_BUDGET, raw));
}

// ─────────────────────────────── run_memory 工具 ───────────────────────────────

function boundedToolOutput(text: string, max = TOOL_OUTPUT_MAX_CHARS): string {
  if (text.length <= max) return text;
  const marker = "\n…（输出超过上限，已截断）";
  const room = Math.max(0, max - marker.length);
  return clipSentence(text, room) + marker;
}

function resolveLimit(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, n));
}

function renderProgressPlain(view: ProgressView): string {
  const lines: string[] = [`会话：${view.threadId}`];
  if (view.updatedAt) lines.push(`更新时间：${formatLocalTimestamp(view.updatedAt)}`);
  if (view.goal) lines.push(`当前目标：${view.goal}`);
  if (view.status) lines.push(`状态：${view.status}`);
  if (view.taskId) lines.push(`任务 ID：${view.taskId}`);
  if (view.modelTier) lines.push(`模型档位：${view.modelTier}`);
  if (view.originThreadId) lines.push(`来源会话：${view.originThreadId}`);
  if (view.result) lines.push(`结果摘要：${view.result}`);
  if (view.done.length > 0) lines.push("已完成：", ...view.done.map((item) => `- ${item}`));
  if (view.next.length > 0) lines.push("下一步：", ...view.next.map((item) => `- ${item}`));
  if (view.notes.length > 0) lines.push("备注：", ...view.notes.map((item) => `- ${item}`));
  if (view.history.length > 0) {
    lines.push("历史任务：");
    for (const h of view.history) {
      lines.push(
        `- [${h.status}] ${h.id} · 目标：${h.goal || "（未命名）"}${h.result ? ` · 结果：${h.result}` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

const RUN_MEMORY_ACTIONS = [
  "instructions_list",
  "instruction_add",
  "instruction_remove",
  "progress_get",
  "progress_update",
  "reported_list",
  "reported_add",
] as const;

async function executeRunMemory(
  store: RunMemoryStore,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<string> {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (!action) {
    return boundedToolOutput(`错误：缺少 action，必须是以下之一：${RUN_MEMORY_ACTIONS.join(" / ")}`);
  }
  if (!(RUN_MEMORY_ACTIONS as readonly string[]).includes(action)) {
    return boundedToolOutput(`错误：未知 action「${clipSentence(action, 40)}」，必须是以下之一：${RUN_MEMORY_ACTIONS.join(" / ")}`);
  }
  // threadId 只取当前运行上下文，不信任模型传入的任意 threadId（schema 也不暴露该参数）
  const threadId = normalizeThreadId(ctx.threadId);

  switch (action) {
    case "instructions_list": {
      const items = store.listInstructions();
      if (items.length === 0) {
        return boundedToolOutput("当前没有长期用户指令（instructions.md 为空；仅当用户明确要求长期遵守时用 instruction_add 添加）");
      }
      const limit = resolveLimit(args.limit, MAX_INSTRUCTIONS, 1, MAX_INSTRUCTIONS);
      const shown = items.slice(0, limit);
      const lines = [`用户长期指令（每次 Run 必须遵守，共 ${items.length} 条）：`];
      for (const item of shown) lines.push(`- [${item.id}] ${item.text}`);
      if (items.length > shown.length) lines.push(`…另有 ${items.length - shown.length} 条未列出，可调大 limit`);
      return boundedToolOutput(lines.join("\n"));
    }
    case "instruction_add": {
      const raw = typeof args.text === "string" ? args.text : "";
      if (!normalizeInstructionText(raw)) {
        return "错误：instruction_add 需要非空的 text（用户明确要求长期遵守的指令）";
      }
      const res = store.addInstruction(raw, "run_memory");
      if (!res.ok) return boundedToolOutput(`添加用户指令失败：${res.reason ?? "未知原因"}`);
      const normalized = normalizeInstructionText(raw);
      if (res.reason && res.reason.includes("已存在")) {
        return boundedToolOutput(
          `该用户指令已存在（[${res.id}]），未重复添加：${clipSentence(normalized, 80)}`,
        );
      }
      return boundedToolOutput(
        `已添加长期用户指令 [${res.id}]：${clipSentence(normalized, 120)}（每次 Run 会自动加载）`,
      );
    }
    case "instruction_remove": {
      const target =
        typeof args.id === "string" && args.id.trim()
          ? args.id.trim()
          : typeof args.text === "string" && args.text.trim()
            ? args.text.trim()
            : "";
      if (!target) return "错误：instruction_remove 需要 id（指令编号或 ins_x）或 text";
      const removed = store.removeInstruction(target);
      return boundedToolOutput(
        removed
          ? `已删除用户指令：${clipSentence(target, 80)}`
          : `未找到匹配的用户指令：${clipSentence(target, 80)}`,
      );
    }
    case "progress_get": {
      const view = store.getProgress(threadId);
      if (!view || !hasProgressContent(view)) {
        return boundedToolOutput(`当前会话（${threadId}）暂无任务进度记录`);
      }
      return boundedToolOutput(renderProgressPlain(view));
    }
    case "progress_update": {
      const patch: ProgressPatch = {};
      let hasField = false;
      for (const key of ["goal", "status", "summary"] as const) {
        const value = args[key];
        if (value === undefined) continue;
        if (typeof value !== "string") return `错误：参数 ${key} 必须是字符串`;
        patch[key] = value;
        hasField = true;
      }
      for (const key of ["done", "next", "notes"] as const) {
        const value = args[key];
        if (value === undefined) continue;
        if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
          return `错误：参数 ${key} 必须是字符串数组`;
        }
        patch[key] = value as string[];
        hasField = true;
      }
      if (!hasField) {
        return "错误：progress_update 至少需要 goal / status / summary / done / next / notes 之一";
      }
      store.updateProgress(threadId, patch);
      if (store.lastError?.startsWith("写入任务进度失败")) {
        return boundedToolOutput(`错误：任务进度更新失败：${store.lastError}`);
      }
      const view = store.getProgress(threadId);
      if (!view) return "错误：任务进度更新后无法读回（存储可能不可写）";
      return boundedToolOutput(`已更新会话 ${threadId} 的任务进度：\n${renderProgressPlain(view)}`);
    }
    case "reported_list": {
      const limit = resolveLimit(args.limit, 10, 1, MAX_REPORTED_PER_THREAD);
      const entries = store.listReported(threadId, limit);
      if (entries.length === 0) return boundedToolOutput(`当前会话（${threadId}）暂无已报告记录`);
      const total = store.listReported(threadId).length;
      const lines = [
        `会话 ${threadId} 的已报告清单（最近 ${entries.length} 条 / 共 ${total} 条；后续避免重复告知）：`,
      ];
      for (const entry of entries) {
        const parts = [
          entry.at > 0 ? formatLocalTimestamp(entry.at) : undefined,
          entry.kind ? `[${entry.kind}]` : undefined,
          entry.text,
        ].filter((x): x is string => Boolean(x));
        lines.push(`- ${parts.join(" · ")}`);
      }
      return boundedToolOutput(lines.join("\n"));
    }
    case "reported_add": {
      const raw = typeof args.text === "string" ? args.text : "";
      const normalized = normalizeInline(raw);
      if (!normalized) return "错误：reported_add 需要非空的 text（已告知用户的简洁摘要）";
      const clipped = clipCodePoints(normalized, MAX_REPORTED_CHARS);
      const kind = normalizeKind(args.kind);
      const existing = store.listReported(threadId);
      const last = existing[existing.length - 1];
      if (last && last.text === clipped) {
        return boundedToolOutput(`该内容与上一条已报告记录相同，未重复记录：${clipSentence(clipped, 80)}`);
      }
      store.recordReported(threadId, normalized, kind ? { kind } : undefined);
      if (store.lastError?.startsWith("写入已报告清单失败")) {
        return boundedToolOutput(`错误：已报告记录写入失败：${store.lastError}`);
      }
      const truncated = clipped.length < normalized.length;
      return boundedToolOutput(
        `已记录已报告条目（会话 ${threadId}，供后续 Run 避免重复告知）：${clipSentence(clipped, 200)}${truncated ? "（超过 200 字已截断）" : ""}`,
      );
    }
    default:
      return "错误：未知 action";
  }
}

/**
 * 跨 Run 记忆工具：单工具多动作，threadId 固定取 ToolContext.threadId。
 * 不放进 ALL_TOOLS；由 serve/cli 在构造 ToolRegistry 后 `registerAll(runMemoryTools)` 接入。
 */
export const runMemoryTool: ToolSpec = {
  name: "run_memory",
  description:
    "管理跨 Run 记忆（常驻助理跨多次 Run 接续用）。action：instructions_list 查看用户长期指令；instruction_add 添加用户明确要求长期遵守的指令；instruction_remove 删除指令（id 或 1 起始序号）；progress_get 查看当前会话任务进度；progress_update 更新当前会话进度（goal 目标 / status 状态 queued|running|blocked|done|failed|idle / summary 结果摘要 / done 已完成步骤 / next 下一步 / notes 备注）；reported_list 查看当前会话已报告清单；reported_add 记录已告知用户的摘要以避免后续重复告知。threadId 自动取当前会话，无需也不能指定。仅当用户明确要求长期遵守时才添加指令；不要记录凭据或可重新查到的细节。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: [...RUN_MEMORY_ACTIONS],
        description: "要执行的动作",
      },
      text: {
        type: "string",
        description:
          "instruction_add 的指令正文（≤500 字）；instruction_remove 可选按文本删除；reported_add 的已告知内容摘要（≤200 字）",
      },
      id: {
        type: "string",
        description: "instruction_remove 的指令编号（如 ins_1）或 1 起始序号",
      },
      goal: { type: "string", description: "progress_update 的当前目标（≤300 字）" },
      status: {
        type: "string",
        description: "progress_update 的任务状态，常用 queued / running / blocked / done / failed / idle",
      },
      summary: { type: "string", description: "progress_update 的结果摘要（≤300 字）" },
      done: {
        type: "array",
        items: { type: "string" },
        description: "progress_update 的已完成步骤/要点（替换原有列表，最多 12 条）",
      },
      next: {
        type: "array",
        items: { type: "string" },
        description: "progress_update 的手动下一步（替换原有列表，最多 8 条；自动下一步不会被覆盖）",
      },
      notes: {
        type: "array",
        items: { type: "string" },
        description: "progress_update 的备注（替换原有列表，最多 8 条）",
      },
      kind: {
        type: "string",
        description: "reported_add 的分类标签，如 report / reminder / answer（可选，≤24 字）",
      },
      limit: {
        type: "number",
        description: "instructions_list / reported_list 最多返回条数（reported_list 默认 10、最大 30）",
      },
    },
    required: ["action"],
  },
  summarize(args) {
    const a = args ?? {};
    const action = typeof a.action === "string" ? a.action : "";
    switch (action) {
      case "instructions_list":
        return "跨 Run 记忆：查看用户长期指令";
      case "instruction_add":
        return `跨 Run 记忆：添加用户长期指令「${clipSentence(normalizeInstructionText(a.text), 30)}」`;
      case "instruction_remove":
        return `跨 Run 记忆：删除用户指令 ${clipSentence(normalizeInline(a.id ?? a.text), 30)}`;
      case "progress_get":
        return "跨 Run 记忆：查看当前会话任务进度";
      case "progress_update":
        return `跨 Run 记忆：更新当前会话任务进度${typeof a.status === "string" ? `（状态 ${clipSentence(normalizeInline(a.status), 20)}）` : ""}`;
      case "reported_list":
        return "跨 Run 记忆：查看当前会话已报告清单";
      case "reported_add":
        return `跨 Run 记忆：记录已报告「${clipSentence(normalizeInline(a.text), 30)}」`;
      default:
        return `跨 Run 记忆：${clipSentence(action || "未知动作", 40)}`;
    }
  },
  async run(args, ctx) {
    const store = ctx?.runMemory;
    if (!store) return "跨 Run 记忆未接入";
    try {
      return await executeRunMemory(store, args ?? {}, ctx);
    } catch (err) {
      return boundedToolOutput(`错误：run_memory 执行失败：${errorMessage(err)}`);
    }
  },
};

export const runMemoryTools: ToolSpec[] = [runMemoryTool];
