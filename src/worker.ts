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

/** ReAct Loop 的最大步数，防止死循环 */
const MAX_STEPS = 8;

export class ReActWorker implements WorkerHandle {
  readonly id: string;

  constructor(id: string) {
    this.id = id;
  }

  async run(task: Task, llm: LLM, memory: WorkingMemory): Promise<string> {
    const system = `你是 PocketAgent 的一个任务执行 Worker。
任务目标：${task.goal}
请用「观察→思考→行动→观察」的循环推进，直到目标达成或明确无法推进。
每一步只输出一个短决策。若需要调用工具，用一行 JSON 描述：{"tool":"<名字>","args":{...}}。
若已达成目标，输出：DONE <最终结果摘要>。`;

    const history = [system];
    let step = 0;
    let lastResult = "";

    while (step < MAX_STEPS) {
      step++;
      const reply = await llm.complete(
        history.map((c, i) =>
          i === 0
            ? { role: "system" as const, content: c }
            : { role: "user" as const, content: c },
        ),
      );

      history.push(reply);

      if (reply.trim().startsWith("DONE")) {
        lastResult = reply.trim().slice(4).trim();
        break;
      }

      // 简化：未到 DONE 就记录一次观察，继续下一轮
      memory.set(task.threadId, `step:${step}`, reply);
      lastResult = reply;
    }

    const final = lastResult || "(未产出结果)";
    memory.set(task.threadId, "result", final);
    return final;
  }
}
