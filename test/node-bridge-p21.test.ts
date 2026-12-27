import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Router } from "../src/router.js";
import { startServer, type ServerHandle } from "../src/server.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import type { ChatMessage, LLM } from "../src/llm.js";
import type { Task } from "../src/types.js";
import type { WorkerHandle } from "../src/worker.js";
import {
  NODE_CLI_USAGE,
  NODE_LOCAL_TOOL_NAMES,
  NodeBridgeError,
  NodeBridgeHub,
  NodeConnector,
  NodeOfflineError,
  NodeRemoteToolError,
  NodeToolTimeoutError,
  OFFLINE_NODE_MESSAGE,
  computeReconnectDelay,
  normalizeNodeConnectUrl,
  parseNodeCliArgs,
  redactNodeSecret,
  type NodeConnectorFetch,
  type NodeConnectorStatus,
  type NodeInfo,
  type NodeToolDescriptor,
  type ReconnectBackoff,
} from "../src/node-bridge.js";
import { PermissionManager, type PermissionOutcome } from "../src/permissions.js";
import {
  MAC_VAULT_TOOLS,
  ToolRegistry,
  createRemoteNodeTools,
  getNodeLocalTools,
  registerRemoteNodeTools,
  type ToolContext,
  type ToolSpec,
} from "../src/tools.js";
import { VaultManager } from "../src/vaults.js";
import { macosCalendarTool, macosRemindersTool } from "../src/macos-tools.js";

const TOKEN = "p21_test_TOKEN_9f3c1a7e";

const okLLM: LLM = {
  async complete(_messages: ChatMessage[]) {
    return "ok";
  },
};

class EchoWorker implements WorkerHandle {
  constructor(readonly id = "w1") {}
  async run(task: Task) {
    return `完成：${task.goal}`;
  }
}

function makeRouter(): Router {
  return new Router({
    llm: okLLM,
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers: [new EchoWorker()],
    plannerMode: "off",
  });
}

const servers: ServerHandle[] = [];
const connectors: NodeConnector[] = [];
const rawClients: { close(): Promise<void> }[] = [];
const rawServers: http.Server[] = [];
let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.POCKETAGENT_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), "pocketagent-p21-"));
  process.env.POCKETAGENT_HOME = home;
});

