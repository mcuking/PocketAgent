/**
 * Router —— 常驻协调中枢（Super-agent 的「统一性」与「统筹性」载体）
 *
 * 职责：
 *  1. 统一承接所有事件（用户/定时/回调）；
 *  2. 事件分发（两级 Filter）到该事件归属的 Thread；
 *  3. 把 Thread 里的意图转成 Task，分派给空闲 Worker 并发执行；
 *  4. 维护长短期记忆、并发上限（人的注意力 ~3-5 个活跃会话）。
 *
 * Router 自身常驻，不绑定任何单次会话。
 */
import { EventBus } from "./events.js";
import type { AgentEvent, Task } from "./types.js";
import type { LLM } from "./llm.js";
import type { WorkerHandle } from "./worker.js";
import type { LongTermMemory, WorkingMemory } from "./memory.js";
export interface RouterOptions {
    llm: LLM;
    longTerm: LongTermMemory;
    working: WorkingMemory;
    workers: WorkerHandle[];
    /** 活跃会话上限（默认 5，对应"人只能同时跟进 3~5 个会话"） */
    maxActiveThreads?: number;
}
export declare class Router {
    readonly eventBus: EventBus;
    private llm;
    private longTerm;
    private working;
    private workers;
    private maxActiveThreads;
    private tasks;
    private threadToTask;
    private workerBusy;
    constructor(opts: RouterOptions);
    /** 统一入口：接收一条事件，走分发 → 建任务 → 派 Worker */
    ingest(event: AgentEvent): Promise<Task>;
    private dispatchToWorker;
    /** 会话收敛：该 thread 下任务都结束就清理工作记忆 */
    private maybeConvergeThread;
    getTask(id: string): Task | undefined;
    listTasks(): Task[];
    /** 便捷入口：直接把一段用户文本当事件投进来 */
    ask(text: string, threadId?: string): Promise<Task>;
}
