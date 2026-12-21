import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ApprovalBroker,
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
});
