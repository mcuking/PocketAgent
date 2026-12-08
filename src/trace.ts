/**
 * 任务进展留痕
 *
 * 阈值型监工只能数「多久没动」，看不出「一直在动但方向错了」。
 * 要让监督者（尤其是模型化的 Watchdog）判断有没有实质进展，得先有事实：
 * 这个任务到底调了什么工具、拿到什么、有没有产出。
 *
 * 这里只记骨架，不记全文：工具名 + 一句摘要 + 截断后的输出。
 * 完整输出仍在工具结果与作业里，按需再查。
 */

export type TraceKind = "tool" | "job" | "note";

export interface TraceEntry {
  at: number;
  kind: TraceKind;
  /** 工具名或标记（run_shell / job / steer …） */
  name: string;
  summary: string;
  /** 截断后的输出；无输出时为空 */
  output?: string;
  /** 工具是否以失败收场 */
  failed?: boolean;
}

const MAX_ENTRIES = 200;
const MAX_OUTPUT = 400;

/** 单个任务的进展记录；超上限时丢最早的，保留最近动作 */
export class TaskTrace {
  private entries: TraceEntry[] = [];
  /** 最近一次「真的做了新事」的时间；原地打转不会推进它 */
  private newAt = 0;

  push(entry: Omit<TraceEntry, "at"> & { at?: number }): void {
    const at = entry.at ?? Date.now();
    const key = `${entry.kind}:${entry.name}:${entry.summary}`;
    // 「新」的判据不是「有动作」，而是「这个动作最近没做过」。
    // 否则反复重试同一条失败命令会被当成一直在推进。
    const recentKeys = this.entries.slice(-8).map((e) => `${e.kind}:${e.name}:${e.summary}`);
    if (!recentKeys.includes(key)) this.newAt = at;
    this.entries.push({
      at,
      kind: entry.kind,
      name: entry.name,
      summary: entry.summary.slice(0, 200),
      output: entry.output ? entry.output.slice(0, MAX_OUTPUT) : undefined,
      failed: entry.failed,
    });
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    }
  }

  all(): TraceEntry[] {
    return [...this.entries];
  }

  /** 最近 n 条（监督者取证用，通常不需要全量） */
  recent(n = 20): TraceEntry[] {
    return this.entries.slice(-n);
  }

  get size(): number {
    return this.entries.length;
  }

  /** 是否只是原地打转：同一工具连续调用且摘要高度重复 */
  looksRepetitive(window = 6): boolean {
    const tail = this.entries.slice(-window).filter((e) => e.kind === "tool");
    if (tail.length < 3) return false;
    const keys = tail.map((e) => `${e.name}:${e.summary}`);
    const unique = new Set(keys);
    return unique.size <= Math.ceil(keys.length / 2);
  }

  get lastAt(): number {
    return this.entries.length ? this.entries[this.entries.length - 1].at : 0;
  }

  /** 距上次实质进展的时间（供 Watchdog 判「在动但没进展」） */
  get lastProgressAt(): number {
    return this.newAt;
  }
}

/** 渲染成监督者提示词里的一段事实 */
export function renderTrace(trace: TraceEntry[], limit = 24): string {
  const slice = trace.slice(-limit);
  if (slice.length === 0) return "（这一轮还没有任何工具动作）";
  return slice
    .map((e, i) => {
      const flag = e.failed ? " 失败" : "";
      const out = e.output ? `\n     输出(${e.output.length}字)：${e.output.replace(/\s+/g, " ").slice(0, 200)}` : "";
      return `${i + 1}. [${e.kind}] ${e.name}${flag} — ${e.summary}${out}`;
    })
    .join("\n");
}
