/**
 * P23 外部推送通道：Bark / 飞书自定义机器人 / 企微机器人 / Telegram Bot。
 *
 * 设计约束：
 * - 单通道 5 秒超时；多通道并发，任一失败不影响其它
 * - 免打扰与限频由调用方（ProactiveButler）保证；本模块只做协议适配
 * - Webhook URL 含密钥，仅允许存放在 ~/.pocketagent/config.json，绝不入仓
 */

import { createHash } from "node:crypto";
import {
  encodeMarkdownDestination,
  neutralizeInlineMarkdown,
  safeHttpUrl,
  singleLineText,
} from "./output-safety.js";
import { assertSafeOutboundUrl, readLimitedText } from "./network-safety.js";

export type OutboundChannelKind = "bark" | "feishu" | "wecom" | "telegram";

export interface OutboundChannel {
  kind: OutboundChannelKind;
  /** Bark: https://api.day.app/<key>；飞书/企微: 完整 webhook URL；Telegram: https://api.telegram.org/bot<token>/sendMessage?chat_id=<id> */
  webhook: string;
  /** 可选：通道备注名 */
  label?: string;
  /** 可选：最低触达级别，默认 normal 全推 */
  minUrgency?: "normal" | "high" | "critical";
}

export interface OutboundPayload {
  title: string;
  body: string;
  urgency?: "normal" | "high" | "critical";
  url?: string;
  /**
   * 可选：Outbox 去重键（如 `briefing:morning:2026-12-29`）。
   * 仅当 ProactiveButler 注入 DurableOutbox 时生效；未注入时被忽略，现有即时发送行为不变。
   */
  dedupeKey?: string;
}

export interface OutboundResult {
  channel: OutboundChannel;
  ok: boolean;
  error?: string;
  status?: number;
}

const URGENCY_RANK: Record<NonNullable<OutboundPayload["urgency"]>, number> = {
  normal: 0,
  high: 1,
  critical: 2,
};

async function postJson(url: string, body: unknown, timeoutMs = 5000): Promise<{ ok: boolean; status: number; text: string }> {
  await assertSafeOutboundUrl(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
      redirect: "manual",
    });
    const text = await readLimitedText(res, 256 * 1024);
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  let cut = Math.max(0, max - 1);
  // 不在代理对中间截断：Bark 对标题/正文调用 encodeURIComponent，孤立代理项会直接抛错。
  const last = s.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return `${s.slice(0, cut)}…`;
}

type PostOutcome =
  | { ok: true; status: number }
  | { ok: false; status?: number; error: string };

