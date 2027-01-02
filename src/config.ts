/**
 * 本地状态目录与配置
 *
 * 所有持久化内容（配置、历史、审计、记忆）都放在 ~/.pocketagent 下，
 * 与工作区分离：工作区是"干活的地方"，这里是"记事儿的地方"。
 */

import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { validateRules, type IntakePolicy } from "./intake.js";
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
  /** 联网搜索后端配置（P10，可选 tavily / brave / searxng / duckduckgo；未指定 provider 时按序故障转移） */
  webSearch?: WebSearchConfig;
  /** 标准 MCP 外部服务列表（P10，支持 stdio command 与 http url） */
  mcpServers?: Record<string, McpServerConfig>;
  /** 主动式管家配置（P11 免打扰/简报；P23 外部订阅源与推送通道） */
  proactive?: ProactiveConfig;
  /**
   * 准入策略（可选）。未配置时保持 `DEFAULT_INTAKE`（mode "auto"，无名单无规则），
   * 单机无感开箱体验零变化；结构由 `IntakePolicySchema` 校验，规则经 `validateRules` 自检。
   */
  intake?: IntakePolicy;
  /**
   * P20：固定公网域名的 HTTPS origin（例如 https://pa.example.com）。
   * 密钥永远不放这里；云隧道的 CLOUDFLARE_TUNNEL_TOKEN 只存状态目录的 .env（0600）。
   */
  publicDomain?: string;
}

/** 准入策略的 zod 结构校验（严格模式：多余字段直接拒绝，避免配置写错键名被静默丢弃） */
const intakeRuleMatchSchema = z
  .object({
    keywords: z.array(z.string()).optional(),
    regex: z.string().optional(),
    channels: z.array(z.string()).optional(),
    senders: z.array(z.string()).optional(),
    sources: z.array(z.string()).optional(),
  })
  .strict();

const intakeRuleSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    instruction: z.string(),
    enabled: z.boolean().optional(),
    match: intakeRuleMatchSchema.optional(),
    speculative: z.boolean().optional(),
  })
  .strict();

const admissionTableSchema = z
  .object({
    mentionedByStranger: z.enum(["explicit", "inferred", "ignore"]).optional(),
    followUpByKnown: z.enum(["explicit", "inferred", "ignore"]).optional(),
    unaddressedByKnown: z.enum(["explicit", "inferred", "ignore"]).optional(),
    followUpByStranger: z.enum(["explicit", "inferred", "ignore"]).optional(),
    unaddressedByStranger: z.enum(["inferred", "ignore"]).optional(),
  })
  .strict();

export const IntakePolicySchema = z
  .object({
    mode: z.enum(["off", "observe", "auto"]),
    allowedSenders: z.array(z.string()).optional(),
    botSenders: z.array(z.string()).optional(),
    admission: admissionTableSchema.optional(),
    rules: z.array(intakeRuleSchema).optional(),
  })
  .strict();

/**
 * 校验一份准入策略：先过 zod 结构（严格模式），再过 `validateRules` 规则自检。
 * 任一步发现问题都抛错——坏规则绝不能带着「写了等于没写 / 命中一切」的隐患落地。
 */
export function parseIntakePolicy(value: unknown): IntakePolicy {
  const result = IntakePolicySchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    throw new Error(`准入策略结构不合法（${where}${issue?.message ?? "未知问题"}）`);
  }
  const problems = validateRules(result.data.rules ?? []);
  if (problems.length > 0) {
    throw new Error(`准入规则有 ${problems.length} 处问题：\n- ${problems.join("\n- ")}`);
  }
  return result.data;
}

