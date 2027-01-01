/**
 * 回归：并行任务下「等后台结果」不能等错人
 *
 * 线上症状：用户问「查看存储情况」，命令一条条在跑，最后什么都没汇报，
 * Router 还声称「结果在后台跑」。根因是 waitNext 的全局唤醒：
 * 任何作业结束都会把所有人叫醒（并把等待列表清空），于是 Worker 被
 * 别人的作业唤醒 → 没有自己的结果 → 提前收尾成「后台作业仍在运行」，
 * 自己的命令还在跑，输出再也没人消费。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { JobManager } from "../src/jobs.js";

let tmpDirs: string[] = [];
function tmpWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-jobs-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

describe("JobManager.waitNext 只唤醒关心的人", () => {
  it("别人的作业结束不会把我叫醒", async () => {
    const jobs = new JobManager();
    const dir = tmpWorkspace();
    const mine = jobs.start("sleep 0.35 && echo mine", { cwd: dir, timeoutMs: 5000 });
    const other = jobs.start("echo other", { cwd: dir, timeoutMs: 5000 });

    // 等「我的」作业；other 会先结束，不该让它命中
    const got = await jobs.waitNext(2000, (j) => j.id === mine.id);
    expect(got?.id).toBe(mine.id);
    expect(got?.output).toContain("mine");
    expect(got?.id).not.toBe(other.id);
    jobs.dispose();
  });

  it("不匹配的等待者会被留下，等自己的作业结束再兑现", async () => {
    const jobs = new JobManager();
    const dir = tmpWorkspace();
    const slow = jobs.start("sleep 0.3 && echo slow", { cwd: dir, timeoutMs: 5000 });
    const fast = jobs.start("echo fast", { cwd: dir, timeoutMs: 5000 });

    const slowWaiter = jobs.waitNext(3000, (j) => j.id === slow.id);
    const fastWaiter = jobs.waitNext(3000, (j) => j.id === fast.id);
    const [a, b] = await Promise.all([slowWaiter, fastWaiter]);
    expect(a?.id).toBe(slow.id);
    expect(b?.id).toBe(fast.id);
    jobs.dispose();
  });

  it("超时到点只摘掉自己，不牵连别人的等待", async () => {
    const jobs = new JobManager();
    const dir = tmpWorkspace();
    const job = jobs.start("sleep 0.4 && echo late", { cwd: dir, timeoutMs: 5000 });

    const timedOut = await jobs.waitNext(50, (j) => j.id === job.id);
    expect(timedOut).toBeUndefined();

    // 同一个作业还在跑，重新等仍然能等到
    const got = await jobs.waitNext(3000, (j) => j.id === job.id);
    expect(got?.id).toBe(job.id);
    jobs.dispose();
  });

  it("没有在跑的作业时立即返回，不挂住", async () => {
    const jobs = new JobManager();
    const started = Date.now();
    expect(await jobs.waitNext(5000, () => true)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(100);
  });
});

describe("JobManager.waitNext 响应 AbortSignal", () => {
  it("任务中止时立即返回 undefined，不空等超时", async () => {
    const jobs = new JobManager();
    const dir = tmpWorkspace();
    jobs.start("sleep 10", { cwd: dir, timeoutMs: 30_000 });
    const ctrl = new AbortController();
    const started = Date.now();
    const waiting = jobs.waitNext(10_000, undefined, ctrl.signal);
    setTimeout(() => ctrl.abort(), 50);
    expect(await waiting).toBeUndefined();
    // 10s 的超时被信号抢先在 200ms 内唤醒
    expect(Date.now() - started).toBeLessThan(200);
    jobs.dispose();
  });

  it("信号已中止时直接返回，不登记等待", async () => {
    const jobs = new JobManager();
    const dir = tmpWorkspace();
    jobs.start("sleep 10", { cwd: dir, timeoutMs: 30_000 });
    const ctrl = new AbortController();
    ctrl.abort();
    const started = Date.now();
    expect(await jobs.waitNext(10_000, undefined, ctrl.signal)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(100);
    jobs.dispose();
  });
});

describe("进程组清理与作业自动裁剪", () => {
  // POSIX 下 spawn(detached: true) 让子进程自成进程组，stop 整组 SIGKILL；
  // Windows 无进程组语义，只杀直接子进程，该用例跳过。
  it.skipIf(process.platform === "win32")(
    "stop 会连同派生的后台孙进程一起终止",
    async () => {
      const jobs = new JobManager();
      const dir = tmpWorkspace();
      const marker = path.join(dir, "grandchild-fired");
      // 孙进程脱离直接子进程（bash）存活：若只杀直接子进程，孙进程到点仍会写出 marker
      const job = jobs.start(`(sleep 0.4; touch "${marker}") & wait`, {
        cwd: dir,
        timeoutMs: 10_000,
      });
      // 等孙进程派生出来再停，确保验证的是「杀进程组」而不是「还没来得及派生」
      await new Promise((r) => setTimeout(r, 200));
      expect(jobs.stop(job.id, "测试终止")).toBe(true);
      // 孙进程若活着，0.4s 到点就会写出 marker；等足 0.8s 仍不存在才算被整组带走
      await new Promise((r) => setTimeout(r, 800));
      expect(jobs.get(job.id)?.status).toBe("stopped");
      expect(fs.existsSync(marker)).toBe(false);
      jobs.dispose();
    },
  );

  it("已结束作业超过 100 条后 list() 自动封顶", async () => {
    const jobs = new JobManager();
    const dir = tmpWorkspace();
    const total = 105;
    for (let i = 0; i < total; i++) {
      jobs.start("echo hi", { cwd: dir, timeoutMs: 10_000 });
    }
    const deadline = Date.now() + 15_000;
    while (jobs.runningCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(jobs.runningCount).toBe(0);
    // settle 时检测到已结束数超线，自动 prune(100)：表不会无限长
    expect(jobs.list()).toHaveLength(100);
    jobs.dispose();
  });
});
