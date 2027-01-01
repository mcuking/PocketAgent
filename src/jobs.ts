/**
 * 后台作业 —— 全双工交互的地基
 *
 * 经典 ReAct Loop 里 run() 是同步的：命令跑多久，会话就卡多久，期间用户说什么都
 * 听不进去。这里把「耗时的命令」从一次工具调用改成一次作业：
 *
 *  - start()  立刻返回作业 id（会话拿到 Started，不阻塞）；
 *  - 作业在后台跑，输出持续累积；
 *  - 跑完之后由上层把它作为一条新事件投回会话，模型再决定下一步；
 *  - stop()   主动终止跑偏或太久没结果的作业。
 *
 * 只做执行与状态，不做投递：投递方式（事件、回调、SSE）由上层决定。
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type JobStatus = "running" | "done" | "failed" | "stopped";

/** 后台作业的默认时间预算。与「同步工具调用等人」的上限是两件事，别混用 */
export const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000;

export interface JobInfo {
  id: string;
  command: string;
  cwd: string;
  /** 谁发起的：router = 调度层自己动手，worker = 某个执行任务 */
  owner?: string;
  /** 发起该命令时所归属的前端用户会话（避免回调时丢失会话归属落回 default） */
  threadId?: string;
  /** 这条作业的时间预算（毫秒），超时即终止。记下来是为了事后能核对预算是否合适 */
  timeoutMs: number;
  status: JobStatus;
  /** 已累积输出（stdout + stderr 交错） */
  output: string;
  /** 进程退出码；未结束或被杀时为 null */
  code: number | null;
  startedAt: number;
  endedAt?: number;
  /** 是否因超时被终止 */
  timedOut?: boolean;
  /** 结果是否已被发起方取走（没取走的要由上层补投，不能烂在内存里） */
  consumed?: boolean;
}

export interface StartJobOptions {
  cwd: string;
  /** 发起方标记，用于把结果投回正确的会话 */
  owner?: string;
  /** 关联的前端用户会话（owner=router 时用于精准回投到原提问会话） */
  threadId?: string;
  /** 超时后自动终止，默认 60s */
  timeoutMs?: number;
  /** 单个作业保留的输出上限（字符），防止撑爆上下文 */
  maxOutput?: number;
  /** 输出中有新内容时回调（SSE / CLI 实时显示用） */
  onOutput?: (chunk: string) => void;
}

interface JobRecord extends JobInfo {
  child?: ChildProcess;
  timer?: NodeJS.Timeout;
  maxOutput: number;
  onOutput?: (chunk: string) => void;
}

const DEFAULT_MAX_OUTPUT = 20_000;

/** 一个等待者：match 决定「这个作业关不关我事」，不匹配的要留着继续等 */
interface Waiter {
  match?: (job: JobInfo) => boolean;
  resolve: (job: JobInfo | undefined) => void;
}

export class JobManager {
  private jobs = new Map<string, JobRecord>();
  private seq = 0;
  /** POSIX 下让子进程自成进程组首领，终止时整组 SIGKILL，孙进程不逃脱 */
  private readonly useProcessGroup = process.platform !== "win32";
  /** 有作业结束时唤醒等待者（worker 的「等结果」分支靠它） */
  private waiters: Waiter[] = [];
  /** 作业结束的全局订阅（Router 用它把结果变成一条事件） */
  private settleListeners = new Set<(job: JobInfo) => void>();

  /** 订阅作业结束事件；返回取消函数 */
  onSettled(listener: (job: JobInfo) => void): () => void {
    this.settleListeners.add(listener);
    return () => this.settleListeners.delete(listener);
  }

