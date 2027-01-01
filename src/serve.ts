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
  ModelHub,
  PersonalMemoryStore,
  MemoryExtractor,
  RunMemoryStore,
  runMemoryTools,
  PersonalTodoStore,
  Scheduler,
  VaultManager,
  SkillRegistry,
  McpHub,
  ProactiveButler,
  ApprovalBroker,
  QuickTunnelManager,
  createEvent,
  FileSessionStore,
  FileTaskStore,
  StateTaskStore,
  openBackend,
  InMemoryWorking,
  ScopedMemory,
  PermissionManager,
  ToolRegistry,
  Watchdog,
  createModelJudge,
  NodeBridgeHub,
  registerRemoteNodeTools,
  ensureStateDir,
  loadConfig,
} from "./index.js";
import { startServer } from "./server.js";
import { dispatchScheduledReminder } from "./proactive-reminders.js";
import { DurableEventInbox } from "./event-inbox.js";
import { DurableOutbox } from "./outbox.js";
import { DeferredCheckpointStore } from "./deferred-checkpoints.js";

function parsePort(argv: string[]): number {
  const flag = argv.find((a) => a.startsWith("--port="));
  if (flag) return Number(flag.split("=")[1]);
  const idx = argv.indexOf("--port");
  if (idx >= 0 && argv[idx + 1]) return Number(argv[idx + 1]);
  return Number(process.env.POCKETAGENT_PORT ?? 4318);
}

function parseHost(argv: string[]): string {
  const flag = argv.find((a) => a.startsWith("--host="));
  if (flag) return flag.split("=")[1];
  const idx = argv.indexOf("--host");
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return process.env.POCKETAGENT_HOST?.trim() || "127.0.0.1";
}

