/**
 * 主动式个人管家引擎（ProactiveButler & AttentionGate）—— P11
 *
 * 补齐 Super-agent「主动执行」的最后一层（目标驱动 + 例行节律 + 注意力保护）：
 *  1. 早晚例行管家（`generateBriefing("morning" | "evening")`）：
 *     - 早间简报：汇总隔夜静默积压、今日日程、逾期与高优待办、长期目标进度与核心关注；
 *     - 晚间复盘：盘点今日已完成待办、未完顺延项、当日开销/健康随手记；
 *  2. 长期目标看护心跳（`checkGoalHeartbeats`）：
 *     - 按目标设定的 `checkEveryDays` 周期巡检跨周/跨月目标，防立完目标石沉大海；
 *  3. 免打扰时段与同源限频配额（`AttentionGate`）：
 *     - 深夜免打扰（如 23:00–08:00）期间，非紧急事件一律静默归入收件箱，次日随早报一并送达；
 *     - 同一事件源在冷却窗口内不重复刷屏。
 */

import { createHash } from "node:crypto";
import type { LLM } from "./llm.js";
import type { PersonalMemoryStore } from "./memory-store.js";
import type { Scheduler } from "./scheduler.js";
import type { PersonalGoal, PersonalTodoStore } from "./todos.js";
import {
  fetchFeedSources,
  filterIcsInWindow,
  type FeedSourceConfig,
} from "./feed-sources.js";
import {
  OutboundNotifier,
  channelKey,
  isRetryableFailure,
  type OutboundChannel,
  type OutboundPayload,
  type OutboundResult,
} from "./outbound-notifier.js";
import type { DurableOutbox, OutboxEntry } from "./outbox.js";
import {
  encodeMarkdownDestination,
  neutralizeInlineMarkdown,
  safeHttpUrl,
} from "./output-safety.js";

export type NoticeUrgency = "normal" | "high" | "critical";

export interface QuietHoursSpec {
  /** 形如 "23:00" */
  start: string;
  /** 形如 "08:00" */
  end: string;
}

export interface ProactiveConfig {
  enabled?: boolean;
  /** 免打扰时段，传 false 关闭；默认 23:00 ~ 08:00 */
  quietHours?: QuietHoursSpec | false;
  /** 同一来源触发的冷却间隔毫秒，默认 5 分钟 */
  cooldownMs?: number;
  /** 每日早间简报时刻（"HH:MM"），传 false 关闭；默认 "08:30" */
  morningBriefingTime?: string | false;
  /** 每日晚间复盘时刻（"HH:MM"），传 false 关闭；默认 "21:30" */
  eveningReviewTime?: string | false;
  /**
   * P23：早间简报聚合的外部只读订阅源（ICS 日历 / RSS / Atom）。
   * 仅存运行期 config.json，不在仓库/构建产物内置任何个人链接。
   */
  feedSources?: FeedSourceConfig[];
  /**
   * P23：外部推送通道（Bark / 飞书 / 企微 / Telegram）。
   * webhook 含密钥，仅存运行期 config.json；免打扰/冷却由 AttentionGate 放行后才投递。
   */
  outboundChannels?: OutboundChannel[];
}

export interface DeferredNotice {
  sourceKey: string;
  title: string;
  body: string;
  at: number;
}

export interface ProactiveNotification {
  kind: "morning_briefing" | "evening_review" | "goal_heartbeat" | "reminder";
  title: string;
  body: string;
  at: number;
  goalId?: string;
  threadId?: string;
}

export function parseClockMinutes(clock: string): number | null {
  const m = clock.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return h * 60 + mi;
}

/** 判断 `now` 是否落在免打扰时段内（支持跨零点如 23:00–08:00 与同日如 12:30–14:00） */
export function isInQuietHours(now: Date, quiet: QuietHoursSpec | false | undefined): boolean {
  if (!quiet) return false;
  const start = parseClockMinutes(quiet.start);
  const end = parseClockMinutes(quiet.end);
  if (start === null || end === null || start === end) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return cur >= start && cur < end;
  }
  // 跨零点：例如 23:00 (1380) -> 08:00 (480)
  return cur >= start || cur < end;
}

function localDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export class AttentionGate {
  private quietHours: QuietHoursSpec | false;
  private cooldownMs: number;
  private readonly lastSent = new Map<string, number>();
  private readonly deferred: DeferredNotice[] = [];

  constructor(opts: { quietHours?: QuietHoursSpec | false; cooldownMs?: number } = {}) {
    this.quietHours =
      opts.quietHours === false
        ? false
        : (opts.quietHours ?? { start: "23:00", end: "08:00" });
    this.cooldownMs = opts.cooldownMs ?? 5 * 60_000;
  }

  getQuietHours(): QuietHoursSpec | false {
    return this.quietHours;
  }

  setQuietHours(spec: QuietHoursSpec | false): void {
    this.quietHours = spec;
  }

  listDeferred(): DeferredNotice[] {
    return [...this.deferred];
  }

  drainDeferred(): DeferredNotice[] {
    return this.deferred.splice(0, this.deferred.length);
  }

  /** 只在早报成功生成后确认消费，生成失败时保留隔夜收件箱。 */
  acknowledgeDeferred(items: DeferredNotice[]): void {
    const consumed = new Set(items);
    if (consumed.size === 0) return;
    for (let i = this.deferred.length - 1; i >= 0; i -= 1) {
      if (consumed.has(this.deferred[i])) this.deferred.splice(i, 1);
    }
  }

  /**
   * 判定一条主动通知此刻能否直接打扰用户：
   * - `critical` 永远放行；
   * - 免打扰时段内，非 `critical` 一律静默攒进 `deferred`，等天亮随早报合并送达；
   * - 非免打扰时段内，同一 `sourceKey` 在冷却窗口内的普通重复通知直接抑制。
   */
  decide(
    sourceKey: string,
    title: string,
    body: string,
    urgency: NoticeUrgency = "normal",
    now = new Date(),
  ): { allowed: true } | { allowed: false; reason: "quiet_hours" | "cooldown" } {
    const nowMs = now.getTime();

    if (urgency !== "critical" && isInQuietHours(now, this.quietHours)) {
      this.deferred.push({ sourceKey, title, body, at: nowMs });
      if (this.deferred.length > 100) this.deferred.shift();
      return { allowed: false, reason: "quiet_hours" };
    }

    const prev = this.lastSent.get(sourceKey);
    if (urgency === "normal" && prev !== undefined && nowMs - prev < this.cooldownMs) {
      return { allowed: false, reason: "cooldown" };
    }

    this.lastSent.set(sourceKey, nowMs);
    return { allowed: true };
  }
}

export interface ProactiveButlerDeps {
  todoStore?: PersonalTodoStore;
  memoryStore?: PersonalMemoryStore;
  scheduler?: Scheduler;
  llm?: LLM;
  config?: ProactiveConfig;
  onNotify?: (notice: ProactiveNotification) => void;
  /**
   * 可选：持久 Outbox。提供后 dispatchExternal 走「入队 + 通道级重试」，失败保留
   * pending 由 start() 的 dispatcher 定时器 / dispatchOutbox() 补发；未提供时保持现有
   * 即时发送行为完全不变（由 ProactiveButler 自己管理，不负责创建文件）。
   */
  outbox?: DurableOutbox;
}

const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const OUTBOUND_KINDS: OutboundChannel["kind"][] = ["bark", "feishu", "wecom", "telegram"];
const OUTBOUND_URGENCY = new Set(["normal", "high", "critical"]);

/** start() 中 Outbox 重试 dispatcher 的轮询间隔（unref，不阻塞进程退出） */
export const OUTBOX_DISPATCH_INTERVAL_MS = 15_000;

