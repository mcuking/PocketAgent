/**
 * Watchdog —— 外部控制循环
 *
 * 对应 Super-agent 的「主动触发与运行环境」中的监督组件：
 * 周期性扫描任务状态，把卡住/失败的重新分配，坏了的自愈。
 * 这是「主动性」的一部分：不等人来问，自己盯着进展。
 */

import type { Router } from "./router.js";
import type { Task } from "./types.js";

export interface WatchdogOptions {
  router: Router;
  intervalMs?: number;
  /** 超过这个毫秒数仍无进展的任务视为卡住 */
  stuckMs?: number;
  /** 卡住时的上报回调；不提供则退回 console.warn */
  onStuck?: (task: Task, idleMs: number) => void;
}

export class Watchdog {
  private router: Router;
  private intervalMs: number;
  private stuckMs: number;
  private onStuck?: (task: Task, idleMs: number) => void;
  private timer?: ReturnType<typeof setInterval>;

  constructor(opts: WatchdogOptions) {
    this.router = opts.router;
    this.intervalMs = opts.intervalMs ?? 5000;
    this.stuckMs = opts.stuckMs ?? 60_000;
    this.onStuck = opts.onStuck;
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
      if (task.status !== "running") continue;
      // 卡住判定：更新久未变化
      if (now - task.updatedAt > this.stuckMs) {
        // 最小闭环：仅标记，由上层决定是否重派（生产可自动重派 Worker）
        this.recover(task);
      }
    }
  }

  private recover(task: Task): void {
    const idleMs = Date.now() - task.updatedAt;
    if (this.onStuck) {
      this.onStuck(task, idleMs);
      return;
    }
    // 没有上层处理器时只做诊断，不篡改状态，避免与 Router 的 workerBusy 记账冲突
    // eslint-disable-next-line no-console
    console.warn(`[watchdog] task ${task.id} 疑似卡住（idle ${idleMs}ms），待重派`);
  }
}
