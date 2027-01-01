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
import type { MemoryLayer, PersonalMemoryStore } from "./memory-store.js";
import type { RunMemoryStore } from "./run-memory.js";
import type { Scheduler } from "./scheduler.js";
import type { PersonalTodoStore } from "./todos.js";
import type { VaultManager } from "./vaults.js";
import type { SkillRegistry } from "./skills.js";
import type { WebSearchConfig } from "./web-tools.js";
import { PERSONAL_TOOLS, vaultReadTool, vaultSearchTool } from "./personal-tools.js";
import { MACOS_TOOLS, macosCalendarTool, macosRemindersTool } from "./macos-tools.js";
import { isRichDocument, readDocumentAsText } from "./doc-reader.js";
import {
  NodeOfflineError,
  OFFLINE_NODE_MESSAGE,
  type NodeBridgeHub,
} from "./node-bridge.js";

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
  /** 三层个人记忆库（P9）：提供混合检索、画像演进（supersede）与隐私擦除 */
  memoryStore?: PersonalMemoryStore;
  /** 持久化日程提醒器（P10） */
  scheduler?: Scheduler;
  /** 个人待办、长期目标与随手记存储（P10） */
  todoStore?: PersonalTodoStore;
  /** 个人多知识库白名单挂载管理器（P10） */
  vaults?: VaultManager;
  /** 个人场景技能包注册表（P10） */
  skills?: SkillRegistry;
  /** 联网搜索可选配置（P10） */
  webSearch?: WebSearchConfig;
  /** 跨 Run 记忆文件层（run_memory 工具用）：独立用户指令 / 任务进度 / 已报告清单 */
  runMemory?: RunMemoryStore;
  /** 任务级中止信号：会长时间等待的工具（如 web_fetch / web_search）应据此尽快收尾 */
  signal?: AbortSignal;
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
  description:
    "读取工作区内的文件内容（支持文本/代码以及 Word .docx、Excel .xlsx、PPT .pptx、PDF .pdf 文档提取）。大文件配合 offset/limit 分段读取。",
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
    const maxBytes = isRichDocument(abs) ? 20 * 1024 * 1024 : 2 * 1024 * 1024;
    if (stat.size > maxBytes) throw new Error("文件体积超限，拒绝整读");

    const content = readDocumentAsText(abs);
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

export const memorySearchTool: ToolSpec = {
  name: "memory_search",
  description:
    "在用户的三层个人记忆库中按关键词或自然语言混合检索（L1 核心画像 / L2 历史经历 / L3 人物关系与偏好）。需要回忆用户习惯、过往决定或某位联系人背景时先调它。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "检索词或问题，如“老张”、“咖啡”、“汇报风格”" },
      layer: {
        type: "string",
        enum: ["persona", "episodic", "semantic"],
        description: "可选限定层级：persona（核心画像）/ episodic（历史经历）/ semantic（人物与偏好）",
      },
      limit: { type: "number", description: "最多返回几条，默认 8" },
      includeHistory: {
        type: "boolean",
        description: "是否附带已被新习惯接替的历史演变记录，默认 false",
      },
    },
    required: ["query"],
  },
  summarize: (a) => `检索记忆：「${String(a.query ?? "").slice(0, 40)}」`,
  async run(args, ctx) {
    const query = str(args, "query");
    if (ctx.memoryStore) {
      const layer =
        args.layer === "persona" || args.layer === "episodic" || args.layer === "semantic"
          ? (args.layer as MemoryLayer)
          : undefined;
      const limit = Math.max(1, Math.min(30, Number(args.limit ?? 8)));
      // P19：预取远程查询向量并显式传递（免共享状态依赖），失败自动降级本地哈希
      const queryVector = await ctx.memoryStore.primeQueryVector(query);
      const hits = ctx.memoryStore.search({
        query,
        layer,
        scope: ctx.scope,
        includeSuperseded: Boolean(args.includeHistory),
        limit,
        queryVector,
      });
      if (hits.length === 0) return `未找到与「${query}」相关的个人记忆`;
      return hits
        .map((m) => {
          const date = new Date(m.happenedAt).toISOString().slice(0, 10);
          const status = m.supersededBy ? ` [已演进→${m.supersededBy}]` : "";
          return `[${m.id}] (${m.layer}/${m.category} · ${m.key} · ${date})${status} ${m.content}`;
        })
        .join("\n");
    }
    if (ctx.recall) {
      const items = [
        ...(await ctx.recall("user", ctx.scope)),
        ...(await ctx.recall("project", ctx.scope)),
      ].filter(
        (i) =>
          i.key.toLowerCase().includes(query.toLowerCase()) ||
          String(i.value).toLowerCase().includes(query.toLowerCase()),
      );
      if (items.length === 0) return `未找到与「${query}」相关的记忆`;
      return items.map((i) => `${i.key}: ${String(i.value)}`).join("\n");
    }
    return "当前运行环境未接入记忆库";
  },
};

