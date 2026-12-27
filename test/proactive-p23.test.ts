import { describe, it } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProactiveButler } from "../src/proactive.js";
import { OutboundNotifier } from "../src/outbound-notifier.js";
import { saveProactiveConfigToDisk } from "../src/config.js";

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

const pad = (n: number) => String(n).padStart(2, "0");
function icsLocal(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function icsDate(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

describe("P23 外部订阅聚合与主动外推", () => {
  it("早报合并 ICS 今日/未来24h日程与 RSS 最新条目；手动生成不外推，定时放行后投递", async () => {
    const now = new Date();
    now.setHours(8, 30, 0, 0);
    const morningStart = new Date(now);
    morningStart.setHours(10, 0, 0, 0);
    const morningEnd = new Date(now);
    morningEnd.setHours(11, 30, 0, 0);
    const far = new Date(now.getTime() + 25 * 3600_000);
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:today-meeting",
      `DTSTART:${icsLocal(morningStart)}`,
      `DTEND:${icsLocal(morningEnd)}`,
      "SUMMARY:产品评审会",
      "LOCATION:会议室A",
      "DESCRIPTION:确认发布范围",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:today-allday",
      `DTSTART;VALUE=DATE:${icsDate(now)}`,
      "SUMMARY:团队纪念日",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:tomorrow-far",
      `DTSTART:${icsLocal(far)}`,
      "SUMMARY:超窗的远期会议",
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
    const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>技术资讯</title>
      <item><title>第一条：发布新版本</title><link>https://example.test/a</link><pubDate>Fri, 25 Dec 2026 00:00:00 GMT</pubDate><description>摘要A</description></item>
      <item><title>第二条：稳定性实践</title><link>https://example.test/b</link><pubDate>Thu, 24 Dec 2026 00:00:00 GMT</pubDate><description>摘要B</description></item>
      <item><title>第三条：不应出现</title><link>https://example.test/c</link><description>摘要C</description></item>
    </channel></rss>`;
    const webhooks: Hit[] = [];

    await withServer(
      (req, res, body) => {
        if (req.url === "/cal.ics") {
          res.writeHead(200, { "content-type": "text/calendar" });
          res.end(ics);
        } else if (req.url === "/news.rss") {
          res.writeHead(200, { "content-type": "application/rss+xml" });
          res.end(rss);
        } else if (req.url === "/broken") {
          res.writeHead(500);
          res.end("down");
        } else if (req.url === "/webhook/wecom") {
          webhooks.push({ method: req.method ?? "", url: req.url ?? "", body });
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"errcode":0}');
        } else {
          res.writeHead(404);
          res.end();
        }
      },
      async (base) => {
        const butler = new ProactiveButler({
          config: {
            enabled: true,
            quietHours: { start: "23:00", end: "08:00" },
            morningBriefingTime: "08:30",
            feedSources: [
              { url: `${base}/cal.ics`, kind: "ics", label: "工作日历" },
              { url: `${base}/news.rss`, limit: 2 },
              { url: `${base}/broken` },
              { url: `${base}/not-a-feed` },
            ],
            outboundChannels: [
              { kind: "wecom", webhook: `${base}/webhook/wecom`, minUrgency: "normal" },
            ],
          },
        });
        try {
          const briefing = await butler.generateBriefing("morning", { now });
          assert.match(briefing.body, /外部日历 · 今日及未来 24 小时/);
          assert.match(briefing.body, /产品评审会/);
          assert.match(briefing.body, /会议室A/);
          assert.match(briefing.body, /团队纪念日/);
          assert.doesNotMatch(briefing.body, /超窗的远期会议/);
          assert.match(briefing.body, /订阅资讯/);
          assert.match(briefing.body, /第一条：发布新版本/);
          assert.match(briefing.body, /第二条：稳定性实践/);
          assert.doesNotMatch(briefing.body, /第三条：不应出现/);
          // 手动生成（GET /briefing 的路径）不应产生外推副作用
          assert.equal(webhooks.length, 0);

          const notices: string[] = [];
          const tickOut = await butler.tick(new Date(now));
          assert.equal(tickOut.length, 1);
          assert.equal(tickOut[0].kind, "morning_briefing");
          assert.match(tickOut[0].body, /产品评审会/);
          await butler.flushOutbound();
          assert.equal(webhooks.length, 1);
          assert.equal(webhooks[0].method, "POST");
          const payload = JSON.parse(webhooks[0].body) as { msgtype: string; markdown: { content: string } };
          assert.equal(payload.msgtype, "markdown");
          assert.match(payload.markdown.content, /早间简报/);
          assert.match(payload.markdown.content, /产品评审会/);
          // 当日早报不重复发送
          assert.equal((await butler.tick(new Date(now))).length, 0);
          assert.equal(webhooks.length, 1);
        } finally {
          butler.stop();
        }
      },
    );
  });

  it("夜间免打扰不误推外部通道：所有 urgency 外推严格静默，白天恢复并遵守通道 minUrgency", async () => {
    const now = new Date();
    now.setHours(2, 30, 0, 0);
    await withServer(
      (req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"code":200}');
      },
      async (base, hits) => {
        const butler = new ProactiveButler({
          config: {
            enabled: true,
            quietHours: { start: "23:00", end: "08:00" },
            morningBriefingTime: "02:30",
            outboundChannels: [
              { kind: "bark", webhook: `${base}/hook/bark` },
              { kind: "telegram", webhook: `${base}/hook/tg`, minUrgency: "critical" },
            ],
          },
        });
        try {
          const notified: string[] = [];
          const out = await butler.tick(new Date(now));
          assert.equal(out.length, 0);
          assert.equal(notified.length, 0);
          assert.equal(hits.length, 0);
          assert.equal((await butler.dispatchExternal({ title: "高优但夜间", body: "x", urgency: "high" }, now)).length, 0);
          assert.equal(hits.length, 0);
          // critical 夜间也不得外推、不得排入 pending
          const critical = await butler.dispatchExternal({ title: "紧急告警", body: "立即处理", urgency: "critical" }, now);
          assert.equal(critical.length, 0);
          assert.equal(hits.length, 0);
          await butler.flushOutbound();
          assert.equal(hits.length, 0);
          // 白天 critical：两条通道均满足阈值
          const daytime = new Date(now.getTime() + 12 * 3600_000);
          const daytimeCritical = await butler.dispatchExternal({ title: "紧急告警", body: "立即处理", urgency: "critical" }, daytime);
          assert.equal(daytimeCritical.length, 2);
          assert.ok(daytimeCritical.every((r) => r.ok));
          assert.equal(hits.length, 2);
          hits.length = 0;
          // high 不满足 telegram 的 minUrgency=critical，仅 bark 收到
          hits.length = 0;
          const high = await butler.dispatchExternal({ title: "高优通知", body: "白天处理", urgency: "high" }, new Date(now.getTime() + 12 * 3600_000));
          assert.equal(high.length, 1);
          assert.equal(hits.length, 1);
          assert.match(hits[0].url, /\/hook\/bark\//);
        } finally {
          butler.stop();
        }
      },
    );
  });

  it("OutboundNotifier 四通道协议模板并发投递，单通道失败不影响其它", async () => {
    await withServer(
      (req, res, body) => {
        if (req.url?.startsWith("/fail")) {
          res.writeHead(500);
          res.end("channel down");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(req.url?.startsWith("/feishu") ? '{"code":0}' : body ? "{}" : "ok");
      },
      async (base, hits) => {
        const notifier = new OutboundNotifier([
          { kind: "bark", webhook: `${base}/bark` },
          { kind: "feishu", webhook: `${base}/feishu` },
          { kind: "telegram", webhook: `${base}/telegram` },
          { kind: "wecom", webhook: `${base}/fail` },
        ]);
        const results = await notifier.send({ title: "提醒<A&B>", body: "今天 10:00 评审", url: "https://example.test/x" });
        assert.equal(results.length, 4);
        const byKind = Object.fromEntries(results.map((r) => [r.channel.kind, r]));
        assert.equal(byKind.bark.ok, true);
        assert.equal(byKind.feishu.ok, true);
        assert.equal(byKind.telegram.ok, true);
        assert.equal(byKind.wecom.ok, false);
        const bark = hits.find((h) => h.url.startsWith("/bark/"));
        assert.ok(bark);
        assert.equal(bark.method, "GET");
        assert.match(decodeURIComponent(bark.url), /提醒<A&B>/);
        const feishu = JSON.parse(hits.find((h) => h.url === "/feishu")!.body);
        assert.equal(feishu.msg_type, "text");
        assert.match(feishu.content.text, /提醒<A&B>/);
        const tg = JSON.parse(hits.find((h) => h.url === "/telegram")!.body);
        assert.equal(tg.parse_mode, "HTML");
        assert.match(tg.text, /提醒&lt;A&amp;B&gt;/);
        assert.equal(notifier.list().length, 4);
        // normal 不满足 minUrgency=high
        const gated = new OutboundNotifier([{ kind: "bark", webhook: `${base}/bark`, minUrgency: "high" }]);
        const before = hits.length;
        assert.deepEqual(await gated.send({ title: "低优", body: "x", urgency: "normal" }), []);
        assert.equal(hits.length, before);
      },
    );
  });

  it("saveProactiveConfigToDisk 保留其它配置与已有 proactive 字段，并以 0600 落盘", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-p23-config-"));
    try {
      fs.writeFileSync(
        path.join(dir, "config.json"),
        JSON.stringify({ workspace: "/tmp/work", proactive: { cooldownMs: 1234 }, custom: true }),
      );
      const secret = "https://example.test/hook/SECRET_TOKEN_FOR_TEST";
      saveProactiveConfigToDisk(
        {
          enabled: false,
          outboundChannels: [{ kind: "telegram", webhook: secret }],
          feedSources: [{ url: "https://example.test/feed.xml", limit: 3 }],
        },
        dir,
      );
      const saved = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
      assert.equal(saved.workspace, "/tmp/work");
      assert.equal(saved.custom, true);
      assert.equal(saved.proactive.cooldownMs, 1234);
      assert.equal(saved.proactive.enabled, false);
      assert.deepEqual(saved.proactive.feedSources, [{ url: "https://example.test/feed.xml", limit: 3 }]);
      assert.equal(saved.proactive.outboundChannels[0].webhook, secret);
      assert.equal(fs.statSync(path.join(dir, "config.json")).mode & 0o777, 0o600);
      assert.equal(fs.existsSync(path.join(dir, "config.json.tmp")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
