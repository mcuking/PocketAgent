/**
 * 工具层 —— Agent 的"手"
 *
 * 每个工具都要回答三件事：
 *  1. 给模型看的 JSON Schema（它据此决定怎么调）；
 *  2. 给用户看的一句话摘要（审批时用人与模型都看得懂的话）；
 *  3. 真正的执行逻辑。
 *
 * 所有文件与命令都被限制在配置的工作区内。越界由 config.ts 的
 * resolveInsideWorkspace 拦截，危险命令由 permissions.ts 拦截。
 */

import fs from "node:fs";
import path from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";

const execAsync = promisify(exec);

export interface ToolContext {
  workspace: string;
  commandTimeoutMs: number;
  /**
   * 后台作业（run_shell 走 jobs.start()）的默认超时。
   * 必须与 commandTimeoutMs 分开：那个是「同步工具调用等人」的上限（60s），
   * 而后台作业的存在意义就是跑长命令。两者混用会让 sleep 300 在 60 秒被杀。
   */
  jobTimeoutMs?: number;
  /** 当前任务所属会话：记忆作用域按它取，别的工具也用得上 */
  threadId?: string;
  /** 这次运行的角色/项目作用域，用来把记忆写进对的那一层 */
  scope?: { role?: string; project?: string };
  /**
   * 长期记忆写入入口（update_memory 工具用）。
   * 带 scope：写进「这个项目/这个角色」那一层，而不是污染全局。
   */
  remember?: (
    ns: string,
    key: string,
    value: unknown,
    scope?: { role?: string; project?: string },
  ) => Promise<void>;
  recall?: (
    ns: string,
    scope?: { role?: string; project?: string },
  ) => Promise<{ key: string; value: unknown }[]>;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** 审批面板上显示的一句话 */
  summarize(args: Record<string, unknown>): string;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string") throw new Error(`参数 ${key} 必须是字符串`);
  return v;
}

export const readFileTool: ToolSpec = {
  name: "read_file",
  description: "读取工作区内的一个文本文件。大文件请配合 offset/limit 分段读取。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对工作区的文件路径" },
      offset: { type: "number", description: "起始行号，从 1 开始" },
      limit: { type: "number", description: "最多读取多少行，默认 400" },
    },
    required: ["path"],
  },
  summarize: (a) => `读取文件 ${a.path}`,
  async run(args, ctx) {
    const { resolveInsideWorkspace, displayPath } = await import("./config.js");
    const abs = resolveInsideWorkspace(ctx.workspace, str(args, "path"));
    if (!fs.existsSync(abs)) throw new Error(`文件不存在：${displayPath(ctx.workspace, abs)}`);
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) throw new Error("这是一个目录，请用 list_dir");
    if (stat.size > 2 * 1024 * 1024) throw new Error("文件超过 2MB，拒绝整读，请用 offset/limit");

    const content = fs.readFileSync(abs, "utf8");
    const lines = content.split("\n");
    const offset = Math.max(1, Number(args.offset ?? 1));
    const limit = Math.max(1, Math.min(2000, Number(args.limit ?? 400)));
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const numbered = slice.map((l, i) => `${offset + i}\t${l}`).join("\n");
    const more = offset - 1 + limit < lines.length ? `\n…（共 ${lines.length} 行，可继续用 offset 读取）` : "";
    return numbered + more;
  },
};

export const writeFileTool: ToolSpec = {
  name: "write_file",
  description: "在工作区内创建或覆盖一个文本文件。覆盖已有文件请先用 read_file 确认内容。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对工作区的文件路径" },
      content: { type: "string", description: "完整文件内容" },
    },
    required: ["path", "content"],
  },
  summarize: (a) => `写入文件 ${a.path}（${String(a.content ?? "").length} 字符）`,
  async run(args, ctx) {
    const { resolveInsideWorkspace, displayPath } = await import("./config.js");
    const abs = resolveInsideWorkspace(ctx.workspace, str(args, "path"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, str(args, "content"), "utf8");
    return `已写入 ${displayPath(ctx.workspace, abs)}`;
  },
};

export const editFileTool: ToolSpec = {
  name: "edit_file",
  description: "对工作区内的文件做精确替换：把 oldText 换成 newText，oldText 必须唯一命中。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对工作区的文件路径" },
      oldText: { type: "string", description: "要被替换的原文，需唯一" },
      newText: { type: "string", description: "替换后的文本" },
    },
    required: ["path", "oldText", "newText"],
  },
  summarize: (a) => `编辑文件 ${a.path}`,
  async run(args, ctx) {
    const { resolveInsideWorkspace, displayPath } = await import("./config.js");
    const abs = resolveInsideWorkspace(ctx.workspace, str(args, "path"));
    if (!fs.existsSync(abs)) throw new Error("文件不存在，请用 write_file 创建");
    const raw = fs.readFileSync(abs, "utf8");
    const oldText = str(args, "oldText");
    const first = raw.indexOf(oldText);
    if (first < 0) throw new Error("oldText 在文件中不存在，请先 read_file 核对原文");
    if (raw.indexOf(oldText, first + 1) >= 0) throw new Error("oldText 命中多处，请提供更长、唯一的片段");
    fs.writeFileSync(abs, raw.slice(0, first) + str(args, "newText") + raw.slice(first + oldText.length), "utf8");
    return `已更新 ${displayPath(ctx.workspace, abs)}`;
  },
};

