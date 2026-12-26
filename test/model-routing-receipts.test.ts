import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryLongTerm,
  InMemoryWorking,
  LLMHttpError,
  ModelHub,
  ReActWorker,
  Router,
  startServer,
  isInvalidModelRequestError,
  isRetriableModelError,
  type LLM,
  type Task,
  type WorkerHandle,
} from "../src/index.js";

interface SeenRequest {
  method: string;
  path: string;
  model: string;
  raw: string;
}

interface FakeUpstream {
  url: string;
  requests: SeenRequest[];
  close(): Promise<void>;
}

type FakeReply = { status: number; body: unknown };

/** 只绑定回环随机端口的假上游；测试不读取环境或用户配置。 */
async function startFake(reply: (req: SeenRequest) => FakeReply): Promise<FakeUpstream> {
  const requests: SeenRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      try {
        parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      const seen: SeenRequest = {
        method: req.method ?? "GET",
        path: req.url ?? "/",
        model: typeof parsed.model === "string" ? parsed.model : "",
        raw,
      };
      requests.push(seen);
      const result = reply(seen);
      res.writeHead(result.status, {
        "content-type": typeof result.body === "string" ? "text/plain; charset=utf-8" : "application/json",
      });
      res.end(typeof result.body === "string" ? result.body : JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function loopbackClosedUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/v1`;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function completion(model: string, content: string, tokens = 12): FakeReply {
  return {
    status: 200,
    body: {
      model,
      choices: [{ message: { role: "assistant", content, tool_calls: [] } }],
      usage: { prompt_tokens: tokens, completion_tokens: 0, total_tokens: tokens },
    },
  };
}

const ACCIDENT_MESSAGE =
  "Invalid request: 模型 claude-sonnet-5-5 不在 Codex 支持列表中。Codex 可用模型: gpt-6.3-astra, qwen3.8-flash";

function accidentReply(model: string): FakeReply {
  return {
    status: 400,
    body: { error: { message: ACCIDENT_MESSAGE.replace("claude-sonnet-5-5", model), type: "invalid_request_error" } },
  };
}

async function waitTerminal(router: Router, id: string, timeoutMs = 5000): Promise<Task> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = router.listTasks().find((item) => item.id === id);
    if (task && (task.status === "done" || task.status === "failed" || task.status === "interrupted")) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return task;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`任务 ${id} 在 ${timeoutMs}ms 内未完成`);
}

function makeRouter(hub: ModelHub, worker: WorkerHandle): Router {
  return new Router({
    llm: hub.forRole("smart"),
    modelHub: hub,
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers: [worker],
    plannerMode: "off",
  });
}

class TwoCallWorker implements WorkerHandle {
  readonly id = "w-two";
  async run(_task: Task, llm: LLM): Promise<string> {
    const first = await llm.complete([{ role: "user", content: "第一轮" }]);
    const second = await llm.complete([{ role: "user", content: "第二轮" }]);
    return `${first}|${second}`;
  }
}

describe("模型无效 HTTP 400 fail-fast 与真实执行回执", () => {
  it("Responses 四个调用入口及 embeddings 对明确坏模型的 400 都不切备用、不改写错误", async () => {
    const upstream = await startFake((req) => accidentReply(req.model));
    cleanups.push(() => upstream.close());
    const config = {
      defaultProvider: "gw",
      providers: {
        gw: {
          protocol: "openai-responses" as const,
          baseUrl: upstream.url,
          apiKeyEnv: "TEST_ROUTING_KEY",
          models: [{ id: "claude-sonnet-5-5" }, { id: "gpt-6.3-astra" }],
        },
      },
      roles: { smart: ["gw/claude-sonnet-5-5", "gw/gpt-6.3-astra"] },
    };
    const invoke: Record<string, (llm: LLM) => Promise<unknown>> = {
      complete: (llm) => llm.complete([{ role: "user", content: "ping" }]),
      chat: (llm) => llm.chat!([{ role: "user", content: "ping" }]),
      stream: (llm) => llm.stream!([{ role: "user", content: "ping" }], () => {}),
      streamChat: (llm) => llm.streamChat!([{ role: "user", content: "ping" }], {}, () => {}),
    };
    for (const [method, call] of Object.entries(invoke)) {
      const notices: string[] = [];
      const hub = new ModelHub({
        config,
        env: { TEST_ROUTING_KEY: "fake-routing-key" },
        onFallback: (notice) => notices.push(`${notice.fromSpec}->${notice.toSpec}`),
      });
      const view = hub.forRole("smart");
      expect(view.lastAttemptedModel, `${method} 执行前不应有尝试回执`).toBeUndefined();
      const before = upstream.requests.length;
      let caught: unknown;
      try {
        await call(view);
      } catch (err) {
        caught = err;
      }
      expect(caught, `${method} 应抛出 LLMHttpError`).toBeInstanceOf(LLMHttpError);
      const error = caught as LLMHttpError;
      expect(error.status).toBe(400);
      expect(error.providerLabel).toBe("gw/claude-sonnet-5-5");
      expect(error.message).toContain(`模型接口 [gw/claude-sonnet-5-5] 400:`);
      expect(error.message).toContain("模型 claude-sonnet-5-5 不在 Codex 支持列表中");
      expect(error.upstreamMessage).toContain("模型 claude-sonnet-5-5 不在 Codex 支持列表中");
      expect(upstream.requests.slice(before).map((r) => r.model)).toEqual(["claude-sonnet-5-5"]);
      expect(notices).toEqual([]);
      expect(view.lastAttemptedModel).toBe("gw/claude-sonnet-5-5");
      expect(hub.getUsage()).toMatchObject({ totalCalls: 1, totalErrors: 1, totalFallbacks: 0 });
    }

    const embNotices: string[] = [];
    const embedHub = new ModelHub({
      config: {
        defaultProvider: "emb",
        providers: {
          emb: {
            protocol: "openai-completions",
            baseUrl: upstream.url,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "embed-bad" }, { id: "embed-good" }],
          },
        },
        roles: { smart: ["emb/embed-bad"], embedding: ["emb/embed-bad", "emb/embed-good"] },
      },
      env: { TEST_ROUTING_KEY: "fake-routing-key" },
      onFallback: (notice) => embNotices.push(`${notice.fromSpec}->${notice.toSpec}`),
    });
    const beforeEmbed = upstream.requests.length;
    await expect(embedHub.embed(["测试文本"])).rejects.toMatchObject({
      name: "LLMHttpError",
      status: 400,
      providerLabel: "emb/embed-bad",
    });
    expect(upstream.requests.slice(beforeEmbed).map((r) => r.model)).toEqual(["embed-bad"]);
    expect(embNotices).toEqual([]);
    expect(embedHub.getUsage()).toMatchObject({ totalCalls: 1, totalErrors: 1, totalFallbacks: 0 });
  });

  it("真实 HTTP 400 的嵌套字符串与结构化 type 诊断可被提取，扩展名/诊断码仍原样 fail-fast", async () => {
    const cases: { model: string; body: unknown; upstreamMessage: string; upstreamType?: string }[] = [
      { model: "detail-nope", body: { detail: { error: "model_not_found" } }, upstreamMessage: "model_not_found" },
      {
        model: "deeper-old",
        body: { error: { error: "invalid model name: deeper-old" } },
        upstreamMessage: "invalid model name: deeper-old",
      },
      {
        model: "typed-old",
        body: { error: { message: "request rejected", type: "invalid_model_name" } },
        upstreamMessage: "request rejected",
        upstreamType: "invalid_model_name",
      },
    ];
    const upstream = await startFake((req) => ({
      status: 400,
      body: cases.find((item) => item.model === req.model)!.body,
    }));
    cleanups.push(() => upstream.close());
    for (const item of cases) {
      const notices: string[] = [];
      const hub = new ModelHub({
        config: {
          defaultProvider: "gw",
          providers: {
            gw: {
              protocol: "openai-completions",
              baseUrl: upstream.url,
              apiKeyEnv: "TEST_ROUTING_KEY",
              models: [...cases.map((entry) => ({ id: entry.model })), { id: "healthy-other" }],
            },
          },
          roles: { smart: [`gw/${item.model}`, "gw/healthy-other"] },
        },
        env: { TEST_ROUTING_KEY: "fake-routing-key" },
        onFallback: (notice) => notices.push(`${notice.fromSpec}->${notice.toSpec}`),
      });
      const view = hub.forRole("smart");
      const before = upstream.requests.length;
      let caught: unknown;
      try {
        await view.complete([{ role: "user", content: "ping" }]);
      } catch (err) {
        caught = err;
      }
      expect(caught, item.model).toBeInstanceOf(LLMHttpError);
      const error = caught as LLMHttpError;
      expect(error.status).toBe(400);
      expect(error.providerLabel).toBe(`gw/${item.model}`);
      expect(error.message).toBe(`模型接口 [gw/${item.model}] 400: ${JSON.stringify(item.body)}`);
      expect(error.upstreamMessage).toBe(item.upstreamMessage);
      expect(error.upstreamType).toBe(item.upstreamType);
      expect(isInvalidModelRequestError(error), item.model).toBe(true);
      expect(isRetriableModelError(error), item.model).toBe(false);
      expect(upstream.requests.slice(before).map((r) => r.model)).toEqual([item.model]);
      expect(notices).toEqual([]);
      expect(view.lastAttemptedModel).toBe(`gw/${item.model}`);
      expect(hub.getUsage()).toMatchObject({ totalCalls: 1, totalErrors: 1, totalFallbacks: 0 });
    }
  });

  it("事故样式的 reasoning 链：首项 503 与备选网络失败可容灾，但遇到坏模型 400 立即停在真实尝试者", async () => {
    const closedAlt = await loopbackClosedUrl();
    const upstream = await startFake((req) => {
      if (req.model === "gpt-6-astra") {
        return { status: 503, body: { error: { message: "temporarily overloaded" } } };
      }
      if (req.model === "claude-sonnet-5-5") return accidentReply(req.model);
      return completion(req.model, "不应被调用");
    });
    cleanups.push(() => upstream.close());
    const notices: string[] = [];
    const hub = new ModelHub({
      config: {
        defaultProvider: "gw",
        providers: {
          gw: {
            protocol: "openai-responses",
            baseUrl: upstream.url,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "gpt-6-astra" }, { id: "claude-sonnet-5-5" }, { id: "gpt-6.3-astra" }],
          },
          alt: {
            protocol: "openai-responses",
            baseUrl: closedAlt,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "gpt-6-astra" }],
          },
        },
        roles: {
          reasoning: [
            "gw/gpt-6-astra",
            "alt/gpt-6-astra",
            "gw/claude-sonnet-5-5",
            "gw/gpt-6.3-astra",
          ],
        },
      },
      env: { TEST_ROUTING_KEY: "fake-routing-key" },
      onFallback: (notice) => {
        notices.push(`${notice.fromSpec}->${notice.toSpec}`);
        expect(notice.error.length).toBeLessThanOrEqual(100);
      },
    });
    const view = hub.forRole("reasoning");
    let caught: unknown;
    try {
      await view.complete([{ role: "user", content: "帮我规划骑行路线" }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LLMHttpError);
    const error = caught as LLMHttpError;
    expect(error.status).toBe(400);
    expect(error.providerLabel).toBe("gw/claude-sonnet-5-5");
    expect(error.message).toContain("模型 claude-sonnet-5-5 不在 Codex 支持列表中");
    expect(upstream.requests.map((r) => r.model)).toEqual(["gpt-6-astra", "claude-sonnet-5-5"]);
    expect(upstream.requests.map((r) => r.path)).toEqual(["/v1/responses", "/v1/responses"]);
    expect(notices).toEqual(["gw/gpt-6-astra->alt/gpt-6-astra", "alt/gpt-6-astra->gw/claude-sonnet-5-5"]);
    expect(view.lastAttemptedModel).toBe("gw/claude-sonnet-5-5");
    expect(view.modelName).toBe("gw/gpt-6-astra");
    expect(hub.getUsage()).toMatchObject({ totalCalls: 3, totalErrors: 3, totalFallbacks: 2, totalTokens: 0 });
  });

  it("分类只拦截模型标识本身的 400；工具/参数能力不匹配仍可切备选，瞬时状态语义保留", () => {
    const httpError = (status: number, body: unknown) =>
      new LLMHttpError("gw", status, typeof body === "string" ? body : JSON.stringify(body));
    const invalidBodies: unknown[] = [
      { error: { message: "The model `gpt-old` does not exist or you do not have access to it.", type: "invalid_request_error", code: "model_not_found" } },
      { error: { message: "The model 'gpt-old' is not valid", type: "invalid_request_error" } },
      { error: { message: "Unknown model: foo-bar" } },
      { error: { message: "Invalid model name 'foo-bar'." } },
      { error: { message: "Invalid model requested: foo-bar" } },
      { error: { message: "Model Not Exist" } },
      { error: { message: "The model: claude-nope does not exist" } },
      { error: { message: "模型 qwen-old 不存在" } },
      { error: { message: "模型名称 foo 无效，请重新选择" } },
      { type: "error", error: { type: "invalid_request_error", message: "model: claude-nope is not supported" } },
      { error: { type: "invalid_model_name", message: "request rejected" } },
      { error: { message: "Invalid model requested: " + "x".repeat(500), code: "invalid_model" } },
      { detail: { error: { message: "Invalid model name 'nested-old'." } } },
      { detail: { error: "model_not_found" } },
      { detail: { error: "The model `detail-old` does not exist." } },
      { error: "No such model: plain-old" },
      { error: { error: "invalid model name: deeper-old" } },
      "Model Not Exist",
    ];
    for (const body of invalidBodies) {
      const err = httpError(400, body);
      expect(isInvalidModelRequestError(err), JSON.stringify(body).slice(0, 180)).toBe(true);
      expect(isRetriableModelError(err), JSON.stringify(body).slice(0, 180)).toBe(false);
    }
    const truncated = httpError(400, { error: { message: "Invalid model: " + "x".repeat(800), code: "model_not_found" } });
    expect(truncated.message.length).toBeLessThan(340);
    expect(truncated.upstreamMessage!.length).toBeLessThanOrEqual(1200);
    expect(truncated.upstreamCode).toBe("model_not_found");
    expect(isInvalidModelRequestError(truncated)).toBe(true);

    // 都不是“模型标识无效”；是否重试仍由既有瞬时故障策略决定，不能因新分类器而改变。
    const capability400: [unknown, boolean][] = [
      [{ error: { message: "tools are not supported by this model", type: "invalid_request_error" } }, true],
      [{ error: { message: "reasoning_effort is not supported for this model", type: "invalid_request_error" } }, true],
      [{ error: { message: "model tools are not supported" } }, true],
      [{ error: { message: "model tools not supported" } }, true],
      [{ error: { message: "model gpt-4 is not supported for tool calls" } }, true],
      [{ error: { message: "Invalid model output: tool call schema mismatch" } }, false],
      [{ error: { message: "unsupported model feature: json_schema" } }, false],
      [{ error: { message: "unsupported model reasoning format" } }, false],
      [{ error: { message: "model output is not supported for this request" } }, true],
      [{ error: { message: "模型暂时不可用，请稍后再试" } }, true],
      [{ error: { message: "model temporarily unavailable due to capacity" } }, true],
      [{ error: { message: "该模型不支持工具调用" } }, false],
      [{ error: { message: "模型输出无效JSON" } }, false],
    ];
    for (const [body, expectedRetry] of capability400) {
      const err = httpError(400, body);
      expect(isInvalidModelRequestError(err), JSON.stringify(body)).toBe(false);
      expect(isRetriableModelError(err), JSON.stringify(body)).toBe(expectedRetry);
    }
    for (const message of ["该模型不支持思考", "无效的模型参数", "未知的模型类型", "模型 gpt-4 不支持工具调用"]) {
      const err = httpError(400, { error: { message } });
      expect(isInvalidModelRequestError(err), message).toBe(false);
      expect(isRetriableModelError(err), message).toBe(false);
    }
    expect(isRetriableModelError(httpError(503, { error: { message: "model not found" } }))).toBe(true);
    expect(isRetriableModelError(httpError(429, { error: { message: "invalid model" } }))).toBe(true);
    expect(isRetriableModelError(httpError(404, { error: { message: "not found" } }))).toBe(true);
    expect(isRetriableModelError(httpError(408, "timeout"))).toBe(true);
    expect(isRetriableModelError(httpError(409, "conflict"))).toBe(true);
    expect(isRetriableModelError(httpError(400, "capacity exhausted"))).toBe(true);
    expect(isRetriableModelError(httpError(400, { error: { message: "bad request" } }))).toBe(false);
    const controller = new AbortController();
    controller.abort();
    expect(isRetriableModelError(httpError(400, "capacity exhausted"), controller.signal)).toBe(false);
    expect(isRetriableModelError(httpError(503, "overloaded"), controller.signal)).toBe(false);
    expect(isRetriableModelError(new Error("fetch failed"))).toBe(true);
    expect(isRetriableModelError(new Error("socket hang up"))).toBe(true);
    expect(isRetriableModelError(new Error("ordinary validation problem"))).toBe(false);
  });

  it("瞬时 503 成功后 Router、任务事件、/tasks 与 /sync 都记实际接棒模型，用量和备选统计保留", async () => {
    const upstream = await startFake((req) => {
      if (req.model === "flaky-primary") return { status: 503, body: { error: { message: "temporarily overloaded" } } };
      return completion(req.model, "备选模型的实际结论", 18);
    });
    cleanups.push(() => upstream.close());
    const notices: string[] = [];
    const hub = new ModelHub({
      config: {
        defaultProvider: "gw",
        providers: {
          gw: {
            protocol: "openai-completions",
            baseUrl: upstream.url,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "flaky-primary" }, { id: "stable-backup" }],
          },
        },
        roles: { smart: ["gw/flaky-primary", "gw/stable-backup"], reasoning: ["gw/flaky-primary", "gw/stable-backup"] },
      },
      env: { TEST_ROUTING_KEY: "fake-routing-key" },
      onFallback: (notice) => notices.push(`${notice.fromSpec}->${notice.toSpec}`),
    });
    // 用单次调用的 ReActWorker 走真实成功路径；TwoCallWorker 在下方单独验证多轮失败回执。
    const single = new Router({
      llm: hub.forRole("smart"),
      modelHub: hub,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w-react")],
      plannerMode: "off",
    });
    const singleChanges: { status: string; modelUsed?: string }[] = [];
    single.onTaskChange((task) => singleChanges.push({ status: task.status, modelUsed: task.modelUsed }));
    const submitted = single.submit("给出结论", "route-ok", { modelTier: "reasoning" });
    const done = await waitTerminal(single, submitted.id);
    expect(done.status).toBe("done");
    expect(done.result).toBe("备选模型的实际结论");
    expect(done.modelTier).toBe("reasoning");
    expect(done.modelUsed).toBe("gw/stable-backup");
    expect(notices).toEqual(["gw/flaky-primary->gw/stable-backup"]);
    expect(singleChanges.at(-1)).toEqual({ status: "done", modelUsed: "gw/stable-backup" });
    expect(hub.getUsage()).toMatchObject({
      totalCalls: 2,
      totalErrors: 1,
      totalFallbacks: 1,
      totalTokens: 18,
    });

    const server = await startServer({ router: single, port: 0 });
    cleanups.push(() => server.close());
    const tasksResponse = await fetch(`${server.url}/tasks`);
    expect(tasksResponse.status).toBe(200);
    const tasksBody = (await tasksResponse.json()) as { tasks: Array<Record<string, unknown>> };
    expect(tasksBody.tasks.find((t) => t.id === submitted.id)).toMatchObject({
      status: "done",
      result: "备选模型的实际结论",
      modelTier: "reasoning",
      modelUsed: "gw/stable-backup",
    });
    const syncResponse = await fetch(`${server.url}/sync?thread=route-ok`);
    expect(syncResponse.status).toBe(200);
    const syncBody = (await syncResponse.json()) as { tasks: Array<Record<string, unknown>> };
    expect(syncBody.tasks.find((t) => t.id === submitted.id)).toMatchObject({
      status: "done",
      modelUsed: "gw/stable-backup",
    });
  });

  it("Router 失败时停在坏模型并回写真实 modelUsed，系统回调与 API 不再显示链首旧模型", async () => {
    const closedAlt = await loopbackClosedUrl();
    const upstream = await startFake((req) => {
      if (req.model === "gpt-6-astra") {
        return { status: 503, body: { error: { message: "temporarily overloaded" } } };
      }
      if (req.model === "claude-sonnet-5-5") return accidentReply(req.model);
      return completion(req.model, "不应被调用");
    });
    cleanups.push(() => upstream.close());
    const hub = new ModelHub({
      config: {
        defaultProvider: "gw",
        providers: {
          gw: {
            protocol: "openai-responses",
            baseUrl: upstream.url,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "gpt-6-astra" }, { id: "claude-sonnet-5-5" }, { id: "gpt-6.3-astra" }],
          },
          alt: {
            protocol: "openai-responses",
            baseUrl: closedAlt,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "gpt-6-astra" }],
          },
        },
        roles: {
          reasoning: ["gw/gpt-6-astra", "alt/gpt-6-astra", "gw/claude-sonnet-5-5", "gw/gpt-6.3-astra"],
        },
      },
      env: { TEST_ROUTING_KEY: "fake-routing-key" },
    });
    const router = makeRouter(hub, new TwoCallWorker());
    const changes: { status: string; modelUsed?: string }[] = [];
    router.onTaskChange((task) => changes.push({ status: task.status, modelUsed: task.modelUsed }));
    const submitted = router.submit("规划骑行路线", "route-fail", { modelTier: "reasoning" });
    expect(submitted.modelUsed === undefined || submitted.modelUsed === "gw/gpt-6-astra").toBe(true);
    const failed = await waitTerminal(router, submitted.id);
    expect(failed.status).toBe("failed");
    expect(failed.result).toContain("模型接口 [gw/claude-sonnet-5-5] 400:");
    expect(failed.result).toContain("模型 claude-sonnet-5-5 不在 Codex 支持列表中");
    expect(failed.modelTier).toBe("reasoning");
    expect(failed.modelUsed).toBe("gw/claude-sonnet-5-5");
    expect(changes.at(-1)).toEqual({ status: "failed", modelUsed: "gw/claude-sonnet-5-5" });
    expect(upstream.requests.map((r) => r.model)).toEqual(["gpt-6-astra", "claude-sonnet-5-5"]);
    expect(hub.getUsage()).toMatchObject({ totalCalls: 3, totalErrors: 3, totalFallbacks: 2 });

    const server = await startServer({ router, port: 0 });
    cleanups.push(() => server.close());
    const tasksBody = (await (await fetch(`${server.url}/tasks`)).json()) as {
      tasks: Array<Record<string, unknown>>;
    };
    expect(tasksBody.tasks.find((t) => t.id === submitted.id)).toMatchObject({
      status: "failed",
      modelUsed: "gw/claude-sonnet-5-5",
    });
    const syncBody = (await (await fetch(`${server.url}/sync?thread=route-fail`)).json()) as {
      tasks: Array<Record<string, unknown>>;
    };
    expect(syncBody.tasks.find((t) => t.id === submitted.id)).toMatchObject({
      status: "failed",
      modelUsed: "gw/claude-sonnet-5-5",
    });
  });

  it("一个 Worker 多轮调用后以最后一轮实际模型记账：先成功后失败、以及先容灾后成功都不串台", async () => {
    let flakyCalls = 0;
    let backupCalls = 0;
    const upstream = await startFake((req) => {
      if (req.model === "primary") {
        flakyCalls++;
        if (flakyCalls <= 2) return { status: 503, body: { error: { message: "temporarily overloaded" } } };
        return completion(req.model, "第二轮主模型成功", 5);
      }
      if (req.model === "backup") {
        backupCalls++;
        if (backupCalls === 1) return completion(req.model, "第一轮备选成功", 7);
        return { status: 400, body: { error: { message: "Invalid request: 模型 backup 不在支持列表中" } } };
      }
      return completion(req.model, "不应被调用");
    });
    cleanups.push(() => upstream.close());
    const hub = new ModelHub({
      config: {
        defaultProvider: "gw",
        providers: {
          gw: {
            protocol: "openai-completions",
            baseUrl: upstream.url,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "primary" }, { id: "backup" }, { id: "third" }],
          },
        },
        roles: { smart: ["gw/primary", "gw/backup", "gw/third"], reasoning: ["gw/primary", "gw/backup", "gw/third"] },
      },
      env: { TEST_ROUTING_KEY: "fake-routing-key" },
    });
    const router = makeRouter(hub, new TwoCallWorker());
    const submitted = router.submit("两轮推理", "route-multi", { modelTier: "reasoning" });
    const failed = await waitTerminal(router, submitted.id);
    expect(failed.status).toBe("failed");
    expect(failed.modelUsed).toBe("gw/backup");
    expect(failed.result).toContain("模型 backup 不在支持列表中");
    expect(upstream.requests.map((r) => r.model)).toEqual(["primary", "backup", "primary", "backup"]);
    expect(hub.getUsage()).toMatchObject({ totalCalls: 4, totalErrors: 3, totalFallbacks: 2 });
    // 新任务/新视图不受上一个任务共享计量实例与失败状态影响：首轮主模型直接成功。
    const secondHub = new ModelHub({
      config: {
        defaultProvider: "gw",
        providers: {
          gw: {
            protocol: "openai-completions",
            baseUrl: upstream.url,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "primary" }, { id: "backup" }],
          },
        },
        roles: { smart: ["gw/primary", "gw/backup"], reasoning: ["gw/primary", "gw/backup"] },
      },
      env: { TEST_ROUTING_KEY: "fake-routing-key" },
    });
    const fresh = secondHub.forRole("reasoning");
    expect(fresh.lastAttemptedModel).toBeUndefined();
    const answer = await fresh.complete([{ role: "user", content: "独立任务" }]);
    expect(answer).toBe("第二轮主模型成功");
    expect(fresh.lastAttemptedModel).toBe("gw/primary");
    expect(secondHub.forRole("reasoning").lastAttemptedModel).toBeUndefined();
  });

  it("未真实发起调用的本地回退不伪造尝试或清掉已有回执；具体模型解析仍带 smart 兜底", async () => {
    const upstream = await startFake((req) => {
      if (req.model === "primary") return completion(req.model, "主模型实际答复");
      return { status: 503, body: { error: { message: "temporarily overloaded" } } };
    });
    cleanups.push(() => upstream.close());
    const hub = new ModelHub({
      config: {
        defaultProvider: "gw",
        providers: {
          gw: {
            protocol: "openai-completions",
            baseUrl: upstream.url,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "primary" }, { id: "backup" }],
          },
        },
        roles: { smart: ["gw/primary", "gw/backup"] },
      },
      env: { TEST_ROUTING_KEY: "fake-routing-key" },
    });
    const view = hub.forRole("smart");
    expect(await view.complete([{ role: "user", content: "成功一次" }])).toBe("主模型实际答复");
    expect(view.lastAttemptedModel).toBe("gw/primary");
    // 移除后该视图退化为本地 mock，没有真实上游调用，不能清掉已有真实回执或把 mock 当上游模型。
    hub.removeProvider("gw");
    expect(await view.complete([{ role: "user", content: "不再发请求" }])).toContain("模拟模型");
    expect(view.lastAttemptedModel).toBe("gw/primary");
    expect(upstream.requests).toHaveLength(1);
    const fresh = hub.forRole("smart");
    expect(fresh.lastAttemptedModel).toBeUndefined();
    expect(await fresh.complete([{ role: "user", content: "尚未尝试" }])).toContain("模拟模型");
    expect(fresh.lastAttemptedModel).toBeUndefined();
    expect(upstream.requests).toHaveLength(1);

    const secondHub = new ModelHub({
      config: {
        defaultProvider: "gw",
        providers: {
          gw: {
            protocol: "openai-completions",
            baseUrl: upstream.url,
            apiKeyEnv: "TEST_ROUTING_KEY",
            models: [{ id: "primary" }, { id: "backup" }],
          },
        },
        roles: { smart: ["gw/primary", "gw/backup"], reasoning: ["gw/primary"] },
      },
      env: { TEST_ROUTING_KEY: "fake-routing-key" },
    });
    const specific = secondHub.resolve("gw/backup");
    expect(specific.modelName).toBe("gw/backup");
    expect(specific.lastAttemptedModel).toBeUndefined();
    // backup 503 -> smart 其余备选 primary 成功，回执为最后真正成功的 primary。
    expect(await specific.complete([{ role: "user", content: "指定模型" }])).toBe("主模型实际答复");
    expect(specific.modelName).toBe("gw/backup");
    expect(specific.lastAttemptedModel).toBe("gw/primary");
    // 共享缓存实例被其他视图调用，不会把未调用的新视图伪装成已尝试。
    expect(secondHub.forRole("reasoning").lastAttemptedModel).toBeUndefined();
  });
});
