/**
 * 本地状态目录与配置
 *
 * 所有持久化内容（配置、历史、审计、记忆）都放在 ~/.pocketagent 下，
 * 与工作区分离：工作区是"干活的地方"，这里是"记事儿的地方"。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelsConfig } from "./models.js";
import type { VaultMountConfig } from "./vaults.js";
import type { WebSearchConfig } from "./web-tools.js";
import type { McpServerConfig } from "./mcp.js";
import type { ProactiveConfig } from "./proactive.js";

export type PermissionAction = "allow" | "ask" | "deny";

/** 任务拆分策略：off 永不拆 / heuristic 规则切分（默认）/ llm 允许模型规划 */
export type PlannerSetting = "off" | "heuristic" | "llm";

/** 事件分发形态：program 程序分发（零成本）/ llm 常驻模型调度会话（默认） */
export type RouterSetting = "program" | "llm";

export interface PocketConfig {
  /** 工作区根目录，文件工具与 shell 都被限制在这里 */
  workspace: string;
  /** 每个工具的默认权限 */
  permissions: Record<string, PermissionAction>;
  /** 单次任务里最多几轮工具调用，防止打转 */
  maxToolSteps: number;
  /** 同步 shell 工具调用的超时（毫秒）：模型在这一步里等结果，只能短 */
  commandTimeoutMs: number;
  /** 后台作业的时间预算（毫秒）：命令转后台后可以跑很久，默认十分钟 */
  jobTimeoutMs: number;
  /** 一句话多件事时是否拆分并发执行 */
  planner: PlannerSetting;
  /**
   * 谁来判事件：llm = 常驻模型调度会话（默认，能读怯意图与归属）；
   * program = 纯程序分发（按 threadId 派给空闲 Worker，不调模型）。
   */
  router: RouterSetting;
  /**
   * 状态后端地址（可选）。设了就表示"状态放远端，计算留本机"；
   * 不设则写本地 `~/.pocketagent`。不做自动发现——算错一次状态就写到别人机器上了。
   */
  stateUrl?: string;
  /**
   * 多提供商与按职责分层模型路由配置（可选）。
   * 不写时自动从 DEEPSEEK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY 推导。
   */
  models?: ModelsConfig;
  /** 挂载的个人本地知识库目录列表（P10，默认只读） */
  vaults?: VaultMountConfig[];
  /** 联网搜索后端配置（P10，可选 tavily / brave / searxng / duckduckgo） */
  webSearch?: WebSearchConfig;
  /** 标准 MCP 外部服务列表（P10，支持 stdio command 与 http url） */
  mcpServers?: Record<string, McpServerConfig>;
  /** 主动式管家配置（P11：免打扰时段、早晚简报时间与限频） */
  proactive?: ProactiveConfig;
}

export const DEFAULT_CONFIG: PocketConfig = {
  // 空字符串表示「跟随启动时的当前目录」。写成绝对路径则固定到该目录。
  workspace: "",
  permissions: {
    read_file: "allow",
    list_dir: "allow",
    update_memory: "allow",
    memory_search: "allow",
    memory_upsert: "allow",
    memory_forget: "allow",
    schedule_create: "allow",
    schedule_list: "allow",
    schedule_cancel: "allow",
    todo_manage: "allow",
    goal_manage: "allow",
    quick_log: "allow",
    web_search: "allow",
    web_fetch: "allow",
    vault_list: "allow",
    vault_search: "allow",
    vault_read: "allow",
    vault_write: "ask",
    load_skill: "allow",
    macos_reminders: "ask",
    macos_calendar: "ask",
    write_file: "ask",
    edit_file: "ask",
    run_shell: "ask",
  },
  maxToolSteps: 12,
  commandTimeoutMs: 60_000,
  jobTimeoutMs: 10 * 60_000,
  planner: "heuristic",
  router: "llm",
  stateUrl: process.env.POCKETAGENT_STATE_URL?.trim() || undefined,
};

export function stateDir(): string {
  return process.env.POCKETAGENT_HOME || path.join(os.homedir(), ".pocketagent");
}

