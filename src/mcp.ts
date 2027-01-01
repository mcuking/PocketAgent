/**
 * 标准 MCP（Model Context Protocol）客户端 —— P10
 *
 * 零第三方 SDK，基于原生 JSON-RPC 2.0 实现两类主流传输：
 *  1. `stdio`：启动本地 MCP 子进程，通过换行分隔 JSON-RPC 与之通信；
 *  2. `http`（Streamable HTTP）：向远端/本机 MCP HTTP 端点发送 JSON-RPC POST，
 *     兼容直接返回 `application/json` 或 `text/event-stream`（SSE 包裹）两种响应形态。
 *
 * 发现到的外部工具自动转为 `ToolSpec`（命名为 `mcp__<server>__<tool>`）注册进 `ToolRegistry`，
 * 默认权限策略落到 `ask`（除非用户在 `mcpServers.<name>.trust` 显式设为 `allow`），
 * 复用同一套 `PermissionManager` 审批与审计日志。
 *
 * `http` 传输额外具备会话自愈：远端重启使 `Mcp-Session-Id` 失效（HTTP 404，
 * 或明确提示 session 失效的 400）时，自动重新 `initialize` 换取新会话并仅重试一次。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { PermissionAction } from "./config.js";
import type { PermissionManager } from "./permissions.js";
import type { ToolRegistry, ToolSpec } from "./tools.js";

export interface McpServerConfig {
  /** stdio 模式：可执行程序，如 npx / node / uvx */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** http 模式：Streamable HTTP JSON-RPC 地址 */
  url?: string;
  headers?: Record<string, string>;
  /** 该服务下工具的默认信任级别，默认 ask（敏感外部动作需确认） */
  trust?: PermissionAction;
  enabled?: boolean;
  /** 单次调用超时毫秒，默认 30000 */
  timeoutMs?: number;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** HTTP 层状态错误：单独成类型，便于识别「远端重启使会话失效」这类可自愈的失败 */
class McpHttpStatusError extends Error {
  constructor(
    serverName: string,
    readonly status: number,
    detail: string,
  ) {
    super(`MCP HTTP [${serverName}] ${status}: ${detail.slice(0, 200)}`);
    this.name = "McpHttpStatusError";
  }
}

/**
 * 会话失效信号：MCP 规范中远端重启使 `Mcp-Session-Id` 失效返回 404；
 * 部分实现以明确提示 session 失效的 400 表达同一语义。
 */
function isSessionInvalidError(err: unknown): err is McpHttpStatusError {
  return (
    err instanceof McpHttpStatusError &&
    (err.status === 404 || (err.status === 400 && /session/i.test(err.message)))
  );
}

export interface McpConnection {
  readonly serverName: string;
  listTools(): Promise<McpToolDescriptor[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

function formatMcpToolResult(result: unknown): string {
  if (!result || typeof result !== "object") return String(result ?? "");
  const obj = result as {
    isError?: boolean;
    content?: { type?: string; text?: string; mimeType?: string; uri?: string }[];
  };
  const parts: string[] = [];
  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      } else if (block.uri) {
        parts.push(`[resource: ${block.uri}]`);
      } else {
        parts.push(JSON.stringify(block));
      }
    }
  } else {
    parts.push(JSON.stringify(result));
  }
  const body = parts.join("\n").trim() || "（无输出）";
  if (obj.isError) throw new Error(`MCP 工具报错：${body}`);
  return body;
}

// ============================================================================
// 1. Stdio MCP 连接（换行分隔 JSON-RPC 2.0）
// ============================================================================

export class StdioMcpConnection implements McpConnection {
  readonly serverName: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private initialized = false;

  constructor(
    serverName: string,
    private readonly cfg: McpServerConfig,
  ) {
    this.serverName = serverName;
  }

