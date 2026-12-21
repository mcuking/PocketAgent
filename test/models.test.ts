import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnthropicMessagesLLM,
  InMemoryLongTerm,
  InMemoryWorking,
  ModelHub,
  OpenAICompletionsLLM,
  OpenAIResponsesLLM,
  ReActWorker,
  Router,
  createEvent,
  startServer,
  type ChatMessage,
} from "../src/index.js";

interface MockUpstream {
  url: string;
  requests: { method: string; path: string; headers: http.IncomingHttpHeaders; body: unknown }[];
  close(): Promise<void>;
}

async function startMockUpstream(
  handler: (
    req: { method: string; path: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> },
    res: http.ServerResponse,
  ) => void,
): Promise<MockUpstream> {
  const requests: MockUpstream["requests"] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      try {
        parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      const entry = {
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: req.headers,
        body: parsed,
      };
      requests.push(entry);
      handler(entry, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("P8 多协议 LLM 适配层", () => {
  it("OpenAICompletionsLLM 支持多模态图片、reasoning_content 思考流与流式工具拼装", async () => {
    const upstream = await startMockUpstream((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const frames = [
        { choices: [{ delta: { reasoning_content: "先看图，" } }] },
        { choices: [{ delta: { reasoning_content: "再调工具" } }] },
        { choices: [{ delta: { content: "收到图片" } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, id: "call_1", function: { name: "read_file", arguments: '{"pa' } }],
              },
            },
          ],
        },
        {
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }],
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
        },
      ];
      for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      void req;
    });
    cleanups.push(() => upstream.close());

    const llm = new OpenAICompletionsLLM({
      baseUrl: upstream.url,
      apiKey: "sk-test",
      model: "deepseek-reasoner",
    });

    const reasoningChunks: string[] = [];
    const textChunks: string[] = [];
    const result = await llm.streamChat(
      [
        {
          role: "user",
          content: "看这张图",
          images: [{ base64: "AAAA", mediaType: "image/jpeg" }],
        },
      ],
      { onReasoningDelta: (d) => reasoningChunks.push(d) },
      (d) => textChunks.push(d),
    );

    expect(reasoningChunks.join("")).toBe("先看图，再调工具");
    expect(textChunks.join("")).toBe("收到图片");
    expect(result.reasoning).toBe("先看图，再调工具");
    expect(result.toolCalls).toEqual([
      { id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } },
    ]);
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 15, totalTokens: 35 });

    const sent = upstream.requests[0].body as { messages: { content: unknown[] }[] };
    expect(Array.isArray(sent.messages[0].content)).toBe(true);
    expect(sent.messages[0].content).toEqual([
      { type: "text", text: "看这张图" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
    ]);
  });

  it("OpenAIResponsesLLM 正确转换 system/tool_calls/tool_output 并解析流式输出", async () => {
    const upstream = await startMockUpstream((req, res) => {
      expect(req.path).toBe("/v1/responses");
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const events = [
        { type: "response.reasoning_text.delta", delta: "思考中" },
        { type: "response.output_text.delta", delta: "最终答复" },
        {
          type: "response.output_item.added",
          output_index: 1,
          item: { type: "function_call", call_id: "fc_9", name: "list_dir", arguments: "" },
        },
        { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"path":"src"}' },
        {
          type: "response.completed",
          response: {
            model: "gpt-6-sol",
            output: [],
            usage: { input_tokens: 42, output_tokens: 18, total_tokens: 60 },
          },
        },
      ];
      for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
    cleanups.push(() => upstream.close());

    const llm = new OpenAIResponsesLLM({
      baseUrl: upstream.url,
      apiKey: "rk-test",
      model: "gpt-6-sol",
      reasoningEffort: "medium",
    });

    const history: ChatMessage[] = [
      { role: "system", content: "你是个人助理" },
      { role: "user", content: "看看目录" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "fc_1", type: "function", function: { name: "list_dir", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "fc_1", content: "src/" },
    ];

    let streamed = "";
    let thought = "";
    const out = await llm.streamChat(
      history,
      {
        tools: [
          {
            type: "function",
            function: { name: "list_dir", description: "列目录", parameters: { type: "object" } },
          },
        ],
        onReasoningDelta: (d) => {
          thought += d;
        },
      },
      (d) => {
        streamed += d;
      },
    );

    expect(streamed).toBe("最终答复");
    expect(thought).toBe("思考中");
    expect(out.toolCalls).toEqual([
      { id: "fc_9", type: "function", function: { name: "list_dir", arguments: '{"path":"src"}' } },
    ]);
    expect(out.usage).toEqual({ inputTokens: 42, outputTokens: 18, totalTokens: 60 });

    const body = upstream.requests[0].body as Record<string, unknown>;
    expect(body.instructions).toBe("你是个人助理");
    expect(body.reasoning).toEqual({ effort: "medium" });
    const input = body.input as Record<string, unknown>[];
    expect(input[1]).toEqual({
      type: "function_call",
      call_id: "fc_1",
      name: "list_dir",
      arguments: "{}",
    });
    expect(input[2]).toEqual({
      type: "function_call_output",
      call_id: "fc_1",
      output: "src/",
    });
  });

  it("AnthropicMessagesLLM 自动合并连续 tool_result 消息并支持流式 thinking + tool_use", async () => {
    const upstream = await startMockUpstream((req, res) => {
      expect(req.path).toBe("/v1/messages");
      expect(req.headers["x-api-key"]).toBe("ak-test");
      expect(req.headers["anthropic-version"]).toBe("2023-06-01");
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const events = [
        { type: "message_start", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 50, output_tokens: 2 } } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "核对两份结果" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "两份文件都存在" } },
        {
          type: "content_block_start",
          index: 2,
          content_block: { type: "tool_use", id: "toolu_2", name: "read_file", input: {} },
        },
        {
          type: "content_block_delta",
          index: 2,
          delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' },
        },
        { type: "message_delta", usage: { output_tokens: 25 } },
      ];
      for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
    cleanups.push(() => upstream.close());

    // baseUrl 故意不带 /v1，验证自动补齐
    const baseWithoutV1 = upstream.url.replace(/\/v1$/, "");
    const llm = new AnthropicMessagesLLM({
      baseUrl: baseWithoutV1,
      apiKey: "ak-test",
      model: "claude-sonnet-5-5",
    });

    const out = await llm.streamChat(
      [
        { role: "system", content: "简洁回答" },
        { role: "user", content: "检查 a 和 b" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "t1", type: "function", function: { name: "read_file", arguments: '{"path":"a"}' } },
            { id: "t2", type: "function", function: { name: "read_file", arguments: '{"path":"b"}' } },
          ],
        },
        { role: "tool", tool_call_id: "t1", content: "A 内容" },
        { role: "tool", tool_call_id: "t2", content: "B 内容" },
      ],
      {},
      () => {},
    );

    expect(out.content).toBe("两份文件都存在");
    expect(out.reasoning).toBe("核对两份结果");
    expect(out.toolCalls).toEqual([
      { id: "toolu_2", type: "function", function: { name: "read_file", arguments: '{"path":"README.md"}' } },
    ]);
    expect(out.usage).toEqual({ inputTokens: 50, outputTokens: 25, totalTokens: 75 });

    const body = upstream.requests[0].body as {
      system: string;
      messages: { role: string; content: unknown[] }[];
    };
    expect(body.system).toBe("简洁回答");
    // 两条连续的 role=tool 必须被合并进同一个 role=user 消息里
    expect(body.messages).toHaveLength(3);
    expect(body.messages[2].role).toBe("user");
    expect(body.messages[2].content).toHaveLength(2);
  });
});