afterEach(async () => {
  for (const client of rawClients.splice(0)) await client.close();
  for (const connector of connectors.splice(0)) {
    try {
      await connector.stop();
    } catch {
      // 清理阶段不掩盖断言失败
    }
  }
  for (const server of servers.splice(0)) {
    try {
      await server.close();
    } catch {
      // 已由用例关闭
    }
  }
  for (const raw of rawServers.splice(0)) {
    await new Promise<void>((resolve) => raw.close(() => resolve()));
  }
  if (previousHome === undefined) delete process.env.POCKETAGENT_HOME;
  else process.env.POCKETAGENT_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

async function startEnv(options: { token?: string | null; hub?: NodeBridgeHub } = {}): Promise<{
  server: ServerHandle;
  hub: NodeBridgeHub;
}> {
  const hub = options.hub ?? new NodeBridgeHub({ heartbeatIntervalMs: 60, callTimeoutMs: 1_200 });
  const stateDir = fs.mkdtempSync(path.join(home, "server-state-"));
  const server = await startServer({
    router: makeRouter(),
    port: 0,
    host: "127.0.0.1",
    ...(options.token === null ? {} : { token: options.token ?? TOKEN }),
    stateDir,
    nodeBridge: hub,
  });
  servers.push(server);
  return { server, hub };
}

async function closeServer(server: ServerHandle): Promise<void> {
  const index = servers.indexOf(server);
  if (index >= 0) servers.splice(index, 1);
  await server.close();
}

async function waitFor(condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
  throw new Error(`等待超时：${label}`);
}

function auth(token = TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function descriptorsOf(tools: readonly ToolSpec[]): NodeToolDescriptor[] {
  return tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
}

interface LocalEnvironment {
  root: string;
  outside: string;
  vaults: VaultManager;
  tools: ToolSpec[];
  calls: { tool: string; args: Record<string, unknown> }[];
  context: ToolContext;
}

function makeLocal(options: {
  calendarRun?: ToolSpec["run"];
  remindersRun?: ToolSpec["run"];
  createVaults?: boolean;
} = {}): LocalEnvironment {
  const localHome = fs.mkdtempSync(path.join(home, "local-"));
  const root = path.join(localHome, "vault-root");
  fs.mkdirSync(path.join(root, "sub"), { recursive: true });
  const outside = path.join(localHome, "outside-secret.txt");
  fs.writeFileSync(outside, "OUTSIDE_TOP_SECRET_7e91 不应通过知识库读取", "utf8");
  fs.writeFileSync(path.join(root, "notes.md"), "Launch plan: 屋顶花园计划\n第二行普通内容\n", "utf8");
  fs.symlinkSync(outside, path.join(root, "escape-link.txt"));
  const vaults = new VaultManager([{ name: "notes", path: root, mode: "readonly" }]);
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  const realVaultTools = getNodeLocalTools("linux");
  const wrapVault = (tool: ToolSpec): ToolSpec => ({
    ...tool,
    async run(args, ctx) {
      calls.push({ tool: tool.name, args });
      return tool.run(args, ctx);
    },
  });
  const tools: ToolSpec[] = [
    {
      ...macosCalendarTool,
      async run(args) {
        calls.push({ tool: "macos_calendar", args });
        return options.calendarRun ? options.calendarRun(args, {} as ToolContext) : `calendar:${String(args.action)}`;
      },
    },
    {
      ...macosRemindersTool,
      async run(args) {
        calls.push({ tool: "macos_reminders", args });
        return options.remindersRun ? options.remindersRun(args, {} as ToolContext) : `reminders:${String(args.action)}`;
      },
    },
    ...realVaultTools.map(wrapVault),
  ];
  const context = {
    workspace: root,
    commandTimeoutMs: 1_000,
    jobTimeoutMs: 1_000,
    vaults,
  } as unknown as ToolContext;
  return { root, outside, vaults, tools, calls, context };
}

function launchConnector(
  server: ServerHandle,
  local: LocalEnvironment,
  options: {
    permissions?: Pick<PermissionManager, "check">;
    token?: string;
    onStatus?: (status: NodeConnectorStatus) => void;
    statuses?: NodeConnectorStatus[];
    errors?: string[];
    fetch?: NodeConnectorFetch;
    backoff?: Partial<ReconnectBackoff>;
    nodeId?: string;
    connectUrl?: string;
  } = {},
): NodeConnector {
  const statuses = options.statuses ?? [];
  const errors = options.errors ?? [];
  const connector = new NodeConnector({
    connectUrl: options.connectUrl ?? server.url,
    token: options.token ?? TOKEN,
    tools: local.tools,
    permissions: options.permissions ?? new PermissionManager(Object.fromEntries(local.tools.map((t) => [t.name, "allow" as const]))),
    toolContext: local.context,
    name: "测试 Mac",
    platform: "darwin",
    backoff: options.backoff ?? { initialDelayMs: 8, maxDelayMs: 32, multiplier: 2, jitterRatio: 0 },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.nodeId ? { nodeId: options.nodeId } : {}),
    onStatus: (status) => {
      statuses.push({ ...status });
      options.onStatus?.(status);
    },
    onError: (message) => errors.push(message),
  });
  connectors.push(connector);
  void connector.run().catch(() => undefined);
  return connector;
}

async function waitOnline(connector: NodeConnector): Promise<void> {
  await waitFor(() => connector.status.state === "online", `connector online (last=${connector.status.state})`);
}

async function proxyRun(registry: ToolRegistry, tool: string, args: Record<string, unknown> = {}): Promise<string> {
  const spec = registry.get(tool);
  if (!spec) throw new Error(`代理工具不存在：${tool}`);
  return spec.run(args, {} as ToolContext);
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

/** 独立的短连接 GET；不复用连接池，也不留下未消费的响应体。 */
async function statusOf(url: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = http.get(url, { agent: false, headers: { connection: "close" } }, (res) => {
      res.resume();
      res.once("end", () => resolve(res.statusCode ?? 0));
    });
    req.once("error", reject);
  });
}

interface RawNode {
  id: string;
  frames: { callId?: unknown; tool?: unknown; args?: unknown }[];
  close(): Promise<void>;
}

/** 低层测试客户端：直接注册并用原生 SSE 收调用帧，便于检查协议分支。 */
async function openRawNode(
  baseUrl: string,
  tools: NodeToolDescriptor[] = descriptorsOf(makeLocal().tools),
  nodeId?: string,
): Promise<RawNode> {
  const registered = await postJson(
    `${baseUrl}/nodes/register`,
    { ...(nodeId ? { nodeId } : {}), name: "原生 SSE 测试节点", platform: "darwin", tools },
    auth(),
  );
  expect(registered.status).toBe(201);
  expect(Object.keys(registered.body).sort()).toEqual(["heartbeatIntervalMs", "nodeId"]);
  const id = String(registered.body.nodeId);
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/nodes/stream?nodeId=${encodeURIComponent(id)}`, {
    headers: { ...auth(), accept: "text/event-stream" },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  expect(response.headers.get("cache-control")).toContain("no-cache");
  const frames: RawNode["frames"] = [];
  let closed = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const pump = (async () => {
    if (!response.body) throw new Error("SSE 响应没有正文");
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let event = "";
          const data: string[] = [];
          for (const line of frame.split("\n")) {
            if (!line || line.startsWith(":")) continue;
            const colon = line.indexOf(":");
            const field = colon < 0 ? line : line.slice(0, colon);
            let value = colon < 0 ? "" : line.slice(colon + 1);
            if (value.startsWith(" ")) value = value.slice(1);
            if (field === "event") event = value;
            if (field === "data") data.push(value);
          }
          if (event === "call" && data.length > 0) frames.push(JSON.parse(data.join("\n")) as RawNode["frames"][number]);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch {
      // 测试主动中止流时忽略
    }
  })();
  const client: RawNode = {
    id,
    frames,
    async close() {
      if (closed) return;
      closed = true;
      controller.abort();
      try {
        await reader?.cancel();
      } catch {
        // 流已中止
      }
      await pump;
    },
  };
  rawClients.push(client);
  return client;
}

async function resultPost(baseUrl: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  return postJson(`${baseUrl}/nodes/result`, body, auth());
}

describe("P21 本地节点工具注册与端到端调用", () => {
  it("只注册四个代理工具，真实回环 SSE 调用四种本地能力并返回结果", async () => {
    const { server, hub } = await startEnv();
    const local = makeLocal();
    const connector = launchConnector(server, local);
    await waitOnline(connector);
    expect(connector.advertisedToolNames).toEqual([...NODE_LOCAL_TOOL_NAMES]);

    const registry = new ToolRegistry([]);
    const registered = registerRemoteNodeTools(registry, hub);
    expect(registered.map((t) => t.name)).toEqual([...NODE_LOCAL_TOOL_NAMES]);
    expect(registry.list().map((t) => t.name)).toEqual([...NODE_LOCAL_TOOL_NAMES]);
    expect(registry.get("mac_vault_write")).toBeUndefined();
    expect(registry.get("mac_vault_list")).toBeUndefined();
    const metadata = createRemoteNodeTools(hub);
    expect(metadata.map((t) => t.name)).toEqual([...NODE_LOCAL_TOOL_NAMES]);
    expect(metadata.map((t) => t.parameters)).toEqual([
      macosCalendarTool.parameters,
      macosRemindersTool.parameters,
      ...MAC_VAULT_TOOLS.map((t) => t.parameters),
    ]);
    expect(metadata.map((t) => t.description)).toEqual(registry.list().map((t) => t.description));
    expect(metadata[0]?.description).toContain("本地 Mac 节点");
    expect(metadata[2]?.description).toContain("本地 Mac 节点");
    expect(metadata.every((t) => typeof t.summarize === "function")).toBe(true);

    await expect(proxyRun(registry, "macos_calendar", { action: "upcoming", days: 3 })).resolves.toBe("calendar:upcoming");
    await expect(proxyRun(registry, "macos_reminders", { action: "add", title: "喝水" })).resolves.toBe("reminders:add");
    const hits = await proxyRun(registry, "mac_vault_search", { query: "屋顶花园" });
    expect(hits).toContain("notes.md");
    const note = await proxyRun(registry, "mac_vault_read", { vault: "notes", path: "notes.md" });
    expect(note).toContain("屋顶花园计划");
    expect(local.calls.map((c) => c.tool)).toEqual([
      "macos_calendar",
      "macos_reminders",
      "mac_vault_search",
      "mac_vault_read",
    ]);
    expect(local.calls[0]?.args).toEqual({ action: "upcoming", days: 3 });
    expect(local.calls[1]?.args).toEqual({ action: "add", title: "喝水" });

    const listResponse = await fetch(`${server.url}/nodes`, { headers: auth() });
    expect(listResponse.status).toBe(200);
    const listText = await listResponse.text();
    expect(listText).not.toContain(TOKEN);
    const listed = JSON.parse(listText) as { nodes: NodeInfo[] };
    expect(listed.nodes).toHaveLength(1);
    expect(listed.nodes[0]).toMatchObject({ nodeId: connector.nodeId, online: true, name: "测试 Mac", platform: "darwin" });
    expect(listed.nodes[0]?.tools.map((t) => t.name)).toEqual([...NODE_LOCAL_TOOL_NAMES]);
    // 只上报 schema 元数据，绝不上报本地代码、凭据或工具上下文。
    expect(listed.nodes[0]?.tools.every((t) => Object.keys(t).sort().join(",") === "description,name,parameters")).toBe(true);

    await connector.stop();
    expect(connector.status.state).toBe("stopped");
  });

  it("长文本知识库正文不被日志截断上限切掉", async () => {
    const { server, hub } = await startEnv();
    const local = makeLocal();
    const longLine = `长文档开头-${"甲".repeat(2_400)}-长文档结尾`;
    fs.writeFileSync(path.join(local.root, "long.md"), `${longLine}\n`, "utf8");
    const connector = launchConnector(server, local);
    await waitOnline(connector);
    const registry = new ToolRegistry([]);
    registerRemoteNodeTools(registry, hub);
    const result = await proxyRun(registry, "mac_vault_read", { vault: "notes", path: "long.md" });
    expect(result).toContain("长文档开头");
    expect(result).toContain("-长文档结尾");
    expect(result.length).toBeGreaterThan(2_400);
  });

  it("无连接器或节点停止后四个代理立即返回固定的离线提示，云端 API 仍可用", async () => {
    const { server, hub } = await startEnv({ hub: new NodeBridgeHub({ heartbeatIntervalMs: 60, callTimeoutMs: 5_000 }) });
    const registry = new ToolRegistry([]);
    registerRemoteNodeTools(registry, hub);
    for (const name of NODE_LOCAL_TOOL_NAMES) {
      const started = Date.now();
      // P0 体验：代理不向模型抛技术错误，而是立即返回固定的可读提示。
      await expect(proxyRun(registry, name)).resolves.toBe(OFFLINE_NODE_MESSAGE);
      const hubError = await hub.invoke(name).catch((err: unknown) => err);
      expect(hubError).toBeInstanceOf(NodeOfflineError);
      expect((hubError as Error).message).toBe(OFFLINE_NODE_MESSAGE);
      expect(Date.now() - started).toBeLessThan(250);
    }
    expect(await statusOf(`${server.url}/health`)).toBe(200);
    expect(await statusOf(`${server.url}/threads?token=${TOKEN}`)).toBe(200);

    const local = makeLocal();
    const connector = launchConnector(server, local);
    await waitOnline(connector);
    await expect(proxyRun(registry, "macos_calendar", { action: "upcoming" })).resolves.toBe("calendar:upcoming");
    await connector.stop();
    for (const name of NODE_LOCAL_TOOL_NAMES) {
      const before = local.calls.length;
      const started = Date.now();
      await expect(proxyRun(registry, name)).resolves.toBe(OFFLINE_NODE_MESSAGE);
      await expect(hub.invoke(name)).rejects.toThrow(OFFLINE_NODE_MESSAGE);
      expect(Date.now() - started).toBeLessThan(250);
      expect(local.calls.length).toBe(before);
    }
    expect(await statusOf(`${server.url}/health`)).toBe(200);
  });

  it("节点通道使用 API 同一 Bearer 头；错误口令、仅查询参数与未配置口令均被拒绝", async () => {
    const { server, hub } = await startEnv();
    const tools = descriptorsOf(makeLocal().tools);
    const registerBody = { name: "未授权节点", platform: "darwin", tools };
    for (const headers of [{}, auth("wrong-token"), { authorization: `bearer ${TOKEN}` }] as Record<string, string>[]) {
      const registered = await postJson(`${server.url}/nodes/register`, registerBody, headers);
      expect(registered.status).toBe(401);
      expect(registered.body.code).toBe("NODE_UNAUTHORIZED");
      expect(JSON.stringify(registered.body)).not.toContain(TOKEN);
      const streamed = await fetch(`${server.url}/nodes/stream?nodeId=whatever12345`, { headers });
      expect(streamed.status).toBe(401);
      await streamed.text();
      const result = await postJson(`${server.url}/nodes/result`, { callId: "not-found", ok: true, result: "x" }, headers);
      expect(result.status).toBe(401);
      const list = await fetch(`${server.url}/nodes`, { headers });
      expect(list.status).toBe(401);
      await list.text();
    }
    const viaQuery = await fetch(`${server.url}/nodes/register?token=${TOKEN}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(registerBody),
    });
    expect(viaQuery.status).toBe(401);
    await viaQuery.text();
    expect(hub.listNodes()).toHaveLength(0);
    // 旧的普通 API 查询参数兼容性不受节点通道收紧影响。
    const legacyQuery = await fetch(`${server.url}/threads?token=${TOKEN}`);
    expect(legacyQuery.status).toBe(200);
    await legacyQuery.text();
    expect(await statusOf(`${server.url}/health`)).toBe(200);

    const rejectedFatal = launchConnector(server, makeLocal(), { token: "definitely-wrong" });
    await waitFor(() => rejectedFatal.status.state === "fatal", "wrong token becomes fatal");
    expect(rejectedFatal.status.reason).not.toContain("definitely-wrong");
    expect(rejectedFatal.status.reason).not.toContain(TOKEN);
    expect(hub.isClosed).toBe(false);

    const noToken = await startEnv({ token: null });
    const disabled = await postJson(`${noToken.server.url}/nodes/register`, registerBody);
    expect(disabled.status).toBe(503);
    expect(disabled.body.code).toBe("NODE_AUTH_NOT_CONFIGURED");
    const disabledStream = await fetch(`${noToken.server.url}/nodes/stream?nodeId=whatever12345`);
    expect(disabledStream.status).toBe(503);
    await disabledStream.text();
    const disabledResult = await postJson(`${noToken.server.url}/nodes/result`, { callId: "not-found", ok: true });
    expect(disabledResult.status).toBe(503);
    expect(noToken.hub.listNodes()).toHaveLength(0);
    expect((await fetch(`${noToken.server.url}/health`)).status).toBe(200);
  });
});