/** 读取配置时消毒 `intake` 字段：缺失或非法都回退 undefined（即 DEFAULT_INTAKE），绝不让坏策略进入运行时 */
function sanitizeIntake(value: unknown): IntakePolicy | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return parseIntakePolicy(value);
  } catch {
    return undefined;
  }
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
    // 跨 Run 记忆（instructions.md / progress / reported.md）只写状态目录，threadId 由运行上下文绑定
    run_memory: "allow",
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
    // P21：本机节点独占的只读知识库别名与原有只读知识库保持同档信任；
    // 原生日历/提醒事项仍为 ask，由 Mac 本机审批者确认。
    mac_vault_search: "allow",
    mac_vault_read: "allow",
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
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // 某些文件系统不支持 chmod；临时文件已按 0600 创建
  }
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // 同上：不因不支持 POSIX 权限而中断密钥轮换
  }
  if (!customStateDir) {
    if (cleanVal) process.env[key] = cleanVal;
    else delete process.env[key];
  }
}

/**
 * P20：校验并归一化固定公网域名。只接受带主机名的 HTTPS origin，
 * 拒绝 userinfo、路径、查询串、fragment，避免把配置误当成可拼接的任意 URL。
 * 空值表示未配置（回退 Quick Tunnel）。
 */
export function normalizePublicDomain(value: string | null | undefined): string | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  if (raw.length > 2048) throw new Error("固定域名过长");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("固定域名格式无效，请填写 https://pa.example.com 这样的地址");
  }
  if (parsed.protocol !== "https:") throw new Error("固定域名必须使用 https://");
  if (parsed.username || parsed.password) throw new Error("固定域名不能包含用户名或密码");
  if (parsed.search || parsed.hash) throw new Error("固定域名不能包含查询串或 #fragment");
  if ((parsed.pathname !== "/" && parsed.pathname !== "") || raw.includes("?") || raw.includes("#")) {
    throw new Error("固定域名只能是 origin（例如 https://pa.example.com），不能带路径");
  }
  const host = parsed.hostname;
  const bareHost = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host.startsWith(".") ||
    host.endsWith(".") ||
    !host.includes(".") ||
    isIP(bareHost) !== 0 ||
    bareHost === "localhost" ||
    bareHost.endsWith(".localhost")
  ) {
    throw new Error("固定域名需要是完整公网主机名（例如 pa.example.com）");
  }
  return parsed.origin;
}

/**
 * P20：原子更新状态目录 config.json 的 publicDomain（保留其他全部用户字段）。
 * 传 null / 空串会删除该字段，使服务回到零配置 Quick Tunnel。
 */
export function savePublicDomainToDisk(
  publicDomain: string | null | undefined,
  customStateDir?: string,
): string {
  const normalized = normalizePublicDomain(publicDomain);
  const dir = customStateDir ?? ensureStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.json");
  let current: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        current = parsed as Record<string, unknown>;
      } else {
        current = { ...DEFAULT_CONFIG };
      }
    } catch {
      current = { ...DEFAULT_CONFIG };
    }
  } else {
    current = { ...DEFAULT_CONFIG };
  }
  if (normalized) current.publicDomain = normalized;
  else delete current.publicDomain;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // 非 POSIX 文件系统
  }
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // 非 POSIX 文件系统
  }
  return file;
}

export type TunnelConfigSaveStage = "domain" | "token" | "rollback";

/** 状态目录 .env 中保存 Cloudflare Named Tunnel Token 的键（由 tunnel.ts 再导出）。 */
export const CLOUDFLARE_TUNNEL_TOKEN_KEY = "CLOUDFLARE_TUNNEL_TOKEN";

/** 固定隧道双文件写入的失败阶段；不携带路径、用户输入或底层错误文本。 */
export class TunnelConfigSaveError extends Error {
  constructor(readonly stage: TunnelConfigSaveStage) {
    super(
      stage === "domain"
        ? "保存固定域名配置失败"
        : stage === "token"
          ? "保存 Cloudflare 隧道令牌失败"
          : "固定域名配置回滚失败",
    );
    this.name = "TunnelConfigSaveError";
  }
}

