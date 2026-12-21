/**
 * macOS 原生系统桥接工具（Calendar & Reminders）—— P12
 *
 * 在 macOS 上通过 JXA（`osascript -l JavaScript`）安全读写系统日历与提醒事项。
 * 所有外部参数经独立环境变量 `PA_JXA_ARGS` 以 JSON 传入，绝不拼接脚本源码，杜绝注入风险。
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ToolSpec } from "./tools.js";

const execFileAsync = promisify(execFile);

async function runJxa(script: string, payload: Record<string, unknown>): Promise<string> {
  if (process.platform !== "darwin") {
    return "此工具仅在 macOS 主机上可用（当前运行平台非 macOS）";
  }
  const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", script], {
    timeout: 15_000,
    env: { ...process.env, PA_JXA_ARGS: JSON.stringify(payload) },
  });
  return stdout.trim();
}

export const macosRemindersTool: ToolSpec = {
  name: "macos_reminders",
  description:
    "读取或创建 macOS 系统原生「提醒事项（Apple Reminders）」：action=list 读取未完成提醒，action=add 写入新提醒（iCloud 同步至 iPhone/Mac）。",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "add"], description: "操作类型" },
      title: { type: "string", description: "提醒标题（add 时必填）" },
      notes: { type: "string", description: "可选备注" },
      dueIso: { type: "string", description: "可选截止时间（ISO8601，如 2026-12-25T10:00:00）" },
      limit: { type: "number", description: "list 时最多返回多少条，默认 15" },
    },
    required: ["action"],
  },
  summarize: (a) =>
    a.action === "add"
      ? `写入 macOS 系统提醒事项：「${String(a.title ?? "").slice(0, 40)}」`
      : "读取 macOS 系统未完成提醒事项",
  async run(args) {
    const action = String(args.action ?? "list");
    if (action === "add") {
      if (typeof args.title !== "string" || !args.title.trim()) {
        throw new Error("add 操作必须提供非空 title");
      }
      const script = `
        ObjC.import("stdlib");
        const input = JSON.parse($.getenv("PA_JXA_ARGS"));
        const app = Application("Reminders");
        const list = app.defaultList();
        const props = { name: input.title };
        if (input.notes) props.body = input.notes;
        if (input.dueIso) {
          const d = new Date(input.dueIso);
          if (!isNaN(d.getTime())) props.dueDate = d;
        }
        const rm = app.Reminder(props);
        list.reminders.push(rm);
        JSON.stringify({ ok: true, list: list.name(), title: rm.name() });
      `;
      const out = await runJxa(script, {
        title: args.title.trim(),
        notes: typeof args.notes === "string" ? args.notes.trim() : undefined,
        dueIso: typeof args.dueIso === "string" ? args.dueIso.trim() : undefined,
      });
      return `已写入 macOS 提醒事项：${out}`;
    }

    const script = `
      ObjC.import("stdlib");
      const input = JSON.parse($.getenv("PA_JXA_ARGS"));
      const app = Application("Reminders");
      const out = [];
      const lists = app.lists();
      for (let i = 0; i < lists.length && out.length < input.limit; i++) {
        const l = lists[i];
        const open = l.reminders.whose({ completed: false })();
        for (let j = 0; j < open.length && out.length < input.limit; j++) {
          const r = open[j];
          const due = r.dueDate();
          out.push({
            list: l.name(),
            title: r.name(),
            due: due ? due.toISOString() : null,
          });
        }
      }
      JSON.stringify(out);
    `;
    return runJxa(script, { limit: Math.max(1, Math.min(40, Number(args.limit ?? 15))) });
  },
};

export const macosCalendarTool: ToolSpec = {
  name: "macos_calendar",
  description:
    "读取或创建 macOS 系统原生「日历（Apple Calendar）」日程：action=upcoming 查看未来 N 天日程，action=create 新建日程。",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["upcoming", "create"], description: "操作类型" },
      days: { type: "number", description: "upcoming 查看未来几天，默认 2" },
      title: { type: "string", description: "create 时的日程标题" },
      startIso: { type: "string", description: "create 时的开始时间（ISO8601）" },
      endIso: { type: "string", description: "create 时的结束时间（ISO8601）" },
      location: { type: "string", description: "可选地点" },
      notes: { type: "string", description: "可选备注" },
    },
    required: ["action"],
  },
  summarize: (a) =>
    a.action === "create"
      ? `创建 macOS 系统日历日程：「${String(a.title ?? "").slice(0, 40)}」`
      : `读取 macOS 未来 ${a.days ?? 2} 天日历日程`,
  async run(args) {
    const action = String(args.action ?? "upcoming");
    if (action === "create") {
      if (typeof args.title !== "string" || !args.title.trim()) {
        throw new Error("create 操作需要 title");
      }
      if (typeof args.startIso !== "string" || typeof args.endIso !== "string") {
        throw new Error("create 操作需要 startIso 与 endIso");
      }
      const script = `
        ObjC.import("stdlib");
        const input = JSON.parse($.getenv("PA_JXA_ARGS"));
        const app = Application("Calendar");
        const cals = app.calendars.whose({ writable: true })();
        if (!cals.length) throw new Error("没有可写的系统日历");
        const cal = cals[0];
        const props = {
          summary: input.title,
          startDate: new Date(input.startIso),
          endDate: new Date(input.endIso),
        };
        if (input.location) props.location = input.location;
        if (input.notes) props.description = input.notes;
        const ev = app.Event(props);
        cal.events.push(ev);
        JSON.stringify({ ok: true, calendar: cal.name(), title: ev.summary() });
      `;
      const out = await runJxa(script, {
        title: args.title.trim(),
        startIso: args.startIso.trim(),
        endIso: args.endIso.trim(),
        location: typeof args.location === "string" ? args.location : undefined,
        notes: typeof args.notes === "string" ? args.notes : undefined,
      });
      return `已写入 macOS 系统日历：${out}`;
    }

    const script = `
      ObjC.import("stdlib");
      const input = JSON.parse($.getenv("PA_JXA_ARGS"));
      const app = Application("Calendar");
      const now = new Date();
      const until = new Date(now.getTime() + input.days * 86400000);
      const events = [];
      const cals = app.calendars();
      for (let i = 0; i < cals.length; i++) {
        const cal = cals[i];
        const hits = cal.events.whose({
          _and: [{ startDate: { _greaterThan: now } }, { startDate: { _lessThan: until } }],
        })();
        for (let j = 0; j < hits.length && events.length < 30; j++) {
          const ev = hits[j];
          events.push({
            calendar: cal.name(),
            title: ev.summary(),
            start: ev.startDate().toISOString(),
            end: ev.endDate().toISOString(),
            location: ev.location() || "",
          });
        }
      }
      events.sort((a, b) => a.start.localeCompare(b.start));
      JSON.stringify(events);
    `;
    return runJxa(script, { days: Math.max(1, Math.min(14, Number(args.days ?? 2))) });
  },
};

export const MACOS_TOOLS: ToolSpec[] =
  process.platform === "darwin" ? [macosRemindersTool, macosCalendarTool] : [];
