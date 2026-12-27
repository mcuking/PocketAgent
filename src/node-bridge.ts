import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import type { PermissionManager } from "./permissions.js";
import type { ToolContext, ToolSpec } from "./tools.js";

/**
 * P21：端云协同执行节点协议。
 *
 * 云端只负责注册、选路与回传结果，不直接访问 Mac 的文件或原生应用；
 * Mac 侧 NodeConnector 主动建立出站 SSE 长连接，收到调用后在本地
 * PermissionManager 与工具沙箱内执行。这里不引入任何第三方依赖。
 */

export const OFFLINE_NODE_MESSAGE = "Mac 本地节点当前离线/合盖，请开盖后再读取本机文件";
export const NODE_LOCAL_TOOL_NAMES = [
  "macos_calendar",
  "macos_reminders",
  "mac_vault_search",
  "mac_vault_read",
] as const;
export type NodeLocalToolName = (typeof NODE_LOCAL_TOOL_NAMES)[number];

export const DEFAULT_NODE_CALL_TIMEOUT_MS = 60_000;
export const DEFAULT_NODE_HEARTBEAT_MS = 15_000;
/** 下行流至少稳定存活这么久才清零失败计数，防止「刚建连就断开」绕过指数退避。 */
export const DEFAULT_NODE_STABLE_SESSION_MS = 5_000;
export const DEFAULT_NODE_RECONNECT = {
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  multiplier: 2,
  jitterRatio: 0.2,
} as const;

// ─────────────────────────── 协议类型与错误 ───────────────────────────

export interface NodeToolDescriptor {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface NodeRegisterRequest {
  /** 可选：断线重连时复用云端分配的 nodeId；不传则由云端生成 */
  nodeId?: string;
  name?: string;
  platform?: string;
  tools: NodeToolDescriptor[];
}

export interface NodeRegistration {
  nodeId: string;
  heartbeatIntervalMs: number;
}

export interface NodeInfo {
  nodeId: string;
  name: string;
  platform: string;
  online: boolean;
  tools: NodeToolDescriptor[];
  registeredAt: number;
  connectedAt?: number;
  lastSeenAt?: number;
}

export interface NodeCallFrame {
  callId: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface NodeExecutionResult {
  nodeId: string;
  callId: string;
  ok: boolean;
  result?: string;
  error?: string;
}

export class NodeBridgeError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "NodeBridgeError";
    this.status = status;
    this.code = code;
  }
}

/** 没有任何在线节点能承接该工具调用；代理工具据此立即返回明确提示，而不是等待。 */
export class NodeOfflineError extends NodeBridgeError {
  constructor(message = OFFLINE_NODE_MESSAGE) {
    super(503, "NODE_OFFLINE", message);
    this.name = "NodeOfflineError";
  }
}

export class NodeToolTimeoutError extends NodeBridgeError {
  constructor(timeoutMs: number) {
    super(504, "NODE_TIMEOUT", `Mac 本地节点响应超时（${timeoutMs}ms），请稍后重试`);
    this.name = "NodeToolTimeoutError";
  }
}

