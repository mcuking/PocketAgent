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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureStateDir } from "./config.js";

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

export class QuickTunnelManager {
  private pid: number | null = null;
  private localPort: number | null = null;
  private publicUrl: string | null = null;
  private readyUrl: string | null = null;
  private starting: Promise<string> | null = null;
  private lastError: string | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private consecutiveProbeFailures = 0;

  constructor(private readonly persist = true) {
    if (this.persist) this.restoreCandidateFromDisk();
  }

  private stateFile(): string {
    return path.join(ensureStateDir(), "tunnel.json");
  }

  private logFile(): string {
    return path.join(ensureStateDir(), "tunnel.log");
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
  async verifyConnectorReady(): Promise<boolean> {
    if (this.hasZombieTunnelError()) return false;
    const target = this.readyUrl ?? this.extractReadyUrlFromLog();
    if (!target) {
      return Boolean(this.pid && isPidAlive(this.pid));
    }
    this.readyUrl = target;
    try {
      const res = await fetch(target, { signal: AbortSignal.timeout(2500) });
      if (!res.ok) return false;
      const data = (await res.json()) as { readyConnections?: number };
      return typeof data.readyConnections === "number" ? data.readyConnections >= 1 : true;
    } catch {
      return false;
    }
  }

  private restoreCandidateFromDisk(expectedPort?: number): boolean {
    if (!this.persist) return false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile(), "utf8")) as SavedTunnelState;
      if (
        raw &&
        typeof raw.publicUrl === "string" &&
        raw.publicUrl.startsWith("https://") &&
        (!expectedPort || raw.port === expectedPort) &&
        isPidAlive(raw.pid) &&
        !this.hasZombieTunnelError()
      ) {
        this.pid = raw.pid;
        this.localPort = raw.port;
        this.publicUrl = raw.publicUrl;
        this.readyUrl = raw.readyUrl ?? this.extractReadyUrlFromLog();
        return true;
      }
      if (raw?.pid && isPidAlive(raw.pid) && this.hasZombieTunnelError()) {
        try { process.kill(raw.pid); } catch {}
      }
    } catch {
      // 无缓存或已失效
    }
    return false;
  }

  private killCurrentProcess(): void {
    if (this.pid && isPidAlive(this.pid)) {
      try {
        process.kill(this.pid);
      } catch {
        // 已退出
      }
    }
    this.pid = null;
    this.publicUrl = null;
    this.readyUrl = null;
    try {
      if (fs.existsSync(this.stateFile())) fs.unlinkSync(this.stateFile());
    } catch {}
  }

  getUrl(): string | null {
    if (this.pid && (!isPidAlive(this.pid) || this.hasZombieTunnelError())) {
      this.killCurrentProcess();
    }
    return this.publicUrl;
  }

  getStatus(): { available: boolean; running: boolean; publicUrl: string | null; error: string | null } {
    const url = this.getUrl();
    return {
      available: findCloudflaredBinary() !== null,
      running: url !== null,
      publicUrl: url,
      error: this.lastError,
    };
  }

  private ensureWatchdog(localPort: number): void {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      void (async () => {
        if (this.starting || !this.localPort) return;
        const current = this.getUrl();
        if (!current) {
          await this.start(localPort).catch(() => {});
          return;
        }
        const ok = await this.verifyConnectorReady();
        if (ok) {
          this.consecutiveProbeFailures = 0;
          return;
        }
        this.consecutiveProbeFailures++;
        if (this.hasZombieTunnelError() || this.consecutiveProbeFailures >= 2) {
          this.consecutiveProbeFailures = 0;
          this.killCurrentProcess();
          await this.start(localPort).catch(() => {});
        }
      })();
    }, 30_000);
    this.watchdogTimer.unref?.();
  }

  async start(localPort: number, timeoutMs = 22_000): Promise<string> {
    this.localPort = localPort;
    const candidate = this.getUrl() ?? (this.restoreCandidateFromDisk(localPort) ? this.publicUrl : null);
    if (candidate) {
      const alive = await this.verifyConnectorReady();
      if (alive) {
        this.ensureWatchdog(localPort);
        return candidate;
      }
      this.killCurrentProcess();
    }

    if (this.starting) return this.starting;

    const bin = findCloudflaredBinary();
    if (!bin) {
      this.lastError = "未找到 cloudflared 可执行文件（可通过 brew install cloudflared 安装）";
      throw new Error(this.lastError);
    }

    this.starting = new Promise<string>((resolve, reject) => {
      this.lastError = null;
      const logPath = this.logFile();
      fs.writeFileSync(logPath, "", "utf8");
      const outFd = fs.openSync(logPath, "a");

      const child = spawn(
        bin,
        ["tunnel", "--no-autoupdate", "--metrics", "127.0.0.1:0", "--url", `http://127.0.0.1:${localPort}`],
        {
          detached: true,
          stdio: ["ignore", outFd, outFd],
        },
      );
      child.unref();
      fs.closeSync(outFd);

      const startedAt = Date.now();
      const poll = setInterval(() => {
        try {
          const text = fs.readFileSync(logPath, "utf8");
          const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
          const readyMatch = text.match(/Starting metrics server on (127\.0\.0\.1:\d+)\/metrics/i);
          const registered = /Registered tunnel connection/i.test(text);
          if (m && child.pid && (registered || Date.now() - startedAt > 5000)) {
            clearInterval(poll);
            this.pid = child.pid;
            this.publicUrl = m[0];
            this.readyUrl = readyMatch ? `http://${readyMatch[1]}/ready` : null;
            this.consecutiveProbeFailures = 0;
            if (this.persist) {
              fs.writeFileSync(
                this.stateFile(),
                JSON.stringify(
                  { pid: child.pid, port: localPort, publicUrl: m[0], readyUrl: this.readyUrl },
                  null,
                  2,
                ) + "\n",
                "utf8",
              );
            }
            this.ensureWatchdog(localPort);
            resolve(m[0]);
            return;
          }
        } catch {
          // 继续轮询日志
        }

        if (!child.pid || !isPidAlive(child.pid) || Date.now() - startedAt > timeoutMs) {
          clearInterval(poll);
          if (child.pid && isPidAlive(child.pid)) {
            try { process.kill(child.pid); } catch {}
          }
          this.lastError = "建立公网穿透隧道超时";
          reject(new Error(this.lastError));
        }
      }, 250);
      poll.unref?.();
    }).finally(() => {
      this.starting = null;
    });

    return this.starting;
  }

  /** 显式关闭隧道（仅在用户手动点「关闭穿透」时杀进程并停掉自愈巡检） */
  stop(): void {
    this.localPort = null;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.killCurrentProcess();
  }
}
