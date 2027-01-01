/**
 * 个人生活与工作助理工具集 —— P10
 *
 * 覆盖代码目录之外的五大高频日常场景：
 *  1. 日程提醒：`schedule_create` / `schedule_list` / `schedule_cancel`
 *  2. 待办与长期目标：`todo_manage` / `goal_manage`
 *  3. 生活随手记（记账/运动健康/灵感）：`quick_log`
 *  4. 联网检索与网页阅读：`web_search` / `web_fetch`
 *  5. 个人多知识库挂载与技能包：`vault_list` / `vault_search` / `vault_read` / `vault_write` / `load_skill`
 */

import { describeWait } from "./scheduler.js";
import type { LifeDomain, TodoPriority, TodoStatus } from "./todos.js";
import type { ToolSpec } from "./tools.js";
import { fetchWebPage, searchWeb } from "./web-tools.js";

function reqStr(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) throw new Error(`参数 ${key} 必须是非空字符串`);
  return v.trim();
}

function optStr(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

// ============================================================================
// 1. 持久化定时提醒工具
// ============================================================================

export const scheduleCreateTool: ToolSpec = {
  name: "schedule_create",
  description:
    "创建一次性或周期性的定时提醒/例行触发（持久化落盘，重启不丢）。" +
    "when 支持：10m / 2h / 14:30 / 明天 9:00 / 下周三 15:00 / 每天 9:00 / 工作日 9:00 / 每周五 16:30 / 每月 15号 10:00 / 5 段 Cron（如 `30 16 * * 5`）。",
  parameters: {
    type: "object",
    properties: {
      when: {
        type: "string",
        description: "触发时间表达式，如 `每周五 16:30`、`明天 09:00`、`30m` 或 `0 9 * * 1-5`",
      },
      text: {
        type: "string",
        description: "到点要提醒或自动执行的事项内容",
      },
      threadId: {
        type: "string",
        description: "可选：到点投递回哪个会话，默认当前会话",
      },
    },
    required: ["when", "text"],
  },
  summarize: (a) => `设定提醒 [${a.when}] ${String(a.text ?? "").slice(0, 40)}`,
  async run(args, ctx) {
    if (!ctx.scheduler) throw new Error("当前运行环境未接入定时调度器");
    const when = reqStr(args, "when");
    const text = reqStr(args, "text");
    const thread = optStr(args, "threadId") ?? ctx.threadId ?? "default";
    const res = ctx.scheduler.schedule(when, text, thread);
    if (!res.ok) throw new Error(res.error);
    const nextClock = new Date(res.reminder.at).toLocaleString("zh-CN", { hour12: false });
    const kind = res.reminder.rule ? `周期(${res.reminder.spec})` : "一次性";
    return `已排定 [${res.reminder.id}] ${kind}：首次触发于 ${nextClock}（${describeWait(res.waitMs)}）—— ${text}`;
  },
};

export const scheduleListTool: ToolSpec = {
  name: "schedule_list",
  description: "列出当前所有待触发的一次性与周期性定时提醒。",
  parameters: { type: "object", properties: {} },
  summarize: () => "查看定时提醒列表",
  async run(_args, ctx) {
    if (!ctx.scheduler) return "当前运行环境未接入定时调度器";
    const list = ctx.scheduler.list();
    if (list.length === 0) return "当前没有任何待触发的定时提醒";
    return list
      .map((r, i) => {
        const nextClock = new Date(r.at).toLocaleString("zh-CN", { hour12: false });
        const kind = r.rule ? `[周期:${r.spec}]` : "[单次]";
        return `${i + 1}. [${r.id}] ${nextClock} ${kind} (@${r.threadId}) ${r.text}`;
      })
      .join("\n");
  },
};

export const scheduleCancelTool: ToolSpec = {
  name: "schedule_cancel",
  description: "按提醒 id（rm_xxx）或列表序号取消一个定时提醒。",
  parameters: {
    type: "object",
    properties: {
      idOrIndex: { type: "string", description: "提醒 id（如 rm_1_...）或 schedule_list 中的序号" },
    },
    required: ["idOrIndex"],
  },
  summarize: (a) => `取消提醒 ${a.idOrIndex}`,
  async run(args, ctx) {
    if (!ctx.scheduler) throw new Error("当前运行环境未接入定时调度器");
    const target = reqStr(args, "idOrIndex");
    if (ctx.scheduler.cancel(target)) return `已取消提醒 ${target}`;
    if (/^\d+$/.test(target)) {
      const removed = ctx.scheduler.cancelByIndex(Number(target));
      if (removed) return `已取消第 ${target} 条提醒：${removed.text}`;
    }
    return `未找到提醒 ${target}`;
  },
};

// ============================================================================
// 2. 个人待办、长期目标与随手记工具
// ============================================================================

export const todoManageTool: ToolSpec = {
  name: "todo_manage",
  description:
    "管理用户的生活与工作待办清单（GTD）：新增（add）、查询（list）、完成（complete）、修改（update）或删除（delete）。",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["add", "list", "complete", "update", "delete"],
        description: "操作类型",
      },
      id: { type: "string", description: "待办 id（todo_xxx）或未完成列表序号（complete/update/delete 时必填）" },
      title: { type: "string", description: "待办标题（add 时必填）" },
      notes: { type: "string", description: "补充备注或拆解步骤" },
      priority: { type: "string", enum: ["high", "medium", "low"], description: "优先级，默认 medium" },
      domain: { type: "string", enum: ["work", "life"], description: "工作 work 或生活 life，默认 work" },
      status: {
        type: "string",
        enum: ["open", "pending", "in_progress", "done", "cancelled"],
        description: "list 筛选默认 open（未完成）；update 时可改为 in_progress/done 等",
      },
      dueAt: { type: "string", description: "截止日期或时刻，如 2026-12-28 或 2026-12-28 18:00" },
      goalId: { type: "string", description: "关联的长期目标 id（goal_xxx）" },
    },
    required: ["action"],
  },
  summarize: (a) => `待办管理：${a.action}${a.title ? `「${String(a.title).slice(0, 30)}」` : ""}`,
  async run(args, ctx) {
    if (!ctx.todoStore) throw new Error("当前运行环境未接入个人待办库");
    const action = reqStr(args, "action");

    if (action === "add") {
      const item = ctx.todoStore.addTodo({
        title: reqStr(args, "title"),
        notes: optStr(args, "notes"),
        priority: (optStr(args, "priority") as TodoPriority | undefined) ?? "medium",
        domain: (optStr(args, "domain") as LifeDomain | undefined) ?? "work",
        dueAt: optStr(args, "dueAt"),
        goalId: optStr(args, "goalId"),
      });
      return `已添加待办 [${item.id}] (${item.domain}/${item.priority}${item.dueAt ? ` 截止:${item.dueAt}` : ""}) ${item.title}`;
    }

    if (action === "list") {
      const status = (optStr(args, "status") as TodoStatus | "open" | undefined) ?? "open";
      const domain = optStr(args, "domain") as LifeDomain | undefined;
      const items = ctx.todoStore.listTodos({ status, domain, goalId: optStr(args, "goalId") });
      if (items.length === 0) return "当前没有符合条件的待办事项";
      return items
        .map(
          (t, i) =>
            `${i + 1}. [${t.id}] [${t.status}] (${t.domain}/${t.priority}${t.dueAt ? ` 截止:${t.dueAt}` : ""}) ${t.title}${t.notes ? ` — ${t.notes}` : ""}`,
        )
        .join("\n");
    }

    if (action === "complete") {
      const updated = ctx.todoStore.updateTodo(reqStr(args, "id"), { status: "done" });
      if (!updated) return `未找到待办 ${args.id}`;
      return `已完成待办 [${updated.id}] ${updated.title}`;
    }

    if (action === "update") {
      const updated = ctx.todoStore.updateTodo(reqStr(args, "id"), {
        title: optStr(args, "title"),
        notes: optStr(args, "notes"),
        status: optStr(args, "status") as TodoStatus | undefined,
        priority: optStr(args, "priority") as TodoPriority | undefined,
        domain: optStr(args, "domain") as LifeDomain | undefined,
        dueAt: optStr(args, "dueAt"),
        goalId: optStr(args, "goalId"),
      });
      if (!updated) return `未找到待办 ${args.id}`;
      return `已更新待办 [${updated.id}] 状态=${updated.status} 优先级=${updated.priority}：${updated.title}`;
    }

    if (action === "delete") {
      const ok = ctx.todoStore.deleteTodo(reqStr(args, "id"));
      return ok ? `已删除待办 ${args.id}` : `未找到待办 ${args.id}`;
    }

    throw new Error(`不支持的待办操作：${action}`);
  },
};