export class NodeRemoteToolError extends NodeBridgeError {
  constructor(detail: string) {
    const safe = detail.slice(0, 2_000);
    super(502, "NODE_TOOL_FAILED", `本地节点执行失败：${safe}`);
    this.name = "NodeRemoteToolError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampText(value: unknown, max: number, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const text = value.trim();
  return text ? text.slice(0, max) : fallback;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 节点通道写对象只依赖最小接口，真实运行时为 http.ServerResponse。 */
export interface NodeStream {
  write(chunk: string): unknown;
  end(): unknown;
  readonly destroyed?: boolean;
  readonly writableEnded?: boolean;
}

interface NodeRecord {
  nodeId: string;
  name: string;
  platform: string;
  tools: Map<string, NodeToolDescriptor>;
  registeredAt: number;
  connectedAt?: number;
  lastSeenAt?: number;
  online: boolean;
  stream?: NodeStream;
  heartbeat?: ReturnType<typeof setInterval>;
}

interface PendingCall {
  callId: string;
  nodeId: string;
  tool: string;
  resolve: (result: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface NodeBridgeHubOptions {
  callTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  /** 只允许白名单中的 Mac 独占工具通过远程通道执行；测试可注入自己的受限集合 */
  allowedTools?: readonly string[];
  maxNodes?: number;
  maxPendingCalls?: number;
  now?: () => number;
}

export interface NodeInvokeOptions {
  timeoutMs?: number;
  /** 指定承接节点；不指定时选最近连接的、提供该工具的在线节点 */
  nodeId?: string;
}

// ─────────────────────────── 云端节点中枢 ───────────────────────────

export class NodeBridgeHub {
  private readonly nodes = new Map<string, NodeRecord>();
  private readonly pending = new Map<string, PendingCall>();
  private readonly allowedTools: Set<string>;
  private readonly callTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  private readonly maxNodes: number;
  private readonly maxPendingCalls: number;
  private readonly now: () => number;
  private closed = false;

  constructor(options: NodeBridgeHubOptions = {}) {
    this.callTimeoutMs = positiveNumber(options.callTimeoutMs, DEFAULT_NODE_CALL_TIMEOUT_MS);
    this.heartbeatIntervalMs = positiveNumber(options.heartbeatIntervalMs, DEFAULT_NODE_HEARTBEAT_MS);
    this.allowedTools = new Set(options.allowedTools ?? NODE_LOCAL_TOOL_NAMES);
    this.maxNodes = Math.max(1, Math.floor(positiveNumber(options.maxNodes, 128)));
    this.maxPendingCalls = Math.max(1, Math.floor(positiveNumber(options.maxPendingCalls, 256)));
    this.now = options.now ?? Date.now;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private assertOpen(): void {
    if (this.closed) throw new NodeBridgeError(503, "NODE_HUB_CLOSED", "节点通道已关闭");
  }

  private validateTools(raw: unknown): Map<string, NodeToolDescriptor> {
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new NodeBridgeError(400, "INVALID_NODE_TOOLS", "节点注册必须声明至少一个本地工具");
    }
    if (raw.length > 64) {
      throw new NodeBridgeError(400, "INVALID_NODE_TOOLS", "节点声明的本地工具数量过多");
    }
    const tools = new Map<string, NodeToolDescriptor>();
    for (const item of raw) {
      if (!isRecord(item) || typeof item.name !== "string" || !item.name) {
        throw new NodeBridgeError(400, "INVALID_NODE_TOOLS", "节点工具描述缺少名称");
      }
      const name = item.name;
      if (!this.allowedTools.has(name)) {
        throw new NodeBridgeError(400, "NODE_TOOL_NOT_ALLOWED", `节点不允许声明工具：${name.slice(0, 80)}`);
      }
      if (tools.has(name)) {
        throw new NodeBridgeError(400, "INVALID_NODE_TOOLS", `节点重复声明工具：${name}`);
      }
      if (item.parameters !== undefined && !isRecord(item.parameters)) {
        throw new NodeBridgeError(400, "INVALID_NODE_TOOLS", `工具 ${name} 的参数 schema 非法`);
      }
      tools.set(name, {
        name,
        description: clampText(item.description, 4_000),
        parameters: (item.parameters as Record<string, unknown> | undefined) ?? { type: "object", properties: {} },
      });
    }
    return tools;
  }

  /** POST /nodes/register：只登记元数据，真正在线要等 SSE 下行流挂载成功。 */
  register(input: unknown): NodeRegistration {
    this.assertOpen();
    if (!isRecord(input)) {
      throw new NodeBridgeError(400, "INVALID_NODE_REGISTER", "节点注册请求必须是 JSON 对象");
    }
    const tools = this.validateTools(input.tools);
    const name = clampText(input.name, 80, "Mac 本地节点");
    const platform = clampText(input.platform, 40, "unknown");
    let nodeId: string;
    if (input.nodeId !== undefined) {
      if (typeof input.nodeId !== "string" || !/^[A-Za-z0-9_-]{8,96}$/.test(input.nodeId)) {
        throw new NodeBridgeError(400, "INVALID_NODE_ID", "节点 ID 格式非法");
      }
      const existing = this.nodes.get(input.nodeId);
      if (!existing) {
        throw new NodeBridgeError(404, "NODE_NOT_FOUND", "云端没有该节点记录，请重新注册");
      }
      // 重连复用同一身份：先让旧会话下线并结束其挂起调用，再更新元数据。
      this.resetConnection(existing, new NodeOfflineError());
      existing.name = name;
      existing.platform = platform;
      existing.tools = tools;
      nodeId = existing.nodeId;
    } else {
      this.makeRoomForNode();
      nodeId = crypto.randomUUID();
      this.nodes.set(nodeId, {
        nodeId,
        name,
        platform,
        tools,
        registeredAt: this.now(),
        online: false,
      });
    }
    return { nodeId, heartbeatIntervalMs: this.heartbeatIntervalMs };
  }

  private makeRoomForNode(): void {
    if (this.nodes.size < this.maxNodes) return;
    for (const rec of this.nodes.values()) {
      if (!rec.online) {
        this.nodes.delete(rec.nodeId);
        if (this.nodes.size < this.maxNodes) return;
      }
    }
    throw new NodeBridgeError(503, "NODE_CAPACITY", "在线节点数量已达上限，请稍后重试");
  }

  /** 清掉某节点当前的流与心跳；不负责结束外部流对象以外的业务。 */
  private resetConnection(rec: NodeRecord, reason: Error): void {
    if (rec.heartbeat) {
      clearInterval(rec.heartbeat);
      rec.heartbeat = undefined;
    }
    const old = rec.stream;
    rec.stream = undefined;
    rec.online = false;
    rec.connectedAt = undefined;
    this.rejectPendingForNode(rec.nodeId, reason);
    if (old && !old.destroyed && !old.writableEnded) {
      try {
        old.end();
      } catch {
        // 旧连接已断开时忽略
      }
    }
  }

  getNode(nodeId: string): NodeInfo | undefined {
    const rec = this.nodes.get(nodeId);
    return rec ? this.snapshot(rec) : undefined;
  }

  listNodes(): NodeInfo[] {
    return [...this.nodes.values()].map((rec) => this.snapshot(rec));
  }

  private snapshot(rec: NodeRecord): NodeInfo {
    return {
      nodeId: rec.nodeId,
      name: rec.name,
      platform: rec.platform,
      online: rec.online,
      tools: [...rec.tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
      registeredAt: rec.registeredAt,
      ...(rec.connectedAt !== undefined ? { connectedAt: rec.connectedAt } : {}),
      ...(rec.lastSeenAt !== undefined ? { lastSeenAt: rec.lastSeenAt } : {}),
    };
  }

  isOnline(nodeId: string): boolean {
    const rec = this.nodes.get(nodeId);
    return Boolean(rec?.online && rec.stream);
  }

  /** GET /nodes/stream：SSE 响应头已由 server 写好，这里挂载并发送 ready。 */
  attachStream(nodeId: string, stream: NodeStream): void {
    this.assertOpen();
    const rec = this.nodes.get(nodeId);
    if (!rec) throw new NodeBridgeError(404, "NODE_NOT_FOUND", "未知节点，请先注册");
    if (stream.destroyed || stream.writableEnded) {
      throw new NodeBridgeError(409, "NODE_STREAM_CLOSED", "节点下行流已关闭");
    }
    if (rec.stream) {
      // 同一节点重新建流：旧连接上的在途调用立即失败，防止结果串线。
      this.resetConnection(rec, new NodeOfflineError());
    }
    rec.stream = stream;
    rec.online = true;
    rec.connectedAt = this.now();
    rec.lastSeenAt = rec.connectedAt;
    try {
      stream.write(`retry: 1000\nevent: ready\ndata: ${JSON.stringify({ nodeId })}\n\n`);
    } catch {
      rec.stream = undefined;
      rec.online = false;
      rec.connectedAt = undefined;
      throw new NodeBridgeError(409, "NODE_STREAM_CLOSED", "节点下行流写入失败");
    }
    const beat = setInterval(() => {
      if (this.closed || rec.stream !== stream) return;
      try {
        stream.write(": ping\n\n");
        rec.lastSeenAt = this.now();
      } catch {
        this.detachStream(nodeId, stream);
      }
    }, this.heartbeatIntervalMs);
    beat.unref?.();
    rec.heartbeat = beat;
  }

  /** 下行流断开（合盖/断网/服务关闭）时立即让该节点所有在途调用失败。 */
  detachStream(nodeId: string, stream?: NodeStream): void {
    const rec = this.nodes.get(nodeId);
    if (!rec) return;
    if (stream && rec.stream !== stream) return;
    this.resetConnection(rec, new NodeOfflineError());
  }

  /** 测试/管理用：主动让某节点下线（真实场景由流 close 事件触发）。 */
  disconnectNode(nodeId: string): void {
    this.detachStream(nodeId);
  }

  private rejectPendingForNode(nodeId: string, reason: Error): void {
    for (const [callId, pending] of [...this.pending]) {
      if (pending.nodeId !== nodeId) continue;
      this.pending.delete(callId);
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
  }

  /**
   * 云端代理工具调用：向选中的在线节点下发 { callId, tool, args } 并等待上行结果。
   * 离线/无节点提供该工具时立刻抛 NodeOfflineError，不创建定时器、不排队。
   */
  invoke(tool: string, args: Record<string, unknown> = {}, options: NodeInvokeOptions = {}): Promise<string> {
    if (this.closed) return Promise.reject(new NodeOfflineError());
    if (typeof tool !== "string" || !tool) {
      return Promise.reject(new NodeBridgeError(400, "INVALID_NODE_TOOL", "节点工具名不能为空"));
    }
    if (!isRecord(args)) {
      return Promise.reject(new NodeBridgeError(400, "INVALID_NODE_ARGS", "节点工具参数必须是对象"));
    }
    let target: NodeRecord | undefined;
    if (options.nodeId !== undefined) {
      const rec = this.nodes.get(options.nodeId);
      if (rec?.online && rec.stream && rec.tools.has(tool)) target = rec;
    } else {
      let bestConnectedAt = -Infinity;
      for (const rec of this.nodes.values()) {
        if (!rec.online || !rec.stream || !rec.tools.has(tool)) continue;
        const at = rec.connectedAt ?? 0;
        if (at >= bestConnectedAt) {
          target = rec;
          bestConnectedAt = at;
        }
      }
    }
    if (!target || !target.stream) return Promise.reject(new NodeOfflineError());
    if (this.pending.size >= this.maxPendingCalls) {
      return Promise.reject(new NodeBridgeError(429, "NODE_BUSY", "Mac 本地节点当前排队调用过多，请稍后重试"));
    }
    const timeoutMs = positiveNumber(options.timeoutMs, this.callTimeoutMs);
    const callId = crypto.randomUUID();
    const stream = target.stream;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(callId)) return;
        reject(new NodeToolTimeoutError(timeoutMs));
      }, timeoutMs);
      this.pending.set(callId, { callId, nodeId: target!.nodeId, tool, resolve, reject, timer });
      const frame: NodeCallFrame = { callId, tool, args };
      try {
        stream.write(`event: call\ndata: ${JSON.stringify(frame)}\n\n`);
      } catch {
        // detachStream 会统一清理并 reject 此调用；若写失败但流对象未触发 detach，这里兜底。
        this.detachStream(target!.nodeId, stream);
        if (this.pending.delete(callId)) {
          clearTimeout(timer);
          reject(new NodeOfflineError());
        }
      }
    });
  }

  /** POST /nodes/result：校验调用归属后兑现对应 invoke。 */
  handleResult(input: unknown): { ok: true; callId: string } {
    this.assertOpen();
    if (!isRecord(input)) {
      throw new NodeBridgeError(400, "INVALID_NODE_RESULT", "节点结果请求必须是 JSON 对象");
    }
    if (typeof input.callId !== "string" || !input.callId) {
      throw new NodeBridgeError(400, "INVALID_NODE_RESULT", "节点结果缺少 callId");
    }
    if (typeof input.ok !== "boolean") {
      throw new NodeBridgeError(400, "INVALID_NODE_RESULT", "节点结果缺少布尔 ok");
    }
    if (input.nodeId !== undefined && typeof input.nodeId !== "string") {
      throw new NodeBridgeError(400, "INVALID_NODE_RESULT", "节点结果 nodeId 格式非法");
    }
    const pending = this.pending.get(input.callId);
    if (!pending) {
      throw new NodeBridgeError(404, "NODE_CALL_NOT_FOUND", "调用不存在、已返回或已超时失效");
    }
    if (input.nodeId !== undefined && input.nodeId !== pending.nodeId) {
      throw new NodeBridgeError(403, "NODE_CALL_MISMATCH", "结果不属于当前执行节点");
    }
    // 先校验成功结果的形状，再消费 pending；非法回包不丢掉仍在等待的调用。
    if (input.ok && input.result !== undefined && typeof input.result !== "string") {
      throw new NodeBridgeError(400, "INVALID_NODE_RESULT", "成功结果的 result 必须是字符串");
    }
    this.pending.delete(pending.callId);
    clearTimeout(pending.timer);
    const rec = this.nodes.get(pending.nodeId);
    if (rec) rec.lastSeenAt = this.now();
    if (input.ok) {
      pending.resolve(typeof input.result === "string" ? input.result : "");
    } else {
      const detail = clampText(input.error, 2_000, "本地节点未返回错误信息");
      pending.reject(new NodeRemoteToolError(detail));
    }
    return { ok: true, callId: pending.callId };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const rec of this.nodes.values()) {
      if (rec.heartbeat) clearInterval(rec.heartbeat);
      rec.heartbeat = undefined;
      const stream = rec.stream;
      rec.stream = undefined;
      rec.online = false;
      rec.connectedAt = undefined;
      if (stream && !stream.destroyed && !stream.writableEnded) {
        try {
          stream.end();
        } catch {
          // ignore closed stream
        }
      }
    }
    for (const [callId, pending] of [...this.pending]) {
      this.pending.delete(callId);
      clearTimeout(pending.timer);
      pending.reject(new NodeOfflineError());
    }
    this.nodes.clear();
  }
}

