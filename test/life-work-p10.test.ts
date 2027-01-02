import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryLongTerm,
  InMemoryWorking,
  McpHub,
  PermissionManager,
  PersonalTodoStore,
  ReActWorker,
  Router,
  Scheduler,
  SkillRegistry,
  ToolRegistry,
  VaultManager,
  createEvent,
  fetchWebPage,
  htmlToCleanText,
  parseDuckDuckGoHtml,
  parseWhenSpec,
  searchWeb,
  startServer,
  type ChatMessage,
  type LLM,
} from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("P10 持久化日程提醒（工作日/每周/每月/Cron + 离线补报恢复）", () => {
  it("准确解析工作日、每周几、每月几号与 5 段 Cron", () => {
    // 2026-12-18 是周五 17:00
    const friEvening = new Date("2026-12-18T17:00:00");

    // 工作日 09:00：周五已过 9 点，应跳过周六(19)、周日(20)，落到下周一(21) 09:00
    const workday = parseWhenSpec("工作日 9:00", friEvening)!;
    expect(workday).not.toBeNull();
    const wdDate = new Date(workday.at);
    expect(wdDate.getDay()).toBe(1);
    expect(wdDate.getDate()).toBe(21);
    expect(wdDate.getHours()).toBe(9);

    // 每周五 16:30：本周五 17:00 已过，应落到下周五(25) 16:30
    const weekly = parseWhenSpec("每周五 16:30", friEvening)!;
    expect(new Date(weekly.at).getDate()).toBe(25);

    // 每月 15号 10:00：12月18日已过，应落到次年 1月 15日 10:00
    const monthly = parseWhenSpec("每月 15号 10:00", friEvening)!;
    const mDate = new Date(monthly.at);
    expect(mDate.getMonth()).toBe(0);
    expect(mDate.getDate()).toBe(15);

    // 标准 Cron：*/30 9-18 * * 1-5 -> 周五 17:30
    const cron = parseWhenSpec("*/30 9-18 * * 1-5", friEvening)!;
    const cDate = new Date(cron.at);
    expect(cDate.getHours()).toBe(17);
    expect(cDate.getMinutes()).toBe(30);
  });

  it("落盘持久化：进程退出后重启可恢复，离线错过的单次提醒补报、周期提醒自动顺延", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-sched-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const file = path.join(tmp, "schedules.json");

    const t0 = new Date("2026-12-21T08:00:00");
    const s1 = new Scheduler({ storePath: file });
    s1.schedule("30m", "取快递", "life", undefined, t0); // 08:30 单次
    s1.schedule("每天 09:00", "看早报", "work", undefined, t0); // 09:00 每日
    s1.schedule("明天 15:00", "牙医复查", "life", undefined, t0); // 次日 15:00 未到期
    // 模拟进程正常退出（只停内存 timer，不删文件）
    s1.stopTimers();

    // 模拟当天 10:00 重启：08:30 与 09:00 都已在离线期错过
    const tRestart = new Date("2026-12-21T10:00:00");
    const s2 = new Scheduler({ storePath: file });
    cleanups.push(() => s2.stopTimers());
    const missed = s2.recover(tRestart);

    expect(missed.map((m) => m.text)).toEqual(["取快递", "看早报"]);
    // 单次的“取快递”已消化移除；“看早报”顺延到明天 09:00，“牙医复查”仍在
    const remaining = s2.list();
    expect(remaining.map((r) => r.text)).toEqual(["看早报", "牙医复查"]);
    expect(new Date(remaining[0].at).getDate()).toBe(22);
    expect(new Date(remaining[0].at).getHours()).toBe(9);
  });
});

