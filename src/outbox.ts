/**
 * 持久 Outbox 原语（参考 Anthropic "Building always-on agents" 的 Outbox 模式）。
 *
 * 目标：主动外推（Bark / 飞书 / 企微 / Telegram）失败时不丢消息、可退避重试、
 * 跨进程重启恢复、同源去重；并且**永不持久化通道 webhook/URL/secret**。
 *
 * 约束：
 * - 仅依赖 Node 内置模块（crypto/fs/path），不引入数据库或常驻基础设施。
 * - 条目按「通道 key」记录成功/失败；key 是 `sha256(kind + "\n" + webhook)` 的前 16 位
 *   hex（见 outbound-notifier.ts 的 channelKey），不可逆且不含 webhook 片段。重试时
 *   跳过已成功通道，避免重复打扰。
 * - 文件 0600 权限、tmp + rename 原子写；损坏文件备份为 `.corrupt` 并安全降级为空队列。
 * - 本模块不主动发网络请求；发送与通道级错误脱敏由调用方（ProactiveButler +
 *   OutboundNotifier）完成。写入 lastError 前这里还会再做一次通用 URL/凭据脱敏并截断到
 *   200 字符，作为纵深防御。
 */

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeHttpUrl } from "./output-safety.js";

export type OutboxUrgency = "normal" | "high" | "critical";
export type OutboxStatus = "pending" | "delivered" | "dead";

/** 时间参数同时接受毫秒时间戳与 Date，落盘一律使用毫秒数。 */
export type OutboxTime = number | Date;

export const OUTBOX_DEFAULT_MAX_ATTEMPTS = 5;
export const OUTBOX_DEFAULT_RETRY_DELAYS_MS: readonly number[] = [
  60_000,
  300_000,
  900_000,
  1_800_000,
  3_600_000,
];
/** 条目最长存活 12 小时：覆盖一个完整免打扰夜晚（23:00–08:00），避免晚间失败的重试到早上已被 TTL 清掉 */
export const OUTBOX_DEFAULT_TTL_MS = 12 * 3_600_000;
export const OUTBOX_DEFAULT_MAX_ENTRIES = 500;
export const OUTBOX_MAX_ERROR_LENGTH = 200;

export interface OutboxEntry {
  id: string;
  dedupeKey: string;
  /** 条目类型（Proactive 外推固定为 "proactive"） */
  kind?: string;
  title: string;
  body: string;
  urgency: OutboxUrgency;
  /** 可选的消息内容链接（非通道 webhook）；仅保留 http(s) */
  url?: string;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number;
  status: OutboxStatus;
  /** 已成功送达的通道 key（不可逆短哈希）；重试只发给未在其中的通道 */
  deliveredChannels: string[];
  /** 当前目标通道 key 集合（不含 webhook/secret）；每次 attempt 按最新配置更新 */
  targetChannels: string[];
  /** 永久失败（4xx / HTTP 200 业务错误等）、不再重试的通道 key；全部为它时条目 dead */
  permanentFailures?: string[];
  /** 最近一次失败的脱敏摘要，≤200 字符 */
  lastError?: string;
  updatedAt: number;
  deliveredAt?: number;
}

export interface OutboxEnqueueInput {
  /** 跨重启去重键；已存在同键条目时返回旧条目（含 dead，避免重复打扰） */
  dedupeKey: string;
  kind?: string;
  title: string;
  body: string;
  urgency?: OutboxUrgency;
  url?: string;
  targetChannels?: string[];
  /** 默认取 now()；调用方传入业务时刻可让 TTL/退避与模拟时钟对齐 */
  createdAt?: OutboxTime;
}

export interface OutboxAttemptOutcome {
  /**
   * 本次尝试的目标通道 key 集合（替换旧 targetChannels；与 deliveredChannels 合并判定）。
   * 省略时沿用条目已记录的目标集合。
   */
  targetChannels?: string[];
  /** 已成功通道 key；与条目原有 deliveredChannels 取并集（本轮或累计传入均可） */
  deliveredChannels?: string[];
  /** 可重试失败的通道 key（网络/超时、408/429/5xx） */
  retryableChannels?: string[];
  /** 永久失败、不再重试的通道 key（其它 4xx、HTTP 200 业务错误） */
  permanentChannels?: string[];
  /** 无按通道明细时的整体判定：true 表示本次失败不可重试，剩余目标全部永久失败 */
  permanent?: boolean;
  /** 错误摘要（脱敏前）；写入前会再次脱敏并截断到 200 字符 */
  error?: string;
  /** 尝试时刻，默认 now() */
  at?: OutboxTime;
}

