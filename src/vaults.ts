/**
 * 本地多知识库目录白名单挂载（Vault Mounts）—— P10
 *
 * 突破单一代码 `workspace` 的限制，允许用户在 `config.json` 中显式挂载常用知识目录
 * （例如 Obsidian 笔记库、读书笔记、合同/资料夹），分目录严格控制 `readonly` / `readwrite`，
 * 同样拦截 `..` 越界与符号链接逃逸。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveInsideWorkspace } from "./config.js";

export type VaultAccessMode = "readonly" | "readwrite";

export interface VaultMountConfig {
  /** 知识库短名，如 notes / obsidian / docs */
  name: string;
  /** 本地目录路径（支持 `~/` 展开） */
  path: string;
  /** 默认 readonly，只有显式声明 readwrite 才允许写入 */
  mode?: VaultAccessMode;
  /** 给模型看的用途说明，如“个人读书与技术笔记” */
  description?: string;
}

export interface VaultSearchHit {
  vault: string;
  file: string;
  line: number;
  snippet: string;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".obsidian", ".trash", "dist", "build"]);
const TEXT_EXTS = new Set([
  ".md", ".txt", ".json", ".yaml", ".yml", ".csv", ".tsv",
  ".ts", ".js", ".py", ".go", ".rs", ".java", ".html", ".org",
]);

export function expandHome(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

export class VaultManager {
  private readonly mounts = new Map<string, Required<Omit<VaultMountConfig, "description">> & { description?: string }>();

  constructor(configs: VaultMountConfig[] = []) {
    for (const c of configs) {
      const name = c.name?.trim();
      const rawPath = c.path?.trim();
      if (!name || !rawPath) continue;
      const abs = expandHome(rawPath);
      this.mounts.set(name, {
        name,
        path: abs,
        mode: c.mode === "readwrite" ? "readwrite" : "readonly",
        description: c.description,
      });
    }
  }

  listMounts(): { name: string; path: string; mode: VaultAccessMode; exists: boolean; description?: string }[] {
    return [...this.mounts.values()].map((m) => ({
      name: m.name,
      path: m.path,
      mode: m.mode,
      exists: fs.existsSync(m.path),
      description: m.description,
    }));
  }

  resolveFile(vaultName: string, relPath: string, needWrite = false): { root: string; abs: string } {
    const mount = this.mounts.get(vaultName.trim());
    if (!mount) {
      throw new Error(
        `未挂载名为 "${vaultName}" 的知识库（已挂载：${[...this.mounts.keys()].join(", ") || "无"}）`,
      );
    }
    if (!fs.existsSync(mount.path)) {
      throw new Error(`知识库 "${mount.name}" 路径不存在：${mount.path}`);
    }
    if (needWrite && mount.mode !== "readwrite") {
      throw new Error(`知识库 "${mount.name}" 为只读挂载（readonly），禁止修改或写入`);
    }
    const abs = resolveInsideWorkspace(mount.path, relPath || ".");
    return { root: mount.path, abs };
  }

  readNote(vaultName: string, relPath: string, maxLines = 400, offset = 1): string {
    const { abs } = this.resolveFile(vaultName, relPath, false);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      throw new Error(`知识库文件不存在或是目录：${vaultName}:${relPath}`);
    }
    const lines = fs.readFileSync(abs, "utf8").split("\n");
    const start = Math.max(1, offset);
    const slice = lines.slice(start - 1, start - 1 + Math.min(2000, maxLines));
    const more =
      start - 1 + slice.length < lines.length
        ? `\n…（共 ${lines.length} 行，可用 offset 续读）`
        : "";
    return slice.map((l, i) => `${start + i}\t${l}`).join("\n") + more;
  }

  writeNote(vaultName: string, relPath: string, content: string): string {
    const { abs } = this.resolveFile(vaultName, relPath, true);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
    return `已写入知识库 ${vaultName}:${relPath}`;
  }

  /** 在挂载的一个或全部知识库中按文件名与正文检索 */
  search(query: string, opts: { vault?: string; limit?: number } = {}): VaultSearchHit[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const terms = q.split(/\s+/).filter(Boolean);
    const limit = Math.max(1, Math.min(50, opts.limit ?? 15));
    const hits: VaultSearchHit[] = [];

    const targets = opts.vault
      ? [this.mounts.get(opts.vault.trim())].filter(Boolean)
      : [...this.mounts.values()];

    for (const mount of targets) {
      if (!mount || !fs.existsSync(mount.path)) continue;
      const realRoot = fs.realpathSync(mount.path);
      this.walkAndSearch(mount.name, realRoot, realRoot, terms, hits, limit);
      if (hits.length >= limit) break;
    }

    return hits;
  }

  private walkAndSearch(
    vaultName: string,
    root: string,
    dir: string,
    terms: string[],
    hits: VaultSearchHit[],
    limit: number,
    depth = 0,
  ): void {
    if (depth > 8 || hits.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (hits.length >= limit) return;
      if (entry.name.startsWith(".") && SKIP_DIRS.has(entry.name)) continue;
      if (SKIP_DIRS.has(entry.name)) continue;

      const full = path.join(dir, entry.name);
      // 跳过指向知识库外的符号链接
      try {
        const real = fs.realpathSync(full);
        const relCheck = path.relative(root, real);
        if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) continue;
      } catch {
        continue;
      }

      if (entry.isDirectory()) {
        this.walkAndSearch(vaultName, root, full, terms, hits, limit, depth + 1);
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (!TEXT_EXTS.has(ext)) continue;

      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.size > 1_000_000) continue;

      const relFile = path.relative(root, full);
      const nameLower = relFile.toLowerCase();
      if (terms.every((t) => nameLower.includes(t))) {
        hits.push({ vault: vaultName, file: relFile, line: 1, snippet: `（文件名命中）${relFile}` });
        if (hits.length >= limit) return;
      }

      let raw: string;
      try {
        raw = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      const lines = raw.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const lineLower = lines[i].toLowerCase();
        if (terms.some((t) => lineLower.includes(t))) {
          hits.push({
            vault: vaultName,
            file: relFile,
            line: i + 1,
            snippet: lines[i].trim().slice(0, 200),
          });
          break; // 单个文件取首条代表性命中，避免一个长文件霸屏
        }
      }
    }
  }
}
