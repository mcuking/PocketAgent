/**
 * P23 主动管家的设置 API 边界：严格校验部分更新、保留未提交的秘密、
 * 用不透明 ID 让客户端引用已有条目，但绝不把 webhook / 订阅地址原文回传给浏览器。
 */

import { createHmac, randomBytes } from "node:crypto";
import {
  normalizeFeedSources,
  normalizeOutboundChannels,
  parseClockMinutes,
  type ProactiveButler,
  type ProactiveConfig,
  type QuietHoursSpec,
} from "./proactive.js";
import type { OutboundChannel, OutboundChannelKind } from "./outbound-notifier.js";

const ID_KEY = randomBytes(32);
const CHANNEL_KINDS: OutboundChannelKind[] = ["bark", "feishu", "wecom", "telegram"];
const URGENCIES = ["normal", "high", "critical"];

export class ProactiveRequestError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ProactiveRequestError";
  }
}

function opaqueId(prefix: "feed" | "channel", index: number, raw: string): string {
  const digest = createHmac("sha256", ID_KEY).update(`${prefix}\0${index}\0${raw}`).digest("hex").slice(0, 12);
  return `${prefix === "feed" ? "f" : "c"}-${index}-${digest}`;
}

/** 只暴露协议与主机，路径/查询里的令牌一律掩码。 */
export function maskedEndpoint(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "已配置";
  }
}

function feedId(url: string, index: number): string {
  return opaqueId("feed", index, url);
}

function channelId(channel: OutboundChannel, index: number): string {
  return opaqueId("channel", index, `${channel.kind}\0${channel.webhook}`);
}

export function sanitizeProactiveStatus(butler: ProactiveButler): Record<string, unknown> {
  const status = butler.getStatus();
  return {
    enabled: status.enabled,
    quietHours: status.quietHours,
    morningBriefingTime: status.morningBriefingTime,
    eveningReviewTime: status.eveningReviewTime,
    deferredCount: status.deferredCount,
    feedSources: status.feedSources.map((f, index) => ({
      id: feedId(f.url, index),
      ...(f.label ? { label: f.label } : {}),
      ...(f.kind ? { kind: f.kind } : {}),
      ...(f.limit !== undefined ? { limit: f.limit } : {}),
      configured: true,
      maskedUrl: maskedEndpoint(f.url),
    })),
    outboundChannels: status.outboundChannels.map((c, index) => ({
      id: channelId(c, index),
      kind: c.kind,
      ...(c.label ? { label: c.label } : {}),
      ...(c.minUrgency ? { minUrgency: c.minUrgency } : {}),
      configured: true,
      maskedWebhook: maskedEndpoint(c.webhook),
    })),
    deferred: butler.gate.listDeferred().map((d) => ({
      title: d.title.slice(0, 200),
      body: d.body.slice(0, 500),
      at: d.at,
    })),
  };
}

export function sanitizeHeartbeatNotices(notices: unknown): Array<{ kind: string; title: string; body: string; at: number }> {
  if (!Array.isArray(notices)) return [];
  return notices
    .filter((n): n is Record<string, unknown> => Boolean(n) && typeof n === "object")
    .map((n) => ({
      kind: typeof n.kind === "string" ? n.kind.slice(0, 40) : "goal_heartbeat",
      title: typeof n.title === "string" ? n.title.slice(0, 120) : "目标心跳",
      body: typeof n.body === "string" ? n.body.slice(0, 500) : "",
      at: typeof n.at === "number" && Number.isFinite(n.at) ? n.at : 0,
    }));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function onlyKeys(obj: Record<string, unknown>, allowed: string[], field: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new ProactiveRequestError(400, `${field} 包含不支持的字段`);
  }
}

function httpUrl(value: unknown, field: string): string {
  if (typeof value !== "string") throw new ProactiveRequestError(400, `${field} 必须是 http(s) URL`);
  const text = value.trim();
  if (!text || text.length > 2048) throw new ProactiveRequestError(400, `${field} 长度不合法`);
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new ProactiveRequestError(400, `${field} 不是合法 URL`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new ProactiveRequestError(400, `${field} 必须是 http(s) URL`);
  }
  if (parsed.username || parsed.password) {
    throw new ProactiveRequestError(400, `${field} 不允许在 URL 中嵌入账号密码`);
  }
  return text;
}

/**
 * 仅是协议/主机（含可选端口）的地址视为掩码回写。用 URL 规范化比较，
 * 防止尾斜杠、大小写、默认端口或 `/?` 绕过等于掩码的检查并覆盖已有密钥路径。
 */
function isMaskedEndpointEcho(candidate: string, existing: string): boolean {
  try {
    const next = new URL(candidate);
    const old = new URL(existing);
    return (
      next.origin === old.origin &&
      next.pathname === "/" &&
      next.search === "" &&
      next.hash === "" &&
      next.username === "" &&
      next.password === ""
    );
  } catch {
    return false;
  }
}

