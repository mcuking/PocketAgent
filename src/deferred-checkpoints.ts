/**
 * DeferredCheckpointStore —— 延迟审批（Deferred tool call）的 ReAct 检查点存储
 *
 * 当 ask 级工具被挂起为延迟票据时，Worker 不能一直占着槽位等用户点允许：
 * 它要把「任务是谁、模型上下文到哪、还有哪些并行调用没执行、作业与步数进度」
 * 保存成一份检查点，结束本轮 Run 并释放 Worker。审批结果作为事件回到持久 Inbox 后，
 * 上层按 ticketId 找到这份检查点，从原处恢复同一个任务/会话继续执行。
 *
 * 为什么单独一个文件、不塞进 tasks.json / sessions：
 *  - tasks.json 只存恢复用的最小任务字段，且 FileTaskStore 会把 blocked 任务过滤掉；
 *  - sessions 只保留对话主干（tool 消息与 tool_calls 会被过滤/压缩），存不下 ReAct 状态；
 *  - 检查点里有完整 messages（含 assistant tool_calls 与已完成的前序工具结果）、
 *    pendingCalls、attempts、myJobs 等，体积和生命周期都只属于“正在等审批”的那一个任务。
 *
 * 持久化约定与 event-inbox / outbox 一致：
 *  - 原子写：写同目录 tmp（0600）→ fsync → rename；
 *  - 文件不存在视为空；损坏/形状不对不阻断启动：按空启动并记录 loadWarning，
 *    下一次写入前把坏文件重命名备份为 `.corrupt`（已存在则加时间戳后缀），绝不覆盖原始数据；
 *  - 最多保留 maxRecords（默认 100）条，优先淘汰最旧的已决定记录；pending 记录尽量保留。
 *
 * 安全边界：
 *  - 检查点只保存“待审批/已审批但尚未恢复”的状态，不保存任何长期放行凭据；
 *  - 恢复执行前仍由 PermissionManager.checkResolved 重新过策略 / 危险命令 / abort 闸门；
 *  - 票据与检查点通过 tool + argsHash 对齐，不匹配时由上层按拒绝处理。
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DeferredResumeState } from "./agent.js";
import type { Task } from "./types.js";

export type DeferredDecision = "allow" | "always" | "deny";
export type DeferredCheckpointStatus = "pending" | "decided";

export interface DeferredCheckpoint {
  /** 与 ApprovalTicket.id 一一对应 */
  ticketId: string;
  tool: string;
  summary: string;
  /** 被挂起调用的完整参数（恢复时交给权限复核与工具执行） */
  args: unknown;
  /** 参数规范哈希：审批票据回来时校验“只对原调用/原参数生效” */
  argsHash: string;
  callId: string;
  /** 任务快照（恢复时据此重建/复用同一任务、会话归属、模型档位等） */
  task: Task;
  /** ReAct 恢复状态（messages / pendingCalls / interim / steps / iterations / attempts / myJobs） */
  resume: DeferredResumeState;
  status: DeferredCheckpointStatus;
  decision?: DeferredDecision;
  closedBy?: string;
  decidedAt?: number;
  createdAt: number;
  updatedAt: number;
}

/** 新建检查点时由上层提供的字段（argsHash 由 store 计算，时间戳由 store 填） */
export interface DeferredCheckpointInput {
  ticketId: string;
  tool: string;
  summary: string;
  args: unknown;
  callId: string;
  task: Task;
  resume: DeferredResumeState;
}

export interface DeferredCheckpointStoreOptions {
  /** 最多保留多少条记录（默认 100）；超出时优先淘汰最旧的已决定记录 */
  maxRecords?: number;
  /** 时钟注入（测试用），默认 Date.now */
  now?: () => number;
}

export const DEFAULT_MAX_DEFERRED_RECORDS = 100;

