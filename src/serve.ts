/**
 * `pocketagent serve` —— 把同一套内核暴露成 HTTP 入口
 *
 * 与终端模式共用 Router/Worker/记忆/权限，不另开一套逻辑。
 * 区别只有两点：
 *  - 没有终端可以弹审批，所以默认权限收紧为「全部 ask」→ 落到 deny 一侧；
 *    需要无人值守时在 config.json 里显式改，保持「默认可控」。
 *  - 任务不阻塞 HTTP 响应，客户端用 /events 或轮询 /tasks 拿结果。
 */

import path from "node:path";
import readline from "node:readline";
import {
  Router,
  ReActWorker,
  DeepSeekLLM,
  FileLongTerm,
  FileSessionStore,
  FileTaskStore,
  StateTaskStore,
  openBackend,
  InMemoryWorking,
  ScopedMemory,
  PermissionManager,
  ToolRegistry,
  ensureStateDir,
  loadConfig,
  type ChatMessage,
  type LLM,
} from "./index.js";
import { startServer } from "./server.js";

class FallbackLLM implements LLM {
  async complete(messages: ChatMessage[]): Promise<string> {
    const q = messages[messages.length - 1]?.content ?? "";
    return `（模拟模型）收到：「${q}」。配置 DEEPSEEK_API_KEY 后才有真实回答。`;
  }
}

function pickLLM(): { llm: LLM; label: string } {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return { llm: new FallbackLLM(), label: "模拟模型（未配置 DEEPSEEK_API_KEY）" };
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";
  return {
    llm: new DeepSeekLLM({ apiKey, baseUrl: process.env.DEEPSEEK_BASE_URL, model }),
    label: `${model} @ ${process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1"}`,
  };
}

function parsePort(argv: string[]): number {
  const flag = argv.find((a) => a.startsWith("--port="));
  if (flag) return Number(flag.split("=")[1]);
  const idx = argv.indexOf("--port");
  if (idx >= 0 && argv[idx + 1]) return Number(argv[idx + 1]);
  return Number(process.env.POCKETAGENT_PORT ?? 4318);
}

export async function runServe(argv: string[]): Promise<void> {
  const config = loadConfig();
  const { llm, label } = pickLLM();
  const port = parsePort(argv);
  const token = process.env.POCKETAGENT_TOKEN?.trim() || undefined;

  const stateDir = ensureStateDir();
  const line = (s = "") => process.stdout.write(s + "\n");
  const longTerm = new FileLongTerm(path.join(stateDir, "memory"));
  // 状态后端：设了 POCKETAGENT_STATE_URL 就把状态放远端，计算仍在这台机器上
  const stateBackend = openBackend({
    stateUrl: config.stateUrl,
    token: process.env.POCKETAGENT_STATE_TOKEN,
    root: path.join(stateDir, "state"),
  });
  const taskStore =
    stateBackend.kind === "file"
      ? new FileTaskStore(path.join(stateDir, "tasks.json"))
      : new StateTaskStore(stateBackend);
  if (taskStore instanceof StateTaskStore) await taskStore.hydrate();

  // 没有终端可弹审批：一律走「拒绝并说明」，需要放行的工具在 config.json 里显式 allow
  const permissions = new PermissionManager(config.permissions, async () => "deny" as const);
  const toolContext = {
    workspace: config.workspace,
    commandTimeoutMs: config.commandTimeoutMs,
    jobTimeoutMs: config.jobTimeoutMs,
    // 记忆按作用域分层：项目 > 角色 > 全局。写只写最具体那层，
    // 读从近到远第一个有值的就是答案——换项目自然看不到别的项目的约定
    remember: (ns: string, key: string, value: unknown, scope?: { role?: string; project?: string }) =>
      new ScopedMemory(longTerm, scope ?? {}).set(ns, key, value),
    recall: async (ns: string, scope?: { role?: string; project?: string }) =>
      (await new ScopedMemory(longTerm, scope ?? {}).all(ns)).map((i) => ({ key: i.key, value: i.value })),
  };
  const toolRegistry = new ToolRegistry();

  const notesOf = async (): Promise<string[]> => {
    const notes: string[] = [];
    for (const ns of ["user", "project"]) {
      for (const item of (await longTerm.all(ns)).slice(0, 12)) {
        notes.push(`${ns}/${item.key}：${typeof item.value === "string" ? item.value : JSON.stringify(item.value)}`);
      }
    }
    return notes;
  };

  const router = new Router({
    llm,
    longTerm,
    working: new InMemoryWorking(),
    workers: [1, 2, 3].map((i) => new ReActWorker(`w${i}`)),
    sessions: new FileSessionStore(path.join(stateDir, "sessions")),
    tasks: taskStore,
    plannerMode: config.planner,
    mode: config.router,
    onReply: (text) => line(`router › ${text}`),
    onRouterError: (err) => line(`router 出错：${err.message}`),
    notes: () => notesOf(),
    agentDefaults: {
      registry: toolRegistry,
      permissions,
      toolContext,
      maxSteps: config.maxToolSteps,
    },
  });

  const server = await startServer({
    router,
    port,
    token,
    defaultThread: "default",
    runOptions: {
      registry: toolRegistry,
      permissions,
      toolContext,
      maxSteps: config.maxToolSteps,
      notes: await notesOf(),
    },
  });

  line(`PocketAgent 服务已启动：${server.url}`);
  line(`模型：${label}`);
  line(`分发：${config.router === "llm" ? "常驻模型调度（router 会话）" : "程序分发（不调模型）"}`);
  line(`工作区：${config.workspace}`);
  line(`鉴权：${token ? "已启用 Bearer 口令" : "未设 POCKETAGENT_TOKEN，仅建议本机使用"}`);
  line("");
  line("  POST /ingest          {\"text\":\"帮我看下 README\", \"thread\":\"work\"}");
  line("  POST /webhook/:thread  外部事件入口（IM / CI / 脚本）");
  line("  POST /retry           {\"index\":1} 重跑上次没跑完的任务");
  line("  GET  /events           SSE 任务状态流");
  line("  GET  /tasks            任务与中断列表");
  line("");
  line("Ctrl+C 退出");

  const leftovers = router.listInterrupted();
  if (leftovers.length > 0) {
    line("");
    line(`⚠ 上次有 ${leftovers.length} 个任务没跑完（GET /tasks 可看，POST /retry 可重跑）`);
  }

  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    readline.createInterface({ input: process.stdin }).once("close", stop);
  });

  await server.close();
  line("");
  line("已停止。");
}
