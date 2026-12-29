/**
 * Durable Event Inbox —— 常驻调度会话的持久化待处理事件队列
 *
 * RouterSession 原来只有一个内存队列：进程一重启，上一轮还没处理的事件就没了；
 * IntakeLedger 的去重也在内存里，重启后同一来源重投会被当成新事件再处理一遍。
 * 这里把「入队 → 处理完成」做成一条可恢复的账：
 *
 *   offer(event) ──► 先落盘 pending（按 triggerId ?? id 去重）──► 内存队列 ──► 批次成功 ──► 标 done
 *
 * 三条边界：
 *  1. 落盘成功才算入队。写失败会回滚内存里的新增条目并抛错，由上层决定 fail-open；
 *     写入用 tmp + rename 原子替换，失败不会破坏已有文件。
 *  2. pending 不因 done 的保留上限被裁掉；pending 自身有保守上限（默认 5000），
 *     到顶时明确拒绝（accepted:false + reason），不静默丢事件。
 *  3. 损坏/形状不对的文件不阻断启动：按空队列启动并记录 loadWarning，
 *     下一次写入前把坏文件重命名备份为 `${file}.corrupt`（已存在则加时间戳后缀），
 *     绝不直接覆盖原始数据。
 *
 * 只做「待处理队列的持久化」，不做任务队列或消息账本：
 * 事件正文之外不解释 meta，done 只保留最近 maxDone 条用于跨重启去重。
 */

import fs from "node:fs";
import path from "node:path";
import type { AgentEvent } from "./types.js";

export type EventInboxStatus = "pending" | "done";

/** 一条持久化事件。key = event.triggerId ?? event.id；seq 递增保证 FIFO。 */
export interface EventInboxEntry {
  /** 入队序号，单调递增，决定 FIFO 顺序 */
  seq: number;
  /** 去重键与重放/完成标记用的键 */
  key: string;
  event: AgentEvent;
  status: EventInboxStatus;
  enqueuedAt: number;
  doneAt?: number;
}

export interface DurableEventInboxOptions {
  /** 最多保留多少条 done 记录（默认 500）；pending 不受此上限影响 */
  maxDone?: number;
  /** 最多同时保留多少条 pending（默认 5000）；到顶时 enqueue 明确拒绝 */
  maxPending?: number;
  /** 时钟注入（测试用） */
  now?: () => number;
}

export interface EnqueueResult {
  /** 是否成功写入持久化队列（false 时见 duplicate / reason） */
  accepted: boolean;
  /** 同 key 已存在（pending 或 done），本次不重复写 */
  duplicate: boolean;
  key: string;
  /** accepted=false 且不是重复时的原因，例如 "pending-limit" */
  reason?: string;
}

export interface EventInboxStats {
  pending: number;
  done: number;
  total: number;
  nextSeq: number;
}

interface InboxFile {
  version: 1;
  nextSeq: number;
  entries: EventInboxEntry[];
}

/** 默认保留 500 条已处理记录：够覆盖一段时间的重投，又不至于把文件养大 */
export const DEFAULT_MAX_DONE = 500;
/** pending 的保守上限：正常场景远达不到，到顶时明确拒绝而不是静默丢 */
export const DEFAULT_MAX_PENDING = 5000;

