/**
 * 上下文压缩（Inline & Spill）
 *
 * 问题：会话是连续的，但模型窗口不是无限的。之前 Router 用的是
 * `history.slice(-24)` —— 按**条数**硬截，于是有两种翻车方式：
 *   1. 24 条都很长时依然可能爆窗口；
 *   2. 24 条之前的对话静默消失，用户说「接着刚才那个」就直接失忆。
 *
 * 做法：按**体积**判断，超了才动手；动手不是删，而是把早已聊完的那段
 * 压成一段摘要**内联**回上下文（inline），把用户的目标、结论、待办留下；
 * 摘要本身是幂等的——下次再压会带上上一份摘要一起重写，不会越滚越长。
 *
 * 刻意不做的事：
 *   - 不估算精确 token（各模型分词器不同），按字符体积给保守阈值；
 *   - 摘要失败不抛错，退回「只留最近几条」，绝不让压缩把任务搞挂；
 *   - 不用额外的向量库，摘要是纯文本，坏了肉眼能看出来。
 */

import type { ChatMessage, LLM } from "./llm.js";

/** 摘要消息的固定前缀，用于识别与幂等合并 */
export const SUMMARY_PREFIX = "【早期对话摘要（自动压缩，当作已发生的事实）】";

export interface ContextBudget {
  /** 内联上下文的总字符上限，超过就压缩 */
  maxChars: number;
  /** 压缩时保留最近多少条原始对话（保证即时上下文不丢） */
  keepRecent: number;
  /** 摘要点求模型控制在这个字数内 */
  summaryMaxChars: number;
}

export const DEFAULT_BUDGET: ContextBudget = {
  maxChars: 24_000,
  keepRecent: 12,
  summaryMaxChars: 300,
};

/** 粗估体积：中文字符约 1 token/字，英文约 4 字符/token，这里只关心量级 */
export function estimateChars(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += m.content?.length ?? 0;
    if (m.images?.length) total += m.images.length * 1000;
    if (m.tool_calls) total += JSON.stringify(m.tool_calls).length;
  }
  return total;
}

export function isSummaryMessage(m: ChatMessage): boolean {
  return typeof m.content === "string" && m.content.startsWith(SUMMARY_PREFIX);
}

export interface CompactResult {
  messages: ChatMessage[];
  /** 是否真的动了手 */
  compacted: boolean;
  /** 被移出内联的原始条数 */
  dropped: number;
  /** 是否成功生成了新摘要；false 表示只是保守截断 */
  summarized: boolean;
}

/** 单条转录渲染时的截断上限，避免把几十 KB 的工具输出再喂一遍给模型 */
const TRANSCRIPT_ITEM_MAX = 400;

function renderTranscript(messages: ChatMessage[]): string {
  return messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => {
      const text = (m.content ?? "").replace(/\s+/g, " ").trim();
      const clipped =
        text.length > TRANSCRIPT_ITEM_MAX ? text.slice(0, TRANSCRIPT_ITEM_MAX) + "…" : text;
      return `${m.role === "user" ? "用户" : "助理"}：${clipped}`;
    })
    .join("\n");
}

const SUMMARY_INSTRUCTION = `你要把一段对话压缩成摘要，供之后继续对话的人读取。只输出摘要正文，不要任何解释或前后缀。

必须保留：
- 用户做这件事的目标，以及明确表达过的偏好与约束
- 已经得出的结论、关键数据、被确认的事实
- 尚未完成的待办，以及下一步该怎么走
- 用户纠正过的错误（不要重犯）

可以丢弃：
- 客套话、重复确认
- 已被推翻的中间尝试与失败排查过程
- 与结论无关的过程性细节`;

/**
 * 按预算压缩历史。未超预算时原样返回，不调模型（零成本）。
 * 超预算时把老对话交给模型压成摘要，再与最近若干条拼回一条内联上下文。
 */
export async function compactHistory(
  history: ChatMessage[],
  llm: LLM,
  budget: ContextBudget = DEFAULT_BUDGET,
): Promise<CompactResult> {
  const unchanged: CompactResult = { messages: history, compacted: false, dropped: 0, summarized: false };
  if (estimateChars(history) <= budget.maxChars) return unchanged;

  // 已有的摘要先摘出来，稍后与新被移出的对话合并重写（幂等的关键）
  const previous = history.find(isSummaryMessage);
  const previousText = previous ? (previous.content ?? "").slice(SUMMARY_PREFIX.length).trim() : "";

  const rest = history.filter((m) => !isSummaryMessage(m));
  if (rest.length <= budget.keepRecent) return unchanged;

  let keep = rest.slice(-budget.keepRecent);
  const older = rest.slice(0, -budget.keepRecent);
  if (older.length === 0) return unchanged;

  // 极端情况：保留段自己就超预算，继续往前砍，宁可只剩最近一轮也别爆窗口
  while (keep.length > 1 && estimateChars(keep) > budget.maxChars * 0.7) {
    keep = keep.slice(1);
  }

  const transcript = [previousText, renderTranscript(older)].filter(Boolean).join("\n");
  if (!transcript.trim()) return unchanged;

  try {
    const summary = (
      await llm.complete([
        { role: "system", content: SUMMARY_INSTRUCTION },
        {
          role: "user",
          content: `请把下面这段对话压缩成不超过 ${budget.summaryMaxChars} 字的摘要：\n\n${transcript}`,
        },
      ])
    ).trim();

    if (!summary) throw new Error("模型返回了空摘要");

    const head: ChatMessage = {
      role: "user",
      content: `${SUMMARY_PREFIX}\n${summary}`,
    };
    return { messages: [head, ...keep], compacted: true, dropped: older.length, summarized: true };
  } catch {
    // 摘要失败不能让任务挂掉：退化成保守截断，用户还能继续说话
    return {
      messages: keep,
      compacted: true,
      dropped: older.length + (previous ? 1 : 0),
      summarized: false,
    };
  }
}
