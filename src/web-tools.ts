/**
 * 联网感知工具（Web Search & Web Fetch）—— P10
 *
 * 零第三方爬虫依赖：
 *  1. `web_fetch`：拉取网页并把 HTML 净化成可读 Markdown，内置内网/回环地址 SSRF 拦截；
 *  2. `web_search`：支持 Tavily / Brave / SearXNG；未显式指定 provider 时按
 *     Tavily → Brave → SearXNG → DuckDuckGo 顺序故障转移（密钥失效、配额耗尽、
 *     被反爬拦截自动尝试下一家），全部失败时给出可行动的配置指引。
 */

import net from "node:net";

export interface WebSearchConfig {
  provider?: "tavily" | "brave" | "searxng" | "duckduckgo";
  apiKey?: string;
  apiKeyEnv?: string;
  searxngUrl?: string;
}

export interface WebSearchItem {
  title: string;
  url: string;
  snippet: string;
}

/** 拦截对本机/局域网私网段的 SSRF 访问（除非测试显式允许） */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const [a, b] = host.split(".").map(Number);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT
  }
  if (ipVer === 6) {
    if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) {
      return true;
    }
  }
  return false;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : _;
    });
}

/**
 * 轻量稳健的 HTML → 可读 Markdown 转换：剥除脚本/样式/导航噪音，保留标题、代码、链接与列表。
 */
