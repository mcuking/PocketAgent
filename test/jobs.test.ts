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
