import { describe, it, expect, afterEach } from "vitest";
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
