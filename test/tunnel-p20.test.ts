/**
 * P20：固定域名 Named Tunnel + 零配置 Quick Tunnel 回归。
 * 全部离线隔离：临时状态目录、假 cloudflared 子进程、假 /ready、注入 PID 表。
 * 绝不读取真实 ~/.pocketagent / 根 .env，不启动真实隧道或发起网络请求。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizePublicDomain, savePublicDomainToDisk, upsertEnvSecret } from "../src/config.js";
import {
  CLOUDFLARE_TUNNEL_TOKEN_KEY,
  QuickTunnelManager,
  maskTunnelToken,
  normalizeTunnelToken,
  type QuickTunnelManagerOptions,
  type TunnelChildProcess,
  type TunnelFetch,
  type TunnelSpawn,
} from "../src/tunnel.js";

const OLD_TOKEN = "cf_SECRET_old_token_1234567890abcd";
const NEW_TOKEN = "cf_SECRET_new_token_9876543210wxyz";
const DOMAIN = "https://pa.example.com";
const READY_URL = "http://127.0.0.1:20241/ready";

const dirs: string[] = [];
const managers: QuickTunnelManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempState(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocketagent-p20-tunnel-"));
  dirs.push(dir);
  return dir;
}

function readyResponse(readyConnections: number, ok = true): Response {
  return new Response(JSON.stringify({ status: "ok", readyConnections }), {
    status: ok ? 200 : 503,
    headers: { "content-type": "application/json" },
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface SpawnRecord {
  index: number;
  pid: number;
  bin: string;
  args: string[];
}

interface HarnessOptions {
  logFor?: (spawn: SpawnRecord) => string | null;
  fetch?: TunnelFetch;
  watchdogIntervalMs?: number;
  spawnError?: "throw" | "emit";
}

function defaultLog(args: readonly string[]): string | null {
  if (args.includes("run")) {
    // 即使日志里混入一个随机 trycloudflare URL，固定模式也只能返回配置的公网域名
    return [
      "INF Starting metrics server on 127.0.0.1:20241/metrics",
      "INF https://ignored-random.trycloudflare.com should never be used in named mode",
      "",
    ].join("\n");
  }
  return [
    "INF Starting metrics server on 127.0.0.1:20241/metrics",
    "INF |  https://alpha-beta.trycloudflare.com  |",
    "INF Registered tunnel connection connIndex=0",
    "",
  ].join("\n");
}

function makeHarness(options: HarnessOptions = {}) {
  const dir = tempState();
  const alive = new Set<number>();
  const killed: number[] = [];
  const spawns: SpawnRecord[] = [];
  const fetchCalls: { url: string }[] = [];
  const childErrors = new Map<number, ((error: Error) => void)[]>();
  let nextPid = 41001;
  let fetchHandler: TunnelFetch =
    options.fetch ?? (async () => readyResponse(1));

  const spawnImpl: TunnelSpawn = (bin, args, spawnOpts) => {
    if (options.spawnError === "throw") throw new Error("spawn failed with raw secret");
    const index = spawns.length + 1;
    const pid = nextPid++;
    const record: SpawnRecord = { index, pid, bin, args: [...args] };
    spawns.push(record);
    alive.add(pid);
    expect(spawnOpts.detached).toBe(true);
    const log = options.logFor ? options.logFor(record) : defaultLog(args);
    if (log !== null) fs.appendFileSync(path.join(dir, "tunnel.log"), log, "utf8");
    const child: TunnelChildProcess = {
      pid,
      unref() {},
      on(event, listener) {
        if (event === "error") {
          const list = childErrors.get(pid) ?? [];
          list.push(listener);
          childErrors.set(pid, list);
        }
        return child;
      },
    };
    if (options.spawnError === "emit") {
      queueMicrotask(() => {
        for (const listener of childErrors.get(pid) ?? []) listener(new Error("spawn ENOENT raw secret"));
      });
    }
    return child;
  };

  const baseOptions = (): QuickTunnelManagerOptions => ({
    stateDir: dir,
    env: {},
    spawnImpl,
    fetchImpl: (input, init) => {
      fetchCalls.push({ url: input });
      return fetchHandler(input, init);
    },
    findCloudflaredBinary: () => "/fake/bin/cloudflared",
    isPidAlive: (pid) => alive.has(pid),
    killPid: (pid) => {
      if (alive.delete(pid)) killed.push(pid);
    },
    pollIntervalMs: 5,
    watchdogIntervalMs: options.watchdogIntervalMs ?? 60_000,
  });

  const newManager = (overrides: Partial<QuickTunnelManagerOptions> = {}): QuickTunnelManager => {
    const manager = new QuickTunnelManager(true, { ...baseOptions(), ...overrides });
    managers.push(manager);
    return manager;
  };

  const configureNamed = (
    domain: string | null = DOMAIN,
    token: string | null = OLD_TOKEN,
  ): void => {
    savePublicDomainToDisk(domain, dir);
    if (token !== null) upsertEnvSecret(CLOUDFLARE_TUNNEL_TOKEN_KEY, token, dir);
  };

  return {
    dir,
    alive,
    killed,
    spawns,
    fetchCalls,
    configureNamed,
    newManager,
    setFetch(handler: TunnelFetch) {
      fetchHandler = handler;
    },
    emitError(pid: number) {
      for (const listener of childErrors.get(pid) ?? []) listener(new Error("raw spawn failure"));
    },
    manager: newManager(),
  };
}

describe("P20 Named Tunnel 配置校验与脱敏", () => {
  it("域名只接受 HTTPS origin，拒绝路径、凭据、内网 IP 与 localhost", () => {
    expect(normalizePublicDomain("  https://PA.example.com/  ")).toBe("https://pa.example.com");
    expect(normalizePublicDomain("https://pa.example.com:8443")).toBe("https://pa.example.com:8443");
    expect(normalizePublicDomain("")).toBeNull();
    expect(normalizePublicDomain(null)).toBeNull();
    const invalid = [
      "http://pa.example.com",
      "https://pa.example.com/path",
      "https://pa.example.com/?x=1",
      "https://pa.example.com/#frag",
      "https://user:pass@pa.example.com",
      "https://localhost",
      "https://127.0.0.1",
      "https://[::1]",
      "https://intranet",
      "ftp://pa.example.com",
      "not a url",
    ];
    for (const input of invalid) {
      expect(() => normalizePublicDomain(input)).toThrow();
      try {
        normalizePublicDomain(input);
      } catch (err) {
        expect((err as Error).message).not.toContain(input);
      }
    }
  });

  it("Token 校验/掩码不回显原文；短 Token 全遮蔽，长 Token 仅露首尾四位", () => {
    expect(normalizeTunnelToken("  cf_abc=123  ")).toBe("cf_abc=123");
    expect(normalizeTunnelToken("")).toBeNull();
    expect(normalizeTunnelToken(null)).toBeNull();
    expect(maskTunnelToken(null)).toBeNull();
    expect(maskTunnelToken("")).toBeNull();
    expect(maskTunnelToken("tiny-tok")).toBe("••••••••");
    expect(maskTunnelToken(OLD_TOKEN)).toBe("cf_S••••abcd");
    expect(maskTunnelToken(OLD_TOKEN)).not.toContain("SECRET");
    for (const bad of ["has space SECRET", "line\nbreak SECRET", "tab\tSECRET", "中文令牌", `x${"a".repeat(4097)}`]) {
      let leaked = "";
      try {
        normalizeTunnelToken(bad);
      } catch (err) {
        leaked = (err as Error).message;
      }
      expect(leaked).toContain("Cloudflare 隧道令牌格式无效");
      expect(leaked).not.toContain(bad);
      expect(leaked).not.toContain("SECRET");
    }
  });
});

describe("P20 Named Tunnel 启动参数与真实 /ready 就绪", () => {
  it("固定模式严格使用 run --token argv，publicUrl 固定为 publicDomain，状态/日志/响应无明文 Token", async () => {
    const h = makeHarness();
    h.configureNamed();
    const manager = h.newManager();

    const before = manager.getStatus();
    expect(before).toMatchObject({
      available: true,
      running: false,
      mode: "named",
      publicDomain: DOMAIN,
      tokenConfigured: true,
      tokenMasked: "cf_S••••abcd",
    });
    expect(JSON.stringify(before)).not.toContain(OLD_TOKEN);
    expect(fs.statSync(path.join(h.dir, ".env")).mode & 0o777).toBe(0o600);

    const publicUrl = await manager.start(4318, 1500);
    expect(publicUrl).toBe(DOMAIN);
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0].bin).toBe("/fake/bin/cloudflared");
    expect(h.spawns[0].args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:0",
      "run",
      "--token",
      OLD_TOKEN,
    ]);
    expect(h.spawns[0].args).not.toContain("--url");
    expect(h.fetchCalls.length).toBeGreaterThanOrEqual(1);
    expect(h.fetchCalls[0].url).toBe(READY_URL);

    const after = manager.getStatus();
    expect(after.running).toBe(true);
    expect(after.publicUrl).toBe(DOMAIN);
    expect(after.error).toBeNull();
    expect(JSON.stringify(after)).not.toContain(OLD_TOKEN);

    const saved = JSON.parse(fs.readFileSync(path.join(h.dir, "tunnel.json"), "utf8"));
    expect(saved.publicUrl).toBe(DOMAIN);
    expect(saved.mode).toBe("named");
    expect(saved.tokenDigest).toBe(createHash("sha256").update(OLD_TOKEN).digest("hex"));
    const rawState = fs.readFileSync(path.join(h.dir, "tunnel.json"), "utf8");
    expect(rawState).not.toContain(OLD_TOKEN);
    expect(fs.readFileSync(path.join(h.dir, "tunnel.log"), "utf8")).not.toContain(OLD_TOKEN);
    expect(fs.readFileSync(path.join(h.dir, "config.json"), "utf8")).not.toContain(OLD_TOKEN);

    manager.stop();
    expect(h.alive.has(h.spawns[0].pid)).toBe(false);
    expect(manager.getStatus().running).toBe(false);
  });

  it("readyConnections=0 明确不就绪；直到 /ready 返回 >=1 才完成启动", async () => {
    const h = makeHarness();
    h.configureNamed();
    let readyConnections = 0;
    h.setFetch(async () => readyResponse(readyConnections));
    const manager = h.newManager();

    let settled = false;
    const start = manager.start(4318, 1500);
    start.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await waitFor(() => h.fetchCalls.length >= 2);
    await delay(30);
    expect(settled).toBe(false);
    expect(manager.getStatus().running).toBe(false);
    expect(h.alive.has(h.spawns[0].pid)).toBe(true);

    readyConnections = 1;
    await expect(start).resolves.toBe(DOMAIN);
    expect(manager.getStatus().running).toBe(true);
    manager.stop();
  });

  it("非 200、网络拒绝均不能就绪；超时清理子进程且迟到的 /ready 不会复活状态", async () => {
    const h = makeHarness();
    h.configureNamed();
    h.setFetch(async () => readyResponse(1, false));
    const manager = h.newManager();

    await expect(manager.start(4318, 35)).rejects.toThrow("建立固定域名隧道超时");
    expect(h.alive.size).toBe(0);
    expect(fs.existsSync(path.join(h.dir, "tunnel.json"))).toBe(false);

    h.setFetch(async () => {
      throw new Error("ECONNREFUSED raw network failure");
    });
    await expect(manager.start(4318, 35)).rejects.toThrow("建立固定域名隧道超时");
    expect(h.alive.size).toBe(0);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.setFetch(async () => {
      await gate;
      return readyResponse(1);
    });
    const failed = await manager.start(4318, 40).catch((err: Error) => err);
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toBe("建立固定域名隧道超时");
    expect((failed as Error).message).not.toContain(OLD_TOKEN);
    expect(manager.getStatus().running).toBe(false);
    expect(manager.getStatus().error).toBe("建立固定域名隧道超时");
    expect(h.alive.size).toBe(0);
    release();
    await delay(25);
    expect(manager.getStatus().running).toBe(false);
    expect(manager.getStatus().publicUrl).toBeNull();
    expect(h.spawns).toHaveLength(3);
    expect(JSON.stringify(manager.getStatus())).not.toContain(OLD_TOKEN);
  });

  it("子进程抛错或异步 error 事件只返回静态错误，不泄露底层异常或 Token", async () => {
    const thrown = makeHarness({ spawnError: "throw" });
    thrown.configureNamed();
    const manager1 = thrown.newManager();
    const err1 = await manager1.start(4318, 80).catch((err: Error) => err);
    expect((err1 as Error).message).toBe("启动 cloudflared 失败");
    expect((err1 as Error).message).not.toContain(OLD_TOKEN);

    const emitted = makeHarness({ spawnError: "emit" });
    emitted.configureNamed();
    const manager2 = emitted.newManager();
    const err2 = await manager2.start(4318, 300).catch((err: Error) => err);
    expect((err2 as Error).message).toBe("建立固定域名隧道超时");
    expect((err2 as Error).message).not.toContain("raw secret");
    expect((err2 as Error).message).not.toContain(OLD_TOKEN);
    expect(emitted.spawns).toHaveLength(1);
    expect(emitted.alive.size).toBe(0);
    expect(emitted.killed).toContain(emitted.spawns[0].pid);
  });
});

describe("P20 零配置 Quick Tunnel 兼容", () => {
  it("两者都未配置时完全保留 Quick 参数、随机域名与 /ready 探针，状态为 quick", async () => {
    const h = makeHarness();
    const manager = h.newManager();
    expect(manager.getStatus()).toMatchObject({
      mode: "quick",
      publicDomain: null,
      tokenConfigured: false,
      tokenMasked: null,
      running: false,
    });
    const publicUrl = await manager.start(4318, 1500);
    expect(publicUrl).toBe("https://alpha-beta.trycloudflare.com");
    expect(h.spawns[0].args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:0",
      "--url",
      "http://127.0.0.1:4318",
    ]);
    expect(manager.getStatus()).toMatchObject({
      mode: "quick",
      running: true,
      publicUrl: "https://alpha-beta.trycloudflare.com",
      tokenConfigured: false,
    });
    await expect(manager.verifyConnectorReady()).resolves.toBe(true);
    expect(h.fetchCalls.at(-1)?.url).toBe(READY_URL);
    const saved = JSON.parse(fs.readFileSync(path.join(h.dir, "tunnel.json"), "utf8"));
    expect(saved.mode).toBe("quick");
    expect(saved.tokenDigest).toBeUndefined();
    expect(saved.args).toBeUndefined();
    manager.stop();
  });

  it("只配置域名或只配置 Token 的任一半都不算固定模式，仍回退 Quick", async () => {
    const domainOnly = makeHarness();
    domainOnly.configureNamed(DOMAIN, null);
    const m1 = domainOnly.newManager();
    expect(m1.getStatus()).toMatchObject({ mode: "quick", publicDomain: DOMAIN, tokenConfigured: false });
    await expect(m1.start(4318, 1500)).resolves.toBe("https://alpha-beta.trycloudflare.com");
    expect(domainOnly.spawns[0].args).toContain("--url");
    m1.stop();

    const tokenOnly = makeHarness();
    tokenOnly.configureNamed(null, OLD_TOKEN);
    const m2 = tokenOnly.newManager();
    expect(m2.getStatus()).toMatchObject({
      mode: "quick",
      publicDomain: null,
      tokenConfigured: true,
      tokenMasked: "cf_S••••abcd",
    });
    expect(JSON.stringify(m2.getStatus())).not.toContain(OLD_TOKEN);
    await expect(m2.start(4318, 1500)).resolves.toBe("https://alpha-beta.trycloudflare.com");
    expect(tokenOnly.spawns[0].args).toContain("--url");
    expect(tokenOnly.spawns[0].args).not.toContain("--token");
    m2.stop();
  });
});

describe("P20 状态恢复与 30s 级自愈", () => {
  it("同模式/域名/Token 指纹/端口且边缘 /ready 健康时复用 persisted Named 进程，不重复 spawn", async () => {
    const h = makeHarness();
    h.configureNamed();
    const first = h.newManager();
    await first.start(4318, 1500);
    const pid = h.spawns[0].pid;
    const saved = fs.readFileSync(path.join(h.dir, "tunnel.json"), "utf8");
    first.stop();
    // 模拟服务进程退出后 cloudflared 仍存活并保留状态文件
    h.alive.add(pid);
    fs.writeFileSync(path.join(h.dir, "tunnel.json"), saved, "utf8");
    const fetchesBefore = h.fetchCalls.length;
    const restored = h.newManager();

    expect(restored.getStatus()).toMatchObject({ running: true, publicUrl: DOMAIN, mode: "named" });
    await expect(restored.start(4318, 1500)).resolves.toBe(DOMAIN);
    expect(h.spawns).toHaveLength(1);
    expect(h.fetchCalls.length).toBe(fetchesBefore + 1);
    expect(h.fetchCalls.at(-1)?.url).toBe(READY_URL);
    restored.stop();
  });

  it("旧 Quick 状态在现配置为 Named 时被清理并按新配置重建", async () => {
    const h = makeHarness();
    const quick = h.newManager();
    await quick.start(4318, 1500);
    const oldPid = h.spawns[0].pid;
    const oldState = fs.readFileSync(path.join(h.dir, "tunnel.json"), "utf8");
    quick.stop();
    h.alive.add(oldPid);
    fs.writeFileSync(path.join(h.dir, "tunnel.json"), oldState, "utf8");
    h.configureNamed();

    const named = h.newManager();
    expect(named.getStatus().running).toBe(false);
    expect(h.alive.has(oldPid)).toBe(false);
    expect(h.killed).toContain(oldPid);
    expect(fs.existsSync(path.join(h.dir, "tunnel.json"))).toBe(false);

    await expect(named.start(4318, 1500)).resolves.toBe(DOMAIN);
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[1].args).toContain("--token");
    expect(h.spawns[1].pid).not.toBe(oldPid);
    const saved = JSON.parse(fs.readFileSync(path.join(h.dir, "tunnel.json"), "utf8"));
    expect(saved.publicUrl).toBe(DOMAIN);
    expect(saved.mode).toBe("named");
    named.stop();
  });

  it("域名切换、Token 轮换或 recorded zombie 错误都会清理旧进程，不能复用旧公网地址", async () => {
    // 域名切换
    const domainCase = makeHarness();
    domainCase.configureNamed();
    const oldDomainManager = domainCase.newManager();
    await oldDomainManager.start(4318, 1500);
    const pidA = domainCase.spawns[0].pid;
    const stateA = fs.readFileSync(path.join(domainCase.dir, "tunnel.json"), "utf8");
    oldDomainManager.stop();
    domainCase.alive.add(pidA);
    fs.writeFileSync(path.join(domainCase.dir, "tunnel.json"), stateA, "utf8");
    savePublicDomainToDisk("https://new.example.com", domainCase.dir);
    const newDomainManager = domainCase.newManager();
    expect(newDomainManager.getStatus()).toMatchObject({
      running: false,
      publicDomain: "https://new.example.com",
      mode: "named",
    });
    expect(domainCase.killed).toContain(pidA);
    await expect(newDomainManager.start(4318, 1500)).resolves.toBe("https://new.example.com");
    expect(domainCase.spawns).toHaveLength(2);
    newDomainManager.stop();

    // Token 轮换（同域名同端口，仅 .env 值变化 → 指纹不匹配）
    const tokenCase = makeHarness();
    tokenCase.configureNamed(DOMAIN, OLD_TOKEN);
    const oldTokenManager = tokenCase.newManager();
    await oldTokenManager.start(4318, 1500);
    const pidB = tokenCase.spawns[0].pid;
    const stateB = fs.readFileSync(path.join(tokenCase.dir, "tunnel.json"), "utf8");
    oldTokenManager.stop();
    tokenCase.alive.add(pidB);
    fs.writeFileSync(path.join(tokenCase.dir, "tunnel.json"), stateB, "utf8");
    upsertEnvSecret(CLOUDFLARE_TUNNEL_TOKEN_KEY, NEW_TOKEN, tokenCase.dir);
    const rotatedManager = tokenCase.newManager();
    expect(rotatedManager.getStatus().running).toBe(false);
    expect(tokenCase.killed).toContain(pidB);
    await expect(rotatedManager.start(4318, 1500)).resolves.toBe(DOMAIN);
    expect(tokenCase.spawns).toHaveLength(2);
    expect(tokenCase.spawns[1].args.at(-1)).toBe(NEW_TOKEN);
    expect(fs.readFileSync(path.join(tokenCase.dir, "tunnel.json"), "utf8")).not.toContain(OLD_TOKEN);
    rotatedManager.stop();

    // 日志出现 Unauthorized: Tunnel → 视为 zombie，即使 PID 仍在也杀掉重建
    const zombieCase = makeHarness();
    zombieCase.configureNamed();
    const zombieOld = zombieCase.newManager();
    await zombieOld.start(4318, 1500);
    const pidC = zombieCase.spawns[0].pid;
    const stateC = fs.readFileSync(path.join(zombieCase.dir, "tunnel.json"), "utf8");
    zombieOld.stop();
    zombieCase.alive.add(pidC);
    fs.writeFileSync(path.join(zombieCase.dir, "tunnel.json"), stateC, "utf8");
    fs.appendFileSync(path.join(zombieCase.dir, "tunnel.log"), "ERR Unauthorized: Tunnel token invalid\n");
    const zombieNew = zombieCase.newManager();
    expect(zombieNew.getStatus().running).toBe(false);
    expect(zombieCase.alive.has(pidC)).toBe(false);
    zombieNew.stop();
  });

  it("Watchdog 单次 /ready 失败先观察，连续两次失败才杀旧进程并按 Named 配置重建", async () => {
    const h = makeHarness({ watchdogIntervalMs: 15 });
    h.configureNamed();
    let healthy = true;
    h.setFetch(async () => readyResponse(healthy ? 1 : 0));
    const manager = h.newManager();
    await manager.start(4318, 1500);
    expect(h.spawns).toHaveLength(1);
    const pid1 = h.spawns[0].pid;
    const initialFetches = h.fetchCalls.length;

    healthy = false;
    await waitFor(() => h.fetchCalls.length >= initialFetches + 1);
    expect(h.spawns).toHaveLength(1);
    expect(manager.getStatus().running).toBe(true);
    expect(h.alive.has(pid1)).toBe(true);

    // 重建后立刻让探针恢复，验证第二次失败触发 restart Named 且重新 ready 后才 running
    h.setFetch(async () => {
      if (h.spawns.length >= 2 && !h.alive.has(pid1)) return readyResponse(1);
      return readyResponse(0);
    });
    await waitFor(() => h.spawns.length >= 2);
    waitFor(() => manager.getStatus().running).catch(() => {});
    await waitFor(() => manager.getStatus().running);
    expect(h.killed).toContain(pid1);
    expect(h.alive.has(pid1)).toBe(false);
    expect(h.spawns[1].args).toEqual(h.spawns[0].args);
    expect(manager.getStatus().publicUrl).toBe(DOMAIN);
    const saved = JSON.parse(fs.readFileSync(path.join(h.dir, "tunnel.json"), "utf8"));
    expect(saved.pid).toBe(h.spawns[1].pid);
    manager.stop();
  });
});

describe("P20 在线热更新与竞态", () => {
  it("运行中轮换 Token 原子切换经掩码状态；清 Token 回落 Quick；相同配置不重启", async () => {
    const h = makeHarness();
    h.configureNamed();
    const manager = h.newManager();
    await manager.start(4318, 1500);
    const pid1 = h.spawns[0].pid;

    const same = await manager.applyNamedSettings({ publicDomain: DOMAIN });
    expect(same).toMatchObject({ changed: false, restarted: false, publicUrl: DOMAIN });
    expect(h.spawns).toHaveLength(1);
    expect(h.alive.has(pid1)).toBe(true);

    const rotated = await manager.applyNamedSettings({ publicDomain: DOMAIN, token: NEW_TOKEN });
    expect(rotated).toMatchObject({ changed: true, restarted: true, publicUrl: DOMAIN });
    expect(h.killed).toContain(pid1);
    expect(h.alive.has(pid1)).toBe(false);
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[1].args).toEqual([
      "tunnel",
      "--no-autoupdate",
      "--metrics",
      "127.0.0.1:0",
      "run",
      "--token",
      NEW_TOKEN,
    ]);
    const status = manager.getStatus();
    expect(status).toMatchObject({ running: true, mode: "named", publicUrl: DOMAIN, tokenMasked: "cf_S••••wxyz" });
    expect(JSON.stringify(status)).not.toContain(NEW_TOKEN);
    expect(JSON.stringify(status)).not.toContain(OLD_TOKEN);
    const state = JSON.parse(fs.readFileSync(path.join(h.dir, "tunnel.json"), "utf8"));
    expect(state.tokenDigest).toBe(createHash("sha256").update(NEW_TOKEN).digest("hex"));
    expect(state.publicUrl).toBe(DOMAIN);
    expect(h.spawns[1].args.at(-1)).toBe(NEW_TOKEN);

    const cleared = await manager.applyNamedSettings({ publicDomain: DOMAIN, token: null });
    expect(cleared.restarted).toBe(true);
    expect(cleared.publicUrl).toBe("https://alpha-beta.trycloudflare.com");
    expect(h.spawns).toHaveLength(3);
    expect(h.spawns[2].args).toContain("--url");
    expect(h.spawns[2].args).not.toContain("--token");
    expect(h.alive.has(h.spawns[1].pid)).toBe(false);
    expect(manager.getStatus()).toMatchObject({
      mode: "quick",
      running: true,
      publicUrl: "https://alpha-beta.trycloudflare.com",
      tokenConfigured: false,
      tokenMasked: null,
      publicDomain: DOMAIN,
    });

    const disabled = await manager.applyNamedSettings({ publicDomain: null });
    expect(disabled).toMatchObject({
      changed: true,
      restarted: false,
      publicUrl: "https://alpha-beta.trycloudflare.com",
    });
    expect(h.spawns).toHaveLength(3);
    expect(manager.getStatus().running).toBe(true);
    manager.stop();
  });

  it("只更新未生效的 Token/域名而不改变当前 Quick 运行时不做无谓重启", async () => {
    const h = makeHarness();
    const manager = h.newManager();
    await manager.start(4318, 1500);
    const pid = h.spawns[0].pid;
    const result = await manager.applyNamedSettings({ publicDomain: null, token: OLD_TOKEN });
    expect(result).toMatchObject({ changed: true, restarted: false });
    expect(h.spawns).toHaveLength(1);
    expect(h.alive.has(pid)).toBe(true);
    expect(manager.getStatus()).toMatchObject({ mode: "quick", tokenConfigured: true, running: true });
    manager.stop();
  });

  it("启动过程中轮换配置：取消旧轮次、杀掉旧子进程、等它清理后仅以新 Token 重建", async () => {
    const h = makeHarness({
      // 第一次启动永不写 metrics（模拟卡在注册），第二次立即就绪
      logFor: (spawn) => (spawn.index === 1 ? null : defaultLog(spawn.args)),
    });
    h.configureNamed();
    const manager = h.newManager();
    const firstStart = manager.start(4318, 1500).catch((err: Error) => err);
    await waitFor(() => h.spawns.length === 1);
    const oldPid = h.spawns[0].pid;

    const applied = await manager.applyNamedSettings({ publicDomain: DOMAIN, token: NEW_TOKEN });
    expect(applied).toMatchObject({ changed: true, restarted: true, publicUrl: DOMAIN });
    const firstResult = await firstStart;
    expect(firstResult).toBeInstanceOf(Error);
    expect((firstResult as Error).message).toBe("隧道启动已取消");
    expect(h.killed).toContain(oldPid);
    expect(h.alive.has(oldPid)).toBe(false);
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[1].args.at(-1)).toBe(NEW_TOKEN);
    expect(h.alive.has(h.spawns[1].pid)).toBe(true);
    expect(manager.getStatus()).toMatchObject({
      running: true,
      mode: "named",
      publicUrl: DOMAIN,
      tokenMasked: "cf_S••••wxyz",
    });
    const state = JSON.parse(fs.readFileSync(path.join(h.dir, "tunnel.json"), "utf8"));
    expect(state.pid).toBe(h.spawns[1].pid);
    expect(state.tokenDigest).toBe(createHash("sha256").update(NEW_TOKEN).digest("hex"));
    expect(JSON.stringify(manager.getStatus())).not.toContain(NEW_TOKEN);
    manager.stop();
  });

  it("显式 stop 会取消尚在启动的轮次并清理其子进程，不会留下孤儿", async () => {
    const h = makeHarness({ logFor: (spawn) => (spawn.index === 1 ? null : defaultLog(spawn.args)) });
    h.configureNamed();
    const manager = h.newManager();
    const starting = manager.start(4318, 1500).catch((err: Error) => err);
    await waitFor(() => h.spawns.length === 1);
    manager.stop();
    const result = await starting;
    expect((result as Error).message).toBe("隧道启动已取消");
    expect(h.alive.size).toBe(0);
    expect(manager.getStatus()).toMatchObject({ running: false, mode: "named" });
    expect(manager.getStatus().error).toBeNull();
    // 停止后可以重新按原配置启动
    const restarted = await manager.start(4318, 1500);
    expect(restarted).toBe(DOMAIN);
    expect(h.spawns).toHaveLength(2);
    manager.stop();
  });
});
