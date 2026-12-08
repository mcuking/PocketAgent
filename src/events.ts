/**
 * 事件分发层
 *
 * 对应 Super-agent 的架构第二层「事件分发」。核心是两级 Filter：
 *  1. 程序层快路径（Filter）：规则决定，几乎零成本；
 *  2. 语义层慢路径（SemanticFilter）：需要模型协助判断意图时才走。
 * 过滤后的"相关事件"由 Thread 订阅，直通到对应任务。
 */

import type { AgentEvent } from "./types.js";

/** 程序层过滤器：纯规则、同步、无关模型 */
export type ProgramFilter = (event: AgentEvent) => boolean;

/** 语义层过滤器：需要模型判断意图（异步、较慢） */
export type SemanticFilter = (event: AgentEvent) => Promise<boolean>;

/**
 * 程序层准入结论，对应文章的 Fast Path / Slow Path：
 *  - admit   进入后续流程（有订阅者直投，没有就交模型）
 *  - observe 只记进观测环，不投递、不唤醒模型（例如自己被抄送的群消息）
 *  - ignore  确定是噪音，直接丢弃
 */
export type Admission = "admit" | "observe" | "ignore";

export interface Subscription {
  id: string;
  /** 该订阅关心哪个 thread（缺省则监听全部） */
  threadId?: string;
  program?: ProgramFilter;
  semantic?: SemanticFilter;
  /** 命中后把事件投递到这里的回调 */
  deliver: (event: AgentEvent) => void | Promise<void>;
}

/**
 * EventBus —— 事件分发的中枢。
 * 所有事件先进这里，经两级过滤后路由到订阅者（Thread/Task）。
 */
export class EventBus {
  private subscriptions: Subscription[] = [];

  subscribe(sub: Subscription): () => void {
    this.subscriptions.push(sub);
    return () => {
      this.subscriptions = this.subscriptions.filter((s) => s.id !== sub.id);
    };
  }

  /** 某个 Thread 上已有的订阅（多对多：同一 Thread 可被多个订阅者关心） */
  subscriptionsFor(threadId?: string): Subscription[] {
    if (!threadId) return [];
    return this.subscriptions.filter((s) => !s.threadId || s.threadId === threadId);
  }

  get size(): number {
    return this.subscriptions.length;
  }

  /** 分发一条事件：先程序层过滤，命中再决定是否要过语义层 */
  async dispatch(event: AgentEvent): Promise<void> {
    for (const sub of this.subscriptions) {
      if (sub.threadId && sub.threadId !== event.threadId) continue;
      if (sub.program && !sub.program(event)) continue;
      if (sub.semantic) {
        const relevant = await sub.semantic(event);
        if (!relevant) continue;
      }
      await sub.deliver(event);
    }
  }
}

/** 事件 id 生成器（简单递增 + 时间戳，够用即可） */
let seq = 0;
export function createEvent(
  source: AgentEvent["source"],
  text: string,
  extra?: Partial<AgentEvent>,
): AgentEvent {
  return {
    id: `evt_${Date.now()}_${seq++}`,
    source,
    text,
    createdAt: Date.now(),
    ...extra,
  };
}
