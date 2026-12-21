/**
 * 个人事务与生活记录中枢（PersonalTodoStore）—— P10
 *
 * 把个人助理最常被交代的三件事落成结构化本地存储（`~/.pocketagent/todos.db`）：
 *  1. `todos`（GTD 待办）：支持工作/生活分区、优先级、截止日期、标签与所属长期目标；
 *  2. `goals`（长期目标）：跨周/跨月目标（如备考、项目里程碑、健身计划），供 P11 目标心跳巡检；
 *  3. `quick_logs`（随手记）：一句话记账（开销金额）、记健康/运动指标、记灵感闪念，支持按天聚合统计。
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: typeof DatabaseSyncType;
};

export type TodoStatus = "pending" | "in_progress" | "done" | "cancelled";
export type TodoPriority = "high" | "medium" | "low";
export type LifeDomain = "work" | "life";

export interface TodoItem {
  id: string;
  title: string;
  notes?: string;
  status: TodoStatus;
  priority: TodoPriority;
  domain: LifeDomain;
  /** ISO 日期或时间，如 2026-12-25 或 2026-12-25T18:00 */
  dueAt?: string;
  goalId?: string;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export type GoalStatus = "active" | "paused" | "completed";

export interface PersonalGoal {
  id: string;
  title: string;
  description?: string;
  domain: LifeDomain;
  status: GoalStatus;
  /** 0 ~ 100 进度百分比 */
  progress: number;
  targetDate?: string;
  /** 每隔几天主动巡检一次进展（供 P11 目标心跳使用，默认 3 天） */
  checkEveryDays: number;
  lastCheckedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface QuickLogEntry {
  id: string;
  /** 分类：expense（记账）/ health（运动饮食体重）/ idea（灵感）/ note（随记） */
  category: string;
  summary: string;
  amount?: number;
  unit?: string;
  happenedAt: number;
  createdAt: number;
}

export class PersonalTodoStore {
  private readonly db: DatabaseSyncType;
  private seq = 0;

  constructor(dbPath = ":memory:") {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        notes TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        priority TEXT NOT NULL DEFAULT 'medium',
        domain TEXT NOT NULL DEFAULT 'work',
        due_at TEXT,
        goal_id TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status, priority, updated_at DESC);

      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT,
        domain TEXT NOT NULL DEFAULT 'work',
        status TEXT NOT NULL DEFAULT 'active',
        progress INTEGER NOT NULL DEFAULT 0,
        target_date TEXT,
        check_every_days INTEGER NOT NULL DEFAULT 3,
        last_checked_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quick_logs (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        summary TEXT NOT NULL,
        amount REAL,
        unit TEXT,
        happened_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logs_cat_time ON quick_logs(category, happened_at DESC);
    `);
  }

  close(): void {
    this.db.close();
  }

  // ==========================================================================
  // 1. Todos（待办管理）
  // ==========================================================================

  addTodo(input: {
    title: string;
    notes?: string;
    priority?: TodoPriority;
    domain?: LifeDomain;
    dueAt?: string;
    goalId?: string;
    tags?: string[];
  }): TodoItem {
    const title = input.title.trim();
    if (!title) throw new Error("待办标题不能为空");
    const now = Date.now();
    const id = `todo_${(++this.seq).toString(36)}_${now.toString(36).slice(-4)}`;
    const priority: TodoPriority = input.priority ?? "medium";
    const domain: LifeDomain = input.domain ?? "work";
    const tags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))];

    this.db
      .prepare(
        `INSERT INTO todos (
          id, title, notes, status, priority, domain, due_at, goal_id, tags_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        title,
        input.notes?.trim() || null,
        priority,
        domain,
        input.dueAt?.trim() || null,
        input.goalId?.trim() || null,
        JSON.stringify(tags),
        now,
        now,
      );

    return this.getTodo(id)!;
  }

  getTodo(id: string): TodoItem | undefined {
    const row = this.db
      .prepare("SELECT * FROM todos WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTodo(row) : undefined;
  }

  listTodos(filter: {
    status?: TodoStatus | "open";
    domain?: LifeDomain;
    goalId?: string;
    limit?: number;
  } = {}): TodoItem[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.status === "open") {
      clauses.push("status IN ('pending', 'in_progress')");
    } else if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.domain) {
      clauses.push("domain = ?");
      params.push(filter.domain);
    }
    if (filter.goalId) {
      clauses.push("goal_id = ?");
      params.push(filter.goalId);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const rows = this.db
      .prepare(
        `SELECT * FROM todos ${where}
         ORDER BY
           CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END ASC,
           CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC,
           due_at ASC,
           created_at DESC
         LIMIT ?`,
      )
      .all(...params, limit) as Record<string, unknown>[];

    return rows.map((r) => this.mapTodo(r));
  }