// ─────────────────────────── Mac 出站连接器 ───────────────────────────

export class NodeConnectorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NodeConnectorConfigError";
  }
}

export class NodeConnectorFatalError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "NodeConnectorFatalError";
    this.status = status;
  }
}

class NodeConnectorHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "NodeConnectorHttpError";
  }
}

export interface ReconnectBackoff {
  initialDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
  jitterRatio: number;
}

/** 第 attempt 次（从 1 开始）重连延迟：initial * multiplier^(attempt-1)，封顶并加抖动。 */
export function computeReconnectDelay(
  attempt: number,
  options: Partial<ReconnectBackoff> = {},
  random: () => number = Math.random,
): number {
  const initial = positiveNumber(options.initialDelayMs, DEFAULT_NODE_RECONNECT.initialDelayMs);
  const max = Math.max(initial, positiveNumber(options.maxDelayMs, DEFAULT_NODE_RECONNECT.maxDelayMs));
  const multiplier = Math.max(1, positiveNumber(options.multiplier, DEFAULT_NODE_RECONNECT.multiplier));
  const jitter = Math.min(1, Math.max(0, typeof options.jitterRatio === "number" ? options.jitterRatio : DEFAULT_NODE_RECONNECT.jitterRatio));
  const exp = Math.max(0, Math.floor(attempt) - 1);
  const base = Math.min(max, initial * Math.pow(multiplier, exp));
  const r = Math.min(1, Math.max(0, random()));
  // jitter=0.2 时在 [0.8*base, 1.2*base] 浮动，但绝不超过 max。
  const delay = base * (1 - jitter + 2 * jitter * r);
  return Math.max(0, Math.round(Math.min(max, delay)));
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 把任意错误/日志文本中的口令替换掉，避免回显到终端、HTTP 错误或状态回调。 */
export function redactNodeSecret(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("[REDACTED]");
}

export function normalizeNodeConnectUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(String(raw ?? "").trim());
  } catch {
    throw new NodeConnectorConfigError("--connect 需要有效的云端地址（例如 https://pa.example.com）");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new NodeConnectorConfigError("--connect 只支持 https://（本机联调可为 http://回环地址）");
  }
  if (parsed.username || parsed.password) {
    throw new NodeConnectorConfigError("云端地址不能内嵌用户名或口令，请使用 --token / POCKETAGENT_TOKEN");
  }
  if (parsed.search || parsed.hash) {
    throw new NodeConnectorConfigError("云端地址不应携带查询串或锚点；访问口令请通过 Authorization 头发送");
  }
  const loopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
  if (parsed.protocol === "http:" && !loopback) {
    throw new NodeConnectorConfigError("非回环地址必须使用 https://，避免访问口令明文传输");
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${path === "/" ? "" : path}`;
}

export type NodeConnectorState = "idle" | "connecting" | "online" | "backoff" | "fatal" | "stopped";

export interface NodeConnectorStatus {
  state: NodeConnectorState;
  nodeId?: string;
  attempt?: number;
  delayMs?: number;
  reason?: string;
}

export type NodeConnectorFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface NodeConnectorOptions {
  /** 云端根地址，如 https://pa.example.com；可包含反向代理路径前缀 */
  connectUrl: string;
  /** 与云端 API 相同的 Bearer Token；只放 Authorization 头 */
  token: string;
  /** 本机真实可执行的 ToolSpec，注册时只上报其名称/说明/参数 schema */
  tools: readonly ToolSpec[];
  permissions: Pick<PermissionManager, "check">;
  toolContext: ToolContext;
  name?: string;
  platform?: string;
  /** 可选：首次注册时可持久化的云端节点 ID，重连时复用 */
  nodeId?: string;
  backoff?: Partial<ReconnectBackoff>;
  fetch?: NodeConnectorFetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  onStatus?: (status: NodeConnectorStatus) => void;
  onError?: (message: string) => void;
  maxRememberedCalls?: number;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.message === "This operation was aborted");
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function parseServerErrorText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) && typeof parsed.error === "string") return parsed.error.slice(0, 500);
  } catch {
    // 非 JSON 时使用截断的纯文本
  }
  return trimmed.slice(0, 300);
}

/**
 * Mac 侧出站连接器：
 *   run() 常驻：register → GET SSE → 收到 call 在本地执行 → POST result；
 *   网络错误/流断开/合盖后按指数退避重连。stop() 立即中止当前请求与等待。
 * 口令只存在实例字段与 Authorization 头，本类从不 console 输出任何内容。
 */
export class NodeConnector {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly tools = new Map<string, ToolSpec>();
  private readonly descriptors: NodeToolDescriptor[];
  private readonly permissions: Pick<PermissionManager, "check">;
  private readonly toolContext: ToolContext;
  private readonly nodeName: string;
  private readonly platform: string;
  private readonly fetchImpl: NodeConnectorFetch;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly onStatus?: (status: NodeConnectorStatus) => void;
  private readonly onError?: (message: string) => void;
  private readonly backoff: Partial<ReconnectBackoff>;
  private readonly maxRememberedCalls: number;
  private readonly abort = new AbortController();
  private activeRun?: Promise<void>;
  private streamAbort?: AbortController;
  private currentStatus: NodeConnectorStatus = { state: "idle" };
  private failureCount = 0;
  private stopRequested = false;
  private readonly inFlight = new Map<string, Promise<NodeExecutionResult>>();
  private readonly completedCalls = new Map<string, NodeExecutionResult>();
  private currentNodeId?: string;

  constructor(options: NodeConnectorOptions) {
    if (!options || typeof options !== "object") throw new NodeConnectorConfigError("缺少节点连接器参数");
    this.baseUrl = normalizeNodeConnectUrl(options.connectUrl);
    const token = typeof options.token === "string" ? options.token.trim() : "";
    if (!token) {
      throw new NodeConnectorConfigError("缺少访问口令：请设置 POCKETAGENT_TOKEN、--token 或 --token-file");
    }
    if (!Array.isArray(options.tools)) throw new NodeConnectorConfigError("本地工具列表无效");
    this.token = token;
    for (const spec of options.tools) {
      if (!spec || typeof spec.name !== "string" || !spec.name || this.tools.has(spec.name)) {
        throw new NodeConnectorConfigError("本地工具列表包含重复或非法名称");
      }
      if (typeof spec.run !== "function" || typeof spec.summarize !== "function") {
        throw new NodeConnectorConfigError(`本地工具 ${spec.name} 定义不完整`);
      }
      this.tools.set(spec.name, spec);
    }
    if (this.tools.size === 0) {
      throw new NodeConnectorConfigError("没有可上报的本地工具，节点无法注册");
    }
    this.descriptors = options.tools.map((spec) => ({
      name: spec.name,
      description: String(spec.description ?? "").slice(0, 4_000),
      parameters: isRecord(spec.parameters) ? spec.parameters : { type: "object", properties: {} },
    }));
    this.permissions = options.permissions;
    this.toolContext = options.toolContext;
    this.nodeName = clampText(options.name, 80, os.hostname() || "Mac 本地节点");
    this.platform = clampText(options.platform, 40, process.platform);
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? abortableSleep;
    this.random = options.random ?? Math.random;
    this.onStatus = options.onStatus;
    this.onError = options.onError;
    this.backoff = options.backoff ?? {};
    this.maxRememberedCalls = Math.max(1, Math.floor(positiveNumber(options.maxRememberedCalls, 1024)));
    this.currentNodeId = options.nodeId;
  }

  get status(): NodeConnectorStatus {
    return { ...this.currentStatus };
  }

  /** 云端分配的当前节点 ID（重连可能复用）；不含任何口令或连接对象。 */
  get nodeId(): string | undefined {
    return this.currentNodeId;
  }

  get advertisedToolNames(): string[] {
    return this.descriptors.map((d) => d.name);
  }

  private setStatus(next: NodeConnectorStatus): void {
    this.currentStatus = { ...next };
    try {
      this.onStatus?.({ ...next });
    } catch {
      // 状态回调异常不得中断节点连接
    }
  }

  private safe(text: string, max = 1_000): string {
    return redactNodeSecret(text, this.token).slice(0, max);
  }

  private reportError(message: string): void {
    try {
      this.onError?.(this.safe(message));
    } catch {
      // 忽略日志回调异常
    }
  }

  /**
   * 启动并常驻运行直到 stop()。可重复调用复用同一个 Promise。
   * 只有不可恢复的配置/鉴权错误才会 reject（错误文本已脱敏）。
   */
  run(): Promise<void> {
    if (this.stopRequested) return Promise.resolve();
    if (!this.activeRun) {
      this.activeRun = this.loop().finally(() => {
        this.activeRun = undefined;
      });
    }
    return this.activeRun;
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.abort.abort();
    this.streamAbort?.abort();
    const running = this.activeRun;
    if (running) await running.catch(() => undefined);
    if (this.currentStatus.state !== "fatal") {
      this.setStatus({ state: "stopped", ...(this.currentNodeId ? { nodeId: this.currentNodeId } : {}) });
    }
  }

  private async loop(): Promise<void> {
    while (!this.abort.signal.aborted) {
      try {
        await this.session();
        if (this.abort.signal.aborted) break;
        throw new Error("节点 SSE 长连接已断开");
      } catch (err) {
        if (this.abort.signal.aborted) break;
        if (err instanceof NodeConnectorFatalError) {
          this.setStatus({ state: "fatal", reason: this.safe(err.message) });
          throw err;
        }
        const attempt = ++this.failureCount;
        const delayMs = computeReconnectDelay(attempt, this.backoff, this.random);
        const reason = this.safe(errorMessage(err));
        this.setStatus({
          state: "backoff",
          ...(this.currentNodeId ? { nodeId: this.currentNodeId } : {}),
          attempt,
          delayMs,
          reason,
        });
        await this.sleep(delayMs, this.abort.signal);
      }
    }
    this.setStatus({ state: "stopped", ...(this.currentNodeId ? { nodeId: this.currentNodeId } : {}) });
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, ...extra };
  }

  private async registerNode(): Promise<string> {
    const payload: NodeRegisterRequest = {
      ...(this.currentNodeId ? { nodeId: this.currentNodeId } : {}),
      name: this.nodeName,
      platform: this.platform,
      tools: this.descriptors,
    };
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/nodes/register`, {
        method: "POST",
        headers: this.authHeaders({ "content-type": "application/json", accept: "application/json" }),
        body: JSON.stringify(payload),
        signal: this.abort.signal,
      });
    } catch (err) {
      if (this.abort.signal.aborted || isAbortError(err)) throw Object.assign(new Error("已停止"), { name: "AbortError" });
      throw new Error(this.safe(`无法连接云端节点入口：${errorMessage(err)}`));
    }
    if (!response.ok) {
      let text = "";
      try {
        text = await response.text();
      } catch {
        // 忽略响应体读取失败
      }
      const detail = this.safe(parseServerErrorText(text));
      if (response.status === 404 && this.currentNodeId) {
        // 云端重启/节点被清理：丢弃旧 ID，下次按新节点注册。
        this.currentNodeId = undefined;
        throw new Error("云端的旧节点记录已失效，将重新注册");
      }
      const err = new NodeConnectorHttpError(
        response.status,
        `节点注册失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`,
      );
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw new NodeConnectorFatalError(this.safe(err.message), response.status);
      }
      throw err;
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new NodeConnectorFatalError("云端节点注册响应不是有效 JSON");
    }
    if (!isRecord(body) || typeof body.nodeId !== "string" || !body.nodeId) {
      throw new NodeConnectorFatalError("云端节点注册响应缺少 nodeId");
    }
    this.currentNodeId = body.nodeId;
    return body.nodeId;
  }

  private async session(): Promise<void> {
    this.setStatus({ state: "connecting", ...(this.currentNodeId ? { nodeId: this.currentNodeId } : {}) });
    const nodeId = await this.registerNode();
    if (this.abort.signal.aborted) return;
    const streamController = new AbortController();
    this.streamAbort = streamController;
    const onStop = () => streamController.abort();
    this.abort.signal.addEventListener("abort", onStop, { once: true });
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}/nodes/stream?nodeId=${encodeURIComponent(nodeId)}`, {
          method: "GET",
          headers: this.authHeaders({ accept: "text/event-stream", "cache-control": "no-cache" }),
          signal: streamController.signal,
        });
      } catch (err) {
        if (this.abort.signal.aborted || isAbortError(err)) return;
        throw new Error(this.safe(`节点下行流连接失败：${errorMessage(err)}`));
      }
      if (!response.ok) {
        let text = "";
        try {
          text = await response.text();
        } catch {
          // ignore
        }
        const detail = this.safe(parseServerErrorText(text));
        if (response.status === 404) this.currentNodeId = undefined;
        const err = new NodeConnectorHttpError(
          response.status,
          `节点下行流连接失败（HTTP ${response.status}）${detail ? `：${detail}` : ""}`,
        );
        if ([400, 401, 403, 404].includes(response.status)) {
          // 404 在下次循环会用新 ID 重新注册；这里作为可恢复错误向上抛。
          if (response.status === 404) throw new Error(this.safe(err.message));
          throw new NodeConnectorFatalError(this.safe(err.message), response.status);
        }
        throw err;
      }
      if (!response.body) throw new Error("节点下行流没有可读响应体");
      const connectedAt = Date.now();
      this.setStatus({ state: "online", nodeId });
      try {
        await this.consumeSse(response.body);
      } finally {
        try {
          await response.body.cancel();
        } catch {
          // 已被取消或已关闭
        }
        if (Date.now() - connectedAt >= DEFAULT_NODE_STABLE_SESSION_MS) {
          // 只有稳定在线过的连接才清零失败计数；网络抖动/休眠后从第 1 次重新退避。
          this.failureCount = 0;
        }
      }
    } finally {
      this.abort.signal.removeEventListener("abort", onStop);
      if (this.streamAbort === streamController) this.streamAbort = undefined;
    }
  }

  private async consumeSse(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (!this.abort.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (!match || match.index === undefined) break;
          const frame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          this.acceptSseFrame(frame);
        }
      }
      buffer += decoder.decode();
      if (!this.abort.signal.aborted && buffer.trim()) {
        // 容错：个别代理在流尾不补空行，最后一块也可作为完整帧处理
        this.acceptSseFrame(buffer);
      }
    } catch (err) {
      if (this.abort.signal.aborted || isAbortError(err)) return;
      throw new Error(this.safe(`节点下行流读取失败：${errorMessage(err)}`));
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  private acceptSseFrame(frame: string): void {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventName = value;
      else if (field === "data") dataLines.push(value);
    }
    if (eventName !== "call" || dataLines.length === 0) return;
    let payload: unknown;
    try {
      payload = JSON.parse(dataLines.join("\n"));
    } catch {
      this.reportError("收到无法解析的节点调用帧，已忽略");
      return;
    }
    void this.receiveCall(payload).catch((err) => this.reportError(`处理节点调用失败：${errorMessage(err)}`));
  }

  private rememberResult(callId: string, result: NodeExecutionResult): void {
    this.completedCalls.set(callId, result);
    while (this.completedCalls.size > this.maxRememberedCalls) {
      const oldest = this.completedCalls.keys().next().value;
      if (oldest === undefined) break;
      this.completedCalls.delete(oldest);
    }
  }

  private async receiveCall(raw: unknown): Promise<void> {
    if (!isRecord(raw) || typeof raw.callId !== "string" || !raw.callId || typeof raw.tool !== "string" || !raw.tool) {
      this.reportError("收到字段不完整的节点调用帧，已忽略");
      return;
    }
    const callId = raw.callId;
    const cached = this.completedCalls.get(callId);
    if (cached) {
      // 同一 callId 重放只重传结果，绝不再次执行本地工具。
      await this.postResult(cached);
      return;
    }
    if (this.inFlight.has(callId)) return;
    if (!isRecord(raw.args)) {
      const invalid: NodeExecutionResult = {
        nodeId: this.currentNodeId ?? "",
        callId,
        ok: false,
        error: "工具参数必须是 JSON 对象",
      };
      this.rememberResult(callId, invalid);
      await this.postResult(invalid);
      return;
    }
    const task = this.executeLocalCall(callId, raw.tool, raw.args)
      .catch((err: unknown): NodeExecutionResult => ({
        // executeLocalCall 已自行兜底；这里防止任何意外拒绝逃逸到调用循环之外，
        // 否则云端收不到结果，只能白等到超时。
        nodeId: this.currentNodeId ?? "",
        callId,
        ok: false,
        error: this.safe(`本地节点执行异常：${errorMessage(err)}`),
      }))
      .then((result) => {
        this.rememberResult(callId, result);
        return result;
      })
      .finally(() => {
        this.inFlight.delete(callId);
      });
    this.inFlight.set(callId, task);
    const result = await task;
    await this.postResult(result);
  }

  private async executeLocalCall(callId: string, tool: string, args: Record<string, unknown>): Promise<NodeExecutionResult> {
    const nodeId = this.currentNodeId ?? "";
    const failed = (error: string): NodeExecutionResult => ({ nodeId, callId, ok: false, error: this.safe(error) });
    const spec = this.tools.get(tool);
    if (!spec) return failed(`本节点未提供工具 ${tool.slice(0, 80)}`);
    let summary: string;
    try {
      summary = spec.summarize(args);
    } catch {
      summary = `${tool}（参数摘要不可用）`;
    }
    let decision: { decision: "allow" | "deny"; reason?: string };
    try {
      decision = await this.permissions.check({ tool, summary, args });
    } catch (err) {
      return failed(`本地权限校验失败：${errorMessage(err)}`);
    }
    // 只有 PermissionManager 明确返回 allow 才执行；always 已由真实权限层
    // 转成会话放行（仍返回 allow），这里绝不自行解释或扩大授权。
    if (!isRecord(decision) || decision.decision !== "allow") {
      // 权限层若返回异常/畸形结果（例如 undefined），同样按拒绝处理；
      // 不能让它抛出到调用循环之外，否则云端只能等到超时而收不到明确拒绝。
      const reason = isRecord(decision) && typeof decision.reason === "string" && decision.reason ? decision.reason : "未获授权";
      return failed(`本地权限拒绝：${reason}`);
    }
    try {
      const output = await spec.run(args, this.toolContext);
      if (typeof output !== "string") return failed("本地工具返回值不是字符串");
      // 工具结果（例如知识库正文）可以比日志长，但仍需先脱敏并设上限。
      return { nodeId, callId, ok: true, result: this.safe(output, 64_000) };
    } catch (err) {
      return failed(`本地工具执行出错：${errorMessage(err)}`);
    }
  }

  private async postResult(result: NodeExecutionResult): Promise<void> {
    if (this.abort.signal.aborted) return;
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/nodes/result`, {
        method: "POST",
        headers: this.authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(result),
        signal: this.abort.signal,
      });
    } catch (err) {
      if (!this.abort.signal.aborted) this.reportError(`回传本地执行结果失败：${errorMessage(err)}`);
      return;
    }
    try {
      await response.text();
    } catch {
      // ignore
    }
    if (!response.ok && response.status !== 404 && response.status !== 409) {
      this.reportError(`云端未接受节点结果（HTTP ${response.status}）`);
    }
  }
}

