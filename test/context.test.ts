import { describe, it, expect } from "vitest";
import {
  compactHistory,
  estimateChars,
  isSummaryMessage,
  SUMMARY_PREFIX,
  DEFAULT_BUDGET,
} from "../src/context.js";
import { Router } from "../src/router.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import type { ChatMessage, LLM } from "../src/llm.js";
import type { Task } from "../src/types.js";
import type { WorkerHandle } from "../src/worker.js";

/** 记录调用次数的摘要模型 */
function summaryLLM(text = "用户在整理周报，已确认按三段式写。") {
  const calls: ChatMessage[][] = [];
  const llm: LLM = {
    async complete(messages: ChatMessage[]) {
      calls.push(messages);
      return text;
    },
  };
  return { llm, calls };
}

/** 造一对 QA */
function pair(i: number, size = 100): ChatMessage[] {
  return [
    { role: "user", content: `第${i}个问题：` + "问".repeat(size) },
    { role: "assistant", content: `第${i}个回答：` + "答".repeat(size) },
  ];
}

function manyPairs(n: number, size = 100): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < n; i++) out.push(...pair(i, size));
  return out;
}

describe("体积估算", () => {
  it("把 content 与 tool_calls 都算进去", () => {
    const msgs: ChatMessage[] = [
      { role: "user", content: "12345" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }],
      },
    ];
    expect(estimateChars(msgs)).toBe(5 + JSON.stringify(msgs[1].tool_calls).length);
  });

  it("空数组是 0", () => {
    expect(estimateChars([])).toBe(0);
  });
});

describe("摘要识别", () => {
  it("只认固定前缀", () => {
    expect(isSummaryMessage({ role: "user", content: SUMMARY_PREFIX + "\n摘要" })).toBe(true);
    expect(isSummaryMessage({ role: "user", content: "普通问题" })).toBe(false);
    expect(isSummaryMessage({ role: "assistant", content: null })).toBe(false);
  });
});

describe("上下文压缩", () => {
  it("没超预算就原样返回，一次模型都不调", async () => {
    const { llm, calls } = summaryLLM();
    const history = manyPairs(3, 20);
    const res = await compactHistory(history, llm);
    expect(res.compacted).toBe(false);
    expect(res.messages).toBe(history);
    expect(calls).toHaveLength(0);
  });

  it("超预算时把老对话压成摘要，最近几轮原样保留", async () => {
    const { llm, calls } = summaryLLM();
    const history = manyPairs(30, 500); // 30 对 × 1000 字 ≈ 30000 字，超 24000
    const res = await compactHistory(history, llm);

    expect(res.compacted).toBe(true);
    expect(res.summarized).toBe(true);
    expect(calls).toHaveLength(1);
    expect(res.dropped).toBeGreaterThan(0);

    // 头部是摘要，后面是最近若干条
    expect(isSummaryMessage(res.messages[0])).toBe(true);
    expect(res.messages[0].content).toContain("三段式");
    expect(res.messages).toHaveLength(1 + DEFAULT_BUDGET.keepRecent);
    // 最近的对话必须还在
    expect(res.messages.at(-1)!.content).toContain("第29个回答");
    // 压缩后体积确实降下来了
    expect(estimateChars(res.messages)).toBeLessThan(estimateChars(history));
  });

  it("再压一次会带上上一份摘要重写，不重复堆摘要", async () => {
    const { llm, calls } = summaryLLM("累计摘要");
    const first = await compactHistory(manyPairs(30, 500), llm);
    expect(first.summarized).toBe(true);

    // 在压缩结果上继续聊到再次超预算
    const grown = [...first.messages, ...manyPairs(30, 500).map((m) => ({
      ...m,
      content: (m.content ?? "") + "（续）",
    }))];
    const second = await compactHistory(grown, llm);

    expect(second.compacted).toBe(true);
    // 摘要始终只有一条
    expect(second.messages.filter(isSummaryMessage)).toHaveLength(1);
    // 第二次的输入里应该包含上一份摘要，才叫「带上重写」
    const promptText = calls.at(-1)!.map((m) => m.content ?? "").join("\n");
    expect(promptText).toContain("累计摘要");
  });

  it("模型返回空摘要时退化为截断，不炸", async () => {
    const { llm } = summaryLLM("   ");
    const res = await compactHistory(manyPairs(30, 500), llm);
    expect(res.compacted).toBe(true);
    expect(res.summarized).toBe(false);
    expect(res.messages.some(isSummaryMessage)).toBe(false);
    expect(res.messages).toHaveLength(DEFAULT_BUDGET.keepRecent);
  });

  it("模型抛错时同样退化为截断，任务还能继续", async () => {
    const llm: LLM = {
      async complete() {
        throw new Error("402 余额不足");
      },
    };
    const res = await compactHistory(manyPairs(30, 500), llm);
    expect(res.summarized).toBe(false);
    expect(res.messages.length).toBeGreaterThan(0);
  });

  it("保留段自己就超预算时继续砍，宁可短也不爆窗口", async () => {
    const { llm } = summaryLLM("摘要");
    // 每对标 3000 字，最近 12 条（≈36000 字）本身就远超 24000 的预算
    const history = manyPairs(20, 3000);
    const res = await compactHistory(history, llm);
    expect(res.compacted).toBe(true);
    expect(estimateChars(res.messages)).toBeLessThanOrEqual(DEFAULT_BUDGET.maxChars);
  });

  it("历史条数不足以压缩时不动手（不丢全部上下文）", async () => {
    const { llm } = summaryLLM();
    // 只有 3 条但很长：不够 keepRecent 的量，不能全摘要掉
    const history: ChatMessage[] = [
      { role: "user", content: "长".repeat(30_000) },
      { role: "assistant", content: "长".repeat(30_000) },
      { role: "user", content: "再问一句" },
    ];
    const res = await compactHistory(history, llm);
    expect(res.compacted).toBe(false);
  });
});