describe("P21 断线、超时、重连与结果幂等", () => {
  it("本地工具抛错转为可读远程失败并脱敏，节点保持在线", async () => {
    const { server, hub } = await startEnv();
    const local = makeLocal({
      calendarRun: async () => {
        throw new Error(`模拟本地失败 ${TOKEN}`);
      },
    });
    const errors: string[] = [];
    const connector = launchConnector(server, local, { errors });
    await waitOnline(connector);
    const registry = new ToolRegistry([]);
    registerRemoteNodeTools(registry, hub);
    const caught = await proxyRun(registry, "macos_calendar", { action: "upcoming" }).then(
      () => undefined,
      (err: unknown) => err as Error,
    );
    expect(caught).toBeInstanceOf(NodeRemoteToolError);
    expect(caught?.message).toContain("本地节点执行失败：");
    expect(caught?.message).toContain("模拟本地失败");
    expect(caught?.message).toContain("[REDACTED]");
    expect(caught?.message).not.toContain(TOKEN);
    expect(JSON.stringify(errors)).not.toContain(TOKEN);
    expect(connector.status.state).toBe("online");
    expect(await statusOf(`${server.url}/health`)).toBe(200);
  });

  it("单次调用超时后节点仍在线，迟到结果被忽略，后续调用正常", async () => {
    const local = makeLocal({
      calendarRun: async () => {
        await gate;
        return "迟到的结果";
      },
    });
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        resolveGate();
      }
    };
    const hub = new NodeBridgeHub({ heartbeatIntervalMs: 60, callTimeoutMs: 30 });
    const { server } = await startEnv({ hub });
    try {
      const connector = launchConnector(server, local);
      await waitOnline(connector);
      const registry = new ToolRegistry([]);
      registerRemoteNodeTools(registry, hub);
      const caught = await proxyRun(registry, "macos_calendar", { action: "upcoming" }).then(
        () => undefined,
        (err: unknown) => err as Error,
      );
      expect(caught).toBeInstanceOf(NodeToolTimeoutError);
      expect(caught?.message).toBe("Mac 本地节点响应超时（30ms），请稍后重试");
      expect(local.calls.filter((c) => c.tool === "macos_calendar")).toHaveLength(1);
      expect(connector.status.state).toBe("online");
      release();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(connector.status.state).toBe("online");
      expect(await hub.invoke("macos_calendar", { action: "upcoming" }, { timeoutMs: 1_000 })).toBe("迟到的结果");
      expect(local.calls.filter((c) => c.tool === "macos_calendar")).toHaveLength(2);
    } finally {
      release();
    }
  });

  it("本地节点在调用途中停止时，云端挂起调用立即失败而非等超时", async () => {
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const local = makeLocal({
      calendarRun: async () => {
        await gate;
        return "结束后不会回传的结果";
      },
    });
    const { server, hub } = await startEnv();
    try {
      const connector = launchConnector(server, local);
      await waitOnline(connector);
      const nodeId = connector.nodeId!;
      const pending = hub.invoke("macos_calendar", { action: "upcoming" }, { timeoutMs: 1_000 });
      const rejection = expect(pending).rejects.toMatchObject({
        name: "NodeOfflineError",
        code: "NODE_OFFLINE",
        message: OFFLINE_NODE_MESSAGE,
      });
      await waitFor(() => local.calls.some((c) => c.tool === "macos_calendar"), "本地调用已进入等待");
      const started = Date.now();
      await connector.stop();
      await rejection;
      expect(Date.now() - started).toBeLessThan(300);
      expect(connector.status.state).toBe("stopped");
      expect(hub.isOnline(nodeId)).toBe(false);
    } finally {
      resolveGate();
    }
  });

  it("云端关闭时在线节点挂起调用立即离线；本地节点随后可停止重连", async () => {
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const local = makeLocal({
      calendarRun: async () => {
        await gate;
        return "关闭后的结果";
      },
    });
    const { server, hub } = await startEnv();
    const connector = launchConnector(server, local);
    try {
      await waitOnline(connector);
      const pending = hub.invoke("macos_calendar", { action: "upcoming" }, { timeoutMs: 1_000 });
      const rejection = expect(pending).rejects.toMatchObject({
        name: "NodeOfflineError",
        message: OFFLINE_NODE_MESSAGE,
      });
      await waitFor(() => local.calls.some((c) => c.tool === "macos_calendar"), "本地调用已进入等待");
      const started = Date.now();
      await closeServer(server);
      await rejection;
      expect(Date.now() - started).toBeLessThan(500);
      expect(hub.isClosed).toBe(true);
      await waitFor(
        () => ["backoff", "connecting", "stopped", "fatal"].includes(connector.status.state),
        "连接器感知云端关闭并开始重连",
      );
    } finally {
      await connector.stop().catch(() => undefined);
      resolveGate();
    }
  });

  it("网络抖动后复用同一节点 ID 重连，云端只保留一个在线节点", async () => {
    const { server, hub } = await startEnv();
    const local = makeLocal();
    const statuses: NodeConnectorStatus[] = [];
    const connector = launchConnector(server, local, { statuses });
    await waitOnline(connector);
    const nodeId = connector.nodeId!;
    expect(statuses.filter((s) => s.state === "online")).toHaveLength(1);
    hub.disconnectNode(nodeId);
    await waitFor(
      () => statuses.some((s) => s.state === "backoff" && s.nodeId === nodeId && s.attempt === 1),
      "连接器进入退避",
    );
    await waitFor(() => statuses.filter((s) => s.state === "online").length >= 2, "连接器重新上线");
    expect(connector.status.state).toBe("online");
    expect(connector.nodeId).toBe(nodeId);
    expect(hub.listNodes()).toHaveLength(1);
    expect(hub.isOnline(nodeId)).toBe(true);
    expect(connector.advertisedToolNames).toEqual(local.tools.map((tool) => tool.name));
    expect([...connector.advertisedToolNames].sort()).toEqual([...NODE_LOCAL_TOOL_NAMES].sort());
    await connector.stop();
  });

  it("云端端口不可达时指数退避封顶，状态和错误不含口令", async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => {
      probe.close((err) => (err ? reject(err) : resolve()));
    });
    const local = makeLocal();
    const statuses: NodeConnectorStatus[] = [];
    const errors: string[] = [];
    const connector = new NodeConnector({
      connectUrl: `http://127.0.0.1:${port}`,
      token: TOKEN,
      tools: local.tools,
      permissions: { check: async () => ({ decision: "allow" }) },
      toolContext: local.context,
      name: "退避测试节点",
      platform: "darwin",
      backoff: { initialDelayMs: 6, maxDelayMs: 20, multiplier: 2, jitterRatio: 0 },
      onStatus: (status) => statuses.push({ ...status }),
      onError: (message) => errors.push(message),
    });
    connectors.push(connector);
    const running = connector.run();
    const settled = running.then(
      () => true,
      () => false,
    );
    await waitFor(() => statuses.filter((s) => s.state === "backoff").length >= 4, "至少四次退避");
    const attempts = statuses
      .filter((s) => s.state === "backoff")
      .map((s) => ({ attempt: s.attempt, delayMs: s.delayMs }));
    expect(attempts.slice(0, 4)).toEqual([
      { attempt: 1, delayMs: 6 },
      { attempt: 2, delayMs: 12 },
      { attempt: 3, delayMs: 20 },
      { attempt: 4, delayMs: 20 },
    ]);
    expect(JSON.stringify(statuses)).not.toContain(TOKEN);
    expect(JSON.stringify(errors)).not.toContain(TOKEN);
    await connector.stop();
    expect(await settled).toBe(true);
    expect(connector.status.state).toBe("stopped");
  });

  it("SSE 刚建立就反复断开时失败计数不清零，仍按指数退避封顶", async () => {
    let streamRequests = 0;
    const rawServer = http.createServer((req, res) => {
      req.resume();
      if (req.method === "POST" && req.url === "/nodes/register") {
        req.on("end", () => {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ nodeId: "flapping-node", heartbeatIntervalMs: 60_000 }));
        });
        return;
      }
      if (req.method === "GET" && req.url === "/nodes/stream?nodeId=flapping-node") {
        streamRequests++;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write('retry: 1000\nevent: ready\ndata: {"nodeId":"flapping-node"}\n\n');
        setImmediate(() => res.end());
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end('{"error":"not found"}');
    });
    await new Promise<void>((resolve, reject) => {
      rawServer.once("error", reject);
      rawServer.listen(0, "127.0.0.1", () => resolve());
    });
    rawServers.push(rawServer);
    const port = (rawServer.address() as { port: number }).port;
    const local = makeLocal();
    const statuses: NodeConnectorStatus[] = [];
    const connector = new NodeConnector({
      connectUrl: `http://127.0.0.1:${port}`,
      token: TOKEN,
      tools: local.tools,
      permissions: { check: async () => ({ decision: "allow" }) },
      toolContext: local.context,
      name: "抖动测试节点",
      platform: "darwin",
      backoff: { initialDelayMs: 6, maxDelayMs: 40, multiplier: 2, jitterRatio: 0 },
      onStatus: (status) => statuses.push({ ...status }),
    });
    connectors.push(connector);
    const running = connector.run();
    const settled = running.then(
      () => true,
      () => false,
    );
    await waitFor(() => statuses.filter((s) => s.state === "backoff").length >= 4, "短命 SSE 也进入递增退避");
    const attempts = statuses
      .filter((s) => s.state === "backoff")
      .map((s) => ({ attempt: s.attempt, delayMs: s.delayMs }));
    expect(attempts.slice(0, 4)).toEqual([
      { attempt: 1, delayMs: 6 },
      { attempt: 2, delayMs: 12 },
      { attempt: 3, delayMs: 24 },
      { attempt: 4, delayMs: 40 },
    ]);
    expect(streamRequests).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(statuses)).not.toContain(TOKEN);
    await connector.stop();
    expect(await settled).toBe(true);
    expect(connector.status.state).toBe("stopped");
  });

  it("注册失败重试只把口令放在 Authorization 头，回显敏感文本会被脱敏", async () => {
    const requests: { url?: string; headers: http.IncomingHttpHeaders }[] = [];
    const rawServer = http.createServer((req, res) => {
      requests.push({ url: req.url, headers: req.headers });
      req.resume();
      req.on("end", () => {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(`register failed for ${TOKEN} at ${req.url}`);
      });
    });
    await new Promise<void>((resolve, reject) => {
      rawServer.once("error", reject);
      rawServer.listen(0, "127.0.0.1", () => resolve());
    });
    rawServers.push(rawServer);
    const port = (rawServer.address() as { port: number }).port;
    const local = makeLocal();
    const statuses: NodeConnectorStatus[] = [];
    const errors: string[] = [];
    const connector = new NodeConnector({
      connectUrl: `http://127.0.0.1:${port}`,
      token: TOKEN,
      tools: local.tools,
      permissions: { check: async () => ({ decision: "allow" }) },
      toolContext: local.context,
      name: "脱敏测试节点",
      platform: "darwin",
      backoff: { initialDelayMs: 6, maxDelayMs: 20, multiplier: 2, jitterRatio: 0 },
      onStatus: (status) => statuses.push({ ...status }),
      onError: (message) => errors.push(message),
    });
    connectors.push(connector);
    const running = connector.run();
    const settled = running.then(
      () => true,
      () => false,
    );
    await waitFor(() => statuses.filter((s) => s.state === "backoff").length >= 3, "注册失败后的重试状态");
    const visible = JSON.stringify({ statuses, errors, current: connector.status });
    expect(visible).not.toContain(TOKEN);
    expect(statuses.some((s) => s.state === "backoff" && s.reason.includes("[REDACTED]"))).toBe(true);
    expect(requests.length).toBeGreaterThanOrEqual(3);
    for (const request of requests) {
      expect(request.url).toBe("/nodes/register");
      expect(request.url).not.toContain(TOKEN);
      expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(String(request.headers["content-type"])).toContain("application/json");
    }
    await connector.stop();
    expect(await settled).toBe(true);
  });

  it("重复/畸形 SSE 帧不重复执行本地工具，重连后重放旧调用仍只返回缓存结果", async () => {
    const { server, hub } = await startEnv();
    let calendarCount = 0;
    const local = makeLocal({
      calendarRun: async () => `run-${++calendarCount}`,
    });
    const encoder = new TextEncoder();
    let streamCount = 0;
    let recordedCall = "";
    let replayed = false;
    const wrappedFetch: NodeConnectorFetch = async (input, init) => {
      const response = await globalThis.fetch(input, init);
      if (!input.includes("/nodes/stream") || !response.body) return response;
      const sessionIndex = ++streamCount;
      const decoder = new TextDecoder();
      let buffer = "";
      const replay = sessionIndex > 1 && recordedCall ? recordedCall : "";
      const transform = new TransformStream<Uint8Array, Uint8Array>({
        start(controller) {
          if (replay) {
            replayed = true;
            controller.enqueue(encoder.encode(`${replay}\n\n`));
          }
        },
        transform(chunk, controller) {
          controller.enqueue(chunk);
          buffer += decoder.decode(chunk, { stream: true });
          for (;;) {
            const cut = buffer.indexOf("\n\n");
            if (cut < 0) break;
            const frame = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            if (!frame.split(/\r?\n/).some((line) => line.trim() === "event: call")) continue;
            if (!recordedCall) recordedCall = frame;
            if (sessionIndex === 1) {
              controller.enqueue(encoder.encode(`${frame}\n\n`));
              controller.enqueue(encoder.encode("event: call\ndata: {bad-json\n\n"));
            }
          }
        },
      });
      return new Response(response.body.pipeThrough(transform), {
        status: response.status,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      });
    };
    const statuses: NodeConnectorStatus[] = [];
    const errors: string[] = [];
    const connector = launchConnector(server, local, { fetch: wrappedFetch, statuses, errors });
    await waitOnline(connector);
    const registry = new ToolRegistry([]);
    registerRemoteNodeTools(registry, hub);
    const nodeId = connector.nodeId!;
    await expect(proxyRun(registry, "macos_calendar", { action: "upcoming" })).resolves.toBe("run-1");
    await waitFor(() => errors.some((message) => message.includes("无法解析")), "畸形帧被报告并忽略");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calendarCount).toBe(1);
    expect(connector.status.state).toBe("online");
    expect(recordedCall).not.toBe("");

    hub.disconnectNode(nodeId);
    await waitFor(() => replayed, "重连后的 SSE 重放旧 callId");
    await waitFor(() => statuses.filter((s) => s.state === "online").length >= 2, "重连后再次在线");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(connector.nodeId).toBe(nodeId);
    expect(connector.status.state).toBe("online");
    expect(calendarCount).toBe(1);
    expect(hub.listNodes()).toHaveLength(1);
    await expect(proxyRun(registry, "macos_calendar", { action: "upcoming" })).resolves.toBe("run-2");
    expect(calendarCount).toBe(2);
  });
});

