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

import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Router } from "./router.js";
import type { Task } from "./types.js";
import { createEvent } from "./events.js";

export interface ServerOptions {
  router: Router;
  /** 监听端口，0 表示随机（测试用） */
  port?: number;
  host?: string;
  /** 访问口令；不传则不校验（只建议在本机回环地址上这么用） */
  token?: string;
  /** 投递任务时附带的执行参数（工具、权限、步数等） */
  runOptions?: Parameters<Router["planAndSubmit"]>[2];
  /** 是否把任务开始就返回的默认会话名写进响应 */
  defaultThread?: string;
}

export interface ServerHandle {
  url: string;
  port: number;
  close(): Promise<void>;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** 读取请求体，限制 1MB，防止误把大文件打进来 */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 1_000_000) {
        reject(new Error("请求体超过 1MB"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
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
    const pack = (text: string): Payload => ({ text, thread, meta: withMeta, triggerId });

    for (const key of ["text", "message", "content", "body", "title"]) {
      const v = str(body[key]);
      if (v) return pack(v);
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
  const sseClients = new Set<http.ServerResponse>();

  const unsubscribe = router.onTaskChange((task: Task) => {
    const frame = `data: ${JSON.stringify({ type: "task", task })}\n\n`;
    for (const client of sseClients) client.write(frame);
  });

  const authorized = (req: http.IncomingMessage, url: URL): boolean => {
    if (!token) return true;
    const header = req.headers.authorization ?? "";
    if (header === `Bearer ${token}`) return true;
    return url.searchParams.get("token") === token;
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;

      if (path === "/health") {
        json(res, 200, { ok: true, threads: router.listThreads(), mode: router.getPlannerMode() });
        return;
      }

      if (!authorized(req, url)) {
        json(res, 401, { error: "未授权：需要 Authorization: Bearer <token>" });
        return;
      }

      // 任务状态流
      if (path === "/events" && req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write(`retry: 3000\n\n`);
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
            goal: t.goal,
            status: t.status,
            result: t.result,
            updatedAt: t.updatedAt,
          })),
          interrupted: router.listInterrupted(),
        });
        return;
      }

      if (path === "/threads" && req.method === "GET") {
        json(res, 200, { threads: router.listThreads() });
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
          router.post(
            createEvent("user", text, {
              threadId: thread,
              triggerId: payload.triggerId,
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
          opts.runOptions ?? {},
          createEvent("user", text, {
            threadId: thread,
            triggerId: payload.triggerId,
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
    close: () =>
      new Promise<void>((resolve) => {
        unsubscribe();
        for (const client of sseClients) client.end();
        sseClients.clear();
        server.close(() => resolve());
      }),
  };
}