function numericField(raw: Record<string, unknown>, key: string): number | undefined {
  const value = raw[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function remoteMessage(raw: Record<string, unknown>, fallback: string): string {
  for (const key of ["description", "msg", "errmsg", "message"]) {
    // 留到 finish → failed 里先脱敏、再截断，避免截断把 webhook 切成无法识别的残片。
    if (typeof raw[key] === "string" && raw[key].trim()) return raw[key].trim();
  }
  return fallback;
}

/**
 * 不少机器人接口即使投递失败也返回 HTTP 200，必须继续检查业务字段。
 * 纯文本 "ok"、空 body 或无法识别的对象保持旧兼容，以 HTTP 状态为准。
 */
function postOutcome(kind: OutboundChannel["kind"], status: number, httpOk: boolean, text: string): PostOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return httpOk ? { ok: true, status } : { ok: false, status, error: `HTTP ${status}` };
  }
  const object = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined;
  if (!httpOk) {
    // 非 2xx 的响应正文可能是代理错误页，不能原样回显（其中可能带请求 URL/凭据）。
    // 仅保留结构化机器人响应中的简短说明，否则只报 HTTP 状态。
    return { ok: false, status, error: (object && remoteMessage(object, "")) || `HTTP ${status}` };
  }
  if (!object) return { ok: true, status };
  if (kind === "telegram" && object.ok === false) {
    return { ok: false, status, error: remoteMessage(object, "Telegram 业务失败") };
  }
  if (kind === "bark") {
    const code = numericField(object, "code");
    if (code !== undefined && code !== 200) {
      return { ok: false, status, error: remoteMessage(object, `Bark 业务错误 ${code}`) };
    }
    return { ok: true, status };
  }
  if (kind === "feishu" || kind === "wecom") {
    for (const key of kind === "wecom" ? ["errcode", "code"] : ["code", "StatusCode"]) {
      const code = numericField(object, key);
      if (code !== undefined && code !== 0) {
        return { ok: false, status, error: remoteMessage(object, `业务错误码 ${code}`) };
      }
    }
  }
  return { ok: true, status };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 底层网络异常可能带请求地址；结果对象里不回传 webhook 或其查询参数。 */
function redactChannel(text: string, channel: OutboundChannel): string {
  const replacements: Array<[string, string]> = [];
  const add = (needle: string, marker: string) => {
    if (needle && !replacements.some(([existing]) => existing === needle)) {
      replacements.push([needle, marker]);
    }
  };
  const raw = channel.webhook.trim();
  add(raw, "[webhook]");
  const parsed = (() => {
    try {
      return new URL(raw);
    } catch {
      return undefined;
    }
  })();
  if (parsed) {
    add(parsed.href, "[webhook]");
    if (parsed.host) {
      add(`${parsed.host}${parsed.pathname}${parsed.search}`, "[webhook]");
      add(`${parsed.host}${parsed.pathname}`, "[webhook]");
    }
    add(`${parsed.pathname}${parsed.search}`, "[webhook]");
    // 某些机器人把密钥放在路径中（Telegram bot token、Bark key）。
    if (parsed.pathname !== "/") add(parsed.pathname, "[webhook]");
  }
  // 实际请求会去掉 webhook 末尾的斜杠，异常文本里可能只出现这个前缀。
  const base = raw.replace(/\/+$/, "");
  add(base, "[webhook]");
  // 至少 4 字符的查询参数值视作凭据；长串优先替换，避免先替换短片段留下残余。
  if (parsed) {
    for (const value of parsed.searchParams.values()) {
      if (value.length >= 4) add(value, "[redacted]");
    }
  }
  let out = text;
  for (const [needle, marker] of replacements.sort((a, b) => b[0].length - a[0].length)) {
    out = out.split(needle).join(marker);
  }
  return out;
}

function failed(channel: OutboundChannel, status: number | undefined, error: string): OutboundResult {
  return { channel, ok: false, ...(status !== undefined ? { status } : {}), error: truncate(redactChannel(error, channel), 200) };
}

function finish(channel: OutboundChannel, status: number, httpOk: boolean, text: string): OutboundResult {
  const outcome = postOutcome(channel.kind, status, httpOk, text);
  return outcome.ok
    ? { channel, ok: true, status: outcome.status }
    : failed(channel, outcome.status, outcome.error);
}

function shouldDeliver(channel: OutboundChannel, payload: OutboundPayload): boolean {
  return isChannelEligible(channel, payload);
}

/**
 * 通道标识：`sha256(kind + "\n" + webhook)` 前 16 位 hex。
 * 不可逆、与 webhook 一一对应（同一端点稳定），用于 Outbox 记录已送达/永久失败通道，
 * 可安全落盘而不泄露任何 webhook/secret 片段。
 */
export function channelKey(channel: Pick<OutboundChannel, "kind" | "webhook">): string {
  return createHash("sha256")
    .update(`${channel.kind}\n${channel.webhook.trim()}`)
    .digest("hex")
    .slice(0, 16);
}

/** 通道是否满足 payload 的 urgency 阈值（minUrgency 缺省视为 normal 全推） */
export function isChannelEligible(
  channel: Pick<OutboundChannel, "minUrgency">,
  payload: Pick<OutboundPayload, "urgency">,
): boolean {
  if (!channel.minUrgency) return true;
  return URGENCY_RANK[payload.urgency ?? "normal"] >= URGENCY_RANK[channel.minUrgency];
}

/**
 * 失败分类（供 Outbox 决定重试/放弃）：
 * - 无 HTTP 状态（网络错误/超时/中止）→ 可重试；
 * - HTTP 408 / 429 / 5xx → 可重试；
 * - 其它状态（其它 4xx、3xx、以及 HTTP 200 但业务字段失败）→ 永久失败，不重试。
 */
export function isRetryableFailure(result: Pick<OutboundResult, "ok" | "status">): boolean {
  if (result.ok) return false;
  if (result.status === undefined) return true;
  if (result.status === 408 || result.status === 429) return true;
  return result.status >= 500 && result.status <= 599;
}

async function pushBark(channel: OutboundChannel, payload: OutboundPayload): Promise<OutboundResult> {
  const base = channel.webhook.replace(/\/+$/, "");
  const title = encodeURIComponent(singleLineText(payload.title, 80));
  const body = encodeURIComponent(truncate(payload.body, 400));
  const params = new URLSearchParams();
  const link = safeHttpUrl(payload.url);
  if (link) params.set("url", link);
  if (payload.urgency === "critical") params.set("level", "critical");
  else if (payload.urgency === "high") params.set("level", "timeSensitive");
  const url = `${base}/${title}/${body}${params.size > 0 ? `?${params.toString()}` : ""}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    await assertSafeOutboundUrl(url);
    const res = await fetch(url, { signal: ctrl.signal, redirect: "manual" });
    const text = await readLimitedText(res, 256 * 1024);
    return finish(channel, res.status, res.ok, text);
  } catch (err) {
    return failed(channel, undefined, errorText(err));
  } finally {
    clearTimeout(timer);
  }
}

async function pushFeishu(channel: OutboundChannel, payload: OutboundPayload): Promise<OutboundResult> {
  const link = safeHttpUrl(payload.url);
  const title = singleLineText(payload.title, 160);
  const body = {
    msg_type: "text",
    content: {
      text: `${title}\n${truncate(payload.body, 1500)}${link ? `\n${link}` : ""}`,
    },
  };
  try {
    const r = await postJson(channel.webhook, body);
    return finish(channel, r.status, r.ok, r.text);
  } catch (err) {
    return failed(channel, undefined, errorText(err));
  }
}

async function pushWecom(channel: OutboundChannel, payload: OutboundPayload): Promise<OutboundResult> {
  const link = safeHttpUrl(payload.url);
  const title = neutralizeInlineMarkdown(payload.title, 80);
  const body = {
    msgtype: "markdown",
    markdown: {
      content: `**${title}**\n${truncate(payload.body, 1500)}${link ? `\n[查看详情](${encodeMarkdownDestination(link)})` : ""}`,
    },
  };
  try {
    const r = await postJson(channel.webhook, body);
    return finish(channel, r.status, r.ok, r.text);
  } catch (err) {
    return failed(channel, undefined, errorText(err));
  }
}

async function pushTelegram(channel: OutboundChannel, payload: OutboundPayload): Promise<OutboundResult> {
  const link = safeHttpUrl(payload.url);
  const body = {
    text: `<b>${escapeHtml(singleLineText(payload.title, 160))}</b>\n${escapeHtml(truncate(payload.body, 1500))}${link ? `\n<a href="${escapeHtml(link)}">查看详情</a>` : ""}`,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  try {
    const r = await postJson(channel.webhook, body);
    return finish(channel, r.status, r.ok, r.text);
  } catch (err) {
    return failed(channel, undefined, errorText(err));
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export class OutboundNotifier {
  private channels: OutboundChannel[] = [];

  constructor(channels: OutboundChannel[] = []) {
    this.channels = channels.filter((c) => c && c.webhook);
  }

  list(): OutboundChannel[] {
    return [...this.channels];
  }

  configure(channels: OutboundChannel[]): void {
    this.channels = channels.filter((c) => c && c.webhook);
  }

  /** 当前满足 payload urgency 阈值的通道（副本）；Outbox 重试与入队时用于计算目标集合 */
  channelsFor(payload: OutboundPayload): OutboundChannel[] {
    return this.channels.filter((c) => shouldDeliver(c, payload));
  }

  /**
   * 只向指定通道子集并发推送（仍按 urgency 阈值过滤）；单通道失败静默收集。
   * 供 Outbox 重试只触达未成功通道，避免向已送达通道重复发送。
   */
  async sendTo(payload: OutboundPayload, channels: OutboundChannel[]): Promise<OutboundResult[]> {
    const eligible = channels.filter((c) => c && c.webhook && shouldDeliver(c, payload));
    if (eligible.length === 0) return [];
    return Promise.all(
      eligible.map(async (channel) => {
        switch (channel.kind) {
          case "bark":
            return pushBark(channel, payload);
          case "feishu":
            return pushFeishu(channel, payload);
          case "wecom":
            return pushWecom(channel, payload);
          case "telegram":
            return pushTelegram(channel, payload);
          default:
            return { channel, ok: false, error: `未知通道类型 ${(channel as OutboundChannel).kind}` };
        }
      }),
    );
  }

  /** 并发推送所有符合 urgency 阈值的通道；单通道失败静默收集（行为与返回形状保持不变） */
  async send(payload: OutboundPayload, opts?: { channels?: OutboundChannel[] }): Promise<OutboundResult[]> {
    return this.sendTo(payload, opts?.channels ?? this.channels);
  }

  /** 测试单个通道连通性 */
  async test(channel: OutboundChannel): Promise<OutboundResult> {
    const payload: OutboundPayload = {
      title: "PocketAgent 通道连通性测试",
      body: `来自 PocketAgent 的测试消息（${new Date().toLocaleString("zh-CN")}）`,
      urgency: "normal",
    };
    const [result] = await (async () => {
      switch (channel.kind) {
        case "bark":
          return [await pushBark(channel, payload)];
        case "feishu":
          return [await pushFeishu(channel, payload)];
        case "wecom":
          return [await pushWecom(channel, payload)];
        case "telegram":
          return [await pushTelegram(channel, payload)];
        default:
          return [{ channel, ok: false, error: `未知通道类型 ${(channel as OutboundChannel).kind}` }];
      }
    })();
    return result;
  }
}