  updateTodo(
    idOrIndex: string,
    patch: {
      title?: string;
      notes?: string;
      status?: TodoStatus;
      priority?: TodoPriority;
      domain?: LifeDomain;
      dueAt?: string | null;
      goalId?: string | null;
    },
  ): TodoItem | null {
    const target = this.resolveTodoTarget(idOrIndex);
    if (!target) return null;

    const now = Date.now();
    const nextStatus = patch.status ?? target.status;
    const completedAt =
      nextStatus === "done" ? (target.completedAt ?? now) : null;

    this.db
      .prepare(
        `UPDATE todos SET
          title = ?,
          notes = ?,
          status = ?,
          priority = ?,
          domain = ?,
          due_at = ?,
          goal_id = ?,
          updated_at = ?,
          completed_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title?.trim() || target.title,
        patch.notes !== undefined ? patch.notes.trim() || null : target.notes ?? null,
        nextStatus,
        patch.priority ?? target.priority,
        patch.domain ?? target.domain,
        patch.dueAt !== undefined ? patch.dueAt : target.dueAt ?? null,
        patch.goalId !== undefined ? patch.goalId : target.goalId ?? null,
        now,
        completedAt,
        target.id,
      );

    return this.getTodo(target.id) ?? null;
  }

  deleteTodo(idOrIndex: string): boolean {
    const target = this.resolveTodoTarget(idOrIndex);
    if (!target) return false;
    this.db.prepare("DELETE FROM todos WHERE id = ?").run(target.id);
    return true;
  }

  private resolveTodoTarget(idOrIndex: string): TodoItem | undefined {
    const clean = idOrIndex.trim();
    const direct = this.getTodo(clean);
    if (direct) return direct;
    if (/^\d+$/.test(clean)) {
      const open = this.listTodos({ status: "open" });
      return open[Number(clean) - 1];
    }
    return undefined;
  }

  private mapTodo(row: Record<string, unknown>): TodoItem {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(row.tags_json ?? "[]"));
      if (Array.isArray(parsed)) tags = parsed.map(String);
    } catch {
      tags = [];
    }
    return {
      id: String(row.id),
      title: String(row.title),
      notes: typeof row.notes === "string" ? row.notes : undefined,
      status: row.status as TodoStatus,
      priority: row.priority as TodoPriority,
      domain: row.domain as LifeDomain,
      dueAt: typeof row.due_at === "string" ? row.due_at : undefined,
      goalId: typeof row.goal_id === "string" ? row.goal_id : undefined,
      tags,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      completedAt: typeof row.completed_at === "number" ? row.completed_at : undefined,
    };
  }

  // ==========================================================================
  // 2. Goals（长期目标管理）
  // ==========================================================================

  addGoal(input: {
    title: string;
    description?: string;
    domain?: LifeDomain;
    targetDate?: string;
    checkEveryDays?: number;
  }): PersonalGoal {
    const title = input.title.trim();
    if (!title) throw new Error("目标标题不能为空");
    const now = Date.now();
    const id = `goal_${(++this.seq).toString(36)}_${now.toString(36).slice(-4)}`;
    this.db
      .prepare(
        `INSERT INTO goals (
          id, title, description, domain, status, progress, target_date, check_every_days, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'active', 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        title,
        input.description?.trim() || null,
        input.domain ?? "work",
        input.targetDate?.trim() || null,
        Math.max(1, Math.round(input.checkEveryDays ?? 3)),
        now,
        now,
      );
    return this.getGoal(id)!;
  }

  getGoal(id: string): PersonalGoal | undefined {
    const row = this.db
      .prepare("SELECT * FROM goals WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapGoal(row) : undefined;
  }

  listGoals(status?: GoalStatus): PersonalGoal[] {
    const rows = (
      status
        ? this.db
            .prepare("SELECT * FROM goals WHERE status = ? ORDER BY updated_at DESC")
            .all(status)
        : this.db.prepare("SELECT * FROM goals ORDER BY updated_at DESC").all()
    ) as Record<string, unknown>[];
    return rows.map((r) => this.mapGoal(r));
  }

  updateGoal(
    id: string,
    patch: {
      title?: string;
      description?: string;
      status?: GoalStatus;
      progress?: number;
      targetDate?: string | null;
      lastCheckedAt?: number;
    },
  ): PersonalGoal | null {
    const cur = this.getGoal(id.trim());
    if (!cur) return null;
    const progress =
      patch.progress !== undefined
        ? Math.max(0, Math.min(100, Math.round(patch.progress)))
        : cur.progress;
    const status =
      patch.status ?? (progress === 100 && cur.status === "active" ? "completed" : cur.status);
    const now = Date.now();

    this.db
      .prepare(
        `UPDATE goals SET
          title = ?,
          description = ?,
          status = ?,
          progress = ?,
          target_date = ?,
          last_checked_at = ?,
          updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title?.trim() || cur.title,
        patch.description !== undefined ? patch.description.trim() || null : cur.description ?? null,
        status,
        progress,
        patch.targetDate !== undefined ? patch.targetDate : cur.targetDate ?? null,
        patch.lastCheckedAt ?? cur.lastCheckedAt ?? null,
        now,
        cur.id,
      );
    return this.getGoal(cur.id) ?? null;
  }

  private mapGoal(row: Record<string, unknown>): PersonalGoal {
    return {
      id: String(row.id),
      title: String(row.title),
      description: typeof row.description === "string" ? row.description : undefined,
      domain: row.domain as LifeDomain,
      status: row.status as GoalStatus,
      progress: Number(row.progress),
      targetDate: typeof row.target_date === "string" ? row.target_date : undefined,
      checkEveryDays: Number(row.check_every_days ?? 3),
      lastCheckedAt: typeof row.last_checked_at === "number" ? row.last_checked_at : undefined,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  // ==========================================================================
  // 3. Quick Logs（随手记：开销记账 / 运动健康 / 闪念灵感）
  // ==========================================================================

  addQuickLog(input: {
    category: string;
    summary: string;
    amount?: number;
    unit?: string;
    happenedAt?: number;
  }): QuickLogEntry {
    const category = input.category.trim().toLowerCase() || "note";
    const summary = input.summary.trim();
    if (!summary) throw new Error("记录内容不能为空");
    const now = Date.now();
    const id = `log_${(++this.seq).toString(36)}_${now.toString(36).slice(-4)}`;
    const happenedAt = input.happenedAt ?? now;
    const amount =
      typeof input.amount === "number" && Number.isFinite(input.amount) ? input.amount : null;

    this.db
      .prepare(
        `INSERT INTO quick_logs (id, category, summary, amount, unit, happened_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, category, summary, amount, input.unit?.trim() || null, happenedAt, now);

    return {
      id,
      category,
      summary,
      amount: amount ?? undefined,
      unit: input.unit?.trim() || undefined,
      happenedAt,
      createdAt: now,
    };
  }

  listQuickLogs(opts: { category?: string; days?: number; limit?: number } = {}): QuickLogEntry[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts.category?.trim()) {
      clauses.push("category = ?");
      params.push(opts.category.trim().toLowerCase());
    }
    if (opts.days && opts.days > 0) {
      clauses.push("happened_at >= ?");
      params.push(Date.now() - opts.days * 86_400_000);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, opts.limit ?? 30));
    const rows = this.db
      .prepare(`SELECT * FROM quick_logs ${where} ORDER BY happened_at DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];

    return rows.map((r) => ({
      id: String(r.id),
      category: String(r.category),
      summary: String(r.summary),
      amount: typeof r.amount === "number" ? r.amount : undefined,
      unit: typeof r.unit === "string" ? r.unit : undefined,
      happenedAt: Number(r.happened_at),
      createdAt: Number(r.created_at),
    }));
  }

  summarizeQuickLogs(category: string, days = 7): {
    category: string;
    days: number;
    count: number;
    totalAmount: number;
    unit?: string;
    items: QuickLogEntry[];
  } {
    const items = this.listQuickLogs({ category, days, limit: 200 });
    let totalAmount = 0;
    let unit: string | undefined;
    for (const item of items) {
      if (typeof item.amount === "number") totalAmount += item.amount;
      if (!unit && item.unit) unit = item.unit;
    }
    return {
      category,
      days,
      count: items.length,
      totalAmount: Math.round(totalAmount * 100) / 100,
      unit,
      items: items.slice(0, 20),
    };
  }
}