interface CheckpointFile {
  version: 1;
  records: DeferredCheckpoint[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 规范序列化：对象键按字典序排列，保证同一份参数在落盘/重启前后得到同一个哈希。
 * 参数来自 JSON.parse，正常情况下不含 undefined；这里对 undefined 做 "null" 兜底。
 */
export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

/** 参数哈希：票据回来时与原检查点对齐，防止张冠李戴的审批被套用到另一个调用上 */
export function hashApprovalArgs(args: unknown): string {
  return createHash("sha256").update(stableStringify(args)).digest("hex");
}

const DECISIONS = new Set(["allow", "always", "deny"]);

function parseCheckpoint(raw: unknown): DeferredCheckpoint | undefined {
  if (!isRecord(raw)) return undefined;
  const {
    ticketId,
    tool,
    summary,
    args,
    argsHash,
    callId,
    task,
    resume,
    status,
    decision,
    closedBy,
    decidedAt,
    createdAt,
    updatedAt,
  } = raw;
  if (typeof ticketId !== "string" || !ticketId) return undefined;
  if (typeof tool !== "string" || !tool) return undefined;
  if (typeof summary !== "string") return undefined;
  if (typeof argsHash !== "string" || !argsHash) return undefined;
  if (typeof callId !== "string") return undefined;
  if (!isRecord(task)) return undefined;
  if (typeof task.id !== "string" || !task.id) return undefined;
  if (typeof task.threadId !== "string" || !task.threadId) return undefined;
  if (typeof task.goal !== "string") return undefined;
  if (typeof task.createdAt !== "number" || !Number.isFinite(task.createdAt)) return undefined;
  if (typeof task.updatedAt !== "number" || !Number.isFinite(task.updatedAt)) return undefined;
  if (!isRecord(resume)) return undefined;
  if (typeof resume.ticketId !== "string") return undefined;
  if (!Array.isArray(resume.messages)) return undefined;
  if (!Array.isArray(resume.pendingCalls) || resume.pendingCalls.length === 0) return undefined;
  if (!Array.isArray(resume.interim)) return undefined;
  if (typeof resume.steps !== "number" || !Number.isFinite(resume.steps)) return undefined;
  if (typeof resume.iterations !== "number" || !Number.isFinite(resume.iterations)) return undefined;
  if (!Array.isArray(resume.attempts)) return undefined;
  for (const entry of resume.attempts) {
    if (!Array.isArray(entry) || entry.length !== 2) return undefined;
    if (typeof entry[0] !== "string" || typeof entry[1] !== "number") return undefined;
  }
  if (!Array.isArray(resume.myJobs)) return undefined;
  for (const jobId of resume.myJobs) if (typeof jobId !== "string") return undefined;
  if (typeof resume.pollOnly !== "boolean") return undefined;
  if (typeof resume.approval !== "string" || !DECISIONS.has(resume.approval)) return undefined;
  if (resume.approvalReason !== undefined && typeof resume.approvalReason !== "string") return undefined;
  if (status !== "pending" && status !== "decided") return undefined;
  if (decision !== undefined && (typeof decision !== "string" || !DECISIONS.has(decision))) {
    return undefined;
  }
  if (status === "decided" && decision === undefined) return undefined;
  if (closedBy !== undefined && typeof closedBy !== "string") return undefined;
  if (decidedAt !== undefined && (typeof decidedAt !== "number" || !Number.isFinite(decidedAt))) {
    return undefined;
  }
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return undefined;
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return undefined;
  return raw as unknown as DeferredCheckpoint;
}

function parseStoreFile(raw: unknown): DeferredCheckpoint[] | undefined {
  let list: unknown[];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (isRecord(raw) && Array.isArray(raw.records)) {
    list = raw.records;
  } else {
    return undefined;
  }
  const seen = new Set<string>();
  const out: DeferredCheckpoint[] = [];
  for (const item of list) {
    const record = parseCheckpoint(item);
    if (!record) return undefined;
    if (seen.has(record.ticketId)) return undefined;
    seen.add(record.ticketId);
    out.push(record);
  }
  return out;
}

function cloneRecord(record: DeferredCheckpoint): DeferredCheckpoint {
  // JSON 深拷贝：检查点全是 JSON 可表达的数据（messages / ToolCall / 任务快照）
  return JSON.parse(JSON.stringify(record)) as DeferredCheckpoint;
}

export class DeferredCheckpointStore {
  /** 落盘路径；不传则是纯内存 store（测试/无状态调用点） */
  readonly filePath?: string;
  /** 加载时发现文件损坏/结构不对/读不出来的说明；正常为空 */
  loadWarning?: string;
  /** 最近一次坏文件备份的实际路径（已存在 .corrupt 时可能带时间戳后缀） */
  lastBackupPath?: string;
  /** 最近一次落盘失败的说明（update/remove 是 best-effort，不抛错；save 会回滚并抛错） */
  lastPersistError?: string;
  private readonly maxRecords: number;
  private readonly now: () => number;
  private readonly records = new Map<string, DeferredCheckpoint>();
  /** 坏文件待备份路径：下一次写入前先重命名，避免覆盖原始数据 */
  private corruptSource?: string;

  constructor(filePath?: string, opts: DeferredCheckpointStoreOptions = {}) {
    this.filePath = filePath;
    this.maxRecords = Math.max(1, Math.floor(opts.maxRecords ?? DEFAULT_MAX_DEFERRED_RECORDS));
    this.now = opts.now ?? (() => Date.now());
    this.load();
  }

  get size(): number {
    return this.records.size;
  }

  has(ticketId: string): boolean {
    return this.records.has(ticketId);
  }

  /** 新建检查点（同 ticketId 覆盖）。落盘失败会回滚并抛错——存不下检查点就不该让任务进入 blocked */
  save(input: DeferredCheckpointInput): DeferredCheckpoint {
    const now = this.now();
    const prev = this.records.get(input.ticketId);
    const record: DeferredCheckpoint = {
      ticketId: input.ticketId,
      tool: input.tool,
      summary: input.summary,
      args: input.args,
      argsHash: hashApprovalArgs(input.args),
      callId: input.callId,
      task: input.task,
      resume: input.resume,
      status: "pending",
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    this.records.set(record.ticketId, record);
    this.trim();
    try {
      this.persist();
    } catch (err) {
      // 回滚内存，保持“save 成功 ⇒ 已落盘”的约定
      if (prev) this.records.set(input.ticketId, prev);
      else this.records.delete(input.ticketId);
      throw err;
    }
    return cloneRecord(record);
  }

  get(ticketId: string): DeferredCheckpoint | undefined {
    const record = this.records.get(ticketId);
    return record ? cloneRecord(record) : undefined;
  }

  /**
   * 更新检查点（决定结果 / 清理标记）。内存先改；落盘失败不抛错（已 blocked 的任务不能因为
   * 磁盘抖动丢掉用户刚做出的决定），记入 lastPersistError，重启后由孤儿清理按失败关闭兜底。
   */
  update(ticketId: string, patch: Partial<Omit<DeferredCheckpoint, "ticketId">>): DeferredCheckpoint | undefined {
    const record = this.records.get(ticketId);
    if (!record) return undefined;
    const next: DeferredCheckpoint = {
      ...record,
      ...patch,
      ticketId: record.ticketId,
      createdAt: record.createdAt,
      updatedAt: this.now(),
    };
    this.records.set(ticketId, next);
    this.trim();
    try {
      this.persist();
      this.lastPersistError = undefined;
    } catch (err) {
      this.lastPersistError = errorMessage(err);
    }
    return cloneRecord(next);
  }

  /** 删除检查点（恢复完成 / 取消 / 失败清理）。返回之前是否存在；落盘失败 best-effort */
  remove(ticketId: string): boolean {
    const existed = this.records.delete(ticketId);
    if (!existed) return false;
    try {
      this.persist();
      this.lastPersistError = undefined;
    } catch (err) {
      this.lastPersistError = errorMessage(err);
    }
    return true;
  }

  /** 按创建时间升序返回全部检查点副本 */
  list(): DeferredCheckpoint[] {
    return [...this.records.values()]
      .sort((a, b) => a.createdAt - b.createdAt || a.ticketId.localeCompare(b.ticketId))
      .map(cloneRecord);
  }

  private trim(): void {
    if (this.records.size <= this.maxRecords) return;
    const all = [...this.records.values()];
    // 优先淘汰最旧的已决定记录；仍超限才淘汰最旧的 pending（保守上限，避免无限增长）
    const victims = [
      ...all.filter((r) => r.status !== "pending").sort((a, b) => a.updatedAt - b.updatedAt),
      ...all.filter((r) => r.status === "pending").sort((a, b) => a.updatedAt - b.updatedAt),
    ];
    let excess = this.records.size - this.maxRecords;
    for (const victim of victims) {
      if (excess <= 0) break;
      if (this.records.delete(victim.ticketId)) excess--;
    }
  }

  private load(): void {
    if (!this.filePath) return;
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return; // 文件不存在视为空
      this.loadWarning = `读取延迟审批检查点失败，按空检查点启动（原文件将在下次写入前备份）：${errorMessage(err)}`;
      this.corruptSource = this.filePath;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.loadWarning = `延迟审批检查点不是合法 JSON，已按空检查点启动（原文件将在下次写入前备份为 .corrupt）：${errorMessage(err)}`;
      this.corruptSource = this.filePath;
      return;
    }
    const records = parseStoreFile(parsed);
    if (!records) {
      this.loadWarning =
        "延迟审批检查点文件结构不符合预期，已按空检查点启动（原文件将在下次写入前备份为 .corrupt）";
      this.corruptSource = this.filePath;
      return;
    }
    for (const record of records) this.records.set(record.ticketId, record);
    this.trim();
  }

  /**
   * 原子落盘：写同目录 tmp（0600）→ fsync → rename；任何一步失败都不动原文件。
   * 坏文件先改名备份为 `.corrupt`（已存在则加时间戳后缀），备份失败则抛错、不写新文件。
   */
  private persist(): void {
    if (!this.filePath) return;
    this.backupCorruptIfNeeded();
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const payload: CheckpointFile = {
      version: 1,
      records: this.list(),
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
}
