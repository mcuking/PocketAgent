import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Router } from "../src/router.js";
import { startServer, type ServerHandle } from "../src/server.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import type { ChatMessage, LLM } from "../src/llm.js";
import type { Task } from "../src/types.js";
import type { WorkerHandle } from "../src/worker.js";

const okLLM: LLM = {
  async complete(messages: ChatMessage[]) {
    const last = messages[messages.length - 1]?.content ?? "";
    // 供测试制造“需要拆分”的场景
    if (last.includes("拆成")) return '{"tasks":["看天气","写模板"]}';
    return "ok";
  },
};

class EchoWorker implements WorkerHandle {
  constructor(readonly id = "w1") {}
  async run(task: Task): Promise<string> {
    return `完成：${task.goal}`;
  }
}

function makeRouter(): Router {
  return new Router({
    llm: okLLM,
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers: [new EchoWorker("w1"), new EchoWorker("w2")],
    plannerMode: "off",
  });
}

describe("HTTP 入口", () => {
  let server: ServerHandle | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  it("GET /health 返回会话与规划模式", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });
    const res = await fetch(`${server.url}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; mode: string };
    expect(body.ok).toBe(true);
    expect(body.mode).toBe("off");
  });

  it("POST /ingest 投递任务并返回 202 与 plan", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });
    const res = await fetch(`${server.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "看一下 README", thread: "work" }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      ok: boolean;
      threadId: string;
      plan: { goals: string[] };
      tasks: { id: string }[];
    };
    expect(body.ok).toBe(true);
    expect(body.threadId).toBe("work");
    expect(body.plan.goals).toEqual(["看一下 README"]);
    expect(body.tasks).toHaveLength(1);

    // 任务确实进了 Router
    await new Promise((r) => setTimeout(r, 30));
    expect(router.listTasks().some((t) => t.goal === "看一下 README")).toBe(true);
  });

  it("webhook 路径里的会话名生效，并接受纯文本", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });
    const res = await fetch(`${server.url}/webhook/ci`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "构建失败了，帮我看看",
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { threadId: string };
    expect(body.threadId).toBe("ci");
  });

  it("webhook 带上发件人与 messageId：字段归一，重投只算一次", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });
    const body = JSON.stringify({
      text: "构建失败了，帮我看看",
      messageId: "gh_delivery_1",
      sender: { login: "octocat" },
      source: "github",
    });
    const send = () =>
      fetch(`${server.url}/webhook/ci`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    expect((await send()).status).toBe(202);
    expect((await send()).status).toBe(202);
    // 同一条 messageId 重投：Router 只接一次，另一次记成重复投递
    const rows = router.recentIntake(5);
    expect(rows.some((d) => d.reason.includes("重复投递"))).toBe(true);
    const task = router.listTasks()[0];
    expect(task.mandate?.sender).toBe("octocat");
    expect(task.mandate?.via).toBe("user");
  });

  it("内容为空时返回 400，不无脑派任务", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });
    const res = await fetch(`${server.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nothing: 1 }),
    });
    expect(res.status).toBe(400);
  });

  it("设了口令后缺 Authorization 一律 401", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0, token: "s3cret" });

    const denied = await fetch(`${server.url}/threads`);
    expect(denied.status).toBe(401);

    const allowed = await fetch(`${server.url}/threads`, {
      headers: { authorization: "Bearer s3cret" },
    });
    expect(allowed.status).toBe(200);

    // 也支持 query 传参，方便浏览器直接打开
    const viaQuery = await fetch(`${server.url}/threads?token=s3cret`);
    expect(viaQuery.status).toBe(200);
  });

  it("/health 不受口令限制，便于探活", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0, token: "s3cret" });
    const res = await fetch(`${server.url}/health`);
    expect(res.status).toBe(200);
  });

  it("/tasks 返回任务与中断列表", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });
    router.submit("列一下目录", "default");
    await new Promise((r) => setTimeout(r, 30));
    const res = await fetch(`${server.url}/tasks`);
    const body = (await res.json()) as {
      tasks: { goal: string; status: string }[];
      interrupted: unknown[];
    };
    expect(body.tasks.some((t) => t.goal === "列一下目录")).toBe(true);
    expect(body.interrupted).toEqual([]);
  });

  it("未知路径返回 404", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });
    const res = await fetch(`${server.url}/nope`);
    expect(res.status).toBe(404);
  });

  it("POST /retry 按序号重跑中断任务", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });

    // 手动塞一条中断任务（模拟上个进程残留）
    const inner = router as unknown as { interrupted: Task[] };
    inner.interrupted = [
      {
        id: "task_old",
        threadId: "work",
        goal: "统计 ts 文件数",
        status: "interrupted",
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    const res = await fetch(`${server.url}/retry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ index: 1 }),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { ok: boolean; task: { goal: string; threadId: string } };
    expect(body.ok).toBe(true);
    expect(body.task.goal).toBe("统计 ts 文件数");
    expect(body.task.threadId).toBe("work");
    expect(router.listInterrupted()).toHaveLength(0);
  });

  it("POST /retry 序号不存在时 404，空参数时 400", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });

    const missing = await fetch(`${server.url}/retry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ index: 9 }),
    });
    expect(missing.status).toBe(404);

    const empty = await fetch(`${server.url}/retry`, { method: "POST" });
    expect(empty.status).toBe(400);
  });

  it("/events 用 SSE 推送任务状态变化", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });

    const controller = new AbortController();
    const res = await fetch(`${server.url}/events`, { signal: controller.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    router.submit("推个事件", "default");

    const decoder = new TextDecoder();
    let buffer = "";
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('"status":"done"')) break;
    }
    controller.abort();

    expect(buffer).toContain("data:");
    expect(buffer).toContain("推个事件");
  });
});

describe("HTTP /intake 准入配置面", () => {
  let server: ServerHandle | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  it("GET /intake 返回当前策略与近期判定；未配置时保持 DEFAULT_INTAKE 开箱行为", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });
    const res = await fetch(`${server.url}/intake`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      policy: { mode: string; allowedSenders?: string[]; rules?: unknown[] };
      recent: unknown[];
    };
    expect(body.policy.mode).toBe("auto");
    expect(body.policy.allowedSenders).toBeUndefined();
    expect(body.policy.rules).toEqual([]);
    expect(body.recent).toEqual([]);
  });

  it("POST /intake 校验生效并更新运行时策略；坏规则与坏结构 400 且原策略不变", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0 });

    const ok = await fetch(`${server.url}/intake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "auto", allowedSenders: ["老王"] }),
    });
    expect(ok.status).toBe(200);
    const okBody = (await ok.json()) as { ok: boolean; persisted: boolean };
    expect(okBody.ok).toBe(true);
    expect(okBody.persisted).toBe(false); // 未注入 stateDir：只改内存，不污染真机
    expect(router.getIntake().allowedSenders).toEqual(["老王"]);

    // 坏规则：match 为空对象会命中一切，必须 400 拒绝且运行中策略保持上一份
    const badRule = await fetch(`${server.url}/intake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mode: "auto",
        rules: [{ id: "r1", name: "空判据", instruction: "测试", match: {} }],
      }),
    });
    expect(badRule.status).toBe(400);
    expect(router.getIntake().allowedSenders).toEqual(["老王"]);
    expect(router.getIntake().rules).toEqual([]);

    // 坏结构：mode 不是合法枚举
    const badShape = await fetch(`${server.url}/intake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "sometimes" }),
    });
    expect(badShape.status).toBe(400);
    expect(router.getIntake().allowedSenders).toEqual(["老王"]);
  });

  it("POST /intake 生效后写回 config.json（os.tmpdir 临时目录，绝不触碰真实状态目录）", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-intake-cfg-"));
    try {
      const router = makeRouter();
      server = await startServer({ router, port: 0, stateDir: tmp });
      const res = await fetch(`${server.url}/intake`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: "auto",
          allowedSenders: ["老王"],
          rules: [
            {
              id: "r1",
              name: "值班告警",
              instruction: "线上告警要处理",
              match: { keywords: ["告警"] },
              speculative: true,
            },
          ],
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; persisted: boolean };
      expect(body.ok).toBe(true);
      expect(body.persisted).toBe(true);
      const saved = JSON.parse(
        fs.readFileSync(path.join(tmp, "config.json"), "utf8"),
      ) as { intake: { mode: string; allowedSenders: string[]; rules: { id: string }[] } };
      expect(saved.intake.mode).toBe("auto");
      expect(saved.intake.allowedSenders).toEqual(["老王"]);
      expect(saved.intake.rules.map((r) => r.id)).toEqual(["r1"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("设了口令后 /intake 同样需要 Bearer 鉴权", async () => {
    const router = makeRouter();
    server = await startServer({ router, port: 0, token: "s3cret" });
    const denied = await fetch(`${server.url}/intake`);
    expect(denied.status).toBe(401);
    const allowed = await fetch(`${server.url}/intake`, {
      headers: { authorization: "Bearer s3cret" },
    });
    expect(allowed.status).toBe(200);
  });
});