  private async ensureStarted(): Promise<void> {
    if (this.proc && this.initialized) return;
    if (!this.cfg.command) throw new Error(`MCP 服务 "${this.serverName}" 缺少 command 配置`);

    const child = spawn(this.cfg.command, this.cfg.args ?? [], {
      cwd: this.cfg.cwd,
      env: { ...process.env, ...(this.cfg.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = child;

    child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as JsonRpcResponse;
          if (msg.id !== undefined) {
            const waiter = this.pending.get(Number(msg.id));
            if (waiter) {
              clearTimeout(waiter.timer);
              this.pending.delete(Number(msg.id));
              if (msg.error) waiter.reject(new Error(`MCP [${this.serverName}] ${msg.error.message}`));
              else waiter.resolve(msg.result);
            }
          }
        } catch {
          // 忽略非 JSON 日志行
        }
      }
    });

    child.on("exit", (code) => {
      this.proc = null;
      this.initialized = false;
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`MCP 进程 "${this.serverName}" 已退出（code=${code ?? "null"}）`));
      }
      this.pending.clear();
    });

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pocketagent", version: "0.5.0" },
    });
    this.notify("notifications/initialized", {});
    this.initialized = true;
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.proc) return Promise.reject(new Error(`MCP "${this.serverName}" 未启动`));
    const id = this.nextId++;
    const timeoutMs = this.cfg.timeoutMs ?? 30_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP [${this.serverName}] 调用 ${method} 超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    await this.ensureStarted();
    const res = (await this.request("tools/list", {})) as { tools?: McpToolDescriptor[] };
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    await this.ensureStarted();
    const res = await this.request("tools/call", { name, arguments: args });
    return formatMcpToolResult(res);
  }

  async close(): Promise<void> {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    this.initialized = false;
    p.stdin.end();
    p.kill();
  }
}

// ============================================================================
// 2. Streamable HTTP MCP 连接（JSON-RPC POST）
// ============================================================================

export class HttpMcpConnection implements McpConnection {
  readonly serverName: string;
  private nextId = 1;
  private initialized = false;
  private sessionId?: string;

  constructor(
    serverName: string,
    private readonly cfg: McpServerConfig,
  ) {
    this.serverName = serverName;
  }

  /** 低层单次请求：发出一次 JSON-RPC POST 并解析响应，不做任何重试或重握手 */
  private async requestOnce(
    method: string,
    params: Record<string, unknown>,
    isNotification: boolean,
  ): Promise<unknown> {
    if (!this.cfg.url) throw new Error(`MCP 服务 "${this.serverName}" 缺少 url 配置`);
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
      params,
    };
    if (!isNotification) payload.id = this.nextId++;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(this.cfg.headers ?? {}),
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.cfg.timeoutMs ?? 30_000);
    timer.unref?.();

    try {
      const res = await fetch(this.cfg.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;

      if (isNotification) return undefined;
      if (!res.ok) {
        const detail = await res.text();
        throw new McpHttpStatusError(this.serverName, res.status, detail);
      }

      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      const text = await res.text();
      let parsed: JsonRpcResponse | undefined;
      if (ct.includes("text/event-stream")) {
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          try {
            const candidate = JSON.parse(trimmed.slice(5).trim()) as JsonRpcResponse;
            if (candidate.result !== undefined || candidate.error !== undefined) {
              parsed = candidate;
            }
          } catch {
            // 继续读下一帧
          }
        }
      } else {
        parsed = JSON.parse(text) as JsonRpcResponse;
      }

      if (!parsed) throw new Error(`MCP HTTP [${this.serverName}] 未返回有效 JSON-RPC 响应`);
      if (parsed.error) throw new Error(`MCP [${this.serverName}] ${parsed.error.message}`);
      return parsed.result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 带会话自愈的 RPC 入口：仅当此前已建立会话（initialized 且持有 sessionId）时，
   * 捕获到会话失效（404 / 含 session 失效字样的 400）才重置握手状态、重新
   * `ensureInitialized()` 换取新 `Mcp-Session-Id`，并仅重试一次原请求。
   * `allowReinit` 递归时传 false，保证整个链路最多重试一次，端点恒返 404 也不会死循环。
   */
  private async rpc(
    method: string,
    params: Record<string, unknown>,
    isNotification = false,
    allowReinit = true,
  ): Promise<unknown> {
    const hadLiveSession = this.initialized && Boolean(this.sessionId);
    try {
      return await this.requestOnce(method, params, isNotification);
    } catch (err) {
      if (!allowReinit || !hadLiveSession || !isSessionInvalidError(err)) throw err;
      this.initialized = false;
      this.sessionId = undefined;
      await this.ensureInitialized();
      return this.rpc(method, params, isNotification, false);
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pocketagent", version: "0.5.0" },
    });
    await this.rpc("notifications/initialized", {}, true).catch(() => {});
    this.initialized = true;
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    await this.ensureInitialized();
    const res = (await this.rpc("tools/list", {})) as { tools?: McpToolDescriptor[] };
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    await this.ensureInitialized();
    const res = await this.rpc("tools/call", { name, arguments: args });
    return formatMcpToolResult(res);
  }

  async close(): Promise<void> {
    this.initialized = false;
  }
}