  /** 启动一个后台命令，立即返回 */
  start(command: string, opts: StartJobOptions): JobInfo {
    const id = `job_${Date.now()}_${this.seq++}`;
    const record: JobRecord = {
      id,
      command,
      cwd: opts.cwd,
      owner: opts.owner,
      threadId: opts.threadId,
      timeoutMs: opts.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
      status: "running",
      output: "",
      code: null,
      startedAt: Date.now(),
      maxOutput: opts.maxOutput ?? DEFAULT_MAX_OUTPUT,
      onOutput: opts.onOutput,
      consumed: false,
    };
    this.jobs.set(id, record);

    const child = spawn(command, {
      cwd: opts.cwd,
      shell: "/bin/bash",
      stdio: ["ignore", "pipe", "pipe"],
      detached: this.useProcessGroup,
    });
    record.child = child;

    const append = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (record.output.length < record.maxOutput) {
        record.output += text.slice(0, record.maxOutput - record.output.length);
      }
      record.onOutput?.(text);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    const finish = (status: JobStatus, code: number | null) => {
      if (record.status !== "running") return;
      record.status = status;
      record.code = code;
      record.endedAt = Date.now();
      if (record.timer) clearTimeout(record.timer);
      this.settle(record);
    };

    child.on("error", (err) => {
      record.output += `\n启动失败：${err.message}`;
      finish("failed", null);
    });
    child.on("close", (code) => finish(code === 0 ? "done" : "failed", code));

    const timeout = opts.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    record.timeoutMs = timeout;
    if (timeout > 0) {
      record.timer = setTimeout(() => {
        if (record.status !== "running") return;
        record.timedOut = true;
        record.output += `\n（超时 ${timeout}ms，已终止）`;
        this.killChild(record.child);
        finish("failed", null);
      }, timeout);
      record.timer.unref?.();
    }

    return this.info(record)!;
  }

  /** 主动终止；返回是否命中一个在跑的作业 */
  /** 终止作业。`reason` 会写进输出，让"谁掐的、为什么"留在结果里 */
  stop(id: string, reason = "已手动终止"): boolean {
    const record = this.jobs.get(id);
    if (!record || record.status !== "running") return false;
    record.output += `\n（${reason}）`;
    this.killChild(record.child);
    record.status = "stopped";
    record.endedAt = Date.now();
    if (record.timer) clearTimeout(record.timer);
    this.settle(record);
    return true;
  }

