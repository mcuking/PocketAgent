/**
 * 多提供商模型中枢（ModelHub）—— P8
 *
 * 设计目标：
 *  1. 与具体网关/厂商彻底解耦：通过 `providers` 注册任意多个端点（DeepSeek、OpenAI、
 *     Anthropic、OpenRouter、本地 Ollama 或临时企业网关），换厂商只改配置不改代码；
 *  2. 按职责分层选模（`fast` / `smart` / `reasoning` / `vision` / `local`）：
 *     Router 判意图、历史摘要、巡检判官走轻量快模，复杂推演走推理强模；
 *  3. 主备降级链（Fallback）：网关瞬时 429/5xx/断连且尚未吐字时，自动切备选模型重试；
 *  4. 用量与延迟记账：按 `provider/model` 统计调用次数、Token 消耗、降级次数与平均耗时。
 */

import {
  createProviderLLM,
  LLMHttpError,
  OpenAIEmbeddingsClient,
  type ChatMessage,
  type ChatOptions,
  type ChatResponse,
  type LLM,
  type ProviderProtocol,
  type ReasoningEffort,
  type TokenUsage,
} from "./llm.js";

export type ModelRole = "fast" | "smart" | "reasoning" | "vision" | "local";
/** 语义向量槽位（P19）：与聊天槽位不同，不配时必须返回 null 走本地哈希兜底，绝不回退到 smart */
export type EmbeddingRole = "embedding";
export type AnyModelRole = ModelRole | EmbeddingRole;

export const MODEL_ROLES: readonly ModelRole[] = [
  "fast",
  "smart",
  "reasoning",
  "vision",
  "local",
];

export function isModelRole(value: string): value is ModelRole {
  return (MODEL_ROLES as readonly string[]).includes(value);
}

export function isEmbeddingRole(value: string): value is EmbeddingRole {
  return value === "embedding";
}

export type ModelCapability = "tools" | "vision" | "reasoning";

export interface ProviderModelMeta {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  capabilities?: ModelCapability[];
  reasoningEffort?: ReasoningEffort;
}

export interface ProviderEntryConfig {
  protocol?: ProviderProtocol;
  baseUrl: string;
  /** 直接写密钥，或通过 apiKeyEnv 指定环境变量名（推荐后者，避免明文落盘） */
  apiKey?: string;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  models?: ProviderModelMeta[];
}

export interface ModelsConfig {
  /** 未写 `<provider>/` 前缀时默认归属的 provider */
  defaultProvider?: string;
  providers?: Record<string, ProviderEntryConfig>;
  /**
   * 角色槽位映射：可写单个 `"provider/model"`，也可写数组 `["主模型", "备选1", "备选2"]`
   * 未显式配置的槽位自动回退到 `smart` 槽位。
   * 特例：`embedding` 槽位未显式配置时**不回退**，由 ModelHub.embed() 返回 null
   * 让上层走本地特征哈希光谱，避免把聊天模型错当向量模型调。
   */
  roles?: Partial<Record<AnyModelRole, string | string[]>>;
}

export interface CatalogModel extends ProviderModelMeta {
  provider: string;
  /** 完整标识：`provider/id` */
  spec: string;
  protocol: ProviderProtocol;
  source: "config" | "remote";
}

export interface ModelUsageStat {
  spec: string;
  calls: number;
  errors: number;
  fallbacksFromHere: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  totalLatencyMs: number;
  avgLatencyMs: number;
}

export interface UsageSummary {
  totalCalls: number;
  totalErrors: number;
  totalFallbacks: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  byModel: ModelUsageStat[];
}

/** 无任何可用密钥时的降级模型，保证 CLI/Demo/离线单测在空环境下随时能启动 */
export class MockFallbackLLM implements LLM {
  readonly modelName = "mock/offline";

  constructor(private readonly note = "") {}

  async complete(messages: ChatMessage[]): Promise<string> {
    const q = messages[messages.length - 1]?.content ?? "";
    return (
      `（模拟模型${this.note}）收到：「${q}」\n` +
      "请在 ~/.pocketagent/config.json 的 models.providers 或环境变量中配置真实模型密钥。"
    );
  }

  async stream(messages: ChatMessage[], onDelta: (delta: string) => void): Promise<string> {
    const full = await this.complete(messages);
    for (const ch of full) {
      onDelta(ch);
      await new Promise((r) => setTimeout(r, 4));
    }
    return full;
  }
}

function normalizeChain(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((s) => s.trim()).filter(Boolean);
}

const INVALID_MODEL_CODES = new Set([
  "model_not_found",
  "model_not_exist",
  "model_does_not_exist",
  "model_not_supported",
  "unknown_model",
  "unsupported_model",
  "unrecognized_model",
  "invalid_model",
  "invalid_model_id",
  "invalid_model_name",
  "model_deprecated",
  "model_retired",
]);

