/**
 * P23 外部推送通道：Bark / 飞书自定义机器人 / 企微机器人 / Telegram Bot。
 *
 * 设计约束：
 * - 单通道 5 秒超时；多通道并发，任一失败不影响其它
 * - 免打扰与限频由调用方（ProactiveButler）保证；本模块只做协议适配
 * - Webhook URL 含密钥，仅允许存放在 ~/.pocketagent/config.json，绝不入仓
 */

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
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function shouldDeliver(channel: OutboundChannel, payload: OutboundPayload): boolean {
  if (!channel.minUrgency) return true;
  const need = URGENCY_RANK[channel.minUrgency];
  const got = URGENCY_RANK[payload.urgency ?? "normal"];
  return got >= need;
}

async function pushBark(channel: OutboundChannel, payload: OutboundPayload): Promise<OutboundResult> {
  const base = channel.webhook.replace(/\/+$/, "");
  const title = encodeURIComponent(truncate(payload.title, 80));
  const body = encodeURIComponent(truncate(payload.body, 400));
  const params = new URLSearchParams();
  if (payload.url) params.set("url", payload.url);
  if (payload.urgency === "critical") params.set("level", "critical");
  else if (payload.urgency === "high") params.set("level", "timeSensitive");
  const url = `${base}/${title}/${body}${params.size > 0 ? `?${params.toString()}` : ""}`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    return { channel, ok: res.ok, status: res.status, error: res.ok ? undefined : `HTTP ${res.status}` };
  } catch (err) {
    return { channel, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function pushFeishu(channel: OutboundChannel, payload: OutboundPayload): Promise<OutboundResult> {
  const body = {
    msg_type: "text",
    content: {
      text: `${payload.title}\n${truncate(payload.body, 1500)}${payload.url ? `\n${payload.url}` : ""}`,
    },
  };
  try {
    const r = await postJson(channel.webhook, body);
    return { channel, ok: r.ok, status: r.status, error: r.ok ? undefined : truncate(r.text || `HTTP ${r.status}`, 200) };
  } catch (err) {
    return { channel, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function pushWecom(channel: OutboundChannel, payload: OutboundPayload): Promise<OutboundResult> {
  const body = {
    msgtype: "markdown",
    markdown: {
      content: `**${payload.title}**\n${truncate(payload.body, 1500)}${payload.url ? `\n[查看详情](${payload.url})` : ""}`,
    },
  };
  try {
    const r = await postJson(channel.webhook, body);
    return { channel, ok: r.ok, status: r.status, error: r.ok ? undefined : truncate(r.text || `HTTP ${r.status}`, 200) };
  } catch (err) {
    return { channel, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function pushTelegram(channel: OutboundChannel, payload: OutboundPayload): Promise<OutboundResult> {
  const body = {
    text: `<b>${escapeHtml(payload.title)}</b>\n${escapeHtml(truncate(payload.body, 1500))}${payload.url ? `\n<a href="${escapeHtml(payload.url)}">查看详情</a>` : ""}`,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  try {
    const r = await postJson(channel.webhook, body);
    return { channel, ok: r.ok, status: r.status, error: r.ok ? undefined : truncate(r.text || `HTTP ${r.status}`, 200) };
  } catch (err) {
    return { channel, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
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

  /** 并发推送所有符合 urgency 阈值的通道；单通道失败静默收集 */
  async send(payload: OutboundPayload): Promise<OutboundResult[]> {
    const eligible = this.channels.filter((c) => shouldDeliver(c, payload));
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
