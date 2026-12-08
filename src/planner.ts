/**
 * 意图规划 —— Super-agent 的「统筹性」
 *
 * Router 不能只是把每句话原样丢给一个 Worker。真正需要判断的是：
 *   这句话是一个任务，还是好几件事？
 *
 * 两级策略，避免为每句话都付一次模型调用：
 *   1. 启发式（默认）：识别「另外 / 然后 / 顺便 / 再帮我」这类并列标记，
 *      切分后逐段检查是否各自成立。零成本、毫秒级。
 *   2. 模型规划（可选）：启发式拿不准、或用户显式要求时，才调用一次轻量模型
 *      产出结构化任务清单。失败一律回退成单任务，绝不因为规划失败而丢需求。
 */

import type { LLM } from "./llm.js";

export type PlannerMode = "off" | "heuristic" | "llm";

export interface TaskPlan {
  /** 拆分后的子任务目标；单任务时只有一个元素 */
  goals: string[];
  /** 规划来源，便于日志与调试 */
  from: "single" | "heuristic" | "llm";
}

/**
 * 并列标记：这些词引入的是另一件独立的事，可以并行派给两个 Worker。
 */
const PARALLEL_MARKERS = [
  "另外",
  "还有就是",
  "还有一件事",
  "顺便",
  "再帮我",
  "同时帮我",
  "第二件事",
  "最后帮我",
];

/**
 * 顺序标记：后面的句子依赖前面的产物。拆成两个 Worker 会各自重复干一遍，
 * 所以命中就一律当单任务处理。
 */
const SEQUENTIAL_MARKERS = ["然后", "接着"];

/** 后一句引用了前一句的结果，绝不能并行 */
const DEPENDENT_REFS = ["上述", "上面", "刚才", "之前", "结果"];

/** 一段至少要有这么多实字，才认为它是一个独立任务（否则多半是误拆） */
const MIN_SEGMENT = 4;
const MAX_TASKS = 4;

/** 去掉标点与空白，判断这一段到底有没有实际内容 */
function meaningful(text: string, minLen = MIN_SEGMENT): boolean {
  return text.replace(/[\s，。；、,.!?！？~…]/g, "").length >= minLen;
}

/** 是否含顺序/依赖表达：命中就不拆 */
function looksSequential(text: string): boolean {
  if (SEQUENTIAL_MARKERS.some((m) => text.includes(m))) return true;
  // 「先…再…」这类先后关系
  return /先[\s\S]{2,40}?再/.test(text);
}

/** 拆分是否可信：每段都成立，且互不依赖。minLen 由调用方决定（模型给的短句更可信） */
function acceptable(segments: string[], minLen = MIN_SEGMENT): boolean {
  if (segments.length < 2) return false;
  if (!segments.every((s) => meaningful(s, minLen))) return false;
  for (const seg of segments.slice(1)) {
    if (DEPENDENT_REFS.some((r) => seg.includes(r))) return false;
  }
  return true;
}

/**
 * 启发式切分。保守优先：拿不准就返回 null，交给上层当单任务处理。
 */
export function heuristicSplit(text: string): string[] | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // 顺序表达说明是一串前后相依的动作，切成并行任务只会重复劳动
  if (looksSequential(trimmed)) return null;

  // 在「句首」或「，。；」之后出现并列标记的位置切开
  const pattern = new RegExp(
    `(?:^|[，,。；;\\n])\\s*(?:${PARALLEL_MARKERS.join("|")})`,
    "g",
  );
  const cuts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(trimmed)) !== null) {
    // 记录标记本身的起点（去掉前置标点）
    const markerStart = m.index + (m[0].length - m[0].replace(/^[，,。；;\n\s]*/, "").length);
    if (markerStart > 0) cuts.push(markerStart);
    if (cuts.length >= MAX_TASKS - 1) break;
  }
  if (cuts.length === 0) return null;

  const segments: string[] = [];
  let prev = 0;
  for (const cut of cuts) {
    segments.push(trimmed.slice(prev, cut).replace(/[，,。；;\s]+$/, ""));
    prev = cut;
  }
  segments.push(trimmed.slice(prev));

  const cleaned = segments
    .map((s) => {
      const markerPrefix = new RegExp(`^(?:${PARALLEL_MARKERS.join("|")})[，,]?\\s*`);
      return s.replace(markerPrefix, "").trim();
    })
    .filter((s) => s.length > 0);

  return acceptable(cleaned) ? cleaned : null;
}

/** 用模型做规划；任何异常都回退成单任务 */
export async function llmSplit(llm: LLM, text: string, notes?: string[]): Promise<string[] | null> {
  const prompt = [
    "把用户这句话拆成可以【并行、互不依赖】地独立执行的任务清单。",
    "",
    "必须拆（确实是两件互不相干的事）：",
    "- 「查一下明天天气，另外帮我写个周报模板」",
    "",
    "必须不拆（一件事，后面只是约束、格式要求或后续步骤）：",
    "- 「统计文件数，然后把结果整理成一段话」→ 后一句依赖前一句的结果",
    "- 「我叫唐工，记住这个称呼，只回答两个字：收到」→ 同一件事的说明加格式要求",
    "- 「用中文回答」「只回答X」「先…再…」「基于上面…」都是约束或顺序，不是新任务",
    "",
    "规则：",
    "1. 只拆真正独立的事；拿不准就不拆。",
    "2. 最多 4 条，每条是一句可独立执行的祈使句，保留必要细节。",
    '3. 只输出 JSON，形如 {"tasks":["...","..."]}，不要任何解释。',
    "4. 如果只有一件事，输出 {\"tasks\":[\"原句\"]}。",
    notes?.length ? `\n已知上下文：\n${notes.join("\n")}` : "",
    `\n用户：${text}`,
  ].join("\n");

  try {
    const raw = await llm.complete([{ role: "user", content: prompt }]);
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const parsed = JSON.parse(match[0]) as { tasks?: unknown };
    if (!Array.isArray(parsed.tasks)) return null;
    const tasks = parsed.tasks
      .filter((t): t is string => typeof t === "string")
      .map((t) => t.trim())
      .filter((t) => t.length > 0)
      .slice(0, MAX_TASKS);
    // 模型也会过度拆分：结果同样要过独立性检查（模型输出更短，下限放宽到 2）
    return acceptable(tasks, 2) ? tasks : null;
  } catch {
    return null;
  }
}

export interface PlanOptions {
  mode: PlannerMode;
  llm: LLM;
  notes?: string[];
}

/** 统一入口：按模式给出任务清单 */
export async function planTasks(text: string, opts: PlanOptions): Promise<TaskPlan> {
  if (opts.mode === "off") return { goals: [text], from: "single" };

  const heuristic = heuristicSplit(text);
  if (opts.mode === "heuristic") {
    return heuristic ? { goals: heuristic, from: "heuristic" } : { goals: [text], from: "single" };
  }

  // llm 模式：启发式已经能明确切开时，不再花一次模型调用
  if (heuristic) return { goals: heuristic, from: "heuristic" };
  const byModel = await llmSplit(opts.llm, text, opts.notes);
  return byModel ? { goals: byModel, from: "llm" } : { goals: [text], from: "single" };
}