describe("P8 ModelHub 分层路由、容灾降级与 Router/Server 集成", () => {
  it("主模型 503 时自动降级到备选模型，并准确记录用量与降级次数", async () => {
    const upstream = await startMockUpstream((req, res) => {
      const model = String(req.body.model ?? "");
      if (model === "flaky-primary") {
        res.writeHead(503, { "content-type": "text/plain" });
        res.end("upstream overloaded");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model,
          choices: [{ message: { content: `由 ${model} 兜底完成` } }],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        }),
      );
    });
    cleanups.push(() => upstream.close());

    const fallbacks: string[] = [];
    const hub = new ModelHub({
      env: { TEST_GW_KEY: "gw-secret" },
      onFallback: (n) => fallbacks.push(`${n.fromSpec}->${n.toSpec}`),
      config: {
        defaultProvider: "gw",
        providers: {
          gw: {
            protocol: "openai-completions",
            baseUrl: upstream.url,
            apiKeyEnv: "TEST_GW_KEY",
            models: [{ id: "flaky-primary" }, { id: "stable-backup" }],
          },
        },
        roles: {
          smart: ["gw/flaky-primary", "gw/stable-backup"],
        },
      },
    });

    const answer = await hub.forRole("smart").complete([{ role: "user", content: "你好" }]);
    expect(answer).toBe("由 stable-backup 兜底完成");
    expect(fallbacks).toEqual(["gw/flaky-primary->gw/stable-backup"]);

    const usage = hub.getUsage();
    expect(usage.totalCalls).toBe(2);
    expect(usage.totalErrors).toBe(1);
    expect(usage.totalFallbacks).toBe(1);
    expect(usage.totalTokens).toBe(18);
  });

  it("Router 常驻调度走 fast 槽位，dispatch_worker 按 modelTier 派给对应槽位模型", async () => {
    let routerDispatched = false;
    const upstream = await startMockUpstream((req, res) => {
      const model = String(req.body.model ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      if (model === "fast-router") {
        if (!routerDispatched) {
          routerDispatched = true;
          res.end(
            JSON.stringify({
              model,
              choices: [
                {
                  message: {
                    content: "好，我让推理模型深度分析。",
                    tool_calls: [
                      {
                        id: "call_d1",
                        type: "function",
                        function: {
                          name: "dispatch_worker",
                          arguments: JSON.stringify({
                            goal: "推演架构演进方案",
                            threadId: "arch",
                            modelTier: "reasoning",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            model,
            choices: [{ message: { content: "方案已由推理模型产出。" } }],
            usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
          }),
        );
        return;
      }

      // Worker 执行
      res.end(
        JSON.stringify({
          model,
          choices: [{ message: { content: `[${model}] 三步演进结论` } }],
          usage: { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 },
        }),
      );
    });
    cleanups.push(() => upstream.close());

    const hub = new ModelHub({
      config: {
        defaultProvider: "hub",
        providers: {
          hub: {
            protocol: "openai-completions",
            baseUrl: upstream.url,
            apiKey: "k",
            models: [{ id: "fast-router" }, { id: "smart-worker" }, { id: "deep-thinker" }],
          },
        },
        roles: {
          fast: "hub/fast-router",
          smart: "hub/smart-worker",
          reasoning: "hub/deep-thinker",
        },
      },
    });

    const replies: string[] = [];
    const router = new Router({
      llm: hub.forRole("smart"),
      modelHub: hub,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
      onReply: (text) => replies.push(text),
    });

    router.post(createEvent("user", "帮我深度推演一下个人助理架构", { threadId: "arch" }));

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const done = router.listTasks().find((t) => t.status === "done");
      if (done && !router.isBusy()) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    const task = router.listTasks()[0];
    expect(task).toBeDefined();
    expect(task.modelTier).toBe("reasoning");
    expect(task.modelUsed).toBe("hub/deep-thinker");
    expect(task.result).toBe("[deep-thinker] 三步演进结论");
    expect(replies.some((r) => r.includes("方案已由推理模型产出"))).toBe(true);
  });

  it("HTTP Server 暴露 GET /models、POST /model 与 GET /usage 并支持远端模型目录发现", async () => {
    const upstream = await startMockUpstream((req, res) => {
      if (req.path === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "qwen-turbo", display_name: "Qwen Turbo", max_input_tokens: 128000 },
              { id: "claude-sonnet", display_name: "Claude Sonnet", max_input_tokens: 200000 },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
    });
    cleanups.push(() => upstream.close());

    const hub = new ModelHub({
      config: {
        defaultProvider: "anygw",
        providers: {
          anygw: {
            protocol: "openai-completions",
            baseUrl: upstream.url,
            apiKey: "k",
            models: [{ id: "qwen-turbo" }],
          },
        },
        roles: { smart: "anygw/qwen-turbo" },
      },
    });

    const router = new Router({
      llm: hub.forRole("smart"),
      modelHub: hub,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
    });

    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    const modelsRes = await fetch(`${srv.url}/models?refresh=1`);
    const modelsJson = (await modelsRes.json()) as {
      roles: Record<string, string[]>;
      models: { spec: string; source: string }[];
    };
    expect(modelsJson.roles.smart).toEqual(["anygw/qwen-turbo"]);
    expect(modelsJson.models.map((m) => m.spec)).toContain("anygw/claude-sonnet");

    const switchRes = await fetch(`${srv.url}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "smart", model: "anygw/claude-sonnet" }),
    });
    expect(switchRes.status).toBe(200);
    expect(hub.getRoles().smart).toEqual(["anygw/claude-sonnet"]);

    const threadBindRes = await fetch(`${srv.url}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ thread: "life", model: "reasoning" }),
    });
    expect(threadBindRes.status).toBe(200);
    expect(router.getThreadModel("life")).toBe("reasoning");

    const usageRes = await fetch(`${srv.url}/usage`);
    expect(usageRes.status).toBe(200);
  });
});
