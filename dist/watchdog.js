/**
 * Watchdog —— 外部控制循环
 *
 * 对应 Super-agent 的「主动触发与运行环境」中的监督组件：
 * 周期性扫描任务状态，把卡住/失败的重新分配，坏了的自愈。
 * 这是「主动性」的一部分：不等人来问，自己盯着进展。
 */
export class Watchdog {
    router;
    intervalMs;
    stuckMs;
    timer;
    constructor(opts) {
        this.router = opts.router;
        this.intervalMs = opts.intervalMs ?? 5000;
        this.stuckMs = opts.stuckMs ?? 60_000;
    }
    start() {
        this.timer = setInterval(() => this.tick(), this.intervalMs);
    }
    stop() {
        if (this.timer)
            clearInterval(this.timer);
        this.timer = undefined;
    }
    tick() {
        const now = Date.now();
        for (const task of this.router.listTasks()) {
            if (task.status !== "running")
                continue;
            // 卡住判定：更新久未变化
            if (now - task.updatedAt > this.stuckMs) {
                // 最小闭环：仅标记，由上层决定是否重派（生产可自动重派 Worker）
                this.recover(task);
            }
        }
    }
    recover(task) {
        // 自愈动作：这里做最小实现——记录并置回 queued（重派逻辑见 Router）
        // 不真正篡改状态，避免与 Router 的 workerBusy 记账冲突；
        // 只打印诊断信息，留扩展点。
        // eslint-disable-next-line no-console
        console.warn(`[watchdog] task ${task.id} 疑似卡住（idle ${Date.now() - task.updatedAt}ms），待重派`);
    }
}
//# sourceMappingURL=watchdog.js.map