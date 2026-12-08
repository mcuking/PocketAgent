/**
 * 阶段判定的验收
 *
 * 这里锁的是一条容易骗人的边界：任务标成 done、命令还在跑，界面上却写「已完成」。
 * 用户据此以为结果到手，实际上那份输出还在路上、甚至永远不会被读。
 */

import { describe, it, expect } from "vitest";
import { BACKGROUND_GRACE_MS, deriveStage, renderStageLine } from "../src/stage.js";
import type { JobInfo } from "../src/jobs.js";
import type { Task } from "../src/types.js";

function task(over: Partial<Task> = {}): Task {
  return {
    id: "task_1",
    threadId: "t",
    goal: "统计 src 行数",
    status: "running",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function job(over: Partial<JobInfo> = {}): JobInfo {
  return {
    id: "job_1",
    command: "ls",
    status: "running",
    startedAt: 1,
    output: "",
    consumed: false,
    timeoutMs: 60_000,
    ...over,
  } as JobInfo;
}

describe("阶段：状态之外的第二种真话", () => {
  it("人叫停优先于一切，哪怕命令还在跑", () => {
    const view = deriveStage(task({ stoppedByPerson: true }), [job()]);
    expect(view.stage).toBe("stopped");
    expect(view.label).toBe("已停");
  });

  it("失败要被看见，排在「在跑」前面", () => {
    const view = deriveStage(task({ status: "failed" }), []);
    expect(view.stage).toBe("failed");
    expect(view.needsPerson).toBe(true);
  });

  it("任务 done 但自己的命令还在跑 → 收尾，不是已完成", () => {
    const view = deriveStage(task({ status: "done" }), [job({ id: "job_x" })]);
    expect(view.stage).toBe("background");
    expect(view.label).toBe("收尾");
    expect(view.waitingFor).toContain("job_x");
  });

  it("结束后可续 ≠ 关闭：显示待续，并说明可以接着说", () => {
    const view = deriveStage(task({ status: "done" }), []);
    expect(view.stage).toBe("idle");
    expect(view.label).toBe("待续");
    expect(view.waitingFor).toContain("接着说");
  });

  it("隐藏的子任务不对外显示进度", () => {
    expect(deriveStage(task({ status: "done", hidden: true }), []).stage).toBe("internal");
  });

  it("面板一行同时给出序号、标记与在等谁", () => {
    const line = renderStageLine(2, task({ status: "done" }), [job()]);
    expect(line).toContain("2.");
    expect(line).toContain("[收尾]");
    expect(line).toContain("统计 src 行数");
  });

  it("收尾期上限是个具体数字，不能是「一直等着」", () => {
    expect(BACKGROUND_GRACE_MS).toBe(30 * 60_000);
  });
});
