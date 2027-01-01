/**
 * 投机执行 —— 先把活干了，再问要不要
 *
 * 很多请求的"意图"是清楚的，问的只是"要不要现在办"。等用户点头再开工，
 * 快的场景里省不了几秒，慢的场景（跑构建、查日志、翻半小时文档）里，
 * 那几分钟全浪费在等人回消息上。
 *
 * 所以让它在后台先干。但投机有一条铁律：**没被采用的活不许产生副作用**。
 * 一旦结果已经落地（文件改了、消息发出去了、分支推了），"不采用"就成了撒谎。
 *
 * 这条铁律决定了这里的形状：
 *
 *  1. 结果暂存，不直投。干完的东西留在账本里，什么都不算数——不写进会话历史，
 *     不当作任务结果交给用户，只留一条"草稿好了"的提示。
 *  2. 采用才落账。adopt 之后才变成正式结果；否则一直悬着。
 *  3. 撤销是默认结局。超过 TTL 没人要，就丢掉，不留悬念、不占内存。
 *  4. 草稿有 id，能被引用。用户过两小时说"上午那个先算出来吧"，靠 id 还能取回。
 *
 * 至于副作用，靠任务自己声明：只有 `readOnly` 的活才允许投机。
 * 别指望事后能回滚 —— 回滚的逻辑永远比干活的逻辑多。
 */

export interface Draft {
  id: string;
  threadId: string;
  /** 这活原本要做的事 */
  goal: string;
  /** 干它的任务 id，采用后据此把结果转正 */
  taskId: string;
  /** 命中的规则（事后能回答"凭什么先干了"） */
  ruleIds: string[];
  status: "running" | "ready" | "adopted" | "dropped";
  /** 结果正文，只有 ready 之后才有 */
  result?: string;
  /** 起手时间与结果就绪时间 */
  at: number;
  readyAt?: number;
}

/** 草稿默认活 2 小时：够覆盖"我开会回来再看"，又不至于让内存变成垃圾场 */
export const DRAFT_TTL_MS = 2 * 60 * 60_000;

/** 同时最多挂 20 份草稿，超了丢最老的 */
export const DEFAULT_DRAFT_LIMIT = 20;

export class DraftStore {
  private drafts = new Map<string, Draft>();
  private seq = 0;

  constructor(
    private readonly ttlMs = DRAFT_TTL_MS,
    private readonly limit = DEFAULT_DRAFT_LIMIT,
    /** 容量淘汰挤出最老草稿时通知调用方（Router 据此停掉还在跑的关联任务） */
    private readonly onEvict?: (draft: Draft) => void,
  ) {}

  open(input: { threadId: string; goal: string; taskId: string; ruleIds?: string[] }): Draft {
    const draft: Draft = {
      id: `draft_${++this.seq}`,
      threadId: input.threadId,
      goal: input.goal,
      taskId: input.taskId,
      ruleIds: input.ruleIds ?? [],
      status: "running",
      at: Date.now(),
    };
    this.drafts.set(draft.id, draft);
    this.evict();
    return draft;
  }

  /** 活干完了：结果进暂存区，等一个决定 */
  ready(id: string, result: string): Draft | undefined {
    const draft = this.drafts.get(id);
    if (!draft || draft.status !== "running") return undefined;
    draft.status = "ready";
    draft.result = result;
    draft.readyAt = Date.now();
    return draft;
  }

  /** 活本身失败了：草稿作废，别留一个永远等不到结果的空壳 */
  fail(id: string): void {
    this.drafts.delete(id);
  }

  /** 采用：转正。返回草稿，调用方负责把结果落到正式账上 */
  adopt(id: string): Draft | undefined {
    const draft = this.drafts.get(id);
    if (!draft || draft.status !== "ready") return undefined;
    draft.status = "adopted";
    this.drafts.delete(id); // 转正之后不再算草稿（结果已经归正式任务）
    return draft;
  }

  drop(id: string): Draft | undefined {
    const draft = this.drafts.get(id);
    if (!draft) return undefined;
    draft.status = "dropped";
    this.drafts.delete(id);
    return draft;
  }

  get(id: string): Draft | undefined {
    return this.drafts.get(id);
  }

  byTask(taskId: string): Draft | undefined {
    return [...this.drafts.values()].find((d) => d.taskId === taskId);
  }

  list(): Draft[] {
    return [...this.drafts.values()].sort((a, b) => a.at - b.at);
  }

  /** 超期的丢掉：没人要的草稿不该一直占着位置，也不该被当成还能用的东西 */
  expire(now = Date.now()): Draft[] {
    const gone: Draft[] = [];
    for (const [id, draft] of [...this.drafts]) {
      const since = draft.readyAt ?? draft.at;
      if (now - since >= this.ttlMs) {
        draft.status = "dropped";
        this.drafts.delete(id);
        gone.push(draft);
      }
    }
    return gone;
  }

  private evict(): void {
    while (this.drafts.size > this.limit) {
      const oldest = this.list()[0];
      if (!oldest) return;
      oldest.status = "dropped";
      this.drafts.delete(oldest.id);
      // 被挤出去的草稿可能还在后台跑：交给调用方把任务停掉，别白烧算力
      this.onEvict?.(oldest);
    }
  }
}

/** 面板一行：`draft_3 [ready] 查昨天 5xx 的日志（等确认）` */
export function renderDraft(draft: Draft): string {
  const state = draft.status === "ready" ? "等确认" : draft.status === "running" ? "在跑" : draft.status;
  return `${draft.id} [${state}] ${draft.goal.replace(/\s+/g, " ").slice(0, 48)}`;
}