const INVALID_MODEL_PATTERNS = [
  // 英文：明确指向模型标识本身不存在/无效，而不是 tools、参数或协议不被支持
  /\b(?:model_not_found|model_not_exist|model_not_supported|invalid_model(?:_id|_name)?|unknown_model|unsupported_model|unrecognized_model)\b/,
  /\b(?:unknown|invalid|unsupported|unrecognized)\s+(?:[a-z0-9_-]+\s+){0,2}model\b(?!\s+(?:output|outputs|response|responses|reply|replies|result|results|generation|content|message|messages|format|formats|feature|features|capabilit(?:y|ies)|behavio(?:u)?rs?|parameter|parameters|argument|arguments|option|options|tool|tools|schema|schemas|config|configuration|request|requests|payload|payloads|reasoning|thinking|streaming|temperature|tool_choice)\b)/,
  /\bno\s+such\s+model\b/,
  /\bmodels?\s+(?:does\s+not\s+exist|doesn't\s+exist|not\s+found|not\s+supported|is\s+not\s+valid|isn't\s+valid|is\s+not\s+recognized|isn't\s+recognized|is\s+not\s+allowed|isn't\s+allowed|is\s+unknown|not\s+exist)\b/,
  /\bmodels?(?:\s+(?:name|id|identifier))?\s*[:/-]?\s*[`'"“]?(?!(?:are|is|was|were|do|does|not|have|has|outputs?|responses?|repl(?:y|ies)|results?|generations?|content|messages?|formats?|features?|capabilit(?:y|ies)|behavio(?:u)?rs?|parameters?|arguments?|options?|tools?|schemas?|configs?|configuration|requests?|payloads?|reasoning|thinking|streaming|temperature|tool_choice)\b)[a-z0-9][a-z0-9._:/-]*[`'"”]?\s+(?:does\s+not\s+exist|doesn't\s+exist|not\s+found|not\s+supported|is\s+not\s+supported|isn't\s+supported|is\s+not\s+valid|isn't\s+valid|is\s+not\s+recognized|isn't\s+recognized|is\s+not\s+allowed|isn't\s+allowed|is\s+unknown|is\s+invalid|is\s+unsupported)\b(?!\s+(?:for|with|in|on)\s+(?:tools?|tool[_\s]calling|functions?|function[_\s]calling|json|schemas?|structured|images?|vision|reasoning|thinking|streaming|embeddings?)\b)/,
  /\bnot\s+(?:a\s+)?(?:supported|valid|known|recognized)\s+model\b/,
  /\bnot\s+in\s+(?:the\s+)?(?:list\s+of\s+)?(?:supported|available|allowed)\s+models\b/,
  // 中文：事故中的“模型 X 不在 Codex 支持列表”，以及常见的模型不存在/无效表述
  /(?:模型|\bmodels?\b)[^。；;！？!?\n]{0,160}?(?:不在|未在)[^。；;！？!?\n]{0,40}?(?:支持列表|支持的模型|可用模型|可用列表|允许列表|白名单)/,
  /模型(?:名称|名|ID|id)?[^。；;！？!?\n]{0,160}?(?:不存在|未找到|未注册|未被识别|无法识别|无效(?!的?(?:JSON|json|参数|工具|输出|响应|格式|配置|能力|返回|回复|请求|协议|选项|设置|特性|功能|调用|类型|结果))|不受支持)/,
  /(?:无效|未知|非法|不受支持|不支持)的?模型(?!参数|工具|输出|响应|格式|配置|能力|返回|回复|请求|协议|选项|设置|特性|功能|调用|类型)/,
  /不存在(?:的|该|此)?模型/,
];

/**
 * 是否为“请求的模型本身无效”的 HTTP 400。
 * 这类错误重试备用模型只会掩盖真实配置错误；参数/工具不被某模型支持不属于此类。
 */
export function isInvalidModelRequestError(err: LLMHttpError): boolean {
  if (err.status !== 400) return false;
  const identifiers = [err.upstreamCode, err.upstreamType]
    .filter((v): v is string => Boolean(v))
    .map((v) => v.toLowerCase().replace(/[\s-]+/g, "_"));
  if (
    identifiers.some(
      (id) => INVALID_MODEL_CODES.has(id) || id.startsWith("invalid_model_") || id.startsWith("model_not_found"),
    )
  ) {
    return true;
  }
  const text = (err.upstreamMessage ?? err.message).toLowerCase();
  return INVALID_MODEL_PATTERNS.some((pattern) => pattern.test(text));
}

/** 判断错误是否属于上游瞬时故障（值得切备选模型重试） */
export function isRetriableModelError(err: unknown, callerSignal?: AbortSignal): boolean {
  // 用户或 Watchdog 主动取消时绝不重试备选模型
  if (callerSignal?.aborted) return false;
  if (err instanceof LLMHttpError) {
    if (
      err.status === 404 ||
      err.status === 408 ||
      err.status === 409 ||
      err.status === 429 ||
      err.status >= 500
    ) {
      return true;
    }
    // 无效模型/不存在的模型是永久配置错误，立即暴露，绝不拿备用模型掩盖
    if (isInvalidModelRequestError(err)) return false;
    // 其余业务 400 保留既有容灾语义：容量耗尽、不可用或模型能力不匹配时可尝试其他模型
    if (err.status === 400) {
      const diagnostic = err.upstreamMessage ?? err.message;
      const m = diagnostic.toLowerCase();
      return (
        m.includes("model_not_found") ||
        m.includes("does not exist") ||
        m.includes("not supported") ||
        m.includes("unavailable") ||
        m.includes("capacity") ||
        diagnostic.includes("不在") ||
        diagnostic.includes("不可用")
      );
    }
    return false;
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("fetch failed") ||
      msg.includes("econnrefused") ||
      msg.includes("econnreset") ||
      msg.includes("etimedout") ||
      msg.includes("socket hang up") ||
      msg.includes("network") ||
      msg.includes("请求超时") ||
      err.name === "AbortError" ||
      err.name === "TimeoutError"
    );
  }
  return false;
}

/**
 * 从环境变量兜底拼出一份默认 ModelsConfig。
 * 保持向后兼容：老用户只设了 DEEPSEEK_API_KEY（或 OPENAI_API_KEY / ANTHROPIC_API_KEY）
 * 而没改 config.json 时，依然开箱即用。
 */
