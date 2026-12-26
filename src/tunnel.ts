/**
 * 公网安全穿透隧道（QuickTunnelManager）—— P12 跨网连接与自动自愈增强
 *
 * 解决真实移动场景的两个核心痛点：
 *  1. 跨网直连：在企业隔离 Wi-Fi 或手机 5G 网络下，通过 `cloudflared tunnel` 建立加密 HTTPS 隧道；
 *  2. 休眠失效自愈：电脑合盖过夜休眠后，Cloudflare 远端会注销临时 Quick Tunnel（手机报 HTTP 530，
 *     本地日志报 `Unauthorized: Tunnel not found`，`cloudflared` 本地 `/ready` 探针 `readyConnections` 降为 0，
 *     但僵尸进程本身不退出）。
 *     本模块利用 `cloudflared` 内置本地 `/ready` 健康接口（不受企业内网 DNS 污染影响）+ 日志死信扫描，
 *     在启动复用与后台每 45 秒巡检时精准识别失效隧道，自动杀掉僵尸进程并重建新隧道。
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLOUDFLARE_TUNNEL_TOKEN_KEY, normalizePublicDomain, stateDir } from "./config.js";

export function findCloudflaredBinary(): string | null {
  const home = os.homedir();
  const candidates = [
    process.env.CLOUDFLARED_BIN ?? "",
    path.join(home, ".pocketagent/bin/cloudflared"),
    "/opt/homebrew/bin/cloudflared",
    "/usr/local/bin/cloudflared",
  ].filter(Boolean);

  const dshCacheDir = path.join(home, ".dsh/cloudflared-bin");
  if (fs.existsSync(dshCacheDir)) {
    try {
      for (const f of fs.readdirSync(dshCacheDir).sort().reverse()) {
        candidates.push(path.join(dshCacheDir, f));
      }
    } catch {
      // 忽略读取异常
    }
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      }
    } catch {
      continue;
    }
  }
  return null;
}

interface SavedTunnelState {
  pid: number;
  port: number;
  publicUrl: string;
  readyUrl?: string;
  /** P20：缺失视为旧版 Quick Tunnel 状态 */
  mode?: "quick" | "named";
  /** 仅存 SHA-256 指纹用于判断 Token 是否轮换，绝不落盘明文 */
  tokenDigest?: string;
}

export { CLOUDFLARE_TUNNEL_TOKEN_KEY };
export type TunnelMode = "quick" | "named";

/** P20：固定域名隧道对外暴露的安全状态；不含 Token，只含布尔值与掩码。 */
export interface TunnelStatus {
  available: boolean;
  running: boolean;
  publicUrl: string | null;
  error: string | null;
  mode: TunnelMode;
  publicDomain: string | null;
  tokenConfigured: boolean;
  tokenMasked: string | null;
}

