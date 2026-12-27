import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { assertSafeOutboundUrl, readLimitedText, UnsafeOutboundUrlError } from "../src/network-safety.js";
import { ProactiveButler, Router, InMemoryWorking, PersonalMemoryStore, PersonalTodoStore, ReActWorker, startServer } from "../src/index.js";
import { parseProactivePatch, sanitizeProactiveStatus, sanitizeHeartbeatNotices, ProactiveRequestError } from "../src/proactive-admin.js";
import { dispatchScheduledReminder, reminderCopy } from "../src/proactive-reminders.js";
import { saveProactiveConfigToDisk } from "../src/config.js";

describe("P23 outbound safety baseline", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("rejects unsafe schemes and credentials even in test mode", async () => {
    for (const raw of ["file:///etc/passwd", "ftp://example.com/a", "data:text/plain,x", "https://user:pw@example.com/hook", "not a url"]) {
      await expect(assertSafeOutboundUrl(raw)).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    }
    expect((await assertSafeOutboundUrl("http://127.0.0.1:1234/mock")).hostname).toBe("127.0.0.1");
  });
  it("rejects private literals and localhost outside test mode", async () => {
    vi.stubEnv("VITEST", "");
    for (const raw of ["http://localhost/a", "http://foo.localhost/a", "http://127.0.0.1/a", "http://10.1.2.3/a", "http://169.254.169.254/latest", "http://[::1]/a", "http://[::ffff:127.0.0.1]/a", "http://[::ffff:7f00:1]/a", "http://[fe80::1]/a", "http://[fc00::1]/a", "http://[64:ff9b::7f00:1]/a", "http://[64:ff9b::a00:1]/a", "http://[64:ff9b:1::1]/a", "http://[2002:7f00:1::]/a", "http://[2002:c0a8:101::1]/a", "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/a"]) {
      await expect(assertSafeOutboundUrl(raw), raw).rejects.toBeInstanceOf(UnsafeOutboundUrlError);
    }
    expect((await assertSafeOutboundUrl("https://93.184.216.34/hook")).hostname).toBe("93.184.216.34");
    expect((await assertSafeOutboundUrl("https://[2606:4700:4700::1111]/hook")).hostname).toBe("[2606:4700:4700::1111]");
  });
  it("bounds declared and streamed response bodies", async () => {
    await expect(readLimitedText(new Response("abcd"), 3)).rejects.toThrow("响应内容过大");
    expect(await readLimitedText(new Response("abc"), 3)).toBe("abc");
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode("abc")); c.enqueue(new Uint8Array([100])); }, cancel() { cancelled = true; } });
    await expect(readLimitedText(new Response(stream), 3)).rejects.toThrow("响应内容过大");
    expect(cancelled).toBe(true);
    await expect(readLimitedText({ headers: new Headers(), text: async () => "abcdef" } as unknown as Response, 4)).rejects.toThrow("响应内容过大");
  });
});