export const goalManageTool: ToolSpec = {
  name: "goal_manage",
  description: "管理跨周/跨月长期个人目标（工作/生活里程碑、备考、健康计划）：add / list / update。",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "list", "update"] },
      id: { type: "string", description: "目标 id（update 时必填）" },
      title: { type: "string", description: "目标名称（add 时必填）" },
      description: { type: "string", description: "衡量标准或阶段计划" },
      domain: { type: "string", enum: ["work", "life"] },
      progress: { type: "number", description: "进度百分比 0~100" },
      status: { type: "string", enum: ["active", "paused", "completed"] },
      targetDate: { type: "string", description: "目标完成日期，如 2027-01-31" },
      checkEveryDays: { type: "number", description: "主动关怀巡检间隔天数，默认 3" },
    },
    required: ["action"],
  },
  summarize: (a) => `目标管理：${a.action}${a.title ? `「${String(a.title).slice(0, 30)}」` : ""}`,
  async run(args, ctx) {
    if (!ctx.todoStore) throw new Error("当前运行环境未接入个人目标库");
    const action = reqStr(args, "action");
    if (action === "add") {
      const g = ctx.todoStore.addGoal({
        title: reqStr(args, "title"),
        description: optStr(args, "description"),
        domain: (optStr(args, "domain") as LifeDomain | undefined) ?? "work",
        targetDate: optStr(args, "targetDate"),
        checkEveryDays: typeof args.checkEveryDays === "number" ? args.checkEveryDays : undefined,
      });
      return `已立下长期目标 [${g.id}] (${g.domain}${g.targetDate ? ` 目标日:${g.targetDate}` : ""}) ${g.title}`;
    }
    if (action === "list") {
      const status = optStr(args, "status") as "active" | "paused" | "completed" | undefined;
      const goals = ctx.todoStore.listGoals(status);
      if (goals.length === 0) return "当前没有记录在案的长期目标";
      return goals
        .map(
          (g) =>
            `[${g.id}] [${g.status} ${g.progress}%] (${g.domain}${g.targetDate ? ` → ${g.targetDate}` : ""}) ${g.title}${g.description ? ` — ${g.description}` : ""}`,
        )
        .join("\n");
    }
    if (action === "update") {
      const updated = ctx.todoStore.updateGoal(reqStr(args, "id"), {
        title: optStr(args, "title"),
        description: optStr(args, "description"),
        status: optStr(args, "status") as "active" | "paused" | "completed" | undefined,
        progress: typeof args.progress === "number" ? args.progress : undefined,
        targetDate: optStr(args, "targetDate"),
      });
      if (!updated) return `未找到目标 ${args.id}`;
      return `已更新目标 [${updated.id}] 进度=${updated.progress}% 状态=${updated.status}：${updated.title}`;
    }
    throw new Error(`不支持的目标操作：${action}`);
  },
};

