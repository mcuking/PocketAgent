/**
 * 三层个人记忆与画像存储引擎（PersonalMemoryStore）—— P9
 *
 * 基于 Node.js 内置 `node:sqlite`（零原生编译依赖），替代原先只取前 12 条的扁平 JSON：
 *  - L1 `persona`（核心画像）：身份背景、作息规律、沟通与输出风格、边界禁忌、阶段主线，常驻注入；
 *  - L2 `episodic`（情景时间轴）：重要经历、历史决定、阶段复盘、承诺事项，带时间与来源会话；
 *  - L3 `semantic`（实体与偏好网）：关键人物档案（同事/家人/伙伴）、生活与工作偏好、项目约定。
 *
 * 两条关键机制：
 *  1. 混合检索（FTS5 双字/词元索引 + 局部特征哈希余弦相似度 + 时间衰减 + 作用域优先）；
 *  2. 演化链（`superseded_by`）：当用户习惯或事实变化时，新记录接替旧记录而非抹掉历史，
 *     日常召回只看最新有效态（防前后打架），追问变化脉络时可沿链回溯。
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import type { LongTermMemory, MemoryItem, MemoryScope } from "./memory.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: typeof DatabaseSyncType;
};

export type MemoryLayer = "persona" | "episodic" | "semantic";

export type MemorySource = "explicit" | "implicit" | "steer" | "legacy";

export interface PersonalMemoryRecord {
  id: string;
  layer: MemoryLayer;
  /** 细分维度：identity / routine / style / boundary / focus / person / preference / decision / event / project / fact */
  category: string;
  /** 作用域：""（全局）| "project:<name>" | "role:<name>" */
  scope: string;
  /** 规范化主题键，如 style/reply_tone、person/老张、preference/coffee */
  key: string;
  /** 记忆正文（简洁、可直接注入提示词的陈述句） */
  content: string;
  tags: string[];
  confidence: number;
  source: MemorySource;
  sourceThread?: string;
  /** 情景事件发生时间（默认等于 createdAt） */
  happenedAt: number;
  /** 若已被新偏好/新事实接替，指向接替者的 id；null 表示当前生效 */
  supersededBy: string | null;
  accessCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertMemoryInput {
  layer: MemoryLayer;
  category?: string;
  scope?: string | MemoryScope;
  key: string;
  content: string;
  tags?: string[];
  confidence?: number;
  source?: MemorySource;
  sourceThread?: string;
  happenedAt?: number;
  /** 显式指定要接替的旧 key（当新旧 key 命名略有不同但讲的是同一件事时用） */
  supersedesKey?: string;
}

export interface UpsertMemoryResult {
  item: PersonalMemoryRecord;
  status: "created" | "unchanged" | "superseded";
  previousId?: string;
}

export interface MemorySearchOptions {
  query?: string;
  layer?: MemoryLayer;
  category?: string;
  scope?: string | MemoryScope;
  /** 是否包含已被接替的历史旧记录，默认 false */
  includeSuperseded?: boolean;
  limit?: number;
  /** 调用方显式传入的预取查询向量（彻底免共享状态依赖）；不传则按查询字符串查内部 prime 缓存，再降级本地哈希 */
  queryVector?: Float32Array | null;
}

export interface MemoryContextBudget {
  /** L1 核心画像常驻注入字符上限，默认 800 */
  personaMaxChars?: number;
  /** L2/L3 按相关性动态召回的最大条数，默认 8 */
  recallLimit?: number;
  /** 调用方显式传入的预取查询向量，透传给内部 search */
  queryVector?: Float32Array | null;
}

const EMBED_DIMS = 128;

/** 远程查询向量缓存的容量上限（按查询字符串为键，超出时淘汰最早写入项） */
const MAX_PRIMED_VECTORS = 32;

/** 本地特征哈希向量的固定标识与维度（P19 前默认方案，始终作为降级兜底） */
export const LOCAL_EMBEDDING_SPEC = "local-hash-128";
export const LOCAL_EMBEDDING_DIMS = EMBED_DIMS;

/** 一次远程嵌入调用的输出签名（由 ModelHub 提供） */
export interface EmbeddingBatchResult {
  vectors: Float32Array[];
  model: string;
}
/** 供 reindex 注入的批量嵌入函数（可来自 ModelHub 或测试桩） */
export type EmbedBatchFn = (texts: string[]) => Promise<EmbeddingBatchResult | null>;

