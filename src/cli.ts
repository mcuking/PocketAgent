/**
 * PocketAgent 交互式 CLI
 *
 * 一个常驻的对话终端：输入问题回车即可看到流式回复，Agent 可以读写文件、
 * 执行命令，每一次有风险的操作都会先向你申请授权。
 *
 * 命令：
 *   /new [名字]     新建会话并切换
 *   /use <名字>     切换会话
 *   /threads        列出会话及状态
 *   /perm           查看权限策略
 *   /help           帮助
 *   /exit           退出（会等未完成任务收尾）
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  Router,
  ReActWorker,
  ModelHub,
  MODEL_ROLES,
  isModelRole,
  PersonalMemoryStore,
  MemoryExtractor,
  type MemoryLayer,
  PersonalTodoStore,
  VaultManager,
  SkillRegistry,
  McpHub,
  ProactiveButler,
  parseWhenSpec,
  FileSessionStore,
  FileTaskStore,
  StateTaskStore,
  openBackend,
  InMemoryWorking,
  ScopedMemory,
  PermissionManager,
  ToolRegistry,
  RunMemoryStore,
  runMemoryTools,
  Scheduler,
  Watchdog,
  createModelJudge,
  Watcher,
  createEvent,
  describeWait,
  loadConfig,
  historyPath,
  ensureStateDir,
  stateDir,
  type CompactInfo,
  type Decision,
  type PermissionRequest,
  type Task,
  type ToolEvent,
} from "./index.js";
import { dispatchScheduledReminder } from "./proactive-reminders.js";
import { DurableEventInbox } from "./event-inbox.js";
import { DurableOutbox } from "./outbox.js";

const useColor = process.stdout.isTTY === true;
const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const C = {
  dim: wrap("2"),
  cyan: wrap("36"),
  green: wrap("32"),
  yellow: wrap("33"),
  red: wrap("31"),
  bold: wrap("1"),
};

function loadHistory(): string[] {
  try {
    const file = historyPath();
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-500)
      .reverse(); // readline 的约定是最近的在最前
  } catch {
    return [];
  }
}

function saveHistory(lines: string[]): void {
  try {
    ensureStateDir();
    const dedup: string[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      if (line === "/exit" || line === "/quit") continue;
      if (dedup[dedup.length - 1] === line) continue;
      dedup.push(line);
    }
    // rl.history 是「新的在前」，文件里存「旧的在前」，加载时再反转
    fs.writeFileSync(historyPath(), dedup.slice(-500).reverse().join("\n") + "\n", "utf8");
  } catch {
    // 历史存不下不影响使用
  }
}

async function main() {
  const config = loadConfig();
  let fallbackNotice: ((fromSpec: string, toSpec: string) => void) | null = null;
  const modelHub = new ModelHub({
    config: config.models,
    onFallback: (n) => fallbackNotice?.(n.fromSpec, n.toSpec),
  });
  const llm = modelHub.forRole("smart");
  const label = modelHub.describeSummary();

  let approvalResolver: ((answer: Decision | "always") => void) | null = null;
  /** 审批期间挂起的通知，等审批结束后再显示，避免打断输入 */
  const deferred: string[] = [];

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY === true,
    historySize: 500,
  }) as readline.Interface & { history: string[] };
  // readline 的 history 属性在 @types/node 里未声明，但运行时存在，用于上/下键回溯
  rl.history = loadHistory();

  const memoryStore = new PersonalMemoryStore(path.join(ensureStateDir(), "memory.db"));
  memoryStore.importLegacyJsonDir(path.join(ensureStateDir(), "memory"));
  // 跨 Run 记忆文件层：instructions.md / progress/<thread>.md / reported.md / index.md
  const runMemory = new RunMemoryStore(path.join(ensureStateDir(), "run-memory"));
  const todoStore = new PersonalTodoStore(path.join(ensureStateDir(), "todos.db"));
  const vaults = new VaultManager(config.vaults);
  const skills = new SkillRegistry(path.join(ensureStateDir(), "skills"));
  const mcpHub = new McpHub(config.mcpServers);
  const mcpTools = await mcpHub.connectAll();
  /** 持久化定时提醒：落盘到 schedules.json，重启不丢 */
  const scheduler = new Scheduler({
    storePath: path.join(ensureStateDir(), "schedules.json"),
  });
  let butlerNotice: ((title: string, body: string) => void) | null = null;
  const outbox = new DurableOutbox(path.join(ensureStateDir(), "outbox.json"));
  const butler = new ProactiveButler({
    todoStore,
    memoryStore,
    scheduler,
    llm: modelHub.isMock ? undefined : modelHub.forRole("fast"),
    config: config.proactive,
    outbox,
    onNotify: (n) => butlerNotice?.(n.title, n.body),
  });
  butler.start();
  let memoryNotice: ((summary: string) => void) | null = null;
  const memoryExtractor = modelHub.isMock
    ? undefined
    : new MemoryExtractor({
        llm: modelHub.forRole("fast"),
        store: memoryStore,
        // 双层长期指令去重（提炼侧）：已被 instructions.md 覆盖的沟通规则不再重复写入 L1 persona
        listInstructions: () => runMemory.listInstructions().map((i) => i.text),
        onExtracted: (items) => {
          const meaningful = items.filter((i) => i.status !== "unchanged");
          if (meaningful.length > 0) {
            memoryNotice?.(
              meaningful
                .map((i) => `${i.item.key}${i.status === "superseded" ? "(已更新)" : ""}`)
                .join("、"),
            );
          }
        },
      });
  const sessions = new FileSessionStore(path.join(ensureStateDir(), "sessions"));
  // 状态后端：设了 POCKETAGENT_STATE_URL 就放远端，否则照旧写本地。
  // 计算侧不因此改变任何行为，只是读写状态多走一层（见 src/state.ts）。
  const stateBackend = openBackend({
    stateUrl: config.stateUrl,
    token: process.env.POCKETAGENT_STATE_TOKEN,
    root: path.join(ensureStateDir(), "state"),
  });
  const taskStore =
    stateBackend.kind === "file"
      ? new FileTaskStore(path.join(ensureStateDir(), "tasks.json"))
      : new StateTaskStore(stateBackend);
  // 远端快照必须在 Router 构造前读到：构造时就要把上次没完成的活捞出来问用户
  if (taskStore instanceof StateTaskStore) await taskStore.hydrate();

  /** 上下文压缩的提示要等 printLine 定义好才能落地，这里先留个转接点 */
  let compactNotice: ((threadId: string, info: CompactInfo) => void) | null = null;
  /** 「思考中…」是否还占着当前行 */
  let thinkingShown = false;

  const eventInbox = new DurableEventInbox(path.join(stateDir(), "router-inbox.json"));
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
    maxActiveThreads: 6,
    sessions,
    tasks: taskStore,
    plannerMode: config.planner,
    mode: config.router,
    // 准入策略打通 config.json：未配置时保持 DEFAULT_INTAKE，单机开箱体验零变化
    intake: config.intake,
    eventInbox,
    onCompact: (threadId, info) => compactNotice?.(threadId, info),
    onReply: (text) => {
      flushThinking();
      printLine(C.green("router › ") + text);
    },
    onRouterTurn: () => prompt(),
    onRouterError: (err) => printLine(C.red("router 出错：" + err.message)),
  });

  const mergedPermissions = { ...mcpHub.defaultPermissions(), ...config.permissions };
  const permissions = new PermissionManager(mergedPermissions, (req) => askApproval(req));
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

  // llm 形态下任务由 Router 派发，能力必须在这里就挂好，否则派出来的任务调不了工具
  router.setAgentDefaults({
    registry: toolRegistry,
    permissions,
    toolContext,
    maxSteps: config.maxToolSteps,
    onToolEvent: (e) => renderTool(e),
  });

  /** 文件变化监听：等某件事发生时主动出声 */
  const watcher = new Watcher();

  /** 按问题从三层个人记忆库动态提取上下文（program 模式与手动重跑时用） */
  const buildNotes = async (query = "", threadId = "default"): Promise<string[]> => [
    ...memoryStore.buildContextNotes(query),
    ...runMemory.buildContext(threadId, { query }),
  ];

  let activeThread = "default";
  let threadSeq = 0;
  let closed = false;
  let streamingTaskId: string | null = null;
  /** 多行输入缓冲（行尾反斜杠续行） */
  let continuation = "";
  const pendingTasks = new Set<string>();
  /** 正在规划/下发中的请求：规划是异步的，这段时间还不能算“已结束” */
  let inflightSubmits = 0;
  const busyCount = () => inflightSubmits + pendingTasks.size + (router.isBusy() ? 1 : 0);
  const drain = async (label?: string) => {
    if (busyCount() > 0 && label) out(C.dim(`  ${label} ${busyCount()} 个任务收尾…`) + "\n");
    while (busyCount() > 0) await new Promise((r) => setTimeout(r, 100));
  };
  const inbox = new Map<string, string>();

  const out = (s: string) => process.stdout.write(s);
  const clearLine = () => {
    if (process.stdout.isTTY) {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
    }
  };

  const prompt = () => {
    if (closed || approvalResolver) return;
    rl.setPrompt(`${C.cyan(activeThread)} › `);
    rl.prompt();
  };

  /** 在任务运行中打印一行，不破坏当前输入行 */
  const printLine = (s: string) => {
    if (approvalResolver) {
      deferred.push(s);
      return;
    }
    // 用户可能正打到一半：直接 clearLine 会把他敲的字擦掉（日志里那些
    // 空的 default › 就是这么来的）。有输入时另起一行打印，再把输入原样还回去。
    const typed = process.stdin.isTTY ? rl.line : "";
    if (typed) {
      out("\n" + s + "\n");
      rl.setPrompt(`${C.cyan(activeThread)} › `);
      rl.prompt(true);
      thinkingShown = false;
      return;
    }
    clearLine();
    out(s + "\n");
    thinkingShown = false;
  };

  /** 「思考中…」占着当前行时，先把它收掉再打印 */
  const flushThinking = () => {
    if (!thinkingShown) return;
    thinkingShown = false;
    clearLine();
  };

  compactNotice = (threadId, info) => {
    const how = info.summarized ? "已压成摘要" : "已截断（模型不可用，仅保留最近对话）";
    printLine(C.dim(`  ${threadId} 的早期对话共 ${info.dropped} 条${how}，上下文继续可用`));
  };
  fallbackNotice = (fromSpec, toSpec) => {
    printLine(C.yellow(`  ↻ 模型容灾切换：${fromSpec} → ${toSpec}`));
  };
  memoryNotice = (summary) => {
    printLine(C.dim(`  ✦ 已自动沉淀个人记忆：${summary}`));
  };
  butlerNotice = (title, body) => {
    printLine(`\n${C.cyan("🌅 " + title)}\n${body}\n`);
    if (!streamingTaskId) prompt();
  };
  scheduler.setDefaultFire((rm) => {
    const tag = rm.rule ? `周期提醒(${rm.spec})` : "提醒";
    const reminderTitle = rm.rule ? `⏰ 周期提醒 (${rm.spec})` : "⏰ 定时提醒";
    // P23：与 serve 共用分派器；终端展示与对话任务保持原有行为，外推在后台等待完成。
    void dispatchScheduledReminder(
      butler,
      {
        id: rm.id,
        text: rm.text,
        routine: Boolean(rm.rule),
        title: reminderTitle,
        dedupeKey: `sched:${rm.id}:${rm.at}`,
      },
      () => {
        printLine(C.yellow(`⏰ [${rm.threadId}] ${tag}：${rm.text}`));
        router.post(
          createEvent("timer", rm.text, {
            threadId: rm.threadId,
            meta: { channel: "terminal", sender: "定时器", routine: Boolean(rm.rule) },
            triggerId: `timer_${rm.id}_${rm.at}`,
          }),
        );
        if (!streamingTaskId) prompt();
      },
    );
  });
  const missedReminders = scheduler.recover();

  // 巡检：先由模型判「是在推进 / 偏了 / 卡死」，判不出来或久到离谱再按阈值兜底
  const judge = createModelJudge({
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
      if (verdict.verdict === "continue") return; // 正常推进就不打扰用户
      const how = verdict.verdict === "steer" ? "已纠偏" : "已中止";
      printLine(
        C.yellow(`⚠ 巡检${how} ${task.id}：${verdict.reason}`) +
          (verdict.note ? C.dim(`\n  注入指示：${verdict.note}`) : ""),
      );
    },
    onStuck: (task, idleMs) => {
      printLine(
        C.yellow(`⚠ 任务 ${task.id} 已 ${Math.round(idleMs / 1000)}s 无进展，可 /cancel 中止后用 /retry <taskId> 重跑`),
      );
    },
    onReviewExhausted: (task, reviews) => {
      printLine(
        C.dim(
          `  任务 ${task.id} 已连续复核 ${reviews} 次，判为仍在推进；不再重复巡检，` +
            "有结果或真卡死会再提示（/tasks 可看状态）",
        ),
      );
    },
    onAbort: (task) => {
      printLine(C.red(`✕ 任务 ${task.id} 长时间无进展，已中止；/tasks 可重跑`));
    },
  });
  watchdog.start();

  function askApproval(req: PermissionRequest): Promise<Decision | "always"> {
    if (!process.stdin.isTTY) {
      // 管道/脚本模式无法交互审批，按拒绝处理（由 PermissionManager 记录）
      return Promise.resolve("deny");
    }
    return new Promise((resolve) => {
      approvalResolver = resolve;
      clearLine();
      out("\n" + C.yellow("需要授权") + " " + C.bold(req.tool) + "\n");
      out("  " + req.summary + "\n");
      out(C.dim("  [y] 本次允许   [a] 本会话总是允许   [n] 拒绝   [?] 查看参数") + "\n");
      out(C.yellow("  > "));
    });
  }

  const finishApproval = (answer: Decision | "always") => {
    const resolve = approvalResolver;
    approvalResolver = null;
    out("\n");
    resolve?.(answer);
    while (deferred.length) out(deferred.shift() + "\n");
  };

  const renderTool = (e: ToolEvent) => {
    const head = `  ${C.dim("⎿")} ${e.tool} ${C.dim("·")} ${e.summary}`;
    if (e.phase === "request") return; // 审批面板自己会展示
    if (e.phase === "allowed") return;
    if (e.phase === "denied") return printLine(C.red(`  ${"⎿"} ${e.tool} 已拒绝`) + C.dim(`：${e.output ?? ""}`));
    if (e.phase === "error") return printLine(C.red(`  ${"⎿"} ${e.tool} 失败`) + C.dim(`：${firstLine(e.output)}`));
    const size = e.output ? `${e.output.split("\n").length} 行` : "无输出";
    printLine(C.dim(`  ⎿ ${e.tool} 完成（${size}）`));
    void head;
  };

  const onDone = (task: Task) => {
    pendingTasks.delete(task.id);

    // 子任务的中间结果不单独播报，等 Router 聚合成一条
    if (task.hidden) return;

    // llm 形态：结果由 Router 统一对用户说（onReply），这里只做收尾
    if (config.router === "llm") return;

    // 1) 前台流式任务：文本已逐字输出，补一个换行即可
    if (task.id === streamingTaskId) {
      streamingTaskId = null;
      clearLine();
      if (task.status === "failed") out(C.red(`请求失败：${task.result}`) + "\n");
      else if (!task.result) out(C.dim("（没有返回内容）") + "\n");
      out("\n");
      return prompt();
    }

    // 2) 当前会话的后台任务：直接展示结果
    if (task.threadId === activeThread) {
      clearLine();
      out(C.green(`${task.threadId} › `) + (task.result ?? "") + "\n\n");
      return prompt();
    }

    // 3) 其他会话：存起来并提示
    inbox.set(task.threadId, task.result ?? "");
    clearLine();
    out(C.yellow("↩ ") + C.dim(`[${task.threadId}] 已完成，/use ${task.threadId} 查看`) + "\n");
    if (!streamingTaskId) prompt();
  };

  router.onTaskChange((task) => {
    if (task.status === "done" || task.status === "failed") onDone(task);
  });

  const submit = async (text: string) => {
    const thread = activeThread;

    // llm 形态：不由本地 planner 拆，也不由 CLI 展示 Worker 结果。
    // 事件交给常驻会话，它自己决定直接回答、派几个 Worker、还是跟进已有任务。
    if (config.router === "llm") {
      clearLine();
      // 提示行已被覆盖，回答前先换行，否则会显示成「思考中…router › 你好」
      if (process.stdout.isTTY) {
        out(C.dim("思考中…"));
        thinkingShown = true;
      } else {
        out(C.dim("思考中…") + "\n");
      }
      router.post(createEvent("user", text, { threadId: thread }));
      return;
    }

    inflightSubmits++;
    try {
      const isForeground = streamingTaskId === null;

      if (isForeground) {
        clearLine();
        out(C.dim("思考中…"));
      }

      const notes = await buildNotes(text, activeThread);
      const plan = await router.plan(text, notes);

      const baseOpts = {
        notes,
        onToolEvent: renderTool,
        registry: toolRegistry,
        permissions,
        toolContext,
        maxSteps: config.maxToolSteps,
      };

      // 拆成多件事：不流式（会互相穿插），先告知，结果由聚合任务统一给出
      if (plan.goals.length > 1) {
        clearLine();
        out(
          C.yellow(`⚡ 拆成 ${plan.goals.length} 个任务并发执行`) +
            C.dim(`（${plan.from === "llm" ? "模型规划" : "规则切分"}）`) +
            "\n",
        );
        plan.goals.forEach((g, i) => out(C.dim(`   ${i + 1}. ${g}`) + "\n"));
        const tasks = router.submitPlan(plan, text, thread, baseOpts);
        for (const t of tasks) pendingTasks.add(t.id);
        return;
      }

      let first = true;
      const task = router.submit(plan.goals[0] ?? text, thread, {
        ...baseOpts,
        onDelta: isForeground
          ? (delta) => {
              if (first) {
                clearLine();
                out(C.green(`${thread} › `));
                first = false;
              }
              out(delta);
            }
          : undefined,
      });
      pendingTasks.add(task.id);
      if (isForeground) streamingTaskId = task.id;
    } catch (err) {
      clearLine();
      out(C.red(`下发失败：${err instanceof Error ? err.message : String(err)}`) + "\n");
      prompt();
    } finally {
      inflightSubmits--;
    }
  };

  const banner = [
    "",
    "  " + C.bold("PocketAgent") + C.dim(" · Super-agent 个人助理"),
    C.dim(`  模型：${label}`),
    C.dim(`  工作区：${config.workspace}`),
    C.dim("  直接输入问题回车；/help 查看命令"),
    "",
  ].join("\n");
  out(banner + "\n");

  // 上次进程被杀时残留的任务，开工前先说一声，别让用户以为已经做完了
  const leftovers = router.listInterrupted();
  if (leftovers.length > 0) {
    out(C.yellow(`⚠ 上次有 ${leftovers.length} 个任务没跑完：`) + "\n");
    leftovers.forEach((t, i) => {
      out(C.dim(`   ${i + 1}. [${t.threadId}] ${t.goal.slice(0, 60)}`) + "\n");
    });
    out(C.dim("  /retry <序号> 重跑，/tasks 查看全部") + "\n\n");
  }
  if (missedReminders.length > 0) {
    out(C.yellow(`⏰ 离线期间有 ${missedReminders.length} 条到点提醒：`) + "\n");
    missedReminders.forEach((m, i) => {
      const dt = new Date(m.scheduledAt).toLocaleString("zh-CN", { hour12: false });
      out(C.dim(`   ${i + 1}. [${dt}] ${m.text}${m.recurring ? "（已顺延下一次）" : ""}`) + "\n");
    });
    out("\n");
  }
  if (eventInbox.loadWarning) {
    out(C.yellow(`⚠ 事件收件箱：${eventInbox.loadWarning}`) + "\n");
  }
  if (outbox.loadWarning) {
    out(C.yellow(`⚠ 外推发件箱：${outbox.loadWarning}`) + "\n");
  }

  // 上次进程没处理完的事件：初始化（工具、回调、提示符）就绪后再重放，异步走 drain，
  // 不阻塞 REPL；program 形态不创建常驻会话，直接返回 0。
  const restoredEvents = router.resumePendingEvents();
  if (restoredEvents > 0) {
    out(C.cyan(`♻️ 恢复了 ${restoredEvents} 条上次未处理的事件`) + "\n");
  }

  rl.on("line", async (line) => {
    // 审批答复优先
    if (approvalResolver) {
      // 审批输入不该进历史，否则上翻全是 y/a/n
      if (rl.history[0] === line) rl.history.shift();
      const answer = line.trim().toLowerCase();
      if (answer === "?") {
        out(C.dim("  （参数见上方摘要，输入 y/a/n 继续）") + "\n" + C.yellow("  > "));
        return;
      }
      if (answer === "a" || answer === "always") return finishApproval("always");
      if (answer === "y" || answer === "yes" || answer === "") return finishApproval("allow");
      return finishApproval("deny");
    }

    // 续行：行尾反斜杠表示下一行还有
    if (line.endsWith("\\")) {
      continuation += line.slice(0, -1) + "\n";
      rl.setPrompt(C.dim("… "));
      return rl.prompt();
    }
    const input = (continuation + line).trim();
    continuation = "";
    if (!input) return prompt();

    if (input.startsWith("/")) {
      const [cmd, ...rest] = input.split(/\s+/);
      const arg = rest.join(" ");
      switch (cmd) {
        case "/help":
          out(
            [
              "",
              C.dim("  /new [名字]   新建会话并切换"),
              C.dim("  /use <名字>   切换会话（保留历史上下文）"),
              C.dim("  /threads      列出会话及状态"),
              C.dim("  /sessions     列出磁盘上的历史会话（重启后可恢复）"),
              C.dim("  /resume <名>  恢复某个历史会话，接着上次聊"),
              C.dim("  /planner [模式] 查看或设置任务拆分（off/heuristic/llm）"),
              C.dim("  /router  [模式] 查看或设置分发形态（llm/program）"),
              C.dim("  /models [refresh] 查看角色槽位与已注册模型（refresh 拉取远端目录）"),
              C.dim("  /model  [参数]  查看或切换当前会话/角色槽位模型（/model reset 清除绑定）"),
              C.dim("  /usage        查看模型调用次数、Token 消耗与容灾统计"),
              C.dim("  /persona      查看助理眼中的「你」（L1 核心画像与记忆规模）"),
              C.dim("  /memory [子命令] 管理个人记忆（search / history / add / forget）"),
              C.dim("  /todos  [done <序号> | add <内容>] 查看或管理待办事项"),
              C.dim("  /goals        查看长期个人目标与进度"),
              C.dim("  /log    [分类] 查看最近的随手记（记账/健康/闪念）"),
              C.dim("  /briefing     立即生成今日早间简报（/review 生成晚间轻复盘）"),
              C.dim("  /quiet [23:00-08:00|off] 查看或设置免打扰时段与静默收件箱"),
              C.dim("  /vaults       查看已挂载的个人本地知识库与技能包"),
              C.dim("  /mcp          查看已连接的外部 MCP 服务与工具"),
              C.dim("  /perm         查看当前权限策略"),
              C.dim("  /remind <时间> <内容> 持久化提醒（10m / 明天 9:00 / 工作日 9:00 / 每周五 16:30）"),
              C.dim("  /reminders    查看待触发的提醒，/unremind <序号> 取消"),
              C.dim("  /watch <路径>  文件或目录变化时主动提示"),
              C.dim("  /watches      查看正在监听的路径，/unwatch <序号> 取消"),
              C.dim("  /tasks        查看任务列表（含上次中断未完成的）"),
              C.dim("  /retry <序号> 重跑中断的任务"),
              C.dim("  /cancel [序号] 中止正在跑的任务"),
              C.dim("  /steer <序号> <一句话>  立即纠正正在跑的任务（下一步生效）"),
              C.dim("  /intake       查看最近的事件准入判定（哪条被收了、哪条被挡了、为什么）"),
              C.dim("  /drafts       查看投机执行先做出来的草稿，/adopt 转正 /drop 丢掉"),
              C.dim("  /exit         退出（等未完成任务收尾）"),
              C.dim("  提示：↑/↓ 翻历史；行尾 \\ 可续行；Ctrl+C 清空当前行"),
              C.dim("  换个入口：pocketagent serve --port 4318（HTTP / SSE / webhook）"),
              "",
            ].join("\n"),
          );
          return prompt();

        case "/new": {
          const name = arg || `thread-${++threadSeq}`;
          activeThread = name;
          out(C.dim(`  → 已切到新会话 ${name}`) + "\n");
          return prompt();
        }

        case "/use": {
          if (!arg) {
            out(C.dim("  用法：/use <会话名>") + "\n");
            return prompt();
          }
          activeThread = arg;
          const pending = inbox.get(arg);
          if (pending) {
            inbox.delete(arg);
            out("\n" + C.green(`${arg} › `) + pending + "\n");
          }
          out(C.dim(`  → 已切到会话 ${arg}`) + "\n");
          return prompt();
        }

        case "/threads": {
          const running = new Set(router.listThreads());
          const all = new Set<string>([activeThread, ...running, ...inbox.keys()]);
          out("\n");
          for (const t of all) {
            const mark = t === activeThread ? C.cyan("* ") : "  ";
            const state = running.has(t)
              ? C.yellow("运行中")
              : inbox.has(t)
                ? C.green("有新结果")
                : C.dim("空闲");
            out(`${mark}${t}  ${state}\n`);
          }
          out("\n");
          return prompt();
        }

        case "/perm": {
          out("\n");
          for (const [tool, policy] of Object.entries(config.permissions)) {
            const color = policy === "allow" ? C.green : policy === "deny" ? C.red : C.yellow;
            const session = permissions.listSessionAllowed(activeThread).includes(tool) ? C.dim("  (本会话已放行)") : "";
            out(`  ${tool.padEnd(14)} ${color(policy)}${session}\n`);
          }
          out(C.dim(`  配置文件：${path.join(ensureStateDir(), "config.json")}`) + "\n\n");
          return prompt();
        }

        case "/remind": {
          // 从前缀尝试最长的合法时间规格（支持 1~3 个词，如“每月 15号 10:00 内容”或“每周五 16:30 内容”）
          const tokens = arg.trim().split(/\s+/).filter(Boolean);
          let when = "";
          let text = "";
          for (const take of [3, 2, 1]) {
            if (tokens.length > take) {
              const candidate = tokens.slice(0, take).join(" ");
              if (parseWhenSpec(candidate)) {
                when = candidate;
                text = tokens.slice(take).join(" ");
                break;
              }
            }
          }
          if (!when || !text) {
            out(
              C.dim(
                "  用法：/remind <时间> <内容>（如 10m / 13:30 / 明天 9:00 / 工作日 9:00 / 每周五 16:30 / 每月 15号 10:00）",
              ) + "\n",
            );
            return prompt();
          }
          const r = scheduler.schedule(when, text, activeThread);
          if (!r.ok) {
            out(C.red("  " + r.error) + "\n");
            return prompt();
          }
          const at = new Date(r.reminder.at).toLocaleString("zh-CN", {
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          });
          const repeat = r.reminder.rule ? C.cyan(` [${r.reminder.spec}]`) : "";
          out(
            C.green(`  ⏰ 已排定${repeat} ${at}`) +
              C.dim(`（${describeWait(r.waitMs)}）`) +
              `：${text}\n`,
          );
          return prompt();
        }

        case "/reminders": {
          const list = scheduler.list();
          if (list.length === 0) {
            out(C.dim("  没有待触发的提醒") + "\n");
            return prompt();
          }
          out("\n");
          list.forEach((rm, i) => {
            const at = new Date(rm.at).toLocaleString("zh-CN", {
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
            });
            const repeat = rm.rule ? C.cyan(` [${rm.spec}]`) : "";
            out(`  ${i + 1}. ${at}${repeat}  ${rm.text}  ${C.dim(`(${rm.threadId})`)}` + "\n");
          });
          out(C.dim("  → /unremind <序号> 取消") + "\n\n");
          return prompt();
        }

        case "/unremind": {
          const index = Number(arg.trim());
          if (!Number.isInteger(index) || index <= 0) {
            out(C.dim("  用法：/unremind <序号>，先用 /reminders 查看") + "\n");
            return prompt();
          }
          const removed = scheduler.cancelByIndex(index);
          out(
            removed ? C.green(`  已取消：${removed.text}`) + "\n" : C.red(`  没有第 ${index} 个提醒`) + "\n",
          );
          return prompt();
        }

        case "/watch": {
          if (!arg) {
            out(C.dim("  用法：/watch <文件或目录路径>") + "\n");
            return prompt();
          }
          const target = path.isAbsolute(arg) ? arg : path.join(config.workspace, arg);
          const r = watcher.watch(target, activeThread, (e) => {
            const label =
              e.change === "gone"
                ? "已删除"
                : e.change === "appear"
                  ? "有变化（新建/重命名）"
                  : "已修改";
            printLine(C.yellow(`◉ [${e.item.threadId}] ${path.basename(e.item.target)} ${label}`));
            if (!streamingTaskId) prompt();
          });
          if (!r.ok) {
            out(C.red("  " + r.error) + "\n");
            return prompt();
          }
          out(
            C.green(`  ◉ 已监听 ${r.item.target}`) +
              C.dim("（/watches 查看，/unwatch 取消）") +
              "\n",
          );
          return prompt();
        }

        case "/watches": {
          const list = watcher.list();
          if (list.length === 0) {
            out(C.dim("  没有在监听的路径") + "\n");
            return prompt();
          }
          out("\n");
          list.forEach((w, i) => {
            out(`  ${i + 1}. ${w.target}  ${C.dim(`(${w.threadId})`)}` + "\n");
          });
          out(C.dim("  → /unwatch <序号> 取消") + "\n\n");
          return prompt();
        }

        case "/unwatch": {
          const index = Number(arg.trim());
          if (!Number.isInteger(index) || index <= 0) {
            out(C.dim("  用法：/unwatch <序号>，先用 /watches 查看") + "\n");
            return prompt();
          }
          const removed = watcher.unwatchByIndex(index);
          out(
            removed
              ? C.green(`  已停止监听 ${removed.target}`) + "\n"
              : C.red(`  没有第 ${index} 个监听`) + "\n",
          );
          return prompt();
        }

        case "/sessions": {
          const list = sessions.list();
          if (list.length === 0) {
            out(C.dim("  磁盘上还没有历史会话") + "\n");
            return prompt();
          }
          out("\n");
          for (const s of list.slice(0, 20)) {
            const when = new Date(s.updatedAt).toLocaleString("zh-CN", {
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
            });
            const mark = s.threadId === activeThread ? C.cyan("* ") : "  ";
            out(
              `${mark}${s.threadId.padEnd(16)} ${C.dim(when)}  ${C.dim(`${s.messages} 条`)}  ${s.preview}\n`,
            );
          }
          out(C.dim(`  → /resume <名字> 恢复；目录 ${path.join(ensureStateDir(), "sessions")}`) + "\n\n");
          return prompt();
        }

        case "/resume": {
          if (!arg) {
            out(C.dim("  用法：/resume <会话名>，先 /sessions 查看") + "\n");
            return prompt();
          }
          const history = router.getHistory(arg);
          if (history.length === 0) {
            out(C.red(`  没有名为 ${arg} 的历史会话`) + "\n");
            return prompt();
          }
          activeThread = arg;
          out(C.green(`  → 已恢复会话 ${arg}`) + C.dim(`（${history.length} 条对话）`) + "\n");
          for (const m of history.slice(-4)) {
            const who = m.role === "user" ? C.cyan("我") : C.green("助手");
            const text = (m.content ?? "").replace(/\n/g, " ").slice(0, 100);
            out(`  ${who}：${C.dim(text)}\n`);
          }
          out("\n");
          return prompt();
        }

        case "/planner": {
          if (!arg) {
            out(C.dim(`  当前：${router.getPlannerMode()}（off / heuristic / llm）`) + "\n");
            return prompt();
          }
          const mode = arg.trim().toLowerCase();
          if (mode !== "off" && mode !== "heuristic" && mode !== "llm") {
            out(C.red("  只支持 off / heuristic / llm") + "\n");
            return prompt();
          }
          router.setPlannerMode(mode);
          config.planner = mode;
          out(C.green(`  → 任务拆分：${mode}`) + C.dim("（仅本次运行，持久化请改 config.json）") + "\n");
          return prompt();
        }

        case "/router": {
          if (!arg) {
            out(
              C.dim(`  当前：${router.getMode()}（llm = 常驻模型调度 / program = 程序分发）`) +
                "\n",
            );
            return prompt();
          }
          const mode = arg.trim().toLowerCase();
          if (mode !== "llm" && mode !== "program") {
            out(C.red("  只支持 llm / program") + "\n");
            return prompt();
          }
          router.setMode(mode);
          config.router = mode;
          out(C.green(`  → 分发形态：${mode}`) + C.dim("（仅本次运行，持久化请改 config.json）") + "\n");
          return prompt();
        }

        case "/models": {
          const refresh = arg.trim() === "refresh" || arg.trim() === "--remote";
          const providerFilter =
            !refresh && arg.trim() ? arg.trim() : undefined;
          const providers = modelHub.listProviders();
          const roles = modelHub.getRoles();
          out("\n  " + C.bold("角色槽位（Role Routing）") + "\n");
          for (const r of MODEL_ROLES) {
            const chain = roles[r];
            const text = chain.length > 0 ? chain.join(C.dim(" → ")) : C.dim("（未配置）");
            out(`    ${r.padEnd(10)} ${text}\n`);
          }
          out("\n  " + C.bold("提供商（Providers）") + "\n");
          if (providers.length === 0) {
            out(C.dim("    （尚未配置任何提供商，当前使用离线模拟模型）\n"));
          } else {
            for (const p of providers) {
              const keyMark = p.hasKey ? C.green("已配密钥") : C.yellow("免密/未配密钥");
              out(
                `    ${p.name.padEnd(12)} ${C.dim(p.protocol.padEnd(19))} ${p.baseUrl}  ${keyMark}\n`,
              );
            }
          }
          const catalog = refresh
            ? await modelHub.discoverModels({ refresh: true })
            : modelHub.listConfiguredModels(providerFilter);
          if (catalog.length > 0) {
            out(`\n  ${C.bold(`可用模型（共 ${catalog.length} 个${refresh ? "，含远端发现" : ""}）`)}\n`);
            for (const m of catalog.slice(0, 30)) {
              const name = m.name && m.name !== m.id ? C.dim(` (${m.name})`) : "";
              const ctx = m.contextWindow ? C.dim(` · ${Math.round(m.contextWindow / 1000)}k`) : "";
              out(`    ${m.spec}${name}${ctx}\n`);
            }
            if (catalog.length > 30) {
              out(C.dim(`    …其余 ${catalog.length - 30} 个已省略\n`));
            }
          } else if (providers.length > 0 && !refresh) {
            out(C.dim("\n  提示：输入 /models refresh 向网关动态拉取完整模型目录\n"));
          }
          out("\n");
          return prompt();
        }

        case "/model": {
          const trimmed = arg.trim();
          if (!trimmed) {
            const bound = router.getThreadModel(activeThread);
            const smartChain = modelHub.getRoles().smart;
            out(
              `\n  当前会话 [${activeThread}]：${
                bound ? C.green(bound) + C.dim("（会话专属绑定）") : C.dim(`跟随默认 (${smartChain[0] ?? "mock"})`)
              }\n` +
                C.dim("  用法：\n") +
                C.dim("    /model <provider/model 或 reasoning/fast>   绑定当前会话的模型\n") +
                C.dim("    /model reset                                清除当前会话绑定\n") +
                C.dim("    /model <role> <主模型[,备选1,备选2]>        修改全局角色槽位（fast/smart/reasoning/vision/local）\n\n"),
            );
            return prompt();
          }
          if (trimmed === "reset" || trimmed === "default") {
            router.setThreadModel(activeThread, undefined);
            out(C.green(`  → 已清除会话 [${activeThread}] 的专属模型绑定，恢复跟随默认槽位`) + "\n");
            return prompt();
          }
          const parts = trimmed.split(/\s+/);
          if (parts.length >= 2 && isModelRole(parts[0])) {
            const role = parts[0];
            const chain = parts
              .slice(1)
              .join("")
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            try {
              const updated = modelHub.setRole(role, chain);
              out(C.green(`  → 全局槽位 ${role} 已切换为：${updated.join(" → ")}`) + "\n");
            } catch (err) {
              out(C.red(`  ${err instanceof Error ? err.message : String(err)}`) + "\n");
            }
            return prompt();
          }
          router.setThreadModel(activeThread, trimmed);
          out(C.green(`  → 会话 [${activeThread}] 已绑定模型/档位：${trimmed}`) + "\n");
          return prompt();
        }

        case "/usage": {
          const u = modelHub.getUsage();
          if (u.totalCalls === 0) {
            out(C.dim("  本次运行尚无模型调用记录") + "\n");
            return prompt();
          }
          out(
            `\n  累计调用 ${u.totalCalls} 次 · 错误 ${u.totalErrors} 次 · 容灾切换 ${u.totalFallbacks} 次` +
              ` · 共 ${u.totalTokens} tok（输入 ${u.inputTokens} / 输出 ${u.outputTokens}）\n`,
          );
          for (const m of u.byModel) {
            out(
              `    ${m.spec.padEnd(28)} ${String(m.calls).padStart(3)} 次  ` +
                `${C.dim(`${m.avgLatencyMs}ms`)}  ` +
                `${C.dim(`${m.totalTokens} tok`)}${
                  m.fallbacksFromHere ? C.yellow(`  (降级 ${m.fallbacksFromHere})`) : ""
                }\n`,
            );
          }
          out("\n");
          return prompt();
        }

        case "/persona": {
          const st = memoryStore.stats();
          const personas = memoryStore.list({ layer: "persona", limit: 40 });
          out(
            `\n  ${C.bold("它眼中的你（L1 核心画像）")}` +
              C.dim(
                `  · 画像 ${st.persona} 条 / 经历 ${st.episodic} 条 / 人物与偏好 ${st.semantic} 条 / 已归档旧习惯 ${st.superseded} 条`,
              ) +
              "\n",
          );
          if (personas.length === 0) {
            out(
              C.dim(
                "  （暂无核心画像，日常对话或纠偏时会自动沉淀；也可用 /memory add persona style/tone 先给结论）\n\n",
              ),
            );
            return prompt();
          }
          const srcLabel: Record<string, string> = {
            explicit: "本人交代",
            implicit: "对话提炼",
            steer: "纠偏学习",
            legacy: "旧档迁移",
          };
          for (const p of personas) {
            out(
              `    ${C.cyan(`[${p.category}]`.padEnd(11))} ${p.content}  ` +
                `${C.dim(`(${p.key} · ${srcLabel[p.source] ?? p.source} · ${p.id})`)}\n`,
            );
          }
          out(C.dim("\n  → /memory 查看全部，/memory history <key> 看习惯演变，/memory forget <id或key> 擦除\n\n"));
          return prompt();
        }

        case "/memory": {
          const trimmed = arg.trim();
          const [sub, ...subRest] = trimmed ? trimmed.split(/\s+/) : [""];
          const restText = subRest.join(" ").trim();

          if (sub === "search") {
            if (!restText) {
              out(C.dim("  用法：/memory search <关键词或问题>") + "\n");
              return prompt();
            }
            const hits = memoryStore.search({ query: restText, limit: 12 });
            if (hits.length === 0) {
              out(C.dim(`  没有搜到与「${restText}」相关的记忆`) + "\n");
              return prompt();
            }
            out("\n");
            for (const m of hits) {
              out(
                `  ${C.cyan(m.layer.padEnd(8))} ${m.key.padEnd(20)} ${m.content}  ${C.dim(`(${m.id})`)}\n`,
              );
            }
            out("\n");
            return prompt();
          }

          if (sub === "history") {
            if (!restText) {
              out(C.dim("  用法：/memory history <key 或 id>") + "\n");
              return prompt();
            }
            const chain = memoryStore.historyOf(restText);
            if (chain.length === 0) {
              out(C.dim(`  未找到「${restText}」的记忆记录`) + "\n");
              return prompt();
            }
            out(`\n  ${C.bold(`演化脉络：${chain[chain.length - 1].key}`)}\n`);
            chain.forEach((m, idx) => {
              const day = new Date(m.createdAt).toISOString().slice(0, 10);
              const mark = m.supersededBy ? C.dim("已演进") : C.green("当前生效");
              out(`    ${idx + 1}. [${day}] ${mark}  ${m.content}  ${C.dim(`(${m.id})`)}\n`);
            });
            out("\n");
            return prompt();
          }

          if (sub === "forget" || sub === "del" || sub === "delete") {
            if (!restText) {
              out(C.dim("  用法：/memory forget <记忆id 或 key>") + "\n");
              return prompt();
            }
            const removed = memoryStore.forget(restText);
            out(
              removed > 0
                ? C.green(`  → 已彻底擦除 ${removed} 条记忆`) + "\n"
                : C.yellow(`  未找到匹配的记忆「${restText}」`) + "\n",
            );
            return prompt();
          }

          if (sub === "add") {
            const [layerRaw, key, ...contentParts] = subRest;
            const content = contentParts.join(" ").trim();
            if (
              !key ||
              !content ||
              (layerRaw !== "persona" && layerRaw !== "episodic" && layerRaw !== "semantic")
            ) {
              out(C.dim("  用法：/memory add <persona|episodic|semantic> <key> <内容>") + "\n");
              return prompt();
            }
            const res = memoryStore.upsert({
              layer: layerRaw,
              key,
              content,
              source: "explicit",
              confidence: 1.0,
            });
            out(
              C.green(
                `  → 已写入 [${res.item.id}] ${res.item.layer}/${res.item.key}` +
                  (res.status === "superseded" ? "（旧记录已自动归档进演化链）" : ""),
              ) + "\n",
            );
            return prompt();
          }

          const layerFilter: MemoryLayer | undefined =
            sub === "persona" || sub === "episodic" || sub === "semantic" ? sub : undefined;
          if (sub && !layerFilter) {
            out(
              C.dim(
                "  用法：/memory [persona|episodic|semantic] | search <词> | history <key> | add <层> <key> <内容> | forget <id或key>",
              ) + "\n",
            );
            return prompt();
          }
          const items = memoryStore.list({ layer: layerFilter, limit: 25 });
          if (items.length === 0) {
            out(C.dim("  当前没有已存的个人记忆") + "\n");
            return prompt();
          }
          out("\n");
          for (const m of items) {
            out(
              `  ${C.cyan(m.layer.padEnd(8))} ${m.key.padEnd(22)} ${m.content}  ${C.dim(`(${m.id})`)}\n`,
            );
          }
          out(
            C.dim(
              `\n  数据库：${path.join(ensureStateDir(), "memory.db")} · /memory forget <id或key> 可随时删除\n\n`,
            ),
          );
          return prompt();
        }

        case "/todo":
        case "/todos": {
          const trimmed = arg.trim();
          if (trimmed.startsWith("done ")) {
            const target = trimmed.slice(5).trim();
            const done = todoStore.updateTodo(target, { status: "done" });
            out(
              done
                ? C.green(`  ✓ 已完成待办：${done.title}`) + "\n"
                : C.red(`  未找到待办 ${target}`) + "\n",
            );
            return prompt();
          }
          if (trimmed.startsWith("add ")) {
            const title = trimmed.slice(4).trim();
            if (!title) {
              out(C.dim("  用法：/todos add <待办标题>") + "\n");
              return prompt();
            }
            const item = todoStore.addTodo({ title });
            out(C.green(`  + 已添加待办 [${item.id}]：${item.title}`) + "\n");
            return prompt();
          }
          const items = todoStore.listTodos({ status: trimmed === "all" ? undefined : "open" });
          if (items.length === 0) {
            out(C.dim("  没有未完成的待办事项（可直接跟助理说“加个待办…”，或用 /todos add <标题>）") + "\n");
            return prompt();
          }
          out("\n");
          items.forEach((t, i) => {
            const pri =
              t.priority === "high" ? C.red("高") : t.priority === "low" ? C.dim("低") : C.yellow("中");
            const due = t.dueAt ? C.dim(` · 截止 ${t.dueAt}`) : "";
            const st = t.status === "done" ? C.green("✓") : `${i + 1}.`;
            out(`  ${st} [${pri}/${t.domain}] ${t.title}${due}  ${C.dim(`(${t.id})`)}\n`);
          });
          out(C.dim("  → /todos done <序号> 标记完成 · /todos all 查看含已完成\n\n"));
          return prompt();
        }

        case "/goals": {
          const goals = todoStore.listGoals();
          if (goals.length === 0) {
            out(C.dim("  暂无长期目标（可直接跟助理说“帮我立个目标…”）") + "\n");
            return prompt();
          }
          out("\n");
          for (const g of goals) {
            const bar = `${g.progress}%`.padStart(4);
            const target = g.targetDate ? C.dim(` → ${g.targetDate}`) : "";
            out(`  ${C.cyan(bar)} [${g.domain}/${g.status}] ${g.title}${target}  ${C.dim(`(${g.id})`)}\n`);
          }
          out("\n");
          return prompt();
        }

        case "/log": {
          const cat = arg.trim() || undefined;
          const logs = todoStore.listQuickLogs({ category: cat, days: 14 });
          if (logs.length === 0) {
            out(C.dim("  近 14 天暂无随手记（可直接说“记一笔午饭 35 元”或“夜跑 5 公里”）") + "\n");
            return prompt();
          }
          out("\n");
          for (const l of logs) {
            const dt = new Date(l.happenedAt).toISOString().slice(0, 10);
            const val = l.amount !== undefined ? C.yellow(` ${l.amount}${l.unit ?? ""}`) : "";
            out(`  ${C.dim(dt)} ${C.cyan(`#${l.category}`)}${val}  ${l.summary}\n`);
          }
          out("\n");
          return prompt();
        }

        case "/vaults": {
          const mounts = vaults.listMounts();
          const allSkills = skills.list();
          out(`\n  ${C.bold("已挂载个人知识库（Vaults）")}\n`);
          if (mounts.length === 0) {
            out(C.dim("    （未挂载，可在 ~/.pocketagent/config.json 的 vaults 数组中配置笔记目录）\n"));
          } else {
            for (const m of mounts) {
              const st = m.exists ? C.green(m.mode) : C.red("路径不存在");
              out(`    ${m.name.padEnd(12)} ${st}  ${m.path}\n`);
            }
          }
          out(`\n  ${C.bold(`个人技能包（Skills，共 ${allSkills.length} 个）`)}\n`);
          if (allSkills.length === 0) {
            out(C.dim(`    （可在 ${path.join(ensureStateDir(), "skills")} 放置 .md 工作流模板）\n`));
          } else {
            for (const s of allSkills) {
              out(`    ${C.cyan(s.name.padEnd(16))} ${s.description}\n`);
            }
          }
          out("\n");
          return prompt();
        }

        case "/mcp": {
          const srvs = mcpHub.listServers();
          if (srvs.length === 0) {
            out(C.dim("  未配置外部 MCP 服务（可在 ~/.pocketagent/config.json 的 mcpServers 中添加）") + "\n");
            return prompt();
          }
          out("\n");
          for (const s of srvs) {
            out(`  ${C.bold(s.server)} ${C.dim(`[默认权限=${s.trust}]`)} · 工具 ${s.tools.length} 个\n`);
            for (const t of s.tools) out(`    - ${C.dim(t)}\n`);
          }
          out("\n");
          return prompt();
        }

        case "/briefing":
        case "/review": {
          const kind = cmd === "/review" ? "evening" : "morning";
          const polish = arg.trim() === "ai" || !modelHub.isMock;
          const report = await butler.generateBriefing(kind, { polish });
          out(`\n${report.body}\n\n`);
          return prompt();
        }

        case "/quiet": {
          const val = arg.trim();
          if (!val) {
            const st = butler.getStatus();
            const qh = st.quietHours ? `${st.quietHours.start} ~ ${st.quietHours.end}` : "已关闭";
            out(
              `\n  免打扰时段：${C.cyan(qh)} · 早报 ${st.morningBriefingTime || "关"} · 晚复盘 ${st.eveningReviewTime || "关"}\n` +
                `  静默收件箱积压：${st.deferredCount} 条（下次早报自动汇总）\n` +
                C.dim("  用法：/quiet 23:00-08:00  或  /quiet off\n\n"),
            );
            return prompt();
          }
          if (val === "off") {
            butler.configure({ quietHours: false });
            out(C.green("  → 已关闭免打扰时段") + "\n");
            return prompt();
          }
          const m = val.match(/^(\d{1,2}:\d{2})\s*[-~]\s*(\d{1,2}:\d{2})$/);
          if (!m) {
            out(C.red("  格式示例：/quiet 23:00-08:00 或 /quiet off") + "\n");
            return prompt();
          }
          butler.configure({ quietHours: { start: m[1], end: m[2] } });
          out(C.green(`  → 免打扰时段已设为 ${m[1]} ~ ${m[2]}`) + "\n");
          return prompt();
        }

        case "/tasks": {
          const running = router.listTasks().filter((t) => !t.hidden);
          const interrupted = router.listInterrupted();
          if (running.length === 0 && interrupted.length === 0) {
            out(C.dim("  没有任务记录") + "\n");
            return prompt();
          }
          out("\n");
          // 序号与 /cancel、/steer 一致：只给正在跑的编号，别的只用标记区分。
          // 否则用户看到 /tasks 里的 1、2、3，去 /cancel 1 却取消了另一个任务。
          const runningIds = router
            .listTasks()
            .filter((t) => t.status === "running" && !t.hidden)
            .map((t) => t.id);
          for (const { task: t, view } of router.stages().filter((x) => !x.task.hidden)) {
            const color =
              view.stage === "failed"
                ? C.red
                : view.stage === "working" || view.stage === "background"
                  ? C.yellow
                  : view.stage === "queued"
                    ? C.dim
                    : view.stage === "stopped"
                      ? C.dim
                      : C.green;
            const idx = runningIds.indexOf(t.id);
            const num = idx >= 0 ? `${idx + 1}` : "·";
            const modelTag = t.modelUsed ? C.dim(` <${t.modelUsed}>`) : "";
            out(
              `  ${num} ${color(view.label.padEnd(4))} [${t.threadId}]${modelTag} ${t.goal.slice(0, 40)}` +
                C.dim(` — ${view.waitingFor}`) +
                "\n",
            );
          }
          interrupted.forEach((t, i) => {
            out(
              `  ${C.yellow("interrupted".padEnd(11))} ${i + 1}. [${t.threadId}] ${t.goal.slice(0, 50)}` +
                "\n",
            );
          });
          if (interrupted.length > 0) out(C.dim("  → /retry <序号> 重跑中断的任务") + "\n");
          if (runningIds.length > 0) {
            out(C.dim("  → 序号用于 /cancel <序号> 和 /steer <序号> <一句话>") + "\n");
          }
          out("\n");
          return prompt();
        }

        case "/retry": {
          if (!arg) {
            out(C.dim("  用法：/retry <序号>，先用 /tasks 查看") + "\n");
            return prompt();
          }
          const task = router.retry(arg.trim(), {
            onToolEvent: renderTool,
            registry: toolRegistry,
            permissions,
            toolContext,
            maxSteps: config.maxToolSteps,
          });
          if (!task) {
            out(C.red(`  没有第 ${arg} 个中断任务`) + "\n");
            return prompt();
          }
          pendingTasks.add(task.id);
          out(C.green(`  ↻ 已重跑 [#${task.threadId}] ${task.goal.slice(0, 50)}`) + "\n");
          return prompt();
        }

        case "/cancel": {
          const running = router.listTasks().filter((t) => t.status === "running" && !t.hidden);
          const pick = arg
            ? running.find((t) => t.id === arg.trim()) ?? running[Number(arg) - 1]
            : running[0];
          if (!pick) {
            out(C.dim("  没有正在跑的任务") + "\n");
            return prompt();
          }
          const ok = router.abortTask(pick.id, "用户手动取消");
          out(
            ok
              ? C.green(`  已取消 ${pick.id.slice(0, 16)}…`) + "\n"
              : C.red("  该任务已结束，无需取消") + "\n",
          );
          return prompt();
        }

        case "/steer": {
          const [which, ...rest] = arg.trim().split(/\s+/);
          const note = rest.join(" ").trim();
          const running = router.listTasks().filter((t) => t.status === "running" && !t.hidden);
          const pick = which
            ? running.find((t) => t.id === which) ?? running[Number(which) - 1]
            : running[running.length - 1];
          if (!note) {
            out(C.dim("  用法：/steer <序号或任务 id> <要纠正的一句话>") + "\n");
            return prompt();
          }
          if (!pick) {
            out(C.dim("  没有正在跑的任务可纠正") + "\n");
            return prompt();
          }
          const ok = router.guideTask(pick.id, note);
          out(
            ok
              ? C.green(`  已注入给 ${pick.id.slice(0, 16)}…（下一步生效）`) + "\n"
              : C.red("  该任务已结束，没赶上") + "\n",
          );
          return prompt();
        }

        case "/intake": {
          const rows = router.recentIntake(12);
          if (rows.length === 0) {
            out(C.dim("  还没有事件经过准入闸（CLI 里直接输入的内容不经过它）") + "\n");
            return prompt();
          }
          const mark: Record<string, string> = {
            accept: C.green("收下"),
            stop: C.yellow("只记"),
            ignore: C.dim("丢弃"),
            unavailable: C.red("不可用"),
          };
          rows.forEach((d) => {
            const when = new Date(d.at).toLocaleTimeString("zh-CN", { hour12: false });
            const tag = mark[d.decision] ?? d.decision;
            const who = d.threadId ? ` @${d.threadId}` : "";
            const would = d.wouldAccept ? C.dim("（本会接受）") : "";
            out(`  ${C.dim(when)} ${tag}${would}${who} ${C.dim(d.strength)} ${d.reason}\n`);
          });
          return prompt();
        }

        case "/drafts": {
          const list = router.drafts.list();
          if (list.length === 0) {
            out(C.dim("  没有草稿（投机执行只在规则声明 speculative 时发生）") + "\n");
            return prompt();
          }
          for (const d of list) {
            const tag = d.status === "ready" ? C.green("等确认") : d.status === "running" ? C.yellow("在跑") : C.dim(d.status);
            out(`  ${d.id} ${tag} [${d.threadId}] ${d.goal.slice(0, 44)}\n`);
          }
          out(C.dim("  → /adopt <草稿id> 转正，/drop <草稿id> 丢掉") + "\n");
          return prompt();
        }

        case "/adopt": {
          const id = arg.trim();
          if (!id) {
            out(C.dim("  用法：/adopt draft_1") + "\n");
            return prompt();
          }
          const r = router.adoptDraft(id);
          out(r.ok ? C.green(`  已采用 ${id}`) + "\n" : C.red(`  ${r.reason}`) + "\n");
          return prompt();
        }

        case "/drop": {
          const id = arg.trim();
          if (!id) {
            out(C.dim("  用法：/drop draft_1") + "\n");
            return prompt();
          }
          const r = router.dropDraft(id);
          out(r.ok ? C.green(`  已丢掉 ${id}`) + "\n" : C.red(`  ${r.reason}`) + "\n");
          return prompt();
        }

        case "/exit":
        case "/quit": {
          closed = true;
          butler.stop();
          scheduler.stopTimers();
          watcher.clear();
          watchdog.stop();
          void (async () => {
            await drain("等待");
            await mcpHub.closeAll();
            await memoryExtractor?.flush();
            // 退出前把最后一次快照刷完：留一份只在内存里的任务表等于没存
            if (taskStore instanceof StateTaskStore) await taskStore.flush();
            // 停掉维护定时器并终止所有还在跑的后台作业（含进程组），别把孙进程留在系统里
            router.dispose();
            memoryStore.close();
            todoStore.close();
            out(C.dim("  再见。") + "\n");
            saveHistory(rl.history);
            rl.close();
            process.exit(0);
          })();
          return;
        }

        default:
          out(C.dim(`  未知命令 ${cmd}，输入 /help 查看`) + "\n");
          return prompt();
      }
    }

    submit(input);
  });
  // Ctrl+C：空行时提示两次退出，有内容时只清空当前行
  let lastSigint = 0;
  rl.on("SIGINT", () => {
    if (approvalResolver) {
      finishApproval("deny");
      return;
    }
    if (rl.line && rl.line.length > 0) {
      clearLine();
      rl.write(null, { ctrl: true, name: "u" });
      return prompt();
    }
    const now = Date.now();
    if (now - lastSigint < 1500) {
      closed = true;
      saveHistory(rl.history);
      rl.close();
      process.exit(0);
    }
    lastSigint = now;
    out("\n" + C.dim("  再按一次 Ctrl+C 退出，或输入 /exit") + "\n");
    prompt();
  });

  rl.on("close", () => {
    closed = true;
    saveHistory(rl.history);
    void (async () => {
      await drain();
      butler.stop();
      scheduler.stopTimers();
      await mcpHub.closeAll();
      await memoryExtractor?.flush();
      // 同上：回收 Router 的维护定时器与后台作业进程组
      router.dispose();
      memoryStore.close();
      todoStore.close();
      out("\n");
      process.exit(0);
    })();
  });

  prompt();
}

function firstLine(s: string | undefined): string {
  if (!s) return "";
  return s.split("\n")[0].slice(0, 160);
}

/** 入口分发：`pocketagent serve` 起 HTTP 入口，其余进交互终端 */
const command = process.argv[2];
if (command === "serve") {
  const { runServe } = await import("./serve.js");
  await runServe(process.argv.slice(3));
} else if (command === "node") {
  const { runNodeCommand } = await import("./node-bridge.js");
  await runNodeCommand(process.argv.slice(3));
} else {
  await main();
}
