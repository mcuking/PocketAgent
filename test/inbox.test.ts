/**
 * 消息账本与引用链
 *
 * 锁三件事：重投不产生第二份、沿"回复了谁"能追上去、追不到时要明说断在哪里。
 * 第三条最容易被写成沉默——沉默会被读成"上面没有了"。
 */

import { describe, it, expect } from "vitest";
import { DEFAULT_INBOX_SIZE, Inbox } from "../src/inbox.js";
import type { AgentEvent } from "../src/types.js";

function ev(text: string, id: string, extra: Partial<AgentEvent> = {}): AgentEvent {
  return {
    id,
    triggerId: id,
    source: "user",
    text,
    threadId: "t1",
    createdAt: 1_700_000_000_000,
    meta: { sender: "老王" },
    ...extra,
  };
}

describe("消息账本", () => {
  it("同一条消息重投只留一份，时间戳不跳", () => {
    const inbox = new Inbox(10);
    inbox.record(ev("第一句", "m1"));
    inbox.record(ev("第一句", "m1", { createdAt: 1_700_000_900_000 }));
    expect(inbox.size()).toBe(1);
    expect(inbox.get("m1")?.at).toBe(1_700_000_000_000);
  });

  it("用来源 id 当键：triggerId 优先，没有才用本进程 id", () => {
    const inbox = new Inbox(10);
    inbox.record({ ...ev("a", "internal_1"), triggerId: "im_77" });
    expect(inbox.get("im_77")?.text).toBe("a");
    expect(inbox.get("internal_1")).toBeUndefined();
  });

  it("沿「回复了谁」往上追，顺序是从新到老", () => {
    const inbox = new Inbox(10);
    inbox.record(ev("原始问题", "m1"));
    inbox.record(ev("追问", "m2", { meta: { sender: "老王", replyToMessageId: "m1" } }));
    const { records } = inbox.chain("m2");
    expect(records.map((r) => r.id)).toEqual(["m2", "m1"]);
  });

  it("链条断在被挤掉的地方，并说清是「挤掉了」而不是「没这条」", () => {
    const inbox = new Inbox(2);
    inbox.record(ev("老消息", "m1"));
    inbox.record(ev("中间", "m2", { meta: { sender: "老王", replyToMessageId: "m1" } }));
    inbox.record(ev("最新", "m3", { meta: { sender: "老王", replyToMessageId: "m2" } }));
    const { records, gap } = inbox.chain("m3", 5);
    expect(records.map((r) => r.id)).toEqual(["m3", "m2"]);
    expect(gap?.at).toBe("m1");
    expect(gap?.why).toContain("挤出");
    expect(inbox.status("m1")).toBe("evicted");
  });

  it("自己说的话也登记，别人回它时指得回来", () => {
    const inbox = new Inbox(10);
    inbox.add({
      id: "agent_1",
      threadId: "t1",
      source: "user",
      text: "我查一下",
      at: 1,
      outgoing: true,
    });
    inbox.record(ev("查到了吗", "m9", { meta: { sender: "老王", replyToMessageId: "agent_1" } }));
    expect(inbox.chain("m9").records.map((r) => r.id)).toEqual(["m9", "agent_1"]);
    expect(Inbox.render(inbox.get("agent_1")!)).toContain("我");
  });

  it("谁回复了这条：只看一层，够判断大家围着哪句在说", () => {
    const inbox = new Inbox(10);
    inbox.record(ev("发布上线了", "m1"));
    inbox.record(ev("恭喜", "m2", { meta: { sender: "小李", replyToMessageId: "m1" } }));
    inbox.record(ev("有回滚预案吗", "m3", { meta: { sender: "老王", replyToMessageId: "m1" } }));
    expect(inbox.repliesTo("m1").map((r) => r.id)).toEqual(["m2", "m3"]);
  });

  it("上限是具体数字，不是「不设限」", () => {
    expect(DEFAULT_INBOX_SIZE).toBe(500);
  });
});