// ─────────────────────────── CLI: pocketagent node ───────────────────────────

export interface NodeCliOptions {
  connectUrl: string;
  token: string;
  name?: string;
  nodeId?: string;
}

export interface ParsedNodeCli {
  help: boolean;
  options?: NodeCliOptions;
  error?: string;
}

export const NODE_CLI_USAGE = [
  "用法：pocketagent node --connect https://pa.example.com [口令来源] [--name 设备名] [--node-id 上次节点ID]",
  "",
  "在 Mac 本机运行出站执行节点：不需要公网 IP / 端口映射，由本机主动连接云端。",
  "  --connect <url>      云端地址（https://；本机联调允许 http://127.0.0.1 / localhost）",
  "  --token <token>      访问口令（与云端 Bearer Token 相同；会出现在进程参数里，生产建议改用环境变量）",
  "  --token-file <path>  从仅本用户可读的文件读入口令（避免进入 shell 历史/进程参数）",
  "  --name <name>        节点显示名，默认使用本机主机名",
  "  --node-id <id>       可选：上次云端返回的节点 ID，便于断线重连复用身份",
  "  --help               显示帮助",
  "",
  "推荐：POCKETAGENT_TOKEN='<token>' pocketagent node --connect https://pa.example.com",
  "本地 Calendar / Reminders 按本地配置的权限策略执行；终端交互运行时 ask 会弹出本机确认，非交互模式默认拒绝。",
  "本地知识库读取仍受 VaultManager 路径白名单与符号链接逃逸校验约束。",
].join("\n");