/** 未显式提供 dedupeKey 时的兜底键：同一天内相同内容（title/body/url）只投递一次 */
function fallbackOutboxDedupeKey(payload: OutboundPayload, now: Date): string {
  const digest = createHash("sha256")
    .update(`${payload.title}\n${payload.body}\n${payload.url ?? ""}`)
    .digest("hex")
    .slice(0, 16);
  return `manual:${digest}:${localDateKey(now)}`;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** P23：只接受 http(s) 订阅源，限制条数并丢弃非法项（不抛错、不执行任意 scheme） */
export function normalizeFeedSources(input: unknown): FeedSourceConfig[] {
  if (!Array.isArray(input)) return [];
  const out: FeedSourceConfig[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (!isHttpUrl(r.url)) continue;
    const limit = typeof r.limit === "number" && Number.isFinite(r.limit)
      ? Math.max(1, Math.min(20, Math.floor(r.limit)))
      : undefined;
    out.push({
      url: r.url.trim(),
      ...(r.kind === "ics" || r.kind === "feed" ? { kind: r.kind } : {}),
      ...(typeof r.label === "string" && r.label.trim() ? { label: r.label.trim().slice(0, 60) } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (out.length >= 20) break;
  }
  return out;
}

/** P23：只接受内置四类通道与 http(s) webhook；minUrgency 非法时回退 normal */
export function normalizeOutboundChannels(input: unknown): OutboundChannel[] {
  if (!Array.isArray(input)) return [];
  const out: OutboundChannel[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (!OUTBOUND_KINDS.includes(r.kind as OutboundChannel["kind"])) continue;
    if (!isHttpUrl(r.webhook)) continue;
    out.push({
      kind: r.kind as OutboundChannel["kind"],
      webhook: r.webhook.trim(),
      ...(typeof r.label === "string" && r.label.trim() ? { label: r.label.trim().slice(0, 60) } : {}),
      ...(typeof r.minUrgency === "string" && OUTBOUND_URGENCY.has(r.minUrgency)
        ? { minUrgency: r.minUrgency as OutboundChannel["minUrgency"] }
        : {}),
    });
    if (out.length >= 20) break;
  }
  return out;
}

export class ProactiveButler {
  readonly gate: AttentionGate;
  private readonly deps: ProactiveButlerDeps;
  private readonly outbound: OutboundNotifier;
  private readonly outbox?: DurableOutbox;
  private feedSources: FeedSourceConfig[];
  private outboundChannels: OutboundChannel[];
  private readonly pendingExternal = new Set<Promise<unknown>>();
  /** 进行中的 Outbox 条目 id：避免 dispatchExternal 与 dispatchOutbox 对同一条目并发重发 */
  private readonly inFlightOutbox = new Set<string>();
  private tickRunning = false;
  private morningTime: string | false;
  private eveningTime: string | false;
  private enabled: boolean;
  private timer: ReturnType<typeof setInterval> | null = null;
  private outboxTimer: ReturnType<typeof setInterval> | null = null;
  private lastMorningDay = "";
  private lastEveningDay = "";

  constructor(deps: ProactiveButlerDeps = {}) {
    this.deps = deps;
    const cfg = deps.config ?? {};
    this.enabled = cfg.enabled !== false;
    this.morningTime =
      cfg.morningBriefingTime === false ? false : (cfg.morningBriefingTime ?? "08:30");
    this.eveningTime =
      cfg.eveningReviewTime === false ? false : (cfg.eveningReviewTime ?? "21:30");
    this.feedSources = normalizeFeedSources(cfg.feedSources);
    this.outboundChannels = normalizeOutboundChannels(cfg.outboundChannels);
    this.outbound = new OutboundNotifier(this.outboundChannels);
    this.outbox = deps.outbox;
    this.gate = new AttentionGate({
      quietHours: cfg.quietHours,
      cooldownMs: cfg.cooldownMs,
    });
  }

  getStatus(): {
    enabled: boolean;
    quietHours: QuietHoursSpec | false;
    morningBriefingTime: string | false;
    eveningReviewTime: string | false;
    deferredCount: number;
    feedSources: FeedSourceConfig[];
    outboundChannels: OutboundChannel[];
  } {
    return {
      enabled: this.enabled,
      quietHours: this.gate.getQuietHours(),
      morningBriefingTime: this.morningTime,
      eveningReviewTime: this.eveningTime,
      deferredCount: this.gate.listDeferred().length,
      feedSources: this.feedSources.map((s) => ({ ...s })),
      outboundChannels: this.outboundChannels.map((c) => ({ ...c })),
    };
  }

  configure(patch: Partial<ProactiveConfig>): void {
    if (patch.enabled !== undefined) this.enabled = patch.enabled;
    if (patch.quietHours !== undefined) this.gate.setQuietHours(patch.quietHours);
    if (patch.morningBriefingTime !== undefined) this.morningTime = patch.morningBriefingTime;
    if (patch.eveningReviewTime !== undefined) this.eveningTime = patch.eveningReviewTime;
    if (patch.feedSources !== undefined) {
      this.feedSources = normalizeFeedSources(patch.feedSources);
    }
    if (patch.outboundChannels !== undefined) {
      this.outboundChannels = normalizeOutboundChannels(patch.outboundChannels);
      this.outbound.configure(this.outboundChannels);
    }
  }

  /**
   * P23：外部推送的统一出口（不负责生成内容，也不绕过免打扰）。
   * 夜间免打扰对所有级别一视同仁地严格静默（包括 critical）：不入队、不调用
   * 通知器、不留下 pending；critical 仅保留穿透内部 AttentionGate 的能力。
   *
   * 注入 DurableOutbox 后：先按 dedupeKey 幂等入队（kind="proactive"），新条目立即尝试
   * 一次通道投递并把结果交回 outbox（部分成功/可重试失败保留 pending 等 dispatcher 补发，
   * 永久失败直接 dead）；已 delivered/dead 的同键条目不再重发，pending 在退避窗口外才重试。
   * 未注入 outbox 时保持原有即时发送语义（dedupeKey 被忽略，返回形状不变）。
   */
  async dispatchExternal(
    payload: OutboundPayload,
    now = new Date(),
  ): Promise<OutboundResult[]> {
    const urgency = payload.urgency ?? "normal";
    if (isInQuietHours(now, this.gate.getQuietHours())) return [];
    const normalized: OutboundPayload = { ...payload, urgency };
    if (!this.outbox) {
      try {
        return await this.outbound.send(normalized);
      } catch {
        return [];
      }
    }
    try {
      return await this.dispatchWithOutbox(normalized, now);
    } catch {
      return [];
    }
  }

  /**
   * 推进 Outbox 中到期的 pending 条目（供 start() 的周期 dispatcher 与测试调用）。
   * 免打扰时段直接返回 []：不 prune、不消费、不重试，pending 原样保留；
   * 逐条顺序发送并跳过进行中的条目，单条异常不影响其它条目；返回本轮实际发出的结果汇总。
   */
  async dispatchOutbox(now = new Date()): Promise<OutboundResult[]> {
    const outbox = this.outbox;
    if (!outbox) return [];
    if (isInQuietHours(now, this.gate.getQuietHours())) return [];
    const nowMs = now.getTime();
    try {
      outbox.prune(nowMs);
    } catch {
      // 清理失败不阻断到期重试
    }
    let due: OutboxEntry[];
    try {
      due = outbox.due(nowMs);
    } catch {
      return [];
    }
    const results: OutboundResult[] = [];
    for (const candidate of due) {
      if (this.inFlightOutbox.has(candidate.id)) continue;
      // 重新读取最新状态：等待前一条发送期间，该条目可能已被并发的 dispatchExternal 送达/终结
      const fresh = outbox.get(candidate.id);
      if (!fresh || fresh.status !== "pending" || fresh.nextAttemptAt > nowMs) continue;
      this.inFlightOutbox.add(fresh.id);
      try {
        results.push(...(await this.attemptOutboxEntry(fresh, now)));
      } catch {
        // 单条异常隔离，保留 pending 交给后续轮次
      } finally {
        this.inFlightOutbox.delete(fresh.id);
      }
    }
    return results;
  }

  /** 等待后台外推（目标心跳为同步 API 保留，测试可 await 本方法观察投递完成） */
  async flushOutbound(): Promise<void> {
    while (this.pendingExternal.size > 0) {
      await Promise.allSettled([...this.pendingExternal]);
    }
  }

  private trackExternal(payload: OutboundPayload, now: Date): void {
    const p = this.dispatchExternal(payload, now).catch(() => []);
    this.pendingExternal.add(p);
    void p.finally(() => this.pendingExternal.delete(p));
  }

  /** 入队（幂等）+ 立即尝试一次；重复 delivered/dead 不重发，重复 pending 仅在到期时重试 */
  private async dispatchWithOutbox(payload: OutboundPayload, now: Date): Promise<OutboundResult[]> {
    const outbox = this.outbox;
    if (!outbox) return [];
    const nowMs = now.getTime();
    const dedupeKey = payload.dedupeKey?.trim() || fallbackOutboxDedupeKey(payload, now);
    const targetKeys = this.outbound.channelsFor(payload).map((channel) => channelKey(channel));
    // 当前没有满足 urgency 阈值的通道：与旧 send 返回 [] 一致，不制造无目标的 pending
    if (targetKeys.length === 0) return [];
    let enqueued: { entry: OutboxEntry; duplicate: boolean };
    try {
      enqueued = outbox.enqueue({
        dedupeKey,
        kind: "proactive",
        title: payload.title,
        body: payload.body,
        urgency: payload.urgency ?? "normal",
        ...(payload.url ? { url: payload.url } : {}),
        targetChannels: targetKeys,
        createdAt: nowMs,
      });
    } catch {
      // Outbox 异常时回退到现有即时发送，避免因队列故障丢通知
      try {
        return await this.outbound.send(payload);
      } catch {
        return [];
      }
    }
    const { entry, duplicate } = enqueued;
    if (duplicate) {
      if (entry.status === "delivered" || entry.status === "dead") return [];
      // pending 且仍在退避窗口内：不绕过退避，等 dispatcher 或到期后的调用推进
      if (entry.nextAttemptAt > nowMs) return [];
    }
    if (this.inFlightOutbox.has(entry.id)) return [];
    this.inFlightOutbox.add(entry.id);
    try {
      return await this.attemptOutboxEntry(entry, now);
    } finally {
      this.inFlightOutbox.delete(entry.id);
    }
  }

  /**
   * 对单条 Outbox 条目执行一次通道投递：只发给「当前满足阈值且未送达、未永久失败」的通道，
   * 把每通道结果分类后交回 outbox 推进状态机。不抛错（异常降级为可重试失败/保留 pending）。
   */
  private async attemptOutboxEntry(entry: OutboxEntry, now: Date): Promise<OutboundResult[]> {
    const outbox = this.outbox;
    if (!outbox) return [];
    const nowMs = now.getTime();
    const payload: OutboundPayload = {
      title: entry.title,
      body: entry.body,
      urgency: entry.urgency,
      ...(entry.url ? { url: entry.url } : {}),
      dedupeKey: entry.dedupeKey,
    };
    // 按当前配置重新计算目标通道；配置变化时与 deliveredChannels/permanentFailures 合并判定
    const eligible = this.outbound.channelsFor(payload);
    const targetKeys = eligible.map((channel) => channelKey(channel));
    const delivered = new Set(entry.deliveredChannels);
    const permanent = new Set(entry.permanentFailures ?? []);
    const sendable = eligible.filter((channel) => {
      const key = channelKey(channel);
      return !delivered.has(key) && !permanent.has(key);
    });
    if (sendable.length === 0) {
      // 没有可发送通道：若当前全部目标此前都已送达则结算为 delivered（如某通道被移出配置）；
      // 若当前无可用通道（全被移除/阈值不匹配）则保留 pending，等 TTL 过期由 prune 清理。
      if (targetKeys.length > 0 && targetKeys.every((key) => delivered.has(key))) {
        try {
          outbox.markAttempt(entry.id, {
            targetChannels: targetKeys,
            deliveredChannels: [...delivered],
            at: nowMs,
          });
        } catch {
          // 状态落盘失败时保持 pending，交给 dispatcher 下次推进
        }
      }
      return [];
    }
    let results: OutboundResult[];
    try {
      results = await this.outbound.sendTo(payload, sendable);
    } catch {
      // sendTo 正常不会整体抛错；兜底按可重试失败处理（无 status）
      results = sendable.map((channel) => ({ channel, ok: false, error: "发送异常" }));
    }
    const deliveredKeys = new Set<string>(delivered);
    const retryable = new Set<string>();
    const permanentNow = new Set<string>();
    const errors: string[] = [];
    const seen = new Set<string>();
    for (const result of results) {
      const key = channelKey(result.channel);
      seen.add(key);
      if (result.ok) {
        deliveredKeys.add(key);
        retryable.delete(key);
        permanentNow.delete(key);
        continue;
      }
      if (deliveredKeys.has(key)) continue;
      if (isRetryableFailure(result)) {
        retryable.add(key);
        permanentNow.delete(key);
      } else {
        permanentNow.add(key);
        retryable.delete(key);
      }
      if (result.error) errors.push(result.error);
    }
    // 已发送通道缺少结果时按可重试失败处理，避免静默丢失
    for (const channel of sendable) {
      const key = channelKey(channel);
      if (!seen.has(key)) {
        retryable.add(key);
        errors.push("通道未返回结果");
      }
    }
    try {
      outbox.markAttempt(entry.id, {
        targetChannels: targetKeys,
        deliveredChannels: [...deliveredKeys],
        retryableChannels: [...retryable],
        permanentChannels: [...permanentNow],
        ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
        at: nowMs,
      });
    } catch {
      // 落盘失败：条目仍为 pending，后续 dispatcher 会重试（可能重复触达，但优过丢失）
    }
    return results;
  }

  /** 启动每分钟一次的轻量节律巡检，以及（配置了 outbox 时）每 15 秒的重试 dispatcher；均 `unref` */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date()).catch(() => {});
    }, 60_000);
    this.timer.unref?.();
    if (this.outbox && !this.outboxTimer) {
      this.outboxTimer = setInterval(() => {
        void this.dispatchOutbox(new Date()).catch(() => {});
      }, OUTBOX_DISPATCH_INTERVAL_MS);
      this.outboxTimer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = null;
    }
  }

  /** 单步节律推进（测试时可直接传入指定时刻驱动） */
  async tick(now = new Date()): Promise<ProactiveNotification[]> {
    // 定时器每 60 秒触发一次；慢网络或慢模型尚未结束时跳过本轮，避免重复生成与交付。
    if (this.tickRunning) return [];
    this.tickRunning = true;
    try {
      return await this.runTick(now);
    } finally {
      this.tickRunning = false;
    }
  }

  private async runTick(now: Date): Promise<ProactiveNotification[]> {
    if (!this.enabled) return [];
    const emitted: ProactiveNotification[] = [];
    const dayKey = localDateKey(now);
    const curMinutes = now.getHours() * 60 + now.getMinutes();

    if (this.morningTime && this.lastMorningDay !== dayKey) {
      const target = parseClockMinutes(this.morningTime);
      if (target !== null && curMinutes >= target && curMinutes <= target + 15) {
        // 免打扰时段内不生成、不投递也不占用当日名额；静默结束后仍在窗口内可补发
        if (!isInQuietHours(now, this.gate.getQuietHours())) {
          let notice: ProactiveNotification | undefined;
          try {
            notice = await this.generateBriefing("morning", { now });
          } catch {
            // 生成失败不占用当日名额，也不让节律巡检整体失败
          }
          if (notice) {
            this.lastMorningDay = dayKey;
            try {
              const verdict = this.gate.decide(`briefing:morning:${dayKey}`, notice.title, notice.body, "normal", now);
              if (verdict.allowed) {
                emitted.push(notice);
                try {
                  this.deps.onNotify?.(notice);
                } catch {
                  // 展示回调失败不阻断其它通道
                }
                try {
                  await this.dispatchExternal(
                    {
                      title: notice.title,
                      body: notice.body,
                      urgency: "normal",
                      dedupeKey: `briefing:morning:${dayKey}`,
                    },
                    now,
                  );
                } catch {
                  // 外推失败不影响已生成的早报
                }
              }
            } catch {
              // 判定异常不让其它节律环节停摆
            }
          }
        }
      }
    }

    if (this.eveningTime && this.lastEveningDay !== dayKey) {
      const target = parseClockMinutes(this.eveningTime);
      if (target !== null && curMinutes >= target && curMinutes <= target + 15) {
        if (!isInQuietHours(now, this.gate.getQuietHours())) {
          let notice: ProactiveNotification | undefined;
          try {
            notice = await this.generateBriefing("evening", { now });
          } catch {
            // 同上：失败不消耗当日名额
          }
          if (notice) {
            this.lastEveningDay = dayKey;
            try {
              const verdict = this.gate.decide(`briefing:evening:${dayKey}`, notice.title, notice.body, "normal", now);
              if (verdict.allowed) {
                emitted.push(notice);
                try {
                  this.deps.onNotify?.(notice);
                } catch {
                  // 展示回调失败不阻断其它通道
                }
                try {
                  await this.dispatchExternal(
                    {
                      title: notice.title,
                      body: notice.body,
                      urgency: "normal",
                      dedupeKey: `briefing:evening:${dayKey}`,
                    },
                    now,
                  );
                } catch {
                  // 外推失败不影响已生成的早报
                }
              }
            } catch {
              // 判定异常不让其它节律环节停摆
            }
          }
        }
      }
    }

    try {
      emitted.push(...this.checkGoalHeartbeats(now));
    } catch {
      // 巡检存储异常不阻断已排队的后台外推
    }
    await this.flushOutbound();
    return emitted;
  }

  /**
   * 生成早间简报或晚间复盘。
   * 默认纯本地聚合毫秒级返回；传 `polish: true` 且配了真模型时附带个性化一句话建议。
   */
  async generateBriefing(
    kind: "morning" | "evening",
    opts: { now?: Date; polish?: boolean } = {},
  ): Promise<ProactiveNotification> {
    const now = opts.now ?? new Date();
    const dayStr = `${localDateKey(now)} ${WEEKDAY_CN[now.getDay()]}`;

    if (kind === "morning") {
      // 先快照，等简报完整生成后再确认消费；任何一步失败都不会丢失隔夜通知。
      const deferred = this.gate.listDeferred();
      // P23：外部订阅与本地聚合并发；任何单源失败/超时都在内部静默跳过，不阻塞早报
      const externalSectionsPromise = this.buildExternalSections(now);
      const openTodos = this.deps.todoStore?.listTodos({ status: "open", limit: 15 }) ?? [];
      const highTodos = openTodos.filter((t) => t.priority === "high");
      const dueTodayOrPast = openTodos.filter((t) => t.dueAt && t.dueAt.slice(0, 10) <= localDateKey(now));
      const goals = this.deps.todoStore?.listGoals("active") ?? [];
      const schedules = (this.deps.scheduler?.list() ?? []).filter(
        (s) => s.at - now.getTime() <= 24 * 3600_000,
      );
      const focuses = (this.deps.memoryStore?.list({ layer: "persona", category: "focus", limit: 5 }) ?? [])
        .map((m) => m.content);

      const sections: string[] = [`# 早间简报 · ${dayStr}`];

      if (focuses.length > 0) {
        sections.push(`## 当前主线\n${focuses.map((f) => `- ${f}`).join("\n")}`);
      }
      if (deferred.length > 0) {
        sections.push(
          `## 隔夜静默收件箱（${deferred.length} 条）\n` +
            deferred.map((d) => `- **${d.title}**：${d.body}`).join("\n"),
        );
      }
      if (schedules.length > 0) {
        sections.push(
          `## 未来 24 小时日程提醒（${schedules.length} 项）\n` +
            schedules
              .map((s) => {
                const hm = new Date(s.at).toLocaleTimeString("zh-CN", {
                  hour: "2-digit",
                  minute: "2-digit",
                  hour12: false,
                });
                return `- ${hm} ${s.text}`;
              })
              .join("\n"),
        );
      }

      let externalSections: string[] = [];
      try {
        externalSections = await externalSectionsPromise;
      } catch {
        externalSections = [];
      }
      sections.push(...externalSections);

      if (openTodos.length > 0) {
        const keyItems = [...new Set([...dueTodayOrPast, ...highTodos, ...openTodos])].slice(0, 6);
        sections.push(
          `## 今日待办重点（共 ${openTodos.length} 项未完，高优 ${highTodos.length} 项）\n` +
            keyItems
              .map(
                (t) =>
                  `- [${t.priority === "high" ? "高优" : t.priority === "low" ? "低" : "中"}] ${t.title}${t.dueAt ? `（截止 ${t.dueAt}）` : ""}`,
              )
              .join("\n"),
        );
      } else {
        sections.push("## 今日待办\n- 当前无积压待办，轻装出发。");
      }

      if (goals.length > 0) {
        sections.push(
          `## 进行中的长期目标（${goals.length} 个）\n` +
            goals
              .slice(0, 5)
              .map(
                (g) =>
                  `- **${g.title}**（进度 ${g.progress}%${g.targetDate ? ` · 目标 ${g.targetDate}` : ""}）`,
              )
              .join("\n"),
        );
      }

      let body = sections.join("\n\n");
      if (opts.polish && this.deps.llm) {
        body = await this.appendModelAdvice(body, "早间优先行动建议");
      }
      this.gate.acknowledgeDeferred(deferred);
      return {
        kind: "morning_briefing",
        title: `早间简报（${dayStr}）`,
        body,
        at: now.getTime(),
      };
    }

    // 晚间复盘
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    const doneToday = (this.deps.todoStore?.listTodos({ status: "done", limit: 50 }) ?? []).filter(
      (t) => (t.completedAt ?? t.updatedAt) >= startOfDay.getTime(),
    );
    const remaining = this.deps.todoStore?.listTodos({ status: "open", limit: 10 }) ?? [];
    const logsToday = (this.deps.todoStore?.listQuickLogs({ days: 1, limit: 30 }) ?? []).filter(
      (l) => l.happenedAt >= startOfDay.getTime(),
    );
    const expenseSum = logsToday
      .filter((l) => l.category === "expense" && typeof l.amount === "number")
      .reduce((acc, l) => acc + (l.amount ?? 0), 0);

    const sections: string[] = [`# 晚间轻复盘 · ${dayStr}`];
    sections.push(
      doneToday.length > 0
        ? `## 今日已完成（${doneToday.length} 项）\n${doneToday.map((t) => `- ✓ ${t.title}`).join("\n")}`
        : "## 今日已完成\n- 今天暂无标记完成的待办条目。",
    );
    if (remaining.length > 0) {
      sections.push(
        `## 明日顺延关注（${remaining.length} 项未完）\n` +
          remaining
            .slice(0, 5)
            .map((t) => `- ${t.title}${t.dueAt ? `（截止 ${t.dueAt}）` : ""}`)
            .join("\n"),
      );
    }
    if (logsToday.length > 0) {
      const extra = expenseSum > 0 ? `（今日记账合计 ${Math.round(expenseSum * 100) / 100} 元）` : "";
      sections.push(
        `## 今日随手记录${extra}\n` +
          logsToday
            .slice(0, 8)
            .map(
              (l) =>
                `- [#${l.category}] ${l.summary}${l.amount !== undefined ? ` (${l.amount}${l.unit ?? ""})` : ""}`,
            )
            .join("\n"),
      );
    }

    let body = sections.join("\n\n");
    if (opts.polish && this.deps.llm) {
      body = await this.appendModelAdvice(body, "晚间复盘小结");
    }
    return {
      kind: "evening_review",
      title: `晚间复盘（${dayStr}）`,
      body,
      at: now.getTime(),
    };
  }

  /**
   * 扫描所有处于 `active` 状态的长期目标：
   * 若距离上次巡检已满 `checkEveryDays` 天，则生成目标看护提醒（若处于免打扰时段则自动攒进早报收件箱）。
   */
  checkGoalHeartbeats(now = new Date()): ProactiveNotification[] {
    const store = this.deps.todoStore;
    if (!store) return [];

    const activeGoals = store.listGoals("active");
    const delivered: ProactiveNotification[] = [];
    const nowMs = now.getTime();

    for (const g of activeGoals) {
      const baseline = g.lastCheckedAt ?? g.createdAt;
      const intervalMs = Math.max(1, g.checkEveryDays) * 86_400_000;
      if (nowMs - baseline < intervalMs) continue;

      try {
        // 先读关联待办再占巡检名额：读取失败的下个周期还会重试，不会静默丢失一次巡检。
        const linkedTodos = store.listTodos({ status: "open", goalId: g.id, limit: 5 });
        const summary = this.formatGoalHeartbeat(g, linkedTodos.map((t) => t.title));
        const title = `长期目标跟进：${g.title}（${g.progress}%）`;
        store.updateGoal(g.id, { lastCheckedAt: nowMs });
        let decision: ReturnType<AttentionGate["decide"]>;
        try {
          decision = this.gate.decide(`goal:${g.id}`, title, summary, "normal", now);
        } catch {
          // 判定异常只隔离当前目标；撤销本次巡检占位，让下一轮还能重试并送达。
          try {
            store.updateGoal(g.id, { lastCheckedAt: g.lastCheckedAt ?? g.createdAt });
          } catch {
            // 撤销失败不阻断其它目标；此时保留原语义，至少不会重复推送。
          }
          continue;
        }
        if (decision.allowed) {
          const notice: ProactiveNotification = {
            kind: "goal_heartbeat",
            title,
            body: summary,
            at: nowMs,
            goalId: g.id,
          };
          delivered.push(notice);
          // 仅在 AttentionGate 已放行后外推；同步 API 保持返回形状，由 tick / flushOutbound 等待完成
          try {
            this.trackExternal(
              { title, body: summary, urgency: "normal", dedupeKey: `goal:${g.id}:${nowMs}` },
              now,
            );
          } catch {
            // 外推排队失败不阻止本地展示与后续目标
          }
          try {
            this.deps.onNotify?.(notice);
          } catch {
            // 展示回调失败不影响已排队的后台外推与后续目标
          }
        }
      } catch {
        // 单个目标的存储异常不中断其它目标的巡检
        continue;
      }
    }

    return delivered;
  }

  /** P23：把配置的外部 ICS 日程与 RSS/Atom 条目转换为早报 Markdown 段落 */
  private async buildExternalSections(now: Date): Promise<string[]> {
    if (this.feedSources.length === 0) return [];
    const feeds = this.feedSources.map((s) => ({ ...s }));
    const results = await fetchFeedSources(feeds, 4000);
    const windowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const windowEnd = now.getTime() + 24 * 3600_000;
    const calendarLines: string[] = [];
    const newsLines: string[] = [];
    const hm = (ms: number) =>
      new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (!r.ok) continue;
      const cfg = feeds[i];
      if (r.kind === "ics") {
        const events = filterIcsInWindow(r.events ?? [], windowStart, windowEnd)
          .slice()
          .sort((a, b) => Number(Boolean(b.allDay)) - Number(Boolean(a.allDay)) || a.dtStart - b.dtStart);
        for (const ev of events) {
          const when = ev.allDay
            ? "全天"
            : `${hm(ev.dtStart)}${ev.dtEnd ? `–${hm(ev.dtEnd)}` : ""}`;
          const extra = [
            ev.location ? `地点：${neutralizeInlineMarkdown(ev.location, 120)}` : "",
            ev.description ? neutralizeInlineMarkdown(ev.description, 120) : "",
          ].filter(Boolean).join("；");
          const summary = neutralizeInlineMarkdown(ev.summary, 160);
          calendarLines.push(`- ${when} **${summary}**${extra ? `（${extra}）` : ""}`);
        }
      } else if (r.kind === "feed") {
        const limit = Math.max(1, Math.min(20, cfg.limit ?? 8));
        for (const item of (r.items ?? []).slice(0, limit)) {
          const title = neutralizeInlineMarkdown(item.title, 160);
          const href = safeHttpUrl(item.link);
          const name = href ? `[${title}](${encodeMarkdownDestination(href)})` : title;
          const summary = item.summary ? neutralizeInlineMarkdown(item.summary, 240) : "";
          newsLines.push(`- ${name}${summary ? ` — ${summary}` : ""}`);
        }
      }
    }
    const sections: string[] = [];
    if (calendarLines.length > 0) {
      sections.push(`## 外部日历 · 今日及未来 24 小时\n${calendarLines.join("\n")}`);
    }
    if (newsLines.length > 0) {
      sections.push(`## 订阅资讯\n${newsLines.join("\n")}`);
    }
    return sections;
  }

  private formatGoalHeartbeat(goal: PersonalGoal, openSubtasks: string[]): string {
    const target = goal.targetDate ? `，目标日期 ${goal.targetDate}` : "";
    const head = `目标「${goal.title}」当前进度 ${goal.progress}%${target}。`;
    if (openSubtasks.length > 0) {
      return `${head}\n关联待推进事项：${openSubtasks.join("；")}`;
    }
    return `${head}\n建议拆出 1~2 个今天就能推进的具体小步。`;
  }

  private async appendModelAdvice(briefingBody: string, heading: string): Promise<string> {
    if (!this.deps.llm) return briefingBody;
    try {
      const tip = (
        await this.deps.llm.complete([
          {
            role: "system",
            content:
              "你是贴心克制的个人助理。根据下面的简报数据，给出不超过两句话的重点排序或关怀提醒，不要客套话。",
          },
          { role: "user", content: briefingBody },
        ])
      ).trim();
      if (!tip) return briefingBody;
      return `${briefingBody}\n\n## ${heading}\n${tip}`;
    } catch {
      return briefingBody;
    }
  }
}
