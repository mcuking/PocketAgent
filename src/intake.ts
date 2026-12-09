/**
 * 准入 —— 事件进门之前的那道闸
 *
 * 单机 CLI 里"用户说了话就干活"是成立的；接上群聊、邮件、CI 之后就不成立了：
 * 绝大多数事件不需要助理介入，而每条都调一次模型既慢又贵。所以进门先分两级：
 *
 *  程序层（这里）：身份、是否 @、是不是 bot、该会话是否已有在办的活 —— 纯规则，零成本；
 *  语义层（RouterSession）：过了闸的候选才交给模型判断"要不要行动、派给谁"。
 *
 * 闸只决定"这条事件有多大资格"，不决定"要不要干"：explicit 是明确请求，
 * inferred 是值得看一眼的候选，none 是连看一眼都不必。
 *
 * 另一个必须由程序保证的事是**幂等**：同一条事件被重复投递（重连、重试、webhook
 * 重发）只能产生一个任务。这件事不能交给模型——模型每次都判断"这是一个新请求"。
 */

import type { AgentEvent } from "./types.js";

/** 一条事件作为"工作依据"的强度 */
export type TriggerStrength = "explicit" | "inferred" | "none";

/**
 * 推断型候选怎么办：
 *  - off     不评估，直接丢（团队还没建立信任时的默认）
 *  - observe 评估但只记录"本会接受"，不真的派活（先看它想干什么）
 *  - auto    评估通过就派活
 * 明确请求（explicit）不受这个开关限制。
 */
export type AcceptMode = "off" | "observe" | "auto";

export type DecisionKind = "accept" | "stop" | "ignore" | "unavailable";

/**
 * 规则的机械部分：什么情况下算命中。
 *
 * 只写 `instruction` 的规则交给模型自评，程序不判；一旦写了 `match`，
 * 这条规则就有了可执行判据，程序就能硬拦「配了规则却一条没命中」的候选。
 * 两档分开是有意的：早期规则往往说不清条件，硬拦会把它们全废掉。
 */
export interface RuleMatch {
  /** 文本里出现任一关键词 */
  keywords?: string[];
  /** 文本正则（不区分大小写） */
  regex?: string;
  /** 只在这些信道上生效 */
  channels?: string[];
  /** 只认这些发件人 */
  senders?: string[];
  /** 只认这些来源（user / timer / callback / watchdog） */
  sources?: string[];
}

export interface IntakeRule {
  id: string;
  name: string;
  /** 什么情况下算命中这条规则，给语义层读的说明 */
  instruction: string;
  /** 停用后不再作为放行依据。默认启用 */
  enabled?: boolean;
  /** 机械判据；没有它的规则只能由模型自评 */
  match?: RuleMatch;
  /** 命中这条规则的候选可以在没有明确请求时先在后台试一把（投机执行） */
  speculative?: boolean;
}

/**
 * 按机械判据匹配规则。多个条件是「与」，任一条件内部是「或」。
 * 没有 `match` 的规则永远不在这里命中——它不是判据，是说明。
 */
export function matchRules(
  event: AgentEvent,
  rules: IntakeRule[] = [],
): IntakeRule[] {
  const text = event.text;
  const channel = typeof event.meta?.channel === "string" ? event.meta.channel : undefined;
  const sender = typeof event.meta?.sender === "string" ? event.meta.sender : undefined;

  return rules.filter((rule) => {
    if (rule.enabled === false) return false;
    const m = rule.match;
    if (!m) return false;
    if (m.keywords?.length) {
      const lower = text.toLowerCase();
      if (!m.keywords.some((k) => lower.includes(k.toLowerCase()))) return false;
    }
    if (m.regex) {
      let re: RegExp;
      try {
        re = new RegExp(m.regex, "i");
      } catch {
        return false; // 写错的正则不该让整条准入路径崩掉
      }
      if (!re.test(text)) return false;
    }
    if (m.channels?.length && (!channel || !m.channels.includes(channel))) return false;
    if (m.senders?.length && (!sender || !m.senders.includes(sender))) return false;
    if (m.sources?.length && !m.sources.includes(event.source)) return false;
    return true;
  });
}

/**
 * 规则自检：把「写了等于没写」和「写了等于放行一切」都当错误。
 *
 * 为什么必须在这里拦，而不是等运行时不命中：`matchRules` 对写错的条件是**静默跳过**的。
 * 正则编译失败就 `return false`，于是这条规则永远不命中——你以为配了判据，实际上它已死，
 * 而 gate 会以「规则一条没命中」为由把候选降级，用户看到的是"配了规则反而不生效"。
 *
 * 更危险的是反方向：`match: {}` 或者 `keywords: [""]`。前者每个条件都被 `?.length` 跳过，
 * 后者空串 `includes` 恒真——两者都让规则**命中一切**，等于给所有候选开了一张通行证。
 */