describe("Router 接入压缩", () => {
  class EchoWorker implements WorkerHandle {
    readonly id = "w1";
    async run(task: Task): Promise<string> {
      return `答：${task.goal}`;
    }
  }

  it("超过预算后自动压缩，并通知 UI", async () => {
    const { llm, calls } = summaryLLM("已压缩的摘要");
    const notices: { threadId: string; dropped: number }[] = [];
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new EchoWorker()],
      plannerMode: "off",
      contextBudget: { maxChars: 600, keepRecent: 4, summaryMaxChars: 200 },
      onCompact: (threadId, info) => notices.push({ threadId, dropped: info.dropped }),
    });

    // 先灌一段超预算的历史
    const saved = manyPairs(10, 100);
    for (const m of saved) router.getHistory("default");

    const seed = router as unknown as {
      histories: Map<string, ChatMessage[]>;
      sessions?: unknown;
    };
    seed.histories.set("default", [...saved]);

    const task = router.submit("继续", "default");
    await new Promise((r) => setTimeout(r, 60));

    expect(router.getTask(task.id)?.status).toBe("done");
    expect(notices.length).toBe(1);
    expect(notices[0].threadId).toBe("default");
    expect(notices[0].dropped).toBeGreaterThan(0);

    const history = router.getHistory("default");
    expect(history.some(isSummaryMessage)).toBe(true);
    // 摘要只调一次模型；任务本身是 echo worker 不调模型
    expect(calls).toHaveLength(1);
  });

  it("contextBudget: false 时永不压缩", async () => {
    const { llm, calls } = summaryLLM();
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new EchoWorker()],
      plannerMode: "off",
      contextBudget: false,
    });
    const seed = router as unknown as { histories: Map<string, ChatMessage[]> };
    seed.histories.set("default", manyPairs(40, 500));

    const task = router.submit("继续", "default");
    await new Promise((r) => setTimeout(r, 60));

    expect(router.getTask(task.id)?.status).toBe("done");
    expect(calls).toHaveLength(0);
    expect(router.getHistory("default").some(isSummaryMessage)).toBe(false);
  });
});