const CN_STOPWORDS = new Set([
  "的", "了", "在", "是", "我", "你", "他", "她", "它", "这", "那", "有", "和",
  "与", "就", "都", "而", "及", "着", "或", "把", "被", "让", "给", "到", "去",
  "来", "要", "会", "能", "可以", "一个", "一下", "帮我", "请问", "什么", "怎么",
  "怎么", "如何", "我们", "你们", "他们", "这个", "那个", "非常", "已经", "如果",
]);

/** 把作用域对象压成单一字符串，越具体越优先 */
export function formatScopeKey(scope?: string | MemoryScope): string {
  if (!scope) return "";
  if (typeof scope === "string") return scope.trim();
  if (scope.project?.trim()) return `project:${scope.project.trim()}`;
  if (scope.role?.trim()) return `role:${scope.role.trim()}`;
  return "";
}

/** 当前会话可见的作用域链（近 → 远） */
export function visibleScopes(scope?: string | MemoryScope): string[] {
  if (!scope) return [""];
  if (typeof scope === "string") {
    const s = scope.trim();
    return s ? [s, ""] : [""];
  }
  const out: string[] = [];
  if (scope.project?.trim()) out.push(`project:${scope.project.trim()}`);
  if (scope.role?.trim()) out.push(`role:${scope.role.trim()}`);
  out.push("");
  return out;
}

/**
 * 中英混合分词（供 SQLite FTS5 `unicode61` 索引与查询使用）：
 *  - 英文/数字按连续词切分；
 *  - 中文连续串同时拆出双字词（bigram）与单字，解决默认 FTS5 不切中文导致搜不到两字人名/偏好的问题。
 */
export function tokenizeForSearch(text: string, forQuery = false): string[] {
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (t: string) => {
    if (!t || seen.has(t)) return;
    if (forQuery && CN_STOPWORDS.has(t)) return;
    seen.add(t);
    tokens.push(t);
  };

  for (const m of lower.matchAll(/[a-z0-9_.-]{2,}/g)) {
    add(m[0]);
  }

  const cjkBigramBag: string[] = [];
  const cjkCharBag: string[] = [];
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const chunk = m[0];
    if (chunk.length === 1) {
      cjkCharBag.push(chunk);
      continue;
    }
    for (let i = 0; i < chunk.length - 1; i++) {
      const bi = chunk.slice(i, i + 2);
      if (!forQuery || !CN_STOPWORDS.has(bi)) cjkBigramBag.push(bi);
    }
    for (const ch of chunk) {
      if (!CN_STOPWORDS.has(ch)) cjkCharBag.push(ch);
    }
  }

  for (const bi of cjkBigramBag) add(bi);
  // 查询侧若有足够双字词，不再塞单字，避免高频单字把噪声捞上来；入库侧双字+单字全收
  if (!forQuery || tokens.length === 0) {
    for (const ch of cjkCharBag) add(ch);
  }
  return tokens;
}

