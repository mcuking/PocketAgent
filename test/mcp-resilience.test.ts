import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpMcpConnection } from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

/** 最小 Streamable HTTP MCP 桩：记录握手次数与 tools/call 尝试，支持模拟「重启后旧会话失效」 */
interface McpStub {
  url: string;
  /** 当前服务端认可的有效会话；模拟重启时整体换掉 */
  setValidSession(s: string): void;
  initializeCount(): number;
  toolsCallSessions(): (string | null)[];
}

function startMcpStub(opts: {
  initialSession: string;
  /** tools/call 在会话有效时的返回文本 */
  callText?: string;
  /** 会话失效时的响应：404（MCP 规范标准）或带 session 失效字样的 400 */
  staleSessionStatus?: 400 | 404;
  /** true 时 tools/call 无论带什么会话都恒返 404（永久失效端点） */
  alwaysCall404?: boolean;
}): Promise<McpStub> {
  const state = {
    validSession: opts.initialSession,
    initializeCount: 0,
    toolsCallSessions: [] as (string | null)[],
  };
  const staleStatus = opts.staleSessionStatus ?? 404;

  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      // JSON-RPC 通知（无 id）：按 Streamable HTTP 约定回 202
      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }
      const session = (req.headers["mcp-session-id"] as string | undefined) ?? null;
      if (msg.method === "initialize") {
        state.initializeCount++;
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": state.validSession,
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "stub", version: "1.0" },
            },
          }),
        );
        return;
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "ping", description: "连通性探针" }] },
          }),
        );
        return;
      }
      if (msg.method === "tools/call") {
        state.toolsCallSessions.push(session);
        const stale =
          opts.alwaysCall404 === true || session !== state.validSession;
        if (stale) {
          res.writeHead(staleStatus, { "content-type": "application/json" });
          res.end(
            staleStatus === 400
              ? JSON.stringify({ error: "invalid session: unknown Mcp-Session-Id" })
              : JSON.stringify({ error: "session not found" }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: opts.callText ?? "pong" }] },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
    });
  });

  return new Promise<McpStub>((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      cleanups.push(() => new Promise<void>((r) => srv.close(() => r())));
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        setValidSession: (s) => {
          state.validSession = s;
        },
        initializeCount: () => state.initializeCount,
        toolsCallSessions: () => [...state.toolsCallSessions],
      });
    });
  });
}

describe("HttpMcpConnection 会话失效自愈（远端重启 → 404 → 自动重握手）", () => {
  it("远端重启使旧 Mcp-Session-Id 失效（404）时，callTool 自动重新 initialize 并成功返回", async () => {
    const stub = await startMcpStub({ initialSession: "sess_v1", callText: "pong" });
    const conn = new HttpMcpConnection("stub", { url: stub.url });
    cleanups.push(() => conn.close());

    // 首次握手：拿到 sess_v1
    const tools = await conn.listTools();
    expect(tools.map((t) => t.name)).toEqual(["ping"]);
    expect(stub.initializeCount()).toBe(1);

    // 模拟远端重启：服务端忘记 sess_v1，只认重启后新签发的 sess_v2
    stub.setValidSession("sess_v2");

    // 旧会话调 tools/call → 404 → 客户端应自动重握手换取 sess_v2 并重试成功
    const out = await conn.callTool("ping", {});
    expect(out).toBe("pong");
    expect(stub.initializeCount()).toBe(2);
    // tools/call 恰好两次：第一次带旧会话被拒，第二次带新会话成功
    expect(stub.toolsCallSessions()).toEqual(["sess_v1", "sess_v2"]);
  });

  it("明确含 session 失效字样的 400 同样触发自动重握手", async () => {
    const stub = await startMcpStub({
      initialSession: "sess_a",
      callText: "recovered",
      staleSessionStatus: 400,
    });
    const conn = new HttpMcpConnection("stub400", { url: stub.url });
    cleanups.push(() => conn.close());

    await conn.listTools();
    stub.setValidSession("sess_b");

    const out = await conn.callTool("ping", {});
    expect(out).toBe("recovered");
    expect(stub.initializeCount()).toBe(2);
    expect(stub.toolsCallSessions()).toEqual(["sess_a", "sess_b"]);
  });

  it("永久 404 端点只重试一次即正常报错退出，绝不死循环", async () => {
    const stub = await startMcpStub({
      initialSession: "sess_x",
      alwaysCall404: true,
    });
    const conn = new HttpMcpConnection("dead", { url: stub.url });
    cleanups.push(() => conn.close());

    await conn.listTools();
    await expect(conn.callTool("ping", {})).rejects.toThrow(/404/);
    // 原请求 + 恰好一次重试，共两次尝试；重握手只发生一次
    expect(stub.toolsCallSessions()).toHaveLength(2);
    expect(stub.initializeCount()).toBe(2);
  });
});