export const quickLogTool: ToolSpec = {
  name: "quick_log",
  description:
    "生活与工作随手记：记开销账单（category=expense，填 amount/unit）、运动饮食体重（category=health）、灵感闪念（category=idea），以及按天数聚合汇总（action=summary）。",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "list", "summary"], description: "操作类型" },
      category: {
        type: "string",
        description: "分类：expense（记账）/ health（运动健康）/ idea（灵感）/ note（随记）",
      },
      summary: { type: "string", description: "记录摘要（add 时必填），如“午饭牛肉面”或“夜跑 5 公里”" },
      amount: { type: "number", description: "可选数值（如金额 38、体重 68.5、里程 5）" },
      unit: { type: "string", description: "可选单位（如 CNY、kg、km、kcal）" },
      days: { type: "number", description: "list/summary 统计最近多少天，默认 7" },
    },
    required: ["action"],
  },
  summarize: (a) => `随手记：${a.action} ${a.category ?? ""}`,
  async run(args, ctx) {
    if (!ctx.todoStore) throw new Error("当前运行环境未接入随手记存储");
    const action = reqStr(args, "action");
    const category = optStr(args, "category") ?? "note";
    const days = typeof args.days === "number" ? args.days : 7;

    if (action === "add") {
      const entry = ctx.todoStore.addQuickLog({
        category,
        summary: reqStr(args, "summary"),
        amount: typeof args.amount === "number" ? args.amount : undefined,
        unit: optStr(args, "unit"),
      });
      const val = entry.amount !== undefined ? ` (${entry.amount}${entry.unit ? ` ${entry.unit}` : ""})` : "";
      return `已记录 [${entry.id}] #${entry.category}${val}：${entry.summary}`;
    }
    if (action === "summary") {
      const s = ctx.todoStore.summarizeQuickLogs(category, days);
      if (s.count === 0) return `最近 ${days} 天没有 #${category} 类记录`;
      const lines = s.items.map((i) => {
        const dt = new Date(i.happenedAt).toISOString().slice(0, 10);
        const v = i.amount !== undefined ? ` ${i.amount}${i.unit ?? ""}` : "";
        return `- [${dt}] ${i.summary}${v}`;
      });
      return `最近 ${days} 天 #${category} 共 ${s.count} 笔，数值合计：${s.totalAmount}${s.unit ? ` ${s.unit}` : ""}\n${lines.join("\n")}`;
    }
    const list = ctx.todoStore.listQuickLogs({ category: optStr(args, "category"), days });
    if (list.length === 0) return `最近 ${days} 天暂无随手记记录`;
    return list
      .map((i) => {
        const dt = new Date(i.happenedAt).toISOString().slice(0, 10);
        const v = i.amount !== undefined ? ` (${i.amount}${i.unit ? ` ${i.unit}` : ""})` : "";
        return `[${i.id}] ${dt} #${i.category}${v} ${i.summary}`;
      })
      .join("\n");
  },
};