  /**
   * 终止子进程。POSIX 下子进程是进程组首领（detached），先整组 SIGKILL，
   * 孙进程一并带走；进程组已随子进程退出而消失时 kill(-pid) 抛 ESRCH，
   * 属正常竞态，忽略后兜底只杀直接子进程。
   */
  private killChild(child?: ChildProcess): void {
    if (this.useProcessGroup && child?.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
        return;
      } catch {
        // 子进程刚退出，进程组已不存在；走兜底
      }
    }
    try {
      child?.kill("SIGKILL");
    } catch {
      // 进程已退出，无需再杀
    }
  }

  /** 全部作业的概要（不含完整输出，避免一次塞满上下文） */
  list(): JobInfo[] {
    return [...this.jobs.values()].map((r) => this.info(r)!);
  }

  get(id: string): JobInfo | undefined {
    const record = this.jobs.get(id);
    return record ? this.info(record) : undefined;
  }

  /** 还在跑的作业数 */
  get pending(): number {
    for (const record of this.jobs.values()) if (record.status === "running") return 1;
    return 0;
  }

  /** 标记「这个结果已经被发起方消费」，避免上层重复汇报 */
  claim(id: string): void {
    const record = this.jobs.get(id);
    if (record) record.consumed = true;
  }

  get runningCount(): number {
    let n = 0;
    for (const record of this.jobs.values()) if (record.status === "running") n++;
    return n;
  }

  /**
   * 等下一个作业结束。用于「模型没有别的活可干，只能等后台结果」的分支。
   * 传 timeoutMs 时到点返回 undefined，避免无限挂住。
   *
   * match 是必须的语义：多个任务并行时，任何作业结束都会走到这里，
   * 不筛就会「别人的命令结束把我叫醒」，醒来发现没有自己的结果，于是
   * 提前收尾——任务标成完成、自己的命令还在后台跑、结果永远没人收。
   *
   * signal 是任务级中止：任务被取消时立刻唤醒返回 undefined，
   * 而不是空等到超时或某个不相干的作业结束。
   */
  waitNext(
    timeoutMs?: number,
    match?: (job: JobInfo) => boolean,
    signal?: AbortSignal,
  ): Promise<JobInfo | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    if (this.runningCount === 0) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const onAbort = () => {
        // 中止也只摘掉自己，别人的等待不能受影响
        this.waiters = this.waiters.filter((w) => w !== waiter);
        if (timer) clearTimeout(timer);
        resolve(undefined);
      };
      const waiter: Waiter = {
        match,
        resolve: (job) => {
          if (timer) clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(job);
        },
      };
      this.waiters.push(waiter);
      const timer = timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            // 到点只摘掉自己，别人的等待不能受影响
            this.waiters = this.waiters.filter((w) => w !== waiter);
            signal?.removeEventListener("abort", onAbort);
            resolve(undefined);
          }, timeoutMs)
        : undefined;
      timer?.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** 清掉已结束的作业（默认保留最近 50 条便于回看） */
  prune(keep = 50): void {
    const finished = [...this.jobs.values()].filter((r) => r.status !== "running");
    for (const record of finished.slice(0, Math.max(0, finished.length - keep))) {
      this.jobs.delete(record.id);
    }
  }

  /** 进程退出或测试收尾：杀掉所有还在跑的作业 */
  dispose(): void {
    for (const record of this.jobs.values()) {
      if (record.status === "running") {
        this.killChild(record.child);
        record.status = "stopped";
        record.endedAt = Date.now();
      }
      if (record.timer) clearTimeout(record.timer);
    }
    this.jobs.clear();
    this.waiters = [];
  }

  private settle(record: JobRecord): void {
    const snapshot = this.info(record)!;
    // 只唤醒「关心这个作业」的等待者；其余原样留着，等自己的作业结束
    const hit: Waiter[] = [];
    const rest: Waiter[] = [];
    for (const w of this.waiters) {
      if (!w.match || w.match(snapshot)) hit.push(w);
      else rest.push(w);
    }
    this.waiters = rest;
    for (const listener of this.settleListeners) {
      try {
        listener(snapshot);
      } catch {
        // 订阅方异常不能影响作业收尾
      }
    }
    for (const w of hit) w.resolve(snapshot);
    // 常驻进程不能把作业表当无底洞：结果被取走的、或已结束总量超线时顺手裁剪
    let finishedCount = 0;
    for (const r of this.jobs.values()) if (r.status !== "running") finishedCount++;
    if (record.consumed || finishedCount > 100) this.prune(100);
  }

  private info(record: JobRecord): JobInfo | undefined {
    return {
      id: record.id,
      command: record.command,
      cwd: record.cwd,
      owner: record.owner,
      threadId: record.threadId,
      timeoutMs: record.timeoutMs,
      status: record.status,
      output: record.output,
      code: record.code,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      timedOut: record.timedOut,
      consumed: record.consumed,
    };
  }
}

/** 把作业结果渲染成一条可注入会话的简讯（Inline 概要，细节仍在作业里） */
export function renderJobEvent(job: JobInfo, clip = 1200): string {
  const head =
    job.status === "done"
      ? `后台命令已完成：${job.command}`
      : job.status === "stopped"
        ? `后台命令已终止：${job.command}`
        : job.timedOut
          ? `后台命令超时被终止（超过时间预算）：${job.command}`
          : `后台命令失败（退出码 ${job.code ?? "未知"}）：${job.command}`;
  const body =
    job.output.length > clip
      ? `${job.output.slice(0, clip)}…（共 ${job.output.length} 字，用 job_output 取全文）`
      : job.output || "（无输出）";
  return `${head}\n作业=${job.id} 目录=${path.basename(job.cwd) || job.cwd}\n${body}`;
}

/** 输出落盘（作业输出可能很长，会话只留引用） */
export function writeJobLog(dir: string, job: JobInfo): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${job.id}.log`);
  fs.writeFileSync(file, job.output, "utf8");
  return file;
}
