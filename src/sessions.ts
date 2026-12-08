/**
 * 会话持久化 —— Super-agent 的「连续性」
 *
 * 关掉终端再打开，"昨天聊到哪了"还在。做到这点需要把每个 thread 的
 * 对话历史落盘，并在启动时按需恢复。
 *
 * 存储形态刻意选成"一个会话一个 JSON 文件"，而不是单个大文件：
 * 单文件在并发写、部分损坏、手工排查时都更难受，而会话数量本来就不多。
 */

import fs from "node:fs";
import path from "node:path";
import type { ChatMessage } from "./llm.js";

export interface SessionMeta {
  threadId: string;
  updatedAt: number;
  /** 历史条数，列表展示用 */
  messages: number;
  /** 最近一句话，便于识别是哪个会话 */
  preview: string;
}

export interface SessionStore {
  load(threadId: string): ChatMessage[];
  save(threadId: string, messages: ChatMessage[]): void;
  list(): SessionMeta[];
  remove(threadId: string): boolean;
}

function safeName(threadId: string): string {
  return threadId.replace(/[^\w.@-]/g, "_");
}

export class FileSessionStore implements SessionStore {
  constructor(private dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  private file(threadId: string): string {
    return path.join(this.dir, `${safeName(threadId)}.json`);
  }

  load(threadId: string): ChatMessage[] {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(threadId), "utf8")) as {
        messages?: ChatMessage[];
      };
      if (!Array.isArray(raw.messages)) return [];
      // 只保留对话双边，工具中间态不落盘：体积小、恢复后语义也够用
      return raw.messages.filter(
        (m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string",
      );
    } catch {
      return [];
    }
  }

  save(threadId: string, messages: ChatMessage[]): void {
    try {
      const kept = messages.filter(
        (m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string",
      );
      const body = {
        threadId,
        updatedAt: Date.now(),
        messages: kept,
      };
      const file = this.file(threadId);
      // 先写临时文件再改名：进程被杀时不会留下半截 JSON
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, file);
    } catch {
      // 落盘失败不影响当前会话继续用
    }
  }

  list(): SessionMeta[] {
    try {
      return fs
        .readdirSync(this.dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => {
          const full = path.join(this.dir, f);
          try {
            const raw = JSON.parse(fs.readFileSync(full, "utf8")) as {
              threadId?: string;
              updatedAt?: number;
              messages?: ChatMessage[];
            };
            const msgs = raw.messages ?? [];
            const lastUser = [...msgs].reverse().find((m) => m.role === "user");
            return {
              threadId: raw.threadId ?? f.replace(/\.json$/, ""),
              updatedAt: raw.updatedAt ?? fs.statSync(full).mtimeMs,
              messages: msgs.length,
              preview: (lastUser?.content ?? "").slice(0, 60),
            };
          } catch {
            return null;
          }
        })
        .filter((x): x is SessionMeta => x !== null)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  }

  remove(threadId: string): boolean {
    try {
      fs.unlinkSync(this.file(threadId));
      return true;
    } catch {
      return false;
    }
  }
}