type TokenSource = { kind: "none" } | { kind: "inline"; value: string } | { kind: "file"; path: string };

export function parseNodeCliArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): ParsedNodeCli {
  let connectUrl: string | undefined;
  let name: string | undefined;
  let nodeId: string | undefined;
  let tokenSource: TokenSource = { kind: "none" };
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i] ?? "";
    const eq = raw.indexOf("=");
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    const inlineValue = eq > 0 ? raw.slice(eq + 1) : undefined;
    const take = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue;
      i++;
      return argv[i];
    };
    if (flag === "--help" || flag === "-h") {
      help = true;
      continue;
    }
    if (flag === "--connect") {
      connectUrl = take();
      if (!connectUrl) return { help: false, error: "--connect 缺少云端地址" };
      continue;
    }
    if (flag === "--name") {
      name = take();
      if (!name) return { help: false, error: "--name 缺少节点显示名" };
      continue;
    }
    if (flag === "--node-id") {
      nodeId = take();
      if (!nodeId) return { help: false, error: "--node-id 缺少节点 ID" };
      continue;
    }
    if (flag === "--token") {
      const value = take();
      if (!value) return { help: false, error: "--token 缺少访问口令（也可用 POCKETAGENT_TOKEN 或 --token-file）" };
      tokenSource = { kind: "inline", value };
      continue;
    }
    if (flag === "--token-file") {
      const path = take();
      if (!path) return { help: false, error: "--token-file 缺少文件路径" };
      tokenSource = { kind: "file", path };
      continue;
    }
    // 不把原始位置参数写进错误，避免用户误传口令时被终端/日志回显。
    return { help: false, error: `无法识别的参数：${flag.startsWith("-") ? flag.slice(0, 40) : "（位置参数）"}` };
  }
  if (help) return { help: true };
  if (!connectUrl) return { help: false, error: "缺少 --connect <云端地址>" };
  if (nodeId && !/^[A-Za-z0-9_-]{8,96}$/.test(nodeId)) return { help: false, error: "--node-id 格式非法" };
  if (name && name.trim().length > 80) return { help: false, error: "--name 过长（最多 80 字符）" };
  let token = "";
  if (tokenSource.kind === "inline") {
    token = tokenSource.value.trim();
  } else if (tokenSource.kind === "file") {
    try {
      token = fs.readFileSync(tokenSource.path, "utf8").replace(/^\uFEFF/, "").trim();
    } catch {
      return { help: false, error: "无法读取 --token-file 指定的口令文件" };
    }
  } else {
    token = (env.POCKETAGENT_TOKEN ?? "").trim();
  }
  if (!token) {
    return { help: false, error: "缺少访问口令：请设置 POCKETAGENT_TOKEN，或使用 --token-file / --token" };
  }
  return {
    help: false,
    options: {
      connectUrl,
      token,
      ...(name ? { name: name.trim() } : {}),
      ...(nodeId ? { nodeId } : {}),
    },
  };
}

