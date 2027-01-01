/**
 * 后台无感记忆提炼与纠偏学习器（MemoryExtractor）—— P9
 *
 * 解决「模型想起来调 update_memory 才记，不调就全丢」的痛点：
 *  1. 对话后隐式提炼（`extractFromExchange`）：用轻量 `fast` 模型在后台异步扫描本轮对话，
 *     只提取高价值、跨会话成立的个人画像（L1）、重要经历/决定（L2）、人物与偏好（L3）；
 *  2. 纠偏转长期规则（`learnFromSteer`）：当用户打断纠正（`steer`）或批评输出风格时，
 *     自动分辨「仅针对这件活的临时改动」与「以后都要遵守的习惯准则」，后者沉淀入库；
 *  3. 演化对齐：把已有相近记忆的 `key` 一并喂给提炼器，用户改口新习惯时自动命中旧 `key`
 *     触发 `supersede`，绝不让新旧两条相反的偏好同时留在有效集里。
 */

import type { ChatMessage, LLM } from "./llm.js";
import type { MemoryScope } from "./memory.js";
import {
  type MemoryLayer,
  type PersonalMemoryRecord,
  type PersonalMemoryStore,
  type UpsertMemoryResult,
} from "./memory-store.js";

export interface ExtractedCandidate {
  layer: MemoryLayer;
  category: string;
  key: string;
  content: string;
  tags?: string[];
  supersedesKey?: string;
  /** global 表示跨项目都成立的个人特征；project 表示仅对当前项目生效 */
  scopeLevel?: "global" | "project";
}

export interface MemoryExtractorOptions {
  llm: LLM;
  store: PersonalMemoryStore;
  /** 提炼落库后通知（供日志、测试或 UI 轻提示） */
  onExtracted?: (results: UpsertMemoryResult[]) => void;
  /**
   * 已有 run_memory 长期指令（instructions.md）列表（可选）。
   * 提炼提示附上该列表，要求模型对已被指令覆盖的沟通规则输出 []，
   * 不再把同一句子重复写入 L1 persona（双层长期指令去重的提炼侧）。
   */
  listInstructions?: () => string[];
}

const TRIVIAL_UTTERANCE =
  /^(你好|嗨|hi|hello|谢谢|多谢|好的|好|ok|okay|明白|知道了|收到|继续|嗯|哈哈|测试|ping|\d+)$/i;

/**
 * 程序层快筛：明显不含个人事实/偏好/事件的超短寒暄直接跳过，零模型调用开销。
 */
export function shouldAttemptExtraction(userText: string): boolean {
  const clean = userText.trim();
  if (clean.length < 4) return false;
  if (clean.startsWith("/")) return false;
  if (TRIVIAL_UTTERANCE.test(clean)) return false;
  return true;
}

/** 从模型输出中稳健剥出 JSON 数组（兼容模型偶尔包一层 ```json 代码块） */
export function parseExtractedJson(raw: string): ExtractedCandidate[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("[");
  const end = candidate.lastIndexOf("]");
  if (start < 0 || end < start) return [];

  try {
    const arr = JSON.parse(candidate.slice(start, end + 1));
    if (!Array.isArray(arr)) return [];
    const out: ExtractedCandidate[] = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const layer = String(obj.layer ?? "").trim();
      if (layer !== "persona" && layer !== "episodic" && layer !== "semantic") continue;
      const key = String(obj.key ?? "").trim();
      const content = String(obj.content ?? "").trim();
      if (!key || !content) continue;
      const category = String(obj.category ?? "").trim() || "fact";
      const tags = Array.isArray(obj.tags)
        ? obj.tags.map((t) => String(t).trim()).filter(Boolean)
        : undefined;
      const supersedesKey =
        typeof obj.supersedesKey === "string" && obj.supersedesKey.trim()
          ? obj.supersedesKey.trim()
          : undefined;
      const scopeLevel = obj.scopeLevel === "project" ? "project" : "global";
      out.push({ layer, category, key, content, tags, supersedesKey, scopeLevel });
    }
    return out;
  } catch {
    return [];
  }
}