export const memoryUpsertTool: ToolSpec = {
  name: "memory_upsert",
  description:
    "写入或更新用户的三层个人记忆：persona（身份/作息/沟通风格/禁忌/阶段目标）、episodic（重要经历/决定/复盘）、semantic（人物档案/生活偏好/项目约定）。若某项习惯发生变化，复用原 key 会自动将旧偏好归档进演化链。",
  parameters: {
    type: "object",
    properties: {
      layer: {
        type: "string",
        enum: ["persona", "episodic", "semantic"],
        description: "记忆所属层级",
      },
      category: {
        type: "string",
        description:
          "细分维度：identity / routine / style / boundary / focus / person / preference / decision / event / project / fact",
      },
      key: {
        type: "string",
        description: "稳定主题键，如 style/report、person/老张、preference/drink",
      },
      content: { type: "string", description: "清晰客观的一句话陈述" },
      supersedesKey: {
        type: "string",
        description: "可选：若本条替代了另一个旧键名下的过时偏好，填入旧 key",
      },
      scopeLevel: {
        type: "string",
        enum: ["global", "project"],
        description: "默认 global（跨项目通用）；仅限当前项目的技术约定选 project",
      },
    },
    required: ["layer", "key", "content"],
  },
  summarize: (a) => `记录个人记忆 [${a.layer}] ${a.key}`,
  async run(args, ctx) {
    const layerRaw = str(args, "layer");
    const layer: MemoryLayer =
      layerRaw === "persona" || layerRaw === "episodic" || layerRaw === "semantic"
        ? layerRaw
        : "semantic";
    const key = str(args, "key");
    const content = str(args, "content");
    if (ctx.memoryStore) {
      const useProjectScope = args.scopeLevel === "project" && ctx.scope?.project;
      const res = ctx.memoryStore.upsert({
        layer,
        category: typeof args.category === "string" ? args.category : undefined,
        scope: useProjectScope ? { project: ctx.scope!.project } : undefined,
        key,
        content,
        supersedesKey: typeof args.supersedesKey === "string" ? args.supersedesKey : undefined,
        source: "explicit",
        confidence: 1.0,
        sourceThread: ctx.threadId,
      });
      if (res.status === "superseded") {
        return `已更新记忆 [${res.item.id}] ${layer}/${key}（旧记录 ${res.previousId} 已归入历史演化链）`;
      }
      if (res.status === "unchanged") {
        return `记忆 ${layer}/${key} 已存在且内容一致`;
      }
      return `已记住 [${res.item.id}] ${layer}/${key}`;
    }
    if (ctx.remember) {
      await ctx.remember(layer === "persona" ? "user" : "project", key, content, ctx.scope);
      return `已记住 ${layer}/${key}`;
    }
    throw new Error("当前运行环境未接入长期记忆");
  },
};

export const memoryForgetTool: ToolSpec = {
  name: "memory_forget",
  description: "按记忆 id 或主题 key 彻底删除个人记忆（用户明确要求忘掉某事或修正误记时调用）。",
  parameters: {
    type: "object",
    properties: {
      idOrKey: { type: "string", description: "记忆 id（mem_xxx）或主题 key" },
    },
    required: ["idOrKey"],
  },
  summarize: (a) => `遗忘记忆 ${a.idOrKey}`,
  async run(args, ctx) {
    if (!ctx.memoryStore) throw new Error("当前运行环境不支持按条删除记忆");
    const removed = ctx.memoryStore.forget(str(args, "idOrKey"), ctx.scope);
    return removed > 0 ? `已彻底遗忘 ${removed} 条相关记忆记录` : "未找到匹配的记忆条目";
  },
};

export const ALL_TOOLS: ToolSpec[] = [
  readFileTool,
  listDirTool,
  writeFileTool,
  editFileTool,
  runShellTool,
  updateMemoryTool,
  memorySearchTool,
  memoryUpsertTool,
  memoryForgetTool,
  ...PERSONAL_TOOLS,
  ...MACOS_TOOLS,
];

export class ToolRegistry {
  private tools = new Map<string, ToolSpec>();

