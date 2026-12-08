/**
 * 状态后端 —— 把「记事儿」从「干活」里拆出来
 *
 * 现在的进程是这样一件事：把工作区的活干完，顺手把任务快照、历史、记忆写在本地
 * `~/.pocketagent` 里。问题不在于它朴素，而在于**它假设进程与状态同生共死**：
 * 换台机器接着干，什么都要重来；进程崩了，正在跑的活只有一份快照可依。
 *
 * 真正想拆开的是两件不同寿命的东西：
 *
 *   计算  短命、可随意重启、可以在任何一台机器上跑
 *   状态  长命、要能跟着人走、谁在跑都应该读到同一份
 *
 * 所以这里只做一件事：给"状态放哪儿"一个接口。文件后端就是今天的行为，
 * HTTP 后端就是"状态放远端"的最小形态。**计算侧不做任何特殊处理**——它照样
 * 起任务、跑命令，只是读写状态时多走一层。
 *
 * 不在这里做的事，说清楚免得误会：
 *  - 不是分布式锁。多人同时跑，写的是各自的 key，冲突由调用方决定语义。
 *  - 不是数据库。只提供 get/put/delete/list 四个动作，够存快照与记忆，
 *    不够做查询；一旦需要查询，说明该上真正的存储了。
 */

import fs from "node:fs";
import path from "node:path";

export interface StateBackend {
  /** 后端标识，写进日志让人知道这份状态在哪儿 */
  readonly kind: string;
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  /** 列出某前缀下的所有 key（不含值） */
  list(prefix: string): Promise<string[]>;
}

/** 把 key 变成安全的相对路径：不允许 `..` 与绝对路径逃出根目录 */
function safeRel(key: string): string {
  const clean = key.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = clean.split("/").filter((p) => p && p !== "." && p !== "..");
  if (parts.length === 0) throw new Error(`非法状态 key：${key}`);
  return parts.join("/");
}

/**
 * 文件后端：今天的行为，原子写（tmp + rename）。
 *
 * 原子写不是为了性能，是为了「崩在写一半」时读到的仍是上一份完整状态——
 * 快照写成半截 JSON，下次启动解析失败，用户看到的是"任务全丢了"。
 */
export class FileBackend implements StateBackend {
  readonly kind = "file";

  constructor(private readonly root: string) {
    fs.mkdirSync(root, { recursive: true });
  }

  private file(key: string): string {
    return path.join(this.root, safeRel(key));
  }

  async get(key: string): Promise<string | undefined> {
    try {
      return fs.readFileSync(this.file(key), "utf8");
    } catch {
      return undefined;
    }
  }

  async put(key: string, value: string): Promise<void> {
    const target = this.file(key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, value, "utf8");
    fs.renameSync(tmp, target);
  }

  async delete(key: string): Promise<void> {
    try {
      fs.unlinkSync(this.file(key));
    } catch {
      // 本来就不存在
    }
  }

  async list(prefix: string): Promise<string[]> {
    const base = path.join(this.root, safeRel(prefix || "x").replace(/\/x$/, ""));
    const out: string[] = [];
    const walk = (dir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else if (!entry.name.endsWith(".tmp")) out.push(path.relative(this.root, abs));
      }
    };
    walk(base);
    return out.sort();
  }
}

/**
 * HTTP 后端：状态放远端，计算侧仍然是这台机器。
 *
 * 协议故意做成最笨的形状（GET/PUT/DELETE + 一个 list 查询），
 * 这样远端可以是任何一个十行的服务，不必先有一个"平台"。
 */
export class HttpBackend implements StateBackend {
  readonly kind = "http";

  constructor(
    private readonly baseUrl: string,
    private readonly token?: string,
    private readonly timeoutMs = 10_000,
  ) {}

  private url(key: string, list = false): string {
    const u = new URL(this.baseUrl.replace(/\/+$/, "") + "/state");
    if (list) u.searchParams.set("prefix", key);
    else u.searchParams.set("key", key);
    return u.toString();
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.token) h.authorization = `Bearer ${this.token}`;
    return h;
  }

  private async call(input: string, init: RequestInit): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await fetch(input, { ...init, headers: this.headers(), signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async get(key: string): Promise<string | undefined> {
    const res = await this.call(this.url(key), { method: "GET" });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`状态读取失败：HTTP ${res.status}`);
    return await res.text();
  }

  async put(key: string, value: string): Promise<void> {
    const res = await this.call(this.url(key), { method: "PUT", body: value });
    if (!res.ok) throw new Error(`状态写入失败：HTTP ${res.status}`);
  }

  async delete(key: string): Promise<void> {
    const res = await this.call(this.url(key), { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw new Error(`状态删除失败：HTTP ${res.status}`);
  }

  async list(prefix: string): Promise<string[]> {
    const res = await this.call(this.url(prefix, true), { method: "GET" });
    if (!res.ok) throw new Error(`状态列表失败：HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: string[] };
    return body.keys ?? [];
  }
}

/** 进程内后端：测试用，也用于「这次不落盘」的临时运行 */
export class MemoryBackend implements StateBackend {
  readonly kind = "memory";
  private data = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.data.get(key);
  }

  async put(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

/**
 * 按配置挑后端。
 *
 * 一个环境变量就够：设了 `POCKETAGENT_STATE_URL` 就走远端，没设就走本地文件。
 * 不做"自动发现"——算错一次，状态就写到别人机器上了。
 */
export function openBackend(opts: {
  stateUrl?: string;
  token?: string;
  root: string;
}): StateBackend {
  const url = opts.stateUrl?.trim();
  if (url) return new HttpBackend(url, opts.token);
  return new FileBackend(opts.root);
}
