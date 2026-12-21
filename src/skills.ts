/**
 * 场景技能包（Personal Skills / Playbooks）—— P10
 *
 * 允许用户在 `~/.pocketagent/skills/*.md` 用纯 Markdown 定义个人标准工作流
 * （例如《周报整理》《旅行打包清单》《面试复盘》《月度账单盘点》）。
 * 常驻上下文只放每个技能的一句话目录摘要，Worker 真碰到对应场景时再按名加载全文，
 * 避免几十套 SOP 把常驻提示词撑爆。
 */

import fs from "node:fs";
import path from "node:path";

export interface PersonalSkill {
  name: string;
  description: string;
  body: string;
  filePath: string;
}

/** 解析可选的简易 YAML Frontmatter（name / description） */
export function parseSkillMarkdown(raw: string, fallbackName: string, filePath = ""): PersonalSkill {
  let name = fallbackName;
  let description = "";
  let body = raw.trim();

  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fm) {
    body = fm[2].trim();
    for (const line of fm[1].split(/\r?\n/)) {
      const m = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.+)$/);
      if (!m) continue;
      const k = m[1].toLowerCase();
      const v = m[2].trim().replace(/^["']|["']$/g, "");
      if (k === "name" && v) name = v;
      if (k === "description" && v) description = v;
    }
  }

  if (!description) {
    const firstPara = body
      .split(/\r?\n/)
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .find(Boolean);
    description = (firstPara ?? fallbackName).slice(0, 120);
  }

  return { name, description, body, filePath };
}

export class SkillRegistry {
  constructor(private readonly skillsDir?: string) {}

  list(): PersonalSkill[] {
    if (!this.skillsDir || !fs.existsSync(this.skillsDir)) return [];
    const out: PersonalSkill[] = [];
    for (const entry of fs.readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        const full = path.join(this.skillsDir, entry.name);
        const raw = fs.readFileSync(full, "utf8");
        out.push(parseSkillMarkdown(raw, path.basename(entry.name, ".md"), full));
      } else if (entry.isDirectory()) {
        const nested = path.join(this.skillsDir, entry.name, "SKILL.md");
        if (fs.existsSync(nested)) {
          const raw = fs.readFileSync(nested, "utf8");
          out.push(parseSkillMarkdown(raw, entry.name, nested));
        }
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): PersonalSkill | undefined {
    const target = name.trim().toLowerCase();
    return this.list().find((s) => s.name.toLowerCase() === target);
  }

  /** 生成轻量目录提示词（无技能时返回空数组，零 token 开销） */
  buildCatalogLines(): string[] {
    const all = this.list();
    if (all.length === 0) return [];
    return [
      "【可用个人技能包（匹配场景时先调用 load_skill 读取流程细则）】",
      ...all.map((s) => `- ${s.name}：${s.description}`),
    ];
  }
}