export function validateRules(rules: IntakeRule[] = []): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    const id = rule.id?.trim();
    if (!id) {
      problems.push(`有一条规则没有 id，无法在凭据里引用`);
      continue;
    }
    if (seen.has(id)) problems.push(`规则 id 重复：${id}（凭据会指向不确定的那条）`);
    seen.add(id);
    if (!rule.name?.trim()) problems.push(`规则 ${id} 没有名称，界面上无法辨认`);
    const m = rule.match;
    if (!m) continue; // 只有 instruction 的规则由模型自评，不在这里判
    const keywordOk = (m.keywords ?? []).filter((k) => typeof k === "string" && k.trim() !== "");
    if ((m.keywords ?? []).length > 0 && keywordOk.length === 0) {
      problems.push(`规则 ${id} 的 keywords 全是空串，会命中所有消息`);
    }
    if (m.regex !== undefined) {
      try {
        new RegExp(m.regex, "i");
      } catch (e) {
        problems.push(
          `规则 ${id} 的正则写错了（${e instanceof Error ? e.message : String(e)}），这条规则永远不会命中`,
        );
      }
    }
    const hasCondition =
      keywordOk.length > 0 ||
      m.regex !== undefined ||
      (m.channels?.length ?? 0) > 0 ||
      (m.senders?.length ?? 0) > 0 ||
      (m.sources?.length ?? 0) > 0;
    if (!hasCondition) {
      problems.push(`规则 ${id} 写了 match 但没有任何条件，会命中所有消息`);
    }
  }
  return problems;
}

/** 至少有一条规则写了机械判据——只有这时才谈得上「硬拦」 */
export function hasMechanicalRules(rules: IntakeRule[] = []): boolean {
  return rules.some((r) => r.enabled !== false && r.match !== undefined);
}

/**
 * 准入表：按"谁说的 × 有没有 @ 助理"决定强度。
 * 只对没有明确请求语义的消息生效（有 @ 且在白名单里就是 explicit）。
 */
export interface AdmissionTable {
  /** 不在白名单里的人明确 @ 了助理 */
  mentionedByStranger?: "explicit" | "inferred" | "ignore";
  /** 白名单里的人没 @，但那个会话里已有在办的事 */
  followUpByKnown?: "explicit" | "inferred" | "ignore";
  /** 白名单里的人没 @，也没有在办的事 */
  unaddressedByKnown?: "explicit" | "inferred" | "ignore";
  /**
   * 不在白名单里的人，在"已经有过任务"的会话里补话。
   * 默认 inferred：他可能是在跟进、也可能只是闲聊，交给语义层判断。
   */
  followUpByStranger?: "explicit" | "inferred" | "ignore";
  /** 不在白名单里的人没 @ */
  unaddressedByStranger?: "inferred" | "ignore";
}

export interface IntakePolicy {
  mode: AcceptMode;
  /** 允许发起工作的人；undefined = 不设限（单机、私聊场景） */
  allowedSenders?: string[];
  /** 允许作为推断候选的 bot；未列出的 bot 一律丢弃 */
  botSenders?: string[];
  admission?: AdmissionTable;
  rules?: IntakeRule[];
}

/** 默认不设限：单机 CLI 里所有人都是"白名单用户"，行为与只在程序层过滤时一致 */
export const DEFAULT_ADMISSION: AdmissionTable = {
  mentionedByStranger: "ignore",
  followUpByStranger: "inferred",
  followUpByKnown: "explicit",
  unaddressedByKnown: "inferred",
  unaddressedByStranger: "ignore",
};

export const DEFAULT_INTAKE: IntakePolicy = {
  mode: "auto",
  admission: DEFAULT_ADMISSION,
  rules: [],
};

export interface GateVerdict {
  strength: TriggerStrength;
  /** 给日志与面板看的一句话，必须写清依据，不能只写"被过滤" */
  reason: string;
  /** 命中的规则 id（只有写得出机械判据的规则才会出现在这里） */
  ruleIds?: string[];
}

