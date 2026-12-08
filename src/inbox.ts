/**
 * 消息账本 —— 让"这条是在回哪一句"可查
 *
 * 纯对话数组有个绕不过去的缺陷：压缩之后、跨会话之后，模型手里只剩「用户说 / 我说」，
 * 分不清哪句话在回应哪句话。真实场景里这很致命——群里十条消息交叉着说，
 * 用户回一句"就按刚才那个来"，"刚才那个"指的是哪条，数组里已经看不出来了。
 *
 * 所以每条消息都留一个 id 和一个"回复了谁"的指针。它不是聊天记录，是**引用骨架**：
 * 正文可以压缩、可以只留主干，但骨架上挂着的东西永远能顺着指针找回来。
 *
 * 三条约束，都是为了不把它做成第二个存储引擎：
 *
 *  1. 只读不写回。它不参与上下文拼装，模型要细节得显式调 read_message。
 *     ——它不参与拼装，就不会撑爆窗口，也就不用跟着压缩策略一起改。
 *  2. 有界。超过上限丢最老的；丢的时候顺手把指向它的指针留着（悬空），
 *     查的时候明确说"这条已经不在了"，而不是假装没这条消息。
 *  3. id 用来源的 id。`triggerId` 就是 IM 的 messageId，重投不变，
 *     所以两条链路（幂等去重、引用追溯）能用同一个 id，不需要映射表。
 */

import type { AgentEvent, EventSource } from "./types.js";

export interface MessageRecord {
  /** 系统内的消息 id：优先用来源给的 triggerId，否则生成 */
  id: string;
  threadId: string;
  source: EventSource;
  sender?: string;
  text: string;
  at: number;
  /** 它回复的是哪条消息的 id（IM 的 reply、邮件的 In-Reply-To） */
  replyTo?: string;
  /** 是自己发的还是别人发的；自己发的不进上下文，但可以被引用 */
  outgoing?: boolean;
}

/** 默认留 500 条：够覆盖一次长会话的引用链，又不至于把内存当成数据库用 */
export const DEFAULT_INBOX_SIZE = 500;

export class Inbox {
  private records = new Map<string, MessageRecord>();
  /** 最近若干条（按到达顺序），用于淘汰与"这个会话最近说了什么" */
  private order: string[] = [];
  /** 找不到的 id 也要记住，才能明确回答"这条已经被挤掉了"而不是"没这条" */
  private evicted = new Set<string>();

  constructor(private readonly max = DEFAULT_INBOX_SIZE) {}

  add(record: MessageRecord): MessageRecord {
    const existing = this.records.get(record.id);
    if (existing) return existing; // 同 id 重投：保留先到的那份，时间戳不跳
    this.records.set(record.id, record);
    this.order.push(record.id);
    while (this.order.length > this.max) {
      const gone = this.order.shift()!;
      this.records.delete(gone);
      this.evicted.add(gone);
      // 避免 evicted 无界增长
      if (this.evicted.size > this.max) {
        const first = this.evicted.values().next().value;
        if (first) this.evicted.delete(first);
      }
    }
    return record;
  }

  /** 从事件里登记一条消息，返回它的 id */
  record(event: AgentEvent, outgoing = false): string {
    const id = event.triggerId ?? event.id;
    this.add({
      id,
      threadId: event.threadId ?? "default",
      source: event.source,
      sender: typeof event.meta?.sender === "string" ? event.meta.sender : undefined,
      text: event.text,
      at: event.createdAt || Date.now(),
      replyTo: typeof event.meta?.replyToMessageId === "string" ? event.meta.replyToMessageId : undefined,
      outgoing,
    });
    return id;
  }

  get(id: string): MessageRecord | undefined {
    return this.records.get(id);
  }

  /** 这条消息有没有、是不是被挤掉了——查引用链时要能分清这两种情况 */
  status(id: string): "ok" | "evicted" | "missing" {
    if (this.records.has(id)) return "ok";
    return this.evicted.has(id) ? "evicted" : "missing";
  }

  /**
   * 沿"回复了谁"向上追。
   *
   * 返回从最新到最老的顺序，`gap` 记录链条断在哪里（被挤掉/不存在）。
   * 断链必须显式说明：否则模型会以为上面就没有了，把半条链当全链。
   */
  chain(id: string, depth = 5): { records: MessageRecord[]; gap?: { at: string; why: string } } {
    const records: MessageRecord[] = [];
    let cursor: string | undefined = id;
    let gap: { at: string; why: string } | undefined;
    for (let i = 0; i < depth && cursor; i++) {
      const rec = this.records.get(cursor);
      if (!rec) {
        const why = this.status(cursor);
        gap = { at: cursor, why: why === "evicted" ? "这条已经被挤出账本了" : "账本里没有这条消息" };
        break;
      }
      records.push(rec);
      cursor = rec.replyTo;
    }
    return gap ? { records, gap } : { records };
  }

  /** 反向：谁回复了这条消息（只看一层，够判断"大家围着哪句在说"） */
  repliesTo(id: string): MessageRecord[] {
    return [...this.records.values()].filter((r) => r.replyTo === id);
  }

  /** 某个会话最近的消息（新的在前） */
  recent(threadId: string, limit = 6): MessageRecord[] {
    const out: MessageRecord[] = [];
    for (let i = this.order.length - 1; i >= 0 && out.length < limit; i--) {
      const rec = this.records.get(this.order[i]);
      if (rec && rec.threadId === threadId) out.push(rec);
    }
    return out;
  }

  /** 渲染一条消息，带 id 与回复指针，供 read_message 与提醒块共用 */
  static render(rec: MessageRecord): string {
    const who = rec.outgoing ? "我" : rec.sender ?? rec.source;
    const at = new Date(rec.at).toLocaleTimeString("zh-CN", { hour12: false });
    const reply = rec.replyTo ? `（回复 ${rec.replyTo}）` : "";
    return `[${rec.id}] ${at} ${who}${reply}：${rec.text}`;
  }

  size(): number {
    return this.records.size;
  }
}
