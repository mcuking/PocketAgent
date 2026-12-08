/**
 * 中途指示队列
 *
 * 「追加要求」有两种完全不同的语义，混在一起就会出错：
 *
 *  - 排队（queue）：同一会话里排在当前任务之后，等这轮跑完再处理。
 *    适合用户补充的新事实、新需求。Router 的 steerTask 走这条。
 *  - 立即注入（now）：不打断当前步，但下一步就能看到。
 *    适合「你已经偏离目标了」「别再试这个命令了」这类纠偏。
 *
 * 这里实现后者。Agent 循环每一步开始时 drain 一次，把攒下的指示作为
 * 一条 user 消息塞进上下文——它不需要中断正在跑的这一步，但要抢在
 * 模型下一步决策之前生效。
 */

export class GuidanceQueue {
  private items: { text: string; at: number }[] = [];

  push(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.items.push({ text: trimmed, at: Date.now() });
  }

  /** 取走全部指示；没有则返回空数组 */
  drain(): string[] {
    if (this.items.length === 0) return [];
    const out = this.items.map((i) => i.text);
    this.items = [];
    return out;
  }

  get pending(): number {
    return this.items.length;
  }
}

/** 注入上下文时的固定抬头：让模型清楚这是执行期间追加的，不是新任务 */
export const GUIDANCE_HEADER =
  "【中途指示（在你执行期间提出，不是新任务）】请据此调整做法；如果与已做的事冲突，以这里为准。";
