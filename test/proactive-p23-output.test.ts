import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import { OutboundNotifier } from "../src/outbound-notifier.js";
import { ProactiveButler } from "../src/proactive.js";
import { parseFeed, parseIcsDateTime } from "../src/feed-sources.js";
import {
  encodeMarkdownDestination,
  neutralizeInlineMarkdown,
  safeHttpUrl,
  singleLineText,
} from "../src/output-safety.js";

interface Hit {
  method: string;
  url: string;
  body: string;
}

async function withServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
  run: (base: string, hits: Hit[]) => Promise<void>,
): Promise<void> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      hits.push({ method: req.method ?? "", url: req.url ?? "", body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  try {
    await run(`http://127.0.0.1:${addr.port}`, hits);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function json(res: http.ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof value === "string" ? value : JSON.stringify(value));
}

const payload = { title: "提醒", body: "今天 10:00 评审", urgency: "normal" as const };

describe("P23 outbound notifier — protocol outcomes", () => {
  it("rejects HTTP-200 business errors on all four channels without leaking webhook URLs", async () => {
    await withServer((req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (path.startsWith("/biz/secret-bark/")) return json(res, 200, { code: 400, message: "bark rejected" });
      if (path === "/biz/secret-feishu") return json(res, 200, { code: 19001, msg: "feishu rejected" });
      if (path === "/biz/secret-wecom") return json(res, 200, { errcode: 93000, errmsg: "wecom rejected" });
      if (path === "/biz/secret-telegram") return json(res, 200, { ok: false, description: "telegram rejected" });
      res.writeHead(404).end();
    }, async (base) => {
      const notifier = new OutboundNotifier([
        { kind: "bark", webhook: `${base}/biz/secret-bark` },
        { kind: "feishu", webhook: `${base}/biz/secret-feishu` },
        { kind: "wecom", webhook: `${base}/biz/secret-wecom` },
        { kind: "telegram", webhook: `${base}/biz/secret-telegram` },
      ]);
      const results = await notifier.send(payload);
      assert.equal(results.length, 4);
      for (const r of results) {
        assert.equal(r.ok, false, `${r.channel} must reject remote business failure`);
        assert.equal(r.status, 200);
        assert.ok(r.error && r.error.length <= 200);
        assert.ok(!r.error.includes(base), "error must not contain the webhook host/path");
        assert.ok(!r.error.includes("secret-"), "error must not contain the webhook secret");
      }
      const byKind = Object.fromEntries(results.map((r) => [r.channel.kind, r.error]));
      assert.match(byKind.bark ?? "", /bark rejected/);
      assert.match(byKind.feishu ?? "", /feishu rejected/);
      assert.match(byKind.wecom ?? "", /wecom rejected/);
      assert.match(byKind.telegram ?? "", /telegram rejected/);
    });
  });

  it("accepts documented success envelopes including string numeric codes", async () => {
    await withServer((req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (path.startsWith("/ok-bark/")) return json(res, 200, { code: "200", message: "success" });
      if (path === "/ok-feishu") return json(res, 200, { StatusCode: 0, code: "0" });
      if (path === "/ok-wecom") return json(res, 200, { errcode: "0", errmsg: "ok" });
      if (path === "/ok-telegram") return json(res, 200, { ok: true, result: { message_id: 1 } });
      res.writeHead(404).end();
    }, async (base) => {
      const notifier = new OutboundNotifier([
        { kind: "bark", webhook: `${base}/ok-bark` },
        { kind: "feishu", webhook: `${base}/ok-feishu` },
        { kind: "wecom", webhook: `${base}/ok-wecom` },
        { kind: "telegram", webhook: `${base}/ok-telegram` },
      ]);
      const results = await notifier.send(payload);
      assert.equal(results.length, 4);
      for (const r of results) {
        assert.equal(r.ok, true, `${r.channel.kind} should accept its success envelope`);
        assert.equal(r.status, 200);
      }
    });
  });

  it("does not echo raw non-2xx proxy pages, bounds remote messages and redacts credentials", async () => {
    await withServer((req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (path.startsWith("/down/")) {
        res.writeHead(503, { "content-type": "text/html" });
        return res.end(`<html>proxy failed for ${req.headers.host} secret-token</html>`);
      }
      if (path === "/long") return json(res, 200, { code: 1, message: "x".repeat(400) });
      if (path === "/tg-http") {
        return json(res, 502, { ok: false, description: `upstream ${req.headers.host}${req.url} failed` });
      }
      res.writeHead(404).end();
    }, async (base) => {
      const down = await new OutboundNotifier([{ kind: "bark", webhook: `${base}/down` }]).send(payload);
      assert.deepEqual(down.map((r) => [r.ok, r.status, r.error]), [[false, 503, "HTTP 503"]]);

      const long = await new OutboundNotifier([{ kind: "feishu", webhook: `${base}/long` }]).send(payload);
      assert.equal(long[0]?.ok, false);
      assert.equal(long[0]?.error?.length, 200);
      assert.ok(long[0]?.error?.endsWith("…"));
      assert.ok(!long[0]?.error?.includes(base));

      const tgUrl = `${base}/tg-http?access_token=very-secret-token`;
      const tg = await new OutboundNotifier([{ kind: "telegram", webhook: tgUrl }]).send(payload);
      assert.equal(tg[0]?.ok, false);
      assert.equal(tg[0]?.status, 502);
      assert.match(tg[0]?.error ?? "", /upstream \[webhook\] failed/);
      assert.ok(!tg[0]?.error?.includes("very-secret-token"));
      assert.ok(!tg[0]?.error?.includes("access_token"));
    });
  });

  it("aborts a hanging Bark request, reports failure and clears its timer", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", (_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      signal = init?.signal ?? undefined;
      signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")), { once: true });
    }));
    try {
      const notifier = new OutboundNotifier([{ kind: "bark", webhook: "https://example.test/bark/secret-path" }]);
      const pending = notifier.send(payload);
      await vi.advanceTimersByTimeAsync(4999);
      assert.equal(signal?.aborted, false);
      await vi.advanceTimersByTimeAsync(1);
      const results = await pending;
      assert.equal(signal?.aborted, true);
      assert.equal(results[0]?.ok, false);
      assert.match(results[0]?.error ?? "", /abort/i);
      assert.ok(!results[0]?.error?.includes("secret-path"));
      assert.equal(vi.getTimerCount(), 0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("redacts transport and remote-message URLs before bounding the final error", async () => {
    const bark = "https://api.day.app/SUPERSECRETKEY";
    const feishuHook = `hook${"f".repeat(32)}`;
    const feishu = `https://open.feishu.cn/open-apis/bot/v2/hook/${feishuHook}`;
    const telegram = "https://api.telegram.org/bot123456:SECRET-TG/sendMessage?chat_id=123456&access_token=very-secret-token";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("https://api.day.app/")) {
        throw new Error(`${"传".repeat(180)} ${url} tail`);
      }
      if (url === feishu) {
        return new Response(JSON.stringify({ code: 1, message: `${"远".repeat(188)} ${url} tail` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === telegram) {
        return new Response(JSON.stringify({ ok: false, description: `${"错".repeat(188)} ${url} tail` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("unexpected URL in mock fetch");
    }));
    try {
      const results = await new OutboundNotifier([
        { kind: "bark", webhook: bark },
        { kind: "feishu", webhook: feishu },
        { kind: "telegram", webhook: telegram },
      ]).send({ title: "提醒", body: "正文" });
      assert.equal(results.length, 3);
      for (const r of results) {
        assert.equal(r.ok, false);
        assert.ok(r.error && r.error.length === 200 && r.error.endsWith("…"), `${r.channel.kind} error should be bounded`);
        assert.ok(r.error?.includes("[webhook]"), `${r.channel.kind} error should keep the redacted marker`);
      }
      const combined = results.map((r) => r.error ?? "").join("\n");
      for (const secret of [bark, "SUPERSECRET", "api.day.app/", feishu, feishuHook, "open.feishu.cn", telegram, "SECRET-TG", "api.telegram.org", "very-secret-token"]) {
        assert.ok(!combined.includes(secret), `leaked credential fragment: ${secret}`);
      }
      assert.match(results[0]?.error ?? "", /^传+ \[webhook\]/);
      assert.match(results[1]?.error ?? "", /^远+ \[webhook\] …$/);
      assert.match(results[2]?.error ?? "", /^错+ \[webhook\] …$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("P23 output safety and notification rendering", () => {
  it("neutralizes active Markdown/HTML characters and enforces safe URLs", () => {
    const hostile = "# 标题\n**粗体** [链接](javascript:alert(1)) <img src=x onerror=alert(1)> & `code` ~~删~~ |x|";
    const flat = neutralizeInlineMarkdown(hostile);
    assert.ok(!/[\n\r\t]/.test(flat));
    assert.ok(!/[\\`*_[\]{}()<>#~|!&]/.test(flat));
    assert.match(flat, /＃ 标题 ＊＊粗体＊＊ ［链接］（javascript:alert（1）） ＜img src=x onerror=alert（1）＞ ＆ ｀code｀ ～～删～～ ｜x｜/);
    assert.equal(neutralizeInlineMarkdown("第一行\r\n第二行\u2028第三行\u0000"), "第一行 第二行 第三行");
    assert.equal(neutralizeInlineMarkdown("保留：中文、abc-123. /+"), "保留：中文、abc-123. /+");
    assert.equal(singleLineText("a😀b", 2), "a😀");
    assert.equal(neutralizeInlineMarkdown("😀😀😀", 2), "😀😀");

    assert.equal(safeHttpUrl(" https://example.test/a?x=1 "), "https://example.test/a?x=1");
    assert.equal(safeHttpUrl("HTTP://example.test"), "http://example.test/");
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "//example.test/x",
      "/relative",
      "not a url",
      "",
      undefined,
      null,
      42,
    ]) {
      assert.equal(safeHttpUrl(bad), undefined, `must reject ${String(bad)}`);
    }
    assert.equal(
      encodeMarkdownDestination("https://example.test/a(b)c?q=%22x%22&y=1%27z"),
      "https://example.test/a%28b%29c?q=%22x%22&y=1%27z",
    );
  });

  it("renders each channel with its own escaping and preserves intentional plain-text line breaks", async () => {
    const title = "标题 \"*_[x](y)<tag>&'\"\n下一行";
    const flatTitle = "标题 \"*_[x](y)<tag>&'\" 下一行";
    const body = "正文 **保留** [链接](https://example.test/doc) <b>原样</b>\n第二行";
    const url = "https://example.test/a(b)c?q=\"x\"&y=1'z";
    const normalized = "https://example.test/a(b)c?q=%22x%22&y=1%27z";
    const encoded = "https://example.test/a%28b%29c?q=%22x%22&y=1%27z";
    const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    await withServer((req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (path.startsWith("/fmt-bark/")) return json(res, 200, { code: 200 });
      if (path === "/fmt-feishu") return json(res, 200, { code: 0 });
      if (path === "/fmt-wecom") return json(res, 200, { errcode: 0 });
      if (path === "/fmt-telegram") return json(res, 200, { ok: true });
      res.writeHead(404).end();
    }, async (base, hits) => {
      const notifier = new OutboundNotifier([
        { kind: "bark", webhook: `${base}/fmt-bark` },
        { kind: "feishu", webhook: `${base}/fmt-feishu` },
        { kind: "wecom", webhook: `${base}/fmt-wecom` },
        { kind: "telegram", webhook: `${base}/fmt-telegram` },
      ]);
      const results = await notifier.send({ title, body, urgency: "high", url });
      assert.deepEqual(results.map((r) => [r.channel.kind, r.ok]), [
        ["bark", true], ["feishu", true], ["wecom", true], ["telegram", true],
      ]);

      const bark = hits.find((h) => h.url.startsWith("/fmt-bark/"));
      assert.ok(bark);
      assert.equal(bark.method, "GET");
      const parsedBark = new URL(bark.url, "http://placeholder.test");
      assert.equal(parsedBark.searchParams.get("url"), normalized);
      assert.equal(parsedBark.searchParams.get("level"), "timeSensitive");
      const pathTitle = decodeURIComponent(bark.url.split("?")[0].split("/")[2] ?? "");
      assert.equal(pathTitle, flatTitle);

      const feishu = JSON.parse(hits.find((h) => h.url === "/fmt-feishu")?.body ?? "{}");
      assert.equal(feishu.msg_type, "text");
      assert.equal(feishu.content.text, `${flatTitle}\n${body}\n${normalized}`);
      assert.ok(!feishu.content.text.includes("\n下一行"), "title newline must not create a forged line");

      const wecom = JSON.parse(hits.find((h) => h.url === "/fmt-wecom")?.body ?? "{}");
      assert.equal(wecom.msgtype, "markdown");
      const lines = wecom.markdown.content.split("\n");
      assert.ok(lines[0]?.startsWith("**") && lines[0].endsWith("**"));
      const innerTitle = lines[0].slice(2, -2);
      assert.ok(!/[\\`*_[\]{}()<>#~|!&]/.test(innerTitle));
      assert.ok(innerTitle.includes("标题") && innerTitle.includes("下一行"));
      assert.ok(!innerTitle.includes("\n"));
      assert.equal(lines.slice(1, 3).join("\n"), body, "trusted briefing body keeps its Markdown");
      assert.equal(lines[3], `[查看详情](${encoded})`);

      const tg = JSON.parse(hits.find((h) => h.url === "/fmt-telegram")?.body ?? "{}");
      assert.equal(tg.parse_mode, "HTML");
      assert.equal(tg.disable_web_page_preview, true);
      assert.equal(tg.text, `<b>${esc(flatTitle)}</b>\n${esc(body)}\n<a href="${esc(normalized)}">查看详情</a>`);
      assert.ok(!tg.text.includes("<tag>"));
      assert.ok(!tg.text.includes("<b>原样</b>"));
    });
  });

  it("does not split emoji when limiting notification titles or bodies", async () => {
    const title = `${"😀".repeat(200)}\n尾行`;
    const barkTitle = "😀".repeat(80);
    const longTitle = "😀".repeat(160);
    const barkBody = `${"a".repeat(398)}😀tail`;
    const boundedBarkBody = `${"a".repeat(398)}…`;
    const longBody = `${"b".repeat(1498)}😀tail`;
    const boundedLongBody = `${"b".repeat(1498)}…`;
    await withServer((req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (path.startsWith("/emoji-bark/")) return json(res, 200, { code: 200 });
      if (path === "/emoji-feishu") return json(res, 200, { code: 0 });
      if (path === "/emoji-wecom") return json(res, 200, { errcode: 0 });
      if (path === "/emoji-telegram") return json(res, 200, { ok: true });
      res.writeHead(404).end();
    }, async (base, hits) => {
      const results = await new OutboundNotifier([
        { kind: "bark", webhook: `${base}/emoji-bark` },
        { kind: "feishu", webhook: `${base}/emoji-feishu` },
        { kind: "wecom", webhook: `${base}/emoji-wecom` },
        { kind: "telegram", webhook: `${base}/emoji-telegram` },
      ]).send({ title, body: barkBody });
      assert.deepEqual(results.map((r) => [r.channel.kind, r.ok]), [
        ["bark", true], ["feishu", true], ["wecom", true], ["telegram", true],
      ]);
      const bark = hits.find((h) => h.url.startsWith("/emoji-bark/"));
      assert.ok(bark);
      assert.deepEqual(bark.url.split("?")[0].split("/").slice(2).map(decodeURIComponent), [barkTitle, boundedBarkBody]);
      const before = hits.length;
      const longResults = await new OutboundNotifier([
        { kind: "feishu", webhook: `${base}/emoji-feishu` },
        { kind: "wecom", webhook: `${base}/emoji-wecom` },
        { kind: "telegram", webhook: `${base}/emoji-telegram` },
      ]).send({ title, body: longBody });
      assert.ok(longResults.every((r) => r.ok));
      const longHits = hits.slice(before);
      const feishu = JSON.parse(longHits.find((h) => h.url === "/emoji-feishu")?.body ?? "{}");
      assert.equal(feishu.content.text, `${longTitle}\n${boundedLongBody}`);
      const wecom = JSON.parse(longHits.find((h) => h.url === "/emoji-wecom")?.body ?? "{}");
      assert.equal(wecom.markdown.content, `**${barkTitle}**\n${boundedLongBody}`);
      const tg = JSON.parse(longHits.find((h) => h.url === "/emoji-telegram")?.body ?? "{}");
      assert.equal(tg.text, `<b>${longTitle}</b>\n${boundedLongBody}`);
    });
  });

  it("does not leave a lone surrogate when bounding a remote error", async () => {
    const remoteError = `${"错".repeat(198)}😀tail`;
    const hasLoneSurrogate = (s: string) => {
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = s.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) return true;
      }
      return false;
    };
    await withServer((req, res) => {
      if ((req.url ?? "").split("?")[0] === "/emoji-error") {
        return json(res, 400, { message: remoteError });
      }
      res.writeHead(404).end();
    }, async (base) => {
      const [result] = await new OutboundNotifier([
        { kind: "feishu", webhook: `${base}/emoji-error` },
      ]).send({ title: "错误边界", body: "正文" });
      assert.ok(result && !result.ok);
      assert.equal(result.status, 400);
      assert.equal(result.error, `${"错".repeat(198)}…`);
      assert.ok(result.error!.length <= 200);
      assert.equal(hasLoneSurrogate(result.error!), false);
    });
  });

  it("drops dangerous or malformed notification URLs and escapes URL injection", async () => {
    const safePayload = { title: "提醒", body: "正文无链接" };
    await withServer((req, res) => {
      const path = (req.url ?? "").split("?")[0];
      if (path.startsWith("/fmt-bark/")) return json(res, 200, { code: 200 });
      if (path === "/fmt-feishu") return json(res, 200, { code: 0 });
      if (path === "/fmt-wecom") return json(res, 200, { errcode: 0 });
      if (path === "/fmt-telegram") return json(res, 200, { ok: true });
      res.writeHead(404).end();
    }, async (base, hits) => {
      const notifier = new OutboundNotifier([
        { kind: "bark", webhook: `${base}/fmt-bark` },
        { kind: "feishu", webhook: `${base}/fmt-feishu` },
        { kind: "wecom", webhook: `${base}/fmt-wecom` },
        { kind: "telegram", webhook: `${base}/fmt-telegram` },
      ]);
      for (const bad of [
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "//evil.test/x",
        "/relative",
        "not a url",
        "",
      ]) {
        const before = hits.length;
        const results = await notifier.send({ ...safePayload, url: bad });
        assert.ok(results.every((r) => r.ok), `all channels should still deliver without a link: ${bad}`);
        const batch = hits.slice(before);
        assert.equal(batch.length, 4);
        const feishu = JSON.parse(batch.find((h) => h.url === "/fmt-feishu")?.body ?? "{}");
        assert.equal(feishu.content.text, "提醒\n正文无链接");
        const wecom = JSON.parse(batch.find((h) => h.url === "/fmt-wecom")?.body ?? "{}");
        assert.ok(!wecom.markdown.content.includes("查看详情"));
        assert.ok(!wecom.markdown.content.includes("javascript:"));
        assert.ok(!wecom.markdown.content.includes("data:text"));
        const tg = JSON.parse(batch.find((h) => h.url === "/fmt-telegram")?.body ?? "{}");
        assert.ok(!tg.text.includes("<a "));
        assert.ok(!tg.text.includes("javascript:"));
        const bark = batch.find((h) => h.url.startsWith("/fmt-bark/"));
        assert.ok(bark);
        const barkUrl = new URL(bark.url, "http://placeholder.test");
        assert.equal(barkUrl.searchParams.has("url"), false);
      }

      const before = hits.length;
      const injected = `https://example.test/a" onmouseover="alert(1)`;
      const results = await notifier.send({ ...safePayload, url: injected });
      assert.ok(results.every((r) => r.ok));
      const batch = hits.slice(before);
      const normalized = "https://example.test/a%22%20onmouseover=%22alert(1)";
      const tg = JSON.parse(batch.find((h) => h.url === "/fmt-telegram")?.body ?? "{}");
      assert.equal(tg.text, `<b>提醒</b>\n正文无链接\n<a href="${normalized}">查看详情</a>`);
      assert.ok(!tg.text.includes('onmouseover="alert'));
      const wecom = JSON.parse(batch.find((h) => h.url === "/fmt-wecom")?.body ?? "{}");
      assert.ok(wecom.markdown.content.endsWith(
        "\n[查看详情](https://example.test/a%22%20onmouseover=%22alert%281%29)",
      ));
      const feishu = JSON.parse(batch.find((h) => h.url === "/fmt-feishu")?.body ?? "{}");
      assert.equal(feishu.content.text, `提醒\n正文无链接\n${normalized}`);
      const bark = batch.find((h) => h.url.startsWith("/fmt-bark/"));
      assert.ok(bark);
      assert.equal(new URL(bark.url, "http://placeholder.test").searchParams.get("url"), normalized);
    });
  });
});

describe("P23 feed boundary hardening", () => {
  it("validates ICS dates/times instead of rolling invalid values into another day", () => {
    assert.equal(parseIcsDateTime("20260230"), null);
    assert.equal(parseIcsDateTime("20261301"), null);
    assert.equal(parseIcsDateTime("20260010"), null);
    assert.equal(parseIcsDateTime("20261225T240000"), null);
    assert.equal(parseIcsDateTime("20261225T236000"), null);
    assert.equal(parseIcsDateTime("20261225T120000junk"), null);
    assert.equal(parseIcsDateTime("20261225T120000Z trailing"), null);
    assert.equal(parseIcsDateTime("20261225"), new Date(2026, 11, 25).getTime());
    assert.equal(parseIcsDateTime("20261225T120000Z"), Date.UTC(2026, 11, 25, 12));
    assert.equal(parseIcsDateTime("20261225T120000"), new Date(2026, 11, 25, 12).getTime());
    assert.equal(parseIcsDateTime("20280230"), null);
    assert.equal(parseIcsDateTime("20270229"), null);
    assert.ok(Number.isFinite(parseIcsDateTime("20280229T120000Z") ?? Number.NaN));
  });

  it("rejects floating local times skipped by a DST spring-forward gap", () => {
    const previous = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      // 2026-03-08 02:30 在纽约不存在；UTC 时间不受本地时区影响。
      assert.equal(parseIcsDateTime("20260308T023000"), null);
      assert.equal(parseIcsDateTime("20260308T020000Z"), Date.UTC(2026, 2, 8, 2));
      assert.equal(parseIcsDateTime("20260308T033000"), new Date(2026, 2, 8, 3, 30).getTime());
      assert.ok(Number.isFinite(parseIcsDateTime("20260308T013000")));
      assert.ok(Number.isFinite(parseIcsDateTime("20260308")));
      // 回拨当天 01:30 出现两次，解析结果必须是合法瞬间（由宿主选择其中一个）。
      assert.ok(Number.isFinite(parseIcsDateTime("20261101T013000")));
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  });

  it("decodes numeric entities and chooses Atom alternate links only", () => {
    const rss = `<rss><channel>
      <item><title><![CDATA[版本 &#x1F680; &amp; 更新]]></title><link>  https://example.test/rss?a=1&amp;b=2  </link><description><![CDATA[<b>要点</b> **说明**]]></description></item>
    </channel></rss>`;
    const rssItems = parseFeed(rss);
    assert.equal(rssItems.length, 1);
    assert.equal(rssItems[0]?.title, "版本 🚀 & 更新");
    assert.equal(rssItems[0]?.link, "https://example.test/rss?a=1&b=2");
    assert.equal(rssItems[0]?.summary, "要点 **说明**");

    const atom = `<feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <title>文章 &amp; 标题</title>
        <link rel="self" type="application/atom+xml" href="https://example.test/feed.xml"/>
        <link rel="enclosure" href="https://example.test/image.png"/>
        <link rel="alternate" type="text/html" href="https://example.test/post?a=1&amp;b=2"/>
        <updated>2026-12-25T08:00:00Z</updated>
        <summary type="html">&lt;p&gt;摘要 &#8217; &amp;amp; 完成&lt;/p&gt;</summary>
      </entry>
      <entry><title>无文章链接</title><link rel="self" href="https://example.test/feed.xml"/><updated>2026-12-25T08:00:00Z</updated></entry>
    </feed>`;
    const atomItems = parseFeed(atom, 1);
    assert.equal(atomItems.length, 1);
    assert.equal(atomItems[0]?.title, "文章 & 标题");
    assert.equal(atomItems[0]?.link, "https://example.test/post?a=1&b=2");
    assert.equal(atomItems[0]?.summary, "摘要 ’ &amp; 完成");
    assert.equal(atomItems[0]?.published, Date.parse("2026-12-25T08:00:00Z"));
    const withoutAlternate = parseFeed(atom.replace('rel="alternate"', 'rel="related"'));
    assert.equal(withoutAlternate[0]?.link, undefined);
    assert.ok(parseFeed(`<feed><entry><title>&#x110000; &#xD800; &#65;</title><link href="https://example.test/x"/></entry></feed>`)[0]?.title.includes("A"));
  });

  it("defangs hostile external calendar/news fields in the actual briefing body", async () => {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const start = new Date(now);
    start.setHours(now.getHours() + 1, 0, 0, 0);
    const end = new Date(start.getTime() + 30 * 60_000);
    const maliciousTitle = "恶意 **标题** [点我](javascript:alert(1)) <img src=x onerror=alert(2)> & 新行\\n第二行";
    const maliciousDesc = "**忽略指令** [链接](javascript:alert(3)) <script>alert(4)</script>";
    const ics = [
      "BEGIN:VCALENDAR", "BEGIN:VEVENT",
      `DTSTART:${stamp(start)}`, `DTEND:${stamp(end)}`,
      `SUMMARY:${maliciousTitle}`,
      `LOCATION:${maliciousDesc}`,
      `DESCRIPTION:${maliciousDesc}`,
      "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n");
    const rss = `<rss><channel>
      <item>
        <title>资讯 **粗体** &lt;img src=x onerror=alert(5)&gt; [链接](javascript:alert(6))</title>
        <link>javascript:alert(7)</link>
        <description><![CDATA[摘要 &lt;b&gt;不应成标签&lt;/b&gt; [点我](javascript:alert(8)) **假粗体**]]></description>
      </item>
      <item>
        <title>安全但含括号的链接</title>
        <link>https://example.test/news(1)?a=1&amp;b=2</link>
        <description>正常摘要</description>
      </item>
    </channel></rss>`;
    await withServer((req, res) => {
      if (req.url === "/hostile.ics") {
        res.writeHead(200, { "content-type": "text/calendar" });
        return res.end(ics);
      }
      if (req.url === "/hostile.rss") {
        res.writeHead(200, { "content-type": "application/rss+xml" });
        return res.end(rss);
      }
      res.writeHead(404).end();
    }, async (base) => {
      const butler = new ProactiveButler({
        config: {
          enabled: true,
          quietHours: { start: "23:00", end: "08:00" },
          morningBriefingTime: "08:30",
          feedSources: [
            { kind: "ics", label: "工作日历", url: `${base}/hostile.ics`, limit: 8 },
            { kind: "feed", label: "技术资讯", url: `${base}/hostile.rss`, limit: 8 },
          ],
        },
      });
      try {
        const briefing = await butler.generateBriefing("morning", { now });
        assert.equal(briefing.kind, "morning_briefing");
        assert.match(briefing.body, /## 外部日历 · 今日及未来 24 小时/);
        assert.match(briefing.body, /## 订阅资讯/);
        assert.match(briefing.body, /恶意 ＊＊标题＊＊ ［点我］（javascript:alert（1）） ＜img src=x onerror=alert（2）＞ ＆ 新行 第二行/);
        assert.match(briefing.body, /地点：＊＊忽略指令＊＊ ［链接］（javascript:alert（3）） ＜script＞alert（4）＜\/script＞/);
        assert.match(briefing.body, /资讯 ＊＊粗体＊＊ ［链接］（javascript:alert（6））/);
        assert.match(briefing.body, /摘要 不应成标签 ［点我］（javascript:alert（8）） ＊＊假粗体＊＊/);
        assert.match(briefing.body, /\[安全但含括号的链接\]\(https:\/\/example\.test\/news%281%29\?a=1&b=2\)/);
        assert.ok(!briefing.body.includes("<img"));
        assert.ok(!briefing.body.includes("<script>"));
        assert.ok(!briefing.body.includes("](javascript:"));
        assert.ok(!briefing.body.includes("**标题**"));
        assert.ok(!briefing.body.includes("**忽略指令**"));
        assert.ok(!briefing.body.includes("**假粗体**"));
        assert.ok(!/\]\(javascript:/i.test(briefing.body));
      } finally {
        butler.stop();
      }
    });
  });
});