export function synthesizeEnvModelsConfig(
  env: NodeJS.ProcessEnv = process.env,
): ModelsConfig {
  const providers: Record<string, ProviderEntryConfig> = {};
  let primarySpec: string | undefined;

  if (env.DEEPSEEK_API_KEY?.trim()) {
    const model = env.DEEPSEEK_MODEL?.trim() || "deepseek-chat";
    providers.deepseek = {
      protocol: "openai-completions",
      baseUrl: env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com/v1",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      models: [{ id: model }],
    };
    primarySpec ??= `deepseek/${model}`;
  }

  if (env.OPENAI_API_KEY?.trim()) {
    const model = env.OPENAI_MODEL?.trim() || "gpt-4o";
    const proto = (env.OPENAI_PROTOCOL?.trim() as ProviderProtocol | undefined) || "openai-completions";
    providers.openai = {
      protocol: proto,
      baseUrl: env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      models: [{ id: model }],
    };
    primarySpec ??= `openai/${model}`;
  }

  if (env.ANTHROPIC_API_KEY?.trim()) {
    const model = env.ANTHROPIC_MODEL?.trim() || "claude-sonnet-4-5";
    providers.anthropic = {
      protocol: "anthropic-messages",
      baseUrl: env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com/v1",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      models: [{ id: model }],
    };
    primarySpec ??= `anthropic/${model}`;
  }

  if (env.OLLAMA_MODEL?.trim()) {
    const model = env.OLLAMA_MODEL.trim();
    providers.ollama = {
      protocol: "openai-completions",
      baseUrl: env.OLLAMA_BASE_URL?.trim() || "http://127.0.0.1:11434/v1",
      models: [{ id: model }],
    };
    primarySpec ??= `ollama/${model}`;
  }

  const defaultProvider = Object.keys(providers)[0];
  return {
    defaultProvider,
    providers,
    roles: primarySpec
      ? {
          smart: primarySpec,
          fast: primarySpec,
          reasoning: primarySpec,
          ...(providers.ollama?.models?.[0]
            ? { local: `ollama/${providers.ollama.models[0].id}` }
            : {}),
        }
      : {},
  };
}

interface InternalStat {
  calls: number;
  errors: number;
  fallbacksFromHere: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  totalLatencyMs: number;
}

export interface ModelFallbackNotice {
  fromSpec: string;
  toSpec: string;
  error: string;
}

export interface ModelHubOptions {
  config?: ModelsConfig;
  env?: NodeJS.ProcessEnv;
  /** 发生主备自动切换时回调（供 CLI/日志提示，不静默吞错） */
  onFallback?: (notice: ModelFallbackNotice) => void;
}

const REMOTE_CACHE_TTL_MS = 5 * 60_000;

export class ModelHub {
  private readonly env: NodeJS.ProcessEnv;
  private defaultProvider?: string;
  private readonly providers = new Map<string, ProviderEntryConfig>();
  private readonly roles = new Map<ModelRole, string[]>();
  /** P19：embedding 槽位的模型链（独立于 MODEL_ROLES，不回退 smart） */
  private embeddingChain: string[] = [];
  private readonly instances = new Map<string, LLM>();
  private readonly embedInstances = new Map<string, OpenAIEmbeddingsClient>();
  private readonly stats = new Map<string, InternalStat>();
  private readonly remoteCache = new Map<string, { at: number; models: CatalogModel[] }>();
  private readonly mock = new MockFallbackLLM();
  private readonly onFallback?: (notice: ModelFallbackNotice) => void;

  constructor(opts: ModelHubOptions = {}) {
    this.env = opts.env ?? process.env;
    this.onFallback = opts.onFallback;

    const envCfg = synthesizeEnvModelsConfig(this.env);
    const mergedProviders = {
      ...(envCfg.providers ?? {}),
      ...(opts.config?.providers ?? {}),
    };
    for (const [name, p] of Object.entries(mergedProviders)) {
      if (p?.baseUrl) this.providers.set(name, p);
    }

    this.defaultProvider =
      opts.config?.defaultProvider ??
      (opts.config?.providers ? Object.keys(opts.config.providers)[0] : undefined) ??
      envCfg.defaultProvider;

    const mergedRoles: Partial<Record<AnyModelRole, string | string[]>> = {
      ...(envCfg.roles ?? {}),
      ...(opts.config?.roles ?? {}),
    };
    for (const role of MODEL_ROLES) {
      const chain = normalizeChain(mergedRoles[role]);
      if (chain.length > 0) this.roles.set(role, chain);
    }
    // embedding 槽位独立登记（不参与 smart 回退链）
    const embChain = normalizeChain(mergedRoles.embedding);
    if (embChain.length > 0) this.embeddingChain = embChain;

    // 若用户只配了 providers 却没写 roles.smart，取默认 provider 的第一个模型兜底
    if (!this.roles.has("smart") && this.defaultProvider) {
      const p = this.providers.get(this.defaultProvider);
      const firstModel = p?.models?.[0]?.id;
      if (firstModel) this.roles.set("smart", [`${this.defaultProvider}/${firstModel}`]);
    }
  }

  /** 是否处于无任何真实模型配置的离线模拟态 */
  get isMock(): boolean {
    return this.providers.size === 0 || this.resolveChainForRole("smart").length === 0;
  }

  /** 人类可读的当前主力摘要（供启动横幅展示） */
  describeSummary(): string {
    if (this.isMock) return "模拟模型（未配置模型密钥，可在 ~/.pocketagent/config.json 配置 providers）";
    const smart = this.resolveChainForRole("smart")[0];
    const fast = this.resolveChainForRole("fast")[0];
    const reasoning = this.resolveChainForRole("reasoning")[0];
    const parts = [`smart=${smart}`];
    if (fast && fast !== smart) parts.push(`fast=${fast}`);
    if (reasoning && reasoning !== smart) parts.push(`reasoning=${reasoning}`);
    return parts.join(" · ");
  }

