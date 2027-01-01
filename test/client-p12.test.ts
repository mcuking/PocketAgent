import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ApprovalBroker,
  FileSessionStore,
  InMemoryLongTerm,
  InMemoryWorking,
  ModelHub,
  PermissionManager,
  ReActWorker,
  Router,
  ToolRegistry,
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

describe("P12 异步远程审批（ApprovalBroker）与双端共享 Client API", () => {
  it("Worker 触发 ask 级写文件工具时挂起等待，远端客户端 POST /approvals/:id 放行后继续执行完毕", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-p12-appr-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const approvals = new ApprovalBroker({ timeoutMs: 10_000 });
    cleanups.push(() => approvals.closeAll());

    const permissions = new PermissionManager(
      { write_file: "ask", read_file: "allow" },
      (req) => approvals.request(req),
    );
    const registry = new ToolRegistry();
    const toolContext = { workspace: tmp, commandTimeoutMs: 5000 };

    let step = 0;
    const workerLlm: LLM = {
      async complete() {
        return "done";
      },
      async chat(_messages: ChatMessage[]) {
        step++;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_w1",
                type: "function" as const,
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({ path: "approved.txt", content: "remote-ok" }),
                },
              },
            ],
          };
        }
        return { content: "文件已获批写入。", toolCalls: [] };
      },
    };

    const router = new Router({
      llm: workerLlm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "program",
      agentDefaults: { registry, permissions, toolContext, maxSteps: 5 },
    });

    const srv = await startServer({
      router,
      port: 0,
      approvals,
      runOptions: { registry, permissions, toolContext, maxSteps: 5 },
    });
    cleanups.push(() => srv.close());

    // 1. 桌面端/移动端外壳首页可正常加载
    const homeRes = await fetch(`${srv.url}/`);
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toContain("PocketAgent");

    // 2. 投递一个需要写文件的任务，Worker 将卡在 ApprovalBroker.request()
    const ingestRes = await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "写入 approved.txt", thread: "remote" }),
    });
    expect(ingestRes.status).toBe(202);

    // 等待审批单出现
    let ticketId = "";
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const apprRes = await fetch(`${srv.url}/approvals`);
      const apprJson = (await apprRes.json()) as { pending: { id: string; tool: string }[] };
      if (apprJson.pending.length > 0) {
        expect(apprJson.pending[0].tool).toBe("write_file");
        ticketId = apprJson.pending[0].id;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(ticketId).toMatch(/^apr_/);
    // 放行前文件尚未落盘
    expect(fs.existsSync(path.join(tmp, "approved.txt"))).toBe(false);

    // 3. 模拟用户在手机端或 macOS 端点击「本次允许」
    const decideRes = await fetch(`${srv.url}/approvals/${ticketId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "allow" }),
    });
    expect(decideRes.status).toBe(200);

    // 等待 Worker 跑完落盘
    const finishDeadline = Date.now() + 3000;
    while (Date.now() < finishDeadline) {
      if (fs.existsSync(path.join(tmp, "approved.txt"))) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fs.readFileSync(path.join(tmp, "approved.txt"), "utf8")).toBe("remote-ok");

    // 4. 会话记录接口可拉取完整消息对
    const sessRes = await fetch(`${srv.url}/sessions/remote`);
    const sessJson = (await sessRes.json()) as { messages: ChatMessage[] };
    expect(sessJson.messages.some((m) => m.content?.includes("文件已获批写入"))).toBe(true);
  });

  it("Worker 执行多步工具调用期间，GET /sync 暴露运行中任务的 recentSteps 轻量轨迹", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-sync-steps-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));
    fs.writeFileSync(path.join(tmp, "a.txt"), "alpha", "utf8");
    fs.writeFileSync(path.join(tmp, "b.txt"), "beta", "utf8");

    const registry = new ToolRegistry();
    const permissions = new PermissionManager({ read_file: "allow" });
    const toolContext = { workspace: tmp, commandTimeoutMs: 5000 };

    // 第二次模型调用挂在闸门后：制造「第一步 read_file 已完成、任务仍在跑」的窗口
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((r) => (releaseSecond = r));
    let chatCalls = 0;
    let secondCallStarted = false;
    const workerLlm: LLM = {
      async complete() {
        return "done";
      },
      async chat() {
        chatCalls++;
        if (chatCalls === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_r1",
                type: "function" as const,
                function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) },
              },
            ],
          };
        }
        if (chatCalls === 2) {
          secondCallStarted = true;
          await secondGate;
          return {
            content: "",
            toolCalls: [
              {
                id: "call_r2",
                type: "function" as const,
                function: { name: "read_file", arguments: JSON.stringify({ path: "b.txt" }) },
              },
            ],
          };
        }
        return { content: "两个文件都读完了。", toolCalls: [] };
      },
    };

    const router = new Router({
      llm: workerLlm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "program",
      agentDefaults: { registry, permissions, toolContext, maxSteps: 6 },
    });
    const srv = await startServer({
      router,
      port: 0,
      runOptions: { registry, permissions, toolContext, maxSteps: 6 },
    });
    cleanups.push(() => srv.close());

    const ingestRes = await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "依次读取 a.txt 和 b.txt", thread: "trace-ui" }),
    });
    expect(ingestRes.status).toBe(202);

    // 等第一步 read_file 完成、第二次模型调用被闸门挡住
    const startedDeadline = Date.now() + 3000;
    while (!secondCallStarted && Date.now() < startedDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(secondCallStarted).toBe(true);

    // 运行中的任务必须带 recentSteps：最近一步 read_file 的工具摘要可见
    const mid = (await (await fetch(`${srv.url}/sync?thread=trace-ui`)).json()) as {
      tasks: {
        id: string;
        status: string;
        recentSteps?: {
          at: number;
          kind: string;
          name: string;
          summary: string;
          failed?: boolean;
          output?: string;
        }[];
      }[];
    };
    expect(mid.tasks).toHaveLength(1);
    expect(mid.tasks[0].status).toBe("running");
    expect(Array.isArray(mid.tasks[0].recentSteps)).toBe(true);
    const step = mid.tasks[0].recentSteps!.at(-1)!;
    expect(step.kind).toBe("tool");
    expect(step.name).toBe("read_file");
    expect(step.summary).toContain("a.txt");
    expect(step.failed).toBeUndefined();
    // 轻量轨迹严禁携带 output 原文，防止 450ms 轮询传输大量文本
    expect("output" in step).toBe(false);

    // 放行第二步并等任务完成：已完成任务不再带 recentSteps，保持 /sync 载荷精简
    releaseSecond();
    const until = Date.now() + 3000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 15));

    const after = (await (await fetch(`${srv.url}/sync?thread=trace-ui`)).json()) as {
      tasks: { status: string; recentSteps?: unknown }[];
    };
    expect(after.tasks[0].status).toBe("done");
    expect(after.tasks[0].recentSteps).toBeUndefined();
  });

  it("客户端上传多模态图片时自动路由至 vision 视觉模型槽位", async () => {
    let visionCalled = false;
    const visionLlm: LLM = {
      modelName: "vision-pro",
      async complete() {
        return "ok";
      },
      async chat(messages) {
        visionCalled = true;
        const last = messages[messages.length - 1];
        expect(last.images?.[0]?.base64).toBe("iVBORw0KGgo=");
        return { content: "这是一张午餐小票，金额 45 元。", toolCalls: [] };
      },
    };
    const textOnlyLlm: LLM = {
      modelName: "fast-text",
      async complete() {
        return "text";
      },
      async chat() {
        return { content: "纯文本模型", toolCalls: [] };
      },
    };

    // 用自定义假 ModelHub 验证 RouterSession 的视觉路由切换
    const fakeHub = {
      forRole(role: string) {
        return role === "vision" ? visionLlm : textOnlyLlm;
      },
      resolve() {
        return textOnlyLlm;
      },
    } as unknown as ModelHub;

    const router = new Router({
      llm: textOnlyLlm,
      modelHub: fakeHub,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
    });

    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    const res = await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: "帮我看看这张小票多少钱",
        thread: "receipt",
        images: [{ base64: "iVBORw0KGgo=", mediaType: "image/png" }],
      }),
    });
    expect(res.status).toBe(202);

    const until = Date.now() + 3000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(visionCalled).toBe(true);
  });

  it("直接对话回复结束后 /sync 的 busy 立即归零，绝不残留正在思考 loading", async () => {
    let releaseModel!: () => void;
    const gate = new Promise<void>((r) => {
      releaseModel = r;
    });

    const slowDirectLlm: LLM = {
      async complete() {
        return "ok";
      },
      async chat() {
        await gate;
        return { content: "你好！我是你的个人助理。", toolCalls: [] };
      },
    };

    const router = new Router({
      llm: slowDirectLlm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "打个招呼", thread: "direct-ui" }),
    });

    // 模型推理期间 busy 必须为 true
    const mid = (await (await fetch(`${srv.url}/sync?thread=direct-ui`)).json()) as {
      busy: boolean;
      thinkingDetail: string | null;
    };
    expect(mid.busy).toBe(true);
    expect(mid.thinkingDetail).toContain("思考");

    // 放行模型完成回复后，busy 必须立刻变为 false，thinkingDetail 清空为 null
    releaseModel();
    const until = Date.now() + 3000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 15));

    const after = (await (await fetch(`${srv.url}/sync?thread=direct-ui`)).json()) as {
      busy: boolean;
      thinkingDetail: string | null;
      messages: ChatMessage[];
    };
    expect(after.busy).toBe(false);
    expect(after.thinkingDetail).toBeNull();
    expect(after.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(after.messages[1].content).toBe("你好！我是你的个人助理。");
  });

  it("派发独立子会话 Worker 时：执行中保持原会话 busy=true，完成后结果回到原会话并归零 busy", async () => {
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((r) => {
      releaseWorker = r;
    });

    let routerStep = 0;
    const llm: LLM = {
      async complete() {
        await workerGate;
        return "找到 12 个文件";
      },
      async chat(messages) {
        routerStep++;
        const last = messages[messages.length - 1]?.content ?? "";
        if (last.includes("来源=callback")) {
          return { content: "统计完毕：一共 12 个文件。", toolCalls: [] };
        }
        if (routerStep === 1) {
          return {
            content: "稍等，我派后台去数一下。",
            toolCalls: [
              {
                id: "d1",
                type: "function" as const,
                function: {
                  name: "dispatch_worker",
                  arguments: JSON.stringify({ goal: "数文件", threadId: "isolated_worker_thread" }),
                },
              },
            ],
          };
        }
        return { content: "", toolCalls: [] };
      },
    };

    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "帮我数数文件", thread: "main-chat" }),
    });

    // 等第一轮调度派出 Worker，此时 Worker 挂在 workerGate 上
    await new Promise((r) => setTimeout(r, 80));
    const duringWorker = (await (await fetch(`${srv.url}/sync?thread=main-chat`)).json()) as {
      busy: boolean;
      tasks: { originThreadId?: string; status: string }[];
    };
    expect(duringWorker.busy).toBe(true);
    expect(duringWorker.tasks[0]?.originThreadId).toBe("main-chat");

    // 放行 Worker 结束并完成回调汇报
    releaseWorker();
    const until = Date.now() + 3000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 15));

    const finalSync = (await (await fetch(`${srv.url}/sync?thread=main-chat`)).json()) as {
      busy: boolean;
      thinkingDetail: string | null;
      messages: ChatMessage[];
    };
    expect(finalSync.busy).toBe(false);
    expect(finalSync.thinkingDetail).toBeNull();
    // 最终结论必须准确回到用户所在的 main-chat，而不是遗失在 isolated_worker_thread
    expect(finalSync.messages.at(-1)?.content).toBe("统计完毕：一共 12 个文件。");
  });

  it("手机端切换会话模型后：桌面端通过 /sync 实时感知、磁盘持久化生效、且直接对话真正命中新模型", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-thmodel-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const modelFile = path.join(tmpDir, "thread-models.json");

    const calledModels: string[] = [];
    const fastLlm: LLM = {
      modelName: "fast-default",
      async complete() {
        return "fast";
      },
      async chat() {
        calledModels.push("fast-default");
        return { content: "我是默认快模型", toolCalls: [] };
      },
    };
    const proLlm: LLM = {
      modelName: "pro-reasoning",
      async complete() {
        return "pro";
      },
      async chat() {
        calledModels.push("pro-reasoning");
        return { content: "我是切换后的深度推理模型", toolCalls: [] };
      },
    };
    const fakeHub = {
      forRole() {
        return fastLlm;
      },
      resolve(spec?: string) {
        return spec === "mock/pro-reasoning" ? proLlm : fastLlm;
      },
    } as unknown as ModelHub;

    const router = new Router({
      llm: fastLlm,
      modelHub: fakeHub,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      threadModelsFile: modelFile,
      mode: "llm",
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    // 1. 手机端切换 default 会话模型
    const switchRes = await fetch(`${srv.url}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ thread: "default", model: "mock/pro-reasoning" }),
    });
    expect(switchRes.status).toBe(200);

    // 2. 桌面端轮询 /sync 立刻拿到最新 threadModels
    const syncData = (await (await fetch(`${srv.url}/sync?thread=default`)).json()) as {
      threadModels: Record<string, string>;
    };
    expect(syncData.threadModels.default).toBe("mock/pro-reasoning");

    // 3. 在 default 会话发一条简单消息，验证直接回复真正调用了 pro-reasoning 而非 fast-default
    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "你是谁", thread: "default" }),
    });
    const until = Date.now() + 3000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 15));
    expect(calledModels).toEqual(["pro-reasoning"]);

    // 4. 模拟服务重启，新 Router 实例自动从磁盘恢复会话模型绑定
    const restarted = new Router({
      llm: fastLlm,
      modelHub: fakeHub,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      threadModelsFile: modelFile,
      mode: "llm",
    });
    expect(restarted.getThreadModel("default")).toBe("mock/pro-reasoning");
  });

  it("在非 default 会话（如 topic-911）触发 Router 本地 run_shell 时，回调结论严格回到 topic-911，绝不串进 default", async () => {
    const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pa-shell-thread-")));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    let step = 0;
    const llm: LLM = {
      async complete() {
        return "";
      },
      async chat(messages) {
        step++;
        const last = messages.at(-1)?.content ?? "";
        if (last.includes("来源=callback") && last.includes("42M_IN_TOPIC_911")) {
          return { content: "统计结果：占用 42M。", toolCalls: [] };
        }
        if (step === 1) {
          return {
            content: "稍等，我跑命令看一眼。",
            toolCalls: [
              {
                id: "sh_1",
                type: "function" as const,
                function: {
                  name: "run_shell",
                  arguments: JSON.stringify({ command: "echo 42M_IN_TOPIC_911" }),
                },
              },
            ],
          };
        }
        return { content: "", toolCalls: [] };
      },
    };

    const perms = new PermissionManager({ run_shell: "allow" });
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
      agentDefaults: {
        registry: new ToolRegistry(),
        permissions: perms,
        toolContext: { workspace: tmpDir, commandTimeoutMs: 5000 },
      },
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "看下目录大小", thread: "topic-911" }),
    });

    const until = Date.now() + 4000;
    while (
      (router.isBusy() || router.isThreadBusy("topic-911")) &&
      Date.now() < until
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }

    const topicSync = (await (await fetch(`${srv.url}/sync?thread=topic-911`)).json()) as {
      busy: boolean;
      messages: ChatMessage[];
    };
    const defaultSync = (await (await fetch(`${srv.url}/sync?thread=default`)).json()) as {
      messages: ChatMessage[];
    };

    expect(topicSync.busy).toBe(false);
    expect(topicSync.messages.some((m) => m.content.includes("统计结果：占用 42M。"))).toBe(true);
    // 严禁把 topic-911 的回答串到 default 会话里！
    expect(defaultSync.messages).toHaveLength(0);
  });

  it("两个不同会话同时积压消息时按会话分组处理，回复互不串台", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    let callIdx = 0;
    const llm: LLM = {
      async complete() {
        return "";
      },
      async chat(messages) {
        callIdx++;
        if (callIdx === 1) await firstGate;
        const last = messages.at(-1)?.content ?? "";
        if (last.includes("会话=topic-a")) return { content: "回答给 A", toolCalls: [] };
        if (last.includes("会话=topic-b")) return { content: "回答给 B", toolCalls: [] };
        return { content: "初始回答", toolCalls: [] };
      },
    };

    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "热身", thread: "default" }),
    });
    await new Promise((r) => setTimeout(r, 20));

    // 在第一轮未结束时同时往 topic-a 与 topic-b 投递
    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "问题 A", thread: "topic-a" }),
    });
    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "问题 B", thread: "topic-b" }),
    });

    releaseFirst();
    const until = Date.now() + 3000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 15));

    expect(router.getConversation("topic-a").at(-1)?.content).toBe("回答给 A");
    expect(router.getConversation("topic-b").at(-1)?.content).toBe("回答给 B");
  });

  it("支持会话归档、恢复、跨重启持久化，且在新发消息时自动取消归档", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-archive-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const archiveFile = path.join(tmpDir, "archived-sessions.json");

    const llm: LLM = {
      async complete() {
        return "ok";
      },
      async chat() {
        return { content: "收到新消息", toolCalls: [] };
      },
    };
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      archivedSessionsFile: archiveFile,
      mode: "llm",
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    // default 主会话不允许归档
    const forbid = await fetch(`${srv.url}/sessions/default/archive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: true }),
    });
    expect(forbid.status).toBe(400);

    // 归档 topic-911
    const archRes = await fetch(`${srv.url}/sessions/topic-911/archive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: true }),
    });
    expect(archRes.status).toBe(200);
    expect(router.isSessionArchived("topic-911")).toBe(true);

    const sync1 = (await (await fetch(`${srv.url}/sync?thread=default`)).json()) as {
      archivedThreads: string[];
    };
    expect(sync1.archivedThreads).toContain("topic-911");

    // 重启后归档状态仍在
    const restarted = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      archivedSessionsFile: archiveFile,
      mode: "llm",
    });
    expect(restarted.isSessionArchived("topic-911")).toBe(true);

    // 在已归档会话里重新发消息时自动恢复为活跃
    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "继续聊这个话题", thread: "topic-911" }),
    });
    expect(router.isSessionArchived("topic-911")).toBe(false);
  });

  it("P13：双端实时增量流式吐字与 reasoning 深度思考过程流转、归零及落盘", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-stream-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const sessions = new FileSessionStore(path.join(tmpDir, "sessions"));

    let releaseStream!: () => void;
    const streamGate = new Promise<void>((r) => {
      releaseStream = r;
    });

    const streamingLlm: LLM = {
      async complete() {
        return "ok";
      },
      async streamChat(_messages, opts, onDelta) {
        opts.onReasoningDelta?.("第一步：分析需求；");
        opts.onReasoningDelta?.("第二步：核对边界。");
        onDelta("这是前半句，");
        await streamGate;
        onDelta("这是后半句！");
        return {
          content: "这是前半句，这是后半句！",
          reasoning: "第一步：分析需求；第二步：核对边界。",
          toolCalls: [],
        };
      },
    };

    const router = new Router({
      llm: streamingLlm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      sessions,
      mode: "llm",
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "流式推演一下", thread: "stream-room" }),
    });

    // 等待吐出前半句并挂在 streamGate
    await new Promise((r) => setTimeout(r, 60));
    const midSync = (await (await fetch(`${srv.url}/sync?thread=stream-room`)).json()) as {
      busy: boolean;
      streaming: { content: string; reasoning: string } | null;
    };
    expect(midSync.busy).toBe(true);
    expect(midSync.streaming?.reasoning).toContain("第一步：分析需求");
    expect(midSync.streaming?.content).toBe("这是前半句，");

    // 放行流式收尾
    releaseStream();
    const until = Date.now() + 3000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 15));

    const endSync = (await (await fetch(`${srv.url}/sync?thread=stream-room`)).json()) as {
      busy: boolean;
      streaming: unknown;
      messages: ChatMessage[];
    };
    expect(endSync.busy).toBe(false);
    expect(endSync.streaming).toBeNull();
    expect(endSync.messages.at(-1)?.content).toBe("这是前半句，这是后半句！");
    expect(endSync.messages.at(-1)?.reasoning).toBe("第一步：分析需求；第二步：核对边界。");

    // 验证落盘后重新加载仍保留 reasoning 思考过程
    const diskMsgs = sessions.load("ui__stream-room");
    expect(diskMsgs.at(-1)?.reasoning).toBe("第一步：分析需求；第二步：核对边界。");
  });

  it("P13：支持会话重命名（迁移消息/绑定模型/归档态）与彻底物理删除", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-rename-del-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const sessions = new FileSessionStore(path.join(tmpDir, "sessions"));

    const llm: LLM = {
      async complete() {
        return "ok";
      },
      async chat() {
        return { content: "回答内容", toolCalls: [] };
      },
    };
    const router = new Router({
      llm,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      sessions,
      threadModelsFile: path.join(tmpDir, "thread-models.json"),
      archivedSessionsFile: path.join(tmpDir, "archived.json"),
      mode: "llm",
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    await fetch(`${srv.url}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "记一件事", thread: "old-name" }),
    });
    const until = Date.now() + 2000;
    while (router.isBusy() && Date.now() < until) await new Promise((r) => setTimeout(r, 15));

    router.setThreadModel("old-name", "reasoning");
    router.setSessionArchived("old-name", true);

    // 1. 重命名 old-name -> new-name
    const renRes = await fetch(`${srv.url}/sessions/old-name/rename`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ newThreadId: "new-name" }),
    });
    expect(renRes.status).toBe(200);
    expect(router.getConversation("new-name")).toHaveLength(2);
    expect(router.getThreadModel("new-name")).toBe("reasoning");
    expect(router.isSessionArchived("new-name")).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, "sessions", "ui__old-name.json"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, "sessions", "ui__new-name.json"))).toBe(true);

    // 2. 彻底删除 new-name（且校验 default 不可删）
    const forbidDel = await fetch(`${srv.url}/sessions/default`, { method: "DELETE" });
    expect(forbidDel.status).toBe(400);

    const delRes = await fetch(`${srv.url}/sessions/new-name`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(fs.existsSync(path.join(tmpDir, "sessions", "ui__new-name.json"))).toBe(false);
    expect(router.getThreadModel("new-name")).toBeUndefined();
    expect(router.isSessionArchived("new-name")).toBe(false);
  });

  it("P14：可视化配置提供商与 API Key：密钥写入 0600 .env、config.json 零明文、接口脱敏回显且立即热生效", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-providers-"));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const isolatedEnv: NodeJS.ProcessEnv = {};
    const hub = new ModelHub({ env: isolatedEnv });
    const router = new Router({
      llm: hub.forRole("smart"),
      modelHub: hub,
      longTerm: new InMemoryLongTerm(),
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
    });
    const srv = await startServer({ router, port: 0, stateDir: tmpDir });
    cleanups.push(() => srv.close());

    // 1. 新增个人 DeepSeek 提供商与 API Key
    const saveRes = await fetch(`${srv.url}/providers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "deepseek",
        protocol: "openai-completions",
        baseUrl: "https://api.deepseek.com/v1",
        apiKeyEnv: "DEEPSEEK_API_KEY",
        apiKey: "sk-personal-secret-8899",
        models: ["deepseek-chat", "deepseek-reasoner"],
        setDefault: true,
        applyToRoles: true,
      }),
    });
    expect(saveRes.status).toBe(200);

    // 2. GET /providers 只回显掩码，绝不暴露完整密钥
    const listData = (await (await fetch(`${srv.url}/providers`)).json()) as {
      defaultProvider: string;
      providers: { name: string; hasKey: boolean; maskedKey: string; apiKeyEnv: string }[];
      roles: Record<string, string[]>;
    };
    expect(listData.defaultProvider).toBe("deepseek");
    expect(listData.providers[0].hasKey).toBe(true);
    expect(listData.providers[0].maskedKey).toBe("sk-••••8899");
    expect(listData.providers[0].maskedKey).not.toContain("personal-secret");
    expect(listData.roles.smart).toEqual(["deepseek/deepseek-chat"]);
    expect(listData.roles.reasoning).toEqual(["deepseek/deepseek-reasoner"]);

    // 3. 核验磁盘：config.json 零明文密钥，密钥仅存于 .env
    const cfgText = fs.readFileSync(path.join(tmpDir, "config.json"), "utf8");
    expect(cfgText).not.toContain("sk-personal-secret-8899");
    expect(cfgText).toContain("DEEPSEEK_API_KEY");

    const envText = fs.readFileSync(path.join(tmpDir, ".env"), "utf8");
    expect(envText).toContain("DEEPSEEK_API_KEY=sk-personal-secret-8899");

    // 4. 删除提供商
    const delRes = await fetch(`${srv.url}/providers/deepseek`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(hub.listProviders()).toHaveLength(0);
  });
});