function senderOf(event: AgentEvent): string | undefined {
  const value = event.meta?.sender;
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isBot(event: AgentEvent, sender?: string): boolean {
  if (event.meta?.bot === true) return true;
  return Boolean(sender && /\[bot\]$|bot$/i.test(sender));
}

function mentionsAgent(event: AgentEvent): boolean {
  return event.meta?.mention === true || event.meta?.mentioned === true;
}

/**
 * 程序层准入。同步、纯函数、可单测——这是它存在的全部意义：
 * 在花一次模型调用之前，先把明显不成立的事件判掉。
 */
function rawGate(
  event: AgentEvent,
  policy: IntakePolicy = DEFAULT_INTAKE,
  ctx: { hasOpenTicket?: boolean } = {},
): GateVerdict {
  const table = { ...DEFAULT_ADMISSION, ...(policy.admission ?? {}) };

  if (!event.text.trim()) return { strength: "none", reason: "空文本" };
  // 自己被抄送的群消息：记一笔就够，不值得叫醒任何人
  if (event.meta?.mute === true) return { strength: "none", reason: "标记为静默，只记录" };

  // 系统自己的触发（定时、文件监听、任务回调）不需要任何人授权
  if (event.source === "timer" || event.source === "watchdog" || event.source === "callback") {
    return { strength: "explicit", reason: `系统触发（${event.source}）` };
  }

  const sender = senderOf(event);
  const mentioned = mentionsAgent(event);

  if (isBot(event, sender)) {
    const allowed = policy.botSenders ?? [];
    if (sender && allowed.includes(sender)) {
      return { strength: "inferred", reason: `bot ${sender} 在白名单，只能作为推断候选` };
    }
    return { strength: "none", reason: "来自未授权 bot 的消息" };
  }

  const allowed = policy.allowedSenders;
  const known = !allowed || (sender !== undefined && allowed.includes(sender));

  if (!known) {
    if (mentioned) {
      const cell = table.mentionedByStranger;
      if (cell === "explicit") return { strength: "explicit", reason: "陌生人明确 @ 了助理，准入表放行为明确请求" };
      if (cell === "inferred") return { strength: "inferred", reason: "陌生人 @ 了助理，按准入表只作候选" };
      return { strength: "none", reason: "陌生人 @ 但准入表忽略" };
    }
    if (ctx.hasOpenTicket) {
      const cell = table.followUpByStranger;
      if (cell === "explicit") return { strength: "explicit", reason: "陌生人在已有任务的会话里补话，准入表放行" };
      if (cell === "inferred") return { strength: "inferred", reason: "陌生人在已有任务的会话里补话，按准入表作候选" };
      return { strength: "none", reason: "陌生人在已有任务的会话里补话，准入表忽略" };
    }
    const cell = table.unaddressedByStranger;
    if (cell === "inferred") return { strength: "inferred", reason: "陌生人未 @，按准入表作候选" };
    return { strength: "none", reason: "来自白名单外的消息" };
  }

  // 白名单里的人：没设白名单（单机/私聊）等价于所有消息都是直接对话
  if (mentioned || allowed === undefined) {
    return { strength: "explicit", reason: mentioned ? "明确 @ 了助理" : "未设发件人白名单，按直接对话处理" };
  }
  if (ctx.hasOpenTicket) {
    const cell = table.followUpByKnown;
    if (cell === "explicit") return { strength: "explicit", reason: "该会话已有在办的活，视为跟进补充" };
    if (cell === "inferred") return { strength: "inferred", reason: "该会话已有在办的活，按准入表作候选" };
    return { strength: "none", reason: "准入表忽略该会话内的非 @ 消息" };
  }
  const cell = table.unaddressedByKnown;
  if (cell === "explicit") return { strength: "explicit", reason: "白名单用户发言，准入表按明确请求处理" };
  if (cell === "inferred") return { strength: "inferred", reason: "白名单用户未 @，按准入表作候选" };
  return { strength: "none", reason: "白名单用户未 @，且没有在办的活" };
}

/**
 * 程序层准入。
 *
 * 两段：先按身份与场景判强度（`rawGate`），再对推断型候选追一次规则匹配。
 * 第二段是「规则别只是装饰」的机械保障：一旦有人写了带 `match` 的规则，
 * 却一条都没命中，那这条候选就没资格在没有明确请求的情况下动手——
 * 否则规则写错了、写漏了，没有任何东西会告诉你，只会看到助理越来越爱自己找活干。
 *
 * 只写了 `instruction` 的规则不参与硬拦，仍交给模型自评。理由很实际：
 * 早期规则常常说不清条件，硬拦会把它们全废掉，反而更不安全。
 */
export function gate(
  event: AgentEvent,
  policy: IntakePolicy = DEFAULT_INTAKE,
  ctx: { hasOpenTicket?: boolean } = {},
): GateVerdict {
  const verdict = rawGate(event, policy, ctx);
  if (verdict.strength !== "inferred") return verdict;

  const rules = policy.rules ?? [];
  const matched = matchRules(event, rules).map((r) => r.id);
  if (matched.length > 0) return { ...verdict, ruleIds: matched };
  if (hasMechanicalRules(rules)) {
    return {
      strength: "none",
      reason: `${verdict.reason}；但配置的规则一条也没命中（机械判据未通过）`,
    };
  }
  return verdict;
}

/**
 * 策略版本：把"当时是哪套规则"变成可比较的值。
 *
 * 凭据记下版本，改规则时就能算出哪些在办的任务是"按旧规则放行的"。
 * 不做这件事，改完规则要么全量重判（正在干的活被无故打断），
 * 要么一律不管（放宽/收紧了都看不出来），两种都不可接受。
 */
export function policyVersion(policy: IntakePolicy): string {
  const shape = JSON.stringify({
    mode: policy.mode,
    allowed: [...(policy.allowedSenders ?? [])].sort(),
    bots: [...(policy.botSenders ?? [])].sort(),
    admission: { ...DEFAULT_ADMISSION, ...(policy.admission ?? {}) },
    rules: (policy.rules ?? [])
      .map((r) => [r.id, r.enabled !== false, r.match ?? null, r.speculative === true])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  });
  let hash = 5381;
  for (let i = 0; i < shape.length; i++) hash = ((hash * 33) ^ shape.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

/**
 * 恢复一个已结束的任务之前，重新核对它的凭据。
 *
 * 规则可能已经变了：人可能被移出名单、候选处置可能从 auto 关掉、
 * 当时命中过的规则可能停用。凭据是快照（当初合法就是合法），但**续做**必须
 * 按今天的规则重新过一遍——否则一次放宽会被永久继承。
 */
export function revalidate(
  mandate: { strength: string; sender?: string; ruleIds?: string[] },
  policy: IntakePolicy,
): { ok: boolean; reason: string } {
  if (mandate.strength === "inferred") {
    if (policy.mode !== "auto") {
      return { ok: false, reason: `候选处置已不是 auto（当前 ${policy.mode}），推断型凭据不再放行` };
    }
    const rules = policy.rules ?? [];
    const dead = (mandate.ruleIds ?? []).filter((id) => {
      const rule = rules.find((r) => r.id === id);
      return !rule || rule.enabled === false;
    });
    if (dead.length > 0) return { ok: false, reason: `当时命中的规则已停用：${dead.join("、")}` };
  }
  const allowed = policy.allowedSenders;
  if (allowed && mandate.sender && !allowed.includes(mandate.sender)) {
    return { ok: false, reason: `${mandate.sender} 已不在允许发起的名单里` };
  }
  return { ok: true, reason: "凭据仍成立" };
}

export interface IntakeDecision {
  triggerId: string;
  threadId?: string;
  strength: TriggerStrength;
  decision: DecisionKind;
  /** 为什么这么判，必须能在事后复查 */
  reason: string;
  at: number;
  /** observe 模式下"本会接受"的候选：这才是有价值的观察结果 */
  wouldAccept?: boolean;
  ruleIds?: string[];
}

/**
 * 决定台账。
 *
 * 它存在的理由不是"留个日志"，而是三件功能都靠它：
 *  1. 幂等——`claim` 保证同一条事件只接一次；
 *  2. observe 模式的意义——记录"本会接受"，否则观察模式什么也观察不到；
 *  3. 事后追问"这条群消息为什么没理"——`list` 直接给原因。
 */
export class IntakeLedger {
  private decisions: IntakeDecision[] = [];
  private accepted = new Set<string>();
  private static readonly MAX = 200;

  record(decision: Omit<IntakeDecision, "at"> & { at?: number }): IntakeDecision {
    const item: IntakeDecision = { at: Date.now(), ...decision };
    this.decisions.push(item);
    if (this.decisions.length > IntakeLedger.MAX) {
      this.decisions.splice(0, this.decisions.length - IntakeLedger.MAX);
    }
    return item;
  }

  /** 同一条事件只接一次；重复投递返回 false */
  claim(triggerId: string): boolean {
    if (!triggerId) return true;
    if (this.accepted.has(triggerId)) return false;
    this.accepted.add(triggerId);
    return true;
  }

  list(limit = 20): IntakeDecision[] {
    return this.decisions.slice(-limit);
  }

  /** 某条事件最后被判成了什么（排查用） */
  find(triggerId: string): IntakeDecision | undefined {
    for (let i = this.decisions.length - 1; i >= 0; i--) {
      if (this.decisions[i].triggerId === triggerId) return this.decisions[i];
    }
    return undefined;
  }
}