/** 事件在收件箱里的唯一键：来源消息 id 优先，否则用进程内事件 id */
export function eventKey(event: Pick<AgentEvent, "id" | "triggerId">): string {
  return event.triggerId ?? event.id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseEntry(raw: unknown): { entry?: EventInboxEntry; seq?: number } {
  if (!isRecord(raw)) return {};
  const { key, event, status, enqueuedAt, doneAt } = raw;
  if (typeof key !== "string" || !key) return {};
  if (status !== "pending" && status !== "done") return {};
  if (typeof enqueuedAt !== "number" || !Number.isFinite(enqueuedAt)) return {};
  if (!isRecord(event)) return {};
  if (typeof event.id !== "string" || !event.id) return {};
  if (typeof event.text !== "string") return {};
  if (typeof event.source !== "string" || !event.source) return {};
  if (typeof event.createdAt !== "number" || !Number.isFinite(event.createdAt)) return {};
  if (event.triggerId !== undefined && typeof event.triggerId !== "string") return {};
  if (event.threadId !== undefined && typeof event.threadId !== "string") return {};
  if (event.meta !== undefined && !isRecord(event.meta)) return {};
  if (event.images !== undefined && !Array.isArray(event.images)) return {};
  const expectedKey = event.triggerId ?? event.id;
  if (key !== expectedKey) return {};

  const seq =
    typeof raw.seq === "number" && Number.isFinite(raw.seq) && raw.seq >= 1 ? Math.floor(raw.seq) : undefined;
  let done: number | undefined;
  if (status === "done") {
    done = typeof doneAt === "number" && Number.isFinite(doneAt) ? doneAt : enqueuedAt;
  } else if (typeof doneAt === "number" && Number.isFinite(doneAt)) {
    done = doneAt;
  }
  return {
    seq,
    entry: {
      seq: seq ?? 0,
      key,
      event: event as unknown as AgentEvent,
      status,
      enqueuedAt,
      ...(done !== undefined ? { doneAt: done } : {}),
    },
  };
}

/**
 * 解析落盘内容。接受 `{ version, nextSeq, entries }` 信封与裸数组；
 * 任何一条形状不对、key 重复都视为整份文件损坏（返回 undefined），
 * 由调用方降级为空并备份——宁可不读，也不要把半份坏数据当事实继续跑。
 */
function parseInboxFile(raw: unknown): { entries: EventInboxEntry[]; nextSeq: number } | undefined {
  let list: unknown[];
  let declaredNextSeq = 1;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (isRecord(raw) && Array.isArray(raw.entries)) {
    list = raw.entries;
    if (typeof raw.nextSeq === "number" && Number.isFinite(raw.nextSeq) && raw.nextSeq >= 1) {
      declaredNextSeq = Math.floor(raw.nextSeq);
    }
  } else {
    return undefined;
  }

  const parsed: { entry: EventInboxEntry; seq?: number }[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const result = parseEntry(item);
    const entry = result.entry;
    if (!entry) return undefined;
    if (seen.has(entry.key)) return undefined;
    seen.add(entry.key);
    parsed.push({ entry, seq: result.seq });
  }

  const allHaveSeq = parsed.every((p) => p.seq !== undefined);
  const seqs = parsed.map((p) => p.seq as number);
  const seqsUsable = allHaveSeq && new Set(seqs).size === seqs.length;
  let entries: EventInboxEntry[];
  if (seqsUsable) {
    for (let i = 0; i < parsed.length; i++) parsed[i].entry.seq = seqs[i];
    entries = parsed
      .map((p) => p.entry)
      .sort((a, b) => a.seq - b.seq);
  } else {
    // 缺少/重复 seq 的旧格式或手写文件：按数组顺序重新编号，保持 FIFO
    entries = parsed.map((p, i) => ({ ...p.entry, seq: i + 1 }));
  }
  const maxSeq = entries.reduce((max, e) => Math.max(max, e.seq), 0);
  return { entries, nextSeq: Math.max(declaredNextSeq, maxSeq + 1) };
}

export class DurableEventInbox {
  readonly filePath: string;
  /** 加载时发现文件损坏/结构不对/读不出来的说明；正常为空 */
  loadWarning?: string;
  /** 最近一次坏文件备份的实际路径（已存在 .corrupt 时可能带时间戳后缀） */
  lastBackupPath?: string;
  private maxDone: number;
  private maxPending: number;
  private now: () => number;
  private entries: EventInboxEntry[] = [];
  private nextSeq = 1;
  /** 待备份的坏文件路径：下一次写入前先重命名，避免覆盖原始数据 */
  private corruptSource?: string;

  constructor(filePath: string, opts: DurableEventInboxOptions = {}) {
    this.filePath = filePath;
    this.maxDone = Math.max(0, Math.floor(opts.maxDone ?? DEFAULT_MAX_DONE));
    this.maxPending = Math.max(1, Math.floor(opts.maxPending ?? DEFAULT_MAX_PENDING));
    this.now = opts.now ?? (() => Date.now());
    this.load();
  }

  private load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        // 文件不存在视为空队列：首次运行或上次从未有事件入队
        this.entries = [];
        this.nextSeq = 1;
        return;
      }
      // 读不出来（权限/IO）：按空启动，但下次写入前先备份原文件，绝不直接覆盖
      this.loadWarning = `读取事件收件箱失败，按空队列启动（原文件将在下次写入前备份）：${errorMessage(err)}`;
      this.corruptSource = this.filePath;
      this.entries = [];
      this.nextSeq = 1;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.loadWarning = `事件收件箱不是合法 JSON，已按空队列启动（原文件将在下次写入前备份为 .corrupt）：${errorMessage(err)}`;
      this.corruptSource = this.filePath;
      this.entries = [];
      this.nextSeq = 1;
      return;
    }
    const loaded = parseInboxFile(parsed);
    if (!loaded) {
      this.loadWarning =
        "事件收件箱文件结构不符合预期（entry/key/status/event 字段不合法或 key 重复），已按空队列启动（原文件将在下次写入前备份为 .corrupt）";
      this.corruptSource = this.filePath;
      this.entries = [];
      this.nextSeq = 1;
      return;
    }
    this.entries = loaded.entries;
    this.nextSeq = loaded.nextSeq;
  }

  /**
   * 入队一条事件。同 key 已 pending 或 done 时直接判重（不写盘、不重复入队）；
   * 新事件 append 为 pending 并同步落盘。落盘失败会回滚内存新增并抛错。
   */
  enqueue(event: AgentEvent): EnqueueResult {
    const key = eventKey(event);
    if (typeof key !== "string" || !key) {
      throw new Error("事件缺少 id/triggerId，无法写入持久化事件收件箱");
    }
    const existing = this.entries.find((e) => e.key === key);
    if (existing) {
      return {
        accepted: false,
        duplicate: true,
        key,
        reason: existing.status === "done" ? "duplicate-done" : "duplicate-pending",
      };
    }
    const pending = this.entries.reduce((n, e) => n + (e.status === "pending" ? 1 : 0), 0);
    if (pending >= this.maxPending) {
      // 明确拒绝而不是悄悄丢掉：调用方可以据此告警或降级处理
      return {
        accepted: false,
        duplicate: false,
        key,
        reason: `pending-limit:${this.maxPending}`,
      };
    }
    const entry: EventInboxEntry = {
      seq: this.nextSeq++,
      key,
      event,
      status: "pending",
      enqueuedAt: this.now(),
    };
    this.entries.push(entry);
    try {
      this.persist();
    } catch (err) {
      // 落盘失败：回滚内存，保证 accepted=true 一定已经持久化；原文件未被破坏
      const idx = this.entries.indexOf(entry);
      if (idx >= 0) this.entries.splice(idx, 1);
      if (this.nextSeq === entry.seq + 1) this.nextSeq = entry.seq;
      throw err;
    }
    return { accepted: true, duplicate: false, key };
  }

  /** 按入队顺序返回所有 pending 事件（不影响状态） */
  pendingEvents(): AgentEvent[] {
    return this.entries.filter((e) => e.status === "pending").map((e) => e.event);
  }

  /** 启动恢复语义与 pendingEvents 一致：返回尚未完成的事件 */
  recoverPending(): AgentEvent[] {
    return this.pendingEvents();
  }

  /**
   * 把 pending 标记为 done（幂等：不存在的 key 与已 done 的 key 都忽略），
   * 清理超过 maxDone 的最旧 done；pending 不参与裁剪。落盘失败会抛错，
   * 但内存中已完成的状态保留（下一次成功写入会把它带上）。
   */
  markDone(keys: string[]): void {
    if (keys.length === 0) return;
    const wanted = new Set(keys);
    const now = this.now();
    let changed = false;
    for (const entry of this.entries) {
      if (entry.status !== "pending" || !wanted.has(entry.key)) continue;
      entry.status = "done";
      entry.doneAt = now;
      changed = true;
    }
    if (!changed) return;
    this.trimDone();
    this.persist();
  }

  /** 观测用：返回当前条目快照（按入队顺序） */
  list(): EventInboxEntry[] {
    return this.entries.map((e) => ({ ...e }));
  }

  stats(): EventInboxStats {
    let pending = 0;
    let done = 0;
    for (const entry of this.entries) {
      if (entry.status === "pending") pending++;
      else done++;
    }
    return { pending, done, total: this.entries.length, nextSeq: this.nextSeq };
  }

  /** 丢掉超过 maxDone 的最旧 done（按完成时间，同时间按 seq），pending 始终保留 */
  private trimDone(): void {
    const done = this.entries.filter((e) => e.status === "done");
    if (done.length <= this.maxDone) return;
    const oldest = [...done]
      .sort((a, b) => (a.doneAt ?? 0) - (b.doneAt ?? 0) || a.seq - b.seq)
      .slice(0, done.length - this.maxDone);
    const drop = new Set(oldest);
    this.entries = this.entries.filter((e) => !drop.has(e));
  }

  /**
   * 坏文件先改名备份再写新文件。备份失败则抛错、不写新文件——
   * 宁可这次入队失败，也不能把原始坏文件覆盖掉。
   */
  private backupCorruptIfNeeded(): void {
    const source = this.corruptSource;
    if (!source) return;
    let backup = `${source}.corrupt`;
    if (fs.existsSync(backup)) {
      // 保留此前的备份，不覆盖
      const stamp = this.now();
      backup = `${source}.corrupt.${stamp}`;
      let n = 1;
      while (fs.existsSync(backup)) backup = `${source}.corrupt.${stamp}.${n++}`;
    }
    fs.renameSync(source, backup);
    this.corruptSource = undefined;
    this.lastBackupPath = backup;
  }

  /** 原子落盘：写同目录 tmp（0600）→ fsync → rename；任何一步失败都不动原文件 */
  private persist(): void {
    this.backupCorruptIfNeeded();
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const payload: InboxFile = {
      version: 1,
      nextSeq: this.nextSeq,
      entries: this.entries,
    };
    const json = JSON.stringify(payload, null, 2) + "\n";
    const tmp = `${this.filePath}.tmp`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(tmp, "w", 0o600);
      fs.writeFileSync(fd, json, "utf8");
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
        // 权限尽量 0600，chmod 失败不阻断落盘
      }
      fs.renameSync(tmp, this.filePath);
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
}