function buildFtsMatchExpr(query: string): string | null {
  const toks = tokenizeForSearch(query, true)
    .map((t) => t.replace(/["']/g, ""))
    .filter(Boolean)
    .slice(0, 24);
  if (toks.length === 0) return null;
  return toks.map((t) => `"${t}"`).join(" OR ");
}

function fnv1a(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * 本地零网络开销的特征哈希向量（Weinberger Signed Feature Hashing，L2 归一化）。
 * 覆盖双字/三字字符片与英文词干，离线毫秒内完成近似语义相似度打分。
 */
export function computeLocalEmbedding(text: string): Float32Array {
  const vec = new Float32Array(EMBED_DIMS);
  const clean = text.toLowerCase().replace(/\s+/g, " ").trim();
  if (!clean) return vec;

  const features: string[] = [];
  for (const w of clean.matchAll(/[a-z0-9_.-]{2,}/g)) {
    features.push(`w:${w[0]}`);
  }
  const compact = clean.replace(/\s+/g, "");
  for (let i = 0; i < compact.length - 1; i++) {
    features.push(`2:${compact.slice(i, i + 2)}`);
  }
  for (let i = 0; i < compact.length - 2; i++) {
    features.push(`3:${compact.slice(i, i + 3)}`);
  }
  if (features.length === 0) features.push(`1:${compact}`);

  for (const f of features) {
    const idx = fnv1a(f, 0x811c9dc5) % EMBED_DIMS;
    const sign = (fnv1a(f, 0x9e3779b9) & 1) === 0 ? 1 : -1;
    vec[idx] += sign;
  }

  let norm = 0;
  for (let i = 0; i < EMBED_DIMS; i++) norm += vec[i] * vec[i];
  if (norm > 0) {
    const inv = 1 / Math.sqrt(norm);
    for (let i = 0; i < EMBED_DIMS; i++) vec[i] *= inv;
  }
  return vec;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) dot += a[i] * b[i];
  return dot;
}

function toBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

function fromBlob(blob: Uint8Array | null | undefined): Float32Array | null {
  if (!blob || blob.byteLength < 4) return null;
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

function normalizeContentForCompare(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

function defaultCategoryFor(layer: MemoryLayer, key: string): string {
  const prefix = key.includes("/") ? key.split("/")[0].trim() : "";
  if (prefix) return prefix;
  if (layer === "persona") return "style";
  if (layer === "episodic") return "event";
  return "fact";
}

/** 解析旧版 ScopedMemory 拼出的命名空间（如 `project:foo/user`） */
function parseLegacyNamespace(ns: string): { scope: string; logicalNs: string } {
  const m = ns.match(/^(project:[^/]+|role:[^/]+)\/(.+)$/);
  if (m) return { scope: m[1], logicalNs: m[2] };
  return { scope: "", logicalNs: ns };
}

interface RawRow {
  id: string;
  layer: string;
  category: string;
  scope: string;
  key: string;
  content: string;
  tags_json: string;
  confidence: number;
  source: string;
  source_thread: string | null;
  happened_at: number;
  superseded_by: string | null;
  embedding: Uint8Array | null;
  access_count: number;
  created_at: number;
  updated_at: number;
}

export class PersonalMemoryStore implements LongTermMemory {
  private readonly db: DatabaseSyncType;
  private seq = 0;
  /**
   * 可选：用于生成查询向量的远程嵌入函数（由 Router 注入 ModelHub.embed）。
   * 返回 null 或抛错时自动安全降级为本地特征哈希，检索绝不因切换向量模型而报错。
   */
  private queryEmbedder?: EmbedBatchFn;

  constructor(dbPath = ":memory:") {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  /** 由 Router / Server 注入查询向量来源（不传则始终走本地哈希） */
  setQueryEmbedder(fn?: EmbedBatchFn): void {
    this.queryEmbedder = fn;
  }

  private getMeta(k: string): string | null {
    const row = this.db.prepare("SELECT v FROM memory_meta WHERE k = ?").get(k) as
      | { v: string }
      | undefined;
    return row?.v ?? null;
  }

  private setMeta(k: string, v: string): void {
    this.db.prepare("INSERT OR REPLACE INTO memory_meta(k, v) VALUES (?, ?)").run(k, v);
  }

  /** 当前索引使用的向量引擎标识（默认本地特征哈希） */
  getEmbeddingSpec(): string {
    return this.getMeta("embedding_spec") ?? LOCAL_EMBEDDING_SPEC;
  }

  /** 当前索引向量的维度（默认 128） */
  getEmbeddingDims(): number {
    const raw = this.getMeta("embedding_dims");
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? n : LOCAL_EMBEDDING_DIMS;
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS memory_meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        layer TEXT NOT NULL,
        category TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT '',
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        confidence REAL NOT NULL DEFAULT 1.0,
        source TEXT NOT NULL DEFAULT 'explicit',
        source_thread TEXT,
        happened_at INTEGER NOT NULL,
        superseded_by TEXT,
        embedding BLOB,
        access_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_active
        ON memories(layer, scope, key)
        WHERE superseded_by IS NULL;

      CREATE INDEX IF NOT EXISTS idx_memories_updated
        ON memories(updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        tokens
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  /**
   * 首次启动时把旧版 `~/.pocketagent/memory/*.json` 迁移进来（幂等，只迁一次）。
   */
  importLegacyJsonDir(legacyDir: string): number {
    const done = this.db
      .prepare("SELECT v FROM memory_meta WHERE k = 'legacy_json_migrated'")
      .get() as { v?: string } | undefined;
    if (done?.v === "1") return 0;

    let imported = 0;
    if (fs.existsSync(legacyDir) && fs.statSync(legacyDir).isDirectory()) {
      for (const file of fs.readdirSync(legacyDir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const items = JSON.parse(
            fs.readFileSync(path.join(legacyDir, file), "utf8"),
          ) as MemoryItem[];
          for (const item of items) {
            if (!item || typeof item.key !== "string") continue;
            const { scope, logicalNs } = parseLegacyNamespace(item.ns || "user");
            const layer: MemoryLayer =
              logicalNs === "user" && !scope ? "persona" : "semantic";
            const text =
              typeof item.value === "string" ? item.value : JSON.stringify(item.value);
            if (!text.trim()) continue;
            const r = this.upsert({
              layer,
              category: logicalNs === "project" ? "project" : "preference",
              scope,
              key: `${logicalNs}/${item.key}`,
              content: text,
              source: "legacy",
              happenedAt: item.updatedAt || Date.now(),
            });
            if (r.status === "created") imported++;
          }
        } catch {
          // 单个损坏文件不阻塞迁移
        }
      }
    }

    this.db
      .prepare("INSERT OR REPLACE INTO memory_meta(k, v) VALUES ('legacy_json_migrated', '1')")
      .run();
    return imported;
  }

  private rowToRecord(row: RawRow): PersonalMemoryRecord {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(row.tags_json);
      if (Array.isArray(parsed)) tags = parsed.map(String);
    } catch {
      tags = [];
    }
    return {
      id: row.id,
      layer: row.layer as MemoryLayer,
      category: row.category,
      scope: row.scope,
      key: row.key,
      content: row.content,
      tags,
      confidence: row.confidence,
      source: row.source as MemorySource,
      sourceThread: row.source_thread ?? undefined,
      happenedAt: row.happened_at,
      supersededBy: row.superseded_by,
      accessCount: row.access_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private indexFts(id: string, key: string, category: string, content: string, tags: string[]): void {
    this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(id);
    const bag = tokenizeForSearch(`${key} ${category} ${content} ${tags.join(" ")}`, false).join(" ");
    this.db.prepare("INSERT INTO memories_fts(memory_id, tokens) VALUES (?, ?)").run(id, bag);
  }

  /**
   * 写入或演进一条个人记忆。
   * - 同 `(layer, scope, key)`（或显式 `supersedesKey`）已有生效条目且正文未变 → 幂等刷新时间；
   * - 正文发生变化 → 插入新记录并将旧记录标为 `superseded_by = newId`，形成可回溯演化链。
   */
  upsert(input: UpsertMemoryInput): UpsertMemoryResult {
    const content = input.content.trim();
    if (!content) throw new Error("记忆内容不能为空");
    const key = input.key.trim();
    if (!key) throw new Error("记忆键 key 不能为空");

    const layer = input.layer;
    const scope = formatScopeKey(input.scope);
    const category = (input.category?.trim() || defaultCategoryFor(layer, key)).toLowerCase();
    const tags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))];
    const confidence = Math.max(0.1, Math.min(1.0, input.confidence ?? 1.0));
    const source: MemorySource = input.source ?? "explicit";
    const now = Date.now();
    const happenedAt = input.happenedAt ?? now;

    // 查找同键（或显式指定被接替键）的当前生效记录
    const targetKeys = [key];
    if (input.supersedesKey?.trim() && input.supersedesKey.trim() !== key) {
      targetKeys.push(input.supersedesKey.trim());
    }

    let active: RawRow | undefined;
    for (const k of targetKeys) {
      active = this.db
        .prepare(
          `SELECT * FROM memories
           WHERE scope = ? AND key = ? AND superseded_by IS NULL
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(scope, k) as unknown as RawRow | undefined;
      if (active) break;
    }

    if (
      active &&
      active.layer === layer &&
      normalizeContentForCompare(active.content) === normalizeContentForCompare(content)
    ) {
      const mergedTags = [...new Set([...JSON.parse(active.tags_json || "[]"), ...tags])];
      const nextConf = Math.max(active.confidence, confidence);
      this.db
        .prepare(
          `UPDATE memories
           SET updated_at = ?, confidence = ?, tags_json = ?
           WHERE id = ?`,
        )
        .run(now, nextConf, JSON.stringify(mergedTags), active.id);
      this.indexFts(active.id, active.key, active.category, active.content, mergedTags);
      const updated = this.db
        .prepare("SELECT * FROM memories WHERE id = ?")
        .get(active.id) as unknown as RawRow;
      return { item: this.rowToRecord(updated), status: "unchanged" };
    }

    const newId = `mem_${now.toString(36)}_${(++this.seq).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const emb = toBlob(computeLocalEmbedding(`${key} ${content} ${tags.join(" ")}`));

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO memories (
            id, layer, category, scope, key, content, tags_json,
            confidence, source, source_thread, happened_at, superseded_by,
            embedding, access_count, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`,
        )
        .run(
          newId,
          layer,
          category,
          scope,
          key,
          content,
          JSON.stringify(tags),
          confidence,
          source,
          input.sourceThread ?? null,
          happenedAt,
          emb,
          now,
          now,
        );

      if (active) {
        this.db
          .prepare("UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ?")
          .run(newId, now, active.id);
        this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?").run(active.id);
      }

      this.indexFts(newId, key, category, content, tags);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const inserted = this.db
      .prepare("SELECT * FROM memories WHERE id = ?")
      .get(newId) as unknown as RawRow;
    return {
      item: this.rowToRecord(inserted),
      status: active ? "superseded" : "created",
      previousId: active?.id,
    };
  }

  /** 按 id 或 key 删除记忆（含已被它接替的历史链，彻底擦除隐私） */
  forget(idOrKey: string, scope?: string | MemoryScope): number {
    const target = idOrKey.trim();
    if (!target) return 0;

    const byId = this.db
      .prepare("SELECT id, key, scope FROM memories WHERE id = ?")
      .get(target) as { id: string; key: string; scope: string } | undefined;

    let rows: { id: string }[];
    if (byId) {
      // 删除该 id 以及同一 scope+key 下的演化链，防止删掉新记录后旧记录死灰复燃
      rows = this.db
        .prepare("SELECT id FROM memories WHERE scope = ? AND key = ?")
        .all(byId.scope, byId.key) as { id: string }[];
    } else if (scope !== undefined) {
      rows = this.db
        .prepare("SELECT id FROM memories WHERE scope = ? AND key = ?")
        .all(formatScopeKey(scope), target) as { id: string }[];
    } else {
      rows = this.db
        .prepare("SELECT id FROM memories WHERE key = ? OR key LIKE ?")
        .all(target, `%/${target}`) as { id: string }[];
    }

    if (rows.length === 0) return 0;
    this.db.exec("BEGIN");
    try {
      const delMain = this.db.prepare("DELETE FROM memories WHERE id = ?");
      const delFts = this.db.prepare("DELETE FROM memories_fts WHERE memory_id = ?");
      for (const r of rows) {
        delMain.run(r.id);
        delFts.run(r.id);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return rows.length;
  }

  /** 查看某个主题键或某条记忆 id 的完整历史演化脉络（旧 → 新） */
  historyOf(keyOrId: string, scope?: string | MemoryScope): PersonalMemoryRecord[] {
    const target = keyOrId.trim();
    const byId = this.db
      .prepare("SELECT scope, key FROM memories WHERE id = ?")
      .get(target) as { scope: string; key: string } | undefined;

    const actualKey = byId ? byId.key : target;
    const rows = (
      byId
        ? this.db
            .prepare("SELECT * FROM memories WHERE scope = ? AND key = ? ORDER BY created_at ASC")
            .all(byId.scope, actualKey)
        : scope !== undefined
          ? this.db
              .prepare("SELECT * FROM memories WHERE scope = ? AND key = ? ORDER BY created_at ASC")
              .all(formatScopeKey(scope), actualKey)
          : this.db
              .prepare(
                "SELECT * FROM memories WHERE key = ? OR key LIKE ? ORDER BY created_at ASC",
              )
              .all(actualKey, `%/${actualKey}`)
    ) as unknown as RawRow[];

    return rows.map((r) => this.rowToRecord(r));
  }

  /** 列出记忆（不带查询词时按更新时间倒序） */
  list(opts: Omit<MemorySearchOptions, "query"> = {}): PersonalMemoryRecord[] {
    const scopes = opts.scope !== undefined ? visibleScopes(opts.scope) : null;
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (!opts.includeSuperseded) clauses.push("superseded_by IS NULL");
    if (opts.layer) {
      clauses.push("layer = ?");
      params.push(opts.layer);
    }
    if (opts.category) {
      clauses.push("category = ?");
      params.push(opts.category.toLowerCase());
    }
    if (scopes) {
      clauses.push(`scope IN (${scopes.map(() => "?").join(", ")})`);
      params.push(...scopes);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const rows = this.db
      .prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as RawRow[];

    // 同 key 在多个可见作用域（如 project 与全局）都存在时，近的覆盖远的
    if (scopes && !opts.includeSuperseded) {
      const seen = new Set<string>();
      const dedup: PersonalMemoryRecord[] = [];
      const sorted = [...rows].sort(
        (a, b) => scopes.indexOf(a.scope) - scopes.indexOf(b.scope) || b.updated_at - a.updated_at,
      );
      for (const r of sorted) {
        const composite = `${r.layer}:${r.key}`;
        if (seen.has(composite)) continue;
        seen.add(composite);
        dedup.push(this.rowToRecord(r));
      }
      return dedup.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    }

    return rows.map((r) => this.rowToRecord(r));
  }

  /**
   * 解析当前查询用的向量：优先尝试远端 embedding（已注入时），维度对不上或调用失败
   * 都安全降级为本地特征哈希（128 维），保证检索永不报错、永不与存储向量维度冲突。
   */
  private resolveQueryVector(query: string, explicit?: Float32Array | null): Float32Array {
    // queryEmbedder 是异步接口，但 SQLite 的 search 是同步路径；
    // 因此这里只接受「同步可用」的预取向量——调用方显式传入优先，其次按查询字符串查 prime 缓存。
    if (explicit !== null && explicit !== undefined) return explicit;
    const cached = this.primedQueryVectors.get(query);
    if (cached) return cached;
    return computeLocalEmbedding(query);
  }

  /**
   * 远程查询向量缓存：按查询字符串为键，容量封顶 MAX_PRIMED_VECTORS，
   * 并发查询各自按键写入、互不覆盖——消除单槽位跨会话并发覆盖竞态。
   */
  private readonly primedQueryVectors = new Map<string, Float32Array>();

  /**
   * 若配置了远程 embedder，预取该查询的远程向量并按查询字符串缓存（供后续 search() 命中）。
   * 成功返回向量；空查询、未配置、返回空或抛错时，只移除该查询自身的旧缓存项并返回 null，
   * 绝不清空其他并发查询的缓存，后续 search 自动用本地特征哈希降级。
   */
  async primeQueryVector(query: string): Promise<Float32Array | null> {
    const q = query.trim();
    if (!q || !this.queryEmbedder) return null;
    try {
      const r = await this.queryEmbedder([q]);
      const vector = r?.vectors[0];
      if (vector) {
        if (this.primedQueryVectors.size >= MAX_PRIMED_VECTORS && !this.primedQueryVectors.has(q)) {
          const oldest = this.primedQueryVectors.keys().next().value;
          if (oldest !== undefined) this.primedQueryVectors.delete(oldest);
        }
        this.primedQueryVectors.set(q, vector);
        return vector;
      }
    } catch {
      // 远程失败落入下方：只移除本查询的旧缓存项
    }
    this.primedQueryVectors.delete(q);
    return null;
  }

  /**
   * 一键重建语义索引（P19）：用传入的批量嵌入函数把 `memories` 表所有行的
   * `embedding` 列重算为新模型的向量，并记录新的 `embedding_spec` 与 `embedding_dims`。
   * 维度不一致的旧数据会在下一次 search 中现场降级；reindex 后则全部对齐到新模型。
   */
  async reindexEmbeddings(embedBatch: EmbedBatchFn, specName: string): Promise<number> {
    const rows = this.db
      .prepare("SELECT id, key, content, tags_json FROM memories")
      .all() as {
      id: string;
      key: string;
      content: string;
      tags_json: string;
    }[];
    if (rows.length === 0) {
      this.setMeta("embedding_spec", specName);
      this.setMeta("embedding_dims", String(LOCAL_EMBEDDING_DIMS));
      return 0;
    }
    const batchSize = 32;
    let updated = 0;
    const stmt = this.db.prepare("UPDATE memories SET embedding = ? WHERE id = ?");
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const texts = batch.map((r) => {
        let tags: string[] = [];
        try {
          const parsed = JSON.parse(r.tags_json || "[]");
          if (Array.isArray(parsed)) tags = parsed.map(String);
        } catch {
          tags = [];
        }
        return `${r.key} ${r.content} ${tags.join(" ")}`.trim();
      });
      const result = await embedBatch(texts);
      if (!result) {
        throw new Error("远程 embedding 服务不可用，无法完成重建索引");
      }
      const { vectors, model } = result;
      if (vectors.length !== batch.length) {
        throw new Error(
          `远程 embedding 返回条数（${vectors.length}）与请求条数（${batch.length}）不一致`,
        );
      }
      this.db.exec("BEGIN");
      try {
        for (let j = 0; j < batch.length; j++) {
          stmt.run(toBlob(vectors[j]), batch[j].id);
          updated++;
        }
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
      if (i === 0) {
        this.setMeta("embedding_spec", specName || model);
        this.setMeta("embedding_dims", String(vectors[0].length));
      }
    }
    return updated;
  }

  /**
   * 混合检索（FTS5 BM25 + 本地特征向量余弦相似度 + 时间衰减 + 作用域加成）。
   */
  search(opts: MemorySearchOptions): PersonalMemoryRecord[] {
    const q = opts.query?.trim() ?? "";
    if (!q) return this.list(opts);

    const limit = Math.max(1, Math.min(50, opts.limit ?? 10));
    const scopes = visibleScopes(opts.scope);

    // 1. FTS5 候选集及 BM25 原始分（bm25 越小越相关，通常为负数）
    const ftsScores = new Map<string, number>();
    const matchExpr = buildFtsMatchExpr(q);
    if (matchExpr) {
      try {
        const ftsRows = this.db
          .prepare(
            `SELECT memory_id, bm25(memories_fts) AS rank
             FROM memories_fts
             WHERE memories_fts MATCH ?
             LIMIT 100`,
          )
          .all(matchExpr) as { memory_id: string; rank: number }[];
        for (const r of ftsRows) {
          // 把负数 bm25 映射成 (0, 1] 区间分数
          const score = 1 / (1 + Math.max(0, 1 + r.rank * 0.25));
          ftsScores.set(r.memory_id, score);
        }
      } catch {
        // 特殊符号导致 FTS 语法异常时平滑退化到向量与子串匹配
      }
    }

    // 2. 拉取可见作用域下的生效记忆做融合精排
    const clauses: string[] = [`scope IN (${scopes.map(() => "?").join(", ")})`];
    const params: (string | number)[] = [...scopes];
    if (!opts.includeSuperseded) clauses.push("superseded_by IS NULL");
    if (opts.layer) {
      clauses.push("layer = ?");
      params.push(opts.layer);
    }
    if (opts.category) {
      clauses.push("category = ?");
      params.push(opts.category.toLowerCase());
    }

    const candidates = this.db
      .prepare(`SELECT * FROM memories WHERE ${clauses.join(" AND ")} LIMIT 500`)
      .all(...params) as unknown as RawRow[];

    const qVec = this.resolveQueryVector(q, opts.queryVector);
    const qLower = q.toLowerCase();
    const now = Date.now();

    const scored: { row: RawRow; score: number }[] = [];
    for (const row of candidates) {
      const fts = ftsScores.get(row.id) ?? 0;
      // 维度不匹配（切换了远端 embedding 模型）或缺失向量时，现场用本地哈希补算
      let rowVec = fromBlob(row.embedding);
      if (!rowVec || rowVec.length !== qVec.length) {
        rowVec = computeLocalEmbedding(`${row.key} ${row.content}`);
      }
      const vecSim = Math.max(0, cosineSimilarity(qVec, rowVec));
      const directHit =
        row.content.toLowerCase().includes(qLower) ||
        row.key.toLowerCase().includes(qLower) ||
        qLower.includes(row.key.split("/").pop()?.toLowerCase() || "\0");

      // 无任何词法或向量相关的条目直接过滤，避免答非所问地乱塞无关记忆
      if (fts === 0 && vecSim < 0.16 && !directHit) continue;

      const ageDays = Math.max(0, (now - row.updated_at) / 86_400_000);
      const recency = 1 / (1 + ageDays / 45);
      const scopeBoost = row.scope !== "" && scopes[0] === row.scope ? 0.15 : 0;
      const exactBoost = directHit ? 0.25 : 0;

      const total =
        fts * 0.45 +
        vecSim * 0.3 +
        recency * 0.1 +
        row.confidence * 0.08 +
        scopeBoost +
        exactBoost;

      scored.push({ row, score: total });
    }

    scored.sort((a, b) => b.score - a.score);

    // 同 key 取最高分（近作用域优先），并记一次命中计数
    const picked: PersonalMemoryRecord[] = [];
    const seenKeys = new Set<string>();
    const bump = this.db.prepare(
      "UPDATE memories SET access_count = access_count + 1 WHERE id = ?",
    );
    for (const { row } of scored) {
      const k = `${row.layer}:${row.key}`;
      if (seenKeys.has(k)) continue;
      seenKeys.add(k);
      bump.run(row.id);
      picked.push(this.rowToRecord({ ...row, access_count: row.access_count + 1 }));
      if (picked.length >= limit) break;
    }

    return picked;
  }

  /** 统计各层当前生效的记忆条数（供 `/persona` 与客户端看板展示） */
  stats(scope?: string | MemoryScope): {
    persona: number;
    episodic: number;
    semantic: number;
    superseded: number;
  } {
    const scopes = visibleScopes(scope);
    const marks = scopes.map(() => "?").join(", ");
    const activeRows = this.db
      .prepare(
        `SELECT layer, COUNT(*) AS cnt FROM memories
         WHERE superseded_by IS NULL AND scope IN (${marks})
         GROUP BY layer`,
      )
      .all(...scopes) as { layer: string; cnt: number }[];

    const supRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM memories
         WHERE superseded_by IS NOT NULL AND scope IN (${marks})`,
      )
      .get(...scopes) as { cnt: number } | undefined;

    const map: Record<string, number> = {};
    for (const r of activeRows) map[r.layer] = Number(r.cnt);
    return {
      persona: map.persona ?? 0,
      episodic: map.episodic ?? 0,
      semantic: map.semantic ?? 0,
      superseded: Number(supRow?.cnt ?? 0),
    };
  }

  /**
   * 为当前对话轮组装精炼上下文：
   *  1. L1 核心画像常驻注入（严格卡在 `personaMaxChars` 预算内）；
   *  2. L2 情景 + L3 语义按 `query` 动态混合召回最相关的 Top-K 条，无相关时不硬塞。
   */
  buildContextNotes(
    query: string,
    scope?: string | MemoryScope,
    budget: MemoryContextBudget = {},
  ): string[] {
    const personaMaxChars = budget.personaMaxChars ?? 800;
    const recallLimit = budget.recallLimit ?? 8;
    const lines: string[] = [];

    const personas = this.list({ layer: "persona", scope, limit: 30 });
    if (personas.length > 0) {
      lines.push("【用户核心画像（常驻遵守）】");
      let used = 0;
      for (const p of personas) {
        const line = `- [${p.category}] ${p.content}`;
        if (used + line.length > personaMaxChars && used > 0) break;
        lines.push(line);
        used += line.length;
      }
    }

    const recalled = query.trim()
      ? this.search({ query, scope, limit: recallLimit, queryVector: budget.queryVector }).filter(
          (m) => m.layer !== "persona",
        )
      : this.list({ scope, limit: 4 }).filter((m) => m.layer !== "persona");

    if (recalled.length > 0) {
      lines.push("【相关记忆与背景（已过滤过期项）】");
      for (const m of recalled) {
        if (m.layer === "episodic") {
          const day = new Date(m.happenedAt).toISOString().slice(0, 10);
          lines.push(`- [经历 ${day} · ${m.key}] ${m.content}`);
        } else {
          lines.push(`- [${m.category} · ${m.key}] ${m.content}`);
        }
      }
    }

    return lines;
  }

  // ==========================================================================
  // 兼容旧版 LongTermMemory 接口（让 ScopedMemory 与旧 update_memory 无缝复用）
  // ==========================================================================

  async get(ns: string, key: string): Promise<unknown | undefined> {
    const { scope, logicalNs } = parseLegacyNamespace(ns);
    const fullKey = key.includes("/") ? key : `${logicalNs}/${key}`;
    const row = this.db
      .prepare(
        `SELECT content FROM memories
         WHERE scope = ? AND (key = ? OR key = ?) AND superseded_by IS NULL
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(scope, fullKey, key) as { content: string } | undefined;
    return row?.content;
  }

  async set(ns: string, key: string, value: unknown): Promise<void> {
    const { scope, logicalNs } = parseLegacyNamespace(ns);
    const text = typeof value === "string" ? value : JSON.stringify(value);
    const layer: MemoryLayer = logicalNs === "user" && !scope ? "persona" : "semantic";
    const fullKey = key.includes("/") ? key : `${logicalNs}/${key}`;
    this.upsert({
      layer,
      category: logicalNs === "project" ? "project" : "preference",
      scope,
      key: fullKey,
      content: text,
      source: "explicit",
      confidence: 1.0,
    });
  }

  async all(ns: string): Promise<MemoryItem[]> {
    const { scope, logicalNs } = parseLegacyNamespace(ns);
    const rows = this.db
      .prepare(
        `SELECT key, content, updated_at FROM memories
         WHERE scope = ? AND (key LIKE ? OR category = ?) AND superseded_by IS NULL
         ORDER BY updated_at DESC`,
      )
      .all(scope, `${logicalNs}/%`, logicalNs) as {
      key: string;
      content: string;
      updated_at: number;
    }[];

    return rows.map((r) => ({
      ns,
      key: r.key.startsWith(`${logicalNs}/`) ? r.key.slice(logicalNs.length + 1) : r.key,
      value: r.content,
      updatedAt: r.updated_at,
    }));
  }
}
