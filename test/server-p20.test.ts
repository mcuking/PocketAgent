/**
 * P20 服务端配置 API 的隔离契约测试。
 * 使用临时状态目录、真实 QuickTunnelManager（假子进程/假 /ready）与本机临时端口 HTTP 服务。
 * 不读取真实 ~/.pocketagent 或根 .env，不启动真实 cloudflared，不访问外网。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Router } from "../src/router.js";
import { startServer, type ServerHandle } from "../src/server.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import type { ChatMessage, LLM } from "../src/llm.js";
import type { Task } from "../src/types.js";
import type { WorkerHandle } from "../src/worker.js";
import { savePublicDomainToDisk, upsertEnvSecret } from "../src/config.js";
import {
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  QuickTunnelManager,
  type TunnelChildProcess,
  type TunnelSpawn,
} from "../src/tunnel.js";

const ACCESS_TOKEN = "local-access-pass-P20-7f3a9c";
const OLD_TOKEN = "cf_SECRET_OLD_1234567890abcd";
const NEW_TOKEN = "cf_SECRET_NEW_9876543210wxyz";
const DOMAIN = "https://pa.example.com";
const NEW_DOMAIN = "https://new.pa.example.com";
const QUICK_URL = "https://p20-fake-quick.trycloudflare.com";

const okLLM: LLM = {
  async complete(_messages: ChatMessage[]) {
    return "ok";
  },
};

class EchoWorker implements WorkerHandle {
  constructor(readonly id = "w1") {}
  async run(task: Task): Promise<string> {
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

const dirs: string[] = [];
const servers: ServerHandle[] = [];
const managers: QuickTunnelManager[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const manager of managers.splice(0)) manager.stop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempState(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocketagent-p20-server-"));
  dirs.push(dir);
  return dir;
}

function readyResponse(readyConnections: number): Response {
  return new Response(JSON.stringify({ status: "ok", readyConnections }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

interface SpawnRecord {
  pid: number;
  bin: string;
  args: string[];
}

interface RuntimeProbe {
  dir: string;
  spawns: SpawnRecord[];
  alive: Set<number>;
  killed: number[];
  fetchCalls: { url: string }[];
  failNextSpawn(): void;
}

interface Ctx extends RuntimeProbe {
  server: ServerHandle;
  manager: QuickTunnelManager | null;
  accessToken: string;
}

async function launch(options: {
  dir?: string;
  withTunnel?: boolean;
  withAuth?: boolean;
} = {}): Promise<Ctx> {
  const dir = options.dir ?? tempState();
  const alive = new Set<number>();
  const killed: number[] = [];
  const spawns: SpawnRecord[] = [];
  const fetchCalls: { url: string }[] = [];
  let nextPid = 52001;
  let shouldThrow = false;

  const spawnImpl: TunnelSpawn = (bin, args, spawnOptions) => {
    if (shouldThrow) {
      shouldThrow = false;
      throw new Error("raw secret spawn exception OLD/NEW tokens must not leak");
    }
    expect(spawnOptions.detached).toBe(true);
    const pid = nextPid++;
    spawns.push({ pid, bin, args: [...args] });
    alive.add(pid);
    const logPath = path.join(dir, "tunnel.log");
    const log = args.includes("run")
      ? "INF Starting metrics server on 127.0.0.1:20241/metrics\n"
      : [
          "INF Starting metrics server on 127.0.0.1:20241/metrics",
          `INF |  ${QUICK_URL}  |`,
          "INF Registered tunnel connection connIndex=0",
          "",
        ].join("\n");
    fs.appendFileSync(logPath, log, "utf8");
    const child: TunnelChildProcess = {
      pid,
      unref() {},
      on() {
        return child;
      },
    };
    return child;
  };

  let manager: QuickTunnelManager | null = null;
  if (options.withTunnel !== false) {
    manager = new QuickTunnelManager(true, {
      stateDir: dir,
      env: {},
      spawnImpl,
      fetchImpl: async (input) => {
        fetchCalls.push({ url: input });
        return readyResponse(1);
      },
      findCloudflaredBinary: () => "/fake/bin/cloudflared",
      isPidAlive: (pid) => alive.has(pid),
      killPid: (pid) => {
        if (alive.delete(pid)) killed.push(pid);
      },
      pollIntervalMs: 5,
      watchdogIntervalMs: 60_000,
    });
    managers.push(manager);
  }

  const accessToken = options.withAuth === false ? "" : ACCESS_TOKEN;
  const server = await startServer({
    router: makeRouter(),
    port: 0,
    host: "127.0.0.1",
    ...(accessToken ? { token: accessToken } : {}),
    ...(manager ? { tunnel: manager, stateDir: dir } : {}),
  });
  servers.push(server);
  return {
    dir,
    server,
    manager,
    accessToken,
    spawns,
    alive,
    killed,
    fetchCalls,
    failNextSpawn() {
      shouldThrow = true;
    },
  };
}

interface CallOptions {
  method?: string;
  raw?: string;
  json?: unknown;
  auth?: boolean;
}

async function call(ctx: Ctx, route: string, options: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.method === "POST") headers["content-type"] = "application/json";
  if (options.auth !== false) headers.authorization = `Bearer ${ctx.accessToken}`;
  return fetch(`${ctx.server.url}${route}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.raw !== undefined
      ? { body: options.raw }
      : options.json !== undefined
        ? { body: JSON.stringify(options.json) }
        : {}),
  });
}

function configure(dir: string, domain: string | null = DOMAIN, token: string | null = OLD_TOKEN): void {
  savePublicDomainToDisk(domain, dir);
  if (token !== null) upsertEnvSecret(CLOUDFLARE_TUNNEL_TOKEN_KEY, token, dir);
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

describe("P20 /health 与 /connection", () => {
  it("/health 保持免鉴权旧契约；/connection 需要访问口令且只回掩码，不启动隧道", async () => {
    const dir = tempState();
    configure(dir);
    const ctx = await launch({ dir, withAuth: true });

    const health = await call(ctx, "/health", { auth: false });
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as any;
    expect(healthBody.ok).toBe(true);
    expect(Array.isArray(healthBody.threads)).toBe(true);
    expect(healthBody.mode).toBe("off");
    expect(JSON.stringify(healthBody)).not.toContain(OLD_TOKEN);

    const denied = await call(ctx, "/connection", { auth: false });
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain(OLD_TOKEN);

    const res = await call(ctx, "/connection");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(OLD_TOKEN);
    expect(text).not.toContain("tokenDigest");
    const body = JSON.parse(text);
    expect(body.token).toBe(ACCESS_TOKEN);
    expect(body.tunnel).toMatchObject({
      available: true,
      running: false,
      publicUrl: null,
      error: null,
      mode: "named",
      publicDomain: DOMAIN,
      tokenConfigured: true,
      tokenMasked: "cf_S••••abcd",
    });
    expect(body.tunnel).not.toHaveProperty("token");
    expect(body.tunnel).not.toHaveProperty("tokenDigest");
    expect(ctx.spawns).toHaveLength(0);
    expect(ctx.fetchCalls).toHaveLength(0);
  });

  it("未接入隧道管理器的实例返回安全默认状态，配置/旧启停端点均明确拒绝", async () => {
    const ctx = await launch({ withTunnel: false, withAuth: false });
    const res = await call(ctx, "/connection");
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.tunnel).toEqual({
      available: false,
      running: false,
      publicUrl: null,
      error: null,
      mode: "quick",
      publicDomain: null,
      tokenConfigured: false,
      tokenMasked: null,
    });
    for (const route of ["/connection/tunnel/config", "/connection/tunnel"]) {
      const denied = await call(ctx, route, { method: "POST", json: { publicDomain: DOMAIN, token: OLD_TOKEN } });
      expect(denied.status).toBe(400);
      expect(await denied.json()).toEqual({ error: "当前实例未接入 QuickTunnelManager" });
    }
  });
});

describe("P20 POST /connection/tunnel/config 鉴权与严格校验", () => {
  it("必须带访问口令；未授权请求既不落盘也不触发任何子进程", async () => {
    const dir = tempState();
    const ctx = await launch({ dir, withAuth: true });
    for (const headers of [{}, { authorization: `Bearer wrong-${ACCESS_TOKEN}` }]) {
      const res = await fetch(`${ctx.server.url}/connection/tunnel/config`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ publicDomain: DOMAIN, token: OLD_TOKEN }),
      });
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).not.toContain(OLD_TOKEN);
      expect(text).not.toContain(ACCESS_TOKEN);
    }
    expect(fs.existsSync(path.join(dir, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "config.json"))).toBe(false);
    expect(ctx.spawns).toHaveLength(0);
  });

  it("坏 JSON、非对象、未知字段、错误类型、非法域名/Token、超长请求体均 400/413，且不改任何磁盘状态", async () => {
    const dir = tempState();
    // 预置现有配置与令牌，确认所有被拒绝的请求都不会半途写入
    savePublicDomainToDisk(null, dir);
    const existingConfig = { ...readJson(path.join(dir, "config.json")) };
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ...existingConfig, publicDomain: DOMAIN, sentinel: "keep" }));
    upsertEnvSecret("OTHER_SECRET_KEY", "keep-other-value", dir);
    upsertEnvSecret(CLOUDFLARE_TUNNEL_TOKEN_KEY, OLD_TOKEN, dir);
    const existingEnv = fs.readFileSync(path.join(dir, ".env"), "utf8");
    const ctx = await launch({ dir });

    const cases: { raw?: string; json?: unknown; status: number; includes?: string; forbidden?: string }[] = [
      { raw: "{bad", status: 400, includes: "请求体不是有效 JSON" },
      { raw: "[]", status: 400, includes: "请求体必须是 JSON 对象" },
      { raw: "null", status: 400, includes: "请求体必须是 JSON 对象" },
      { raw: "\"text\"", status: 400, includes: "请求体必须是 JSON 对象" },
      { json: {}, status: 400, includes: "缺少 publicDomain" },
      { json: { publicDomain: DOMAIN, extra: 1 }, status: 400, includes: "不支持的字段" },
      { json: { publicDomain: 123 }, status: 400, includes: "publicDomain 必须是字符串或 null" },
      { json: { publicDomain: { domain: DOMAIN } }, status: 400 },
      { json: { publicDomain: DOMAIN, token: 123 }, status: 400, includes: "token 必须是字符串或 null" },
      { json: { publicDomain: DOMAIN, token: ["secret"] }, status: 400 },
      { json: { publicDomain: "http://pa.example.com" }, status: 400, includes: "https://" },
      { json: { publicDomain: "https://pa.example.com/path" }, status: 400 },
      { json: { publicDomain: "https://pa.example.com?x=1" }, status: 400 },
      { json: { publicDomain: "https://user:pass@pa.example.com" }, status: 400 },
      { json: { publicDomain: "https://localhost" }, status: 400 },
      { json: { publicDomain: "https://127.0.0.1" }, status: 400 },
      { json: { publicDomain: "https://[::1]" }, status: 400 },
      { json: { publicDomain: null, token: "bad token RAW-INVALID-TOKEN" }, status: 400, forbidden: "RAW-INVALID-TOKEN" },
      { json: { publicDomain: null, token: "with\nnewline RAW-INVALID-TOKEN" }, status: 400, forbidden: "RAW-INVALID-TOKEN" },
      {
        raw: JSON.stringify({ publicDomain: DOMAIN, token: "a".repeat(70_000) }),
        status: 413,
        forbidden: "aaaa",
      },
    ];

    for (const c of cases) {
      const res = await call(ctx, "/connection/tunnel/config", {
        method: "POST",
        ...(c.raw !== undefined ? { raw: c.raw } : { json: c.json }),
      });
      expect(res.status, JSON.stringify(c.json ?? c.raw?.slice(0, 20))).toBe(c.status);
      const text = await res.text();
      expect(text).not.toContain(OLD_TOKEN);
      if (c.includes) expect(text).toContain(c.includes);
      if (c.forbidden) expect(text).not.toContain(c.forbidden);
      expect(JSON.parse(text)).toHaveProperty("error");
    }

    expect(readJson(path.join(dir, "config.json"))).toEqual({ ...existingConfig, publicDomain: DOMAIN, sentinel: "keep" });
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toBe(existingEnv);
    expect(fs.existsSync(path.join(dir, "tunnel.json"))).toBe(false);
    expect(ctx.spawns).toHaveLength(0);
  });

  it("状态目录写入失败返回静态 500，不回显 Token、不调用隧道管理器", async () => {
    const parent = tempState();
    const impossibleState = path.join(parent, "not-a-directory");
    fs.writeFileSync(impossibleState, "occupied", "utf8");
    const ctx = await launch({ dir: impossibleState });
    const res = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: DOMAIN, token: OLD_TOKEN },
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain(OLD_TOKEN);
    expect(JSON.parse(text)).toEqual({ error: "保存固定域名配置失败，请检查状态目录写入权限" });
    expect(ctx.spawns).toHaveLength(0);
    expect(ctx.manager?.getStatus()).toMatchObject({ mode: "quick", tokenConfigured: false, running: false });
  });

  it("域名可写但 .env 保存失败时返回静态 500，不泄露 Token，不启动隧道", async () => {
    const dir = tempState();
    // 让 .env 成为目录：域名 config.json 可写，但令牌文件无法作为普通文件读取/替换
    fs.mkdirSync(path.join(dir, ".env"));
    const ctx = await launch({ dir });
    const res = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: DOMAIN, token: NEW_TOKEN },
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain(NEW_TOKEN);
    expect(JSON.parse(text)).toEqual({ error: "保存 Cloudflare 隧道令牌失败，请检查状态目录写入权限" });
    expect(ctx.spawns).toHaveLength(0);
    expect(ctx.manager?.getStatus()).toMatchObject({ mode: "quick", tokenConfigured: false, running: false });
    // 原本不存在 config.json：令牌落盘失败后应删除刚写入的域名配置，而不是留下半套状态。
    expect(fs.existsSync(path.join(dir, "config.json"))).toBe(false);
  });

  it("令牌落盘失败时按原字节与权限恢复已有 config.json（含未知字段与未改动注释）", async () => {
    const dir = tempState();
    const original = `{\n  "workspace": "/srv/keep",\n  "sentinel": "keep-me",\n  "publicDomain": "https://old.example.com"\n}\n`;
    fs.writeFileSync(path.join(dir, "config.json"), original, { mode: 0o640 });
    fs.chmodSync(path.join(dir, "config.json"), 0o640);
    fs.mkdirSync(path.join(dir, ".env"));
    const ctx = await launch({ dir });
    const res = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: NEW_DOMAIN, token: NEW_TOKEN },
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain(NEW_TOKEN);
    expect(text).not.toContain("rollback");
    expect(JSON.parse(text)).toEqual({ error: "保存 Cloudflare 隧道令牌失败，请检查状态目录写入权限" });
    expect(fs.readFileSync(path.join(dir, "config.json"), "utf8")).toBe(original);
    expect(fs.statSync(path.join(dir, "config.json")).mode & 0o777).toBe(0o640);
    expect(ctx.spawns).toHaveLength(0);
    expect(ctx.manager?.getStatus()).toMatchObject({ mode: "quick", tokenConfigured: false, running: false });
  });
});

describe("P20 在线配置与热重启端到端（真实 Manager + 假 cloudflared）", () => {
  it("保留 Token 热切域名 → 轮换 Token 并保留其他 .env 项 → 省略/空/null 清除回落 Quick，全程仅掩码", async () => {
    const dir = tempState();
    // 预置用户既有密钥文件：接口必须保留无关行与其他 Key
    fs.writeFileSync(
      path.join(dir, ".env"),
      `DEEPSEEK_API_KEY=keep-deepseek-value\n${CLOUDFLARE_TUNNEL_TOKEN_KEY}=${OLD_TOKEN}\n# user comment\n`,
      { mode: 0o600 },
    );
    savePublicDomainToDisk("https://old-config.example.com", dir);
    // 先以旧域名 + 旧 Token 真实启动 Named
    const ctx = await launch({ dir });
    const started = await call(ctx, "/connection/tunnel", { method: "POST", json: { enabled: true } });
    expect(started.status).toBe(200);
    const startedBody = (await started.json()) as any;
    expect(startedBody.ok).toBe(true);
    expect(startedBody.publicUrl).toBe("https://old-config.example.com");
    expect(startedBody.tunnel).toMatchObject({ mode: "named", running: true, tokenMasked: "cf_S••••abcd" });
    expect(ctx.spawns).toHaveLength(1);
    expect(ctx.spawns[0].args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:0",
      "run",
      "--token",
      OLD_TOKEN,
    ]);
    const pid1 = ctx.spawns[0].pid;

    // 省略 token：保持旧 Token；在线切域名，必须热重启并返回新固定 origin
    const domainChange = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: "  https://PA.example.com/  " },
    });
    expect(domainChange.status).toBe(200);
    const domainText = await domainChange.text();
    expect(domainText).not.toContain(OLD_TOKEN);
    expect(domainText).not.toContain(NEW_TOKEN);
    const domainBody = JSON.parse(domainText);
    expect(domainBody).toMatchObject({
      ok: true,
      changed: true,
      restarted: true,
      saved: true,
      publicUrl: DOMAIN,
    });
    expect(domainBody.tunnel).toMatchObject({
      available: true,
      running: true,
      mode: "named",
      publicDomain: DOMAIN,
      publicUrl: DOMAIN,
      tokenConfigured: true,
      tokenMasked: "cf_S••••abcd",
      error: null,
    });
    expect(domainBody.tunnel).not.toHaveProperty("token");
    expect(domainBody.tunnel).not.toHaveProperty("tokenDigest");
    expect(ctx.spawns).toHaveLength(2);
    expect(ctx.killed).toContain(pid1);
    expect(ctx.alive.has(pid1)).toBe(false);
    const pid2 = ctx.spawns[1].pid;
    expect(ctx.spawns[1].args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:0",
      "run",
      "--token",
      OLD_TOKEN,
    ]);
    expect(readJson(path.join(dir, "config.json")).publicDomain).toBe(DOMAIN);
    expect(readJson(path.join(dir, "tunnel.json"))).toMatchObject({ pid: pid2, publicUrl: DOMAIN, mode: "named" });

    // 提供新 Token：轮换并热重启，.env 0600，其他行保留，config/state/响应均无明文
    const rotate = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: DOMAIN, token: NEW_TOKEN },
    });
    expect(rotate.status).toBe(200);
    const rotateText = await rotate.text();
    expect(rotateText).not.toContain(OLD_TOKEN);
    expect(rotateText).not.toContain(NEW_TOKEN);
    expect(JSON.parse(rotateText)).toMatchObject({
      ok: true,
      changed: true,
      restarted: true,
      saved: true,
      publicUrl: DOMAIN,
      tunnel: { running: true, mode: "named", publicDomain: DOMAIN, publicUrl: DOMAIN, tokenMasked: "cf_S••••wxyz" },
    });
    expect(ctx.spawns).toHaveLength(3);
    expect(ctx.killed).toContain(pid2);
    expect(ctx.spawns[2].args.at(-1)).toBe(NEW_TOKEN);
    const pid3 = ctx.spawns[2].pid;
    expect(ctx.alive.has(pid3)).toBe(true);
    expect(fs.statSync(path.join(dir, ".env")).mode & 0o777).toBe(0o600);
    const envAfterRotate = fs.readFileSync(path.join(dir, ".env"), "utf8");
    expect(envAfterRotate).toContain("DEEPSEEK_API_KEY=keep-deepseek-value");
    expect(envAfterRotate).toContain("# user comment");
    expect(envAfterRotate).toContain(`${CLOUDFLARE_TUNNEL_TOKEN_KEY}=${NEW_TOKEN}`);
    expect(envAfterRotate).not.toContain(OLD_TOKEN);
    const rawConfig = fs.readFileSync(path.join(dir, "config.json"), "utf8");
    expect(rawConfig).not.toContain(OLD_TOKEN);
    expect(rawConfig).not.toContain(NEW_TOKEN);
    expect(rawConfig).toContain(DOMAIN);
    const rawState = fs.readFileSync(path.join(dir, "tunnel.json"), "utf8");
    expect(rawState).not.toContain(OLD_TOKEN);
    expect(rawState).not.toContain(NEW_TOKEN);
    const rawLog = fs.readFileSync(path.join(dir, "tunnel.log"), "utf8");
    expect(rawLog).not.toContain(OLD_TOKEN);
    expect(rawLog).not.toContain(NEW_TOKEN);

    // 省略 token 且运行时无变化：不重启
    const unchanged = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: DOMAIN },
    });
    expect(unchanged.status).toBe(200);
    const unchangedText = await unchanged.text();
    expect(unchangedText).not.toContain(NEW_TOKEN);
    expect(JSON.parse(unchangedText)).toMatchObject({
      ok: true,
      changed: false,
      restarted: false,
      saved: true,
      publicUrl: DOMAIN,
    });
    expect(ctx.spawns).toHaveLength(3);
    expect(ctx.alive.has(pid3)).toBe(true);

    // 空串等价于清除 Token → 回落 Quick（仍保留已存固定域名配置）
    const clear = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: DOMAIN, token: "   " },
    });
    expect(clear.status).toBe(200);
    const clearText = await clear.text();
    expect(clearText).not.toContain(NEW_TOKEN);
    expect(clearText).not.toContain(OLD_TOKEN);
    const clearBody = JSON.parse(clearText);
    expect(clearBody).toMatchObject({
      ok: true,
      changed: true,
      restarted: true,
      saved: true,
      publicUrl: QUICK_URL,
      tunnel: {
        running: true,
        mode: "quick",
        publicUrl: QUICK_URL,
        publicDomain: DOMAIN,
        tokenConfigured: false,
        tokenMasked: null,
      },
    });
    expect(clearBody.tunnel).not.toHaveProperty("token");
    expect(ctx.spawns).toHaveLength(4);
    expect(ctx.killed).toContain(pid3);
    expect(ctx.spawns[3].args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:0",
      "--url",
      `http://127.0.0.1:${ctx.server.port}`,
    ]);
    const pid4 = ctx.spawns[3].pid;
    expect(ctx.alive.has(pid4)).toBe(true);
    expect(fs.statSync(path.join(dir, ".env")).mode & 0o777).toBe(0o600);
    const envAfterClear = fs.readFileSync(path.join(dir, ".env"), "utf8");
    expect(envAfterClear).toContain("DEEPSEEK_API_KEY=keep-deepseek-value");
    expect(envAfterClear).toContain("# user comment");
    expect(envAfterClear).not.toContain(CLOUDFLARE_TUNNEL_TOKEN_KEY);
    expect(envAfterClear).not.toContain(NEW_TOKEN);
    expect(readJson(path.join(dir, "config.json")).publicDomain).toBe(DOMAIN);
    const stateAfterClear = readJson(path.join(dir, "tunnel.json"));
    expect(stateAfterClear.mode).toBe("quick");
    expect(stateAfterClear.publicUrl).toBe(QUICK_URL);
    expect(stateAfterClear.tokenDigest).toBeUndefined();

    // domain=null 且已无 Token：关闭固定域名配置，仍在运行的 Quick 不做无谓重启
    const disabled = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: null },
    });
    expect(disabled.status).toBe(200);
    const disabledBody = (await disabled.json()) as any;
    expect(disabledBody).toMatchObject({
      ok: true,
      changed: true,
      restarted: false,
      saved: true,
      publicUrl: QUICK_URL,
    });
    expect(disabledBody.tunnel).toMatchObject({
      running: true,
      mode: "quick",
      publicDomain: null,
      tokenConfigured: false,
      tokenMasked: null,
    });
    expect(ctx.spawns).toHaveLength(4);
    expect(ctx.alive.has(pid4)).toBe(true);
    expect(fs.existsSync(path.join(dir, "config.json"))).toBe(true);
    const finalConfig = readJson(path.join(dir, "config.json"));
    expect(finalConfig).not.toHaveProperty("publicDomain");
    expect(JSON.stringify(finalConfig)).not.toContain(OLD_TOKEN);
    expect(JSON.stringify(finalConfig)).not.toContain(NEW_TOKEN);

    const finalGet = await call(ctx, "/connection");
    expect(finalGet.status).toBe(200);
    const finalText = await finalGet.text();
    expect(finalText).not.toContain(OLD_TOKEN);
    expect(finalText).not.toContain(NEW_TOKEN);
    expect(JSON.parse(finalText).tunnel).toMatchObject({
      running: true,
      mode: "quick",
      publicUrl: QUICK_URL,
      tokenConfigured: false,
      tokenMasked: null,
    });
  });

  it("显式 token:null 可在不传域名之外字段的情况下清除令牌；未全配不会进入 Named", async () => {
    const dir = tempState();
    configure(dir, DOMAIN, OLD_TOKEN);
    const ctx = await launch({ dir });
    await expect(ctx.manager!.start(ctx.server.port, 1500)).resolves.toBe(DOMAIN);
    expect(ctx.manager!.getStatus().running).toBe(true);

    const res = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: DOMAIN, token: null },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(OLD_TOKEN);
    const body = JSON.parse(text);
    expect(body).toMatchObject({ ok: true, changed: true, restarted: true, publicUrl: QUICK_URL });
    expect(body.tunnel).toMatchObject({ mode: "quick", tokenConfigured: false, tokenMasked: null, running: true });
    expect(ctx.spawns).toHaveLength(2);
    expect(ctx.spawns[1].args).toContain("--url");
    expect(ctx.spawns[1].args).not.toContain("--token");
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).not.toContain(CLOUDFLARE_TUNNEL_TOKEN_KEY);
    expect(readJson(path.join(dir, "config.json")).publicDomain).toBe(DOMAIN);
  });

  it("配置已安全落盘但热重启失败：502 标明 saved，只返回静态安全状态，旧进程已清理且磁盘可用新凭据恢复", async () => {
    const dir = tempState();
    configure(dir, DOMAIN, OLD_TOKEN);
    const ctx = await launch({ dir });
    await expect(ctx.manager!.start(ctx.server.port, 1500)).resolves.toBe(DOMAIN);
    const oldPid = ctx.spawns[0].pid;
    ctx.failNextSpawn();

    const res = await call(ctx, "/connection/tunnel/config", {
      method: "POST",
      json: { publicDomain: NEW_DOMAIN, token: NEW_TOKEN },
    });
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain(OLD_TOKEN);
    expect(text).not.toContain(NEW_TOKEN);
    expect(text).not.toContain("raw secret");
    const body = JSON.parse(text);
    expect(body).toMatchObject({
      ok: false,
      changed: true,
      restarted: false,
      saved: true,
      error: "启动 cloudflared 失败",
    });
    expect(body.tunnel).toMatchObject({
      running: false,
      mode: "named",
      publicDomain: NEW_DOMAIN,
      tokenConfigured: true,
      tokenMasked: "cf_S••••wxyz",
      error: "启动 cloudflared 失败",
    });
    expect(body.tunnel).not.toHaveProperty("token");
    expect(ctx.alive.has(oldPid)).toBe(false);
    expect(ctx.alive.size).toBe(0);

    // 新配置确已落盘：域名/新 Token 都保存，没有旧明文混入
    expect(readJson(path.join(dir, "config.json")).publicDomain).toBe(NEW_DOMAIN);
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toContain(`${CLOUDFLARE_TUNNEL_TOKEN_KEY}=${NEW_TOKEN}`);
    expect(fs.readFileSync(path.join(dir, "config.json"), "utf8")).not.toContain(NEW_TOKEN);
    // 失败的隧道不会留下伪活状态文件（旧 pid 已停止并清理）
    expect(fs.existsSync(path.join(dir, "tunnel.json"))).toBe(false);

    const denied = await call(ctx, "/connection");
    const deniedText = await denied.text();
    expect(deniedText).not.toContain(NEW_TOKEN);
    expect(JSON.parse(deniedText).tunnel).toMatchObject({ running: false, error: "启动 cloudflared 失败" });

    // 后续启动按新配置恢复 Named
    const restarted = await call(ctx, "/connection/tunnel", { method: "POST", json: { enabled: true } });
    expect(restarted.status).toBe(200);
    const restartedText = await restarted.text();
    expect(restartedText).not.toContain(NEW_TOKEN);
    expect(JSON.parse(restartedText)).toMatchObject({ ok: true, publicUrl: NEW_DOMAIN });
    expect(ctx.spawns).toHaveLength(2);
    expect(ctx.spawns[1].args.at(-1)).toBe(NEW_TOKEN);
  });
});

describe("P20 旧 /connection/tunnel 启停契约回归", () => {
  it("未配置时仍可用 enabled:true/false 启停 Quick；非法 JSON 返回 400 不回显凭据", async () => {
    const ctx = await launch();
    const started = await call(ctx, "/connection/tunnel", { method: "POST", json: { enabled: true } });
    expect(started.status).toBe(200);
    const startedBody = (await started.json()) as any;
    expect(startedBody.ok).toBe(true);
    expect(startedBody.publicUrl).toBe(QUICK_URL);
    expect(startedBody.tunnel).toMatchObject({ mode: "quick", running: true, available: true });
    expect(ctx.spawns).toHaveLength(1);
    expect(ctx.spawns[0].args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:0",
      "--url",
      `http://127.0.0.1:${ctx.server.port}`,
    ]);
    expect(ctx.alive.has(ctx.spawns[0].pid)).toBe(true);

    const stopped = await call(ctx, "/connection/tunnel", { method: "POST", json: { enabled: false } });
    expect(stopped.status).toBe(200);
    expect((await stopped.json()) as any).toMatchObject({
      ok: true,
      tunnel: { running: false, publicUrl: null, mode: "quick" },
    });
    expect(ctx.alive.has(ctx.spawns[0].pid)).toBe(false);

    for (const raw of ["{bad", "[]", "null"]) {
      const bad = await call(ctx, "/connection/tunnel", { method: "POST", raw });
      expect(bad.status).toBe(400);
      const text = await bad.text();
      expect(text).not.toContain(OLD_TOKEN);
      expect(JSON.parse(text)).toHaveProperty("error");
    }
    expect(ctx.spawns).toHaveLength(1);
  });

  it("start reject 的底层异常文本绝不回显；只返回 Manager 的安全状态或固定兜底", async () => {
    const ctx = await launch();
    const manager = ctx.manager!;
    const realStart = manager.start.bind(manager);
    const sensitive = "SENSITIVE-UPSTREAM cf_SECRET_reject --token raw-token-value";
    manager.start = async () => {
      throw new Error(sensitive);
    };
    const rejected = await call(ctx, "/connection/tunnel", { method: "POST", json: { enabled: true } });
    expect(rejected.status).toBe(500);
    const rejectedText = await rejected.text();
    expect(rejectedText).not.toContain("SENSITIVE-UPSTREAM");
    expect(rejectedText).not.toContain("cf_SECRET_reject");
    expect(JSON.parse(rejectedText)).toEqual({ error: "公网穿透隧道启动失败" });
    manager.start = realStart;

    ctx.failNextSpawn();
    const failed = await call(ctx, "/connection/tunnel", { method: "POST", json: { enabled: true } });
    expect(failed.status).toBe(500);
    const failedText = await failed.text();
    for (const forbidden of ["SENSITIVE-UPSTREAM", "raw secret spawn exception", OLD_TOKEN, ACCESS_TOKEN]) {
      expect(failedText).not.toContain(forbidden);
    }
    expect(JSON.parse(failedText)).toEqual({ error: manager.getStatus().error });
    expect(JSON.parse(failedText).error).toBe("启动 cloudflared 失败");
    expect(ctx.spawns).toHaveLength(0);
  });
});