function optionalLabel(value: unknown, field: string): string | undefined {
  if (value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ProactiveRequestError(400, `${field} 必须是字符串`);
  const text = value.trim();
  if (text.length > 60) throw new ProactiveRequestError(400, `${field} 最多 60 个字符`);
  return text || undefined;
}

function parseExistingIndex(id: unknown, prefix: "f" | "c", expected: (index: number) => string): number {
  if (typeof id !== "string") throw new ProactiveRequestError(400, "条目缺少有效的 id");
  const match = new RegExp(`^${prefix}-(\\d+)-[a-f0-9]{12}$`).exec(id);
  if (!match) throw new ProactiveRequestError(400, "条目 id 不合法");
  const index = Number(match[1]);
  if (!Number.isSafeInteger(index) || expected(index) !== id) {
    throw new ProactiveRequestError(400, "条目 id 已失效，请重新加载设置");
  }
  return index;
}

/**
 * 校验 POST /proactive 的部分更新，并把保留项解析成完整配置。
 * 未提交字段不出现在返回值中；提交空数组表示删除全部。掩码地址的等价写法会被拒绝，不会覆盖已有密钥路径。
 */
export function parseProactivePatch(raw: unknown, current: ProactiveButler): Partial<ProactiveConfig> {
  if (!isPlainObject(raw)) throw new ProactiveRequestError(400, "请求体必须是 JSON 对象");
  onlyKeys(
    raw,
    ["enabled", "quietHours", "morningBriefingTime", "eveningReviewTime", "feedSources", "outboundChannels"],
    "请求体",
  );
  if (Object.keys(raw).length === 0) throw new ProactiveRequestError(400, "没有可保存的设置");
  const patch: Partial<ProactiveConfig> = {};
  if ("enabled" in raw) {
    if (typeof raw.enabled !== "boolean") throw new ProactiveRequestError(400, "enabled 必须是布尔值");
    patch.enabled = raw.enabled;
  }
  if ("quietHours" in raw) {
    if (raw.quietHours !== false) {
      if (!isPlainObject(raw.quietHours)) throw new ProactiveRequestError(400, "quietHours 必须是 false 或起止时间");
      onlyKeys(raw.quietHours, ["start", "end"], "quietHours");
      const { start, end } = raw.quietHours;
      if (
        typeof start !== "string" ||
        typeof end !== "string" ||
        parseClockMinutes(start) === null ||
        parseClockMinutes(end) === null
      ) {
        throw new ProactiveRequestError(400, "免打扰时间必须是合法的 HH:MM");
      }
      patch.quietHours = { start, end } satisfies QuietHoursSpec;
    } else {
      patch.quietHours = false;
    }
  }
  for (const key of ["morningBriefingTime", "eveningReviewTime"] as const) {
    if (!(key in raw)) continue;
    const value = raw[key];
    if (value !== false && (typeof value !== "string" || parseClockMinutes(value) === null)) {
      throw new ProactiveRequestError(400, `${key} 必须是合法的 HH:MM 或 false`);
    }
    patch[key] = value as string | false;
  }
  const before = current.getStatus();
  if ("feedSources" in raw) {
    if (!Array.isArray(raw.feedSources)) throw new ProactiveRequestError(400, "feedSources 必须是数组");
    if (raw.feedSources.length > 20) throw new ProactiveRequestError(400, "订阅源最多 20 个");
    const feeds: Array<{ url: string; kind?: "ics" | "feed"; label?: string; limit?: number }> = [];
    raw.feedSources.forEach((entry, position) => {
      const field = `feedSources[${position}]`;
      if (!isPlainObject(entry)) throw new ProactiveRequestError(400, `${field} 必须是对象`);
      onlyKeys(entry, ["id", "url", "kind", "label", "limit"], field);
      let existing: (typeof before.feedSources)[number] | undefined;
      if ("id" in entry) {
        const index = parseExistingIndex(entry.id, "f", (i) => feedId(before.feedSources[i]?.url ?? "", i));
        existing = before.feedSources[index];
        if (!existing) throw new ProactiveRequestError(400, `${field} 引用的条目不存在`);
      }
      let url: string;
      if (entry.url === undefined || (typeof entry.url === "string" && entry.url.trim() === "" && existing)) {
        if (!existing) throw new ProactiveRequestError(400, `${field}.url 必填`);
        url = existing.url;
      } else {
        url = httpUrl(entry.url, `${field}.url`);
        if (existing && isMaskedEndpointEcho(url, existing.url)) {
          throw new ProactiveRequestError(400, `${field}.url 不能写回掩码地址`);
        }
      }
      let kind: "ics" | "feed" | undefined = existing?.kind;
      if ("kind" in entry) {
        if (entry.kind === null || entry.kind === "") kind = undefined;
        else if (entry.kind === "ics" || entry.kind === "feed") kind = entry.kind;
        else throw new ProactiveRequestError(400, `${field}.kind 只能是 ics 或 feed`);
      }
      let label: string | undefined = existing?.label;
      if ("label" in entry) label = optionalLabel(entry.label, `${field}.label`);
      let limit: number | undefined = existing?.limit;
      if ("limit" in entry) {
        if (entry.limit === null || entry.limit === "") limit = undefined;
        else if (typeof entry.limit === "number" && Number.isInteger(entry.limit) && entry.limit >= 1 && entry.limit <= 20) {
          limit = entry.limit;
        } else {
          throw new ProactiveRequestError(400, `${field}.limit 必须是 1–20 的整数`);
        }
      }
      feeds.push({ url, ...(kind ? { kind } : {}), ...(label ? { label } : {}), ...(limit !== undefined ? { limit } : {}) });
    });
    patch.feedSources = normalizeFeedSources(feeds);
  }
  if ("outboundChannels" in raw) {
    if (!Array.isArray(raw.outboundChannels)) throw new ProactiveRequestError(400, "outboundChannels 必须是数组");
    if (raw.outboundChannels.length > 20) throw new ProactiveRequestError(400, "通知通道最多 20 个");
    const channels: OutboundChannel[] = [];
    raw.outboundChannels.forEach((entry, position) => {
      const field = `outboundChannels[${position}]`;
      if (!isPlainObject(entry)) throw new ProactiveRequestError(400, `${field} 必须是对象`);
      onlyKeys(entry, ["id", "kind", "webhook", "label", "minUrgency"], field);
      let existing: OutboundChannel | undefined;
      if ("id" in entry) {
        // 校验 ID 时只需要原始通道列表；先按类型构造出与 GET 相同的指纹。
        const index = parseExistingIndex(entry.id, "c", (i) => {
          const old = before.outboundChannels[i];
          return old ? channelId(old, i) : "";
        });
        existing = before.outboundChannels[index];
        if (!existing) throw new ProactiveRequestError(400, `${field} 引用的条目不存在`);
      }
      let kind: OutboundChannelKind;
      if (entry.kind === undefined && existing) kind = existing.kind;
      else if (typeof entry.kind === "string" && CHANNEL_KINDS.includes(entry.kind as OutboundChannelKind)) {
        kind = entry.kind as OutboundChannelKind;
      } else {
        throw new ProactiveRequestError(400, `${field}.kind 不受支持`);
      }
      if (existing && existing.kind !== kind) {
        throw new ProactiveRequestError(400, `${field}.kind 不能与保留的已有通道不同；更换类型请删除后重新添加`);
      }
      let webhook: string;
      if (entry.webhook === undefined || (typeof entry.webhook === "string" && entry.webhook.trim() === "" && existing)) {
        if (!existing) throw new ProactiveRequestError(400, `${field}.webhook 必填`);
        webhook = existing.webhook;
      } else {
        webhook = httpUrl(entry.webhook, `${field}.webhook`);
        if (existing && isMaskedEndpointEcho(webhook, existing.webhook)) {
          throw new ProactiveRequestError(400, `${field}.webhook 不能写回掩码地址`);
        }
      }
      let label: string | undefined = existing?.label;
      if ("label" in entry) label = optionalLabel(entry.label, `${field}.label`);
      let minUrgency: OutboundChannel["minUrgency"] = existing?.minUrgency;
      if ("minUrgency" in entry) {
        if (entry.minUrgency === null || entry.minUrgency === "") minUrgency = undefined;
        else if (typeof entry.minUrgency === "string" && URGENCIES.includes(entry.minUrgency)) {
          minUrgency = entry.minUrgency as OutboundChannel["minUrgency"];
        } else {
          throw new ProactiveRequestError(400, `${field}.minUrgency 必须是 normal、high 或 critical`);
        }
      }
      channels.push({ kind, webhook, ...(label ? { label } : {}), ...(minUrgency ? { minUrgency } : {}) });
    });
    patch.outboundChannels = normalizeOutboundChannels(channels);
  }
  return patch;
}

/** 写入磁盘失败时恢复内存配置（含通知器与 gate），并保留失败前原始状态。 */
export function restoreProactiveSnapshot(butler: ProactiveButler, snapshot: ReturnType<ProactiveButler["getStatus"]>): void {
  butler.configure({
    enabled: snapshot.enabled,
    quietHours: snapshot.quietHours,
    morningBriefingTime: snapshot.morningBriefingTime,
    eveningReviewTime: snapshot.eveningReviewTime,
    feedSources: snapshot.feedSources,
    outboundChannels: snapshot.outboundChannels,
  });
}