  listProviders(): {
    name: string;
    protocol: ProviderProtocol;
    baseUrl: string;
    hasKey: boolean;
    configuredModels: number;
  }[] {
    return [...this.providers.entries()].map(([name, p]) => ({
      name,
      protocol: p.protocol ?? "openai-completions",
      baseUrl: p.baseUrl,
      hasKey: Boolean(this.resolveApiKey(p)),
      configuredModels: p.models?.length ?? 0,
    }));
  }

  /** 返回供设置界面可视化编辑的脱敏详情（绝不暴露完整明文密钥） */
  getProviderDetails(): {
    name: string;
    protocol: ProviderProtocol;
    baseUrl: string;
    apiKeyEnv: string;
    hasKey: boolean;
    maskedKey: string;
    isDefault: boolean;
    models: ProviderModelMeta[];
  }[] {
    return [...this.providers.entries()].map(([name, p]) => {
      const rawKey = this.resolveApiKey(p);
      let maskedKey = "";
      if (rawKey) {
        maskedKey =
          rawKey.length <= 8
            ? "••••"
            : `${rawKey.slice(0, 3)}••••${rawKey.slice(-4)}`;
      }
      const defaultEnvName = `${name.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_API_KEY`;
      return {
        name,
        protocol: p.protocol ?? "openai-completions",
        baseUrl: p.baseUrl,
        apiKeyEnv: p.apiKeyEnv?.trim() || defaultEnvName,
        hasKey: Boolean(rawKey),
        maskedKey,
        isDefault: this.defaultProvider === name,
        models: p.models ?? [],
      };
    });
  }

  getDefaultProvider(): string | undefined {
    return this.defaultProvider;
  }

  /** 运行时注入或更新内存环境变量并清理实例缓存，使新 API Key 立即热生效 */
  setSecretEnv(envKey: string, value: string): void {
    const k = envKey.trim();
    if (!k) return;
    if (value.trim()) this.env[k] = value.trim();
    else delete this.env[k];
    this.instances.clear();
    this.embedInstances.clear();
    this.remoteCache.clear();
  }

