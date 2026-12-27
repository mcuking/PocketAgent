/**
 * P23 外部信息源只读聚合：零依赖 ICS（VEVENT）+ RSS/Atom 解析。
 *
 * 设计约束：
 * - 单源拉取 4 秒超时，失败静默跳过，绝不阻塞早报生成
 * - 只解析最小字段集（标题、起止时间、链接、摘要），不做完整 iCal Recurrence 展开
 * - ICS 仅取「当日 + 未来 24h」的 VEVENT；RSS 取最新 N 条
 */

import { assertSafeOutboundUrl, readLimitedText } from "./network-safety.js";

export interface IcsEvent {
  uid?: string;
  summary: string;
  description?: string;
  location?: string;
  dtStart: number;
  dtEnd?: number;
  allDay?: boolean;
}

export interface FeedItem {
  title: string;
  link?: string;
  published?: number;
  summary?: string;
}

/** 解析 ICS 日期时间字面量（如 20261225T090000 / 20261225T090000Z / 20261225） */
export function parseIcsDateTime(raw: string, tzid?: string): number | null {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, zulu] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h ?? 0);
  const minute = Number(mi ?? 0);
  const second = Number(s ?? 0);
  // 拒绝不存在的日期/时间，避免 Date 构造函数把 20260230 静默滚到三月。
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  check.setUTCHours(hour, minute, second, 0);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }
  if (!h) {
    // DATE-only（全天事件），按本地 0 点
    const dt = new Date(0);
    dt.setFullYear(year, month - 1, day);
    dt.setHours(0, 0, 0, 0);
    return dt.getTime();
  }
  if (zulu) {
    return check.getTime();
  }
  // 浮动本地时间（含 TZID 也按本地处理；完整时区映射超出范围）
  void tzid;
  const dt = new Date(0);
  dt.setFullYear(year, month - 1, day);
  dt.setHours(hour, minute, second, 0);
  if (
    dt.getFullYear() !== year ||
    dt.getMonth() !== month - 1 ||
    dt.getDate() !== day ||
    dt.getHours() !== hour ||
    dt.getMinutes() !== minute ||
    dt.getSeconds() !== second
  ) {
    // 本地时区 DST 跳过的时刻不存在，也不静默挪到相邻小时。
    return null;
  }
  return dt.getTime();
}

function unfoldIcs(text: string): string[] {
  // RFC 5545：行首空格/制表符表示上一行的延续
  const raw = text.split(/\r\n|\n|\r/);
  const out: string[] = [];
  for (const line of raw) {
    if (/^[ \t]/.test(line) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else {
      out.push(line);
    }
  }
  return out;
}

function parseIcsPropLine(line: string): { name: string; params: Record<string, string>; value: string } | null {
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const parts = head.split(";");
  const name = parts[0].toUpperCase();
  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf("=");
    if (eq > 0) params[parts[i].slice(0, eq).toUpperCase()] = parts[i].slice(eq + 1);
  }
  return { name, params, value };
}

function unescapeIcsText(s: string): string {
  return s.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}

export function parseIcs(text: string): IcsEvent[] {
  const lines = unfoldIcs(text);
  const events: IcsEvent[] = [];
  let cur: Partial<IcsEvent> | null = null;
  for (const line of lines) {
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VEVENT") {
      cur = {};
      continue;
    }
    if (upper === "END:VEVENT") {
      if (cur && cur.summary !== undefined && cur.dtStart !== undefined) {
        events.push(cur as IcsEvent);
      }
      cur = null;
      continue;
    }
    if (!cur) continue;
    const prop = parseIcsPropLine(line);
    if (!prop) continue;
    switch (prop.name) {
      case "UID":
        cur.uid = prop.value;
        break;
      case "SUMMARY":
        cur.summary = unescapeIcsText(prop.value);
        break;
      case "DESCRIPTION":
        cur.description = unescapeIcsText(prop.value);
        break;
      case "LOCATION":
        cur.location = unescapeIcsText(prop.value);
        break;
      case "DTSTART": {
        const tz = prop.params.TZID;
        const isDate = (prop.params.VALUE ?? "").toUpperCase() === "DATE";
        const t = parseIcsDateTime(prop.value, tz);
        if (t !== null) {
          cur.dtStart = t;
          if (isDate) cur.allDay = true;
        }
        break;
      }
      case "DTEND": {
        const t = parseIcsDateTime(prop.value, prop.params.TZID);
        if (t !== null) cur.dtEnd = t;
        break;
      }
      case "DURATION": {
        // P3DT4H 简化：仅支持 D/H/M
        if (cur.dtStart !== undefined) {
          const dm = prop.value.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?/i);
          if (dm) {
            const days = Number(dm[1] ?? 0);
            const hours = Number(dm[2] ?? 0);
            const mins = Number(dm[3] ?? 0);
            cur.dtEnd = cur.dtStart + ((days * 24 + hours) * 60 + mins) * 60_000;
          }
        }
        break;
      }
    }
  }
  return events;
}

/** 从 ICS 文本中挑出「与窗口有交集」的事件（含全天） */
export function filterIcsInWindow(events: IcsEvent[], windowStart: number, windowEnd: number): IcsEvent[] {
  return events.filter((ev) => {
    const start = ev.dtStart;
    const end = ev.dtEnd ?? ev.dtStart;
    return start < windowEnd && end >= windowStart;
  });
}