export interface OutboxOptions {
  /** 最大尝试次数（含首次），默认 5；达到即 dead */
  maxAttempts?: number;
  /** 递增退避毫秒；第 N 次失败后取第 N 个（越界取最后一个），默认 60s/5m/15m/30m/60m */
  retryDelaysMs?: number[];
  /** 条目存活 TTL，默认 12 小时（跨过一个免打扰夜晚）；达到 TTL 的 pending 由 prune/markAttempt 标 dead */
  ttlMs?: number;
  /** 文件最多保留的条目数（pending 优先保留），默认 500 */
  maxEntries?: number;
  /** 可注入时钟，默认 Date.now */
  now?: () => number;
}

interface OutboxFileShape {
  version: number;
  entries: OutboxEntry[];
}

const OUTBOX_FILE_VERSION = 1;
const MAX_DEDUPE_KEY_LENGTH = 512;
const MAX_KIND_LENGTH = 60;
const MAX_URL_LENGTH = 2048;
const MAX_CHANNEL_KEYS = 64;

function toEpochMs(value: OutboxTime | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = value instanceof Date ? value.getTime() : value;
  return typeof ms === "number" && Number.isFinite(ms) ? ms : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const key = raw.trim().slice(0, 64);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= MAX_CHANNEL_KEYS) break;
  }
  return out;
}

function normalizeUrgency(value: unknown): OutboxUrgency {
  return value === "high" || value === "critical" || value === "normal" ? value : "normal";
}

function normalizeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return undefined;
  return safeHttpUrl(trimmed);
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = Math.max(0, max - 1);
  // 不在代理对中间截断，避免孤立代理项进入 JSON/通知。
  const last = text.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut)}…`;
}

/**
 * 将错误摘要脱敏并截断到 ≤200 字符。
 * 调用方传入的 OutboundResult.error 已经按具体 webhook 脱敏；这里是通用兜底：
 * 完整 URL、凭据键值、Bearer/Authorization、查询串值、长随机串与路径型密钥一律替换。
 */
export function sanitizeOutboxError(raw: unknown): string {
  let text = typeof raw === "string"
    ? raw
    : raw instanceof Error
      ? raw.message
      : String(raw ?? "");
  // 控制字符折叠成空格，避免文件/日志注入
  text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  // 完整 URL 一律抹掉（可能带 webhook、token、回调地址）
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, "[url]");
  text = text.replace(/\b(authorization)\s*[:=]\s*(?:bearer\s+)?[^\s,;'"&]+/gi, "$1: [redacted]");
  text = text.replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]");
  text = text.replace(
    /\b(token|access[_-]?token|refresh[_-]?token|secret|password|passwd|api[_-]?key|apikey|access[_-]?key|key|sign|signature|chat_id|webhook)\b(\s*[:=]\s*|\s+)([^\s,;'"&]+)/gi,
    "$1$2[redacted]",
  );
  text = text.replace(/([?&][^=\s&]+=)[^&\s]+/g, "$1[redacted]");
  // 路径型密钥（/hook/<token>、/bot<token> 等）与 24+ 字符的长随机串
  text = text.replace(/\/[^\s"'<>/]{8,}/g, "/[redacted]");
  text = text.replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]");
  text = text.replace(/\s+/g, " ").trim();
  return truncateText(text, OUTBOX_MAX_ERROR_LENGTH);
}

function cloneEntry(entry: OutboxEntry): OutboxEntry {
  return {
    ...entry,
    deliveredChannels: [...entry.deliveredChannels],
    targetChannels: [...entry.targetChannels],
    ...(entry.permanentFailures ? { permanentFailures: [...entry.permanentFailures] } : {}),
  };
}

function normalizeStoredEntry(raw: unknown): OutboxEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim().slice(0, 128) : "";
  const dedupeKey = typeof r.dedupeKey === "string" ? r.dedupeKey.trim().slice(0, MAX_DEDUPE_KEY_LENGTH) : "";
  const status = r.status === "pending" || r.status === "delivered" || r.status === "dead" ? r.status : undefined;
  if (!id || !dedupeKey || !status) return undefined;
  const createdAt = finiteNumber(r.createdAt) ?? 0;
  const attempts = Math.max(0, Math.floor(finiteNumber(r.attempts) ?? 0));
  const updatedAt = finiteNumber(r.updatedAt) ?? createdAt;
  const deliveredChannels = normalizeKeys(r.deliveredChannels);
  const targetChannels = normalizeKeys(r.targetChannels);
  const permanentFailures = normalizeKeys(r.permanentFailures).filter((k) => !deliveredChannels.includes(k));
  const lastErrorRaw = typeof r.lastError === "string" ? sanitizeOutboxError(r.lastError) : "";
  const deliveredAt = finiteNumber(r.deliveredAt);
  const kindRaw = typeof r.kind === "string" ? r.kind.trim().slice(0, MAX_KIND_LENGTH) : "";
  const url = normalizeUrl(r.url);
  return {
    id,
    dedupeKey,
    ...(kindRaw ? { kind: kindRaw } : {}),
    title: typeof r.title === "string" ? r.title : "",
    body: typeof r.body === "string" ? r.body : "",
    urgency: normalizeUrgency(r.urgency),
    ...(url ? { url } : {}),
    createdAt,
    attempts,
    nextAttemptAt: finiteNumber(r.nextAttemptAt) ?? createdAt,
    status,
    deliveredChannels,
    targetChannels: targetChannels.length > 0 ? targetChannels : [...deliveredChannels],
    ...(permanentFailures.length > 0 ? { permanentFailures } : {}),
    ...(lastErrorRaw ? { lastError: lastErrorRaw } : {}),
    updatedAt,
    ...(deliveredAt !== undefined ? { deliveredAt } : {}),
  };
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  const n = finiteNumber(value);
  return n !== undefined && n >= 1 ? Math.floor(n) : fallback;
}

function normalizeNonNegative(value: unknown, fallback: number): number {
  const n = finiteNumber(value);
  return n !== undefined && n >= 0 ? n : fallback;
}

function normalizeDelays(value: unknown): number[] {
  if (!Array.isArray(value)) return [...OUTBOX_DEFAULT_RETRY_DELAYS_MS];
  return value
    .map((item) => finiteNumber(item))
    .filter((item): item is number => item !== undefined && item >= 0)
    .map((item) => Math.floor(item));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 持久化、可重试的外推队列。
 *
 * 状态机：pending → delivered（全部目标通道成功）| dead（永久失败 / 重试耗尽 / 超 TTL）。
 * 同 dedupeKey 的条目（无论 pending/delivered/dead）都会被 enqueue 抑制并返回旧条目；
 * dead 不重入是为了避免同一提醒在放弃后再次打扰用户。终态条目超过 maxEntries 被清理后，
 * 该 dedupeKey 才会重新可入队（保留期限由 maxEntries 决定）。
 */
export class DurableOutbox {
  readonly filePath: string;
  /** 加载时发现文件损坏/结构不合法/读不出来的说明；正常为空 */
  loadWarning?: string;
  /** 最近一次坏文件备份的实际路径（已存在 .corrupt 时可能带时间戳后缀） */
  lastBackupPath?: string;
  private readonly maxAttempts: number;
  private readonly retryDelaysMs: number[];
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly clock: () => number;
  private readonly entries = new Map<string, OutboxEntry>();
  private readonly dedupeIndex = new Map<string, string>();
  private lastPersistError: string | null = null;
  /** 待备份的坏文件路径：下一次写入前先重命名，避免覆盖原始数据（与 event-inbox 一致） */
  private corruptSource?: string;

  constructor(filePath: string, opts: OutboxOptions = {}) {
    this.filePath = filePath;
    this.maxAttempts = normalizePositiveInt(opts.maxAttempts, OUTBOX_DEFAULT_MAX_ATTEMPTS);
    this.retryDelaysMs = normalizeDelays(opts.retryDelaysMs);
    this.ttlMs = normalizeNonNegative(opts.ttlMs, OUTBOX_DEFAULT_TTL_MS);
    this.maxEntries = normalizePositiveInt(opts.maxEntries, OUTBOX_DEFAULT_MAX_ENTRIES);
    this.clock = opts.now ?? (() => Date.now());
    this.load();
  }

  /** 最近一次落盘失败原因（脱敏）；成功写入后清空。便于调用方观测磁盘问题。 */
  getPersistError(): string | null {
    return this.lastPersistError;
  }

  /**
   * 入队（幂等）。同 dedupeKey 已存在（pending/delivered/dead 任一状态）时直接返回旧条目，
   * 不改写旧条目的时间、重试次数或状态；调用方据 duplicate 判断是否继续发送。
   */
  enqueue(input: OutboxEnqueueInput): { entry: OutboxEntry; duplicate: boolean } {
    const now = this.clock();
    const createdAt = toEpochMs(input.createdAt) ?? now;
    const title = typeof input.title === "string" ? input.title : String(input.title ?? "");
    const body = typeof input.body === "string" ? input.body : String(input.body ?? "");
    const kind = typeof input.kind === "string" ? input.kind.trim().slice(0, MAX_KIND_LENGTH) : "";
    const url = normalizeUrl(input.url);
    const rawKey = typeof input.dedupeKey === "string" ? input.dedupeKey.trim() : "";
    // 缺省/空 dedupeKey 时退化为内容哈希 + 创建时刻，绝不退化成“全部互相覆盖”。
    const dedupeKey = (rawKey || `auto:${createHash("sha256").update(`${title}\n${body}\n${createdAt}`).digest("hex").slice(0, 16)}:${createdAt}`)
      .slice(0, MAX_DEDUPE_KEY_LENGTH);

    const existingId = this.dedupeIndex.get(dedupeKey);
    const existing = existingId ? this.entries.get(existingId) : undefined;
    if (existing) return { entry: cloneEntry(existing), duplicate: true };

    let id = `out_${createdAt.toString(36)}_${randomBytes(6).toString("hex")}`;
    while (this.entries.has(id)) id = `out_${createdAt.toString(36)}_${randomBytes(6).toString("hex")}`;

    const entry: OutboxEntry = {
      id,
      dedupeKey,
      ...(kind ? { kind } : {}),
      title,
      body,
      urgency: normalizeUrgency(input.urgency),
      ...(url ? { url } : {}),
      createdAt,
      attempts: 0,
      nextAttemptAt: createdAt,
      status: "pending",
      deliveredChannels: [],
      targetChannels: normalizeKeys(input.targetChannels),
      updatedAt: createdAt,
    };
    this.entries.set(entry.id, entry);
    this.dedupeIndex.set(entry.dedupeKey, entry.id);
    this.evictOverflow();
    this.persist();
    return { entry: cloneEntry(entry), duplicate: false };
  }

  /** 返回全部条目副本（按 createdAt 升序，便于观测/测试） */
  all(): OutboxEntry[] {
    return [...this.entries.values()]
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map(cloneEntry);
  }

  /** 所有 pending 条目副本 */
  pending(): OutboxEntry[] {
    return this.all().filter((entry) => entry.status === "pending");
  }

  get(id: string): OutboxEntry | undefined {
    const entry = this.entries.get(id);
    return entry ? cloneEntry(entry) : undefined;
  }

  findByDedupeKey(dedupeKey: string): OutboxEntry | undefined {
    const id = this.dedupeIndex.get(dedupeKey.trim());
    const entry = id ? this.entries.get(id) : undefined;
    return entry ? cloneEntry(entry) : undefined;
  }

  /** pending 且 nextAttemptAt <= now 的条目（按到期时间升序）；TTL 由 prune/markAttempt 处理 */
  due(now: OutboxTime = this.clock()): OutboxEntry[] {
    const ms = toEpochMs(now) ?? this.clock();
    return [...this.entries.values()]
      .filter((entry) => entry.status === "pending" && entry.nextAttemptAt <= ms)
      .sort(
        (a, b) =>
          a.nextAttemptAt - b.nextAttemptAt ||
          a.createdAt - b.createdAt ||
          a.id.localeCompare(b.id),
      )
      .map(cloneEntry);
  }

  /**
   * 把超过 TTL 的 pending 标 dead，并清理超量终态条目（最老优先，绝不删除 pending）。
   * 仅当有变化时落盘。返回本次过期数与清理数。
   */
  prune(now: OutboxTime = this.clock()): { expired: number; removed: number } {
    const ms = toEpochMs(now) ?? this.clock();
    let expired = 0;
    for (const entry of this.entries.values()) {
      if (entry.status !== "pending") continue;
      if (ms - entry.createdAt >= this.ttlMs) {
        entry.status = "dead";
        entry.updatedAt = ms;
        entry.lastError = entry.lastError ?? "超过 TTL 未送达";
        expired += 1;
      }
    }
    const removed = this.evictOverflow();
    if (expired > 0 || removed > 0) this.persist();
    return { expired, removed };
  }

  /**
   * 记录一次投递尝试并推进状态机（每次调用 attempts+1）。
   *
   * 判定顺序：
   * 1. 成功通道 = 旧 deliveredChannels ∪ outcome.deliveredChannels；
   *    目标 = outcome.targetChannels（省略则沿用旧值）∪ 成功通道。
   * 2. 剩余 = 目标 − 成功。剩余为空：目标非空 → delivered（写 deliveredAt、清除 lastError）；
   *    目标也为空 → dead（没有任何目标通道的尝试不算送达）。
   * 3. 剩余非空：永久失败（旧 permanentFailures ∪ outcome.permanentChannels；
   *    outcome.permanent=true 时全部剩余视为永久失败）。若剩余全部永久失败 → dead；
   *    否则（仍有可重试通道）在 attempts < maxAttempts 且未达 TTL 时保持 pending，
   *    nextAttemptAt = at + retryDelaysMs[min(attempts-1, len-1)]；达到 maxAttempts 或
   *    `at - createdAt >= ttlMs` → dead。永久失败通道不会被后续重试再次选中。
   */
  markAttempt(id: string, outcome: OutboxAttemptOutcome = {}): OutboxEntry | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    const at = toEpochMs(outcome.at) ?? this.clock();
    const delivered = new Set<string>([
      ...entry.deliveredChannels,
      ...normalizeKeys(outcome.deliveredChannels),
    ]);
    const targets = new Set<string>([
      ...normalizeKeys(outcome.targetChannels ?? entry.targetChannels),
      ...delivered,
    ]);
    const permanent = new Set<string>(
      (entry.permanentFailures ?? []).filter((key) => !delivered.has(key)),
    );
    for (const key of normalizeKeys(outcome.permanentChannels)) {
      if (!delivered.has(key)) permanent.add(key);
    }
    const remaining = [...targets].filter((key) => !delivered.has(key));
    if (outcome.permanent === true) {
      for (const key of remaining) permanent.add(key);
    }

    entry.attempts += 1;
    entry.updatedAt = at;
    entry.deliveredChannels = [...delivered];
    entry.targetChannels = [...targets];
    for (const key of delivered) permanent.delete(key);
    if (permanent.size > 0) entry.permanentFailures = [...permanent];
    else delete entry.permanentFailures;

    const rawError = outcome.error === undefined || outcome.error === null
      ? ""
      : sanitizeOutboxError(outcome.error);
    if (rawError) entry.lastError = rawError;

    if (remaining.length === 0) {
      if (targets.size === 0) {
        // 没有任何目标通道：不能算送达，直接终结避免空转
        entry.status = "dead";
        entry.lastError = rawError || entry.lastError || "没有可投递的目标通道";
      } else {
        entry.status = "delivered";
        entry.deliveredAt = at;
        delete entry.lastError;
        delete entry.permanentFailures;
      }
    } else {
      const retryRemaining = remaining.filter((key) => !permanent.has(key));
      const expired = at - entry.createdAt >= this.ttlMs;
      if (retryRemaining.length === 0) {
        entry.status = "dead";
        entry.lastError = entry.lastError ?? rawError ?? "通道永久失败";
      } else if (entry.attempts >= this.maxAttempts) {
        entry.status = "dead";
        entry.lastError = entry.lastError ?? rawError ?? `重试次数耗尽（${this.maxAttempts}）`;
      } else if (expired) {
        entry.status = "dead";
        entry.lastError = entry.lastError ?? rawError ?? "超过 TTL 未送达";
      } else {
        entry.status = "pending";
        const delay = this.retryDelaysMs.length > 0
          ? this.retryDelaysMs[Math.min(entry.attempts - 1, this.retryDelaysMs.length - 1)]
          : 0;
        entry.nextAttemptAt = at + delay;
      }
    }

    this.persist();
    return cloneEntry(entry);
  }

  /** 观测快照：各状态条数与最近落盘错误（不含任何 webhook） */
  stats(): { total: number; pending: number; delivered: number; dead: number; maxEntries: number } {
    let pending = 0;
    let delivered = 0;
    let dead = 0;
    for (const entry of this.entries.values()) {
      if (entry.status === "pending") pending += 1;
      else if (entry.status === "delivered") delivered += 1;
      else dead += 1;
    }
    return { total: this.entries.size, pending, delivered, dead, maxEntries: this.maxEntries };
  }

  private deleteEntry(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    if (this.dedupeIndex.get(entry.dedupeKey) === id) this.dedupeIndex.delete(entry.dedupeKey);
  }

  /**
   * 超出 maxEntries 时只淘汰终态条目（最老 createdAt 优先）。
   * 若全部条目都是 pending，则保留 pending、允许暂时超过 maxEntries（极端情况下不静默丢
   * 未送达消息）；它们到期后由 prune 标 dead，再由后续 enqueue/prune 淘汰终态。
   */
  private evictOverflow(): number {
    let removed = 0;
    while (this.entries.size > this.maxEntries) {
      const terminals = [...this.entries.values()].filter((entry) => entry.status !== "pending");
      if (terminals.length === 0) break;
      terminals.sort(
        (a, b) =>
          a.createdAt - b.createdAt ||
          a.updatedAt - b.updatedAt ||
          a.id.localeCompare(b.id),
      );
      this.deleteEntry(terminals[0].id);
      removed += 1;
    }
    return removed;
  }

  private load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return;
      // 其它读取失败（权限/IO）：安全降级为空队列，不阻断启动；下次写入前先备份原文件。
      this.loadWarning = `读取外推发件箱失败，按空队列启动（原文件将在下次写入前备份）：${errorMessage(err)}`;
      this.corruptSource = this.filePath;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.loadWarning = `外推发件箱不是合法 JSON，已按空队列启动（原文件将在下次写入前备份为 .corrupt）：${errorMessage(err)}`;
      this.corruptSource = this.filePath;
      return;
    }
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : null;
    if (!list) {
      this.loadWarning =
        "外推发件箱文件结构不符合预期（entries 缺失或不是数组），已按空队列启动（原文件将在下次写入前备份为 .corrupt）";
      this.corruptSource = this.filePath;
      return;
    }
    const entries: OutboxEntry[] = [];
    for (const item of list) {
      const entry = normalizeStoredEntry(item);
      if (entry) entries.push(entry);
    }
    // 有内容但没有任何合法条目：视作损坏，按空队列启动，原件在下次写入前备份为 .corrupt。
    if (list.length > 0 && entries.length === 0) {
      this.loadWarning =
        "外推发件箱文件结构不符合预期（没有合法的队列条目），已按空队列启动（原文件将在下次写入前备份为 .corrupt）";
      this.corruptSource = this.filePath;
      return;
    }
    for (const entry of entries) {
      this.entries.set(entry.id, entry);
      if (!this.dedupeIndex.has(entry.dedupeKey)) this.dedupeIndex.set(entry.dedupeKey, entry.id);
    }
  }

  /**
   * 坏文件先改名备份再写新文件（与 event-inbox 一致，只在加载时登记、下一次写入前执行）。
   * 已存在 `.corrupt` 时加时间戳后缀保留旧备份；备份失败则抛错、不写新文件，
   * 宁可这次落盘失败也不能覆盖原始坏文件。
   */
  private backupCorruptIfNeeded(): void {
    const source = this.corruptSource;
    if (!source) return;
    let backup = `${source}.corrupt`;
    if (fs.existsSync(backup)) {
      // 保留此前的备份，不覆盖
      const stamp = this.clock();
      backup = `${source}.corrupt.${stamp}`;
      let n = 1;
      while (fs.existsSync(backup)) backup = `${source}.corrupt.${stamp}.${n++}`;
    }
    fs.renameSync(source, backup);
    this.corruptSource = undefined;
    this.lastBackupPath = backup;
  }

  /** 原子落盘：同目录临时文件（0600、wx）→ fsync → chmod → rename → 0600。失败不抛错。 */
  private persist(): void {
    this.lastPersistError = null;
    let tmp: string | undefined;
    let fd: number | undefined;
    try {
      // 损坏文件在下一次写入前先备份为 .corrupt（失败则放弃本次写入，保留原件）
      this.backupCorruptIfNeeded();
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const payload: OutboxFileShape = {
        version: OUTBOX_FILE_VERSION,
        entries: [...this.entries.values()],
      };
      tmp = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      fd = fs.openSync(tmp, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + "\n", "utf8");
      try {
        fs.fsyncSync(fd);
      } catch {
        // 某些文件系统不支持 fsync
      }
      fs.closeSync(fd);
      fd = undefined;
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        // 非 POSIX 文件系统
      }
      fs.renameSync(tmp, this.filePath);
      tmp = undefined;
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        // 非 POSIX 文件系统
      }
    } catch (err) {
      this.lastPersistError = sanitizeOutboxError(errorMessage(err));
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (tmp) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // ignore
        }
      }
    }
  }
}