  /** 新增或修改一个模型提供商（零重启在线热生效） */
  upsertProvider(
    name: string,
    entry: ProviderEntryConfig,
    opts?: { setDefault?: boolean; applyToRoles?: boolean },
  ): void {
    const cleanName = name.trim();
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(cleanName)) {
      throw new Error("提供商标识只能包含字母、数字、下划线或连字符（1~40 字符）");
    }
    const baseUrl = entry.baseUrl?.trim();
    if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) {
      throw new Error("请填写以 http:// 或 https:// 开头的有效接口地址（baseUrl）");
    }
    const normalizedEntry: ProviderEntryConfig = {
      protocol: entry.protocol ?? "openai-completions",
      baseUrl: baseUrl.replace(/\/+$/, ""),
      ...(entry.apiKeyEnv?.trim() ? { apiKeyEnv: entry.apiKeyEnv.trim() } : {}),
      ...(entry.headers && Object.keys(entry.headers).length ? { headers: entry.headers } : {}),
      ...(entry.timeoutMs ? { timeoutMs: entry.timeoutMs } : {}),
      models: (entry.models ?? []).filter((m) => m?.id?.trim()).map((m) => ({
        ...m,
        id: m.id.trim(),
      })),
    };
    this.providers.set(cleanName, normalizedEntry);
    for (const k of [...this.instances.keys()]) {
      if (k === cleanName || k.startsWith(`${cleanName}/`)) this.instances.delete(k);
    }
    this.remoteCache.delete(cleanName);

    if (opts?.setDefault || !this.defaultProvider || !this.providers.has(this.defaultProvider)) {
      this.defaultProvider = cleanName;
    }

    const models = normalizedEntry.models ?? [];
    if (models.length > 0 && (opts?.applyToRoles || !this.roles.has("smart"))) {
      const firstSpec = `${cleanName}/${models[0].id}`;
      const reasonModel =
        models.find((m) => /reason|r1|o1|o3|thinking|opus|astra|max/i.test(m.id)) ?? models[0];
      const fastModel =
        models.find((m) => /flash|haiku|mini|chat|turbo/i.test(m.id)) ?? models[0];
      this.roles.set("smart", [firstSpec]);
      this.roles.set("fast", [`${cleanName}/${fastModel.id}`]);
      this.roles.set("reasoning", [`${cleanName}/${reasonModel.id}`]);
      // 若发现 embedding 模型（bge / e5 / embedding / vector），顺带挂上语义向量槽位
      if (this.embeddingChain.length === 0) {
        const embModel = models.find((m) =>
          /bge|e5|embed|vector|text-embedding/i.test(m.id),
        );
        if (embModel) this.embeddingChain = [`${cleanName}/${embModel.id}`];
      }
    }
  }

  /** 删除指定提供商并清理关联缓存 */
  removeProvider(name: string): boolean {
    const cleanName = name.trim();
    if (!this.providers.has(cleanName)) return false;
    this.providers.delete(cleanName);
    for (const k of [...this.instances.keys()]) {
      if (k.startsWith(`${cleanName}/`)) this.instances.delete(k);
    }
    for (const k of [...this.embedInstances.keys()]) {
      if (k.startsWith(`${cleanName}/`)) this.embedInstances.delete(k);
    }
    this.remoteCache.delete(cleanName);
    if (this.defaultProvider === cleanName) {
      this.defaultProvider = this.providers.keys().next().value as string | undefined;
    }
    for (const role of MODEL_ROLES) {
      const cur = this.roles.get(role);
      if (!cur) continue;
      const filtered = cur.filter((s) => !s.startsWith(`${cleanName}/`));
      if (filtered.length > 0) this.roles.set(role, filtered);
      else this.roles.delete(role);
    }
    const filteredEmb = this.embeddingChain.filter((s) => !s.startsWith(`${cleanName}/`));
    this.embeddingChain = filteredEmb;
    if (!this.roles.has("smart") && this.defaultProvider) {
      const p = this.providers.get(this.defaultProvider);
      if (p?.models?.[0]?.id) {
        this.roles.set("smart", [`${this.defaultProvider}/${p.models[0].id}`]);
      }
    }
    return true;
  }

  /** 导出脱敏后的持久化配置对象（不写入明文 apiKey，只保留 apiKeyEnv 引用） */
  exportModelsConfig(): ModelsConfig {
    const providers: Record<string, ProviderEntryConfig> = {};
    for (const [name, p] of this.providers.entries()) {
      const copy: ProviderEntryConfig = {
        protocol: p.protocol ?? "openai-completions",
        baseUrl: p.baseUrl,
        ...(p.apiKeyEnv ? { apiKeyEnv: p.apiKeyEnv } : {}),
        ...(p.headers ? { headers: p.headers } : {}),
        ...(p.timeoutMs ? { timeoutMs: p.timeoutMs } : {}),
        ...(p.models?.length ? { models: p.models } : {}),
      };
      providers[name] = copy;
    }
    const roles: Partial<Record<AnyModelRole, string | string[]>> = {};
    for (const [role, chain] of this.roles.entries()) {
      if (chain.length > 0) roles[role] = chain;
    }
    if (this.embeddingChain.length > 0) roles.embedding = [...this.embeddingChain];
    return {
      defaultProvider: this.defaultProvider,
      providers,
      roles,
    };
  }

  /** 在线测试某组提供商参数与 API Key 是否真实连通 */
  async testProviderConnection(params: {
    protocol?: ProviderProtocol;
    baseUrl: string;
    apiKey?: string;
    apiKeyEnv?: string;
    model: string;
  }): Promise<{ ok: boolean; latencyMs: number; reply?: string; error?: string }> {
    const resolvedKey =
      params.apiKey?.trim() ||
      (params.apiKeyEnv?.trim() ? (this.env[params.apiKeyEnv.trim()]?.trim() ?? "") : "");
    const probeLlm = createProviderLLM({
      protocol: params.protocol ?? "openai-completions",
      baseUrl: params.baseUrl.trim(),
      apiKey: resolvedKey,
      model: params.model.trim(),
      maxTokens: 24,
      timeoutMs: 12_000,
    });
    const t0 = Date.now();
    try {
      const res = probeLlm.chat
        ? await probeLlm.chat([{ role: "user", content: "Reply with exact word: OK" }], { maxTokens: 16 })
        : { content: await probeLlm.complete([{ role: "user", content: "Reply with exact word: OK" }]), toolCalls: [] };
      return {
        ok: true,
        latencyMs: Date.now() - t0,
        reply: (res.content || "OK").trim().slice(0, 60),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  getRoles(): Record<ModelRole, string[]> {
    const out = {} as Record<ModelRole, string[]>;
    for (const r of MODEL_ROLES) {
      out[r] = this.resolveChainForRole(r);
    }
    return out;
  }

  /** 运行时修改某个角色槽位的模型链（例如 `/model smart anthropic/claude-sonnet-4-5`） */
  setRole(role: ModelRole, specOrChain: string | string[]): string[] {
    const chain = normalizeChain(specOrChain).map((s) => this.normalizeSpec(s));
    if (chain.length === 0) throw new Error(`角色 ${role} 的模型列表不能为空`);
    for (const spec of chain) {
      const { provider } = this.splitSpec(spec);
      if (!this.providers.has(provider)) {
        throw new Error(
          `未知的模型提供商 "${provider}"（已注册：${[...this.providers.keys()].join(", ") || "无"}）`,
        );
      }
    }
    this.roles.set(role, chain);
    return chain;
  }

  /** 设置语义向量槽位（P19）；传空数组表示清除并回退本地特征哈希 */
  setEmbeddingRole(specOrChain: string | string[]): string[] {
    const chain = normalizeChain(specOrChain).map((s) => this.normalizeSpec(s));
    for (const spec of chain) {
      const { provider } = this.splitSpec(spec);
      if (!this.providers.has(provider)) {
        throw new Error(
          `未知的模型提供商 "${provider}"（已注册：${[...this.providers.keys()].join(", ") || "无"}）`,
        );
      }
    }
    this.embeddingChain = chain;
    return chain;
  }

  /** 当前生效的语义向量引擎标识；未配置远端槽位时返回 null（上层走本地哈希） */
  getEmbeddingSpec(): { spec: string; model: string; provider: string } | null {
    const spec = this.embeddingChain[0];
    if (!spec) return null;
    const { provider, model } = this.splitSpec(spec);
    if (!this.providers.has(provider)) return null;
    return { spec, model, provider };
  }

  private getEmbedClient(spec: string): OpenAIEmbeddingsClient {
    const existing = this.embedInstances.get(spec);
    if (existing) return existing;
    const { provider: providerName, model } = this.splitSpec(spec);
    const p = this.providers.get(providerName);
    if (!p) {
      throw new Error(`未找到模型提供商 "${providerName}"（模型标识：${spec}）`);
    }
    const client = new OpenAIEmbeddingsClient({
      baseUrl: p.baseUrl,
      apiKey: this.resolveApiKey(p),
      model,
      label: `${providerName}/${model}`,
      headers: p.headers,
      timeoutMs: p.timeoutMs ?? 20_000,
    });
    this.embedInstances.set(spec, client);
    return client;
  }

  /**
   * P19：批量语义向量嵌入。
   * 未配置 `embedding` 槽位时返回 `null`（调用方自动退化本地特征哈希），
   * 配置了但远端临时不可用时沿主备链降级，全部失败则把最后一次错误向上抛，
   * 由调用方（记忆库）兜底回本地哈希，绝不把检索流程搞挂。
   */
  async embed(
    texts: string[],
    opts?: { signal?: AbortSignal },
  ): Promise<{ vectors: Float32Array[]; model: string } | null> {
    if (this.embeddingChain.length === 0) return null;
    let lastErr: unknown;
    for (let i = 0; i < this.embeddingChain.length; i++) {
      const spec = this.embeddingChain[i];
      const client = this.getEmbedClient(spec);
      const t0 = Date.now();
      try {
        const r = await client.embed(texts, opts?.signal);
        this.recordSuccess(spec, Date.now() - t0);
        return r;
      } catch (err) {
        this.recordError(spec, Date.now() - t0);
        lastErr = err;
        const allow = isRetriableModelError(err, opts?.signal);
        if (!allow || i === this.embeddingChain.length - 1) throw err;
        this.ensureStat(spec).fallbacksFromHere++;
        this.onFallback?.({
          fromSpec: spec,
          toSpec: this.embeddingChain[i + 1],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    throw lastErr;
  }

  /**
   * 获取绑定到某个角色槽位的动态 LLM 视图。
   * 后续调用 `setRole` 热切换时，持有该视图的 Router/Watchdog 下一轮即自动使用新模型。
   */
  forRole(role: ModelRole): LLM {
    const self = this;
    // 每次 resolve/forRole 都返回独立视图，Router 按任务持有，避免不同任务的实际模型回执串台
    let lastAttempted: string | undefined;
    const run = async <T>(invoke: (inner: LLM) => Promise<T>): Promise<T> => {
      let inner: LLM | undefined;
      try {
        inner = self.buildChainLLM(self.resolveChainForRole(role));
        return await invoke(inner);
      } finally {
        const attempted = inner?.lastAttemptedModel;
        if (attempted) lastAttempted = attempted;
      }
    };
    return {
      get modelName(): string {
        return self.resolveChainForRole(role)[0] ?? self.mock.modelName;
      },
      get lastAttemptedModel(): string | undefined {
        return lastAttempted;
      },
      complete(messages) {
        return run((inner) => inner.complete(messages));
      },
      stream(messages, onDelta) {
        return run((inner) =>
          inner.stream ? inner.stream(messages, onDelta) : inner.complete(messages),
        );
      },
      chat(messages, opts) {
        return run((inner) =>
          inner.chat
            ? inner.chat(messages, opts)
            : inner.complete(messages).then((content) => ({ content, toolCalls: [] })),
        );
      },
      streamChat(messages, opts, onDelta) {
        return run((inner) => {
          if (inner.streamChat) return inner.streamChat(messages, opts, onDelta);
          if (inner.chat) return inner.chat(messages, opts);
          return inner.complete(messages).then((content) => ({ content, toolCalls: [] }));
        });
      },
    };
  }

  /**
   * 解析一个槽位名（`fast`/`smart`/`reasoning`/`vision`/`local`）或具体模型标识
   * （`provider/model` 或裸 `model`），返回带记账与容灾的 `LLM`。
   */
  resolve(specOrRole?: string): LLM {
    const trimmed = specOrRole?.trim();
    if (!trimmed) return this.forRole("smart");
    if (isModelRole(trimmed)) return this.forRole(trimmed);

    const normalized = this.normalizeSpec(trimmed);
    // 显式指定具体模型时，以 smart 槽位的其余备选作为兜底（排除自身重复）
    const backups = this.resolveChainForRole("smart").filter((s) => s !== normalized);
    return this.buildChainLLM([normalized, ...backups]);
  }

  /** 把简写模型名规范成 `provider/model` */
  normalizeSpec(input: string): string {
    const trimmed = input.trim();
    if (trimmed.includes("/")) {
      const idx = trimmed.indexOf("/");
      const p = trimmed.slice(0, idx).trim();
      const m = trimmed.slice(idx + 1).trim();
      if (this.providers.has(p) && m) return `${p}/${m}`;
    }
    // 先在各 provider 已声明的模型列表里精确查找（兼容模型 id 自身带斜杠如 openrouter 的 org/model）
    for (const [pName, p] of this.providers.entries()) {
      if (p.models?.some((m) => m.id === trimmed)) {
        return `${pName}/${trimmed}`;
      }
    }
    if (this.defaultProvider && this.providers.has(this.defaultProvider)) {
      return `${this.defaultProvider}/${trimmed}`;
    }
    const firstProvider = this.providers.keys().next().value as string | undefined;
    if (firstProvider) return `${firstProvider}/${trimmed}`;
    return trimmed;
  }

  private splitSpec(spec: string): { provider: string; model: string } {
    const idx = spec.indexOf("/");
    if (idx > 0) {
      const candidate = spec.slice(0, idx);
      if (this.providers.has(candidate)) {
        return { provider: candidate, model: spec.slice(idx + 1) };
      }
    }
    const fallbackProvider = this.defaultProvider ?? ([...this.providers.keys()][0] || "");
    return { provider: fallbackProvider, model: spec };
  }

  private resolveChainForRole(role: ModelRole): string[] {
    const direct = this.roles.get(role);
    if (direct && direct.length > 0) return direct.map((s) => this.normalizeSpec(s));
    if (role !== "smart") {
      const smart = this.roles.get("smart");
      if (smart && smart.length > 0) return smart.map((s) => this.normalizeSpec(s));
    }
    return [];
  }

  private resolveApiKey(p: ProviderEntryConfig): string {
    if (p.apiKey?.trim()) return p.apiKey.trim();
    if (p.apiKeyEnv?.trim()) return this.env[p.apiKeyEnv.trim()]?.trim() ?? "";
    return "";
  }

  private getSingleLLM(spec: string): LLM {
    const existing = this.instances.get(spec);
    if (existing) return existing;

    const { provider: providerName, model } = this.splitSpec(spec);
    const p = this.providers.get(providerName);
    if (!p) {
      throw new Error(`未找到模型提供商 "${providerName}"（模型标识：${spec}）`);
    }
    const meta = p.models?.find((m) => m.id === model);
    const raw = createProviderLLM({
      protocol: p.protocol ?? "openai-completions",
      baseUrl: p.baseUrl,
      apiKey: this.resolveApiKey(p),
      model,
      label: `${providerName}/${model}`,
      headers: p.headers,
      maxTokens: meta?.maxTokens,
      reasoningEffort: meta?.reasoningEffort,
      timeoutMs: p.timeoutMs,
    });

    const metered = this.wrapMetered(spec, raw);
    this.instances.set(spec, metered);
    return metered;
  }

  private ensureStat(spec: string): InternalStat {
    let s = this.stats.get(spec);
    if (!s) {
      s = {
        calls: 0,
        errors: 0,
        fallbacksFromHere: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        totalLatencyMs: 0,
      };
      this.stats.set(spec, s);
    }
    return s;
  }

  private recordSuccess(spec: string, latencyMs: number, usage?: TokenUsage): void {
    const s = this.ensureStat(spec);
    s.calls++;
    s.totalLatencyMs += latencyMs;
    if (usage) {
      s.inputTokens += usage.inputTokens;
      s.outputTokens += usage.outputTokens;
      s.totalTokens += usage.totalTokens;
    }
  }

  private recordError(spec: string, latencyMs: number): void {
    const s = this.ensureStat(spec);
    s.calls++;
    s.errors++;
    s.totalLatencyMs += latencyMs;
  }

  private wrapMetered(spec: string, inner: LLM): LLM {
    let attempted = false;
    const meteredChat = async (messages: ChatMessage[], opts?: ChatOptions): Promise<ChatResponse> => {
      attempted = true;
      const t0 = Date.now();
      try {
        const res = inner.chat
          ? await inner.chat(messages, opts)
          : { content: await inner.complete(messages), toolCalls: [] };
        this.recordSuccess(spec, Date.now() - t0, res.usage);
        return res;
      } catch (err) {
        this.recordError(spec, Date.now() - t0);
        throw err;
      }
    };

    const meteredStreamChat = async (
      messages: ChatMessage[],
      opts: ChatOptions,
      onDelta: (delta: string) => void,
    ): Promise<ChatResponse> => {
      attempted = true;
      const t0 = Date.now();
      try {
        const res = inner.streamChat
          ? await inner.streamChat(messages, opts, onDelta)
          : inner.chat
            ? await inner.chat(messages, opts)
            : { content: await inner.complete(messages), toolCalls: [] };
        this.recordSuccess(spec, Date.now() - t0, res.usage);
        return res;
      } catch (err) {
        this.recordError(spec, Date.now() - t0);
        throw err;
      }
    };

    return {
      modelName: spec,
      get lastAttemptedModel(): string | undefined {
        return attempted ? spec : undefined;
      },
      complete: async (messages) => {
        if (inner.chat) return (await meteredChat(messages)).content;
        attempted = true;
        const t0 = Date.now();
        try {
          const text = await inner.complete(messages);
          this.recordSuccess(spec, Date.now() - t0);
          return text;
        } catch (err) {
          this.recordError(spec, Date.now() - t0);
          throw err;
        }
      },
      chat: meteredChat,
      stream: async (messages, onDelta) => (await meteredStreamChat(messages, {}, onDelta)).content,
      streamChat: meteredStreamChat,
    };
  }

  private buildChainLLM(chain: string[]): LLM {
    if (chain.length === 0) return this.mock;
    if (chain.length === 1) return this.getSingleLLM(chain[0]);

    const primary = chain[0];
    let lastAttempted: string | undefined;
    const runWithFallback = async <T>(
      signal: AbortSignal | undefined,
      invoke: (llm: LLM, spec: string) => Promise<T>,
      canRetry?: () => boolean,
    ): Promise<T> => {
      let lastErr: unknown;
      for (let i = 0; i < chain.length; i++) {
        const spec = chain[i];
        const llm = this.getSingleLLM(spec);
        lastAttempted = spec;
        try {
          return await invoke(llm, spec);
        } catch (err) {
          lastErr = err;
          const allow = (canRetry ? canRetry() : true) && isRetriableModelError(err, signal);
          if (!allow || i === chain.length - 1) throw err;
          const nextSpec = chain[i + 1];
          this.ensureStat(spec).fallbacksFromHere++;
          this.onFallback?.({
            fromSpec: spec,
            toSpec: nextSpec,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      throw lastErr;
    };

    return {
      modelName: primary,
      get lastAttemptedModel(): string | undefined {
        return lastAttempted;
      },
      complete: (messages) =>
        runWithFallback(undefined, (llm) => llm.complete(messages)),
      chat: (messages, opts) =>
        runWithFallback(opts?.signal, (llm) =>
          llm.chat
            ? llm.chat(messages, opts)
            : llm.complete(messages).then((content) => ({ content, toolCalls: [] })),
        ),
      stream: (messages, onDelta) => {
        let emitted = false;
        return runWithFallback(
          undefined,
          (llm) =>
            llm.stream
              ? llm.stream(messages, (d) => {
                  emitted = true;
                  onDelta(d);
                })
              : llm.complete(messages).then((c) => {
                  emitted = true;
                  onDelta(c);
                  return c;
                }),
          () => !emitted,
        );
      },
      streamChat: (messages, opts, onDelta) => {
        let emitted = false;
        return runWithFallback(
          opts?.signal,
          (llm) => {
            const wrappedOpts: ChatOptions = {
              ...opts,
              onReasoningDelta: opts?.onReasoningDelta
                ? (r) => {
                    emitted = true;
                    opts.onReasoningDelta!(r);
                  }
                : undefined,
            };
            if (llm.streamChat) {
              return llm.streamChat(messages, wrappedOpts, (d) => {
                emitted = true;
                onDelta(d);
              });
            }
            if (llm.chat) return llm.chat(messages, wrappedOpts);
            return llm.complete(messages).then((content) => ({ content, toolCalls: [] }));
          },
          () => !emitted,
        );
      },
    };
  }

  /** 列出本地配置中已声明的模型目录（零网络调用） */
  listConfiguredModels(providerFilter?: string): CatalogModel[] {
    const out: CatalogModel[] = [];
    for (const [pName, p] of this.providers.entries()) {
      if (providerFilter && pName !== providerFilter) continue;
      const protocol = p.protocol ?? "openai-completions";
      for (const m of p.models ?? []) {
        out.push({
          ...m,
          provider: pName,
          spec: `${pName}/${m.id}`,
          protocol,
          source: "config",
        });
      }
    }
    return out;
  }

  /**
   * 动态向网关/提供商请求 `GET /models`，并与本地配置的模型元数据合并。
   * 远端不支持 `/models` 或超时时温和降级回本地配置列表，绝不抛错阻断交互。
   */
  async discoverModels(opts: { provider?: string; refresh?: boolean } = {}): Promise<CatalogModel[]> {
    const out: CatalogModel[] = [];
    for (const [pName, p] of this.providers.entries()) {
      if (opts.provider && pName !== opts.provider) continue;
      const protocol = p.protocol ?? "openai-completions";
      const staticMap = new Map<string, ProviderModelMeta>();
      for (const m of p.models ?? []) staticMap.set(m.id, m);

      const cached = this.remoteCache.get(pName);
      if (!opts.refresh && cached && Date.now() - cached.at < REMOTE_CACHE_TTL_MS) {
        out.push(...cached.models);
        continue;
      }

      const merged = new Map<string, CatalogModel>();
      for (const m of p.models ?? []) {
        merged.set(m.id, {
          ...m,
          provider: pName,
          spec: `${pName}/${m.id}`,
          protocol,
          source: "config",
        });
      }

      try {
        const base = p.baseUrl.replace(/\/+$/, "");
        const modelsUrl =
          protocol === "anthropic-messages" && !/\/v\d+$/.test(base)
            ? `${base}/v1/models`
            : `${base}/models`;
        const headers: Record<string, string> = { ...(p.headers ?? {}) };
        const key = this.resolveApiKey(p);
        if (key) {
          headers.Authorization = `Bearer ${key}`;
          if (protocol === "anthropic-messages") {
            headers["x-api-key"] = key;
            headers["anthropic-version"] = "2023-06-01";
          }
        }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        timer.unref?.();
        try {
          const res = await fetch(modelsUrl, { headers, signal: ctrl.signal });
          if (res.ok) {
            const json = (await res.json()) as
              | { data?: Record<string, unknown>[] }
              | Record<string, unknown>[];
            const list = Array.isArray(json)
              ? json
              : Array.isArray(json.data)
                ? json.data
                : [];
            for (const raw of list) {
              const id = typeof raw.id === "string" ? raw.id.trim() : "";
              if (!id) continue;
              const local = staticMap.get(id);
              const name =
                local?.name ??
                (typeof raw.display_name === "string" ? raw.display_name : undefined) ??
                (typeof raw.name === "string" ? raw.name : undefined);
              const contextWindow =
                local?.contextWindow ??
                (typeof raw.max_input_tokens === "number" ? raw.max_input_tokens : undefined) ??
                (typeof raw.context_length === "number" ? raw.context_length : undefined);
              const maxTokens =
                local?.maxTokens ??
                (typeof raw.max_tokens === "number" ? raw.max_tokens : undefined);
              merged.set(id, {
                ...local,
                id,
                name,
                contextWindow,
                maxTokens,
                provider: pName,
                spec: `${pName}/${id}`,
                protocol,
                source: local ? "config" : "remote",
              });
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // 某些厂商无 /models 端点或离线：静默退回静态列表
      }

      const finalList = [...merged.values()];
      this.remoteCache.set(pName, { at: Date.now(), models: finalList });
      out.push(...finalList);
    }
    return out;
  }

  /** 汇总当前进程启动以来的模型调用与 Token 账单 */
  getUsage(): UsageSummary {
    let totalCalls = 0;
    let totalErrors = 0;
    let totalFallbacks = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    const byModel: ModelUsageStat[] = [];

    for (const [spec, s] of this.stats.entries()) {
      totalCalls += s.calls;
      totalErrors += s.errors;
      totalFallbacks += s.fallbacksFromHere;
      inputTokens += s.inputTokens;
      outputTokens += s.outputTokens;
      totalTokens += s.totalTokens;
      byModel.push({
        spec,
        calls: s.calls,
        errors: s.errors,
        fallbacksFromHere: s.fallbacksFromHere,
        inputTokens: s.inputTokens,
        outputTokens: s.outputTokens,
        totalTokens: s.totalTokens,
        totalLatencyMs: s.totalLatencyMs,
        avgLatencyMs: s.calls > 0 ? Math.round(s.totalLatencyMs / s.calls) : 0,
      });
    }
    byModel.sort((a, b) => b.calls - a.calls);

    return {
      totalCalls,
      totalErrors,
      totalFallbacks,
      inputTokens,
      outputTokens,
      totalTokens,
      byModel,
    };
  }
}