describe("P23 proactive admin security projection", () => {
  it("masks endpoint paths and drops secrets/unknown status fields", () => {
    const butler = new ProactiveButler();
    butler.configure({ feedSources: [{ url: "https://u:p@feed.example.test/private/secret?token=abc", label: "日历" }], outboundChannels: [{ kind: "bark", webhook: "https://api.day.app/device-secret/path?x=1", label: "手机" }] });
    const status = sanitizeProactiveStatus(butler);
    const json = JSON.stringify(status);
    expect(json).not.toContain("secret");
    expect(json).not.toContain("token=abc");
    expect(json).not.toContain("u:p@");
    expect(status.feedSources[0]).toMatchObject({ configured: true, maskedUrl: "https://feed.example.test", label: "日历" });
    expect(status.outboundChannels[0]).toMatchObject({ configured: true, maskedWebhook: "https://api.day.app", kind: "bark" });
    expect(status.feedSources[0].id).toMatch(/^f-\d+-[a-f0-9]{12}$/);
    expect(status.outboundChannels[0].id).toMatch(/^c-\d+-[a-f0-9]{12}$/);
    expect(sanitizeHeartbeatNotices([{ kind: "x".repeat(100), title: "t".repeat(200), body: "b".repeat(1000), at: Infinity, extra: "drop" }])).toEqual([{ kind: "x".repeat(40), title: "t".repeat(120), body: "b".repeat(500), at: 0 }]);
  });
  it("supports partial updates with omitted secrets retained, explicit replacement and deletion", () => {
    const butler = new ProactiveButler();
    butler.configure({ feedSources: [{ url: "https://old.example.test/secret-feed", kind: "ics", limit: 5 }], outboundChannels: [{ kind: "telegram", webhook: "https://api.telegram.org/botOLD/sendMessage?chat_id=1", minUrgency: "high" }] });
    const first = sanitizeProactiveStatus(butler);
    const feedId = first.feedSources[0].id;
    const channelId = first.outboundChannels[0].id;
    const patch = parseProactivePatch({ feedSources: [{ id: feedId, label: "新名字", limit: null }], outboundChannels: [{ id: channelId, label: "TG" }] }, butler);
    expect(patch).toEqual({ feedSources: [{ url: "https://old.example.test/secret-feed", kind: "ics", label: "新名字" }], outboundChannels: [{ kind: "telegram", webhook: "https://api.telegram.org/botOLD/sendMessage?chat_id=1", label: "TG", minUrgency: "high" }] });
    butler.configure(patch);
    const second = sanitizeProactiveStatus(butler);
    const replaced = parseProactivePatch({ outboundChannels: [{ id: second.outboundChannels[0].id, webhook: "https://api.telegram.org/botNEW/sendMessage?chat_id=1" }] }, butler);
    expect(replaced.outboundChannels?.[0].webhook).toContain("botNEW");
    expect(parseProactivePatch({ feedSources: [], outboundChannels: [] }, butler)).toEqual({ feedSources: [], outboundChannels: [] });
  });
  it("rejects unknown keys, masked writeback, forged ids and invalid field values", () => {
    const butler = new ProactiveButler();
    butler.configure({ outboundChannels: [{ kind: "bark", webhook: "https://api.day.app/secret" }] });
    const status = sanitizeProactiveStatus(butler);
    const bad: unknown[] = [
      null, [], {}, { action: "heartbeat" }, { enabled: "true" }, { morningBriefingTime: "25:00" }, { quietHours: { start: "23:00", end: "24:00" } },
      { quietHours: { start: "23:00", end: "08:00", x: 1 } }, { feedSources: [{ url: "javascript:alert(1)" }] }, { feedSources: [{ url: "https://example.test/a", limit: 0 }] },
      { feedSources: [{ url: "https://example.test/a", limit: 1.5 }] }, { feedSources: [{ id: "f-0-000000000000", url: "https://example.test/a" }] },
      { outboundChannels: [{ kind: "email", webhook: "https://example.test/h" }] }, { outboundChannels: [{ id: status.outboundChannels[0].id, kind: "feishu" }] },
      { outboundChannels: [{ id: status.outboundChannels[0].id, webhook: status.outboundChannels[0].maskedWebhook }] },
      { outboundChannels: [{ kind: "bark", webhook: "https://api.day.app/new", minUrgency: "low" }] }, { unknown: true },
    ];
    for (const raw of bad) expect(() => parseProactivePatch(raw, butler), JSON.stringify(raw)).toThrow(ProactiveRequestError);
    expect(status.outboundChannels[0].maskedWebhook).not.toContain("secret");
  });
  it("rejects normalized masked endpoint echoes while allowing a real same-host secret replacement", () => {
    const butler = new ProactiveButler();
    butler.configure({
      feedSources: [{ url: "https://feed.example.test/private/calendar.ics?token=secret-feed" }],
      outboundChannels: [{ kind: "bark", webhook: "https://api.day.app/secret-device-key" }],
    });
    const status = sanitizeProactiveStatus(butler);
    const feedId = status.feedSources[0].id;
    const channelId = status.outboundChannels[0].id;
    for (const url of [
      "https://feed.example.test/",
      "https://FEED.EXAMPLE.TEST:443",
      "https://feed.example.test/?",
      "https://feed.example.test/#",
    ]) {
      expect(() => parseProactivePatch({ feedSources: [{ id: feedId, url }] }, butler), url).toThrow("掩码地址");
    }
    for (const webhook of [
      "https://API.DAY.APP:443/",
      "https://api.day.app",
      "https://api.day.app/?",
    ]) {
      expect(() => parseProactivePatch({ outboundChannels: [{ id: channelId, webhook }] }, butler), webhook).toThrow("掩码地址");
    }
    expect(butler.getStatus().feedSources[0].url).toContain("secret-feed");
    expect(butler.getStatus().outboundChannels[0].webhook).toContain("secret-device-key");
    const feed = parseProactivePatch({ feedSources: [{ id: feedId, url: "https://feed.example.test/private/new.ics?token=new" }] }, butler);
    const channel = parseProactivePatch({ outboundChannels: [{ id: channelId, webhook: "https://api.day.app/new-device-key" }] }, butler);
    expect(feed.feedSources?.[0].url).toContain("new.ics");
    expect(channel.outboundChannels?.[0].webhook).toContain("new-device-key");
  });
});

