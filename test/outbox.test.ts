import { describe, expect, it } from "vitest";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  DurableOutbox,
  OUTBOX_DEFAULT_MAX_ATTEMPTS,
  OUTBOX_DEFAULT_RETRY_DELAYS_MS,
  OUTBOX_DEFAULT_TTL_MS,
  sanitizeOutboxError,
} from "../src/outbox.js";
import {
  OutboundNotifier,
  channelKey,
  isRetryableFailure,
  type OutboundChannel,
} from "../src/outbound-notifier.js";
import { ProactiveButler, type ProactiveConfig } from "../src/proactive.js";
import { dispatchScheduledReminder } from "../src/proactive-reminders.js";
import type { PersonalTodoStore } from "../src/todos.js";

interface Hit {
  method: string;
  url: string;
  body: string;
}

async function withServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, hit: Hit, hits: Hit[]) => void,
  run: (base: string, hits: Hit[]) => Promise<void>,
): Promise<void> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const hit: Hit = {
        method: req.method ?? "",
        url: req.url ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
      };
      hits.push(hit);
      handler(req, res, hit, hits);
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

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-outbox-"));
  try {
    return await run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** 2026-06-01（周一）本地时间 10:00，避开默认 23:00–08:00 免打扰 */
const T0 = new Date(2026, 5, 1, 10, 0, 0, 0);
const CHANNEL_KEYS = ["a".repeat(16), "b".repeat(16), "c".repeat(16), "x".repeat(16)];

function proactiveConfig(channels: OutboundChannel[], extra: Partial<ProactiveConfig> = {}): ProactiveConfig {
  return {
    morningBriefingTime: false,
    eveningReviewTime: false,
    quietHours: false,
    outboundChannels: channels,
    ...extra,
  };
}

describe("DurableOutbox 单元", () => {
  it("enqueue 落盘（0600/原子写）、重载恢复、pending/delivered/dead 同键去重与 due 过滤", () => {
    return withTempDir(async (dir) => {
      const file = path.join(dir, "nested", "outbox.json");
      let now = 1_000;
      const outbox = new DurableOutbox(file, { now: () => now, retryDelaysMs: [100, 200] });
      const first = outbox.enqueue({
        dedupeKey: "k1",
        kind: "proactive",
        title: "标题",
        body: "正文",
        urgency: "high",
        targetChannels: [CHANNEL_KEYS[0]],
      });
      expect(first.duplicate).toBe(false);
      expect(first.entry).toMatchObject({
        dedupeKey: "k1",
        kind: "proactive",
        title: "标题",
        body: "正文",
        urgency: "high",
        createdAt: 1_000,
        attempts: 0,
        nextAttemptAt: 1_000,
        status: "pending",
        deliveredChannels: [],
        targetChannels: [CHANNEL_KEYS[0]],
        updatedAt: 1_000,
      });
      expect(first.entry.id).toBeTruthy();
      expect(first.entry.deliveredAt).toBeUndefined();
      expect(fs.existsSync(file)).toBe(true);
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

      // pending 去重：返回旧条目、不新建、不改写旧字段
      now = 2_000;
      const dupPending = outbox.enqueue({
        dedupeKey: "k1",
        title: "另一个标题",
        body: "另一份正文",
        targetChannels: [CHANNEL_KEYS[1]],
      });
      expect(dupPending.duplicate).toBe(true);
      expect(dupPending.entry.id).toBe(first.entry.id);
      expect(dupPending.entry.title).toBe("标题");
      expect(dupPending.entry.createdAt).toBe(1_000);
      expect(dupPending.entry.targetChannels).toEqual([CHANNEL_KEYS[0]]);
      expect(outbox.all()).toHaveLength(1);

      // 重载：新实例读取同一文件，due 只返回到期 pending
      const reloaded = new DurableOutbox(file, { now: () => now });
      expect(reloaded.get(first.entry.id)).toEqual(first.entry);
      expect(reloaded.pending()).toHaveLength(1);
      expect(reloaded.due(999)).toEqual([]);
      expect(reloaded.due(1_000).map((entry) => entry.id)).toEqual([first.entry.id]);

      // delivered 去重
      const delivered = reloaded.markAttempt(first.entry.id, {
        targetChannels: [CHANNEL_KEYS[0]],
        deliveredChannels: [CHANNEL_KEYS[0]],
        at: 1_500,
      });
      expect(delivered).toMatchObject({ status: "delivered", deliveredAt: 1_500 });
      const dupDelivered = reloaded.enqueue({ dedupeKey: "k1", title: "重复", body: "重复" });
      expect(dupDelivered.duplicate).toBe(true);
      expect(dupDelivered.entry.id).toBe(first.entry.id);
      expect(dupDelivered.entry.title).toBe("标题");
      expect(reloaded.all()).toHaveLength(1);
      expect(reloaded.due(9_999)).toEqual([]);

      // dead 去重（同键仍抑制，避免重复打扰）
      const second = reloaded.enqueue({
        dedupeKey: "k2",
        title: "永久失败",
        body: "x",
        targetChannels: [CHANNEL_KEYS[2]],
      });
      reloaded.markAttempt(second.entry.id, {
        targetChannels: [CHANNEL_KEYS[2]],
        permanentChannels: [CHANNEL_KEYS[2]],
        error: "HTTP 400",
        at: 2_000,
      });
      expect(reloaded.get(second.entry.id)?.status).toBe("dead");
      const dupDead = reloaded.enqueue({ dedupeKey: "k2", title: "永久失败", body: "x" });
      expect(dupDead.duplicate).toBe(true);
      expect(dupDead.entry.id).toBe(second.entry.id);
      expect(reloaded.all()).toHaveLength(2);

      // 默认参数符合约定
      expect(OUTBOX_DEFAULT_MAX_ATTEMPTS).toBe(5);
      expect(OUTBOX_DEFAULT_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 900_000, 1_800_000, 3_600_000]);
      // 12h：覆盖 23:00–08:00 的免打扰静默，晚间失败的 pending 不会被第二天早上的 prune 误杀
      expect(OUTBOX_DEFAULT_TTL_MS).toBe(12 * 3_600_000);
      expect(new DurableOutbox(path.join(dir, "defaults.json")).stats()).toMatchObject({
        total: 0,
        pending: 0,
        delivered: 0,
        dead: 0,
        maxEntries: 500,
      });
    });
  });

  it("markAttempt：部分成功只重试失败通道、永久失败 dead、混合失败、maxAttempts 与 TTL 耗尽", () => {
    return withTempDir(async (dir) => {
      const outbox = new DurableOutbox(path.join(dir, "outbox.json"), {
        now: () => 1_000,
        maxAttempts: 3,
        retryDelaysMs: [100, 500],
        ttlMs: 10_000,
      });
      const { entry } = outbox.enqueue({
        dedupeKey: "partial",
        title: "t",
        body: "b",
        targetChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[1]],
      });

      // 部分成功：A 已送达、B 可重试失败 → pending，保留 A，只等 B 重试
      let updated = outbox.markAttempt(entry.id, {
        targetChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[1]],
        deliveredChannels: [CHANNEL_KEYS[0]],
        retryableChannels: [CHANNEL_KEYS[1]],
        error: "HTTP 500",
        at: 1_000,
      })!;
      expect(updated).toMatchObject({
        status: "pending",
        attempts: 1,
        deliveredChannels: [CHANNEL_KEYS[0]],
        targetChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[1]],
        nextAttemptAt: 1_100,
        lastError: "HTTP 500",
        updatedAt: 1_000,
      });
      expect(updated.deliveredAt).toBeUndefined();
      expect(updated.permanentFailures).toBeUndefined();
      expect(outbox.due(1_099)).toEqual([]);
      expect(outbox.due(1_100).map((item) => item.id)).toEqual([entry.id]);

      // 重试补齐 B（累计 delivered 与 target 均可传入） → delivered，清除 lastError
      updated = outbox.markAttempt(entry.id, {
        targetChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[1]],
        deliveredChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[1]],
        retryableChannels: [],
        at: 1_100,
      })!;
      expect(updated).toMatchObject({
        status: "delivered",
        attempts: 2,
        deliveredAt: 1_100,
        updatedAt: 1_100,
        deliveredChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[1]],
      });
      expect(updated.lastError).toBeUndefined();
      expect(outbox.pending()).toEqual([]);
      expect(outbox.due(1_200)).toEqual([]);

      // 永久失败 → 直接 dead，不排重试
      const permanent = outbox.enqueue({
        dedupeKey: "permanent",
        title: "t",
        body: "b",
        targetChannels: [CHANNEL_KEYS[0]],
      }).entry;
      updated = outbox.markAttempt(permanent.id, {
        targetChannels: [CHANNEL_KEYS[0]],
        permanentChannels: [CHANNEL_KEYS[0]],
        error: "HTTP 400",
        at: 2_000,
      })!;
      expect(updated).toMatchObject({ status: "dead", attempts: 1, deliveredChannels: [], lastError: "HTTP 400" });
      expect(outbox.due(999_999).some((item) => item.id === permanent.id)).toBe(false);

      // 混合：A 成功、B 永久失败、C 可重试 → 仍 pending（永久失败不再重试）；C 补齐后剩余只有 B → dead
      const mixed = outbox.enqueue({
        dedupeKey: "mixed",
        title: "t",
        body: "b",
        targetChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[1], CHANNEL_KEYS[2]],
      }).entry;
      updated = outbox.markAttempt(mixed.id, {
        targetChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[1], CHANNEL_KEYS[2]],
        deliveredChannels: [CHANNEL_KEYS[0]],
        retryableChannels: [CHANNEL_KEYS[2]],
        permanentChannels: [CHANNEL_KEYS[1]],
        error: "b: HTTP 400; c: HTTP 503",
        at: 3_000,
      })!;
      expect(updated).toMatchObject({
        status: "pending",
        attempts: 1,
        deliveredChannels: [CHANNEL_KEYS[0]],
        permanentFailures: [CHANNEL_KEYS[1]],
        nextAttemptAt: 3_100,
      });
      updated = outbox.markAttempt(mixed.id, {
        targetChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[1], CHANNEL_KEYS[2]],
        deliveredChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[2]],
        at: 3_100,
      })!;
      expect(updated).toMatchObject({
        status: "dead",
        attempts: 2,
        deliveredChannels: [CHANNEL_KEYS[0], CHANNEL_KEYS[2]],
        permanentFailures: [CHANNEL_KEYS[1]],
      });
      expect(updated.deliveredAt).toBeUndefined();

      // maxAttempts 耗尽 → dead（不使用超过 maxAttempts 的重试）
      const retryOutbox = new DurableOutbox(path.join(dir, "retry.json"), {
        maxAttempts: 3,
        retryDelaysMs: [100, 500],
        ttlMs: 60_000,
      });
      const r = retryOutbox.enqueue({ dedupeKey: "retry", title: "t", body: "b", targetChannels: [CHANNEL_KEYS[0]] }).entry;
      let e = retryOutbox.markAttempt(r.id, { retryableChannels: [CHANNEL_KEYS[0]], error: "HTTP 500", at: 1_000 })!;
      expect(e).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: 1_100 });
      e = retryOutbox.markAttempt(r.id, { retryableChannels: [CHANNEL_KEYS[0]], error: "HTTP 500", at: 1_100 })!;
      expect(e).toMatchObject({ status: "pending", attempts: 2, nextAttemptAt: 1_600 });
      e = retryOutbox.markAttempt(r.id, { retryableChannels: [CHANNEL_KEYS[0]], error: "HTTP 503", at: 1_600 })!;
      expect(e).toMatchObject({ status: "dead", attempts: 3, lastError: "HTTP 503" });
      expect(retryOutbox.due(9_999)).toEqual([]);

      // TTL：达到 ttlMs 的 pending 在 markAttempt/prune 时 dead
      const ttlOutbox = new DurableOutbox(path.join(dir, "ttl.json"), {
        maxAttempts: 10,
        retryDelaysMs: [100],
        ttlMs: 1_000,
      });
      const t = ttlOutbox.enqueue({
        dedupeKey: "ttl",
        title: "t",
        body: "b",
        targetChannels: [CHANNEL_KEYS[0]],
        createdAt: 0,
      }).entry;
      e = ttlOutbox.markAttempt(t.id, { retryableChannels: [CHANNEL_KEYS[0]], at: 999 })!;
      expect(e.status).toBe("pending");
      e = ttlOutbox.markAttempt(t.id, { retryableChannels: [CHANNEL_KEYS[0]], at: 1_000 })!;
      expect(e).toMatchObject({ status: "dead", attempts: 2 });
      const p2 = ttlOutbox.enqueue({
        dedupeKey: "prune",
        title: "t",
        body: "b",
        targetChannels: [CHANNEL_KEYS[0]],
        createdAt: 2_000,
      }).entry;
      expect(ttlOutbox.prune(2_999)).toMatchObject({ expired: 0, removed: 0 });
      expect(ttlOutbox.get(p2.id)?.status).toBe("pending");
      expect(ttlOutbox.prune(3_000)).toMatchObject({ expired: 1 });
      expect(ttlOutbox.get(p2.id)).toMatchObject({ status: "dead", lastError: "超过 TTL 未送达" });
      expect(ttlOutbox.due(9_999)).toEqual([]);
    });
  });

  it("lastError 脱敏并截断到 200 字符，outbox 落盘不含 webhook/密钥；通道 key 为不可逆短哈希", () => {
    return withTempDir(async (dir) => {
      const file = path.join(dir, "outbox.json");
      const secret = "SECRET_BARK_TOKEN_1234567890abcdef";
      const webhook = `https://api.day.app/${secret}?token=very-secret-query`;
      const key = channelKey({ kind: "bark", webhook });
      expect(key).toMatch(/^[a-f0-9]{16}$/);
      expect(key).not.toContain(secret);
      expect(channelKey({ kind: "bark", webhook: ` ${webhook} ` })).toBe(key);
      expect(channelKey({ kind: "wecom", webhook })).not.toBe(key);

      const outbox = new DurableOutbox(file, { now: () => 1_000 });
      const { entry } = outbox.enqueue({ dedupeKey: "err", title: "提醒", body: "正文", targetChannels: [key] });
      const rawError = `失败 ${webhook} Authorization: Bearer abcdefghijklmnop token=querysecret ${"长".repeat(400)}`;
      const updated = outbox.markAttempt(entry.id, {
        targetChannels: [key],
        retryableChannels: [key],
        error: rawError,
        at: 1_000,
      })!;
      expect(updated.lastError).toBeDefined();
      expect(updated.lastError!.length).toBeLessThanOrEqual(200);
      expect(updated.lastError!.length).toBe(200);
      expect(updated.lastError!.endsWith("…")).toBe(true);
      expect(updated.lastError).not.toContain(secret);
      expect(updated.lastError).not.toContain("very-secret-query");
      expect(updated.lastError).not.toContain("querysecret");
      expect(updated.lastError).not.toContain("abcdefghijklmnop");
      expect(updated.lastError).not.toMatch(/https?:\/\//);

      // 普通错误文案不误伤
      expect(sanitizeOutboxError("HTTP 500")).toBe("HTTP 500");
      expect(sanitizeOutboxError("Bark 业务错误 400")).toBe("Bark 业务错误 400");
      expect(sanitizeOutboxError("This operation was aborted")).toBe("This operation was aborted");
      const longChinese = sanitizeOutboxError("错".repeat(500));
      expect(longChinese.length).toBe(200);
      expect(longChinese.endsWith("…")).toBe(true);

      const raw = fs.readFileSync(file, "utf8");
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain("api.day.app");
      expect(raw).not.toContain("very-secret-query");
      expect(raw).not.toContain("webhook");
      expect(raw).toContain(key);
    });
  });

  it("损坏文件安全降级：备份为 .corrupt、不抛错，之后可继续入队；部分非法条目只丢弃非法项", () => {
    return withTempDir(async (dir) => {
      const file = path.join(dir, "outbox.json");
      fs.writeFileSync(file, "{not-json");
      const outbox = new DurableOutbox(file, { now: () => 1_000 });
      expect(outbox.all()).toEqual([]);
      // 降级启动：loadWarning 非空，坏文件原样保留（下一次写入前才备份，与 event-inbox 一致）
      expect(outbox.loadWarning).toBeTruthy();
      expect(outbox.loadWarning).toMatch(/\.corrupt/);
      expect(outbox.lastBackupPath).toBeUndefined();
      expect(fs.readFileSync(file, "utf8")).toBe("{not-json");
      expect(fs.existsSync(`${file}.corrupt`)).toBe(false);
      const { entry } = outbox.enqueue({ dedupeKey: "after-corrupt", title: "t", body: "b" });
      expect(outbox.lastBackupPath).toBe(`${file}.corrupt`);
      expect(fs.existsSync(`${file}.corrupt`)).toBe(true);
      expect(fs.readFileSync(`${file}.corrupt`, "utf8")).toBe("{not-json");
      expect(new DurableOutbox(file).get(entry.id)?.dedupeKey).toBe("after-corrupt");
      expect(new DurableOutbox(file).loadWarning).toBeUndefined();

      const file2 = path.join(dir, "outbox2.json");
      fs.writeFileSync(file2, JSON.stringify({ entries: "nope" }));
      const broken = new DurableOutbox(file2, { now: () => 2_000 });
      expect(broken.all()).toEqual([]);
      expect(broken.loadWarning).toBeTruthy();
      broken.enqueue({ dedupeKey: "after-structure-corrupt", title: "t", body: "b" });
      expect(fs.existsSync(`${file2}.corrupt`)).toBe(true);
      expect(fs.readFileSync(`${file2}.corrupt`, "utf8")).toBe(JSON.stringify({ entries: "nope" }));
      expect(broken.lastBackupPath).toBe(`${file2}.corrupt`);

      // 已有 .corrupt 备份时不覆盖旧备份：加时间戳后缀
      const file4 = path.join(dir, "outbox4.json");
      fs.writeFileSync(`${file4}.corrupt`, "older-backup");
      fs.writeFileSync(file4, "still-broken");
      const fourth = new DurableOutbox(file4, { now: () => 5_000 });
      expect(fourth.loadWarning).toBeTruthy();
      fourth.enqueue({ dedupeKey: "after-second-corrupt", title: "t", body: "b" });
      expect(fs.readFileSync(`${file4}.corrupt`, "utf8")).toBe("older-backup");
      expect(fourth.lastBackupPath).toBe(`${file4}.corrupt.5000`);
      expect(fs.readFileSync(`${file4}.corrupt.5000`, "utf8")).toBe("still-broken");

      const file3 = path.join(dir, "outbox3.json");
      fs.writeFileSync(
        file3,
        JSON.stringify({
          version: 1,
          entries: [
            { id: "ok", dedupeKey: "k", status: "pending", createdAt: 10, title: "t", body: "b" },
            { bad: true },
          ],
        }),
      );
      const partial = new DurableOutbox(file3);
      expect(partial.all().map((item) => item.id)).toEqual(["ok"]);
      expect(fs.existsSync(`${file3}.corrupt`)).toBe(false);
      expect(partial.loadWarning).toBeUndefined();
    });
  });

  it("maxEntries 超限时先清理最老终态、不静默丢 pending；TTL 后 prune 清理超量终态", () => {
    return withTempDir(async (dir) => {
      const file = path.join(dir, "outbox.json");
      let now = 1_000;
      const outbox = new DurableOutbox(file, { now: () => now, maxEntries: 3, retryDelaysMs: [10_000] });
      const a = outbox.enqueue({ dedupeKey: "a", title: "a", body: "a", targetChannels: [CHANNEL_KEYS[0]], createdAt: 1_000 }).entry;
      now = 1_100;
      outbox.markAttempt(a.id, { deliveredChannels: [CHANNEL_KEYS[0]], at: 1_100 });
      const b = outbox.enqueue({ dedupeKey: "b", title: "b", body: "b", targetChannels: [CHANNEL_KEYS[0]], createdAt: 2_000 }).entry;
      now = 2_100;
      outbox.markAttempt(b.id, { permanentChannels: [CHANNEL_KEYS[0]], error: "HTTP 400", at: 2_100 });
      const c = outbox.enqueue({ dedupeKey: "c", title: "c", body: "c", createdAt: 3_000 }).entry;
      const d = outbox.enqueue({ dedupeKey: "d", title: "d", body: "d", createdAt: 4_000 }).entry;
      // 加入 d 后超限：淘汰最老终态 a（delivered），b/c/d 保留
      expect(outbox.all().map((item) => item.dedupeKey)).toEqual(["b", "c", "d"]);
      expect(outbox.pending().map((item) => item.id)).toEqual([c.id, d.id]);
      // 加入 e：只剩终态 b 可淘汰；c/d/e 三个 pending 全部保留
      const e = outbox.enqueue({ dedupeKey: "e", title: "e", body: "e", createdAt: 5_000 }).entry;
      expect(outbox.all().map((item) => item.dedupeKey)).toEqual(["c", "d", "e"]);
      // 全为 pending 时允许暂时超过 maxEntries，绝不静默丢 pending
      const f = outbox.enqueue({ dedupeKey: "f", title: "f", body: "f", createdAt: 6_000 }).entry;
      expect(outbox.all().map((item) => item.dedupeKey)).toEqual(["c", "d", "e", "f"]);
      expect(outbox.stats()).toMatchObject({ total: 4, pending: 4, delivered: 0, dead: 0, maxEntries: 3 });
      // TTL 全部过期后 prune 标 dead 并清理超量终态（最老 c 被清，保留最新三个）
      const pruned = outbox.prune(6_000 + OUTBOX_DEFAULT_TTL_MS);
      expect(pruned).toMatchObject({ expired: 4, removed: 1 });
      expect(outbox.all().map((item) => item.dedupeKey)).toEqual(["d", "e", "f"]);
      expect(outbox.pending()).toEqual([]);
      expect(outbox.get(c.id)).toBeUndefined();
      expect([d.id, e.id, f.id].every((id) => outbox.get(id) !== undefined)).toBe(true);
    });
  });

  it("isRetryableFailure 分类：无 status/408/429/5xx 可重试，其它 4xx 与 200 业务错误永久失败", () => {
    expect(isRetryableFailure({ ok: false })).toBe(true);
    expect(isRetryableFailure({ ok: false, status: 408 })).toBe(true);
    expect(isRetryableFailure({ ok: false, status: 429 })).toBe(true);
    expect(isRetryableFailure({ ok: false, status: 500 })).toBe(true);
    expect(isRetryableFailure({ ok: false, status: 503 })).toBe(true);
    expect(isRetryableFailure({ ok: false, status: 400 })).toBe(false);
    expect(isRetryableFailure({ ok: false, status: 401 })).toBe(false);
    expect(isRetryableFailure({ ok: false, status: 404 })).toBe(false);
    expect(isRetryableFailure({ ok: false, status: 200 })).toBe(false);
    expect(isRetryableFailure({ ok: true, status: 200 })).toBe(false);
    // 未注入 outbox 时 send 仍按 urgency 过滤；sendTo 只发指定子集
    const notifier = new OutboundNotifier([
      { kind: "bark", webhook: "https://example.test/a" },
      { kind: "telegram", webhook: "https://example.test/b", minUrgency: "critical" },
    ]);
    expect(notifier.channelsFor({ title: "t", body: "b", urgency: "normal" })).toHaveLength(1);
    expect(notifier.channelsFor({ title: "t", body: "b", urgency: "critical" })).toHaveLength(2);
  });
});

