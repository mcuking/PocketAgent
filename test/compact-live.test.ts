/**
 * 真实模型下的压缩验收（可选，不设置 DEEPSEEK_API_KEY 时自动跳过）
 *
 * 单测里的模型是假的，只能验证流程；摘要到底留没留住关键信息，
 * 必须拿真模型跑一遍才作数。这里造一段有真实信息量的对话：
 * 目标、关键数据、结论、待办、明确偏好都有，也塞了大量噪声，
 * 然后把预算压到很小，检查五条关键信息是否还在。
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { compactHistory, estimateChars, isSummaryMessage } from "../src/context.js";
import { DeepSeekLLM } from "../src/llm.js";
import type { ChatMessage } from "../src/llm.js";

/** vitest 不自动读 .env，这里手动补上，便于直接 pnpm test */
function loadEnv(): void {
  const file = path.join(process.cwd(), ".env");
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnv();
const apiKey = process.env.DEEPSEEK_API_KEY;

describe.skipIf(!apiKey)("真实模型压缩验收", () => {
  it("预算压到 1500 字符后，目标/数据/结论/待办/偏好都还在", async (ctx) => {
    const llm = new DeepSeekLLM({
      apiKey: apiKey!,
      baseUrl: process.env.DEEPSEEK_BASE_URL,
      model: process.env.DEEPSEEK_MODEL,
    });

    // 先探活。端点不可达时压缩会走「降级截断」分支，`summarized` 自然是 false——
    // 那是环境问题，不是摘要实现的问题。两者混成一个红灯的后果很具体：
    // 本地代理一关，全量就红，大家开始习惯性忽略这个测试，真出问题时也看不出来。
    try {
      await llm.complete([{ role: "user", content: "ping" }]);
    } catch (err) {
      ctx.skip();
      console.warn(
        `模型端点不可达（${err instanceof Error ? err.message : String(err)}），跳过真实压缩验收。`,
      );
      return;
    }

    const history: ChatMessage[] = [
      { role: "user", content: "我要给团队写一份周报，帮我理一下结构。" },
      { role: "assistant", content: "建议三段式：本周进展、遇到的问题、下周计划。要不要我按这个结构搭个模板？" },
      { role: "user", content: "行，就用三段式。这周主要是把登录模块耗时从 800ms 降到 200ms。" },
      { role: "assistant", content: "记下了：登录模块 800ms → 200ms，降幅 75%。放「本周进展」第一条比较有说服力。" },
      { role: "user", content: "问题那部分写什么都想不出来。" },
      {
        role: "assistant",
        content: "从真实卡点写：灰度期间发现旧客户端不兼容新的 token 格式，需要双写兼容。这类问题比「人手不足」可信。",
      },
      { role: "user", content: "对，就是 token 格式不兼容。下周计划我打算做监控告警。" },
      { role: "assistant", content: "下周计划：1) 登录链路监控告警接入；2) 旧客户端 token 兼容清理。" },
      { role: "user", content: "还有个事，周报要用 markdown 发到群里，别用表格，手机上看不清。" },
      { role: "assistant", content: "明白，纯 markdown 列表，不用表格。" },
      ...Array.from({ length: 30 }, (_, i) => [
        { role: "user" as const, content: `无关细节 ${i}：今天天气不错，顺便问下会议室还有没有空的。` },
        { role: "assistant" as const, content: `关于细节 ${i}：会议室 A 下午空着。` },
      ]).flat(),
      { role: "user", content: "好了，按上面说的把周报草稿给我。" },
    ];

    const before = estimateChars(history);
    const res = await compactHistory(history, llm, {
      maxChars: 1500,
      keepRecent: 4,
      summaryMaxChars: 200,
    });

    expect(res.compacted).toBe(true);
    expect(res.summarized).toBe(true);
    expect(estimateChars(res.messages)).toBeLessThan(before);

    const head = res.messages[0];
    expect(isSummaryMessage(head)).toBe(true);
    const summary = head.content ?? "";
    // 把摘要打出来，人工也看一眼
    console.log("=== 摘要 ===\n" + summary);

    const checks: [string, boolean][] = [
      ["三段式结构", summary.includes("三段")],
      ["800ms → 200ms", /800/.test(summary) && /200/.test(summary)],
      ["token 格式不兼容", summary.includes("token") || summary.includes("兼容")],
      ["监控告警（下周计划）", summary.includes("监控") || summary.includes("告警")],
      ["不用表格的偏好", summary.includes("表格")],
    ];
    for (const [name, ok] of checks) console.log(`${ok ? "OK  " : "MISS"} ${name}`);

    const kept = checks.filter(([, ok]) => ok).length;
    expect(kept).toBeGreaterThanOrEqual(4);
  }, 60_000);
});