export interface TunnelChildProcess {
  readonly pid?: number;
  unref(): void;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type TunnelSpawn = (
  command: string,
  args: readonly string[],
  options: { detached: boolean; stdio: ["ignore", number, number] },
) => TunnelChildProcess;

export type TunnelFetch = (input: string, init?: { signal?: AbortSignal }) => Promise<Response>;

export interface QuickTunnelManagerOptions {
  /** 隔离状态目录（默认 POCKETAGENT_HOME / ~/.pocketagent） */
  stateDir?: string;
  /** 读取 CLOUDFLARE_TUNNEL_TOKEN 的环境来源；状态目录 .env 中的非空值优先 */
  env?: NodeJS.ProcessEnv;
  /** 均仅用于注入测试；生产使用真实 spawn / fetch / PID 探测 */
  spawnImpl?: TunnelSpawn;
  fetchImpl?: TunnelFetch;
  findCloudflaredBinary?: () => string | null;
  isPidAlive?: (pid: number) => boolean;
  killPid?: (pid: number) => void;
  pollIntervalMs?: number;
  watchdogIntervalMs?: number;
}

/**
 * P20：只回显掩码。短 Token 全部遮蔽；长 Token 最多显示首尾各 4 位。
 * 空值返回 null（未配置），不返回空字符串或占位密钥。
 */
export function maskTunnelToken(token: string | null | undefined): string | null {
  const value = (token ?? "").trim();
  if (!value) return null;
  if (value.length <= 10) return "••••••••";
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

/**
 * P20：校验 Cloudflare Named Tunnel Token。Token 只允许非空白可打印 ASCII，
 * 不含换行/控制字符；空值表示清除。错误信息绝不回显原值。
 */
export function normalizeTunnelToken(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw new Error("Cloudflare 隧道令牌格式无效");
  const value = raw.trim();
  if (!value) return null;
  if (value.length > 4096 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new Error("Cloudflare 隧道令牌格式无效：只能包含非空白可打印 ASCII 字符");
  }
  return value;
}

function tunnelTokenDigest(token: string | null): string | null {
  if (!token) return null;
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 读取状态目录 .env 的单个键；支持注释、CRLF、export 前缀与成对引号。 */
function readDotEnvValue(file: string, key: string): { found: boolean; value: string } {
  try {
    if (!fs.existsSync(file)) return { found: false, value: "" };
    const text = fs.readFileSync(file, "utf8");
    let found = false;
    let value = "";
    for (const rawLine of text.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("export ")) line = line.slice(7).trimStart();
      const eq = line.indexOf("=");
      if (eq <= 0 || line.slice(0, eq).trim() !== key) continue;
      found = true;
      let next = line.slice(eq + 1).trim();
      if (
        next.length >= 2 &&
        ((next.startsWith('"') && next.endsWith('"')) || (next.startsWith("'") && next.endsWith("'")))
      ) {
        next = next.slice(1, -1);
      }
      value = next;
    }
    return { found, value };
  } catch {
    return { found: false, value: "" };
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface DesiredTunnelConfig {
  mode: TunnelMode;
  /** 仅 named 模式有值 */
  publicUrl: string | null;
  token: string | null;
  tokenDigest: string | null;
}

const CANCELED_START = "隧道启动已取消";

export class QuickTunnelManager {
  private pid: number | null = null;
  private localPort: number | null = null;
  private publicUrl: string | null = null;
  private readyUrl: string | null = null;
  private starting: Promise<string> | null = null;
  private lastError: string | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private consecutiveProbeFailures = 0;
  /** P20：当前云端进程实际使用的模式与 Token 指纹（后者不落盘明文） */
  private activeMode: TunnelMode | null = null;
  private activeTokenDigest: string | null = null;
  private configuredDomain: string | null = null;
  private namedToken: string | null = null;
  private readonly options: QuickTunnelManagerOptions;
  private readonly locateBinary: () => string | null;
  /** epoch 在 stop / 热切换时递增，使旧启动轮询自行清理子进程并退出 */
  private epoch = 0;
  private startingEpoch = -1;

  constructor(private readonly persist = true, options: QuickTunnelManagerOptions = {}) {
    this.options = options;
    this.locateBinary = options.findCloudflaredBinary ?? findCloudflaredBinary;
    this.configuredDomain = this.readConfiguredDomain();
    this.namedToken = this.readConfiguredToken();
    if (this.persist) this.restoreCandidateFromDisk();
  }

  private dirPath(): string {
    return this.options.stateDir ?? stateDir();
  }

  private stateFile(): string {
    return path.join(this.dirPath(), "tunnel.json");
  }

  private logFile(): string {
    return path.join(this.dirPath(), "tunnel.log");
  }

  private readConfiguredDomain(): string | null {
    try {
      const file = path.join(this.dirPath(), "config.json");
      if (!fs.existsSync(file)) return null;
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { publicDomain?: unknown };
      if (typeof raw?.publicDomain !== "string") return null;
      return normalizePublicDomain(raw.publicDomain);
    } catch {
      return null;
    }
  }

  private readConfiguredToken(): string | null {
    try {
      const fromFile = readDotEnvValue(path.join(this.dirPath(), ".env"), CLOUDFLARE_TUNNEL_TOKEN_KEY);
      if (fromFile.found) {
        try {
          const saved = normalizeTunnelToken(fromFile.value);
          if (saved) return saved;
        } catch {
          // 损坏的落盘值按未配置处理，不阻止启动，也不回显
        }
      }
      const env = this.options.env ?? process.env;
      try {
        return normalizeTunnelToken(env[CLOUDFLARE_TUNNEL_TOKEN_KEY] ?? null);
      } catch {
        return null;
      }
    } catch {
      return null;
    }
  }

  private desiredConfig(): DesiredTunnelConfig {
    if (this.configuredDomain && this.namedToken) {
      return {
        mode: "named",
        publicUrl: this.configuredDomain,
        token: this.namedToken,
        tokenDigest: tunnelTokenDigest(this.namedToken),
      };
    }
    return { mode: "quick", publicUrl: null, token: null, tokenDigest: null };
  }

  private sameDesired(a: DesiredTunnelConfig, b: DesiredTunnelConfig): boolean {
    if (a.mode !== b.mode) return false;
    if (a.mode === "quick") return true;
    return a.publicUrl === b.publicUrl && a.tokenDigest === b.tokenDigest;
  }

  private matchesDesired(
    desired: DesiredTunnelConfig,
    mode: TunnelMode | null,
    url: string | null,
    digest: string | null,
  ): boolean {
    if (!url || !url.startsWith("https://")) return false;
    if (desired.mode === "named") {
      return mode === "named" && url === desired.publicUrl && digest === desired.tokenDigest;
    }
    if (mode === "named") return false;
    try {
      const host = new URL(url).hostname.toLowerCase();
      return host.endsWith(".trycloudflare.com") && host.length > ".trycloudflare.com".length;
    } catch {
      return false;
    }
  }

  /** 从 tunnel.log 提取本地 metrics /ready 地址（如 http://127.0.0.1:20241/ready） */
  private extractReadyUrlFromLog(): string | null {
    try {
      const logPath = this.logFile();
      if (!fs.existsSync(logPath)) return null;
      const head = fs.readFileSync(logPath, "utf8").slice(0, 8192);
      const m = head.match(/Starting metrics server on (127\.0\.0\.1:\d+)\/metrics/i);
      return m ? `http://${m[1]}/ready` : null;
    } catch {
      return null;
    }
  }

  /** 检查日志尾部是否已出现远端隧道被注销的致命错误（此时进程虽在但手机必报 HTTP 530） */
  private hasZombieTunnelError(): boolean {
    try {
      const logPath = this.logFile();
      if (!fs.existsSync(logPath)) return false;
      const stat = fs.statSync(logPath);
      const readLen = Math.min(stat.size, 6144);
      if (readLen <= 0) return false;
      const fd = fs.openSync(logPath, "r");
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
      fs.closeSync(fd);
      const tail = buf.toString("utf8");
      return /Tunnel not found|Unauthorized:\s*Tunnel/i.test(tail);
    } catch {
      return false;
    }
  }

  /**
   * 通过 cloudflared 本地 /ready 接口精确核验边缘长连接是否存活（readyConnections >= 1）。
   * 相比直接请求 *.trycloudflare.com，本地 /ready 毫秒级响应且不受企业内网 DNS 阻断误伤。
   */
  private async probeReadyTarget(target: string): Promise<boolean> {
    const fetcher: TunnelFetch =
      this.options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init as RequestInit | undefined));
    try {
      const res = await fetcher(target, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return false;
      const data = (await res.json()) as { readyConnections?: unknown };
      return typeof data.readyConnections === "number" ? data.readyConnections >= 1 : true;
    } catch {
      return false;
    }
  }

  async verifyConnectorReady(): Promise<boolean> {
    if (this.hasZombieTunnelError()) return false;
    const target = this.readyUrl ?? this.extractReadyUrlFromLog();
    if (!target) {
      return Boolean(this.pid && this.pidAlive(this.pid));
    }
    this.readyUrl = target;
    return this.probeReadyTarget(target);
  }

  private pidAlive(pid: number): boolean {
    return (this.options.isPidAlive ?? isPidAlive)(pid);
  }

  private killPid(pid: number): void {
    if (this.options.killPid) {
      this.options.killPid(pid);
      return;
    }
    try {
      process.kill(pid);
    } catch {
      // 已退出
    }
  }

  /**
   * Linux 容器里 /proc 可核验旧 PID 仍是 cloudflared 隧道进程，避免宿主机/命名空间
   * 复用 PID 时把无关进程当隧道或误杀。非 Linux（以及注入 PID 的单元测试）保留 pid 检查。
   */
  private isExpectedTunnelProcess(pid: number): boolean {
    if (!this.pidAlive(pid)) return false;
    if (this.options.isPidAlive) return true;
    if (process.platform !== "linux" || !fs.existsSync("/proc")) return true;
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const parts = raw.split("\u0000").filter(Boolean);
      if (parts.length < 2) return false;
      const exe = path.basename(parts[0]);
      return exe.includes("cloudflared") && parts.slice(1).includes("tunnel");
    } catch {
      return false;
    }
  }

  private removeStateFile(): void {
    try {
      if (fs.existsSync(this.stateFile())) fs.unlinkSync(this.stateFile());
    } catch {
      // 状态文件可能已被清理
    }
  }

  private restoreCandidateFromDisk(expectedPort?: number): boolean {
    if (!this.persist) return false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile(), "utf8")) as SavedTunnelState;
      if (!raw || typeof raw.pid !== "number" || typeof raw.publicUrl !== "string") return false;
      if (!this.isExpectedTunnelProcess(raw.pid)) return false;
      const desired = this.desiredConfig();
      const rawMode: TunnelMode = raw.mode === "named" ? "named" : "quick";
      const compatible =
        (!expectedPort || raw.port === expectedPort) &&
        raw.port > 0 &&
        !this.hasZombieTunnelError() &&
        this.matchesDesired(desired, rawMode, raw.publicUrl, raw.tokenDigest ?? null);
      if (compatible) {
        this.pid = raw.pid;
        this.localPort = raw.port;
        this.publicUrl = raw.publicUrl;
        this.readyUrl = raw.readyUrl ?? this.extractReadyUrlFromLog();
        this.activeMode = rawMode;
        this.activeTokenDigest = rawMode === "named" ? (raw.tokenDigest ?? null) : null;
        return true;
      }
      // 旧模式 / 旧域名 / 旧 Token 或僵死进程不能再复用，先清理再由 start 重建
      this.killPid(raw.pid);
      this.removeStateFile();
    } catch {
      // 无缓存或已失效
    }
    return false;
  }

  private killCurrentProcess(): void {
    if (this.pid && this.pidAlive(this.pid)) this.killPid(this.pid);
    this.pid = null;
    this.publicUrl = null;
    this.readyUrl = null;
    this.activeMode = null;
    this.activeTokenDigest = null;
    this.removeStateFile();
  }

  getUrl(): string | null {
    if (this.pid) {
      const desired = this.desiredConfig();
      if (
        !this.pidAlive(this.pid) ||
        this.hasZombieTunnelError() ||
        !this.matchesDesired(desired, this.activeMode, this.publicUrl, this.activeTokenDigest)
      ) {
        this.killCurrentProcess();
      }
    }
    return this.pid && this.publicUrl ? this.publicUrl : null;
  }

  getStatus(): TunnelStatus {
    const url = this.getUrl();
    const desired = this.desiredConfig();
    return {
      available: this.locateBinary() !== null,
      running: url !== null,
      publicUrl: url,
      error: this.lastError,
      mode: desired.mode,
      publicDomain: this.configuredDomain,
      tokenConfigured: Boolean(this.namedToken),
      tokenMasked: maskTunnelToken(this.namedToken),
    };
  }

  /**
   * P20：保存在线页面的固定隧道配置并热生效。
   * - publicDomain 为 null 表示关闭固定模式；token 省略表示保持已存 Token，null/空串表示清除。
   * - 若运行时模式/域名/Token 发生变化且隧道正在运行或正在建立，会先杀掉旧进程再按新配置重建；
   *   未运行则只更新配置，等用户开启或服务重启后生效。
   * - 返回的 publicUrl 为公开地址，绝不包含 Token。
   */
  async applyNamedSettings(input: {
    publicDomain: string | null;
    token?: string | null;
  }): Promise<{ changed: boolean; restarted: boolean; publicUrl: string | null }> {
    const nextDomain = normalizePublicDomain(input.publicDomain);
    const nextToken = input.token === undefined ? this.namedToken : normalizeTunnelToken(input.token);
    const changed = nextDomain !== this.configuredDomain || nextToken !== this.namedToken;
    const before = this.desiredConfig();
    const nextNamed = Boolean(nextDomain && nextToken);
    const after: DesiredTunnelConfig = nextNamed
      ? {
          mode: "named",
          publicUrl: nextDomain,
          token: nextToken,
          tokenDigest: tunnelTokenDigest(nextToken),
        }
      : { mode: "quick", publicUrl: null, token: null, tokenDigest: null };
    const runtimeChanged = !this.sameDesired(before, after);
    if (!runtimeChanged) {
      this.configuredDomain = nextDomain;
      this.namedToken = nextToken;
      return { changed, restarted: false, publicUrl: this.getUrl() };
    }

    const wasRunning = this.getUrl() !== null;
    const prior = this.starting;
    const wasStarting = prior !== null;
    const port = this.localPort;
    this.stop();
    if (prior) await prior.catch(() => {});
    this.configuredDomain = nextDomain;
    this.namedToken = nextToken;
    this.lastError = null;
    if ((wasRunning || wasStarting) && port) {
      const publicUrl = await this.start(port);
      return { changed, restarted: true, publicUrl };
    }
    return { changed, restarted: false, publicUrl: null };
  }

  private ensureWatchdog(localPort: number): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      void (async () => {
        if (this.starting || !this.localPort) return;
        const port = this.localPort;
        const epoch = this.epoch;
        const current = this.getUrl();
        if (!current) {
          await this.start(port).catch(() => {});
          return;
        }
        const ok = await this.verifyConnectorReady();
        if (this.epoch !== epoch || this.localPort !== port) return;
        if (ok) {
          this.consecutiveProbeFailures = 0;
          return;
        }
        this.consecutiveProbeFailures++;
        if (this.hasZombieTunnelError() || this.consecutiveProbeFailures >= 2) {
          this.consecutiveProbeFailures = 0;
          this.killCurrentProcess();
          await this.start(port).catch(() => {});
        }
      })().catch(() => {});
    }, this.options.watchdogIntervalMs ?? 30_000);
    this.watchdogTimer.unref?.();
  }

  start(localPort: number, timeoutMs = 22_000): Promise<string> {
    this.localPort = localPort;
    const prior = this.starting;
    if (prior) {
      if (this.startingEpoch === this.epoch) return prior;
      return (async () => {
        await prior.catch(() => {});
        return this.start(localPort, timeoutMs);
      })();
    }
    const epoch = this.epoch;
    const promise = this.runStart(localPort, timeoutMs, epoch);
    this.starting = promise;
    this.startingEpoch = epoch;
    const clear = () => {
      if (this.starting === promise) this.starting = null;
    };
    // 调用方可能不 await（例如被 stop 取消）；清理回调不制造额外未处理拒绝
    promise.then(clear, clear);
    return promise;
  }

  private async runStart(localPort: number, timeoutMs: number, epoch: number): Promise<string> {
    const desired = this.desiredConfig();
    const existing = this.getUrl();
    const candidate =
      existing ?? (this.restoreCandidateFromDisk(localPort) ? this.publicUrl : null);
    if (candidate) {
      const alive = await this.verifyConnectorReady();
      if (this.epoch !== epoch) throw new Error(CANCELED_START);
      if (alive && this.sameDesired(desired, this.desiredConfig())) {
        this.lastError = null;
        this.ensureWatchdog(localPort);
        return candidate;
      }
      this.killCurrentProcess();
    }
    if (this.epoch !== epoch) throw new Error(CANCELED_START);

    const bin = this.locateBinary();
    if (!bin) {
      this.lastError = "未找到 cloudflared 可执行文件（可通过 brew install cloudflared 安装）";
      throw new Error(this.lastError);
    }
    return this.launchCloudflared(bin, localPort, timeoutMs, desired, epoch);
  }

  private launchCloudflared(
    bin: string,
    localPort: number,
    timeoutMs: number,
    desired: DesiredTunnelConfig,
    epoch: number,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      this.lastError = null;
      const logPath = this.logFile();
      fs.mkdirSync(this.dirPath(), { recursive: true });
      fs.writeFileSync(logPath, "", "utf8");
      const outFd = fs.openSync(logPath, "a");
      let fdClosed = false;
      const closeFd = () => {
        if (fdClosed) return;
        fdClosed = true;
        try {
          fs.closeSync(outFd);
        } catch {
          // 已关闭
        }
      };

      const args =
        desired.mode === "named"
          ? ["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:0", "run", "--token", desired.token as string]
          : ["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:0", "--url", `http://127.0.0.1:${localPort}`];

      let child: TunnelChildProcess;
      try {
        const spawnImpl: TunnelSpawn =
          this.options.spawnImpl ??
          ((command, spawnArgs, spawnOpts) =>
            spawn(command, [...spawnArgs], {
              detached: spawnOpts.detached,
              stdio: ["ignore", spawnOpts.stdio[1], spawnOpts.stdio[2]],
            }));
        child = spawnImpl(bin, args, { detached: true, stdio: ["ignore", outFd, outFd] });
      } catch {
        closeFd();
        this.lastError = "启动 cloudflared 失败";
        reject(new Error(this.lastError));
        return;
      }
      try {
        child.unref();
      } catch {
        // 测试替身或已退出子进程
      }
      closeFd();

      let childError = false;
      try {
        child.on("error", () => {
          childError = true;
        });
      } catch {
        // 理论上不会发生；轮询仍会检查 pid / 退出
      }

      const startedAt = Date.now();
      let settled = false;
      let probing = false;
      let poll: ReturnType<typeof setInterval> | null = null;
      const timeoutMessage =
        desired.mode === "named" ? "建立固定域名隧道超时" : "建立公网穿透隧道超时";

      const fail = (message: string, setError: boolean) => {
        if (settled) return;
        settled = true;
        if (poll) clearInterval(poll);
        if (child.pid && this.pidAlive(child.pid)) this.killPid(child.pid);
        if (setError) this.lastError = message;
        reject(new Error(message));
      };

      const succeed = (publicUrl: string, readyUrl: string | null, pid: number) => {
        if (settled) return;
        settled = true;
        if (poll) clearInterval(poll);
        this.pid = pid;
        this.localPort = localPort;
        this.publicUrl = publicUrl;
        this.readyUrl = readyUrl;
        this.activeMode = desired.mode;
        this.activeTokenDigest = desired.mode === "named" ? desired.tokenDigest : null;
        this.consecutiveProbeFailures = 0;
        this.lastError = null;
        if (this.persist) {
          const saved: SavedTunnelState = {
            pid,
            port: localPort,
            publicUrl,
            ...(readyUrl ? { readyUrl } : {}),
            mode: desired.mode,
            ...(desired.mode === "named" ? { tokenDigest: desired.tokenDigest as string } : {}),
          };
          try {
            fs.writeFileSync(this.stateFile(), JSON.stringify(saved, null, 2) + "\n", {
              encoding: "utf8",
              mode: 0o600,
            });
          } catch {
            // 落盘失败不影响当前进程内隧道工作；重启后按配置重新建立
          }
        }
        this.ensureWatchdog(localPort);
        resolve(publicUrl);
      };

      poll = setInterval(() => {
        if (settled) return;
        if (
          this.epoch !== epoch ||
          !this.sameDesired(desired, this.desiredConfig())
        ) {
          fail(CANCELED_START, false);
          return;
        }
        try {
          const text = fs.readFileSync(logPath, "utf8");
          const readyMatch = text.match(/Starting metrics server on (127\.0\.0\.1:\d+)\/metrics/i);
          const readyUrl = readyMatch ? `http://${readyMatch[1]}/ready` : null;
          if (desired.mode === "quick") {
            const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
            const registered = /Registered tunnel connection/i.test(text);
            if (m && child.pid && (registered || Date.now() - startedAt > 5000)) {
              succeed(m[0], readyUrl, child.pid);
              return;
            }
          } else if (readyUrl && child.pid && !probing) {
            // 固定模式：以 cloudflared 自己的 /ready (readyConnections >= 1) 为注册完成依据，
            // 不再从日志猜 trycloudflare 随机域名，也不会把“进程还在”当成已连接。
            probing = true;
            void this.probeReadyTarget(readyUrl)
              .then((ok) => {
                probing = false;
                if (!ok || settled) return;
                if (
                  this.epoch !== epoch ||
                  !this.sameDesired(desired, this.desiredConfig()) ||
                  !child.pid ||
                  !this.pidAlive(child.pid)
                ) {
                  return;
                }
                succeed(desired.publicUrl as string, readyUrl, child.pid);
              })
              .catch(() => {
                probing = false;
              });
          }
        } catch {
          // 继续轮询日志
        }

        if (
          !settled &&
          (childError ||
            !child.pid ||
            !this.pidAlive(child.pid) ||
            Date.now() - startedAt > timeoutMs)
        ) {
          fail(timeoutMessage, true);
        }
      }, this.options.pollIntervalMs ?? 250);
      if (poll) poll.unref?.();
    });
  }

  /** 显式关闭隧道（仅在用户手动点「关闭穿透」时杀进程并停掉自愈巡检） */
  stop(): void {
    this.epoch++;
    this.localPort = null;
    this.consecutiveProbeFailures = 0;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.killCurrentProcess();
  }
}