export function ensureStateDir(): string {
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function configPath(): string {
  return path.join(stateDir(), "config.json");
}

export function envFilePath(): string {
  return path.join(stateDir(), ".env");
}

/**
 * 安全更新 `~/.pocketagent/.env` 中的指定环境变量（权限 0600，绝不把明文密钥写进 config.json 或仓库）。
 * 同时同步更新当前进程的 `process.env`，无需重启服务即可生效。
 */
export function upsertEnvSecret(envKey: string, secretValue: string, customStateDir?: string): void {
  const key = envKey.trim();
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(key)) {
    throw new Error(`环境变量名不合法（需为大写字母/数字/下划线）：${envKey}`);
  }
  const dir = customStateDir ?? ensureStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, ".env");
  const cleanVal = secretValue.replace(/[\r\n]/g, "").trim();
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : [];
  const kept: string[] = [];
  let replaced = false;
  for (const line of existing) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith(`${key}=`)) {
      if (cleanVal) kept.push(`${key}=${cleanVal}`);
      replaced = true;
    } else {
      kept.push(line);
    }
  }
  if (!replaced && cleanVal) {
    kept.push(`${key}=${cleanVal}`);
  }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, kept.join("\n") + (kept.length > 0 ? "\n" : ""), { mode: 0o600 });
  fs.renameSync(tmp, file);
  if (!customStateDir) {
    if (cleanVal) process.env[key] = cleanVal;
    else delete process.env[key];
  }
}

/** 原子更新 `~/.pocketagent/config.json` 中的 `models` 节点（保留其他全部用户配置） */
export function saveModelsConfigToDisk(models: ModelsConfig, customStateDir?: string): void {
  const dir = customStateDir ?? ensureStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.json");
  let current: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      current = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      current = { ...DEFAULT_CONFIG };
    }
  } else {
    current = { ...DEFAULT_CONFIG };
  }
  current.models = models;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/** 原子更新 `config.json` 中的 `vaults` 知识库挂载列表 */
export function saveVaultsConfigToDisk(vaults: VaultMountConfig[], customStateDir?: string): void {
  const dir = customStateDir ?? ensureStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.json");
  let current: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      current = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      current = { ...DEFAULT_CONFIG };
    }
  } else {
    current = { ...DEFAULT_CONFIG };
  }
  current.vaults = vaults;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/** 原子更新 `config.json` 中的 `mcpServers` 外部工具服务配置 */
export function saveMcpConfigToDisk(
  mcpServers: Record<string, McpServerConfig>,
  customStateDir?: string,
): void {
  const dir = customStateDir ?? ensureStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.json");
  let current: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      current = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      current = { ...DEFAULT_CONFIG };
    }
  } else {
    current = { ...DEFAULT_CONFIG };
  }
  current.mcpServers = mcpServers;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

export function historyPath(): string {
  return path.join(stateDir(), "history");
}

export function auditPath(): string {
  return path.join(stateDir(), "audit.jsonl");
}

/** 读取配置；文件不存在时写入一份默认配置，方便用户直接改 */
export function loadConfig(): PocketConfig {
  ensureStateDir();
  const file = configPath();
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", "utf8");
    return { ...DEFAULT_CONFIG, workspace: process.cwd() };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<PocketConfig>;
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      // 未显式固定工作区时，始终以启动目录为准：在哪个项目里启动就在哪个项目里干活
      workspace: raw.workspace?.trim() || process.env.POCKETAGENT_WORKSPACE || process.cwd(),
      permissions: { ...DEFAULT_CONFIG.permissions, ...(raw.permissions ?? {}) },
    };
  } catch {
    // 配置坏了不能让程序起不来，回退默认值
    return { ...DEFAULT_CONFIG, workspace: process.cwd() };
  }
}

/** 把工作区内部路径解析成绝对路径；越界或符号链接逃逸时抛错 */
export function resolveInsideWorkspace(root: string, target: string): string {
  const absRoot = fs.realpathSync(path.resolve(root));
  const abs = path.resolve(absRoot, target);
  const rel = path.relative(absRoot, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`路径越界，已拒绝：${target}`);
  }
  // 目标已存在时，额外校验真实路径（防符号链接逃逸）
  if (fs.existsSync(abs)) {
    const real = fs.realpathSync(abs);
    const realRel = path.relative(absRoot, real);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new Error(`符号链接指向工作区外，已拒绝：${target}`);
    }
    return real;
  }
  // 目标不存在：校验父目录的真实路径
  const parent = path.dirname(abs);
  if (fs.existsSync(parent)) {
    const realParent = fs.realpathSync(parent);
    const realRel = path.relative(absRoot, realParent);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new Error(`父目录指向工作区外，已拒绝：${target}`);
    }
  }
  return abs;
}

/** 相对工作区的展示路径，便于日志和 CLI 显示 */
export function displayPath(root: string, abs: string): string {
  const rel = path.relative(path.resolve(root), abs);
  return rel === "" ? "." : rel;
}
