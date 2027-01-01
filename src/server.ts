/**
 * 多入口 —— 「统一性」的最后一块
 *
 * 之前只有一个入口：终端。但同一套 Router 可以被任何客户端驱动，
 * 手机、快捷指令、GitHub 事件都不该另写一份 Agent 逻辑。
 *
 * 这里只做三件事，刻意保持零依赖（不引 express / ws）：
 *   1. POST /ingest          投递一句话，立刻返回 taskId（不阻塞）
 *   2. GET  /events          用 SSE 推送任务状态，客户端自己渲染
 *   3. POST /webhook/:thread  接外部事件（IM、CI、脚本）
 *
 * 不用 WebSocket 的原因：单向推送 SSE 就够，且 Node 内置支持；
 * 真需要双向时再加，不必现在为了“看起来完整”手写握手和分帧。
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import type { Router } from "./router.js";
import { isModelRole, type ProviderModelMeta } from "./models.js";
import {
  saveMcpConfigToDisk,
  saveModelsConfigToDisk,
  saveIntakeConfigToDisk,
  saveProactiveConfigToDisk,
  saveVaultsConfigToDisk,
  normalizePublicDomain,
  saveTunnelConfigToDisk,
  TunnelConfigSaveError,
  upsertEnvSecret,
  IntakePolicySchema,
  type PermissionAction,
} from "./config.js";
import type { MemoryLayer } from "./memory-store.js";
import type { LifeDomain, TodoPriority, TodoStatus } from "./todos.js";
import type { ApprovalAnswer, ApprovalBroker } from "./approvals.js";
import type { ImageAttachment, ProviderProtocol } from "./llm.js";
import type { ProactiveConfig, ProactiveNotification } from "./proactive.js";
import {
  normalizeTunnelToken,
  type QuickTunnelManager,
} from "./tunnel.js";
import { expandHome, type VaultAccessMode, type VaultManager } from "./vaults.js";
import { RICH_DOC_EXTS, readDocumentAsText } from "./doc-reader.js";
import type { McpHub, McpServerConfig } from "./mcp.js";
import type { ToolRegistry } from "./tools.js";
import type { PermissionManager } from "./permissions.js";
import type { Task } from "./types.js";
import { createEvent } from "./events.js";
import { NodeBridgeError, NodeBridgeHub } from "./node-bridge.js";
import {
  maskedEndpoint,
  parseProactivePatch,
  ProactiveRequestError,
  restoreProactiveSnapshot,
  sanitizeHeartbeatNotices,
  sanitizeProactiveStatus,
} from "./proactive-admin.js";

// 应用图标与 PWA manifest（原 web-ui.ts 随 SolidJS 重写删除后，由 server 自持有）
const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0f172a"/>
      <stop offset="55%" stop-color="#1e293b"/>
      <stop offset="100%" stop-color="#0d9488"/>
    </linearGradient>
    <linearGradient id="accent" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#2dd4bf"/>
      <stop offset="100%" stop-color="#38bdf8"/>
    </linearGradient>
  </defs>
  <rect width="256" height="256" rx="58" fill="url(#bg)"/>
  <circle cx="128" cy="128" r="74" fill="none" stroke="url(#accent)" stroke-width="14" opacity="0.92"/>
  <circle cx="128" cy="128" r="24" fill="url(#accent)"/>
  <circle cx="178" cy="78" r="13" fill="#f8fafc"/>
</svg>`;

const WEB_MANIFEST_JSON = JSON.stringify(
  {
    name: "PocketAgent 个人助理",
    short_name: "PocketAgent",
    start_url: "/",
    display: "standalone",
    background_color: "#0b1120",
    theme_color: "#0d9488",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
  },
  null,
  2,
);

export interface ServerOptions {
  router: Router;
  /** 监听端口，0 表示随机（测试用） */
  port?: number;
  host?: string;
  /** 访问口令；不传则不校验（只建议在本机回环地址上这么用） */
  token?: string;
  /** 异步远程授权中心（供桌面端与手机端弹出审批卡片并回填决定） */
  approvals?: ApprovalBroker;
  /** 可选公网安全穿透管理器（解决公司 Wi-Fi 隔离与 5G 外网连接） */
  tunnel?: QuickTunnelManager;
  /** 本地多知识库挂载管理器（供设置页可视化挂载/解绑目录） */
  vaults?: VaultManager;
  /** 标准 MCP 客户端中心（供设置页可视化增删/启停外部服务） */
  mcpHub?: McpHub;
  /** 全局工具注册表（新增或移除 MCP 服务时动态同步可用工具） */
  toolRegistry?: ToolRegistry;
  /** 全局权限管理器（新增 MCP 工具时同步写入默认信任策略） */
  permissions?: PermissionManager;
  /** 配置持久化目录（传入后界面修改模型槽位与提供商 Key 会自动落盘；单测不传则仅改内存不污染真机） */
  stateDir?: string;
  /** P21 端云执行节点桥接中心；省略时创建并随本服务关闭的默认实例 */
  nodeBridge?: NodeBridgeHub;
  /** 投递任务时附带的执行参数（工具、权限、步数等） */
  runOptions?: Parameters<Router["planAndSubmit"]>[2];
  /** 是否把任务开始就返回的默认会话名写进响应 */
  defaultThread?: string;
}

export interface ServerHandle {
  url: string;
  port: number;
  /** 当前服务使用的节点桥接中心（默认由 startServer 创建） */
  nodeBridge: NodeBridgeHub;
  /** 向所有在线客户端 SSE 流广播一条主动管家通知 */
  broadcastProactive(notice: ProactiveNotification): void;
  close(): Promise<void>;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "access-control-allow-origin": "*",
  });
  res.end(payload);
}

/** 读取请求体，放宽至 10MB 以支持高清截图与手机拍照 Base64 上传 */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (c: Buffer) => {
      if (rejected) return;
      size += c.length;
      if (size > 10_000_000) {
        rejected = true;
        reject(new Error("请求体超过 10MB"));
        // 吞掉后续数据避免 EPIPE，让客户端能读到我们的 4xx 响应
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!rejected) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!rejected) reject(err);
    });
  });
}

/** P23 设置体有独立小限额，避免用 10MB 上传通道承载凭据配置。 */
function readSmallBody(req: http.IncomingMessage, limit = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let rejected = false;
    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      size += chunk.length;
      if (size > limit) {
        rejected = true;
        reject(new ProactiveRequestError(413, "请求体过大"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!rejected) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!rejected) reject(err);
    });
  });
}

/**
 * 从各种外部形状里抽出正文，同时带上「谁、从哪条信道来的」。
 *
 * 这些字段是 Router 判断回复长度与口径的依据：同一条消息在 IM 群和邮件里
 * 该有不同说法，而正文里通常一个字都没提。各家的字段名不一样——Slack/飞书
 * 用 user，GitHub 用 sender 对象——这里做一次归一，别让上层去猜。
 */
interface Payload {
  text: string;
  thread?: string;
  modelTier?: string;
  images?: ImageAttachment[];
  meta?: Record<string, unknown>;
  /** 来源系统的原始消息 id：重投时它不变，幂等去重靠它 */
  triggerId?: string;
}

function extractPayload(raw: string, contentType: string): Payload {
  const trimmed = raw.trim();
  if (!trimmed) return { text: "" };
  if (!contentType.includes("json")) return { text: trimmed };
  try {
    const body = JSON.parse(trimmed) as Record<string, unknown>;
    const str = (v: unknown): string | undefined =>
      typeof v === "string" && v.trim() ? v.trim() : undefined;

    const thread =
      str(body.thread) ?? str(body.threadId) ?? str(body.channel);
    const modelTier = str(body.modelTier) ?? str(body.model);
    const images: ImageAttachment[] = Array.isArray(body.images)
      ? body.images
          .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
          .map((x) => ({
            url: typeof x.url === "string" ? x.url : undefined,
            base64: typeof x.base64 === "string" ? x.base64 : undefined,
            mediaType: typeof x.mediaType === "string" ? x.mediaType : undefined,
          }))
          .filter((x) => x.url || x.base64)
      : [];

    const senderObj =
      body.sender && typeof body.sender === "object" ? (body.sender as Record<string, unknown>) : undefined;
    const meta: Record<string, unknown> = {};
    const sender =
      str(body.sender) ?? str(body.user) ?? str(body.from) ?? (senderObj ? str(senderObj.login) : undefined);
    if (sender) meta.sender = sender;
    const source = str(body.source);
    if (source) meta.channel = source;
    else if (thread) meta.channel = thread;
    const groupName = str(body.groupName);
    if (groupName) meta.groupName = groupName;
    if (typeof body.bot === "boolean") meta.bot = body.bot;
    else if (sender && /\[bot\]$/i.test(sender)) meta.bot = true;
    if (typeof body.mention === "boolean") meta.mention = body.mention;

    const triggerId = str(body.messageId) ?? str(body.deliveryId) ?? str(body.id);
    const withMeta = Object.keys(meta).length ? meta : undefined;
    const pack = (text: string): Payload => ({
      text,
      thread,
      modelTier,
      ...(images.length > 0 ? { images } : {}),
      meta: withMeta,
      triggerId,
    });

    for (const key of ["text", "message", "content", "body", "title"]) {
      const v = str(body[key]);
      if (v) return pack(v);
    }
    if (images.length > 0) {
      return pack("请查看并分析这张图片");
    }
    // 兼容 {issue:{title,body}} 这类嵌套
    for (const v of Object.values(body)) {
      if (v && typeof v === "object") {
        const nested = v as Record<string, unknown>;
        const title = str(nested.title) ?? "";
        const text = str(nested.body) ?? "";
        if (title || text) return pack(`${title}\n${text}`.trim());
      }
    }
    return { text: "", thread };
  } catch {
    return { text: trimmed };
  }
}