// ============================================================================
// 3. 联网搜索与网页正文提取工具
// ============================================================================

export const webSearchTool: ToolSpec = {
  name: "web_search",
  description: "联网搜索最新公开信息、攻略、文档或新闻动态，返回标题、链接与摘要。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索关键词" },
      limit: { type: "number", description: "返回结果条数，默认 6" },
    },
    required: ["query"],
  },
  summarize: (a) => `联网搜索：「${String(a.query ?? "").slice(0, 50)}」`,
  async run(args, ctx) {
    const query = reqStr(args, "query");
    const limit = typeof args.limit === "number" ? args.limit : 6;
    const hits = await searchWeb(query, { limit, config: ctx.webSearch, signal: ctx.signal });
    if (hits.length === 0) return `未搜索到与「${query}」相关的网页结果`;
    return hits
      .map((h, i) => `${i + 1}. ${h.title}\n   URL: ${h.url}\n   摘要: ${h.snippet}`)
      .join("\n\n");
  },
};

export const webFetchTool: ToolSpec = {
  name: "web_fetch",
  description: "抓取指定 http/https 网页并将正文提取为干净可读的文本（适合总结长文、阅读链接内容）。",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "完整的网页地址（https://...）" },
      maxChars: { type: "number", description: "最多返回字符数，默认 12000" },
    },
    required: ["url"],
  },
  summarize: (a) => `阅读网页 ${String(a.url ?? "").slice(0, 80)}`,
  async run(args, ctx) {
    const url = reqStr(args, "url");
    const maxChars = typeof args.maxChars === "number" ? args.maxChars : 12_000;
    return fetchWebPage(url, { maxChars, signal: ctx.signal });
  },
};

// ============================================================================
// 4. 多目录个人知识库挂载（Vault Mounts）与技能包工具
// ============================================================================

export const vaultListTool: ToolSpec = {
  name: "vault_list",
  description: "列出已挂载的个人本地知识库（如笔记库、常用资料夹）及其读写模式。",
  parameters: { type: "object", properties: {} },
  summarize: () => "查看已挂载的个人知识库",
  async run(_args, ctx) {
    const mounts = ctx.vaults?.listMounts() ?? [];
    if (mounts.length === 0) {
      return "尚未挂载任何外部知识库（可在 ~/.pocketagent/config.json 的 vaults 中添加目录）";
    }
    return mounts
      .map(
        (m) =>
          `- ${m.name} [${m.mode}] ${m.exists ? "可用" : "路径不存在"}：${m.path}${m.description ? `（${m.description}）` : ""}`,
      )
      .join("\n");
  },
};