// ============================================================================
// 3. McpHub —— 统一管理多个 MCP Server 并转成 PocketAgent ToolSpec
// ============================================================================

function sanitizeName(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "_");
}

export class McpHub {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly connections = new Map<string, { conn: McpConnection; trust: PermissionAction }>();
  private readonly loadedSpecs: { spec: ToolSpec; trust: PermissionAction; server: string }[] = [];
  private readonly lastErrors = new Map<string, string>();

  constructor(configs: Record<string, McpServerConfig> = {}) {
    for (const [name, cfg] of Object.entries(configs)) {
      if (!cfg) continue;
      this.configs.set(name, cfg);
      if (cfg.enabled === false) continue;
      const conn = this.buildConn(name, cfg);
      if (conn) this.connections.set(name, { conn, trust: cfg.trust ?? "ask" });
    }
  }

  private buildConn(name: string, cfg: McpServerConfig): McpConnection | null {
    if (cfg.url?.trim()) return new HttpMcpConnection(name, cfg);
    if (cfg.command?.trim()) return new StdioMcpConnection(name, cfg);
    return null;
  }

  private buildToolSpec(
    serverName: string,
    conn: McpConnection,
    d: McpToolDescriptor,
  ): ToolSpec {
    const qualifiedName = `mcp__${sanitizeName(serverName)}__${sanitizeName(d.name)}`;
    return {
      name: qualifiedName,
      description: `[MCP:${serverName}] ${d.description ?? d.name}`,
      parameters:
        d.inputSchema && typeof d.inputSchema === "object"
          ? d.inputSchema
          : { type: "object", properties: {} },
      summarize: (args) =>
        `调用外部服务 ${serverName}.${d.name}(${JSON.stringify(args).slice(0, 80)})`,
      run: async (args) => conn.callTool(d.name, args),
    };
  }

  /** 连接所有配置的 MCP 服务并发现工具；单个服务连不上只记录告警，绝不拖垮整个启动 */
  async connectAll(onWarn?: (server: string, err: Error) => void): Promise<ToolSpec[]> {
    this.loadedSpecs.length = 0;
    this.lastErrors.clear();
    for (const [serverName, { conn, trust }] of this.connections.entries()) {
      try {
        const descriptors = await conn.listTools();
        for (const d of descriptors) {
          if (!d?.name) continue;
          const spec = this.buildToolSpec(serverName, conn, d);
          this.loadedSpecs.push({ spec, trust, server: serverName });
        }
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        this.lastErrors.set(serverName, e.message);
        onWarn?.(serverName, e);
      }
    }
    return this.loadedSpecs.map((x) => x.spec);
  }

  /** 在线新增、更新或启停一个 MCP 服务，并动态将发现的工具注册/卸载到运行中的 ToolRegistry */
  async upsertServer(
    rawName: string,
    cfg: McpServerConfig,
    registry?: ToolRegistry,
    perms?: PermissionManager,
  ): Promise<{ tools: string[]; error?: string }> {
    const name = rawName.trim();
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(name)) {
      throw new Error("MCP 服务名称需为 1~40 个英文字母、数字、下划线或连字符");
    }
    if (!cfg.url?.trim() && !cfg.command?.trim()) {
      throw new Error("请填写 HTTP 地址（url）或本地启动命令（command）");
    }

