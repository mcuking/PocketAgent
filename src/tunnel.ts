/**
 * 公网安全穿透隧道（QuickTunnelManager）—— P12 跨网连接增强
 *
 * 解决真实移动场景痛点：
 *  在企业办公 Wi-Fi（开启了 AP 客户端隔离）或手机处于 5G 蜂窝网络时，
 *  手机无法直接连上电脑的局域网 IP（如 `10.x.x.x:4318`）。
 *
 *  通过调用本机 `cloudflared tunnel --url http://127.0.0.1:<port>` 建立加密 HTTPS 隧道
 *  （`https://xxxx.trycloudflare.com`），并以独立守护进程 + `~/.pocketagent/tunnel.json`
 *  记录存活状态——重启 PocketAgent 后端时直接复用同一条隧道，手机端无需反复改网址。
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
  private publicUrl: string | null = null;
  private starting: Promise<string> | null = null;
  private lastError: string | null = null;

  constructor(private readonly persist = true) {
    if (this.persist) this.restoreExisting();
  }

  private stateFile(): string {
    return path.join(ensureStateDir(), "tunnel.json");
  }

  private logFile(): string {
    return path.join(ensureStateDir(), "tunnel.log");
  }

  private restoreExisting(expectedPort?: number): boolean {
    if (!this.persist) return false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile(), "utf8")) as SavedTunnelState;
      if (
        raw &&
        typeof raw.publicUrl === "string" &&
        raw.publicUrl.startsWith("https://") &&
        (!expectedPort || raw.port === expectedPort) &&
        isPidAlive(raw.pid)
      ) {
        this.pid = raw.pid;
        this.publicUrl = raw.publicUrl;
        return true;
      }
    } catch {
      // 无缓存或已失效
    }
    return false;
  }

  getUrl(): string | null {
    if (this.pid && !isPidAlive(this.pid)) {
      this.pid = null;
      this.publicUrl = null;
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

  async start(localPort: number, timeoutMs = 20_000): Promise<string> {
    if (this.getUrl()) return this.publicUrl!;
    if (this.restoreExisting(localPort) && this.publicUrl) return this.publicUrl;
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
        ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${localPort}`],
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
          if (m && child.pid) {
            clearInterval(poll);
            this.pid = child.pid;
            this.publicUrl = m[0];
            if (this.persist) {
              fs.writeFileSync(
                this.stateFile(),
                JSON.stringify({ pid: child.pid, port: localPort, publicUrl: m[0] }, null, 2) + "\n",
                "utf8",
              );
            }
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

  /** 显式关闭隧道（仅在用户手动点「关闭穿透」时杀进程） */
  stop(): void {
    if (this.pid && isPidAlive(this.pid)) {
      try {
        process.kill(this.pid);
      } catch {
        // 已退出
      }
    }
    this.pid = null;
    this.publicUrl = null;
    try {
      if (fs.existsSync(this.stateFile())) fs.unlinkSync(this.stateFile());
    } catch {}
  }
}