export const listDirTool: ToolSpec = {
  name: "list_dir",
  description: "列出工作区内某个目录的条目，含类型与大小。",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "相对工作区的目录路径，默认根目录" } },
  },
  summarize: (a) => `列出目录 ${a.path ?? "."}`,
  async run(args, ctx) {
    const { resolveInsideWorkspace, displayPath } = await import("./config.js");
    const abs = resolveInsideWorkspace(ctx.workspace, typeof args.path === "string" && args.path ? args.path : ".");
    if (!fs.existsSync(abs)) throw new Error("目录不存在");
    if (!fs.statSync(abs).isDirectory()) throw new Error("这不是目录");
    const entries = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    if (entries.length === 0) return "（空目录）";
    return entries
      .map((e) => {
        if (e.isDirectory()) return `${e.name}/`;
        const size = fs.statSync(path.join(abs, e.name)).size;
        return `${e.name}  ${formatSize(size)}`;
      })
      .join("\n");
  },
};

export const runShellTool: ToolSpec = {
  name: "run_shell",
  description:
    "在工作区内执行一条 shell 命令并返回输出。适合查看环境、跑测试、构建。危险命令会被拒绝。",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "要执行的命令" },
      cwd: { type: "string", description: "相对工作区的执行目录，默认根目录" },
      timeoutMs: {
        type: "number",
        description:
          "后台作业的时间预算（毫秒）。长命令（构建、抓取、等待）请显式给一个值；" +
          "不填就按默认上限（通常 10 分钟），超过上限会被收敛。",
      },
    },
    required: ["command"],
  },
  summarize: (a) => `执行命令：${String(a.command ?? "").slice(0, 120)}`,
  async run(args, ctx) {
    const { resolveInsideWorkspace, displayPath } = await import("./config.js");
    const cwd = resolveInsideWorkspace(
      ctx.workspace,
      typeof args.cwd === "string" && args.cwd ? args.cwd : ".",
    );
    const command = str(args, "command");
    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd,
        timeout: ctx.commandTimeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        shell: "/bin/bash",
      });
      const out = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
      return `$ ${command}  (${displayPath(ctx.workspace, cwd)})\n${out || "（无输出）"}`;
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number; killed?: boolean };
      if (e.killed)
        throw new Error(
          `命令超时（${ctx.commandTimeoutMs}ms）已终止。不要原样重试：` +
            "缩小范围、分批执行，或换一条更快的命令；也可以先给出目前掌握的部分结论。",
        );
      const body = [e.stdout?.trim(), e.stderr?.trim()].filter(Boolean).join("\n");
      throw new Error(`命令退出码 ${e.code ?? "未知"}\n${body.slice(0, 2000)}`);
    }
  },
};

export const updateMemoryTool: ToolSpec = {
  name: "update_memory",
  description:
    "把值得长期记住的事实写进长期记忆（用户偏好、项目约定、重要结论）。ns 常用 user / project。",
  parameters: {
    type: "object",
    properties: {
      ns: { type: "string", description: "命名空间，如 user 或 project" },
      key: { type: "string", description: "记忆的键" },
      value: { type: "string", description: "记忆的内容" },
    },
    required: ["ns", "key", "value"],
  },
  summarize: (a) => `记住 ${a.ns}/${a.key}`,
  async run(args, ctx) {
    if (!ctx.remember) throw new Error("当前运行环境未接入长期记忆");
    await ctx.remember(str(args, "ns"), str(args, "key"), str(args, "value"), ctx.scope);
    const where = ctx.scope?.project
      ? `（本项目的约定，别的项目看不到）`
      : ctx.scope?.role
        ? `（本角色的口径）`
        : `（全局）`;
    return `已记住 ${String(args.ns)}/${String(args.key)}${where}`;
  },
};

export const ALL_TOOLS: ToolSpec[] = [
  readFileTool,
  listDirTool,
  writeFileTool,
  editFileTool,
  runShellTool,
  updateMemoryTool,
];

export class ToolRegistry {
  private tools = new Map<string, ToolSpec>();

  constructor(specs: ToolSpec[] = ALL_TOOLS) {
    for (const s of specs) this.tools.set(s.name, s);
  }

  get(name: string): ToolSpec | undefined {
    return this.tools.get(name);
  }

  list(): ToolSpec[] {
    return [...this.tools.values()];
  }

  /** 转成 OpenAI 兼容的 tools 参数 */
  toOpenAI(): { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[] {
    return this.list().map((t) => ({
      type: "function" as const,
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / 1024 / 1024).toFixed(1)}M`;
}
