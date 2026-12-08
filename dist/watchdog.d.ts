/**
 * Watchdog —— 外部控制循环
 *
 * 对应 Super-agent 的「主动触发与运行环境」中的监督组件：
 * 周期性扫描任务状态，把卡住/失败的重新分配，坏了的自愈。
 * 这是「主动性」的一部分：不等人来问，自己盯着进展。
 */
import type { Router } from "./router.js";
export interface WatchdogOptions {
    router: Router;
    intervalMs?: number;
    /** 超过这个毫秒数仍无进展的任务视为卡住 */
    stuckMs?: number;
}
export declare class Watchdog {
    private router;
    private intervalMs;
    private stuckMs;
    private timer?;
    constructor(opts: WatchdogOptions);
    start(): void;
    stop(): void;
    private tick;
    private recover;
}
