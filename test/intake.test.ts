/**
 * 准入闸的验收
 *
 * 单机 CLI 不需要它（只有一个人在说话）；接上群聊/邮件/CI 之后它才是第一道成本闸：
 * 绝大多数事件不该让助理思考。这里锁四件事：
 *  1. 白名单外的消息不进模型，且判定有依据可查；
 *  2. 候选（inferred）在 off/observe 模式下不真的派活，observe 留下"本会接受"；
 *  3. 同一条来源消息重投只产生一个任务（幂等靠 triggerId，不靠模型）；
 *  4. 没设白名单时行为与不设准入完全一致（不能因为加了闸就改变单机体验）。
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_INTAKE,
  IntakeLedger,
  gate,
  policyVersion,
  revalidate,
  validateRules,
} from "../src/intake.js";
import { loadConfig, saveIntakeConfigToDisk } from "../src/config.js";
import { Router } from "../src/router.js";
import { ReActWorker } from "../src/worker.js";
import { InMemoryLongTerm, InMemoryWorking } from "../src/memory.js";
import { createEvent } from "../src/events.js";
import type { AgentEvent } from "../src/types.js";
import type { ChatMessage, ChatOptions, ChatResponse, LLM, ToolCall } from "../src/llm.js";

function ev(text: string, meta?: Record<string, unknown>, extra?: Partial<AgentEvent>): AgentEvent {
  return createEvent("user", text, { meta, ...extra });
}

describe("程序层准入：纯规则，不花模型调用", () => {
  it("空文本与静默消息连候选都不是", () => {
    expect(gate(ev("   "), DEFAULT_INTAKE).strength).toBe("none");
    expect(gate(ev("收到", { mute: true }), DEFAULT_INTAKE).strength).toBe("none");
  });

  it("没设白名单时，谁说话都算明确请求", () => {
    const v = gate(ev("帮我看下磁盘"), DEFAULT_INTAKE);
    expect(v.strength).toBe("explicit");
    expect(v.reason).toContain("白名单");
  });

  it("陌生人没 @ 助理 → 丢弃；@ 了 → 按准入表", () => {
    const policy = { ...DEFAULT_INTAKE, allowedSenders: ["老王"] };
    expect(gate(ev("今天天气不错", { sender: "路人" }), policy).strength).toBe("none");
    expect(gate(ev("助理看下这个", { sender: "路人", mention: true }), policy).strength).toBe("none");
    const permissive = {
      ...policy,
      admission: { ...DEFAULT_INTAKE.admission, mentionedByStranger: "inferred" as const },
    };
    const v = gate(ev("助理看下这个", { sender: "路人", mention: true }), permissive);
    expect(v.strength).toBe("inferred");
  });

  it("白名单用户发言：有在办的活算跟进，没有算候选", () => {
    const policy = { ...DEFAULT_INTAKE, allowedSenders: ["老王"] };
    const follow = gate(ev("顺便也看看内存", { sender: "老王" }), policy, { hasOpenTicket: true });
    expect(follow.strength).toBe("explicit");
    expect(follow.reason).toContain("跟进");
    const fresh = gate(ev("今天几号", { sender: "老王" }), policy, { hasOpenTicket: false });
    expect(fresh.strength).toBe("inferred");
  });

  it("未授权的 bot 一律丢弃，白名单 bot 只能当候选", () => {
    const policy = { ...DEFAULT_INTAKE, botSenders: ["ci[bot]"] };
    expect(gate(ev("构建失败", { sender: "spam[bot]" }), policy).strength).toBe("none");
    expect(gate(ev("构建失败", { sender: "ci[bot]" }), policy).strength).toBe("inferred");
  });

  it("系统自己的触发不需要任何人授权", () => {
    const policy = { ...DEFAULT_INTAKE, allowedSenders: ["老王"] };
    const timer = createEvent("timer", "该喝水了");
    expect(gate(timer, policy).strength).toBe("explicit");
  });
});

describe("决定台账：幂等、可复查", () => {
  it("同一条来源消息只 claim 一次", () => {
    const ledger = new IntakeLedger();
    expect(ledger.claim("msg_1")).toBe(true);
    expect(ledger.claim("msg_1")).toBe(false);
    expect(ledger.claim("msg_2")).toBe(true);
  });

  it("记录下判定依据，事后能按 id 找回", () => {
    const ledger = new IntakeLedger();
    ledger.record({ triggerId: "msg_9", strength: "inferred", decision: "stop", reason: "候选处置为 off" });
    const found = ledger.find("msg_9");
    expect(found?.reason).toBe("候选处置为 off");
    expect(found?.at).toBeGreaterThan(0);
  });
});

/** 只回一句话的假模型：Router 一说话就说明"事件进了模型" */
class TalkerLLM implements LLM {
  seen: string[] = [];
  async complete(messages: ChatMessage[]): Promise<string> {
    this.seen.push(messages.map((m) => String(m.content ?? "")).join("\n"));
    return "知道了";
  }
  async chat(messages: ChatMessage[], _o?: ChatOptions): Promise<ChatResponse> {
    this.seen.push(messages.map((m) => String(m.content ?? "")).join("\n"));
    return { content: "知道了", toolCalls: [] as ToolCall[] };
  }
}

