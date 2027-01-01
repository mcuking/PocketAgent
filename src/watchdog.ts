/**
 * Watchdog —— 外部控制循环
 *
 * 对应 Super-agent 的「主动触发与运行环境」中的监督组件。
 * 有两种形态：
 *
 *  - 阈值型（默认，不传 judge）：数秒表。无进展够久就提醒，再久就中止。
 *    零成本，但分不清「在重复失败」和「在等一个慢构建」。
 *  - 模型型（传了 judge）：阈值只用来决定「什么时候值得看一眼」，
 *    真正的判决交给一个独立会话——它拿着任务的动作留痕和工具去取证，
 *    回答 continue / steer / abort。
 *
 * 硬兜底不交给模型：超过 abortMs 一律中止。模型可以判断「这个慢是正常的」，
 * 但不能替用户把一个真的挂死的任务养到天荒地老。
 */

import type { Router } from "./router.js";
import type { Task } from "./types.js";
import type { WatchdogJudge, WatchdogVerdict } from "./watchdog-judge.js";

export interface WatchdogOptions {
  router: Router;
  intervalMs?: number;
  /** 超过这个毫秒数仍无进展的任务视为「值得看一眼」 */
  stuckMs?: number;
  /** 无进展超过这个毫秒数则强制中止（模型形态下也是硬兜底） */
  abortMs?: number;
  /** 卡住时的上报回调；不提供则退回 console.warn */
  onStuck?: (task: Task, idleMs: number) => void;
  /** 强制中止后的通知 */
  onAbort?: (task: Task) => void;
  /** 模型判官；提供即进入模型化形态 */
  judge?: WatchdogJudge;
  /** 两次复审之间至少隔多久，避免一个慢任务被反复叫去审（默认 120s） */
  reviewCooldownMs?: number;
  /** 同一个任务最多复审几次（默认 3）；超过后回到阈值行为 */
  maxReviews?: number;
  /** 同时进行的复审上限（默认 2），防止一夜之间烧掉额度 */
  maxConcurrentReviews?: number;
  /** 判决出来后的通知（CLI 打印一行） */
  onVerdict?: (task: Task, verdict: WatchdogVerdict) => void;
  /**
   * 复审次数用尽时的通知。
   * 与「无进展提醒」必须分开：这种情况是任务一直在动、判官也一直在说在推进，
   * 只是我们不再继续花钱审了，不该诱导用户去中止一个正常任务。
   */
  onReviewExhausted?: (task: Task, reviews: number, idleMs: number) => void;
}

export class Watchdog {
  private router: Router;
  private intervalMs: number;
  private stuckMs: number;
  private abortMs?: number;
  private onStuck?: (task: Task, idleMs: number) => void;
  private onAbort?: (task: Task) => void;
  private judge?: WatchdogJudge;
  private reviewCooldownMs: number;
  private maxReviews: number;
  private maxConcurrentReviews: number;
  private onVerdict?: (task: Task, verdict: WatchdogVerdict) => void;
  private onReviewExhausted?: (task: Task, reviews: number, idleMs: number) => void;
  /** 已经提醒过的任务，避免每次巡检都刷屏 */
  private warned = new Set<string>();
  /** 每个任务复审了多少次、上次什么时候 */
  private reviews = new Map<string, { count: number; lastAt: number }>();
  private reviewing = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(opts: WatchdogOptions) {
    this.router = opts.router;
    this.intervalMs = opts.intervalMs ?? 5000;
    this.stuckMs = opts.stuckMs ?? 60_000;
    this.abortMs = opts.abortMs;
    this.onStuck = opts.onStuck;
    this.onAbort = opts.onAbort;
    this.judge = opts.judge;
    this.reviewCooldownMs = opts.reviewCooldownMs ?? 120_000;
    this.maxReviews = opts.maxReviews ?? 3;
    this.maxConcurrentReviews = opts.maxConcurrentReviews ?? 2;
    this.onVerdict = opts.onVerdict;
    this.onReviewExhausted = opts.onReviewExhausted;
  }

