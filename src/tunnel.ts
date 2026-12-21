/**
 * 公网安全穿透隧道（QuickTunnelManager）—— P12 跨网连接增强
 *
 * 解决真实移动场景痛点：
 *  在企业办公 Wi-Fi（开启了 AP 客户端隔离）或手机处于 5G 蜂窝网络时，
 *  手机无法直接连上电脑的局域网 IP（如 `10.x.x.x:4318`）。
 *
 *  通过调用本机 `cloudflared tunnel --url http://127.0.0.1:<port>` 建立临时加密 HTTPS 隧道
 *  （`https://xxxx.trycloudflare.com`），配合服务端强制的 `POCKETAGENT_TOKEN` Bearer 鉴权，
 *  无需公网服务器或路由器端口映射即可在任意网络下安全使用随身助理。
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function findCloudflaredBinary(): string | null {
  const home = os.homedir();
  const candidates = [
    process.env.CLOUDFLARED_BIN ?? "",
    path.join(home, ".pocketagent/bin/cloudflared"),
    "/opt/homebrew/bin/cloudflared",
    "/usr/local/bin/cloudflared",
  ].filter(Boolean);

  // 兼容本机已有 cloudflared 缓存目录
  const dshCacheDir = path.join(home, ".dsh/cloudflared-bin");
  if (fs.existsSync(dshCacheDir)) {
    try {
      for (const f of fs.readdirSync(dshCacheDir).sort().reverse()) {
        candidates.push(path.join(dshCacheDir, f));
      }
    } catch {
      // 忽略目录读取错误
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

export class QuickTunnelManager {
  private proc: ChildProcess | null = null;
  private publicUrl: string | null = null;
  private starting: Promise<string> | null = null;
  private lastError: string | null = null;

  getUrl(): string | null {
    return this.publicUrl;
  }

  getStatus(): { available: boolean; running: boolean; publicUrl: string | null; error: string | null } {
    return {
      available: findCloudflaredBinary() !== null,
      running: this.proc !== null,
      publicUrl: this.publicUrl,
      error: this.lastError,
    };
  }

  async start(localPort: number, timeoutMs = 20_000): Promise<string> {
    if (this.publicUrl && this.proc) return this.publicUrl;
    if (this.starting) return this.starting;

    const bin = findCloudflaredBinary();
    if (!bin) {
      this.lastError = "未找到 cloudflared 可执行文件（可通过 brew install cloudflared 安装）";
      throw new Error(this.lastError);
    }

    this.starting = new Promise<string>((resolve, reject) => {
      this.lastError = null;
      const child = spawn(
        bin,
        ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${localPort}`],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      this.proc = child;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.lastError = "建立公网穿透隧道超时";
        child.kill();
        this.proc = null;
        reject(new Error(this.lastError));
      }, timeoutMs);
      timer.unref?.();

      const onOutput = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !settled) {
          settled = true;
          clearTimeout(timer);
          this.publicUrl = m[0];
          resolve(m[0]);
        }
      };

      child.stdout?.on("data", onOutput);
      child.stderr?.on("data", onOutput);

      child.on("exit", (code) => {
        this.proc = null;
        this.publicUrl = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.lastError = `cloudflared 退出（code=${code ?? "null"}）`;
          reject(new Error(this.lastError));
        }
      });
    }).finally(() => {
      this.starting = null;
    });

    return this.starting;
  }

  stop(): void {
    if (this.proc) {
      this.proc.kill();
      this.proc = null;
    }
    this.publicUrl = null;
  }
}