export function htmlToCleanText(html: string): { title?: string; content: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : undefined;

  let body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|iframe|nav|footer|header)[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  body = body
    .replace(/<pre[^>]*><code[^>]*>([\s\S]*?)<\/code><\/pre>/gi, (_, c) => `\n\`\`\`\n${decodeHtmlEntities(c.replace(/<[^>]+>/g, ""))}\n\`\`\`\n`)
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, c) => `\`${decodeHtmlEntities(c.replace(/<[^>]+>/g, ""))}\``)
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, txt) => `\n\n${"#".repeat(Number(lvl))} ${txt.replace(/<[^>]+>/g, "").trim()}\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, txt) => `\n- ${txt.replace(/<[^>]+>/g, "").trim()}`)
    .replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
      const cleanLabel = label.replace(/<[^>]+>/g, "").trim();
      if (!cleanLabel) return "";
      if (href.startsWith("javascript:") || href.startsWith("#")) return cleanLabel;
      return `[${cleanLabel}](${href})`;
    })
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|tr|blockquote)>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ");

  const clean = decodeHtmlEntities(body)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, content: clean };
}

export async function fetchWebPage(
  rawUrl: string,
  opts: { maxChars?: number; timeoutMs?: number; allowPrivate?: boolean; signal?: AbortSignal } = {},
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`非法 URL：${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("只支持 http:// 或 https:// 地址");
  }
  if (!opts.allowPrivate && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(`安全拦截：拒绝通过 web_fetch 访问本机或内网地址（${parsed.hostname}）`);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15_000);
  timer.unref?.();
  // 任务取消与自身超时任一触发都立即中断抓取
  const signal = opts.signal ? AbortSignal.any([ctrl.signal, opts.signal]) : ctrl.signal;

  try {
    const res = await fetch(parsed.toString(), {
      headers: {
        "User-Agent": "PocketAgent/0.5 (+https://github.com/mcuking/PocketAgent)",
        Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
      },
      redirect: "follow",
      signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);

    const finalUrl = res.url ? new URL(res.url) : parsed;
    if (!opts.allowPrivate && isPrivateOrLoopbackHost(finalUrl.hostname)) {
      throw new Error(`安全拦截：重定向指向内网地址（${finalUrl.hostname}）`);
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const raw = (await res.text()).slice(0, 500_000);
    const maxChars = Math.max(500, Math.min(40_000, opts.maxChars ?? 12_000));

    if (contentType.includes("html") || /^\s*<!doctype html/i.test(raw)) {
      const { title, content } = htmlToCleanText(raw);
      const clipped = content.length > maxChars ? `${content.slice(0, maxChars)}\n…（正文已截断）` : content;
      return `${title ? `# ${title}\n` : ""}来源：${finalUrl.toString()}\n\n${clipped}`;
    }

    const clipped = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…（已截断）` : raw;
    return `来源：${finalUrl.toString()}\n\n${clipped}`;
  } finally {
    clearTimeout(timer);
  }
}

export async function searchWeb(
  query: string,
  opts: {
    limit?: number;
    config?: WebSearchConfig;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<WebSearchItem[]> {
  const clean = query.trim();
  if (!clean) throw new Error("搜索关键词不能为空");
  const limit = Math.max(1, Math.min(15, opts.limit ?? 6));
  const env = opts.env ?? process.env;
  const cfg = opts.config ?? {};

  const tavilyKey =
    (cfg.provider === "tavily" && (cfg.apiKey || (cfg.apiKeyEnv ? env[cfg.apiKeyEnv] : undefined))) ||
    env.TAVILY_API_KEY;
  const braveKey =
    (cfg.provider === "brave" && (cfg.apiKey || (cfg.apiKeyEnv ? env[cfg.apiKeyEnv] : undefined))) ||
    env.BRAVE_API_KEY;
  const searxUrl = cfg.searxngUrl || env.SEARXNG_URL;

  // 显式指定 provider：尊重选择只走该通道，密钥缺失直接报错而非静默换后端
  if (cfg.provider === "tavily") {
    if (!tavilyKey) throw new Error("已指定 Tavily 搜索，但未找到 API Key（webSearch.apiKey 或 TAVILY_API_KEY）");
    return searchTavily(clean, tavilyKey, limit, opts.timeoutMs, opts.signal);
  }
  if (cfg.provider === "brave") {
    if (!braveKey) throw new Error("已指定 Brave 搜索，但未找到 API Key（webSearch.apiKey 或 BRAVE_API_KEY）");
    return searchBrave(clean, braveKey, limit, opts.timeoutMs, opts.signal);
  }
  if (cfg.provider === "searxng") {
    if (!searxUrl) throw new Error("已指定 SearXNG 搜索，但未找到实例地址（webSearch.searxngUrl 或 SEARXNG_URL）");
    return searchSearxng(clean, searxUrl, limit, opts.timeoutMs, opts.signal);
  }
  if (cfg.provider === "duckduckgo") {
    return searchDuckDuckGoHtml(clean, limit, opts.timeoutMs, opts.signal);
  }

  // 未指定 provider：按 Tavily → Brave → SearXNG → DuckDuckGo 顺序故障转移，
  // 前一家失败（密钥失效、配额耗尽、被反爬拦截等）自动尝试下一家
  const attempts: { name: string; run: () => Promise<WebSearchItem[]> }[] = [];
  if (tavilyKey) {
    attempts.push({ name: "Tavily", run: () => searchTavily(clean, tavilyKey, limit, opts.timeoutMs, opts.signal) });
  }
  if (braveKey) {
    attempts.push({ name: "Brave", run: () => searchBrave(clean, braveKey, limit, opts.timeoutMs, opts.signal) });
  }
  if (searxUrl) {
    attempts.push({ name: "SearXNG", run: () => searchSearxng(clean, searxUrl, limit, opts.timeoutMs, opts.signal) });
  }
  attempts.push({
    name: "DuckDuckGo",
    run: () => searchDuckDuckGoHtml(clean, limit, opts.timeoutMs, opts.signal),
  });

  const failures: string[] = [];
  for (const attempt of attempts) {
    if (opts.signal?.aborted) throw new Error("搜索已被任务中止");
    try {
      return await attempt.run();
    } catch (err) {
      if (opts.signal?.aborted) throw err; // 任务级中止不再转移，立刻上报
      failures.push(`${attempt.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(
    `联网搜索全部失败（${failures.join("；")}）。` +
      "可配置 TAVILY_API_KEY、BRAVE_API_KEY 或 SEARXNG_URL 使用更稳定的搜索通道" +
      "（DuckDuckGo 免费兜底可能被搜索引擎按 IP 反爬拦截）",
  );
}

/** 任务取消与搜索自身超时任一触发都立即中断请求 */
function mergedSignal(ctrl: AbortController, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([ctrl.signal, signal]) : ctrl.signal;
}

async function searchTavily(
  query: string,
  apiKey: string,
  limit: number,
  timeoutMs = 12_000,
  signal?: AbortSignal,
): Promise<WebSearchItem[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_key: apiKey, query, max_results: limit }),
      signal: mergedSignal(ctrl, signal),
    });
    if (!res.ok) throw new Error(`Tavily 搜索失败：HTTP ${res.status}`);
    const data = (await res.json()) as {
      results?: { title?: string; url?: string; content?: string }[];
    };
    return (data.results ?? [])
      .filter((r) => r.url)
      .slice(0, limit)
      .map((r) => ({
        title: r.title ?? r.url!,
        url: r.url!,
        snippet: (r.content ?? "").slice(0, 320),
      }));
  } finally {
    clearTimeout(timer);
  }
}

