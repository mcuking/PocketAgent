/**
 * 出站 RSS/ICS 与 webhook 共用的网络安全基线。
 * 生产环境拒绝非 http(s)、userinfo、内网/回环/链路本地字面量与解析到这些地址的域名。
 * Vitest 显式测试模式放行 loopback/私网 Mock，但协议与 userinfo 限制仍然生效。
 */
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";

export class UnsafeOutboundUrlError extends Error {
  constructor(message = "不允许的出站地址") {
    super(message);
    this.name = "UnsafeOutboundUrlError";
  }
}

function ipv4Private(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function ipv6Private(ip: string): boolean {
  const lower = ip.toLowerCase().split("%")[0];
  if (lower === "::" || lower === "::1") return true;
  // IPv4-mapped / IPv4-compatible 地址按其内嵌 IPv4 判断
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted) return ipv4Private(dotted[1]);
  const groups = lower.split("::");
  const expand = (s: string) => (s ? s.split(":").filter(Boolean) : []);
  const left = expand(groups[0]);
  const right = groups.length > 1 ? expand(groups[1]) : [];
  const full = groups.length > 1 ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right] : left;
  const nums = full.map((g) => parseInt(g, 16));
  if (nums.length !== 8 || nums.some((n) => !Number.isFinite(n))) return true;
  if (nums[0] >= 0xfc00 && nums[0] <= 0xfdff) return true; // ULA
  if (nums[0] >= 0xfe80 && nums[0] <= 0xfebf) return true; // link-local
  if (nums[0] >= 0xff00) return true; // multicast
  // 嵌入式/转换前缀不作为普通公网目标出站：NAT64 well-known 与本地前缀、
  // 6to4、Teredo 都可以把 IPv4（含内网）封装在 IPv6 中，统一按不安全拒绝。
  if (nums[0] === 0x0064 && nums[1] === 0xff9b) return true; // 64:ff9b::/96 与 64:ff9b:1::/48
  if (nums[0] === 0x2002) return true; // 6to4 2002::/16
  if (nums[0] === 0x2001 && nums[1] === 0x0000) return true; // Teredo 2001::/32
  // IPv4 embedded: ::ffff:a.b.c.d often serialized as hex ::ffff:7f00:1
  if (nums.slice(0, 5).every((n) => n === 0) && (nums[5] === 0xffff || nums[5] === 0)) {
    return ipv4Private(`${nums[6] >> 8}.${nums[6] & 255}.${nums[7] >> 8}.${nums[7] & 255}`);
  }
  // 非全球单播（2000::/3）全部拒绝
  return (nums[0] & 0xe000) !== 0x2000;
}

function privateLiteral(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  const family = isIP(bare);
  if (family === 4) return ipv4Private(bare);
  if (family === 6) return ipv6Private(bare);
  return false;
}

export async function assertSafeOutboundUrl(raw: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UnsafeOutboundUrlError("地址格式不合法");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new UnsafeOutboundUrlError("仅允许 http(s) 地址");
  }
  if (parsed.username || parsed.password) throw new UnsafeOutboundUrlError("地址不允许包含登录凭据");
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  const testMode = Boolean(process.env.VITEST);
  const isLocalName = host === "localhost" || host.endsWith(".localhost");
  if (isLocalName) {
    if (testMode) return parsed;
    throw new UnsafeOutboundUrlError("不允许访问本机地址");
  }
  if (isIP(host)) {
    if (privateLiteral(host) && !testMode) throw new UnsafeOutboundUrlError("不允许访问内网地址");
    return parsed;
  }
  // 域名在测试中可能被 fetch stub 替代；生产必须解析并拒绝任意私网地址。
  if (!testMode) {
    let addresses: Array<{ address: string }>;
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw new UnsafeOutboundUrlError("无法解析目标地址");
    }
    if (addresses.length === 0 || addresses.some((a) => privateLiteral(a.address))) {
      throw new UnsafeOutboundUrlError("目标解析到内网地址");
    }
  }
  return parsed;
}

/** 有界读取响应正文；超过上限立即取消流并抛出通用错误。 */
export async function readLimitedText(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers?.get?.("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) throw new UnsafeOutboundUrlError("响应内容过大");
  const reader = (res.body as ReadableStream<Uint8Array> | null | undefined)?.getReader?.();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new UnsafeOutboundUrlError("响应内容过大");
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new UnsafeOutboundUrlError("响应内容过大");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}