const EXTRACT_SYSTEM_PROMPT = `你是个人助理的「长期记忆提炼器」。阅读一段【用户】与【助理】的对话，判断其中是否包含值得跨会话长期记住的个人信息。

只提取以下三类高价值事实（没有就输出空数组 []，宁缺毋滥）：
1. layer="persona"（L1 核心画像，跨项目通用）：
   - category 取值：identity（身份/职业/背景）、routine（作息/日常习惯）、style（沟通与汇报风格偏好）、boundary（明确讨厌或禁止的做法）、focus（近期阶段目标/主线事项，如离职交接、备考、健身计划）
2. layer="episodic"（L2 重要经历与决定）：
   - category 取值：decision（做出的重要决定）、event（关键生活或工作事件）、commitment（明确提到的待办约定/里程碑）
3. layer="semantic"（L3 人物关系、具体偏好与项目约定）：
   - category 取值：person（提到的同事/家人/朋友及其角色、性格、协作偏好，key 形如 person/姓名）、preference（饮食/出行/消费/工具等具体偏好）、project（仅限某项目的技术约定，设 scopeLevel="project"）、fact（其他稳定个人事实）

严格禁令：
- 绝不记录一次性的临时指令细节（如"查看 package.json 版本"、"统计目录文件数"、"帮我翻译这句话"）。
- 绝不编造用户没说过的推断。
- 如果新信息是对【已有记忆】中某一条的改变、更新或纠正，必须复用那条已有记忆的 key（或在 supersedesKey 中填旧 key），以便系统自动归档旧偏好！

只输出纯 JSON 数组，不要任何解释文字。每项格式：
{"layer":"persona|episodic|semantic","category":"...","key":"简短稳定键如 style/tone 或 person/老张","content":"一句话清晰客观陈述","tags":["关键词"],"supersedesKey":"可选旧key","scopeLevel":"global|project"}`;

const STEER_SYSTEM_PROMPT = `用户在任务执行中途发来了一条「纠偏/调整指令」。请判断这条指令中是否隐含了**今后跨任务也应当遵守的个人偏好、输出风格或禁止项**。

判断标准：
- 如果只是针对当前任务的局部参数修改（如"改成读 README.md"、"只统计 ts 文件"）→ 输出 []。
- 如果体现了用户的通用习惯、风格要求或边界（如"不要写客套话直接给结论"、"给领导的汇报控制在三点以内"、"以后都用 pnpm 不要用 npm"）→ 提炼成长期记忆输出 JSON 数组。

只输出纯 JSON 数组（空则 []），格式同：
[{"layer":"persona|semantic","category":"style|boundary|preference|project","key":"...","content":"...","scopeLevel":"global|project"}]`;

export class MemoryExtractor {
  private readonly llm: LLM;
  private readonly store: PersonalMemoryStore;
  private readonly onExtracted?: (results: UpsertMemoryResult[]) => void;
  private readonly listInstructions?: () => string[];
  /** 串行化后台提炼，避免多轮并发提取在同一个 key 上竞态撞车 */
  private queue: Promise<void> = Promise.resolve();

  constructor(opts: MemoryExtractorOptions) {
    this.llm = opts.llm;
    this.store = opts.store;
    this.onExtracted = opts.onExtracted;
    this.listInstructions = opts.listInstructions;
  }

  /** 等待队列中已挂起的后台提炼跑完（供测试或优雅退出时调用） */
  flush(): Promise<void> {
    return this.queue;
  }

  /** 异步入队提炼一轮对话（前台调用即刻返回，不阻塞回复） */
  scheduleExchange(params: {
    userText: string;
    assistantText?: string;
    threadId?: string;
    scope?: MemoryScope;
  }): void {
    if (!shouldAttemptExtraction(params.userText)) return;
    this.queue = this.queue
      .then(async () => {
        await this.extractFromExchange(params);
      })
      .catch(() => {
        // 后台记忆提炼永远不能搞挂主流程
      });
  }

  /** 异步入队从用户的中途纠偏（steer）中学习长期规则 */
  scheduleSteer(params: {
    note: string;
    taskGoal?: string;
    threadId?: string;
    scope?: MemoryScope;
  }): void {
    if (params.note.trim().length < 4) return;
    this.queue = this.queue
      .then(async () => {
        await this.learnFromSteer(params);
      })
      .catch(() => {});
  }