/**
 * `pocketagent node ...` 入口：组装本机真实工具、权限与知识库，然后常驻连接云端。
 * 工具依赖动态导入，避免 node-bridge ↔ tools 的运行时循环依赖。
 */
export async function runNodeCommand(argv: readonly string[]): Promise<void> {
  const line = (text = "") => process.stdout.write(`${text}\n`);
  const fail = (text: string) => process.stderr.write(`${text}\n`);
  const parsed = parseNodeCliArgs(argv);
  if (parsed.help) {
    line(NODE_CLI_USAGE);
    return;
  }
  if (!parsed.options) {
    fail(`pocketagent node: ${parsed.error ?? "参数错误"}`);
    fail("使用 `pocketagent node --help` 查看用法。");
    process.exitCode = 1;
    return;
  }
  const options = parsed.options;
  let connectUrl: string;
  try {
    connectUrl = normalizeNodeConnectUrl(options.connectUrl);
  } catch (err) {
    fail(`pocketagent node: ${redactNodeSecret(errorMessage(err), options.token)}`);
    process.exitCode = 1;
    return;
  }
  if (process.platform !== "darwin") {
    fail("pocketagent node: 本地节点目前仅支持在 macOS 上运行（Calendar / Reminders 需 Apple 系统）");
    process.exitCode = 1;
    return;
  }
  const [{ loadConfig }, { PermissionManager }, toolsModule, { VaultManager }, readline, osModule] = await Promise.all([
    import("./config.js"),
    import("./permissions.js"),
    import("./tools.js"),
    import("./vaults.js"),
    import("node:readline"),
    import("node:os"),
  ]);
  const config = loadConfig();
  const vaults = new VaultManager(config.vaults);
  const localTools = toolsModule.getNodeLocalTools("darwin");
  if (localTools.length === 0) {
    fail("pocketagent node: 没有可用的本机工具");
    process.exitCode = 1;
    return;
  }
  const rl = process.stdin.isTTY ? readline.default.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  let approvalQueue: Promise<unknown> = Promise.resolve();
  const askLocally = (req: { tool: string; summary: string }): Promise<"allow" | "always" | "deny"> => {
    if (!rl) return Promise.resolve("deny");
    const run = () =>
      new Promise<"allow" | "always" | "deny">((resolve) => {
        const ask = () =>
          rl.question(`\n[本地节点审批] ${req.tool}：${req.summary.slice(0, 200)}\n允许本次执行？(y=允许一次 / a=本会话一直允许 / 其他=拒绝) `, (answer) => {
            const a = answer.trim().toLowerCase();
            resolve(a === "y" || a === "yes" ? "allow" : a === "a" || a === "always" ? "always" : "deny");
          });
        // 新一行输入到达时重新渲染当前排队问题；避免并发调用互相覆盖提示。
        ask();
      });
    const next = approvalQueue.then(run, run);
    approvalQueue = next.catch(() => undefined);
    return next;
  };
  const permissions = new PermissionManager(config.permissions, (req) => askLocally(req));
  const toolContext = {
    workspace: config.workspace,
    commandTimeoutMs: config.commandTimeoutMs,
    jobTimeoutMs: config.jobTimeoutMs,
    vaults,
  } as unknown as ToolContext;
  // 本地工具保留原始 ToolSpec；NodeConnector 上报描述并在本地 PermissionManager 下执行。
  const nodeRegistry = new toolsModule.ToolRegistry(localTools);
  const connector = new NodeConnector({
    connectUrl,
    token: options.token,
    tools: nodeRegistry.list(),
    permissions,
    toolContext,
    ...(options.name ? { name: options.name } : { name: osModule.default.hostname() || "Mac 本地节点" }),
    ...(options.nodeId ? { nodeId: options.nodeId } : {}),
    backoff: { initialDelayMs: 500, maxDelayMs: 30_000, multiplier: 2, jitterRatio: 0.2 },
    onStatus: (status) => {
      if (status.state === "online") {
        line(`已连接云端节点通道（nodeId=${status.nodeId ?? "unknown"}，可承接 ${connector.advertisedToolNames.join("、")}）`);
      } else if (status.state === "backoff") {
        line(`节点离线，${status.delayMs ?? 0}ms 后进行第 ${status.attempt ?? 1} 次重连${status.reason ? `：${status.reason}` : ""}`);
      } else if (status.state === "connecting") {
        line("正在注册并连接云端节点通道…");
      } else if (status.state === "fatal") {
        fail(`节点连接失败：${status.reason ?? "不可恢复错误"}`);
      }
    },
    onError: (message) => fail(`[本地节点] ${message}`),
  });
  const stop = () => {
    void connector.stop().finally(() => {
      rl?.close();
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await connector.run();
  } catch (err) {
    // 只输出脱敏后的短错误，不输出堆栈或请求头。
    fail(`pocketagent node: ${redactNodeSecret(errorMessage(err), options.token)}`);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    rl?.close();
  }
}