    // 清理旧连接与旧注册工具
    const prev = this.connections.get(name);
    if (prev) {
      await prev.conn.close().catch(() => {});
      this.connections.delete(name);
    }
    const prefix = `mcp__${sanitizeName(name)}__`;
    registry?.unregisterByPrefix(prefix);
    for (let i = this.loadedSpecs.length - 1; i >= 0; i--) {
      if (this.loadedSpecs[i].server === name) this.loadedSpecs.splice(i, 1);
    }
    this.lastErrors.delete(name);
    this.configs.set(name, cfg);

    if (cfg.enabled === false) {
      return { tools: [] };
    }

    const conn = this.buildConn(name, cfg);
    if (!conn) return { tools: [] };
    const trust: PermissionAction = cfg.trust ?? "ask";
    this.connections.set(name, { conn, trust });

    try {
      const descriptors = await conn.listTools();
      const names: string[] = [];
      for (const d of descriptors) {
        if (!d?.name) continue;
        const spec = this.buildToolSpec(name, conn, d);
        this.loadedSpecs.push({ spec, trust, server: name });
        registry?.register(spec);
        perms?.setPolicy(spec.name, trust);
        names.push(spec.name);
      }
      return { tools: names };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastErrors.set(name, msg);
      return { tools: [], error: msg };
    }
  }

  async removeServer(rawName: string, registry?: ToolRegistry): Promise<boolean> {
    const name = rawName.trim();
    const existed = this.configs.delete(name) || this.connections.has(name);
    const prev = this.connections.get(name);
    if (prev) {
      await prev.conn.close().catch(() => {});
      this.connections.delete(name);
    }
    this.lastErrors.delete(name);
    registry?.unregisterByPrefix(`mcp__${sanitizeName(name)}__`);
    for (let i = this.loadedSpecs.length - 1; i >= 0; i--) {
      if (this.loadedSpecs[i].server === name) this.loadedSpecs.splice(i, 1);
    }
    return existed;
  }

  getServerDetails(): {
    name: string;
    transport: "http" | "stdio";
    target: string;
    args: string[];
    trust: PermissionAction;
    enabled: boolean;
    tools: string[];
    error: string | null;
  }[] {
    return [...this.configs.entries()].map(([name, cfg]) => {
      const transport = cfg.url?.trim() ? "http" : "stdio";
      const target = cfg.url?.trim() || cfg.command?.trim() || "";
      const tools = this.loadedSpecs.filter((s) => s.server === name).map((s) => s.spec.name);
      return {
        name,
        transport,
        target,
        args: cfg.args ?? [],
        trust: cfg.trust ?? "ask",
        enabled: cfg.enabled !== false,
        tools,
        error: this.lastErrors.get(name) ?? null,
      };
    });
  }

  exportConfig(): Record<string, McpServerConfig> {
    const out: Record<string, McpServerConfig> = {};
    for (const [name, cfg] of this.configs.entries()) {
      out[name] = { ...cfg };
    }
    return out;
  }

  /** 返回各 MCP 工具默认的权限级别（供合并进 PermissionManager） */
  defaultPermissions(): Record<string, PermissionAction> {
    const out: Record<string, PermissionAction> = {};
    for (const item of this.loadedSpecs) {
      out[item.spec.name] = item.trust;
    }
    return out;
  }

  listServers(): { server: string; tools: string[]; trust: PermissionAction }[] {
    return [...this.connections.entries()].map(([server, { trust }]) => ({
      server,
      trust,
      tools: this.loadedSpecs.filter((s) => s.server === server).map((s) => s.spec.name),
    }));
  }

  async closeAll(): Promise<void> {
    for (const { conn } of this.connections.values()) {
      await conn.close().catch(() => {});
    }
  }
}