describe("ProactiveButler + DurableOutbox 集成（回环假服务）", () => {
  it("首次 500 失败保留 pending（attempts=1），退避到期后补发成功且只发送一次；已 delivered 不重发", async () => {
    await withTempDir(async (dir) => {
      const secret = "SECRET_BARK_TOKEN_abcdef123456";
      await withServer(
        (req, res, _hit, hits) => {
          if ((req.url ?? "").startsWith(`/hook/${secret}`)) {
            if (hits.length === 1) json(res, 500, { code: 500, message: "bark down" });
            else json(res, 200, { code: 200 });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          const webhook = `${base}/hook/${secret}`;
          const key = channelKey({ kind: "bark", webhook });
          const outbox = new DurableOutbox(path.join(dir, "outbox.json"), {
            retryDelaysMs: [1_000, 5_000],
            ttlMs: 60 * 60_000,
          });
          const butler = new ProactiveButler({
            outbox,
            config: proactiveConfig([{ kind: "bark", webhook }]),
          });
          try {
            const payload = { title: "提醒", body: "正文", urgency: "normal" as const, dedupeKey: "test:retry" };
            const first = await butler.dispatchExternal(payload, T0);
            expect(first).toHaveLength(1);
            expect(first[0]).toMatchObject({ ok: false, status: 500 });
            expect(hits).toHaveLength(1);
            let entry = outbox.all()[0];
            expect(entry).toMatchObject({
              dedupeKey: "test:retry",
              kind: "proactive",
              title: "提醒",
              body: "正文",
              urgency: "normal",
              status: "pending",
              attempts: 1,
              deliveredChannels: [],
              targetChannels: [key],
              nextAttemptAt: T0.getTime() + 1_000,
              lastError: "bark down",
            });
            expect(entry.lastError).not.toContain(secret);

            // 未到期不重试；同 dedupeKey 的 dispatchExternal 在退避窗口内也不绕过退避
            expect(await butler.dispatchOutbox(new Date(T0.getTime() + 999))).toEqual([]);
            expect(await butler.dispatchExternal(payload, new Date(T0.getTime() + 999))).toEqual([]);
            expect(hits).toHaveLength(1);

            // 到期后由 dispatcher 补发成功
            const retryResults = await butler.dispatchOutbox(new Date(T0.getTime() + 1_000));
            expect(retryResults).toHaveLength(1);
            expect(retryResults[0]).toMatchObject({ ok: true, status: 200 });
            expect(hits).toHaveLength(2);
            entry = outbox.get(entry.id)!;
            expect(entry).toMatchObject({
              status: "delivered",
              attempts: 2,
              deliveredAt: T0.getTime() + 1_000,
              deliveredChannels: [key],
            });
            expect(entry.lastError).toBeUndefined();

            // 已 delivered：dispatcher 与同 dedupeKey 的 dispatchExternal 均不再重发
            expect(await butler.dispatchOutbox(new Date(T0.getTime() + 60_000))).toEqual([]);
            expect(await butler.dispatchExternal(payload, new Date(T0.getTime() + 60_000))).toEqual([]);
            expect(hits).toHaveLength(2);

            // 落盘文本不含 webhook URL/密钥/通道字段名
            const raw = fs.readFileSync(path.join(dir, "outbox.json"), "utf8");
            for (const needle of [secret, base, "127.0.0.1", "webhook", "/hook/"]) {
              expect(raw, needle).not.toContain(needle);
            }
            expect(raw).toContain(key);
          } finally {
            butler.stop();
          }
        },
      );
    });
  });

  it("400 与 HTTP 200 业务错误直接 dead 不重试；429/500 按递增退避重试；超过 maxAttempts 后 dead", async () => {
    await withTempDir(async (dir) => {
      await withServer(
        (req, res) => {
          const pathname = (req.url ?? "").split("?")[0];
          if (pathname.startsWith("/bad400/")) {
            json(res, 400, { code: 400, message: "bad request" });
            return;
          }
          if (pathname === "/biz/wecom") {
            json(res, 200, { errcode: 19001, errmsg: "business rejected" });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          const bark = { kind: "bark" as const, webhook: `${base}/bad400/SECRET_BARK` };
          const wecom = { kind: "wecom" as const, webhook: `${base}/biz/wecom` };
          const outbox = new DurableOutbox(path.join(dir, "outbox.json"), { retryDelaysMs: [1_000] });
          const butler = new ProactiveButler({ outbox, config: proactiveConfig([bark, wecom]) });
          try {
            const results = await butler.dispatchExternal(
              { title: "永久失败", body: "内容", urgency: "normal", dedupeKey: "test:permanent" },
              T0,
            );
            expect(results).toHaveLength(2);
            expect(results.map((r) => [r.channel.kind, r.ok, r.status])).toEqual([
              ["bark", false, 400],
              ["wecom", false, 200],
            ]);
            expect(hits).toHaveLength(2);
            const entry = outbox.all()[0];
            expect(entry).toMatchObject({ status: "dead", attempts: 1 });
            expect(entry.permanentFailures).toEqual(
              expect.arrayContaining([channelKey(bark), channelKey(wecom)]),
            );
            expect(entry.lastError).toContain("bad request");
            expect(entry.lastError).toContain("business rejected");
            // 退避到期后也不重试；同 dedupeKey 再触发被抑制
            expect(await butler.dispatchOutbox(new Date(T0.getTime() + 10_000))).toEqual([]);
            expect(
              await butler.dispatchExternal(
                { title: "永久失败", body: "内容", urgency: "normal", dedupeKey: "test:permanent" },
                new Date(T0.getTime() + 10_000),
              ),
            ).toEqual([]);
            expect(hits).toHaveLength(2);
          } finally {
            butler.stop();
          }
        },
      );

      // 429 → 500 → 200：按退避 [1000, 5000] 重试
      await withServer(
        (req, res, _hit, hits) => {
          if ((req.url ?? "").startsWith("/hook/")) {
            if (hits.length === 1) json(res, 429, { code: 429, message: "rate limited" });
            else if (hits.length === 2) json(res, 500, { code: 500, message: "server error" });
            else json(res, 200, { code: 200 });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          const outbox = new DurableOutbox(path.join(dir, "outbox-backoff.json"), {
            retryDelaysMs: [1_000, 5_000],
            maxAttempts: 5,
            ttlMs: 60 * 60_000,
          });
          const butler = new ProactiveButler({
            outbox,
            config: proactiveConfig([{ kind: "bark", webhook: `${base}/hook/SECRET_RETRY` }]),
          });
          try {
            const t0 = T0.getTime();
            let results = await butler.dispatchExternal(
              { title: "退避", body: "x", urgency: "normal", dedupeKey: "test:backoff" },
              new Date(t0),
            );
            expect(results[0]).toMatchObject({ ok: false, status: 429 });
            expect(outbox.all()[0]).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: t0 + 1_000 });

            results = await butler.dispatchOutbox(new Date(t0 + 1_000));
            expect(results[0]).toMatchObject({ ok: false, status: 500 });
            expect(outbox.all()[0]).toMatchObject({ status: "pending", attempts: 2, nextAttemptAt: t0 + 1_000 + 5_000 });

            expect(await butler.dispatchOutbox(new Date(t0 + 5_999))).toEqual([]);
            expect(hits).toHaveLength(2);

            results = await butler.dispatchOutbox(new Date(t0 + 6_000));
            expect(results[0]).toMatchObject({ ok: true, status: 200 });
            expect(outbox.all()[0]).toMatchObject({ status: "delivered", attempts: 3, deliveredAt: t0 + 6_000 });
            expect(hits).toHaveLength(3);
          } finally {
            butler.stop();
          }
        },
      );

      // 一直 500：达到 maxAttempts 后 dead
      await withServer(
        (req, res) => {
          if ((req.url ?? "").startsWith("/hook/")) {
            json(res, 500, { code: 500, message: "still down" });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          const outbox = new DurableOutbox(path.join(dir, "outbox-dead.json"), {
            retryDelaysMs: [1_000, 2_000],
            maxAttempts: 3,
            ttlMs: 60 * 60_000,
          });
          const butler = new ProactiveButler({
            outbox,
            config: proactiveConfig([{ kind: "bark", webhook: `${base}/hook/SECRET_DEAD` }]),
          });
          try {
            const t0 = T0.getTime();
            await butler.dispatchExternal(
              { title: "耗尽", body: "x", urgency: "normal", dedupeKey: "test:exhaust" },
              new Date(t0),
            );
            await butler.dispatchOutbox(new Date(t0 + 1_000));
            let entry = outbox.all()[0];
            expect(entry).toMatchObject({ status: "pending", attempts: 2, nextAttemptAt: t0 + 3_000 });
            const third = await butler.dispatchOutbox(new Date(t0 + 3_000));
            expect(third).toHaveLength(1);
            entry = outbox.all()[0];
            expect(entry).toMatchObject({ status: "dead", attempts: 3, lastError: "still down" });
            expect(await butler.dispatchOutbox(new Date(t0 + 60_000))).toEqual([]);
            expect(hits).toHaveLength(3);
          } finally {
            butler.stop();
          }
        },
      );
    });
  });

  it("双通道：A 成功、B 失败 → 重试只请求 B（A 命中 1 次、B 命中 2 次）", async () => {
    await withTempDir(async (dir) => {
      let hitsB = 0;
      await withServer(
        (req, res) => {
          const pathname = (req.url ?? "").split("?")[0];
          if (pathname.startsWith("/a/SECRET_A")) {
            json(res, 200, { code: 200 });
            return;
          }
          if (pathname === "/b/SECRET_B") {
            hitsB += 1;
            if (hitsB === 1) json(res, 500, { errcode: 500, errmsg: "wecom down" });
            else json(res, 200, { errcode: 0 });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          const a: OutboundChannel = { kind: "bark", webhook: `${base}/a/SECRET_A` };
          const b: OutboundChannel = { kind: "wecom", webhook: `${base}/b/SECRET_B` };
          const keyA = channelKey(a);
          const keyB = channelKey(b);
          const outbox = new DurableOutbox(path.join(dir, "outbox.json"), {
            retryDelaysMs: [1_000],
            ttlMs: 60 * 60_000,
          });
          const butler = new ProactiveButler({ outbox, config: proactiveConfig([a, b]) });
          try {
            const t0 = T0.getTime();
            const first = await butler.dispatchExternal(
              { title: "双通道", body: "内容", urgency: "normal", dedupeKey: "test:dual" },
              T0,
            );
            expect(first).toHaveLength(2);
            expect(first.map((r) => [r.channel.kind, r.ok])).toEqual([
              ["bark", true],
              ["wecom", false],
            ]);
            const entry = outbox.all()[0];
            expect(entry).toMatchObject({
              status: "pending",
              attempts: 1,
              deliveredChannels: [keyA],
              targetChannels: [keyA, keyB],
              nextAttemptAt: t0 + 1_000,
              lastError: "wecom down",
            });
            expect(hits.filter((h) => h.url.startsWith("/a/"))).toHaveLength(1);
            expect(hits.filter((h) => h.url === "/b/SECRET_B")).toHaveLength(1);

            const retry = await butler.dispatchOutbox(new Date(t0 + 1_000));
            expect(retry).toHaveLength(1);
            expect(retry[0]).toMatchObject({ ok: true, status: 200 });
            expect(retry[0]?.channel.kind).toBe("wecom");
            expect(hits.filter((h) => h.url.startsWith("/a/"))).toHaveLength(1);
            expect(hits.filter((h) => h.url === "/b/SECRET_B")).toHaveLength(2);
            expect(hits).toHaveLength(3);
            expect(outbox.all()[0]).toMatchObject({
              status: "delivered",
              attempts: 2,
              deliveredChannels: [keyA, keyB],
            });
            const raw = fs.readFileSync(path.join(dir, "outbox.json"), "utf8");
            for (const needle of ["SECRET_A", "SECRET_B", "/a/", "/b/", base, "webhook"]) {
              expect(raw, needle).not.toContain(needle);
            }
          } finally {
            butler.stop();
          }
        },
      );
    });
  });

  it("重启恢复：同一 outbox 文件新建 butler 后补发 pending、不重发 delivered；早报按 dayKey 跨重启去重", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "outbox.json");
      let failRetry = true;
      await withServer(
        (req, res, hit) => {
          const decoded = decodeURIComponent(hit.url);
          if (decoded.includes("重启后补发")) {
            if (failRetry) json(res, 500, { code: 500, message: "temporary" });
            else json(res, 200, { code: 200 });
            return;
          }
          if (decoded.includes("重启前已送达") || decoded.includes("早间简报")) {
            json(res, 200, { code: 200 });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          const webhook = `${base}/hook/SECRET_RESTART`;
          const config = proactiveConfig([{ kind: "bark", webhook }], {
            morningBriefingTime: "08:30",
            quietHours: { start: "23:00", end: "08:00" },
          });
          // 进程 1：先成功送达一条，再制造一条 500 pending
          const outbox1 = new DurableOutbox(file, { retryDelaysMs: [1_000], ttlMs: 60 * 60_000 });
          const butler1 = new ProactiveButler({ outbox: outbox1, config });
          try {
            const ok = await butler1.dispatchExternal(
              { title: "重启前已送达", body: "x", urgency: "normal", dedupeKey: "test:delivered-before-restart" },
              T0,
            );
            expect(ok[0]?.ok).toBe(true);
            const failed = await butler1.dispatchExternal(
              { title: "重启后补发", body: "y", urgency: "normal", dedupeKey: "test:pending-across-restart" },
              T0,
            );
            expect(failed[0]).toMatchObject({ ok: false, status: 500 });
            expect(outbox1.stats()).toMatchObject({ total: 2, pending: 1, delivered: 1 });
            expect(hits).toHaveLength(2);
          } finally {
            butler1.stop();
          }

          // 进程 2：同一文件新建 outbox + butler；服务端恢复，只补发 pending
          failRetry = false;
          const outbox2 = new DurableOutbox(file, { retryDelaysMs: [1_000], ttlMs: 60 * 60_000 });
          const butler2 = new ProactiveButler({ outbox: outbox2, config });
          try {
            const results = await butler2.dispatchOutbox(new Date(T0.getTime() + 1_000));
            expect(results).toHaveLength(1);
            expect(results[0]?.channel.kind).toBe("bark");
            expect(hits).toHaveLength(3);
            expect(decodeURIComponent(hits[2].url)).toContain("重启后补发");
            expect(outbox2.stats()).toMatchObject({ total: 2, pending: 0, delivered: 2 });
            // 已 delivered 的旧条目不会因重启被重发
            expect(await butler2.dispatchOutbox(new Date(T0.getTime() + 60_000))).toEqual([]);
            expect(
              await butler2.dispatchExternal(
                { title: "重启前已送达", body: "x", urgency: "normal", dedupeKey: "test:delivered-before-restart" },
                new Date(T0.getTime() + 60_000),
              ),
            ).toEqual([]);
            expect(hits).toHaveLength(3);
          } finally {
            butler2.stop();
          }

          // 早报：第一次 tick 正常送达并记录 briefing:morning:<dayKey>
          const morning = new Date(2026, 5, 2, 8, 30, 0, 0);
          const outbox3 = new DurableOutbox(file, { retryDelaysMs: [1_000], ttlMs: 60 * 60_000 });
          const butler3 = new ProactiveButler({ outbox: outbox3, config });
          try {
            const notices = await butler3.tick(morning);
            expect(notices).toHaveLength(1);
            expect(notices[0].kind).toBe("morning_briefing");
            expect(hits).toHaveLength(4);
            expect(outbox3.findByDedupeKey("briefing:morning:2026-06-02")?.status).toBe("delivered");
          } finally {
            butler3.stop();
          }
          // 重启后同一早晨再次生成（本地通知照常）但外推被持久化 dedupeKey 抑制
          const outbox4 = new DurableOutbox(file, { retryDelaysMs: [1_000], ttlMs: 60 * 60_000 });
          const butler4 = new ProactiveButler({ outbox: outbox4, config });
          try {
            const notices = await butler4.tick(morning);
            expect(notices).toHaveLength(1);
            expect(hits).toHaveLength(4);
            expect(outbox4.findByDedupeKey("briefing:morning:2026-06-02")?.status).toBe("delivered");
          } finally {
            butler4.stop();
          }
        },
      );
    });
  });

  it("quiet hours：pending 不发送且保留，静默结束后可发送；静默期间新外推不入队", async () => {
    await withTempDir(async (dir) => {
      let fail = true;
      await withServer(
        (req, res) => {
          if ((req.url ?? "").startsWith("/hook/")) {
            if (fail) json(res, 500, { code: 500, message: "down" });
            else json(res, 200, { code: 200 });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          const outbox = new DurableOutbox(path.join(dir, "outbox.json"), {
            retryDelaysMs: [1_000],
            ttlMs: 12 * 60 * 60_000,
          });
          // 自定义静默 12:00–13:00，保证失败→静默→静默结束都在 TTL 内
          const butler = new ProactiveButler({
            outbox,
            config: proactiveConfig([{ kind: "bark", webhook: `${base}/hook/SECRET_QUIET` }], {
              quietHours: { start: "12:00", end: "13:00" },
            }),
          });
          try {
            const t0 = new Date(2026, 5, 1, 11, 30, 0, 0);
            const failed = await butler.dispatchExternal(
              { title: "静默重试", body: "x", urgency: "normal", dedupeKey: "test:quiet" },
              t0,
            );
            expect(failed[0]).toMatchObject({ ok: false, status: 500 });
            expect(outbox.pending()).toHaveLength(1);
            expect(hits).toHaveLength(1);
            fail = false;

            // 静默时段：到期也不发送、不消费，attempts/nextAttemptAt 原样保留
            const quietNow = new Date(2026, 5, 1, 12, 30, 0, 0);
            expect(await butler.dispatchOutbox(quietNow)).toEqual([]);
            expect(hits).toHaveLength(1);
            expect(outbox.pending()[0]).toMatchObject({
              status: "pending",
              attempts: 1,
              nextAttemptAt: t0.getTime() + 1_000,
            });
            // 静默时段内新外推（含 critical）不入队、不发送
            expect(
              await butler.dispatchExternal(
                { title: "静默新消息", body: "y", urgency: "critical", dedupeKey: "test:quiet-new" },
                quietNow,
              ),
            ).toEqual([]);
            expect(outbox.all()).toHaveLength(1);
            expect(hits).toHaveLength(1);

            // 静默结束后补发并 delivered
            const afterQuiet = new Date(2026, 5, 1, 13, 0, 0, 0);
            const results = await butler.dispatchOutbox(afterQuiet);
            expect(results).toHaveLength(1);
            expect(results[0]).toMatchObject({ ok: true, status: 200 });
            expect(hits).toHaveLength(2);
            expect(outbox.pending()).toEqual([]);
            expect(outbox.all()[0]).toMatchObject({
              status: "delivered",
              attempts: 2,
              deliveredAt: afterQuiet.getTime(),
            });
          } finally {
            butler.stop();
          }
        },
      );
    });
  });

  it("TTL 过期的 pending 由 dispatcher prune 标 dead，不再发送", async () => {
    await withTempDir(async (dir) => {
      await withServer(
        (req, res) => {
          if ((req.url ?? "").startsWith("/hook/")) {
            json(res, 500, { code: 500, message: "down" });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          const outbox = new DurableOutbox(path.join(dir, "outbox.json"), {
            retryDelaysMs: [60_000],
            ttlMs: 5_000,
            maxAttempts: 10,
          });
          const butler = new ProactiveButler({
            outbox,
            config: proactiveConfig([{ kind: "bark", webhook: `${base}/hook/SECRET_TTL` }]),
          });
          try {
            const t0 = T0.getTime();
            await butler.dispatchExternal(
              { title: "过期", body: "x", urgency: "normal", dedupeKey: "test:ttl" },
              new Date(t0),
            );
            expect(outbox.pending()).toHaveLength(1);
            expect(hits).toHaveLength(1);
            expect(await butler.dispatchOutbox(new Date(t0 + 5_000))).toEqual([]);
            expect(hits).toHaveLength(1);
            expect(outbox.all()[0]).toMatchObject({ status: "dead", attempts: 1 });
          } finally {
            butler.stop();
          }
        },
      );
    });
  });

  it("失败错误摘要即使远端回显 webhook/凭据也不得泄露到 outbox 文件", async () => {
    await withTempDir(async (dir) => {
      const secret = "SECRET_HOOK_TOKEN_abcdef123456";
      let baseRef = "";
      await withServer(
        (req, res, hit) => {
          if ((req.url ?? "").startsWith(`/hook/${secret}`)) {
            json(res, 500, {
              code: 500,
              message: `upstream failed for ${baseRef}${hit.url} token=REMOTE_TOKEN_SECRET_abcdef`,
            });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          baseRef = base;
          const webhook = `${base}/hook/${secret}`;
          const outbox = new DurableOutbox(path.join(dir, "outbox.json"), { retryDelaysMs: [60_000] });
          const butler = new ProactiveButler({
            outbox,
            config: proactiveConfig([{ kind: "bark", webhook }]),
          });
          try {
            const results = await butler.dispatchExternal(
              { title: "脱敏", body: "正文", urgency: "normal", dedupeKey: "test:leak" },
              T0,
            );
            expect(results[0]).toMatchObject({ ok: false, status: 500 });
            expect(hits).toHaveLength(1);
            const entry = outbox.all()[0];
            expect(entry.lastError).toBeTruthy();
            expect(entry.lastError!.length).toBeLessThanOrEqual(200);
            const raw = fs.readFileSync(path.join(dir, "outbox.json"), "utf8");
            for (const needle of [secret, base, "127.0.0.1", "REMOTE_TOKEN_SECRET", "/hook/"]) {
              expect(raw, needle).not.toContain(needle);
              expect(entry.lastError, needle).not.toContain(needle);
            }
            // 错误摘要可保留脱敏标记 [webhook]，但不得出现 webhook 字段或原始地址/密钥
            expect(raw).not.toMatch(/"webhook"\s*:/);
            expect(raw).not.toContain(base);
          } finally {
            butler.stop();
          }
        },
      );
    });
  });

  it("未配置 outbox 时行为不变；提醒/目标心跳携带稳定 dedupeKey", async () => {
    await withTempDir(async (dir) => {
      await withServer(
        (req, res) => {
          if ((req.url ?? "").startsWith("/hook/")) {
            json(res, 200, { code: 200 });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          // 未注入 outbox：dedupeKey 被忽略，两次相同内容仍即时发送（现有行为不变）
          const legacy = new ProactiveButler({
            config: proactiveConfig([{ kind: "bark", webhook: `${base}/hook/SECRET_LEGACY` }], {
              quietHours: { start: "23:00", end: "08:00" },
            }),
          });
          try {
            const payload = { title: "旧行为", body: "x", urgency: "normal" as const, dedupeKey: "same-key" };
            expect(await legacy.dispatchExternal(payload, T0)).toHaveLength(1);
            expect(await legacy.dispatchExternal(payload, T0)).toHaveLength(1);
            expect(hits).toHaveLength(2);
            expect(
              await legacy.dispatchExternal(
                { title: "夜间", body: "x", urgency: "critical", dedupeKey: "night" },
                new Date(2026, 5, 1, 23, 30, 0, 0),
              ),
            ).toEqual([]);
            expect(await legacy.dispatchOutbox(T0)).toEqual([]);
          } finally {
            legacy.stop();
          }

          // 注入 outbox：提醒默认 dedupeKey=sched:<id>:<nowMs>，同刻重复触发不重复外推
          const outbox = new DurableOutbox(path.join(dir, "outbox.json"), { retryDelaysMs: [1_000] });
          const config = proactiveConfig(
            [{ kind: "bark", webhook: `${base}/hook/SECRET_SCHED` }],
            { quietHours: { start: "23:00", end: "08:00" }, cooldownMs: 60_000 },
          );
          const butler = new ProactiveButler({ outbox, config });
          try {
            const at10 = new Date(2026, 5, 1, 10, 0, 0, 0);
            const before = hits.length;
            expect(
              await dispatchScheduledReminder(butler, { id: "rm-1", text: "喝水", routine: false, now: at10 }, () => {}),
            ).toBe("dispatched");
            expect(hits.length).toBe(before + 1);
            expect(outbox.findByDedupeKey(`sched:rm-1:${at10.getTime()}`)).toMatchObject({
              status: "delivered",
              kind: "proactive",
            });
            // 同 id 同时刻再次触发（重复投递/重启）：outbox 去重，不再请求
            expect(
              await dispatchScheduledReminder(butler, { id: "rm-1", text: "喝水", routine: false, now: at10 }, () => {}),
            ).toBe("dispatched");
            expect(hits.length).toBe(before + 1);

            // 显式 dedupeKey 覆盖默认值（供 serve/cli 传 rm.at）
            const at11 = new Date(2026, 5, 1, 11, 0, 0, 0);
            expect(
              await dispatchScheduledReminder(
                butler,
                { id: "rm-2", text: "站起来", routine: true, dedupeKey: "sched:rm-2:stable-trigger", now: at11 },
                () => {},
              ),
            ).toBe("dispatched");
            expect(outbox.findByDedupeKey("sched:rm-2:stable-trigger")?.status).toBe("delivered");
            // 周期提醒第二次触发仍走原有 cooldown 语义（不受 outbox 影响）
            expect(
              await dispatchScheduledReminder(
                butler,
                {
                  id: "rm-2",
                  text: "站起来",
                  routine: true,
                  dedupeKey: "sched:rm-2:stable-trigger-2",
                  now: at11,
                },
                () => {},
              ),
            ).toBe("cooldown");
          } finally {
            butler.stop();
          }
        },
      );
    });
  });

  it("目标心跳写入 goal:<id>:<nowMs> dedupeKey，跨重启不重复外推", async () => {
    await withTempDir(async (dir) => {
      await withServer(
        (req, res) => {
          if ((req.url ?? "").startsWith("/hook/")) {
            json(res, 200, { code: 200 });
            return;
          }
          res.writeHead(404).end();
        },
        async (base, hits) => {
          const now = new Date(Date.now() + 2 * 86_400_000);
          let lastCheckedAt: number | undefined;
          const baseGoal = {
            id: "goal-1",
            title: "持续目标",
            domain: "work",
            status: "active",
            progress: 40,
            checkEveryDays: 1,
            createdAt: 0,
            updatedAt: 0,
          };
          const store = {
            listGoals: () => [
              { ...baseGoal, ...(lastCheckedAt !== undefined ? { lastCheckedAt } : {}) },
            ],
            listTodos: () => [],
            updateGoal: (_id: string, patch: { lastCheckedAt?: number }) => {
              lastCheckedAt = patch.lastCheckedAt;
              return null;
            },
          } as unknown as PersonalTodoStore;
          const file = path.join(dir, "outbox.json");
          const config = proactiveConfig([{ kind: "bark", webhook: `${base}/hook/SECRET_GOAL` }]);
          const outbox1 = new DurableOutbox(file, { retryDelaysMs: [1_000] });
          const butler1 = new ProactiveButler({ todoStore: store, outbox: outbox1, config });
          try {
            expect(butler1.checkGoalHeartbeats(now).map((n) => n.goalId)).toEqual(["goal-1"]);
            await butler1.flushOutbound();
            expect(hits).toHaveLength(1);
            expect(outbox1.findByDedupeKey(`goal:goal-1:${now.getTime()}`)).toMatchObject({
              status: "delivered",
            });
          } finally {
            butler1.stop();
          }
          // 模拟重启后同一巡检时刻再次命中：同 dedupeKey 已 delivered → 不重复外推
          lastCheckedAt = undefined;
          const outbox2 = new DurableOutbox(file, { retryDelaysMs: [1_000] });
          const butler2 = new ProactiveButler({ todoStore: store, outbox: outbox2, config });
          try {
            expect(butler2.checkGoalHeartbeats(now).map((n) => n.goalId)).toEqual(["goal-1"]);
            await butler2.flushOutbound();
            expect(hits).toHaveLength(1);
            expect(outbox2.findByDedupeKey(`goal:goal-1:${now.getTime()}`)).toMatchObject({
              status: "delivered",
            });
          } finally {
            butler2.stop();
          }
        },
      );
    });
  });
});