export async function runServe(argv: string[]): Promise<void> {
  const config = loadConfig();
  const port = parsePort(argv);
  const host = parseHost(argv);
  const strictHeadless = argv.includes("--deny-ask");
  const token = process.env.POCKETAGENT_TOKEN?.trim() || undefined;

  const stateDir = ensureStateDir();
  const line = (s = "") => process.stdout.write(s + "\n");
  const modelHub = new ModelHub({
    config: config.models,
    onFallback: (n) => line(`[model-hub] 容灾切换 ${n.fromSpec} -> ${n.toSpec}（${n.error.slice(0, 100)}）`),
  });
  const llm = modelHub.forRole("smart");
  const label = modelHub.describeSummary();
  const memoryStore = new PersonalMemoryStore(path.join(stateDir, "memory.db"));
  memoryStore.importLegacyJsonDir(path.join(stateDir, "memory"));
  // 跨 Run 记忆文件层：instructions.md / progress/<thread>.md / reported.md / index.md
  const runMemory = new RunMemoryStore(path.join(stateDir, "run-memory"));
  const todoStore = new PersonalTodoStore(path.join(stateDir, "todos.db"));
  const vaults = new VaultManager(config.vaults);
  const skills = new SkillRegistry(path.join(stateDir, "skills"));
  const mcpHub = new McpHub(config.mcpServers);
  const mcpTools = await mcpHub.connectAll((srv, err) =>
    line(`[mcp] 服务 "${srv}" 连接失败（已跳过）：${err.message}`),
  );
  const memoryExtractor = modelHub.isMock
    ? undefined
    : new MemoryExtractor({
        llm: modelHub.forRole("fast"),
        store: memoryStore,
        // 双层长期指令去重（提炼侧）：已被 instructions.md 覆盖的沟通规则不再重复写入 L1 persona
        listInstructions: () => runMemory.listInstructions().map((i) => i.text),
        onExtracted: (items) =>
          line(`[memory] 后台提炼 ${items.length} 条记忆：${items.map((i) => i.item.key).join(", ")}`),
      });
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

  // 默认启用远程异步审批票据（供 macOS 桌面端 / Android 端点击放行，5 分钟未响应自动拒绝）；
  // 纯无人脚本若传 --deny-ask 则直接拒绝一切 ask 工具。
  // 延迟审批：只持久化 pending 的 deferred 票据，重启后未过期票据仍可在 /sync、/approvals 看到并决定。
  const approvals = new ApprovalBroker({ persistPath: path.join(stateDir, "approvals.json") });
  if (approvals.loadWarning) line(`⚠ 审批票据：${approvals.loadWarning}`);
  // 延迟审批检查点：Worker 被 ask 工具拦下时保存的 ReAct 状态；与审批票据分开落盘
  const deferredStore = new DeferredCheckpointStore(path.join(stateDir, "deferred.json"));
  if (deferredStore.loadWarning) line(`⚠ 延迟审批检查点：${deferredStore.loadWarning}`);
  const tunnel = new QuickTunnelManager();
  const mergedPerms = { ...mcpHub.defaultPermissions(), ...config.permissions };
  // Worker 的 ask 工具走延迟审批：挂起成 deferred 票据，任务保存检查点后释放 Worker 等审批事件恢复。
  // 调度层 Router 自己动手的工具没有 ReAct 检查点可挂起：通过 blockingApproval 保留阻塞式 request()
  // 语义（与 CLI/旧行为一致）；always 仍写同一个 PermissionManager 实例的 sessionAllow。
  const permissions = new PermissionManager(
    mergedPerms,
    strictHeadless
      ? async () => "deny" as const
      : async (req, ctx) => approvals.defer(req, ctx),
    {
      blockingApproval: strictHeadless
        ? async () => "deny" as const
        : (req, ctx) => approvals.request(req, ctx),
    },
  );
  const scheduler = new Scheduler({ storePath: path.join(stateDir, "schedules.json") });
  let serverHandleRef: import("./server.js").ServerHandle | null = null;
  // 持久 Outbox：主动外推先入队并记录每通道结果，瞬时失败由 dispatcher 退避重试、重启续发
  const outbox = new DurableOutbox(path.join(stateDir, "outbox.json"));
  if (outbox.loadWarning) line(`⚠ 外推发件箱：${outbox.loadWarning}`);
  const butler = new ProactiveButler({
    todoStore,
    memoryStore,
    scheduler,
    llm: modelHub.isMock ? undefined : modelHub.forRole("fast"),
    config: config.proactive,
    outbox,
    onNotify: (n) => {
      line(`🌅 [管家] ${n.title}\n${n.body}`);
      serverHandleRef?.broadcastProactive(n);
    },
  });
  butler.start();
  const toolContext = {
    workspace: config.workspace,
    commandTimeoutMs: config.commandTimeoutMs,
    jobTimeoutMs: config.jobTimeoutMs,
    memoryStore,
    runMemory,
    scheduler,
    todoStore,
    vaults,
    skills,
    webSearch: config.webSearch,
    // 记忆按作用域分层：项目 > 角色 > 全局。写只写最具体那层，
    // 读从近到远第一个有值的就是答案——换项目自然看不到别的项目的约定
    remember: (ns: string, key: string, value: unknown, scope?: { role?: string; project?: string }) =>
      new ScopedMemory(memoryStore, scope ?? {}).set(ns, key, value),
    recall: async (ns: string, scope?: { role?: string; project?: string }) =>
      (await new ScopedMemory(memoryStore, scope ?? {}).all(ns)).map((i) => ({ key: i.key, value: i.value })),
  };
  const toolRegistry = new ToolRegistry();
  toolRegistry.registerAll(mcpTools);
  toolRegistry.registerAll(runMemoryTools);
  // P21：云端只注册代理；真正的本机读取/写入由出站 NodeConnector 在 Mac 执行。
  const nodeBridge = new NodeBridgeHub();
  registerRemoteNodeTools(toolRegistry, nodeBridge);

  const eventInbox = new DurableEventInbox(path.join(stateDir, "router-inbox.json"));
  if (eventInbox.loadWarning) line(`⚠ 事件收件箱：${eventInbox.loadWarning}`);
  const router = new Router({
    llm,
    modelHub,
    longTerm: memoryStore,
    memoryStore,
    memoryExtractor,
    todoStore,
    scheduler,
    skills,
    runMemory,
    butler,
    working: new InMemoryWorking(),
    workers: [1, 2, 3].map((i) => new ReActWorker(`w${i}`)),
    sessions: new FileSessionStore(path.join(stateDir, "sessions")),
    threadModelsFile: path.join(stateDir, "thread-models.json"),
    archivedSessionsFile: path.join(stateDir, "archived-sessions.json"),
    tasks: taskStore,
     plannerMode: config.planner,
     mode: config.router,
     // 准入策略打通 config.json：未配置时保持 DEFAULT_INTAKE，单机开箱体验零变化
     intake: config.intake,
     // 调度层本地工具不做阻塞式审批等待（ADR-0011）：ask 级工具直接回引导文案
     // 派给后台 Worker 走 deferred 授权，避免一次审批把全局事件队列堵到票据超时
     routerNonBlockingAsk: true,
     onReply: (text) => line(`router › ${text}`),
    onRouterError: (err) => line(`router 出错：${err.message}`),
    eventInbox,
    agentDefaults: {
      registry: toolRegistry,
      permissions,
      toolContext,
      maxSteps: config.maxToolSteps,
    },
    deferredApprovals: deferredStore,
    onCancelDeferred: (ticketId) => {
      approvals.cancelDeferred(ticketId);
    },
    onDeferred: (task, ticketId) => {
      line(`🔒 [${task.originThreadId ?? task.threadId}] 等待授权：${task.waitingFor ?? "工具调用"}（票据 ${ticketId}）`);
    },
  });
  // 审批结果（含超时/取消/重启过期）回到 Router：llm 模式进持久 Inbox 由 RouterSession 确定性恢复，
  // program 模式直接恢复同一任务。必须在任何 decide/恢复之前注册。
  approvals.onEvent((ev) => {
    if (ev.type === "resolved" && ev.ticket.deferred) {
      router.notifyApprovalResolved(ev.ticket);
    }
  });
  // 巡检：先由模型判「是在推进 / 偏了 / 卡死」，判不出来或久到离谱再按阈值兜底。
  // 判官走无交互失败关闭权限（见 createModelJudge）：ask 级取证工具立即静默拒绝，
  // 绝不挂起 approvals.defer() 票据打断客户端。离线无 Key（isMock）时不配判官，
  // 走零成本纯阈值模式，不拿 MockFallbackLLM 输出当判官结论。
  const judge = modelHub.isMock
    ? undefined
    : createModelJudge({
        llm: modelHub.forRole("fast"),
        registry: toolRegistry,
        permissions,
        // 监督者用同步 shell 取证：它要立刻拿到结果，不该在后台挂着等
        toolContext: { ...toolContext, commandTimeoutMs: 20_000 },
      });
  const watchdog = new Watchdog({
    router,
    intervalMs: 5000,
    stuckMs: 120_000,
    abortMs: 600_000,
    judge,
    reviewCooldownMs: 120_000,
    maxReviews: 3,
    onVerdict: (task, verdict) => {
      if (verdict.verdict === "continue") return; // 正常推进就不打扰
      const how = verdict.verdict === "steer" ? "已纠偏" : "已中止";
      line(
        `⚠ 巡检${how} ${task.id}：${verdict.reason}` +
          (verdict.note ? `\n  注入指示：${verdict.note}` : ""),
      );
    },
    onStuck: (task, idleMs) => {
      line(
        `⚠ 任务 ${task.id} 已 ${Math.round(idleMs / 1000)}s 无进展，` +
          `可 POST /tasks/${task.id}/cancel 中止`,
      );
    },
    onReviewExhausted: (task, reviews) => {
      line(
        `  任务 ${task.id} 已连续复核 ${reviews} 次，判为仍在推进；不再重复巡检，` +
          "有结果或真卡死会再提示（GET /tasks 可看状态）",
      );
    },
    onAbort: (task) => {
      line(`✕ 任务 ${task.id} 长时间无进展，已中止；GET /tasks 可查看`);
    },
  });
  watchdog.start();
  scheduler.setDefaultFire((rm) => {
    const reminderTitle = rm.rule ? `⏰ 周期提醒 (${rm.spec})` : "⏰ 定时提醒";
    // P23：统一分派器先过 AttentionGate，再触发内部提醒并等待外推；不阻塞其它定时器。
    void dispatchScheduledReminder(
      butler,
      {
        id: rm.id,
        text: rm.text,
        routine: Boolean(rm.rule),
        title: reminderTitle,
        dedupeKey: `sched:${rm.id}:${rm.at}`,
      },
      (now) => {
        line(`⏰ [${rm.threadId}] 定时触发：${rm.text}`);
        serverHandleRef?.broadcastProactive({
          kind: "reminder",
          title: reminderTitle,
          body: rm.text,
          at: now.getTime(),
          threadId: rm.threadId,
        });
        router.post(
          createEvent("timer", rm.text, {
            threadId: rm.threadId,
            meta: { channel: "http", sender: "定时器", routine: Boolean(rm.rule) },
            triggerId: `timer_${rm.id}_${rm.at}`,
          }),
        );
      },
    );
  });
  const missed = scheduler.recover();
  if (missed.length > 0) {
    line(`⏰ 恢复了 ${missed.length} 条离线期间错过的提醒`);
  }

  const server = await startServer({
    router,
    port,
    host,
    token,
    approvals,
    tunnel,
    vaults,
    mcpHub,
    toolRegistry,
    permissions,
    stateDir,
    nodeBridge,
    defaultThread: "default",
    runOptions: {
      registry: toolRegistry,
      permissions,
      toolContext,
      maxSteps: config.maxToolSteps,
    },
  });
  serverHandleRef = server;
  // 服务（含 /events SSE 订阅）起来后再重放上次没处理完的事件，回复才能实时广播出去
  const restoredEvents = router.resumePendingEvents();
  if (restoredEvents > 0) {
    line(`♻️ 恢复了 ${restoredEvents} 条上次未处理的事件`);
  }
  // 延迟审批启动恢复：先处理离线期间已过期的票据（按 deny 安全收尾），再按检查点重建/恢复任务：
  // 未决票据重新出现在 /sync 与 GET /approvals 等用户答复；已决定未恢复的直接/经事件恢复。
  const expiredTickets = approvals.takeStartupExpired();
  if (expiredTickets.length > 0) {
    line(`⌛ ${expiredTickets.length} 张审批票据在离线期间已过期，按拒绝收尾`);
    for (const ticket of expiredTickets) router.notifyApprovalResolved(ticket);
  }
  await router.recoverDeferredApprovals({
    pendingTicketIds: approvals.listPending().map((t) => t.id),
  });

  line(`PocketAgent 服务已启动：${server.url}`);
  line(`Web / 桌面伴侣页：${server.url}${token ? `/?token=${token}` : "/"}`);
  const tunnelMode = tunnel.getStatus().mode;
  if (
    tunnelMode === "named" ||
    process.env.POCKETAGENT_TUNNEL === "1" ||
    argv.includes("--tunnel")
  ) {
    try {
      const pubUrl = await tunnel.start(server.port);
      line(
        tunnelMode === "named"
          ? `🌐 固定域名隧道已就绪：${pubUrl}`
          : `🌐 公网穿透已就绪（5G/跨网可用）：${pubUrl}`,
      );
    } catch (err) {
      line(`⚠ 公网穿透启动失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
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
  line("  GET  /models           模型槽位与提供商列表（?refresh=1 拉取远端目录）");
  line("  POST /model            切换角色槽位或指定会话模型");
  line("  GET  /usage            Token 用量与容灾统计");
  line("  GET  /persona          查看 L1 核心画像与记忆分层统计");
  line("  GET  /memories         查看/混合检索个人记忆（?q=关键词&layer=...）");
  line("  POST /memories         新增或演进个人记忆，DELETE /memories/:id 擦除");
  line("  GET  /todos | /goals | /logs | /schedules  个人事务与日程管理");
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
    // 只有在前台交互终端里才监听 stdin 关闭（Ctrl+D）；后台守护/桌面端拉起时 stdin 为 /dev/null，立即触发 close 会把服务秒关！
    if (process.stdin.isTTY) {
      readline.createInterface({ input: process.stdin }).once("close", stop);
    }
  });

  try {
    await server.close();
    // 优雅关闭：blocking 票据照旧失败关闭；deferred 票据保留 pending 与持久化，等重启后用户答复
    approvals.closeAll({ keepDeferred: true });
    butler.stop();
    watchdog.stop();
    scheduler.stopTimers();
    await mcpHub.closeAll();
    await memoryExtractor?.flush();
  } finally {
    // 清理巡检定时器，避免残留 setInterval 句柄阻止进程退出
    watchdog.stop();
    // 回收 Router：停掉维护定时器并终止所有还在跑的后台作业（含进程组）
    router.dispose();
    // 容器收到 SIGTERM 时一并结束 cloudflared 子进程，避免孤儿隧道继续指向已停服务
    tunnel.stop();
    memoryStore.close();
    todoStore.close();
    line("");
    line("已停止。");
  }
}
