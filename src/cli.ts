/**
 * PocketAgent 交互式 CLI
 *
 * 常驻对话终端：输入问题回车即可看到流式回复；支持多会话并行，
 * 切到别的会话时，原会话的任务继续在后台推进，完成后会提示。
 *
 * 命令：
 *   /new [名字]     新建会话并切换
 *   /use <名字>     切换会话
 *   /threads        列出会话及状态
 *   /help           帮助
 *   /exit           退出（会等未完成任务收尾）
 */

import readline from "node:readline";
import {
  Router,
  ReActWorker,
  DeepSeekLLM,
  InMemoryLongTerm,
  InMemoryWorking,
  type ChatMessage,
  type LLM,
  type Task,
} from "./index.js";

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

/** 无 key 时的降级模型：保证 CLI 在任何环境下都能完整演示交互 */
class MockLLM implements LLM {
  async complete(messages: ChatMessage[]): Promise<string> {
    const q = messages[messages.length - 1]?.content ?? "";
    return `（模拟模型）收到：「${q}」。\n配置 DEEPSEEK_API_KEY 后即可得到真实回答。`;
  }
  async stream(messages: ChatMessage[], onDelta: (d: string) => void): Promise<string> {
    const full = await this.complete(messages);
    for (const ch of full) {
      onDelta(ch);
      await new Promise((r) => setTimeout(r, 10));
    }
    return full;
  }
}

function pickLLM(): { llm: LLM; label: string } {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return { llm: new MockLLM(), label: "模拟模型（未配置 DEEPSEEK_API_KEY）" };
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-chat";
  return {
    llm: new DeepSeekLLM({ apiKey, baseUrl: process.env.DEEPSEEK_BASE_URL, model }),
    label: `${model} @ ${process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com/v1"}`,
  };
}

function main() {
  const { llm, label } = pickLLM();

  const router = new Router({
    llm,
    longTerm: new InMemoryLongTerm(),
    working: new InMemoryWorking(),
    workers: [1, 2, 3].map((i) => new ReActWorker(`w${i}`)),
    maxActiveThreads: 6,
  });

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY === true,
  });

  let activeThread = "default";
  let threadSeq = 0;
  let closed = false;
  /** 正在前台流式打印的 task id（这类任务的文本已边生成边输出，不再整段重打） */
  let streamingTaskId: string | null = null;
  /** 未完成任务，用于 /exit 等待 */
  const pendingTasks = new Set<string>();
  /** 后台会话产出的结果，切过去时展示 */
  const inbox = new Map<string, string>();

  const out = (s: string) => process.stdout.write(s);

  const clearLine = () => {
    if (process.stdout.isTTY) {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
    }
  };

  const prompt = () => {
    if (closed) return;
    rl.setPrompt(`${C.cyan(activeThread)} › `);
    rl.prompt();
  };

  /** 统一处理任务完成：三种情况分别呈现 */
  const onDone = (task: Task) => {
    pendingTasks.delete(task.id);

    // 1) 前台流式任务：文本已经逐字输出，只需换行并恢复提示符
    if (task.id === streamingTaskId) {
      streamingTaskId = null;
      clearLine();
      if (task.status === "failed") out(C.red(`请求失败：${task.result}`) + "\n");
      else if (!task.result) out(C.dim("（没有返回内容）") + "\n");
      out("\n");
      return prompt();
    }

    // 2) 当前会话的后台任务：直接打印完整结果
    if (task.threadId === activeThread) {
      clearLine();
      out(C.green(`${task.threadId} › `) + (task.result ?? "") + "\n\n");
      return prompt();
    }

    // 3) 其他会话：存起来并提示，不打断前台
    inbox.set(task.threadId, task.result ?? "");
    clearLine();
    out(C.yellow("↩ ") + C.dim(`[${task.threadId}] 已完成，/use ${task.threadId} 查看`) + "\n");
    if (!streamingTaskId) prompt();
  };

  router.onTaskChange((task) => {
    if (task.status === "done" || task.status === "failed") onDone(task);
  });

  const submit = (text: string) => {
    const thread = activeThread;
    const isForeground = streamingTaskId === null;

    if (isForeground) {
      clearLine();
      out(C.dim("思考中…"));
    }

    let first = true;
    const task = router.submit(text, thread, {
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
  };

  const banner = [
    "",
    "  " + C.bold("PocketAgent") + C.dim(" · Super-agent 个人助理"),
    C.dim(`  模型：${label}`),
    C.dim("  直接输入问题回车；/help 查看命令"),
    "",
  ].join("\n");
  out(banner + "\n");

  rl.on("line", (line) => {
    const input = line.trim();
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
              C.dim("  /use <名字>   切换会话（保留该会话的历史上下文）"),
              C.dim("  /threads      列出会话及状态"),
              C.dim("  /exit         退出（等未完成任务收尾）"),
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

        case "/exit":
        case "/quit": {
          closed = true;
          void (async () => {
            if (pendingTasks.size > 0) {
              out(C.dim(`  等待 ${pendingTasks.size} 个任务收尾…`) + "\n");
              while (pendingTasks.size > 0) {
                await new Promise((r) => setTimeout(r, 100));
              }
            }
            out(C.dim("  再见。") + "\n");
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

  rl.on("close", () => {
    closed = true;
    // 管道输入结束时也要等任务跑完，否则回复会被截断
    void (async () => {
      while (pendingTasks.size > 0) {
        await new Promise((r) => setTimeout(r, 100));
      }
      out("\n");
      process.exit(0);
    })();
  });

  prompt();
}

main();