function makeRouter(llm: LLM, intake?: Parameters<typeof Router>[0]["intake"]) {
  return new Router({
    llm,
    workers: [new ReActWorker("w1")],
    working: new InMemoryWorking(),
    longTerm: new InMemoryLongTerm(),
    mode: "llm",
    intake,
    routerMaxSteps: 1,
  });
}

describe("接入 Router 后：闸与幂等真的生效", () => {
  it("白名单外的消息不会叫醒模型", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm, { ...DEFAULT_INTAKE, allowedSenders: ["老王"] });
    router.post(ev("群里闲聊一句", { sender: "路人" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(llm.seen.length).toBe(0);
    expect(router.recentIntake(1)[0].decision).toBe("ignore");
  });

  it("同一条消息重投两次，只产生一次处理", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm);
    const one = ev("帮我看下磁盘", undefined, { triggerId: "im_msg_42" });
    router.post(one);
    router.post({ ...one, id: "evt_retry" });
    await new Promise((r) => setTimeout(r, 80));
    expect(llm.seen.length).toBe(1);
    const rows = router.recentIntake(5);
    expect(rows.some((d) => d.reason.includes("重复投递"))).toBe(true);
  });

  it("放行的任务带授权凭据：谁、凭什么是它、按什么规则", async () => {
    const router = makeRouter(new TalkerLLM(), { ...DEFAULT_INTAKE, allowedSenders: ["老王"] });
    // 走 planAndSubmit 太绕，这里直接看 post 之后的派活路径：用到 ingest 的同步入口
    const task = await router.ingest(
      ev("看一下磁盘", { sender: "老王", channel: "im", mention: true }, { threadId: "im_room" }),
    );
    expect(task.mandate?.strength).toBe("explicit");
    expect(task.mandate?.sender).toBe("老王");
    expect(task.mandate?.mode).toBe("auto");
    expect(task.mandate?.at).toBeGreaterThan(0);
  });

  it("终端直接下达的任务也有凭据，不会在任务表里留半截", async () => {
    const router = makeRouter(new TalkerLLM());
    const task = await router.ingest(ev("帮我看看", undefined, { threadId: "local" }));
    expect(task.mandate?.via).toBe("user");
    expect(task.mandate?.strength).toBe("explicit");
  });

  it("候选在 off 模式不派活，在 observe 模式记下「本会接受」", async () => {
    const policy = { ...DEFAULT_INTAKE, allowedSenders: ["老王"] };
    const off = new TalkerLLM();
    const r1 = makeRouter(off, { ...policy, mode: "off" });
    r1.post(ev("今天几号", { sender: "老王" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(off.seen.length).toBe(0);

    const observe = new TalkerLLM();
    const r2 = makeRouter(observe, { ...policy, mode: "observe" });
    r2.post(ev("今天几号", { sender: "老王" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(observe.seen.length).toBe(0);
    const row = r2.recentIntake(1)[0];
    expect(row.decision).toBe("accept");
    expect(row.wouldAccept).toBe(true);
  });
});

describe("策略版本与凭据复核：改规则不能悄悄继承，也不能无故打断", () => {
  it("改任何一条规则，版本都会变", () => {
    const base = { ...DEFAULT_INTAKE };
    const v1 = policyVersion(base);
    expect(policyVersion({ ...base })).toBe(v1);
    expect(policyVersion({ ...base, mode: "off" })).not.toBe(v1);
    expect(policyVersion({ ...base, allowedSenders: ["老王"] })).not.toBe(v1);
    expect(policyVersion({ ...base, rules: [{ id: "r1", name: "值班", instruction: "线上告警" }] })).not.toBe(v1);
  });

  it("候选凭据要求 auto 模式；规则停用即失效", () => {
    const policy = {
      ...DEFAULT_INTAKE,
      mode: "auto" as const,
      rules: [{ id: "r1", name: "值班", instruction: "线上告警", enabled: true }],
    };
    const mandate = { strength: "inferred", ruleIds: ["r1"] };
    expect(revalidate(mandate, policy).ok).toBe(true);
    expect(revalidate(mandate, { ...policy, mode: "observe" }).ok).toBe(false);
    expect(
      revalidate(mandate, {
        ...policy,
        rules: [{ id: "r1", name: "值班", instruction: "线上告警", enabled: false }],
      }).ok,
    ).toBe(false);
  });

  it("人移出名单后，旧凭据不再成立", () => {
    const mandate = { strength: "explicit", sender: "老王" };
    expect(revalidate(mandate, { ...DEFAULT_INTAKE, allowedSenders: ["老王"] }).ok).toBe(true);
    expect(revalidate(mandate, { ...DEFAULT_INTAKE, allowedSenders: ["小张"] }).ok).toBe(false);
  });
});

/** 等到该会话没有在办的活（任务跑完） */
async function settle(router: Router, threadId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (!router.isBusy() && !router.listTasks().some((t) => t.threadId === threadId && (t.status === "queued" || t.status === "running"))) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("续接：已结束的任务可以被一句话叫起来，但不能被 bot 或失效凭据叫起来", () => {
  it("任何人在这条会话里补话都能续上（不看是不是当初那个人）", async () => {
    const router = makeRouter(new TalkerLLM(), { ...DEFAULT_INTAKE, allowedSenders: ["老王"] });
    const first = await router.ingest(
      createEvent("user", "查一下磁盘", { threadId: "ops", meta: { sender: "老王", mention: true } }),
    );
    await settle(router, "ops");
    expect(router.listTasks().find((t) => t.id === first.id)?.status).toBe("done");

    // 路人（不在名单里、也没 @）在同一会话补话：靠"续接"通过，而不是靠白名单
    router.post(createEvent("user", "那内存呢", { threadId: "ops", meta: { sender: "路人" }, triggerId: "im_2" }));
    await new Promise((r) => setTimeout(r, 80));
    expect(router.recentIntake(3).some((d) => d.reason.includes("续接该会话已结束的任务"))).toBe(true);
  });

  it("bot 补话不唤醒已结束的任务", async () => {
    const router = makeRouter(new TalkerLLM(), { ...DEFAULT_INTAKE, allowedSenders: ["老王"] });
    await router.ingest(createEvent("user", "查一下磁盘", { threadId: "ops2", meta: { sender: "老王", mention: true } }));
    await settle(router, "ops2");
    router.post(createEvent("user", "构建又红了", { threadId: "ops2", meta: { sender: "ci[bot]" }, triggerId: "ci_1" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(router.recentIntake(2).every((d) => !d.reason.includes("续接"))).toBe(true);
  });

  it("本人叫停过的任务不会被后一句话自己复活", async () => {
    const router = makeRouter(new TalkerLLM(), { ...DEFAULT_INTAKE, allowedSenders: ["老王"] });
    const task = await router.ingest(
      createEvent("user", "查一下磁盘", { threadId: "ops3", meta: { sender: "老王", mention: true } }),
    );
    await settle(router, "ops3");
    router.abortTask(task.id, "本人叫停");
    router.post(createEvent("user", "继续刚才那个", { threadId: "ops3", meta: { sender: "老王" }, triggerId: "im_3" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(router.recentIntake(2).every((d) => !d.reason.includes("续接"))).toBe(true);
  });

  it("换策略后版本变化，并点名受影响的在办任务", async () => {
    const router = makeRouter(new TalkerLLM(), { ...DEFAULT_INTAKE, allowedSenders: ["老王"] });
    const before = router.setIntake({ ...DEFAULT_INTAKE, allowedSenders: ["老王"] });
    expect(before.affected.length).toBe(0);
    const after = router.setIntake({ ...DEFAULT_INTAKE, allowedSenders: ["小张"] });
    expect(after.version).not.toBe(before.version);
  });
});

describe("现场信息：模型必须知道自己在什么处境里", () => {
  it("进门的事件带当前时间、信道、发件人，且标明不是用户说的话", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm);
    router.post(
      createEvent("user", "今天几号", { threadId: "im_a", meta: { sender: "老王", channel: "im" }, triggerId: "m1" }),
    );
    await new Promise((r) => setTimeout(r, 60));
    const seen = llm.seen[0] ?? "";
    expect(seen).toContain("【系统提醒 · 不是用户说的话】");
    expect(seen).toContain("信道：im");
    expect(seen).toContain("发件人：老王");
    // 日期必须是今天，不能靠模型猜
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    expect(seen).toContain(`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
  });

  it("定时触发要说清是系统触发，不是用户刚提的新需求", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm);
    router.post(
      createEvent("timer", "每天早上整理资讯简报", {
        threadId: "brief",
        meta: { channel: "terminal", sender: "定时器" },
        triggerId: "t1",
      }),
    );
    await new Promise((r) => setTimeout(r, 60));
    const seen = llm.seen[0] ?? "";
    expect(seen).toContain("触发来源：定时触发");
    expect(seen).toContain("不要从零重做");
  });

  it("群聊消息要给出「不需要就别出声」的许可", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm);
    router.post(
      createEvent("user", "这个接口又 500 了", {
        threadId: "grp_1",
        meta: { channel: "im", sender: "老王", groupName: "研发支持群" },
        triggerId: "g1",
      }),
    );
    await new Promise((r) => setTimeout(r, 60));
    const seen = llm.seen[0] ?? "";
    expect(seen).toContain("群聊：研发支持群");
    expect(seen).toContain("静默");
  });

  it("同一会话做过的事会被带出来，免得反复问用户", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm);
    await router.ingest(createEvent("user", "统计 src 行数", { threadId: "work", meta: { sender: "老王", mention: true } }));
    await settle(router, "work");
    router.post(createEvent("user", "刚才那个再算一遍", { threadId: "work", meta: { sender: "老王", channel: "terminal" }, triggerId: "m2" }));
    await new Promise((r) => setTimeout(r, 80));
    const last = llm.seen[llm.seen.length - 1] ?? "";
    expect(last).toContain("会话 work 最近的活");
    expect(last).toContain("统计 src 行数");
  });
});

describe("策略段进提示词：配置变了，模型下一轮就知道", () => {
  it("提示词里带版本、模式与启用中的规则", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm, {
      ...DEFAULT_INTAKE,
      mode: "observe",
      rules: [{ id: "alert", name: "值班告警", instruction: "线上监控告警，需要判断是否动手" }],
    });
    router.post(createEvent("user", "在吗", { threadId: "t1", meta: { sender: "老王", mention: true }, triggerId: "p1" }));
    await new Promise((r) => setTimeout(r, 60));
    const sys = llm.seen[0] ?? "";
    expect(sys).toContain("【当前策略】");
    expect(sys).toContain("候选处置：observe");
    expect(sys).toContain("值班告警（alert）");
    expect(sys).toContain("观察模式");
  });

  it("改策略后下一轮提示词立刻换掉，不用重启", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm, { ...DEFAULT_INTAKE, mode: "auto" });
    router.post(createEvent("user", "第一句", { threadId: "t2", meta: { sender: "老王", mention: true }, triggerId: "q1" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(llm.seen[0]).toContain("候选处置：auto");

    router.setIntake({ ...DEFAULT_INTAKE, mode: "off" });
    router.post(createEvent("user", "第二句", { threadId: "t2", meta: { sender: "老王", mention: true }, triggerId: "q2" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(llm.seen[1]).toContain("候选处置：off");
  });
});

describe("规则的机械判据：配了却一条不命中，就不许自己找活干", () => {
  const rule = {
    id: "alert",
    name: "线上告警",
    instruction: "监控告警需要判断是否动手",
    match: { keywords: ["告警", "5xx"] },
  };

  it("命中关键词的候选放行，并记下命中的规则 id", () => {
    const verdict = gate(
      createEvent("user", "订单接口开始 5xx 了", { threadId: "t", meta: { sender: "老王" } }),
      { ...DEFAULT_INTAKE, allowedSenders: ["老王"], rules: [rule] },
    );
    expect(verdict.strength).toBe("inferred");
    expect(verdict.ruleIds).toEqual(["alert"]);
  });

  it("配了机械判据却一条不命中 → 直接过滤，并说明是判据没过", () => {
    const verdict = gate(
      createEvent("user", "中午吃什么", { threadId: "t", meta: { sender: "老王" } }),
      { ...DEFAULT_INTAKE, allowedSenders: ["老王"], rules: [rule] },
    );
    expect(verdict.strength).toBe("none");
    expect(verdict.reason).toContain("机械判据未通过");
  });

  it("只有说明、没有判据的规则不参与硬拦（早期规则说不清条件）", () => {
    const soft = { id: "vague", name: "看着办", instruction: "你觉得该动手就动手" };
    const verdict = gate(
      createEvent("user", "随便聊聊", { threadId: "t", meta: { sender: "老王" } }),
      { ...DEFAULT_INTAKE, allowedSenders: ["老王"], rules: [soft] },
    );
    expect(verdict.strength).toBe("inferred");
  });

  it("明确请求不受规则影响：没命中任何规则也照进", () => {
    const verdict = gate(
      createEvent("user", "帮我看看磁盘", { threadId: "t", meta: { sender: "老王", mention: true } }),
      { ...DEFAULT_INTAKE, allowedSenders: ["老王"], rules: [rule] },
    );
    expect(verdict.strength).toBe("explicit");
  });

  it("停用的规则不算判据，也不算「配了判据」", () => {
    const disabled = { ...rule, enabled: false };
    const verdict = gate(
      createEvent("user", "中午吃什么", { threadId: "t", meta: { sender: "老王" } }),
      { ...DEFAULT_INTAKE, allowedSenders: ["老王"], rules: [disabled] },
    );
    expect(verdict.strength).toBe("inferred");
  });
});

describe("规则自检", () => {
  it("写错的正则、空 match、空关键词都被点名，而不是静默失效", () => {
    const problems = validateRules([
      { id: "bad-regex", name: "正则写错", instruction: "", match: { regex: "([a-z" } },
      { id: "empty-match", name: "空条件", instruction: "", match: {} },
      { id: "empty-kw", name: "空关键词", instruction: "", match: { keywords: ["  "] } },
      { id: "dup", name: "重复一", instruction: "" },
      { id: "dup", name: "重复二", instruction: "" },
    ]);
    const text = problems.join("\n");
    expect(text).toContain("bad-regex");
    expect(text).toContain("永远不会命中");
    expect(text).toContain("empty-match");
    expect(text).toContain("empty-kw");
    expect(text).toContain("命中所有消息");
    expect(text).toContain("重复");
  });

  it("正常的规则一条问题都不报", () => {
    expect(
      validateRules([
        { id: "a", name: "看板", instruction: "问到看板就接", match: { keywords: ["看板"] } },
        { id: "b", name: "只认熟人", instruction: "熟人优先", match: { senders: ["唐工"] } },
        { id: "c", name: "纯说明", instruction: "这条由模型自评" },
      ]),
    ).toEqual([]);
  });

  it("setIntake 遇到写错的规则直接拒绝，不落一个静默失效的策略", () => {
    const router = makeRouter(new TalkerLLM());
    expect(() =>
      router.setIntake({
        mode: "auto",
        rules: [{ id: "broken", name: "坏规则", instruction: "", match: { regex: "([a-z" } }],
      }),
    ).toThrow(/坏规则|broken/);
  });
});

describe("被拒消息不产生 UI 副作用：归档、会话与思考态都在准入之后才动", () => {
  const policy = { ...DEFAULT_INTAKE, allowedSenders: ["老王"] };

  it("未授权 bot 与白名单外消息：不写会话、不忙、不解封归档", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm, policy);
    // 先把两个会话归档：被拒的消息绝不能把它们意外解封
    router.setSessionArchived("grp_bot", true);
    router.setSessionArchived("grp_stranger", true);

    router.post(ev("构建失败", { sender: "spam[bot]" }, { threadId: "grp_bot" }));
    router.post(ev("群里闲聊一句", { sender: "路人" }, { threadId: "grp_stranger" }));
    await new Promise((r) => setTimeout(r, 60));

    expect(llm.seen.length).toBe(0);
    expect(router.getConversation("grp_bot")).toHaveLength(0);
    expect(router.getConversation("grp_stranger")).toHaveLength(0);
    expect(router.isThreadBusy("grp_bot")).toBe(false);
    expect(router.isThreadBusy("grp_stranger")).toBe(false);
    expect(router.isSessionArchived("grp_bot")).toBe(true);
    expect(router.isSessionArchived("grp_stranger")).toBe(true);
    expect(router.recentIntake(2).every((d) => d.decision === "ignore")).toBe(true);
  });

  it("重复投递：第二次不产生第二条用户消息，也不重新亮思考态", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm, policy);
    const first = ev("帮我看下磁盘", { sender: "老王", mention: true }, { threadId: "grp_dup", triggerId: "dup_1" });
    router.post(first);
    await new Promise((r) => setTimeout(r, 80));
    expect(llm.seen.length).toBe(1);

    // 同一条来源消息被重投：准入通过、幂等拦截，不能再写一遍会话或重新思考
    router.post({ ...first, id: "evt_retry" });
    await new Promise((r) => setTimeout(r, 60));
    expect(llm.seen.length).toBe(1);
    expect(router.getConversation("grp_dup").filter((m) => m.role === "user")).toHaveLength(1);
    expect(router.isThreadBusy("grp_dup")).toBe(false);
    expect(router.recentIntake(3).some((d) => d.reason.includes("重复投递"))).toBe(true);
  });

  it("planAndSubmit 传入未授权 origin：返回空任务列表，不建单", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm, policy);
    const origin = ev("构建失败", { sender: "spam[bot]" }, { threadId: "ci", triggerId: "ci_1" });
    const { tasks, plan } = await router.planAndSubmit(origin.text, "ci", {}, origin);
    expect(tasks).toEqual([]);
    expect(plan).toEqual({ goals: [], from: "single" });
    expect(router.listTasks()).toHaveLength(0);
    expect(router.recentIntake(1)[0].decision).toBe("ignore");
  });

  it("planAndSubmit 的推断候选在 observe 模式不建单，只记「本会接受」", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm, { ...policy, mode: "observe" });
    const origin = ev("今天几号", { sender: "老王" }, { threadId: "cand", triggerId: "cand_1" });
    const { tasks, plan } = await router.planAndSubmit(origin.text, "cand", {}, origin);
    expect(tasks).toEqual([]);
    expect(plan).toEqual({ goals: [], from: "single" });
    expect(router.listTasks()).toHaveLength(0);
    const row = router.recentIntake(1)[0];
    expect(row.decision).toBe("accept");
    expect(row.wouldAccept).toBe(true);
  });

  it("ingest 收到 none 事件：不入队执行，返回失败态合成任务", async () => {
    const llm = new TalkerLLM();
    const router = makeRouter(llm, policy);
    const task = await router.ingest(
      ev("构建失败", { sender: "spam[bot]" }, { threadId: "ci2", triggerId: "ci_2" }),
    );
    expect(task.status).toBe("failed");
    expect(task.result).toContain("未通过准入策略");
    expect(router.listTasks()).toHaveLength(0);
    expect(llm.seen.length).toBe(0);
    expect(router.recentIntake(1)[0].decision).toBe("ignore");
  });
});

describe("config.json 准入配置面：结构 + 规则双重校验", () => {
  it("loadConfig 加载合法策略；缺失或非法一律回退 DEFAULT_INTAKE（防呆红线）", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-intake-load-"));
    const prevHome = process.env.POCKETAGENT_HOME;
    process.env.POCKETAGENT_HOME = tmp;
    try {
      // 合法策略原样加载
      fs.writeFileSync(
        path.join(tmp, "config.json"),
        JSON.stringify({ workspace: "", intake: { mode: "auto", allowedSenders: ["老王"] } }),
      );
      const good = loadConfig();
      expect(good.intake?.mode).toBe("auto");
      expect(good.intake?.allowedSenders).toEqual(["老王"]);

      // 规则不合法（match 为空对象会命中一切）：整个 intake 回退，绝不让坏规则进运行时
      fs.writeFileSync(
        path.join(tmp, "config.json"),
        JSON.stringify({
          intake: { mode: "auto", rules: [{ id: "r1", name: "空判据", instruction: "x", match: {} }] },
        }),
      );
      expect(loadConfig().intake).toBeUndefined();

      // 结构不合法（mode 非枚举）：同样回退
      fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({ intake: { mode: "sometimes" } }));
      expect(loadConfig().intake).toBeUndefined();

      // 未配置 intake：保持 DEFAULT_INTAKE 行为
      fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify({}));
      expect(loadConfig().intake).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.POCKETAGENT_HOME;
      else process.env.POCKETAGENT_HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("saveIntakeConfigToDisk 原子写回并可被 loadConfig 读回；坏策略拒绝写盘", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-intake-save-"));
    const prevHome = process.env.POCKETAGENT_HOME;
    process.env.POCKETAGENT_HOME = tmp;
    try {
      saveIntakeConfigToDisk(
        {
          mode: "observe",
          rules: [{ id: "r1", name: "值班", instruction: "线上告警", match: { keywords: ["告警"] } }],
        },
        tmp,
      );
      const saved = JSON.parse(fs.readFileSync(path.join(tmp, "config.json"), "utf8")) as {
        intake: { mode: string; rules: { id: string }[] };
      };
      expect(saved.intake.mode).toBe("observe");
      expect(saved.intake.rules.map((r) => r.id)).toEqual(["r1"]);
      // 写回的配置能被 loadConfig 原样读回（消毒不误伤合法策略）
      const loaded = loadConfig();
      expect(loaded.intake?.mode).toBe("observe");
      expect(loaded.intake?.rules?.map((r) => r.id)).toEqual(["r1"]);

      // 坏策略拒绝写盘，已有文件不被覆盖
      expect(() =>
        saveIntakeConfigToDisk(
          { mode: "auto", rules: [{ id: "r2", name: "空判据", instruction: "x", match: {} }] },
          tmp,
        ),
      ).toThrow(/准入规则/);
      const after = JSON.parse(fs.readFileSync(path.join(tmp, "config.json"), "utf8")) as {
        intake: { mode: string };
      };
      expect(after.intake.mode).toBe("observe");
    } finally {
      if (prevHome === undefined) delete process.env.POCKETAGENT_HOME;
      else process.env.POCKETAGENT_HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
