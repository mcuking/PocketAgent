/**
 * 阶段 —— 这个任务现在在等什么
 *
 * 状态（queued / running / done / failed）回答的是"进度到哪了"，但用户真正想知道的是
 * "卡在谁身上"：在等我回答？在等机器跑完？在等下一句话？两者混在一个字段里，
 * /tasks 就只能显示"运行中"，而那句话背后的三种处境完全不同：
 *
 *   在等命令跑完   → 别催，催也没用
 *   在等你回话     → 屏幕上该有提示
 *   在等下一句话   → 这一摊活已经结束了，只是会话还留着
 *
 * 所以阶段不是新状态机，而是**从已有事实推出来的一个视图**：任务状态、是否被本人叫停、
 * 有没有自己的后台作业还在跑、是不是子任务。不引入新字段、不引入新的赋值点，
 * 因而不可能和真实状态不一致——它每次读的时候重新算。
 *
 * 参考实现（dsh-superagent-prototype 003-execution）把这件事叫做 stage，判据是
 * "按表的顺序从上往下看，第一行匹配的赢"。这里沿用同样的写法：顺序就是优先级。
 */

import type { JobInfo } from "./jobs.js";
import type { Task } from "./types.js";

export type TaskStage =
  | "stopped"
  | "failed"
  | "queued"
  /** 被 ask 级工具拦下，等用户确认后才恢复执行（deferred approval） */
  | "waiting_approval"
  | "working"
  /** 自己的后台命令还在跑：槽位留着，别报"已完成" */
  | "background"
  /** 已经结束，但这个会话可以被一句话叫起来 */
  | "idle"
  /** 隐藏的子任务，中间态不单独播报 */
  | "internal";

export interface StageView {
  stage: TaskStage;
  /** 面板上显示的两个字 */
  label: string;
  /** 一句话说清在等谁，给 /tasks 与 read_task 用 */
  waitingFor: string;
  /** 是否还需要人做点什么（面板该高亮） */
  needsPerson: boolean;
}

/**
 * 从事实推出阶段。`jobs` 传该任务名下的作业即可（按 owner 过滤由调用方负责）。
 *
 * 顺序即优先级，理由写在每一行上：
 *  1. 人叫停过就是叫停过——哪怕命令还在跑，也不该显示成"工作中"；
 *  2. 失败比"在跑"更该被看见；
 *  3. 还没派出去，就是排队；
 *  4. **自己的命令还在跑**，即使任务已标 done 也要说"收尾中"——这是最容易骗人的一处：
 *     任务结束了、结果还在路上，报"已完成"等于让人以为一切到手了；
 *  5. 真的在跑；
 *  6. 结束且可续 = idle（不是"关闭"，这一摊事还能被一句话叫起来）。
 */
export function deriveStage(task: Task, jobs: JobInfo[] = []): StageView {
  if (task.stoppedByPerson) {
    return { stage: "stopped", label: "已停", waitingFor: "你叫停了它", needsPerson: false };
  }
  if (task.status === "failed") {
    return { stage: "failed", label: "失败", waitingFor: "需要你看一眼失败原因", needsPerson: true };
  }
  if (task.status === "queued") {
    return { stage: "queued", label: "排队", waitingFor: "等一个空闲的执行者", needsPerson: false };
  }
  // 延迟审批：Worker 已释放，任务在等用户点允许/拒绝；必须高亮“需要人做点什么”
  if (task.status === "blocked") {
    return {
      stage: "waiting_approval",
      label: "待授权",
      waitingFor: task.waitingFor?.trim() || "等待你确认工具调用",
      needsPerson: true,
    };
  }

  const running = jobs.filter((j) => j.status === "running");
  if (running.length > 0) {
    const list = running.map((j) => j.id).join("、");
    if (task.status === "done") {
      return {
        stage: "background",
        label: "收尾",
        waitingFor: `主体已结束，后台命令 ${list} 还在跑`,
        needsPerson: false,
      };
    }
    return { stage: "working", label: "在跑", waitingFor: `后台命令 ${list} 还在跑`, needsPerson: false };
  }

  if (task.status === "running") {
    return { stage: "working", label: "在跑", waitingFor: "执行者正在处理", needsPerson: false };
  }
  if (task.hidden) {
    return { stage: "internal", label: "内部", waitingFor: "子任务的中间过程", needsPerson: false };
  }
  return {
    stage: "idle",
    label: "待续",
    waitingFor: "已结束，可以在这条会话里接着说",
    needsPerson: false,
  };
}

/** 面板一行：`3  在跑  统计 src 行数` */
export function renderStageLine(index: number, task: Task, jobs?: JobInfo[]): string {
  const view = deriveStage(task, jobs);
  return `${index}. [${view.label}] ${task.goal.replace(/\s+/g, " ").slice(0, 48)} — ${view.waitingFor}`;
}

/**
 * 收尾中的任务要有个上限。
 *
 * 主体已经结束了，命令还在跑——这种作业没有任何东西会来看它（执行者已经不在了），
 * 只能靠外部扫。不设上限的话，一个 `tail -f` 就能一直挂着占资源，而用户以为早就完了。
 * 30 分钟这个值与参考实现一致：足够跑完正常的构建/测试，又不至于挂到下一次上班。
 */
export const BACKGROUND_GRACE_MS = 30 * 60_000;