async function searchBrave(
  query: string,
  apiKey: string,
  limit: number,
  timeoutMs = 12_000,
  signal?: AbortSignal,
): Promise<WebSearchItem[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const u = new URL("https://api.search.brave.com/res/v1/web/search");
    u.searchParams.set("q", query);
    u.searchParams.set("count", String(limit));
    const res = await fetch(u.toString(), {
      headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
      signal: mergedSignal(ctrl, signal),
    });
    if (!res.ok) throw new Error(`Brave 搜索失败：HTTP ${res.status}`);
    const data = (await res.json()) as {
      web?: { results?: { title?: string; url?: string; description?: string }[] };
    };
    return (data.web?.results ?? [])
      .filter((r) => r.url)
      .slice(0, limit)
      .map((r) => ({
        title: r.title ?? r.url!,
        url: r.url!,
        snippet: decodeHtmlEntities((r.description ?? "").replace(/<[^>]+>/g, "")).slice(0, 320),
      }));
  } finally {
    clearTimeout(timer);
  }
}

async function searchSearxng(
  query: string,
  baseUrl: string,
  limit: number,
  timeoutMs = 12_000,
  signal?: AbortSignal,
): Promise<WebSearchItem[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const u = new URL("/search", baseUrl);
    u.searchParams.set("q", query);
    u.searchParams.set("format", "json");
    const res = await fetch(u.toString(), { signal: mergedSignal(ctrl, signal) });
    if (!res.ok) throw new Error(`SearXNG 搜索失败：HTTP ${res.status}`);
    const data = (await res.json()) as {
      results?: { title?: string; url?: string; content?: string }[];
    };
    return (data.results ?? [])
      .filter((r) => r.url)
      .slice(0, limit)
      .map((r) => ({
        title: r.title ?? r.url!,
        url: r.url!,
        snippet: (r.content ?? "").slice(0, 320),
      }));
  } finally {
    clearTimeout(timer);
  }
}

export function parseDuckDuckGoHtml(html: string, limit = 6): WebSearchItem[] {
  const results: WebSearchItem[] = [];
  const blockRe =
    /<a[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/a>|<div[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/div>)?/gi;

  for (const m of html.matchAll(blockRe)) {
    let rawHref = decodeHtmlEntities(m[1]);
    if (rawHref.includes("uddg=")) {
      try {
        const u = new URL(rawHref, "https://duckduckgo.com");
        rawHref = u.searchParams.get("uddg") ?? rawHref;
      } catch {
        // 保持原值
      }
    }
    if (!rawHref.startsWith("http")) continue;
    const title = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, "").trim());
    const snippet = decodeHtmlEntities(((m[3] || m[4]) ?? "").replace(/<[^>]+>/g, "").trim());
    results.push({ title: title || rawHref, url: rawHref, snippet: snippet.slice(0, 320) });
    if (results.length >= limit) break;
  }
  return results;
}

async function searchDuckDuckGoHtml(
  query: string,
  limit: number,
  timeoutMs = 12_000,
  signal?: AbortSignal,
): Promise<WebSearchItem[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const body = new URLSearchParams({ q: query });
    const res = await fetch("https://html.duckduckgo.com/html/", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36",
      },
      body: body.toString(),
      signal: mergedSignal(ctrl, signal),
    });
    if (!res.ok) throw new Error(`搜索请求返回 HTTP ${res.status}`);
    const html = await res.text();
    return parseDuckDuckGoHtml(html, limit);
  } finally {
    clearTimeout(timer);
  }
}