describe("P10 个人待办、长期目标、随手记与知识库/网页工具", () => {
  it("todo_manage / goal_manage / quick_log 全流程结构化读写与汇总", async () => {
    const store = new PersonalTodoStore(":memory:");
    cleanups.push(() => store.close());

    const reg = new ToolRegistry();
    const ctx = { workspace: process.cwd(), commandTimeoutMs: 5000, todoStore: store };

    await reg.get("todo_manage")!.run(
      { action: "add", title: "交水电费", domain: "life", priority: "low" },
      ctx,
    );
    await reg.get("todo_manage")!.run(
      { action: "add", title: "完成离职交接文档", domain: "work", priority: "high", dueAt: "2026-12-28" },
      ctx,
    );

    const listOut = await reg.get("todo_manage")!.run({ action: "list" }, ctx);
    // 高优排第一
    expect(listOut.split("\n")[0]).toContain("完成离职交接文档");

    // 按序号 1 完成高优待办
    const doneOut = await reg.get("todo_manage")!.run({ action: "complete", id: "1" }, ctx);
    expect(doneOut).toContain("已完成待办");
    expect(store.listTodos({ status: "open" })).toHaveLength(1);

    // 长期目标进度到 100% 自动标为 completed
    const goalAdd = await reg.get("goal_manage")!.run(
      { action: "add", title: "上线个人助理 macOS 与 Android 端", domain: "work" },
      ctx,
    );
    const gid = goalAdd.match(/\[(goal_[^\]]+)\]/)![1];
    await reg.get("goal_manage")!.run({ action: "update", id: gid, progress: 100 }, ctx);
    expect(store.getGoal(gid)?.status).toBe("completed");

    // 随手记账并按周汇总
    await reg.get("quick_log")!.run(
      { action: "add", category: "expense", summary: "午餐牛肉面", amount: 36, unit: "CNY" },
      ctx,
    );
    await reg.get("quick_log")!.run(
      { action: "add", category: "expense", summary: "地铁通勤", amount: 6.5, unit: "CNY" },
      ctx,
    );
    const sumOut = await reg.get("quick_log")!.run(
      { action: "summary", category: "expense", days: 7 },
      ctx,
    );
    expect(sumOut).toContain("共 2 笔");
    expect(sumOut).toContain("42.5 CNY");
  });

  it("VaultManager 只读保护、路径越界拦截，以及 SkillRegistry 加载与 SSRF 防护", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-vault-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const roDir = path.join(tmp, "obsidian");
    const rwDir = path.join(tmp, "inbox");
    const skillsDir = path.join(tmp, "skills");
    fs.mkdirSync(roDir, { recursive: true });
    fs.mkdirSync(rwDir, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });

    fs.writeFileSync(path.join(roDir, "rust-notes.md"), "# Rust 异步笔记\nTokio 与 Pin 的关键点\n");
    fs.writeFileSync(
      path.join(skillsDir, "weekly-report.md"),
      "---\nname: weekly-report\ndescription: 周报三段式整理规范\n---\n1. 本周交付\n2. 风险与卡点\n3. 下周计划",
    );

    const vaults = new VaultManager([
      { name: "notes", path: roDir, mode: "readonly" },
      { name: "inbox", path: rwDir, mode: "readwrite" },
    ]);
    const skills = new SkillRegistry(skillsDir);

    const hits = vaults.search("Tokio");
    expect(hits).toHaveLength(1);
    expect(hits[0].file).toBe("rust-notes.md");

    // 只读库拒绝写入，读写库允许写入，.. 越界一律拒绝
    expect(() => vaults.writeNote("notes", "hack.md", "nope")).toThrow(/只读/);
    expect(() => vaults.readNote("notes", "../inbox/a.md")).toThrow(/越界/);
    expect(vaults.writeNote("inbox", "2026-12-21.md", "今日灵感")).toContain("已写入");

    expect(skills.buildCatalogLines().join("\n")).toContain("weekly-report：周报三段式整理规范");
    expect(skills.get("weekly-report")?.body).toContain("1. 本周交付");

    // 网页净化与 SSRF 私网地址拦截
    await expect(fetchWebPage("http://127.0.0.1:4318/health")).rejects.toThrow(/安全拦截/);
    await expect(fetchWebPage("http://192.168.1.1/admin")).rejects.toThrow(/安全拦截/);

    const cleaned = htmlToCleanText(
      "<html><head><title>测试页</title><script>alert(1)</script></head><body><h1>主标题</h1><p>正文<a href='https://example.com'>链接</a></p></body></html>",
    );
    expect(cleaned.title).toBe("测试页");
    expect(cleaned.content).toContain("# 主标题");
    expect(cleaned.content).toContain("[链接](https://example.com)");
    expect(cleaned.content).not.toContain("alert(1)");

    const ddg = parseDuckDuckGoHtml(
      `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdoc">Example Doc</a><a class="result__snippet">Snippet body</a>`,
    );
    expect(ddg).toEqual([{ title: "Example Doc", url: "https://example.org/doc", snippet: "Snippet body" }]);
  });

  it("web_search 未指定 provider 时按 Tavily → Brave → SearXNG → DuckDuckGo 故障转移", async () => {
    const calls: string[] = [];
    const stubFetch = (handler: (url: string) => Response) => {
      calls.length = 0;
      return vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        calls.push(url);
        return handler(url);
      });
    };
    // Tavily 配额耗尽（429）自动转移 Brave 并返回结果，不再打到 DuckDuckGo
    vi.stubGlobal("fetch", stubFetch((url) => {
      if (url.includes("api.tavily.com")) return new Response("quota exceeded", { status: 429 });
      if (url.includes("api.search.brave.com")) {
        return new Response(
          JSON.stringify({ web: { results: [{ title: "Brave Hit", url: "https://brave.example/doc", description: "ok" }] } }),
          { status: 200 },
        );
      }
      return new Response("blocked", { status: 403 });
    }));
    try {
      const hits = await searchWeb("hainan cycling", {
        env: { TAVILY_API_KEY: "k-tavily", BRAVE_API_KEY: "k-brave" } as NodeJS.ProcessEnv,
      });
      expect(hits).toEqual([{ title: "Brave Hit", url: "https://brave.example/doc", snippet: "ok" }]);
      expect(calls.map((u) => new URL(u).host)).toEqual(["api.tavily.com", "api.search.brave.com"]);

      // 全部通道失败：报错汇总各家原因并给出可行动的配置指引
      await expect(
        searchWeb("test", { env: { TAVILY_API_KEY: "k-tavily" } as NodeJS.ProcessEnv }),
      ).rejects.toThrow(/联网搜索全部失败.*Tavily: Tavily 搜索失败：HTTP 429.*DuckDuckGo: 搜索请求返回 HTTP 403.*TAVILY_API_KEY/s);

      // 显式指定 provider：密钥缺失直接报错，不静默换后端；有密钥时失败也不转移
      await expect(
        searchWeb("test", { config: { provider: "brave" }, env: {} as NodeJS.ProcessEnv }),
      ).rejects.toThrow(/已指定 Brave 搜索/);
      vi.stubGlobal("fetch", stubFetch(() => new Response("blocked", { status: 403 })));
      await expect(
        searchWeb("test", { config: { provider: "brave" }, env: { BRAVE_API_KEY: "k-brave" } as NodeJS.ProcessEnv }),
      ).rejects.toThrow(/Brave 搜索失败：HTTP 403/);
      expect(calls.map((u) => new URL(u).host)).toEqual(["api.search.brave.com"]);

      // 任务级中止：不发起任何请求
      const aborted = new AbortController();
      aborted.abort();
      calls.length = 0;
      await expect(searchWeb("test", { env: {} as NodeJS.ProcessEnv, signal: aborted.signal })).rejects.toThrow(/中止/);
      expect(calls).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("P10 标准 MCP 客户端（stdio + HTTP）与服务端事务 API", () => {
  it("同时连接 stdio 与 Streamable HTTP MCP Server，发现并执行外部工具", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-mcp-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    // 1. 写一个最小标准 stdio MCP Server 脚本
    const stdioScript = path.join(tmp, "stdio-mcp.mjs");
    fs.writeFileSync(
      stdioScript,
      `
      import readline from "node:readline";
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.id === undefined) return;
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "calc", version: "1.0" } } }) + "\\n");
        } else if (msg.method === "tools/list") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "add", description: "两数相加", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } }] } }) + "\\n");
        } else if (msg.method === "tools/call") {
          const { a, b } = msg.params.arguments;
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(Number(a) + Number(b)) }] } }) + "\\n");
        }
      });
      `,
    );

    // 2. 起一个最小 Streamable HTTP MCP Server（测试 SSE 响应包裹格式）
    const httpSrv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "mcp-session-id": "sess_demo_1",
        });
        let result: unknown = {};
        if (msg.method === "initialize") {
          result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "cal", version: "1.0" } };
        } else if (msg.method === "tools/list") {
          result = { tools: [{ name: "next_event", description: "读取下一场日程" }] };
        } else if (msg.method === "tools/call") {
          result = { content: [{ type: "text", text: "15:00 架构评审" }] };
        }
        res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
      });
    });
    await new Promise<void>((resolve) => httpSrv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => httpSrv.close(() => resolve())));
    const httpPort = (httpSrv.address() as AddressInfo).port;

    const hub = new McpHub({
      calc: { command: process.execPath, args: [stdioScript] },
      calendar: { url: `http://127.0.0.1:${httpPort}/mcp`, trust: "allow" },
    });
    cleanups.push(() => hub.closeAll());

    const specs = await hub.connectAll();
    expect(specs.map((s) => s.name).sort()).toEqual([
      "mcp__calc__add",
      "mcp__calendar__next_event",
    ]);
    expect(hub.defaultPermissions()).toEqual({
      mcp__calc__add: "ask",
      mcp__calendar__next_event: "allow",
    });

    const reg = new ToolRegistry(specs);
    const ctx = { workspace: process.cwd(), commandTimeoutMs: 5000 };
    expect(await reg.get("mcp__calc__add")!.run({ a: 19, b: 23 }, ctx)).toBe("42");
    expect(await reg.get("mcp__calendar__next_event")!.run({}, ctx)).toBe("15:00 架构评审");
  });

  it("HTTP Server 暴露 /todos、/goals、/logs 与 /schedules 端点", async () => {
    const todoStore = new PersonalTodoStore(":memory:");
    const scheduler = new Scheduler();
    cleanups.push(() => {
      scheduler.stopTimers();
      todoStore.close();
    });

    const router = new Router({
      llm: { complete: async () => "ok" },
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      todoStore,
      scheduler,
      workers: [new ReActWorker("w1")],
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    const addTodo = await fetch(`${srv.url}/todos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "买高铁票", domain: "life", priority: "high" }),
    });
    expect(addTodo.status).toBe(200);
    const { todo } = (await addTodo.json()) as { todo: { id: string } };

    const patchTodo = await fetch(`${srv.url}/todos/${todo.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "done" }),
    });
    expect(patchTodo.status).toBe(200);

    const addSched = await fetch(`${srv.url}/schedules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ when: "每周五 16:30", text: "写周报" }),
    });
    expect(addSched.status).toBe(200);
    const listSched = (await (await fetch(`${srv.url}/schedules`)).json()) as {
      schedules: { text: string }[];
    };
    expect(listSched.schedules.map((s) => s.text)).toEqual(["写周报"]);
  });

  it("常驻 RouterSession 可直接执行 schedule_create / todo_manage / quick_log 等轻量助理工具", async () => {
    const todoStore = new PersonalTodoStore(":memory:");
    const scheduler = new Scheduler();
    cleanups.push(() => {
      scheduler.stopTimers();
      todoStore.close();
    });

    let called = false;
    const routerLlm: LLM = {
      async complete() {
        return "ok";
      },
      async chat(messages: ChatMessage[]) {
        if (!called) {
          called = true;
          return {
            content: "",
            toolCalls: [
              {
                id: "c1",
                type: "function" as const,
                function: {
                  name: "schedule_create",
                  arguments: JSON.stringify({ when: "每天 09:00", text: "晨间看板" }),
                },
              },
              {
                id: "c2",
                type: "function" as const,
                function: {
                  name: "quick_log",
                  arguments: JSON.stringify({
                    action: "add",
                    category: "expense",
                    summary: "咖啡",
                    amount: 28,
                    unit: "CNY",
                  }),
                },
              },
            ],
          };
        }
        const toolOutputs = messages.filter((m) => m.role === "tool").map((m) => m.content ?? "");
        expect(toolOutputs[0]).toContain("已排定");
        expect(toolOutputs[1]).toContain("已记录");
        return { content: "提醒和记账都办好了。", toolCalls: [] };
      },
    };

    const replies: string[] = [];
    const router = new Router({
      llm: routerLlm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      todoStore,
      scheduler,
      workers: [new ReActWorker("w1")],
      mode: "llm",
      onReply: (t) => replies.push(t),
      agentDefaults: {
        registry: new ToolRegistry(),
        permissions: new PermissionManager(
          { schedule_create: "allow", quick_log: "allow" },
          async () => "allow",
        ),
        toolContext: { workspace: process.cwd(), commandTimeoutMs: 5000, todoStore, scheduler },
        maxSteps: 4,
      },
    });

    router.post(createEvent("user", "每天 9 点提醒我看晨间看板，另外记一笔咖啡 28 元", { threadId: "life" }));
    const until = Date.now() + 3000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));

    expect(replies.at(-1)).toBe("提醒和记账都办好了。");
    expect(scheduler.list()[0].threadId).toBe("life");
    expect(todoStore.listQuickLogs()[0].amount).toBe(28);
  });
});