  get modelDriven(): boolean {
    return Boolean(this.judge);
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick(): void {
    const now = Date.now();
    for (const task of this.router.listTasks()) {
      if (task.status !== "running") {
        // 任务换了一轮（或已结束），把上一轮的记忆清掉，下次从头算
        this.warned.delete(task.id);
        this.reviews.delete(task.id);
        this.reviewing.delete(task.id);
        continue;
      }
      // 「多久没进展」而不是「多久没动作」：反复重试同一条命令不该显得很忙
      const progressAt = Math.max(task.updatedAt, this.router.lastProgressAt(task.id));
      const idleMs = now - progressAt;

      // 硬兜底：与形态无关，久到离谱就中止
      // 这是系统超时中止，不是用户叫停：byPerson: false，不置 stoppedByPerson，
      // 任务按普通失败处理，之后人话仍可续接
      if (this.abortMs !== undefined && idleMs > this.abortMs) {
        if (this.router.abortTask(task.id, `卡住 ${Math.round(idleMs / 1000)}s 无进展`, { byPerson: false })) {
          this.onAbort?.(task);
          continue;
        }
      }

      if (idleMs <= this.stuckMs) continue;
      if (!this.judge) {
        this.remindOnce(task, idleMs);
        continue;
      }
      this.maybeReview(task, idleMs, now);
    }
  }

  /** 阈值形态（以及模型形态失败时）的提醒：同一个任务只报一次 */
  private remindOnce(task: Task, idleMs: number): void {
    if (this.warned.has(task.id)) return;
    this.warned.add(task.id);
    if (this.onStuck) {
      this.onStuck(task, idleMs);
      return;
    }
    // 没有上层处理器时只做诊断，不篡改状态，避免与 Router 的 workerBusy 记账冲突
    // eslint-disable-next-line no-console
    console.warn(`[watchdog] task ${task.id} 疑似卡住（idle ${idleMs}ms），待重派`);
  }

  /** 模型形态：限频、限量、限并发，然后交给判官 */
  private maybeReview(task: Task, idleMs: number, now: number): void {
    if (!this.judge) return;
    if (this.reviewing.has(task.id)) return;
    const record = this.reviews.get(task.id) ?? { count: 0, lastAt: 0 };
    if (record.count >= this.maxReviews) {
      // 审过几次都判「继续」：不再花钱复审，但也别谎报「无进展」
      if (this.warned.has(task.id)) return;
      this.warned.add(task.id);
      if (this.onReviewExhausted) {
        this.onReviewExhausted(task, record.count, idleMs);
        return;
      }
      // 没有专门的通知口时退回阈值提醒（保持旧行为，不静默）
      if (this.onStuck) {
        this.onStuck(task, idleMs);
        return;
      }
      // eslint-disable-next-line no-console
      console.warn(
        `[watchdog] task ${task.id} 已复审 ${record.count} 次仍判为推进，暂停复审（idle ${idleMs}ms）`,
      );
      return;
    }
    if (now - record.lastAt < this.reviewCooldownMs) return;
    if (this.reviewing.size >= this.maxConcurrentReviews) return;

    this.reviewing.add(task.id);
    this.reviews.set(task.id, { count: record.count + 1, lastAt: now });

    const ctx = {
      task,
      idleMs,
      elapsedMs: now - task.createdAt,
      trace: this.router.getTrace(task.id),
      // 只报这个任务自己起的后台作业：别的任务的构建跟它卡不卡没关系
      jobs: this.router.jobs.list().filter((j) => j.status === "running" && j.owner === task.id),
      repetitive: this.router.looksStuck(task.id),
    };

    void this.judge(ctx)
      .then((verdict) => this.apply(task, verdict))
      .catch((err: unknown) => {
        // 判官自己挂了不能把任务搞挂，退回阈值提醒
        const message = err instanceof Error ? err.message : String(err);
        this.remindOnce(task, idleMs);
        this.onVerdict?.(task, { verdict: "continue", reason: `监督者不可用：${message}` });
      })
      .finally(() => {
        this.reviewing.delete(task.id);
      });
  }

  private apply(task: Task, verdict: WatchdogVerdict): void {
    const current = this.router.getTask(task.id);
    // 判决出来时任务可能已经结束/被换掉，别对空气下手
    if (!current || current.status !== "running") return;

    if (verdict.verdict === "abort") {
      // 判官中止同样是系统行为：byPerson: false，不置 stoppedByPerson
      if (this.router.abortTask(task.id, verdict.reason, { byPerson: false })) {
        this.onAbort?.(current);
        this.onVerdict?.(current, verdict);
      }
      return;
    }

    if (verdict.verdict === "steer" && verdict.note) {
      // 立即注入到下一步；不排队，因为排在这轮之后对「正在跑偏」毫无用处
      this.router.guideTask(task.id, verdict.note);
      this.onVerdict?.(current, verdict);
      return;
    }

    this.onVerdict?.(current, verdict);
  }
}