export const vaultSearchTool: ToolSpec = {
  name: "vault_search",
  description:
    "在已挂载的个人本地知识库中按关键词检索文件名与正文（原生支持 Markdown/TXT/CSV、Word .docx、Excel .xlsx、PPT .pptx 与 PDF .pdf）。",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "搜索词" },
      vault: { type: "string", description: "可选：限定某个知识库名" },
      limit: { type: "number", description: "最多返回条数，默认 15" },
    },
    required: ["query"],
  },
  summarize: (a) => `检索个人知识库：「${String(a.query ?? "").slice(0, 40)}」`,
  async run(args, ctx) {
    if (!ctx.vaults) return "当前未配置个人知识库";
    const hits = ctx.vaults.search(reqStr(args, "query"), {
      vault: optStr(args, "vault"),
      limit: typeof args.limit === "number" ? args.limit : 15,
    });
    if (hits.length === 0) return `在个人知识库中未找到「${args.query}」`;
    return hits.map((h) => `[${h.vault}:${h.file}#L${h.line}] ${h.snippet}`).join("\n");
  },
};

export const vaultReadTool: ToolSpec = {
  name: "vault_read",
  description:
    "读取已挂载个人知识库中的指定文档内容（支持 .md/.txt/.csv、Word .docx、Excel .xlsx、PPT .pptx 与 PDF .pdf）。",
  parameters: {
    type: "object",
    properties: {
      vault: { type: "string", description: "知识库名称" },
      path: { type: "string", description: "知识库内的相对文件路径" },
      offset: { type: "number", description: "起始行号，默认 1" },
      limit: { type: "number", description: "最多读取行数，默认 400" },
    },
    required: ["vault", "path"],
  },
  summarize: (a) => `读取知识库文档 ${a.vault}:${a.path}`,
  async run(args, ctx) {
    if (!ctx.vaults) throw new Error("当前未配置个人知识库");
    return ctx.vaults.readNote(
      reqStr(args, "vault"),
      reqStr(args, "path"),
      typeof args.limit === "number" ? args.limit : 400,
      typeof args.offset === "number" ? args.offset : 1,
    );
  },
};

export const vaultWriteTool: ToolSpec = {
  name: "vault_write",
  description: "向标记为 readwrite 的个人知识库写入或归档一篇笔记（只读知识库会被拦截）。",
  parameters: {
    type: "object",
    properties: {
      vault: { type: "string", description: "知识库名称（需为 readwrite 模式）" },
      path: { type: "string", description: "知识库内的相对路径，如 inbox/2026-12-21.md" },
      content: { type: "string", description: "完整文本内容" },
    },
    required: ["vault", "path", "content"],
  },
  summarize: (a) => `写入知识库 ${a.vault}:${a.path}（${String(a.content ?? "").length} 字符）`,
  async run(args, ctx) {
    if (!ctx.vaults) throw new Error("当前未配置个人知识库");
    return ctx.vaults.writeNote(reqStr(args, "vault"), reqStr(args, "path"), reqStr(args, "content"));
  },
};

export const loadSkillTool: ToolSpec = {
  name: "load_skill",
  description: "按名称加载 `~/.pocketagent/skills/` 下定义的个人专属工作流/技能包完整步骤。",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "技能名称" },
    },
    required: ["name"],
  },
  summarize: (a) => `加载个人技能包 ${a.name}`,
  async run(args, ctx) {
    if (!ctx.skills) return "当前运行环境未配置技能包目录";
    const skill = ctx.skills.get(reqStr(args, "name"));
    if (!skill) {
      const names = ctx.skills.list().map((s) => s.name);
      return `未找到技能包 "${args.name}"（可用：${names.join(", ") || "无"}）`;
    }
    return `# 技能包：${skill.name}\n${skill.description}\n\n${skill.body}`;
  },
};

export const PERSONAL_TOOLS: ToolSpec[] = [
  scheduleCreateTool,
  scheduleListTool,
  scheduleCancelTool,
  todoManageTool,
  goalManageTool,
  quickLogTool,
  webSearchTool,
  webFetchTool,
  vaultListTool,
  vaultSearchTool,
  vaultReadTool,
  vaultWriteTool,
  loadSkillTool,
];