export async function startServer(opts: ServerOptions): Promise<ServerHandle> {
  const { router } = opts;
  const token = opts.token?.trim();
  const nodes = opts.nodeBridge ?? new NodeBridgeHub();
  const sseClients = new Set<http.ServerResponse>();
  /** 2KB 注释垫片：冲破 Cloudflare / Nginx / 运营商反代的 4KB 小包缓冲，确保 SSE 帧 0 延迟送达手机 */
  const ssePad = `:${" ".repeat(2048)}\n`;

  /** 最近推送事件环形缓冲区（供 Android 锁屏后台守护服务低功耗增量拉取提醒、审批与后台任务完成通知） */
  interface PushFeedItem {
    id: number;
    kind: "reminder" | "proactive" | "approval" | "reply";
    title: string;
    body: string;
    threadId?: string;
    at: number;
  }
  let pushSeq = 1;
  const pushFeed: PushFeedItem[] = [];
  const recordPushItem = (item: Omit<PushFeedItem, "id">) => {
    pushFeed.push({ ...item, id: pushSeq++ });
    if (pushFeed.length > 100) pushFeed.splice(0, pushFeed.length - 100);
  };

  const broadcast = (payload: unknown) => {
    const frame = `data: ${JSON.stringify(payload)}\n${ssePad}\n`;
    for (const client of sseClients) client.write(frame);
  };

  const unsubscribe = router.onTaskChange((task: Task) => {
    broadcast({ type: "task", task });
  });
  const unsubReply = router.onReplyMessage((ev) => {
    recordPushItem({
      kind: "reply",
      title: `PocketAgent · #${ev.threadId}`,
      body: ev.text.slice(0, 140),
      threadId: ev.threadId,
      at: ev.at,
    });
    broadcast({
      type: "reply",
      threadId: ev.threadId,
      text: ev.text,
      ...(ev.reasoning ? { reasoning: ev.reasoning } : {}),
      at: ev.at,
    });
  });
  const unsubActivity = router.onActivity((ev) => {
    broadcast(ev);
  });
  const unsubApprovals = opts.approvals?.onEvent((ev) => {
    if (ev.type === "requested") {
      recordPushItem({
        kind: "approval",
        title: `🔒 待你授权：${ev.ticket.tool}`,
        body: ev.ticket.summary.slice(0, 140),
        threadId: ev.ticket.threadId ?? "default",
        at: Date.now(),
      });
    }
    broadcast({
      type: ev.type === "requested" ? "approval_requested" : "approval_resolved",
      ticket: ev.ticket,
    });
  });

  const authorized = (req: http.IncomingMessage, url: URL): boolean => {
    if (!token) return true;
    const header = req.headers.authorization ?? "";
    if (header === `Bearer ${token}`) return true;
    return url.searchParams.get("token") === token;
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers": "Content-Type, Authorization",
        });
        res.end();
        return;
      }

      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;

      // SolidJS 前端：托管 apps/web/dist（由根 npm run build 一并产出）
      const webDistDir = nodePath.resolve(
        nodePath.dirname(fileURLToPath(import.meta.url)),
        "../apps/web/dist",
      );
      const tryStatic = (relPath: string): boolean => {
        try {
          const full = nodePath.join(webDistDir, relPath);
          if (!full.startsWith(webDistDir)) return false;
          const stat = fs.statSync(full);
          if (!stat.isFile()) return false;
          const ext = nodePath.extname(full).toLowerCase();
          const mime =
            ext === ".html" ? "text/html" :
            ext === ".js" ? "application/javascript" :
            ext === ".css" ? "text/css" :
            ext === ".svg" ? "image/svg+xml" :
            ext === ".png" ? "image/png" :
            ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" :
            ext === ".webp" ? "image/webp" :
            ext === ".json" ? "application/json" :
            ext === ".webmanifest" ? "application/manifest+json" :
            ext === ".woff" || ext === ".woff2" ? "font/woff2" :
            "application/octet-stream";
          const body = fs.readFileSync(full);
          res.writeHead(200, {
            "content-type": `${mime}; charset=utf-8`,
            "content-length": body.length,
            "cache-control": relPath.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
          });
          res.end(body);
          return true;
        } catch {
          return false;
        }
      };

      // 静态外壳页面与图标允许先加载（接口请求仍受 Bearer token 鉴权保护）
      if ((path === "/" || path === "/index.html") && req.method === "GET") {
        if (tryStatic("index.html")) return;
        const html =
          '<!DOCTYPE html><html><head><meta charset="utf-8"><title>PocketAgent</title></head><body>' +
          "<p>前端未构建。请运行 <code>npm run build</code>（会一并构建 apps/web）。</p>" +
          "</body></html>";
        res.writeHead(503, {
          "content-type": "text/html; charset=utf-8",
          "content-length": Buffer.byteLength(html),
        });
        res.end(html);
        return;
      }
      // SolidJS 构建产物的静态资源（/assets/* 等）
      if (req.method === "GET" && path.startsWith("/assets/")) {
        if (tryStatic(path.slice(1))) return;
      }
      if (path === "/icon.svg" && req.method === "GET") {
        res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8" });
        res.end(APP_ICON_SVG);
        return;
      }
      if (path === "/app.webmanifest" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/manifest+json; charset=utf-8" });
        res.end(WEB_MANIFEST_JSON);
        return;
      }

      if (path === "/health") {
        json(res, 200, { ok: true, threads: router.listThreads(), mode: router.getPlannerMode() });
        return;
      }

      // P21 节点通道的凭据比普通浏览器 API 更严格：只接受 Authorization
      // 请求头，绝不从 URL 查询串读取口令；未配置口令时直接关闭该通道。
      if (path.startsWith("/nodes/") || path === "/nodes") {
        if (!token) {
          json(res, 503, { error: "节点通道未配置访问口令，已禁用", code: "NODE_AUTH_NOT_CONFIGURED" });
          return;
        }
        if (req.headers.authorization !== `Bearer ${token}`) {
          json(res, 401, { error: "未授权：节点通道需要 Authorization: Bearer <token>", code: "NODE_UNAUTHORIZED" });
          return;
        }
      } else if (!authorized(req, url)) {
        json(res, 401, { error: "未授权：需要 Authorization: Bearer <token>" });
        return;
      }

      // P21：端云协同节点通道。与普通 API 共用同一访问口令；客户端只通过
      // Authorization 头携带 Bearer，节点 ID 可出现在查询串，令牌不进入 URL。
      if (path.startsWith("/nodes/") || path === "/nodes") {
        const respondNodeError = (err: unknown): void => {
          if (res.headersSent) {
            res.end();
            return;
          }
          if (err instanceof NodeBridgeError) {
            json(res, err.status, {
              error: err.message,
              ...(err.code ? { code: err.code } : {}),
            });
            return;
          }
          json(res, 500, { error: "节点请求处理失败", code: "NODE_INTERNAL_ERROR" });
        };
        try {
          if (path === "/nodes/register" && req.method === "POST") {
            let parsed: unknown;
            try {
              parsed = JSON.parse(await readBody(req));
            } catch {
              json(res, 400, { error: "节点注册请求必须是合法 JSON", code: "INVALID_NODE_REQUEST" });
              return;
            }
            json(res, 201, nodes.register(parsed));
            return;
          }
          if (path === "/nodes/stream" && req.method === "GET") {
            const nodeId = (url.searchParams.get("nodeId") ?? "").trim();
            if (!nodeId) {
              json(res, 400, { error: "缺少 nodeId", code: "INVALID_NODE_REQUEST" });
              return;
            }
            if (!nodes.getNode(nodeId) || nodes.isClosed) {
              json(res, 404, { error: "节点不存在或节点中心已关闭", code: "NODE_NOT_FOUND" });
              return;
            }
            req.socket?.setNoDelay?.(true);
            res.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              connection: "keep-alive",
              "x-accel-buffering": "no",
              "access-control-allow-origin": "*",
            });
            res.flushHeaders?.();
            nodes.attachStream(nodeId, res);
            let detached = false;
            const detach = (): void => {
              if (detached) return;
              detached = true;
              nodes.detachStream(nodeId, res);
            };
            res.on("close", detach);
            res.on("error", detach);
            return;
          }
          if (path === "/nodes/result" && req.method === "POST") {
            let parsed: unknown;
            try {
              parsed = JSON.parse(await readBody(req));
            } catch {
              json(res, 400, { error: "节点结果请求必须是合法 JSON", code: "INVALID_NODE_REQUEST" });
              return;
            }
            json(res, 200, nodes.handleResult(parsed));
            return;
          }
          if (path === "/nodes" && req.method === "GET") {
            json(res, 200, { nodes: nodes.listNodes() });
            return;
          }
          json(res, 404, { error: "未知节点路径", code: "NODE_ROUTE_NOT_FOUND" });
        } catch (err) {
          respondNodeError(err);
        }
        return;
      }

      if (path === "/connection" && req.method === "GET") {
        const addr = server.address() as AddressInfo | null;
        const actualPort = addr?.port ?? opts.port ?? 4318;
        const bindHost = opts.host ?? "127.0.0.1";
        const lanUrls: string[] = [];
        const nets = os.networkInterfaces();
        for (const list of Object.values(nets)) {
          for (const iface of list ?? []) {
            if (iface.family === "IPv4" && !iface.internal && !iface.address.startsWith("169.254.")) {
              lanUrls.push(`http://${iface.address}:${actualPort}`);
            }
          }
        }
        json(res, 200, {
          bindHost,
          port: actualPort,
          lanListening: bindHost === "0.0.0.0" || bindHost === "::",
          lanUrls,
          token: token ?? "",
          tunnel: opts.tunnel
            ? opts.tunnel.getStatus()
            : {
                available: false,
                running: false,
                publicUrl: null,
                error: null,
                mode: "quick",
                publicDomain: null,
                tokenConfigured: false,
                tokenMasked: null,
              },
        });
        return;
      }

      if (path === "/connection/tunnel" && req.method === "POST") {
        if (!opts.tunnel) {
          json(res, 400, { error: "当前实例未接入 QuickTunnelManager" });
          return;
        }
        const addr = server.address() as AddressInfo | null;
        const actualPort = addr?.port ?? opts.port ?? 4318;
        let body: { enabled?: boolean };
        try {
          const parsed = JSON.parse((await readBody(req)) || "{}") as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            json(res, 400, { error: "请求体必须是 JSON 对象" });
            return;
          }
          body = parsed as { enabled?: boolean };
        } catch {
          json(res, 400, { error: "请求体不是有效 JSON" });
          return;
        }
        if (body.enabled === false) {
          opts.tunnel.stop();
          json(res, 200, { ok: true, tunnel: opts.tunnel.getStatus() });
          return;
        }
        try {
          const publicUrl = await opts.tunnel.start(actualPort);
          json(res, 200, { ok: true, publicUrl, tunnel: opts.tunnel.getStatus() });
        } catch {
          // 不透传底层异常文本：启动失败只返回 Manager 维护的安全状态。
          json(res, 500, { error: opts.tunnel.getStatus().error ?? "公网穿透隧道启动失败" });
        }
        return;
      }

      // P20：保存在线页面的固定公网域名 + Named Tunnel Token，并热重启隧道。
      // 仅回显掩码；原始 Token 只进入状态目录 .env（0600）与 cloudflared argv，不进 config.json/日志/响应。
      if (path === "/connection/tunnel/config" && req.method === "POST") {
        if (!opts.tunnel) {
          json(res, 400, { error: "当前实例未接入 QuickTunnelManager" });
          return;
        }
        let parsed: unknown;
        try {
          const raw = await readBody(req);
          if (raw.length > 65_536) {
            json(res, 413, { error: "固定隧道配置请求体过大" });
            return;
          }
          parsed = JSON.parse(raw || "{}");
        } catch {
          json(res, 400, { error: "请求体不是有效 JSON" });
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          json(res, 400, { error: "请求体必须是 JSON 对象" });
          return;
        }
        const body = parsed as Record<string, unknown>;
        const allowed = new Set(["publicDomain", "token"]);
        if (Object.keys(body).some((key) => !allowed.has(key))) {
          json(res, 400, { error: "固定隧道配置包含不支持的字段" });
          return;
        }
        if (!Object.prototype.hasOwnProperty.call(body, "publicDomain")) {
          json(res, 400, { error: "缺少 publicDomain（传 null 可关闭固定域名）" });
          return;
        }
        if (
          body.publicDomain !== null &&
          typeof body.publicDomain !== "string"
        ) {
          json(res, 400, { error: "publicDomain 必须是字符串或 null" });
          return;
        }
        const tokenProvided = Object.prototype.hasOwnProperty.call(body, "token");
        if (
          tokenProvided &&
          body.token !== null &&
          typeof body.token !== "string"
        ) {
          json(res, 400, { error: "token 必须是字符串或 null" });
          return;
        }

        let publicDomain: string | null;
        let nextToken: string | null | undefined;
        try {
          publicDomain = normalizePublicDomain(body.publicDomain as string | null);
          nextToken = tokenProvided
            ? normalizeTunnelToken(body.token as string | null)
            : undefined;
        } catch (err) {
          // 校验错误均为固定文案，不回显用户输入
          json(res, 400, { error: err instanceof Error ? err.message : "固定隧道配置格式无效" });
          return;
        }
        if (tokenProvided) {
          try {
            saveTunnelConfigToDisk(publicDomain, { provided: true, value: nextToken ?? null }, opts.stateDir);
          } catch (err) {
            const stage = err instanceof TunnelConfigSaveError ? err.stage : "token";
            json(res, 500, {
              error:
                stage === "domain"
                  ? "保存固定域名配置失败，请检查状态目录写入权限"
                  : stage === "rollback"
                    ? "保存 Cloudflare 隧道令牌失败，且固定域名配置回滚失败，请检查状态目录后重试"
                    : "保存 Cloudflare 隧道令牌失败，请检查状态目录写入权限",
            });
            return;
          }
        } else {
          try {
            saveTunnelConfigToDisk(publicDomain, { provided: false, value: null }, opts.stateDir);
          } catch {
            json(res, 500, { error: "保存固定域名配置失败，请检查状态目录写入权限" });
            return;
          }
        }

        try {
          const result = await opts.tunnel.applyNamedSettings({
            publicDomain,
            ...(tokenProvided ? { token: nextToken ?? null } : {}),
          });
          json(res, 200, {
            ok: true,
            changed: result.changed,
            restarted: result.restarted,
            publicUrl: result.publicUrl,
            saved: true,
            tunnel: opts.tunnel.getStatus(),
          });
        } catch {
          // 配置已安全落盘；热启动失败只返回安全状态，不返回底层异常细节或 Token
          const status = opts.tunnel.getStatus();
          json(res, 502, {
            ok: false,
            changed: true,
            restarted: false,
            saved: true,
            error: status.error ?? "隧道配置已保存，但热重启失败",
            tunnel: status,
          });
        }
        return;
      }

      // 准入策略配置面：查询当前策略与近期判定；运行时更新并在校验生效后写回 config.json。
      // 未配置过 intake 的实例返回 DEFAULT_INTAKE（mode "auto"，无名单无规则）。
      if (path === "/intake" && req.method === "GET") {
        json(res, 200, { policy: router.getIntake(), recent: router.recentIntake(50) });
        return;
      }

      if (path === "/intake" && req.method === "POST") {
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse((await readSmallBody(req)) || "{}");
        } catch (err) {
          json(res, err instanceof ProactiveRequestError ? err.status : 400, {
            error: err instanceof ProactiveRequestError ? err.message : "请求体必须是合法 JSON",
          });
          return;
        }
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          json(res, 400, { error: "请求体必须是 JSON 对象（准入策略）" });
          return;
        }
        // 结构校验（zod 严格模式）：坏结构 400，不触及运行中策略
        const shape = IntakePolicySchema.safeParse(parsedBody);
        if (!shape.success) {
          const issue = shape.error.issues[0];
          const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
          json(res, 400, { error: `准入策略结构不合法（${where}${issue?.message ?? "未知问题"}）` });
          return;
        }
        // 规则自检 + 生效：坏规则抛错 400，运行中策略保持不变
        let applied: { version: string; affected: string[] };
        try {
          applied = router.setIntake(shape.data);
        } catch (err) {
          json(res, 400, { error: err instanceof Error ? err.message : "准入规则校验未通过" });
          return;
        }
        // 校验生效后写回 config.json（0600 原子替换）；未注入 stateDir 时只改内存（单测不污染真机）
        let persisted = false;
        if (opts.stateDir) {
          try {
            saveIntakeConfigToDisk(router.getIntake(), opts.stateDir);
            persisted = true;
          } catch {
            json(res, 500, { error: "准入策略已生效，但写回 config.json 失败，请检查状态目录写入权限" });
            return;
          }
        }
        json(res, 200, {
          ok: true,
          policy: router.getIntake(),
          version: applied.version,
          affected: applied.affected,
          persisted,
        });
        return;
      }

      // 任务状态流
      if (path === "/events" && req.method === "GET") {
        req.socket?.setNoDelay?.(true);
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
          "x-accel-buffering": "no",
          "access-control-allow-origin": "*",
        });
        res.flushHeaders?.();
        res.write(`${ssePad}retry: 3000\n\n`);
        sseClients.add(res);
        // 心跳，别让中间代理把连接掐了
        const beat = setInterval(() => res.write(": ping\n\n"), 15_000);
        beat.unref?.();
        req.on("close", () => {
          clearInterval(beat);
          sseClients.delete(res);
        });
        return;
      }

      if (path === "/tasks" && req.method === "GET") {
        json(res, 200, {
          tasks: router.listTasks().map((t) => ({
            id: t.id,
            threadId: t.threadId,
            originThreadId: t.originThreadId,
            goal: t.goal,
            status: t.status,
            result: t.result,
            modelTier: t.modelTier,
            modelUsed: t.modelUsed,
            ...(t.waitingFor ? { waitingFor: t.waitingFor } : {}),
            updatedAt: t.updatedAt,
          })),
          interrupted: router.listInterrupted(),
        });
        return;
      }

      if (path === "/threads" && req.method === "GET") {
        json(res, 200, {
          threads: router.listThreads(),
          threadModels: router.listThreadModels(),
        });
        return;
      }

      // ======================================================================
      // P12：客户端会话同步（/sessions）、任务操控与远程审批（/approvals）
      // ======================================================================

      if (path === "/sessions" && req.method === "GET") {
        json(res, 200, {
          sessions: router.listSessionSummaries(),
          archivedThreads: router.listArchivedSessions(),
          threadModels: router.listThreadModels(),
        });
        return;
      }

      const sessionArchive = path.match(/^\/sessions\/([^/]+)\/archive$/);
      if (sessionArchive && req.method === "POST") {
        const th = decodeURIComponent(sessionArchive[1]);
        const body = JSON.parse((await readBody(req)) || "{}") as { archived?: boolean };
        const targetArchived = body.archived !== false;
        const ok = router.setSessionArchived(th, targetArchived);
        if (!ok) {
          json(res, 400, { error: th === "default" ? "默认主会话不能归档" : "无效的会话名称" });
          return;
        }
        json(res, 200, {
          ok: true,
          threadId: th,
          archived: router.isSessionArchived(th),
          archivedThreads: router.listArchivedSessions(),
        });
        return;
      }

      const sessionRename = path.match(/^\/sessions\/([^/]+)\/rename$/);
      if (sessionRename && req.method === "POST") {
        const oldTh = decodeURIComponent(sessionRename[1]);
        const body = JSON.parse((await readBody(req)) || "{}") as { newThreadId?: string };
        const resRename = router.renameSession(oldTh, body.newThreadId ?? "");
        if (!resRename.ok) {
          json(res, 400, { error: resRename.error });
          return;
        }
        json(res, 200, {
          ok: true,
          oldThreadId: oldTh,
          newThreadId: (body.newThreadId ?? "").trim().replace(/^#+\s*/, ""),
        });
        return;
      }

      // P17：一键将会话完整对话（含折叠思考过程）导出为 Markdown 文档
      const sessionExport = path.match(/^\/sessions\/([^/]+)\/export$/);
      if (sessionExport && req.method === "GET") {
        const th = decodeURIComponent(sessionExport[1]);
        const msgs = router.getConversation(th);
        const exportTime = new Date().toLocaleString("zh-CN", { hour12: false });
        const blocks = [
          `# PocketAgent 会话记录 · #${th}`,
          "",
          `> 导出时间：${exportTime} · 共 ${msgs.length} 条消息`,
          "",
          "---",
          "",
        ];
        for (const m of msgs) {
          const who = m.role === "user" ? "🧑 用户" : "🤖 PocketAgent";
          const ts = m.at ? ` (${new Date(m.at).toLocaleString("zh-CN", { hour12: false })})` : "";
          blocks.push(`### ${who}${ts}`, "");
          if (m.reasoning?.trim()) {
            blocks.push(
              "<details><summary>💭 深度思考过程</summary>",
              "",
              m.reasoning.trim(),
              "",
              "</details>",
              "",
            );
          }
          blocks.push((m.content ?? "").trim(), "");
        }
        const md = blocks.join("\n");
        const safeFile = th.replace(/[^\w\u4e00-\u9fa5.-]/g, "_");
        res.writeHead(200, {
          "content-type": "text/markdown; charset=utf-8",
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`PocketAgent-${safeFile}.md`)}`,
          "access-control-allow-origin": "*",
        });
        res.end(md);
        return;
      }

      const sessionDetail = path.match(/^\/sessions\/([^/]+)$/);
      if (sessionDetail && req.method === "GET") {
        const th = decodeURIComponent(sessionDetail[1]);
        json(res, 200, {
          threadId: th,
          busy: router.isThreadBusy(th),
          thinkingDetail: router.getThreadThinking(th) ?? null,
          streaming: router.getThreadStreaming(th),
          archived: router.isSessionArchived(th),
          messages: router.getConversation(th),
        });
        return;
      }
      if (sessionDetail && req.method === "DELETE") {
        const th = decodeURIComponent(sessionDetail[1]);
        const delRes = router.deleteSession(th);
        if (!delRes.ok) {
          json(res, 400, { error: delRes.error });
          return;
        }
        json(res, 200, { ok: true, threadId: th });
        return;
      }

      // 聚合轻量同步接口：供公网穿透/移动网络下一次请求拿齐消息、思考进度、任务与待批卡片
      if (path === "/sync" && req.method === "GET") {
        const th = url.searchParams.get("thread")?.trim() || "default";
        json(res, 200, {
          threadId: th,
          busy: router.isThreadBusy(th),
          thinkingDetail: router.getThreadThinking(th) ?? null,
          streaming: router.getThreadStreaming(th),
          threadModels: router.listThreadModels(),
          archivedThreads: router.listArchivedSessions(),
          messages: router.getConversation(th),
          tasks: router.listTasks().filter((t) => !t.hidden).map((t) => ({
            id: t.id,
            threadId: t.threadId,
            originThreadId: t.originThreadId,
            goal: t.goal,
            status: t.status,
            modelUsed: t.modelUsed,
            ...(t.waitingFor ? { waitingFor: t.waitingFor } : {}),
            // 运行中/等审批的任务附最近几步轻量轨迹（不含 output 原文），
            // 供客户端在 450ms 轮询里展示「进行到哪一步」；已完成任务不带，保持载荷精简
            ...(t.status === "running" || t.status === "blocked"
              ? {
                  recentSteps: router.getTrace(t.id, 5).map((s) => ({
                    at: s.at,
                    kind: s.kind,
                    name: s.name,
                    summary: s.summary,
                    ...(s.failed ? { failed: true } : {}),
                  })),
                }
              : {}),
            updatedAt: t.updatedAt,
          })),
          pendingApprovals: opts.approvals?.listPending() ?? [],
        });
        return;
      }

      // 增量通知流接口：供 Android 前台保活服务在手机锁屏/切后台期间轻量轮询并弹出震动通知
      if (path === "/notifications" && req.method === "GET") {
        const since = Number(url.searchParams.get("since") ?? 0);
        const kindsRaw = url.searchParams.get("kinds")?.trim();
        const allowedKinds = kindsRaw
          ? new Set(kindsRaw.split(",").map((s) => s.trim()))
          : null;
        const items = pushFeed.filter(
          (it) => it.at > since && (!allowedKinds || allowedKinds.has(it.kind)),
        );
        json(res, 200, {
          serverTime: Date.now(),
          items,
        });
        return;
      }

      const taskAction = path.match(/^\/tasks\/([^/]+)\/(cancel|steer)$/);
      if (taskAction && req.method === "POST") {
        const taskId = decodeURIComponent(taskAction[1]);
        const act = taskAction[2];
        if (act === "cancel") {
          const ok = router.abortTask(taskId, "用户在客户端中止了任务");
          json(res, ok ? 200 : 404, { ok });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as { note?: string };
        const note = typeof body.note === "string" ? body.note.trim() : "";
        if (!note) {
          json(res, 400, { error: "需要提供 note" });
          return;
        }
        const ok = router.guideTask(taskId, note) || router.steerTask(taskId, note);
        json(res, ok ? 200 : 404, { ok });
        return;
      }

      if (path === "/approvals" && req.method === "GET") {
        json(res, 200, {
          pending: opts.approvals?.listPending() ?? [],
          recent: opts.approvals?.listRecent(15) ?? [],
        });
        return;
      }

      const apprMatch = path.match(/^\/approvals\/([^/]+)$/);
      if (apprMatch && req.method === "POST") {
        if (!opts.approvals) {
          json(res, 400, { error: "当前实例未启用远程审批中心" });
          return;
        }
        const id = decodeURIComponent(apprMatch[1]);
        const body = JSON.parse((await readBody(req)) || "{}") as { decision?: string };
        const d = body.decision;
        if (d !== "allow" && d !== "always" && d !== "deny") {
          json(res, 400, { error: "decision 必须是 allow / always / deny" });
          return;
        }
        const resolved = opts.approvals.decide(id, d as ApprovalAnswer);
        if (!resolved) {
          json(res, 404, { error: "未找到待处理的审批单（可能已过期或已处理）" });
          return;
        }
        json(res, 200, { ok: true, ticket: resolved });
        return;
      }

      if (path === "/models" && req.method === "GET") {
        const hub = router.getModelHub();
        if (!hub) {
          json(res, 200, {
            roles: {},
            threadModels: router.listThreadModels(),
            providers: [],
            models: [],
          });
          return;
        }
        const refresh = url.searchParams.get("refresh") === "1";
        const provider = url.searchParams.get("provider") || undefined;
        const models = refresh
          ? await hub.discoverModels({ provider, refresh: true })
          : hub.listConfiguredModels(provider);
        json(res, 200, {
          roles: hub.getRoles(),
          threadModels: router.listThreadModels(),
          providers: hub.listProviders(),
          models,
        });
        return;
      }

      if (path === "/model" && req.method === "POST") {
        const raw = await readBody(req);
        let body: { role?: string; thread?: string; model?: string | string[] };
        try {
          body = JSON.parse(raw || "{}") as {
            role?: string;
            thread?: string;
            model?: string | string[];
          };
        } catch {
          json(res, 400, { error: "请求体必须是合法 JSON" });
          return;
        }
        if (body.thread && body.thread.trim()) {
          const spec = Array.isArray(body.model) ? body.model[0] : body.model;
          router.setThreadModel(body.thread.trim(), spec);
          json(res, 200, {
            ok: true,
            scope: "thread",
            thread: body.thread.trim(),
            model: router.getThreadModel(body.thread.trim()) ?? null,
          });
          return;
        }
        const hub = router.getModelHub();
        if (!hub) {
          json(res, 400, { error: "当前实例未接入 ModelHub，无法切换全局角色槽位" });
          return;
        }
        const roleName = body.role?.trim() || "smart";
        if (!isModelRole(roleName)) {
          json(res, 400, { error: `未知的模型角色 "${roleName}"` });
          return;
        }
        if (!body.model || (Array.isArray(body.model) && body.model.length === 0)) {
          json(res, 400, { error: "需要提供 model（字符串或主备模型数组）" });
          return;
        }
        try {
          const chain = hub.setRole(roleName, body.model);
          if (opts.stateDir) saveModelsConfigToDisk(hub.exportModelsConfig(), opts.stateDir);
          json(res, 200, { ok: true, scope: "role", role: roleName, chain });
        } catch (err) {
          json(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      // ======================================================================
      // P14：可视化模型提供商与 API Key 热配置中心（/providers）
      // ======================================================================

      if (path === "/providers" && req.method === "GET") {
        const hub = router.getModelHub();
        if (!hub) {
          json(res, 200, { defaultProvider: null, providers: [], roles: {} });
          return;
        }
        json(res, 200, {
          defaultProvider: hub.getDefaultProvider() ?? null,
          providers: hub.getProviderDetails(),
          roles: hub.getRoles(),
        });
        return;
      }

      if (path === "/providers/test" && req.method === "POST") {
        const hub = router.getModelHub();
        if (!hub) {
          json(res, 400, { error: "当前实例未启用 ModelHub" });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as {
          protocol?: ProviderProtocol;
          baseUrl?: string;
          apiKey?: string;
          apiKeyEnv?: string;
          model?: string;
        };
        if (!body.baseUrl?.trim() || !body.model?.trim()) {
          json(res, 400, { error: "请填写接口地址（baseUrl）与至少一个模型 ID" });
          return;
        }
        const testRes = await hub.testProviderConnection({
          protocol: body.protocol,
          baseUrl: body.baseUrl,
          apiKey: body.apiKey,
          apiKeyEnv: body.apiKeyEnv,
          model: body.model,
        });
        json(res, 200, testRes);
        return;
      }

      if (path === "/providers" && req.method === "POST") {
        const hub = router.getModelHub();
        if (!hub) {
          json(res, 400, { error: "当前实例未启用 ModelHub" });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as {
          name?: string;
          protocol?: ProviderProtocol;
          baseUrl?: string;
          apiKeyEnv?: string;
          apiKey?: string;
          models?: (string | ProviderModelMeta)[];
          setDefault?: boolean;
          applyToRoles?: boolean;
        };
        const name = (body.name ?? "").trim();
        if (!name) {
          json(res, 400, { error: "请填写提供商标识（如 deepseek、claude、openai）" });
          return;
        }
        const envName =
          body.apiKeyEnv?.trim() ||
          `${name.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_API_KEY`;
        try {
          // 若前端传入了新密钥（非空），安全写入 ~/.pocketagent/.env（0600 权限）并热注入内存，绝不写进 config.json
          if (typeof body.apiKey === "string" && body.apiKey.trim()) {
            if (opts.stateDir) upsertEnvSecret(envName, body.apiKey.trim(), opts.stateDir);
            hub.setSecretEnv(envName, body.apiKey.trim());
          }
          const parsedModels: ProviderModelMeta[] = (body.models ?? [])
            .map((m) => (typeof m === "string" ? { id: m.trim() } : m))
            .filter((m) => m?.id?.trim());
          hub.upsertProvider(
            name,
            {
              protocol: body.protocol ?? "openai-completions",
              baseUrl: body.baseUrl ?? "",
              apiKeyEnv: envName,
              models: parsedModels,
            },
            { setDefault: body.setDefault, applyToRoles: body.applyToRoles },
          );
          if (opts.stateDir) saveModelsConfigToDisk(hub.exportModelsConfig(), opts.stateDir);
          json(res, 200, {
            ok: true,
            providers: hub.getProviderDetails(),
            roles: hub.getRoles(),
          });
        } catch (err) {
          json(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const providerDelete = path.match(/^\/providers\/([^/]+)$/);
      if (providerDelete && req.method === "DELETE") {
        const hub = router.getModelHub();
        if (!hub) {
          json(res, 400, { error: "当前实例未启用 ModelHub" });
          return;
        }
        const name = decodeURIComponent(providerDelete[1]);
        const removed = hub.removeProvider(name);
        if (!removed) {
          json(res, 404, { error: `未找到提供商 ${name}` });
          return;
        }
        if (opts.stateDir) saveModelsConfigToDisk(hub.exportModelsConfig(), opts.stateDir);
        json(res, 200, {
          ok: true,
          providers: hub.getProviderDetails(),
          roles: hub.getRoles(),
        });
        return;
      }

      if (path === "/usage" && req.method === "GET") {
        const hub = router.getModelHub();
        json(
          res,
          200,
          hub
            ? hub.getUsage()
            : {
                totalCalls: 0,
                totalErrors: 0,
                totalFallbacks: 0,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                byModel: [],
              },
        );
        return;
      }

      if (path === "/persona" && req.method === "GET") {
        const store = router.getMemoryStore();
        if (!store) {
          json(res, 200, {
            stats: { persona: 0, episodic: 0, semantic: 0, superseded: 0 },
            persona: [],
          });
          return;
        }
        json(res, 200, {
          stats: store.stats(),
          persona: store.list({ layer: "persona", limit: 50 }),
        });
        return;
      }

      if (path === "/memories" && req.method === "GET") {
        const store = router.getMemoryStore();
        if (!store) {
          json(res, 200, { memories: [] });
          return;
        }
        const historyKey = url.searchParams.get("history")?.trim();
        if (historyKey) {
          json(res, 200, { history: store.historyOf(historyKey) });
          return;
        }
        const q = url.searchParams.get("q")?.trim() || "";
        const layerRaw = url.searchParams.get("layer")?.trim();
        const layer: MemoryLayer | undefined =
          layerRaw === "persona" || layerRaw === "episodic" || layerRaw === "semantic"
            ? layerRaw
            : undefined;
        const category = url.searchParams.get("category")?.trim() || undefined;
        const includeSuperseded = url.searchParams.get("includeSuperseded") === "1";
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50)));
        // P19：预取远程查询向量并显式传递（免共享状态依赖），失败自动降级本地哈希
        const queryVector = q ? await store.primeQueryVector(q) : null;
        const memories = q
          ? store.search({ query: q, layer, category, includeSuperseded, limit, queryVector })
          : store.list({ layer, category, includeSuperseded, limit });
        json(res, 200, { memories });
        return;
      }

      if (path === "/memories" && req.method === "POST") {
        const store = router.getMemoryStore();
        if (!store) {
          json(res, 400, { error: "当前实例未接入 PersonalMemoryStore" });
          return;
        }
        const raw = await readBody(req);
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(raw || "{}") as Record<string, unknown>;
        } catch {
          json(res, 400, { error: "请求体必须是合法 JSON" });
          return;
        }
        const layerRaw = String(body.layer ?? "semantic").trim();
        const layer: MemoryLayer =
          layerRaw === "persona" || layerRaw === "episodic" || layerRaw === "semantic"
            ? layerRaw
            : "semantic";
        const key = typeof body.key === "string" ? body.key.trim() : "";
        const content = typeof body.content === "string" ? body.content.trim() : "";
        if (!key || !content) {
          json(res, 400, { error: "需要提供非空的 key 与 content" });
          return;
        }
        const result = store.upsert({
          layer,
          category: typeof body.category === "string" ? body.category : undefined,
          scope: typeof body.scope === "string" ? body.scope : undefined,
          key,
          content,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          supersedesKey: typeof body.supersedesKey === "string" ? body.supersedesKey : undefined,
          source: "explicit",
          confidence: 1.0,
        });
        json(res, 200, { ok: true, ...result });
        return;
      }

      // P19：一键重建语义向量索引
      if (path === "/memories/reindex" && req.method === "POST") {
        const store = router.getMemoryStore();
        if (!store) {
          json(res, 400, { error: "当前实例未接入 PersonalMemoryStore" });
          return;
        }
        const hub = router.getModelHub();
        if (!hub) {
          json(res, 400, { error: "当前实例未启用 ModelHub" });
          return;
        }
        const embSpec = hub.getEmbeddingSpec();
        if (!embSpec) {
          json(res, 400, {
            error:
              "未配置 embedding 槽位模型。请在 config.json 的 models.roles.embedding 填入 provider/model（如 siliconflow/BAAI/bge-m3），或在设置页挂载含 embedding 模型的 provider 后重试。",
          });
          return;
        }
        const specName = embSpec.spec;
        try {
          const t0 = Date.now();
          const updated = await store.reindexEmbeddings(
            async (texts) => hub.embed(texts),
            specName,
          );
          json(res, 200, {
            ok: true,
            spec: specName,
            updated,
            dims: store.getEmbeddingDims(),
            elapsedMs: Date.now() - t0,
          });
        } catch (err) {
          json(res, 500, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      // P19：查询当前语义向量引擎状态（spec / dims / 是否已配置远端）
      if (path === "/memories/embedding-status" && req.method === "GET") {
        const store = router.getMemoryStore();
        const hub = router.getModelHub();
        const spec = store?.getEmbeddingSpec() ?? "local-hash-128";
        const dims = store?.getEmbeddingDims() ?? 128;
        const remote = hub?.getEmbeddingSpec() ?? null;
        json(res, 200, {
          spec,
          dims,
          remoteConfigured: Boolean(remote),
          remoteSpec: remote?.spec ?? null,
        });
        return;
      }

      const memDelMatch = path.match(/^\/memories\/(.+)$/);
      if (
        (memDelMatch && req.method === "DELETE") ||
        (path === "/memories/forget" && req.method === "POST")
      ) {
        const store = router.getMemoryStore();
        if (!store) {
          json(res, 400, { error: "当前实例未接入 PersonalMemoryStore" });
          return;
        }
        let idOrKey = memDelMatch ? decodeURIComponent(memDelMatch[1]) : "";
        if (!idOrKey) {
          const raw = await readBody(req);
          try {
            const body = JSON.parse(raw || "{}") as { idOrKey?: string; id?: string; key?: string };
            idOrKey = body.idOrKey ?? body.id ?? body.key ?? "";
          } catch {
            idOrKey = raw.trim();
          }
        }
        if (!idOrKey.trim()) {
          json(res, 400, { error: "需要提供要删除的记忆 id 或 key" });
          return;
        }
        const removed = store.forget(idOrKey.trim());
        json(res, 200, { ok: true, removed });
        return;
      }

      // ======================================================================
      // P15：可视化本地知识库挂载（/vaults）与 MCP 外部工具管理（/mcp）
      // ======================================================================

      // 受口令鉴权保护的本地目录浏览接口（供桌面端与手机端可视化选择要挂载的知识库文件夹）
      if (path === "/fs/dirs" && req.method === "GET") {
        const home = os.homedir();
        const rawTarget = url.searchParams.get("path")?.trim() || home;
        const showHidden = url.searchParams.get("hidden") === "1";
        const resolved = expandHome(rawTarget);
        const parentDir = nodePath.dirname(resolved);
        const shortcuts = [
          { label: "🏠 主目录", path: home },
          { label: "📄 文稿", path: nodePath.join(home, "Documents") },
          ...(process.platform === "darwin"
            ? [
                {
                  label: "☁️ iCloud 文稿",
                  path: nodePath.join(
                    home,
                    "Library/Mobile Documents/com~apple~CloudDocs/Documents",
                  ),
                },
              ]
            : []),
          { label: "🖥 桌面", path: nodePath.join(home, "Desktop") },
          { label: "⬇️ 下载", path: nodePath.join(home, "Downloads") },
        ];
        try {
          const entries = fs.readdirSync(resolved, { withFileTypes: true });
          const dirs = entries
            .filter((e) => {
              if (!showHidden && e.name.startsWith(".")) return false;
              if (e.isDirectory()) return true;
              if (e.isSymbolicLink()) {
                try {
                  return fs.statSync(nodePath.join(resolved, e.name)).isDirectory();
                } catch {
                  return false;
                }
              }
              return false;
            })
            .map((e) => ({
              name: e.name,
              path: nodePath.join(resolved, e.name),
            }))
            .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
          json(res, 200, {
            current: resolved,
            parent: parentDir !== resolved ? parentDir : null,
            dirs,
            shortcuts,
          });
        } catch (err) {
          json(res, 400, {
            error: `无法读取该目录：${err instanceof Error ? err.message : String(err)}`,
            current: resolved,
            parent: parentDir !== resolved ? parentDir : null,
            dirs: [],
            shortcuts,
          });
        }
        return;
      }

      if (path === "/vaults" && req.method === "GET") {
        json(res, 200, { vaults: opts.vaults ? opts.vaults.listMounts() : [] });
        return;
      }

      if (path === "/vaults" && req.method === "POST") {
        if (!opts.vaults) {
          json(res, 400, { error: "当前实例未启用 VaultManager" });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as {
          name?: string;
          path?: string;
          mode?: VaultAccessMode;
          description?: string;
        };
        try {
          const mount = opts.vaults.upsertMount({
            name: body.name ?? "",
            path: body.path ?? "",
            mode: body.mode === "readwrite" ? "readwrite" : "readonly",
            description: body.description,
          });
          if (opts.stateDir) saveVaultsConfigToDisk(opts.vaults.exportConfig(), opts.stateDir);
          json(res, 200, { ok: true, mount, vaults: opts.vaults.listMounts() });
        } catch (err) {
          json(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const vaultDelete = path.match(/^\/vaults\/([^/]+)$/);
      if (vaultDelete && req.method === "DELETE") {
        if (!opts.vaults) {
          json(res, 400, { error: "当前实例未启用 VaultManager" });
          return;
        }
        const name = decodeURIComponent(vaultDelete[1]);
        const removed = opts.vaults.removeMount(name);
        if (!removed) {
          json(res, 404, { error: `未找到知识库 ${name}` });
          return;
        }
        if (opts.stateDir) saveVaultsConfigToDisk(opts.vaults.exportConfig(), opts.stateDir);
        json(res, 200, { ok: true, vaults: opts.vaults.listMounts() });
        return;
      }

      if (path === "/mcp" && req.method === "GET") {
        json(res, 200, { servers: opts.mcpHub ? opts.mcpHub.getServerDetails() : [] });
        return;
      }

      if (path === "/mcp" && req.method === "POST") {
        if (!opts.mcpHub) {
          json(res, 400, { error: "当前实例未启用 McpHub" });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as {
          name?: string;
          transport?: "http" | "stdio";
          url?: string;
          command?: string;
          args?: string[] | string;
          trust?: PermissionAction;
          enabled?: boolean;
        };
        const name = (body.name ?? "").trim();
        const parsedArgs = Array.isArray(body.args)
          ? body.args.map(String).filter(Boolean)
          : typeof body.args === "string"
            ? body.args.split(/\s+/).map((s) => s.trim()).filter(Boolean)
            : undefined;
        const cfg: McpServerConfig =
          body.transport === "http" || body.url?.trim()
            ? {
                url: (body.url ?? "").trim(),
                trust: body.trust ?? "ask",
                enabled: body.enabled !== false,
              }
            : {
                command: (body.command ?? "").trim(),
                ...(parsedArgs?.length ? { args: parsedArgs } : {}),
                trust: body.trust ?? "ask",
                enabled: body.enabled !== false,
              };
        try {
          const resMcp = await opts.mcpHub.upsertServer(
            name,
            cfg,
            opts.toolRegistry,
            opts.permissions,
          );
          if (opts.stateDir) saveMcpConfigToDisk(opts.mcpHub.exportConfig(), opts.stateDir);
          json(res, 200, {
            ok: true,
            tools: resMcp.tools,
            warning: resMcp.error ?? null,
            servers: opts.mcpHub.getServerDetails(),
          });
        } catch (err) {
          json(res, 400, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      const mcpDelete = path.match(/^\/mcp\/([^/]+)$/);
      if (mcpDelete && req.method === "DELETE") {
        if (!opts.mcpHub) {
          json(res, 400, { error: "当前实例未启用 McpHub" });
          return;
        }
        const name = decodeURIComponent(mcpDelete[1]);
        const removed = await opts.mcpHub.removeServer(name, opts.toolRegistry);
        if (!removed) {
          json(res, 404, { error: `未找到 MCP 服务 ${name}` });
          return;
        }
        if (opts.stateDir) saveMcpConfigToDisk(opts.mcpHub.exportConfig(), opts.stateDir);
        json(res, 200, { ok: true, servers: opts.mcpHub.getServerDetails() });
        return;
      }

      // ======================================================================
      // P10：日程提醒（/schedules）、待办（/todos）、目标（/goals）、随手记（/logs）
      // ======================================================================

      if (path === "/schedules" && req.method === "GET") {
        const sched = router.getScheduler();
        json(res, 200, {
          schedules: (sched?.list() ?? []).map((r) => ({
            id: r.id,
            at: r.at,
            spec: r.spec,
            text: r.text,
            threadId: r.threadId,
            rule: r.rule ?? null,
          })),
        });
        return;
      }

      if (path === "/schedules" && req.method === "POST") {
        const sched = router.getScheduler();
        if (!sched) {
          json(res, 400, { error: "当前实例未接入 Scheduler" });
          return;
        }
        const raw = await readBody(req);
        let body: { when?: string; text?: string; threadId?: string };
        try {
          body = JSON.parse(raw || "{}") as { when?: string; text?: string; threadId?: string };
        } catch {
          json(res, 400, { error: "请求体必须是合法 JSON" });
          return;
        }
        if (!body.when?.trim() || !body.text?.trim()) {
          json(res, 400, { error: "需要提供 when 与 text" });
          return;
        }
        const out = sched.schedule(body.when.trim(), body.text.trim(), body.threadId?.trim() || "default");
        if (!out.ok) {
          json(res, 400, { error: out.error });
          return;
        }
        json(res, 200, {
          ok: true,
          schedule: {
            id: out.reminder.id,
            at: out.reminder.at,
            spec: out.reminder.spec,
            text: out.reminder.text,
            threadId: out.reminder.threadId,
            rule: out.reminder.rule ?? null,
          },
        });
        return;
      }

      const schedDel = path.match(/^\/schedules\/(.+)$/);
      if (schedDel && req.method === "DELETE") {
        const sched = router.getScheduler();
        if (!sched) {
          json(res, 400, { error: "当前实例未接入 Scheduler" });
          return;
        }
        const ok = sched.cancel(decodeURIComponent(schedDel[1]));
        json(res, ok ? 200 : 404, { ok });
        return;
      }

      if (path === "/todos" && req.method === "GET") {
        const store = router.getTodoStore();
        if (!store) {
          json(res, 200, { todos: [] });
          return;
        }
        const status = (url.searchParams.get("status")?.trim() as TodoStatus | "open" | undefined) || "open";
        const domain = (url.searchParams.get("domain")?.trim() as LifeDomain | undefined) || undefined;
        json(res, 200, { todos: store.listTodos({ status, domain }) });
        return;
      }

      if (path === "/todos" && req.method === "POST") {
        const store = router.getTodoStore();
        if (!store) {
          json(res, 400, { error: "当前实例未接入 PersonalTodoStore" });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title) {
          json(res, 400, { error: "需要提供 title" });
          return;
        }
        const item = store.addTodo({
          title,
          notes: typeof body.notes === "string" ? body.notes : undefined,
          priority: (body.priority as TodoPriority | undefined) ?? "medium",
          domain: (body.domain as LifeDomain | undefined) ?? "work",
          dueAt: typeof body.dueAt === "string" ? body.dueAt : undefined,
          goalId: typeof body.goalId === "string" ? body.goalId : undefined,
        });
        json(res, 200, { ok: true, todo: item });
        return;
      }

      const todoItemMatch = path.match(/^\/todos\/([^/]+)$/);
      if (todoItemMatch && req.method === "PATCH") {
        const store = router.getTodoStore();
        if (!store) {
          json(res, 400, { error: "当前实例未接入 PersonalTodoStore" });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
        const updated = store.updateTodo(decodeURIComponent(todoItemMatch[1]), {
          title: typeof body.title === "string" ? body.title : undefined,
          notes: typeof body.notes === "string" ? body.notes : undefined,
          status: body.status as TodoStatus | undefined,
          priority: body.priority as TodoPriority | undefined,
          domain: body.domain as LifeDomain | undefined,
          dueAt: body.dueAt === null ? null : typeof body.dueAt === "string" ? body.dueAt : undefined,
        });
        if (!updated) {
          json(res, 404, { error: "未找到该待办" });
          return;
        }
        json(res, 200, { ok: true, todo: updated });
        return;
      }

      if (todoItemMatch && req.method === "DELETE") {
        const store = router.getTodoStore();
        if (!store) {
          json(res, 400, { error: "当前实例未接入 PersonalTodoStore" });
          return;
        }
        const ok = store.deleteTodo(decodeURIComponent(todoItemMatch[1]));
        json(res, ok ? 200 : 404, { ok });
        return;
      }

      if (path === "/goals" && req.method === "GET") {
        const store = router.getTodoStore();
        json(res, 200, { goals: store?.listGoals() ?? [] });
        return;
      }

      if (path === "/goals" && req.method === "POST") {
        const store = router.getTodoStore();
        if (!store) {
          json(res, 400, { error: "当前实例未接入 PersonalTodoStore" });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title) {
          json(res, 400, { error: "需要提供 title" });
          return;
        }
        const goal = store.addGoal({
          title,
          description: typeof body.description === "string" ? body.description : undefined,
          domain: (body.domain as LifeDomain | undefined) ?? "work",
          targetDate: typeof body.targetDate === "string" ? body.targetDate : undefined,
          checkEveryDays: typeof body.checkEveryDays === "number" ? body.checkEveryDays : undefined,
        });
        json(res, 200, { ok: true, goal });
        return;
      }

      const goalItemMatch = path.match(/^\/goals\/([^/]+)$/);
      if (goalItemMatch && req.method === "PATCH") {
        const store = router.getTodoStore();
        if (!store) {
          json(res, 400, { error: "当前实例未接入 PersonalTodoStore" });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
        const updated = store.updateGoal(decodeURIComponent(goalItemMatch[1]), {
          title: typeof body.title === "string" ? body.title : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
          status: body.status as "active" | "paused" | "completed" | undefined,
          progress: typeof body.progress === "number" ? body.progress : undefined,
          targetDate: body.targetDate === null ? null : typeof body.targetDate === "string" ? body.targetDate : undefined,
        });
        if (!updated) {
          json(res, 404, { error: "未找到该目标" });
          return;
        }
        json(res, 200, { ok: true, goal: updated });
        return;
      }

      if (path === "/logs" && req.method === "GET") {
        const store = router.getTodoStore();
        if (!store) {
          json(res, 200, { logs: [] });
          return;
        }
        const category = url.searchParams.get("category")?.trim() || undefined;
        const days = Number(url.searchParams.get("days") ?? 7);
        json(res, 200, { logs: store.listQuickLogs({ category, days }) });
        return;
      }

      if (path === "/logs" && req.method === "POST") {
        const store = router.getTodoStore();
        if (!store) {
          json(res, 400, { error: "当前实例未接入 PersonalTodoStore" });
          return;
        }
        const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
        const summary = typeof body.summary === "string" ? body.summary.trim() : "";
        if (!summary) {
          json(res, 400, { error: "需要提供 summary" });
          return;
        }
        const entry = store.addQuickLog({
          category: typeof body.category === "string" ? body.category : "note",
          summary,
          amount: typeof body.amount === "number" ? body.amount : undefined,
          unit: typeof body.unit === "string" ? body.unit : undefined,
        });
        json(res, 200, { ok: true, log: entry });
        return;
      }

      // ======================================================================
      // P11：主动式管家（早间简报 / 晚间复盘 / 免打扰时段与目标心跳）
      // ======================================================================

      if (path === "/briefing" && req.method === "GET") {
        const butler = router.getButler();
        if (!butler) {
          json(res, 400, { error: "当前实例未接入 ProactiveButler" });
          return;
        }
        const kind = url.searchParams.get("kind") === "evening" ? "evening" : "morning";
        const polish = url.searchParams.get("polish") === "1";
        try {
          const briefing = await butler.generateBriefing(kind, { polish });
          json(res, 200, { ok: true, briefing });
        } catch {
          json(res, 500, { error: "简报生成失败，请稍后重试" });
        }
        return;
      }

      if (path === "/proactive" && req.method === "GET") {
        const butler = router.getButler();
        if (!butler) {
          json(res, 200, {
            enabled: false,
            quietHours: { start: "23:00", end: "08:00" },
            morningBriefingTime: "08:30",
            eveningReviewTime: "21:30",
            deferredCount: 0,
            feedSources: [],
            outboundChannels: [],
            deferred: [],
          });
          return;
        }
        json(res, 200, sanitizeProactiveStatus(butler));
        return;
      }

      if (path === "/proactive" && req.method === "POST") {
        const butler = router.getButler();
        if (!butler) {
          json(res, 400, { error: "当前实例未接入 ProactiveButler" });
          return;
        }
        let body: Record<string, unknown>;
        try {
          let raw: unknown;
          try {
            raw = JSON.parse((await readSmallBody(req)) || "{}");
          } catch (err) {
            if (err instanceof ProactiveRequestError) throw err;
            throw new ProactiveRequestError(400, "请求体必须是合法 JSON");
          }
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new ProactiveRequestError(400, "请求体必须是 JSON 对象");
          }
          body = raw as Record<string, unknown>;
        } catch (err) {
          json(res, err instanceof ProactiveRequestError ? err.status : 400, {
            error: err instanceof ProactiveRequestError ? err.message : "请求体不合法",
          });
          return;
        }
        if ("action" in body) {
          if (body.action !== "heartbeat" || Object.keys(body).length !== 1) {
            json(res, 400, { error: "不支持的主动管家动作" });
            return;
          }
          try {
            const notices = await butler.checkGoalHeartbeats();
            json(res, 200, { ok: true, notices: sanitizeHeartbeatNotices(notices) });
          } catch {
            json(res, 500, { error: "目标心跳检查失败" });
          }
          return;
        }
        const snapshot = butler.getStatus();
        try {
          const patch = parseProactivePatch(body, butler);
          butler.configure(patch);
          const status = butler.getStatus();
          let persisted = false;
          if (opts.stateDir) {
            // webhook 含密钥：只写运行期 config.json（0600），绝不写日志或响应。
            saveProactiveConfigToDisk(
              {
                enabled: status.enabled,
                quietHours: status.quietHours,
                morningBriefingTime: status.morningBriefingTime,
                eveningReviewTime: status.eveningReviewTime,
                feedSources: status.feedSources,
                outboundChannels: status.outboundChannels,
              },
              opts.stateDir,
            );
            persisted = true;
          }
          json(res, 200, { ok: true, status: sanitizeProactiveStatus(butler), persisted });
        } catch (err) {
          try {
            restoreProactiveSnapshot(butler, snapshot);
          } catch {
            // 校验失败前尚未配置；恢复仅针对已应用的内存修改
          }
          if (err instanceof ProactiveRequestError) {
            json(res, err.status, { error: err.message });
          } else {
            json(res, 500, { error: "主动设置保存失败，旧配置未变" });
          }
        }
        return;
      }

      // 重启后重跑中断任务：无人值守时没有终端可敲 /retry，走 HTTP
      if (path === "/retry" && req.method === "POST") {
        const raw = await readBody(req);
        let index = "";
        try {
          const body = JSON.parse(raw || "{}") as { index?: number | string; id?: string };
          index = body.index !== undefined ? String(body.index) : (body.id ?? "");
        } catch {
          index = raw.trim();
        }
        if (!index) {
          json(res, 400, { error: "需要 index（与 GET /tasks 的 interrupted 顺序一致，从 1 开始）" });
          return;
        }
        // 沿用本进程的工具与权限，否则重跑出来的任务连工具都调不了
        const task = router.retry(index, opts.runOptions ?? {});
        if (!task) {
          json(res, 404, { error: `没有序号为 ${index} 的中断任务` });
          return;
        }
        json(res, 202, {
          ok: true,
          task: { id: task.id, threadId: task.threadId, goal: task.goal },
        });
        return;
      }

      // P22：富文档上传解析（.docx/.xlsx/.pptx/.pdf）。接收 base64 字节流与文件名，
      // 调用 doc-reader 提取正文后立即返回文本，服务端绝不保留任何临时文件。
      if (path === "/upload-doc" && req.method === "POST") {
        let raw: string;
        try {
          raw = await readBody(req);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          json(res, msg.includes("10MB") ? 413 : 400, { error: msg });
          return;
        }
        let body: Record<string, unknown>;
        try {
          body = JSON.parse(raw || "{}") as Record<string, unknown>;
        } catch {
          json(res, 400, { error: "请求体必须是合法 JSON" });
          return;
        }
        const filename = typeof body.filename === "string" ? body.filename.trim() : "";
        const base64 = typeof body.base64 === "string" ? body.base64.trim() : "";
        if (!filename || !base64) {
          json(res, 400, { error: "需要提供 filename 与 base64" });
          return;
        }
        const ext = nodePath.extname(filename).toLowerCase();
        if (!RICH_DOC_EXTS.has(ext)) {
          json(res, 400, {
            error: `不支持的文件类型 "${ext || "（无后缀）"}"，仅支持 ${[...RICH_DOC_EXTS].join("/")}`,
          });
          return;
        }
        // 防御：单文档限制 8MB，避免用户误传巨大文件拖住进程
        let buf: Buffer;
        try {
          buf = Buffer.from(base64, "base64");
        } catch {
          json(res, 400, { error: "base64 解码失败" });
          return;
        }
        if (buf.length === 0) {
          json(res, 400, { error: "文件内容为空" });
          return;
        }
        if (buf.length > 8 * 1024 * 1024) {
          json(res, 400, { error: "单文档大小超过 8MB 上限" });
          return;
        }

        // 为了不污染 vault 缓存键（readDocumentAsText 的缓存以 filePath 为键），
        // 直接把字节流写入唯一临时文件后立刻读取并强删，避免冲突。
        const tmpDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), "pa-upload-"));
        const tmpFile = nodePath.join(tmpDir, `doc${ext}`);
        try {
          fs.writeFileSync(tmpFile, buf);
          const text = readDocumentAsText(tmpFile);
          json(res, 200, {
            ok: true,
            filename,
            ext,
            size: buf.length,
            text,
            chars: text.length,
          });
        } catch (err) {
          json(res, 500, {
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch {
            // 清理失败不影响主流程
          }
        }
        return;
      }

      // 投递任务
      const isIngest = path === "/ingest" && req.method === "POST";
      const webhookMatch = path.match(/^\/webhook(?:\/([^/]+))?$/);
      if (isIngest || (webhookMatch && req.method === "POST")) {
        const raw = await readBody(req);
        const payload = extractPayload(raw, String(req.headers["content-type"] ?? ""));
        const text = payload.text;
        if (!text) {
          json(res, 400, { error: "没有可执行的内容（需要 text / message / body 字段）" });
          return;
        }
        const thread =
          (webhookMatch?.[1] && decodeURIComponent(webhookMatch[1])) ||
          url.searchParams.get("thread") ||
          payload.thread ||
          opts.defaultThread ||
          "default";

        // llm 形态：事件交给常驻会话，派几个任务由它决定，所以这里拿不到 task 列表，
        // 只回「已受理」；客户端尾随 /events 看结果。
        if (router.getMode() === "llm") {
          if (payload.modelTier) router.setThreadModel(thread, payload.modelTier);
          if (!payload.images?.length) {
            // 有图片时由 post() 统一记带图消息，这里不重复
          }
          router.post(
            createEvent("user", text, {
              threadId: thread,
              triggerId: payload.triggerId,
              images: payload.images,
              meta: payload.meta,
            }),
          );
          json(res, 202, { ok: true, threadId: thread, mode: "llm", accepted: true });
          return;
        }

        // program 形态不经常驻会话，但来源、幂等与凭据一样要带进去
        const { tasks, plan } = await router.planAndSubmit(
          text,
          thread,
          {
            ...(opts.runOptions ?? {}),
            ...(payload.modelTier ? { modelTier: payload.modelTier } : {}),
          },
          createEvent("user", text, {
            threadId: thread,
            triggerId: payload.triggerId,
            images: payload.images,
            meta: payload.meta,
          }),
        );
        json(res, 202, {
          ok: true,
          threadId: thread,
          plan: { goals: plan.goals, from: plan.from },
          tasks: tasks.map((t) => ({ id: t.id, threadId: t.threadId, goal: t.goal })),
        });
        return;
      }

      json(res, 404, { error: `未知路径 ${path}` });
    })().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) json(res, 500, { error: message });
      else res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 4318, opts.host ?? "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;

  return {
    url: `http://${opts.host ?? "127.0.0.1"}:${address.port}`,
    port: address.port,
    nodeBridge: nodes,
    broadcastProactive: (notice: ProactiveNotification) => {
      recordPushItem({
        kind: notice.kind === "reminder" ? "reminder" : "proactive",
        title: notice.title,
        body: notice.body.slice(0, 160),
        threadId: notice.threadId ?? "default",
        at: notice.at || Date.now(),
      });
      broadcast({ type: "proactive", notice });
    },
    close: () =>
      new Promise<void>((resolve) => {
        nodes.close();
        unsubscribe();
        unsubReply();
        unsubActivity();
        unsubApprovals?.();
        for (const client of sseClients) client.end();
        sseClients.clear();
        // 先停止接收新连接并回收空闲 keep-alive；节点 SSE 已由 nodes.close() 结束。
        // 若仍有对端不配合关闭的套接字，短暂宽限后强制回收，避免 shutdown 长时间挂起。
        const forceClose = setTimeout(() => server.closeAllConnections(), 250);
        forceClose.unref?.();
        server.close(() => {
          clearTimeout(forceClose);
          resolve();
        });
        server.closeIdleConnections();
      }),
  };
}