  async extractFromExchange(params: {
    userText: string;
    assistantText?: string;
    threadId?: string;
    scope?: MemoryScope;
  }): Promise<UpsertMemoryResult[]> {
    if (!shouldAttemptExtraction(params.userText)) return [];

    const existing = this.collectExistingHints(params.userText, params.scope);
    const instructions = this.collectInstructionHints();
    const promptLines = [
      existing.length > 0
        ? `【已有相关记忆（若新信息改变了其中某条，请复用其 key）】\n${existing.join("\n")}\n`
        : "",
      instructions.length > 0
        ? `【已有长期指令（instructions.md，每次运行都会注入）】\n${instructions.map((t) => `- ${t}`).join("\n")}\n` +
          "其中已覆盖的沟通/风格规则每次运行都会注入，不要再提炼进 layer=persona：若本轮唯一可提炼的内容已被这些指令覆盖，直接输出 []。\n"
        : "",
      `【本轮对话】`,
      `用户：${params.userText.slice(0, 2000)}`,
      params.assistantText ? `助理：${params.assistantText.slice(0, 800)}` : "",
    ].filter(Boolean);

    const messages: ChatMessage[] = [
      { role: "system", content: EXTRACT_SYSTEM_PROMPT },
      { role: "user", content: promptLines.join("\n") },
    ];

    const raw = await this.llm.complete(messages);
    const items = parseExtractedJson(raw);
    return this.commitCandidates(items, "implicit", 0.85, params.threadId, params.scope);
  }

  async learnFromSteer(params: {
    note: string;
    taskGoal?: string;
    threadId?: string;
    scope?: MemoryScope;
  }): Promise<UpsertMemoryResult[]> {
    const existing = this.collectExistingHints(params.note, params.scope);
    const userPrompt = [
      existing.length > 0 ? `【已有相关记忆】\n${existing.join("\n")}\n` : "",
      params.taskGoal ? `原任务目标：${params.taskGoal.slice(0, 300)}` : "",
      `用户的纠偏指令：${params.note.slice(0, 1000)}`,
    ]
      .filter(Boolean)
      .join("\n");

    const raw = await this.llm.complete([
      { role: "system", content: STEER_SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ]);
    const items = parseExtractedJson(raw);
    return this.commitCandidates(items, "steer", 1.0, params.threadId, params.scope);
  }

  /** 把一段即将被压缩丢弃的多轮对话做一次兜底提炼，防止老历史压缩后丢掉关键人设事实 */
  async extractFromTranscript(
    transcript: string,
    opts: { threadId?: string; scope?: MemoryScope } = {},
  ): Promise<UpsertMemoryResult[]> {
    if (transcript.trim().length < 20) return [];
    return this.extractFromExchange({
      userText: transcript.slice(0, 3000),
      threadId: opts.threadId,
      scope: opts.scope,
    });
  }

  private collectExistingHints(query: string, scope?: MemoryScope): string[] {
    const personas = this.store.list({ layer: "persona", scope, limit: 15 });
    const related = this.store.search({ query, scope, limit: 10 });
    const merged = new Map<string, PersonalMemoryRecord>();
    for (const m of [...personas, ...related]) merged.set(m.id, m);
    return [...merged.values()]
      .slice(0, 20)
      .map((m) => `- key="${m.key}" (${m.layer}/${m.category}): ${m.content}`);
  }

  /** 已有 run_memory 长期指令文本（供提炼去重）；读取失败时降级为无列表，绝不阻断提炼 */
  private collectInstructionHints(): string[] {
    if (!this.listInstructions) return [];
    try {
      return this.listInstructions().filter((t) => typeof t === "string" && t.trim());
    } catch {
      return [];
    }
  }

  private commitCandidates(
    items: ExtractedCandidate[],
    source: "implicit" | "steer",
    confidence: number,
    threadId?: string,
    scope?: MemoryScope,
  ): UpsertMemoryResult[] {
    const results: UpsertMemoryResult[] = [];
    for (const c of items) {
      const targetScope =
        c.scopeLevel === "project" && scope?.project ? { project: scope.project } : undefined;
      const res = this.store.upsert({
        layer: c.layer,
        category: c.category,
        scope: targetScope,
        key: c.key,
        content: c.content,
        tags: c.tags,
        confidence,
        source,
        sourceThread: threadId,
        supersedesKey: c.supersedesKey,
      });
      results.push(res);
    }
    if (results.length > 0) this.onExtracted?.(results);
    return results;
  }
}