/** 极简 RSS 2.0 / Atom 解析：用正则提取 item/entry，不引入 XML parser */
export function parseFeed(xml: string, limit = 10): FeedItem[] {
  const items: FeedItem[] = [];
  const isAtom = /<feed[\s>]/i.test(xml);

  const decodeEntities = (s: string): string =>
    s
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => decodeCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, dec: string) => decodeCodePoint(Number(dec)))
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&amp;/g, "&")
      .trim();

  const decodeCodePoint = (n: number): string => {
    if (!Number.isInteger(n) || n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return "";
    return String.fromCodePoint(n);
  };

  const stripTags = (s: string): string => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  const getTag = (block: string, tag: string): string | undefined => {
    const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
    return m ? decodeEntities(m[1]) : undefined;
  };

  if (isAtom) {
    const entries = xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
    for (const entry of entries.slice(0, limit)) {
      const title = getTag(entry, "title");
      if (!title) continue;
      // Atom 默认 rel=alternate 才是文章地址；跳过 self/enclosure 等其它链接。
      let link: string | undefined;
      for (const lm of entry.matchAll(/<link\b([^>]*)\/?>/gi)) {
        const attrs = lm[1];
        const href = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
        if (!href) continue;
        const rel = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
        const relValue = (rel?.[1] ?? rel?.[2] ?? "alternate").trim().toLowerCase();
        if (relValue === "alternate") {
          link = decodeEntities(href[1] ?? href[2] ?? "");
          break;
        }
      }
      const published = getTag(entry, "published") ?? getTag(entry, "updated");
      const summary = getTag(entry, "summary") ?? getTag(entry, "content");
      items.push({
        title: stripTags(title),
        link,
        published: published ? Date.parse(published) || undefined : undefined,
        summary: summary ? stripTags(summary).slice(0, 200) : undefined,
      });
    }
  } else {
    const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? [];
    for (const item of blocks.slice(0, limit)) {
      const title = getTag(item, "title");
      if (!title) continue;
      const link = getTag(item, "link")?.trim();
      const pub = getTag(item, "pubDate") ?? getTag(item, "dc:date");
      const desc = getTag(item, "description");
      items.push({
        title: stripTags(title),
        link,
        published: pub ? Date.parse(pub) || undefined : undefined,
        summary: desc ? stripTags(desc).slice(0, 200) : undefined,
      });
    }
  }
  return items;
}

export interface FeedFetchResult {
  url: string;
  ok: boolean;
  error?: string;
  events?: IcsEvent[];
  items?: FeedItem[];
  kind?: "ics" | "feed";
}

/** P23：写入 config.json `proactive.feedSources` 的只读订阅源 */
export interface FeedSourceConfig {
  url: string;
  /** 可选提示；实际仍按响应内容识别 ICS / RSS / Atom */
  kind?: "ics" | "feed";
  /** 预留来源名：当前仅校验并随配置保存，尚未在早报段落中展示 */
  label?: string;
  /** 仅 RSS/Atom 生效：早报最多取前几条，缺省 8，越界夹到 1~20（ICS 按时间窗筛选） */
  limit?: number;
}

async function fetchTextWithTimeout(url: string, timeoutMs = 4000): Promise<string> {
  await assertSafeOutboundUrl(url);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "manual" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await readLimitedText(res, 3 * 1024 * 1024);
  } finally {
    clearTimeout(timer);
  }
}

/** 拉取单个订阅源；失败静默（result.ok=false 不抛出） */
export async function fetchFeedSource(url: string, timeoutMs = 4000): Promise<FeedFetchResult> {
  try {
    const text = await fetchTextWithTimeout(url, timeoutMs);
    const trimmed = text.trimStart();
    if (/^BEGIN:VCALENDAR/i.test(trimmed)) {
      const events = parseIcs(text);
      return { url, ok: true, kind: "ics", events };
    }
    if (/<rss[\s>]|<feed[\s>]|<rdf:RDF[\s>]/i.test(trimmed)) {
      const items = parseFeed(text);
      return { url, ok: true, kind: "feed", items };
    }
    return { url, ok: false, error: "无法识别的订阅格式" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const safe = msg.includes("abort") || (err instanceof Error && err.name === "AbortError") ? "拉取超时" : msg;
    // 底层异常可能回显带令牌的订阅地址；只保留已知安全文案。
    const allowed = ["拉取超时", "无法识别的订阅格式", "不允许的出站地址", "仅允许 http(s) 地址", "地址不允许包含登录凭据", "不允许访问本机地址", "不允许访问内网地址", "无法解析目标地址", "目标解析到内网地址", "响应内容过大"];
    const error = allowed.includes(safe) || /^HTTP \d{3}$/.test(safe) ? safe : "拉取失败";
    return { url, ok: false, error };
  }
}

/** 并发拉取一组订阅源；任一失败不影响其它 */
export async function fetchFeedSources(
  sources: FeedSourceConfig[],
  timeoutMs = 4000,
): Promise<FeedFetchResult[]> {
  return Promise.all(sources.map((s) => fetchFeedSource(s.url, timeoutMs)));
}
