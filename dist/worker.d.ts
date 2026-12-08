/**
 * Worker —— 任务执行单元
 *
 * 对应 Super-agent 的「任务执行 Worker」。每个 Worker 是一个隔离的
 * 执行体，串行跑一条 ReAct Loop（观察→思考→行动），通过 start()/stop()
 * 异步工具实现前台响应与后台执行解耦。多个 Worker 并发、互不干扰。
 */
import type { LLM } from "./llm.js";
import type { Task } from "./types.js";
import type { WorkingMemory } from "./memory.js";
export interface WorkerHandle {
    readonly id: string;
    run(task: Task, llm: LLM, memory: WorkingMemory): Promise<string>;
}
export declare class ReActWorker implements WorkerHandle {
    readonly id: string;
    constructor(id: string);
    run(task: Task, llm: LLM, memory: WorkingMemory): Promise<string>;
}