/**
 * P20：保存固定域名与（可选的）Cloudflare Token。
 * config.json 与 .env 无法组成跨文件原子事务：先对 config.json 做字节快照，
 * 若随后 .env 写入失败则原子恢复原配置（原本不存在则删除新建文件）。
 * 进程在两次 rename 之间被强杀、或回滚本身也失败时仍可能需要人工处理；
 * 后者以 stage="rollback" 明确报告，绝不让调用方误以为域名设置没有变化。
 */
export function saveTunnelConfigToDisk(
  publicDomain: string | null | undefined,
  tokenUpdate: { provided: boolean; value: string | null },
  customStateDir?: string,
): void {
  const normalized = normalizePublicDomain(publicDomain);
  const dir = customStateDir ?? ensureStateDir();
  const file = path.join(dir, "config.json");
  let previous: { bytes: Buffer; mode: number } | null = null;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error("config.json is not a regular file");
    previous = { bytes: fs.readFileSync(file), mode: stat.mode & 0o777 };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new TunnelConfigSaveError("domain");
    }
  }

  try {
    savePublicDomainToDisk(normalized, dir);
  } catch {
    throw new TunnelConfigSaveError("domain");
  }
  if (!tokenUpdate.provided) return;

  try {
    upsertEnvSecret(CLOUDFLARE_TUNNEL_TOKEN_KEY, tokenUpdate.value ?? "", dir);
  } catch {
    try {
      if (previous) {
        const tmp = `${file}.rollback.tmp`;
        fs.writeFileSync(tmp, previous.bytes, { mode: previous.mode });
        try {
          fs.chmodSync(tmp, previous.mode);
        } catch {
          // 非 POSIX 文件系统
        }
        fs.renameSync(tmp, file);
        try {
          fs.chmodSync(file, previous.mode);
        } catch {
          // 非 POSIX 文件系统
        }
      } else {
        fs.rmSync(file, { force: true });
      }
    } catch {
      throw new TunnelConfigSaveError("rollback");
    }
    throw new TunnelConfigSaveError("token");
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

/**
 * P23：把主动式管家配置（含可能带密钥的订阅/推送 webhook）写回 config.json。
 * 仅运行期 ~/.pocketagent/config.json 持有；保留其它字段，临时文件 0600 原子替换。
 */
export function saveProactiveConfigToDisk(
  proactive: ProactiveConfig,
  customStateDir?: string,
): string {
  const dir = customStateDir ?? ensureStateDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.json");
  let current: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new Error("config.json 无法解析，已拒绝覆盖损坏的配置文件");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("config.json 根节点不是对象，已拒绝覆盖配置文件");
    }
    current = parsed as Record<string, unknown>;
  } else {
    current = { ...DEFAULT_CONFIG };
  }
  const prior =
    current.proactive && typeof current.proactive === "object"
      ? (current.proactive as Record<string, unknown>)
      : {};
  current.proactive = { ...prior, ...proactive };
  // 独立临时文件避免并发保存相互截断；写入/替换失败时清理临时文件并保留旧盘。
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 清理失败不覆盖原始写盘错误
    }
    throw err;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // 某些文件系统不支持 chmod；临时文件已按 0600 创建
  }
  return file;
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
      // 准入策略必须过结构+规则双重校验；缺失或非法一律回退 undefined（DEFAULT_INTAKE）
      intake: sanitizeIntake(raw.intake),
    };
  } catch {
    // 配置坏了不能让程序起不来，回退默认值
    return { ...DEFAULT_CONFIG, workspace: process.cwd() };
  }
}

/** 原子更新 `config.json` 中的 `intake` 准入策略（保留其他全部用户字段；策略写入前再次完整校验） */
export function saveIntakeConfigToDisk(intake: IntakePolicy, customStateDir?: string): void {
  const validated = parseIntakePolicy(intake);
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
  current.intake = validated;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // 非 POSIX 文件系统
  }
  fs.renameSync(tmp, file);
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