describe("P21 节点协议校验", () => {
  it("注册只接受白名单内、无重复且 schema 合法的工具声明", async () => {
    const { server } = await startEnv();
    const local = makeLocal();
    const tools = descriptorsOf(local.tools);
    const register = (body: unknown) => postJson(`${server.url}/nodes/register`, body, auth());

    for (const invalid of [
      {},
      { tools: [] },
      { tools: [...tools, ...tools] },
      { tools: [{ name: "run_shell", description: "不应被接受" }] },
      { tools: [{ name: "mac_vault_read", parameters: "not-an-object" }] },
      { nodeId: "bad id with spaces", tools },
      { nodeId: "missing-node-id-12345678", tools },
    ]) {
      const response = await register(invalid);
      expect(response.status).toBe(400 + (invalid.nodeId === "missing-node-id-12345678" ? 4 : 0));
      expect(typeof response.body.error).toBe("string");
    }
    const invalidNodeId = await register({ nodeId: "bad id with spaces", tools });
    expect(invalidNodeId.body.code).toBe("INVALID_NODE_ID");
    const forbidden = await register({ tools: [{ name: "run_shell" }] });
    expect(forbidden.body.code).toBe("NODE_TOOL_NOT_ALLOWED");
    const duplicate = await register({ tools: [...tools, ...tools] });
    expect(duplicate.body.code).toBe("INVALID_NODE_TOOLS");

    const before = await statusOf(`${server.url}/nodes`);
    expect(before).toBe(401);
    // 只有真正挂上 SSE 才会报告在线。
    const ok = await register({
      name: "  仅声明节点的 Mac  ",
      platform: "darwin",
      tools: [tools[0]!],
      accessToken: TOKEN,
    });
    expect(ok.status).toBe(201);
    expect(typeof ok.body.nodeId).toBe("string");
    expect(ok.body.heartbeatIntervalMs).toBe(60);
    expect(JSON.stringify(ok.body)).not.toContain(TOKEN);
    expect(JSON.stringify(ok.body)).not.toContain("accessToken");

    const listedResponse = await fetch(`${server.url}/nodes`, { headers: auth() });
    expect(listedResponse.status).toBe(200);
    const listed = (await listedResponse.json()) as { nodes: NodeInfo[] };
    expect(listed.nodes).toHaveLength(1);
    expect(listed.nodes[0]!.name).toBe("仅声明节点的 Mac");
    expect(listed.nodes[0]!.online).toBe(false);
    expect(listed.nodes[0]!.tools.map((t) => t.name)).toEqual([tools[0]!.name]);
  });

  it("节点路由独立校验 Bearer、nodeId 与 JSON，未知路径不泄漏内部错误", async () => {
    const { server } = await startEnv();
    const postRaw = async (route: string, body: string, headers: Record<string, string> = auth()) => {
      const response = await fetch(`${server.url}${route}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body,
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    for (const [route, message] of [
      ["/nodes/register", "节点注册请求必须是合法 JSON"],
      ["/nodes/result", "节点结果请求必须是合法 JSON"],
    ] as const) {
      const malformed = await postRaw(route, "{not-json");
      expect(malformed.status).toBe(400);
      expect(malformed.body).toMatchObject({ code: "INVALID_NODE_REQUEST", error: message });
    }
    for (const invalid of [{}, { callId: "x" }, { callId: "x", ok: "yes" }, { callId: "x", ok: true, nodeId: 7 }]) {
      const response = await resultPost(server.url, invalid);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe("INVALID_NODE_RESULT");
    }
    const unknownCall = await resultPost(server.url, { callId: "never-issued", ok: true, result: "x" });
    expect(unknownCall.status).toBe(404);
    expect(unknownCall.body.code).toBe("NODE_CALL_NOT_FOUND");

    for (const query of ["", "?nodeId="]) {
      const missing = await fetch(`${server.url}/nodes/stream${query}`, { headers: auth() });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toMatchObject({ code: "INVALID_NODE_REQUEST", error: "缺少 nodeId" });
    }
    const missingRecord = await fetch(`${server.url}/nodes/stream?nodeId=not-a-registered-node`, { headers: auth() });
    expect(missingRecord.status).toBe(404);
    expect(await missingRecord.json()).toMatchObject({ code: "NODE_NOT_FOUND" });

    const unknownRouteResponse = await fetch(`${server.url}/nodes/unknown`, { headers: auth() });
    expect(unknownRouteResponse.status).toBe(404);
    expect(await unknownRouteResponse.json()).toMatchObject({ code: "NODE_ROUTE_NOT_FOUND" });
  });

  it("结果上行校验归属与形状；错误回包不消费挂起调用", async () => {
    const { server, hub } = await startEnv();
    const raw = await openRawNode(server.url);
    const pending = hub.invoke("mac_vault_search", { query: "屋顶" });
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await waitFor(() => raw.frames.length === 1, "raw call frame");
    const frame = raw.frames[0]!;
    expect(typeof frame.callId).toBe("string");
    expect(frame.tool).toBe("mac_vault_search");
    expect(frame.args).toEqual({ query: "屋顶" });

    const mismatch = await resultPost(server.url, {
      nodeId: "another-node-id",
      callId: frame.callId,
      ok: true,
      result: "被拒绝",
    });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.code).toBe("NODE_CALL_MISMATCH");
    for (const result of [{ nested: true }, 7, null, ["x"]]) {
      const invalid = await resultPost(server.url, { nodeId: raw.id, callId: frame.callId, ok: true, result });
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({ code: "INVALID_NODE_RESULT", error: "成功结果的 result 必须是字符串" });
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(settled).toBe(false);

    const accepted = await resultPost(server.url, {
      nodeId: raw.id,
      callId: frame.callId,
      ok: true,
      result: "找到 1 条",
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ ok: true, callId: frame.callId });
    await expect(pending).resolves.toBe("找到 1 条");
    const duplicate = await resultPost(server.url, { callId: frame.callId, ok: true, result: "重放" });
    expect(duplicate.status).toBe(404);
    expect(duplicate.body.code).toBe("NODE_CALL_NOT_FOUND");

    const failing = hub.invoke("mac_vault_read", { vault: "notes", path: "missing.md" });
    const failingExpectation = expect(failing).rejects.toMatchObject({
      name: "NodeRemoteToolError",
      code: "NODE_TOOL_FAILED",
      message: "本地节点执行失败：知识库文件不存在",
    });
    await waitFor(() => raw.frames.length === 2, "second raw call frame");
    const failedResult = await resultPost(server.url, {
      callId: raw.frames[1]!.callId,
      ok: false,
      error: "  知识库文件不存在  ",
    });
    expect(failedResult.status).toBe(200);
    await failingExpectation;

    const empty = hub.invoke("macos_calendar", { action: "upcoming" });
    const emptyExpectation = expect(empty).resolves.toBe("");
    await waitFor(() => raw.frames.length === 3, "third raw call frame");
    expect((await resultPost(server.url, { callId: raw.frames[2]!.callId, ok: true })).status).toBe(200);
    await emptyExpectation;
  });

  it("超时后的迟到结果被拒绝；下行流中止会立即让在途调用离线", async () => {
    const { server, hub } = await startEnv({ hub: new NodeBridgeHub({ heartbeatIntervalMs: 60, callTimeoutMs: 40 }) });
    const raw = await openRawNode(server.url);
    const timedOut = hub.invoke("macos_calendar", { action: "upcoming" });
    const timedOutExpectation = expect(timedOut).rejects.toMatchObject({
      name: "NodeToolTimeoutError",
      code: "NODE_TIMEOUT",
      message: "Mac 本地节点响应超时（40ms），请稍后重试",
    });
    await waitFor(() => raw.frames.length === 1, "timed out call frame");
    await timedOutExpectation;
    const late = await resultPost(server.url, { callId: raw.frames[0]!.callId, ok: true, result: "太迟了" });
    expect(late.status).toBe(404);
    expect(late.body.code).toBe("NODE_CALL_NOT_FOUND");
    expect(hub.isOnline(raw.id)).toBe(true);

    const pending = hub.invoke("macos_calendar", { action: "upcoming" }, { timeoutMs: 1_000 });
    const rejection = expect(pending).rejects.toMatchObject({ name: "NodeOfflineError", message: OFFLINE_NODE_MESSAGE });
    await waitFor(() => raw.frames.length === 2, "in-flight call before disconnect");
    const started = Date.now();
    await raw.close();
    await rejection;
    expect(Date.now() - started).toBeLessThan(300);
    await waitFor(() => !hub.isOnline(raw.id), "hub marks aborted stream offline");
    expect(hub.getNode(raw.id)?.online).toBe(false);
  });

  it("节点中心关闭是幂等的，并拒绝新注册、新流与挂起调用", async () => {
    const hub = new NodeBridgeHub({ heartbeatIntervalMs: 60 });
    const reg = hub.register({ tools: descriptorsOf(makeLocal().tools) });
    const writes: string[] = [];
    const stream = {
      destroyed: false,
      writableEnded: false,
      write(chunk: string) {
        writes.push(chunk);
        return true;
      },
      end() {
        this.writableEnded = true;
      },
    };
    hub.attachStream(reg.nodeId, stream);
    expect(writes.join("")).toContain("event: ready");
    const pending = hub.invoke("macos_calendar", { action: "upcoming" });
    const rejection = expect(pending).rejects.toBeInstanceOf(NodeOfflineError);
    hub.close();
    hub.close();
    expect(hub.isClosed).toBe(true);
    expect(hub.listNodes()).toEqual([]);
    expect(stream.writableEnded).toBe(true);
    expect(() => hub.register({ tools: descriptorsOf(makeLocal().tools) })).toThrowError(
      expect.objectContaining({ code: "NODE_HUB_CLOSED", status: 503 }),
    );
    expect(() => hub.attachStream(reg.nodeId, stream)).toThrowError(
      expect.objectContaining({ code: "NODE_HUB_CLOSED" }),
    );
    await rejection;
    await expect(hub.invoke("macos_calendar", {})).rejects.toBeInstanceOf(NodeOfflineError);

    const { server, hub: supplied } = await startEnv();
    await closeServer(server);
    expect(supplied.isClosed).toBe(true);
  });
});

describe("P21 本地权限与知识库沙箱", () => {
  it("真实 PermissionManager 的策略、交互审批、无审批通道和异常均不会误执行本地工具", async () => {
    const { server, hub } = await startEnv();
    const local = makeLocal();
    const approvals: { tool: string; summary: string }[] = [];
    const manager = new PermissionManager(
      { macos_calendar: "deny", macos_reminders: "ask", mac_vault_search: "allow", mac_vault_read: "deny" },
      async (req) => {
        approvals.push({ tool: req.tool, summary: req.summary });
        return "always";
      },
    );
    const connector = launchConnector(server, local, { permissions: manager });
    await waitOnline(connector);
    const registry = new ToolRegistry([]);
    registerRemoteNodeTools(registry, hub);

    await expect(proxyRun(registry, "macos_calendar", { action: "upcoming" })).rejects.toThrow(/本地权限拒绝：.*策略禁止/);
    expect(local.calls).toHaveLength(0);
    const hits = await proxyRun(registry, "mac_vault_search", { query: "屋顶花园" });
    expect(hits).toContain("notes.md");
    expect(local.calls.map((c) => c.tool)).toEqual(["mac_vault_search"]);
    await expect(proxyRun(registry, "mac_vault_read", { vault: "notes", path: "notes.md" })).rejects.toThrow(/本地权限拒绝/);
    expect(local.calls.map((c) => c.tool)).toEqual(["mac_vault_search"]);

    await expect(proxyRun(registry, "macos_reminders", { action: "list" })).resolves.toBe("reminders:list");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.tool).toBe("macos_reminders");
    expect(local.calls.filter((c) => c.tool === "macos_reminders")).toHaveLength(1);
    // 真实 PermissionManager 将 always 转成会话放行；下一次不再弹审批。
    await expect(proxyRun(registry, "macos_reminders", { action: "list" })).resolves.toBe("reminders:list");
    expect(approvals).toHaveLength(1);
    expect(local.calls.filter((c) => c.tool === "macos_reminders")).toHaveLength(2);
    expect(manager.listSessionAllowed()).toContain("macos_reminders");
    const audit = fs.readFileSync(path.join(home, "audit.jsonl"), "utf8");
    expect(audit).toContain('"tool":"macos_reminders"');
    expect(audit).toContain('"decision":"deny"');
    expect(audit).toContain('"decision":"allow"');

    // 未接审批通道：ask 策略默认拒绝。
    await connector.stop();
    const noApprover = makeLocal();
    const locked = launchConnector(server, noApprover, {
      permissions: new PermissionManager({ macos_reminders: "ask", macos_calendar: "allow" }),
    });
    await waitOnline(locked);
    await expect(proxyRun(registry, "macos_reminders", { action: "list" })).rejects.toThrow(/本地权限拒绝/);
    expect(noApprover.calls).toHaveLength(0);
    await expect(proxyRun(registry, "macos_calendar", { action: "upcoming" })).resolves.toBe("calendar:upcoming");

    await connector.stop();
    const deniedByUser = makeLocal();
    const rejecting = launchConnector(server, deniedByUser, {
      permissions: new PermissionManager({ macos_calendar: "ask" }, async () => "deny"),
    });
    await waitOnline(rejecting);
    await expect(proxyRun(registry, "macos_calendar", { action: "upcoming" })).rejects.toThrow(/本地权限拒绝/);
    expect(deniedByUser.calls).toHaveLength(0);
  });

  it("连接器只接受权限层明确的 allow；原始 always、异常与非对象决定都不执行", async () => {
    const { server, hub } = await startEnv();
    const decisions = [
      async () => ({ decision: "always" }) as unknown as PermissionOutcome,
      async () => {
        throw new Error("审批服务异常");
      },
      async () => undefined as unknown as PermissionOutcome,
    ];
    const registry = new ToolRegistry([]);
    registerRemoteNodeTools(registry, hub);
    for (const decision of decisions) {
      const local = makeLocal();
      const connector = launchConnector(server, local, { permissions: { check: decision } });
      await waitOnline(connector);
      const error = await proxyRun(registry, "macos_calendar", { action: "upcoming" }).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(NodeRemoteToolError);
      expect((error as Error).message).toMatch(/本地权限(校验失败|拒绝)/);
      expect(local.calls).toHaveLength(0);
      // 本地拒绝属于工具失败，不是节点离线；后续云端调用仍可再次到达节点。
      expect(error).not.toBeInstanceOf(NodeOfflineError);
      await connector.stop();
    }
    expect(await statusOf(`${server.url}/health`)).toBe(200);
  });

  it("知识库工具只能读取白名单目录内的文件，路径穿越与符号链接逃逸不泄露内容", async () => {
    const { server, hub } = await startEnv();
    const local = makeLocal();
    const connector = launchConnector(server, local);
    await waitOnline(connector);
    const registry = new ToolRegistry([]);
    registerRemoteNodeTools(registry, hub);

    await expect(proxyRun(registry, "mac_vault_read", { vault: "notes", path: "../outside-secret.txt" })).rejects.toThrow(
      NodeRemoteToolError,
    );
    await expect(proxyRun(registry, "mac_vault_read", { vault: "notes", path: local.outside })).rejects.toThrow(NodeRemoteToolError);
    await expect(proxyRun(registry, "mac_vault_read", { vault: "notes", path: "escape-link.txt" })).rejects.toThrow(
      NodeRemoteToolError,
    );
    await expect(proxyRun(registry, "mac_vault_read", { vault: "other", path: "notes.md" })).rejects.toThrow(NodeRemoteToolError);
    const searchResult = await proxyRun(registry, "mac_vault_search", { query: "OUTSIDE_TOP_SECRET_7e91" });
    expect(searchResult).toContain("未找到");
    expect(searchResult).not.toContain("outside-secret");
    expect(searchResult).not.toContain("escape-link");
    expect(searchResult).not.toContain("不应通过");
    const reads = local.calls.filter((c) => c.tool === "mac_vault_read");
    expect(reads).toHaveLength(4);
    for (const call of reads) {
      // 真实工具在沙箱层抛错，不把逃逸文件内容放入错误文本。
      const result = await MAC_VAULT_TOOLS[1]!.run(call.args, local.context).catch((err: unknown) => String(err));
      expect(result).not.toContain("OUTSIDE_TOP_SECRET_7e91");
    }
    for (const error of [
      await proxyRun(registry, "mac_vault_read", { vault: "notes", path: "../outside-secret.txt" }).catch((e: unknown) => String(e)),
    ]) {
      expect(error).not.toContain("OUTSIDE_TOP_SECRET_7e91");
    }
  });
});