describe("P23 scheduled reminder dispatch and disk persistence", () => {
  const at = (h: number) => { const d = new Date(2026, 6, 1, h, 0, 0); return d; };
  it("routes ordinary reminders high and routines normal, isolates callback failures and keeps failures non-throwing", async () => {
    expect(reminderCopy("a", true)).toEqual({ title: "⏰ 周期提醒", tag: "sched:a" });
    const seen: string[] = [];
    const butler = new ProactiveButler({ quietHours: { start: "23:00", end: "08:00" }, cooldownMs: 3_600_000 });
    const spy = vi.spyOn(butler, "dispatchExternal").mockImplementation(async (p) => { seen.push(`${p.urgency}:${p.title}`); return []; });
    expect(await dispatchScheduledReminder(butler, { id: "one", text: "喝水", routine: false, now: at(10) }, () => { throw new Error("ui failed"); })).toBe("dispatched");
    expect(seen).toEqual(["high:⏰ 定时提醒"]);
    expect(await dispatchScheduledReminder(butler, { id: "one", text: "喝水", routine: false, now: at(10) }, () => {})).toBe("dispatched");
    expect(await dispatchScheduledReminder(butler, { id: "routine", text: "站起来", routine: true, now: at(10) }, () => {})).toBe("dispatched");
    expect(await dispatchScheduledReminder(butler, { id: "routine", text: "站起来", routine: true, now: at(10) }, () => {})).toBe("cooldown");
    expect(seen).toEqual(["high:⏰ 定时提醒", "high:⏰ 定时提醒", "normal:⏰ 周期提醒"]);
    expect(await dispatchScheduledReminder(butler, { id: "night", text: "夜间", routine: false, now: at(23) }, () => { throw new Error("should not run"); })).toBe("quiet_hours");
    spy.mockRejectedValueOnce(new Error("network"));
    expect(await dispatchScheduledReminder(butler, { id: "routine", text: "外推失败", routine: true, title: "自定义", now: at(13) }, () => {})).toBe("dispatched");
    spy.mockRestore();
  }, 10_000);
  it("persists all fields with 0600 and refuses to overwrite corrupted or non-object config", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-p23-"));
    try {
      const file = path.join(dir, "config.json");
      fs.writeFileSync(file, JSON.stringify({ workspace: "/keep", unknown: { x: 1 } }));
      saveProactiveConfigToDisk({ enabled: true, quietHours: { start: "22:00", end: "07:00" }, morningBriefingTime: "08:00", eveningReviewTime: "21:00", feedSources: [{ url: "https://example.test/feed.xml", limit: 3 }], outboundChannels: [{ kind: "bark", webhook: "https://api.day.app/key", minUrgency: "high" }] }, dir);
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(saved).toMatchObject({ workspace: "/keep", unknown: { x: 1 }, proactive: { enabled: true, feedSources: [{ limit: 3 }], outboundChannels: [{ kind: "bark", minUrgency: "high" }] } });
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      fs.writeFileSync(file, "{broken");
      expect(() => saveProactiveConfigToDisk({ enabled: false }, dir)).toThrow(/无法解析/);
      expect(fs.readFileSync(file, "utf8")).toBe("{broken");
      fs.writeFileSync(file, "[]");
      expect(() => saveProactiveConfigToDisk({ enabled: false }, dir)).toThrow(/根节点/);
      expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("P23 proactive HTTP API round trip", () => {
  it("persists masked-safe settings, keeps omitted secrets, rolls back on disk failure and bounds bodies", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-p23-api-"));
    const mem = new PersonalMemoryStore(":memory:");
    const todos = new PersonalTodoStore(":memory:");
    const butler = new ProactiveButler({ todoStore: todos, memoryStore: mem });
    const llm = { complete: async () => "ok" };
    const router = new Router({ llm, longTerm: mem, memoryStore: mem, todoStore: todos, butler, working: new InMemoryWorking(), workers: [new ReActWorker("w1")] });
    const srv = await startServer({ router, port: 0, stateDir: dir });
    try {
      const post = (body: unknown) => fetch(`${srv.url}/proactive`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const secretPath = "bot-very-secret/sendMessage?chat_id=42";
      let res = await post({ enabled: true, morningBriefingTime: "07:45", outboundChannels: [{ kind: "telegram", webhook: `https://api.telegram.org/${secretPath}`, label: "TG" }], feedSources: [{ url: "https://example.test/private-feed-token.xml", kind: "ics", limit: 4 }] });
      expect(res.status).toBe(200);
      let text = await res.text();
      expect(text).not.toContain("very-secret");
      expect(text).not.toContain("private-feed-token");
      expect(text).toContain("persisted\":true");
      let status = JSON.parse(text).status;
      expect(butler.getStatus().morningBriefingTime).toBe("07:45");
      expect(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).proactive.outboundChannels[0].webhook).toContain(secretPath);
      const oldFeed = status.feedSources[0].id;
      const oldChannel = status.outboundChannels[0].id;
      res = await post({ feedSources: [{ id: oldFeed, url: "", label: "改名", limit: null }], outboundChannels: [{ id: oldChannel, webhook: "", kind: "telegram", label: "新标签" }] });
      expect(res.status).toBe(200);
      expect(butler.getStatus().outboundChannels?.[0].webhook).toContain(secretPath);
      expect(butler.getStatus().feedSources?.[0]).toMatchObject({ url: "https://example.test/private-feed-token.xml", kind: "ics", label: "改名" });
      expect(butler.getStatus().feedSources?.[0].limit).toBeUndefined();
      expect(butler.getStatus().quietHours).toEqual({ start: "23:00", end: "08:00" });
      for (const bad of ["{bad", "[]", '{"action":"unknown"}', '{"enabled":"yes"}', '{"feedSources":[{"url":"file:///etc/passwd"}]}']) {
        res = await fetch(`${srv.url}/proactive`, { method: "POST", body: bad });
        expect(res.status, bad).toBe(400);
        expect(await res.text()).not.toContain("very-secret");
      }
      res = await fetch(`${srv.url}/proactive`, { method: "POST", body: JSON.stringify({ enabled: true, label: "x".repeat(70_000) }) });
      expect(res.status).toBe(413);
      const head = '{"enabled":true,"label":"';
      const tail = '"}';
      const exact = head + "x".repeat(65_536 - Buffer.byteLength(head) - Buffer.byteLength(tail)) + tail;
      expect(Buffer.byteLength(exact)).toBe(65_536);
      res = await fetch(`${srv.url}/proactive`, { method: "POST", body: exact });
      expect(res.status).toBe(400);
      const streamed = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(`${srv.url}/proactive`, {
          method: "POST",
          headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
        }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => { body += chunk; });
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
        });
        req.on("error", reject);
        req.write("x".repeat(65_536));
        req.write("x");
        req.end();
      });
      expect(streamed).toEqual({ status: 413, body: '{"error":"请求体过大"}' });
      const intact = fs.readFileSync(path.join(dir, "config.json"), "utf8");
      const corrupted = '{"keep": broken';
      fs.writeFileSync(path.join(dir, "config.json"), corrupted);
      res = await post({ enabled: false, quietHours: { start: "21:00", end: "06:00" } });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "主动设置保存失败，旧配置未变" });
      expect(butler.getStatus()).toMatchObject({ enabled: true, quietHours: { start: "23:00", end: "08:00" } });
      expect(fs.readFileSync(path.join(dir, "config.json"), "utf8")).toBe(corrupted);
      fs.writeFileSync(path.join(dir, "config.json"), intact);
      res = await post({ enabled: false, quietHours: { start: "21:00", end: "06:00" } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ persisted: true });
      expect(butler.getStatus()).toMatchObject({ enabled: false, quietHours: { start: "21:00", end: "06:00" } });
      expect(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).proactive.enabled).toBe(false);
      res = await post({ action: "heartbeat" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, notices: [] });
      res = await fetch(`${srv.url}/proactive`);
      expect(res.status).toBe(200);
      text = await res.text();
      expect(text).not.toContain("very-secret");
      expect(text).not.toContain("private-feed-token");
    } finally {
      await srv.close();
      todos.close();
      mem.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