  constructor(specs: ToolSpec[] = ALL_TOOLS) {
    for (const s of specs) this.tools.set(s.name, s);
  }

  /** 动态挂载外部工具（如 MCP Server 发现的工具） */
  register(spec: ToolSpec): void {
    this.tools.set(spec.name, spec);
  }

  registerAll(specs: ToolSpec[]): void {
    for (const s of specs) this.tools.set(s.name, s);
  }

  unregisterByPrefix(prefix: string): number {
    let removed = 0;
    for (const k of [...this.tools.keys()]) {
      if (k.startsWith(prefix)) {
        this.tools.delete(k);
        removed++;
      }
    }
    return removed;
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

// ─────────────────────── P21：Mac 本地节点独占工具 ───────────────────────
//
// 以下别名只在 Mac 节点进程内注册并执行；云端默认工具表不包含它们，
// 云端同名代理由 registerRemoteNodeTools() 注入，二者不会在同一进程混用。

export const MAC_VAULT_TOOLS: ToolSpec[] = [
  {
    ...vaultSearchTool,
    name: "mac_vault_search",
    description:
      "在本机 Mac 已挂载的个人知识库中按关键词检索文件名与正文（仅在本地节点权限与知识库路径沙箱内执行；其他设备需通过端云协同通道调用）。",
    summarize: (a) => `（本机节点）检索 Mac 个人知识库：「${String(a.query ?? "").slice(0, 40)}」`,
  },
  {
    ...vaultReadTool,
    name: "mac_vault_read",
    description:
      "读取本机 Mac 已挂载个人知识库中的指定文档内容（仅在本地节点权限与知识库路径沙箱内执行；不会访问白名单以外的路径）。",
    summarize: (a) => `（本机节点）读取 Mac 知识库文档 ${String(a.vault ?? "")}:${String(a.path ?? "").slice(0, 120)}`,
  },
];

/** 当前平台可交给 NodeConnector 的真实本地工具；非 darwin 不暴露原生 Apple 工具。 */
export function getNodeLocalTools(platform: NodeJS.Platform = process.platform): ToolSpec[] {
  const native = platform === "darwin" ? [macosCalendarTool, macosRemindersTool] : [];
  return [...native, ...MAC_VAULT_TOOLS];
}

function remoteProxySpec(
  native: ToolSpec,
  hub: NodeBridgeHub,
  localDescription: string,
): ToolSpec {
  return {
    name: native.name,
    description: localDescription,
    parameters: native.parameters,
    summarize: (args) => `${native.summarize(args)}（经本地 Mac 节点）`,
    async run(args) {
      try {
        return await hub.invoke(native.name, args);
      } catch (err) {
        if (err instanceof NodeOfflineError) return OFFLINE_NODE_MESSAGE;
        if (err instanceof Error) throw err;
        throw new Error("Mac 本地节点调用失败，请稍后重试");
      }
    },
  };
}

/**
 * 云端用的四个远程代理工具。只做参数转发和结果回传，绝不在云端直接执行
 * osascript 或读取云端文件来冒充本机结果。
 */
export function createRemoteNodeTools(hub: NodeBridgeHub): ToolSpec[] {
  return [
    remoteProxySpec(
      macosCalendarTool,
      hub,
      "通过已连接的本地 Mac 节点读取或创建 macOS 系统原生日历日程（节点离线时立即返回明确提示）。",
    ),
    remoteProxySpec(
      macosRemindersTool,
      hub,
      "通过已连接的本地 Mac 节点读取或创建 macOS 系统原生提醒事项（节点离线时立即返回明确提示）。",
    ),
    remoteProxySpec(
      MAC_VAULT_TOOLS[0],
      hub,
      "通过已连接的本地 Mac 节点检索其已挂载的个人知识库（仅在 Mac 本机权限与路径沙箱内执行；离线时立即返回明确提示）。",
    ),
    remoteProxySpec(
      MAC_VAULT_TOOLS[1],
      hub,
      "通过已连接的本地 Mac 节点读取其知识库文档（仅在 Mac 本机权限与路径沙箱内执行；离线时立即返回明确提示）。",
    ),
  ];
}

/** 在云端注册表覆盖/注入四个代理工具；返回注入的规格，便于调用方核对。 */
export function registerRemoteNodeTools(registry: ToolRegistry, hub: NodeBridgeHub): ToolSpec[] {
  const tools = createRemoteNodeTools(hub);
  registry.registerAll(tools);
  return tools;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  return `${(bytes / 1024 / 1024).toFixed(1)}M`;
}
