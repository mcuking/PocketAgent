import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryWorking,
  MemoryExtractor,
  PersonalMemoryStore,
  PermissionManager,
  ReActWorker,
  Router,
  ScopedMemory,
  ToolRegistry,
  createEvent,
  startServer,
  type ChatMessage,
  type LLM,
} from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("P9 PersonalMemoryStore 三层记忆、混合检索与演化链", () => {
  it("突破前 12 条上限：存入 30 条记忆后按中文两字人名/关键词精准召回", () => {
    const store = new PersonalMemoryStore(":memory:");
    cleanups.push(() => store.close());

    store.upsert({
      layer: "persona",
      category: "style",
      key: "style/report",
      content: "汇报工作先给一句话结论，再列不超过三条要点，不要客套寒暄",
    });

    for (let i = 1; i <= 28; i++) {
      store.upsert({
        layer: "semantic",
        category: "fact",
        key: `misc/item_${i}`,
        content: `这是第 ${i} 条日常杂项背景记录，与目标人物无关`,
      });
    }

    store.upsert({
      layer: "semantic",
      category: "person",
      key: "person/老周",
      content: "老周（周明）是安卓端负责人，沟通时最关心接口兼容性与排期风险",
      tags: ["同事", "Android"],
    });

    const hits = store.search({ query: "给老周发个接口同步" });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].key).toBe("person/老周");

    const notes = store.buildContextNotes("给老周发个接口同步");
    const joined = notes.join("\n");
    expect(joined).toContain("汇报工作先给一句话结论");
    expect(joined).toContain("老周（周明）是安卓端负责人");
  });

  it("supersede 演化链：习惯改变时归档旧偏好，日常注入只见新态，historyOf 可溯源，forget 连根擦除", () => {
    const store = new PersonalMemoryStore(":memory:");
    cleanups.push(() => store.close());

    const r1 = store.upsert({
      layer: "semantic",
      category: "preference",
      key: "preference/drink",
      content: "早上习惯喝大杯冰美式",
    });
    expect(r1.status).toBe("created");

    // 幂等重复写同样内容不产生冗余演化节点
    const rSame = store.upsert({
      layer: "semantic",
      category: "preference",
      key: "preference/drink",
      content: "早上习惯喝大杯冰美式",
    });
    expect(rSame.status).toBe("unchanged");

    // 用户改口新习惯
    const r2 = store.upsert({
      layer: "semantic",
      category: "preference",
      key: "preference/drink",
      content: "最近控咖啡因，早上改喝热燕麦拿铁（低因）",
    });
    expect(r2.status).toBe("superseded");
    expect(r2.previousId).toBe(r1.item.id);

    // 当前生效检索绝不混入过期的「冰美式」
    const active = store.search({ query: "早上喝什么饮品" });
    expect(active).toHaveLength(1);
    expect(active[0].content).toContain("热燕麦拿铁");
    expect(active[0].content).not.toContain("冰美式");

    // 历史脉络完整保留两代记录
    const chain = store.historyOf("preference/drink");
    expect(chain).toHaveLength(2);
    expect(chain[0].content).toContain("冰美式");
    expect(chain[0].supersededBy).toBe(r2.item.id);
    expect(chain[1].content).toContain("热燕麦拿铁");
    expect(chain[1].supersededBy).toBeNull();

    // 隐私擦除必须把整条链一并删干净，不能让旧记录复活
    const removed = store.forget("preference/drink");
    expect(removed).toBe(2);
    expect(store.list({ includeSuperseded: true })).toHaveLength(0);
  });

  it("兼容 ScopedMemory 项目隔离与旧版 JSON 目录自动迁移", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pa-mem-mig-"));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const legacyDir = path.join(tmp, "memory");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, "user.json"),
      JSON.stringify([{ ns: "user", key: "lang", value: "始终用简体中文回答", updatedAt: 1000 }]),
    );

    const store = new PersonalMemoryStore(path.join(tmp, "memory.db"));
    cleanups.push(() => store.close());

    expect(store.importLegacyJsonDir(legacyDir)).toBe(1);
    // 第二次调用幂等跳过
    expect(store.importLegacyJsonDir(legacyDir)).toBe(0);
    expect(await store.get("user", "lang")).toBe("始终用简体中文回答");

    const projA = new ScopedMemory(store, { project: "alpha" });
    const projB = new ScopedMemory(store, { project: "beta" });
    await projA.set("project", "pkg_mgr", "使用 pnpm");
    await projB.set("project", "pkg_mgr", "使用 cargo");

    expect(await projA.get("project", "pkg_mgr")).toBe("使用 pnpm");
    expect(await projB.get("project", "pkg_mgr")).toBe("使用 cargo");
  });
});

describe("P9 无感记忆提炼、纠偏学习与工具/HTTP 闭环", () => {
  it("Router 对话后自动在后台提炼个人画像，且中途 steer 纠偏自动沉淀为长期规则", async () => {
    const store = new PersonalMemoryStore(":memory:");
    cleanups.push(() => store.close());

    const extractorLlm: LLM = {
      async complete(messages: ChatMessage[]) {
        const prompt = messages[messages.length - 1]?.content ?? "";
        if (prompt.includes("纠偏指令")) {
          return JSON.stringify([
            {
              layer: "persona",
              category: "boundary",
              key: "boundary/no_emoji",
              content: "正式文档与周报中禁止使用任何 Emoji 表情符号",
              scopeLevel: "global",
            },
          ]);
        }
        return JSON.stringify([
          {
            layer: "persona",
            category: "routine",
            key: "routine/morning",
            content: "工作日习惯早上 8:30 开始看当日待办",
            scopeLevel: "global",
          },
          {
            layer: "semantic",
            category: "person",
            key: "person/林姐",
            content: "林姐是产品搭档，习惯周五下午对下周排期",
            scopeLevel: "global",
          },
        ]);
      },
    };

    const extractor = new MemoryExtractor({ llm: extractorLlm, store });

    const seenSystemNotes: string[] = [];
    const mainLlm: LLM = {
      async complete(messages) {
        const sys = messages
          .filter((m) => m.role === "system")
          .map((m) => m.content ?? "")
          .join("\n");
        seenSystemNotes.push(sys);
        return "好的，已记在心里。";
      },
      async chat(messages) {
        const content = await this.complete(messages);
        return { content, toolCalls: [] };
      },
    };

    const router = new Router({
      llm: mainLlm,
      longTerm: store,
      memoryStore: store,
      memoryExtractor: extractor,
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
      mode: "llm",
    });

    router.post(
      createEvent(
        "user",
        "我一般早上八点半开始看当天待办，另外周五下午通常要和产品搭档林姐对下周排期。",
        { threadId: "daily" },
      ),
    );

    const waitIdle = async () => {
      const until = Date.now() + 3000;
      while (router.isBusy() && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await extractor.flush();
    };
    await waitIdle();

    expect(store.stats().persona).toBe(1);
    expect(store.stats().semantic).toBe(1);

    // 模拟一次用户对在跑任务的纠偏
    await extractor.learnFromSteer({
      note: "记住以后写正式文档和周报都不要加任何 emoji！",
      taskGoal: "整理周报",
      threadId: "daily",
    });
    expect(store.stats().persona).toBe(2);

    // 下一轮新会话提问林姐时，Router 自己的系统消息里已经自动带上了核心画像与林姐档案
    router.post(createEvent("user", "周五和林姐开会前我要准备什么？", { threadId: "friday" }));
    await waitIdle();

    const latestSys = seenSystemNotes[seenSystemNotes.length - 1];
    expect(latestSys).toContain("工作日习惯早上 8:30 开始看当日待办");
    expect(latestSys).toContain("禁止使用任何 Emoji");
    expect(latestSys).toContain("林姐是产品搭档");
  });

  it("memory_upsert / memory_search / memory_forget 工具与 HTTP /persona、/memories 端点协同工作", async () => {
    const store = new PersonalMemoryStore(":memory:");
    cleanups.push(() => store.close());

    const registry = new ToolRegistry();
    const permissions = new PermissionManager(
      { memory_search: "allow", memory_upsert: "allow", memory_forget: "allow" },
      async () => "allow",
    );
    const ctx = { workspace: process.cwd(), commandTimeoutMs: 5000, memoryStore: store };

    const upsertOut = await registry.get("memory_upsert")!.run(
      {
        layer: "persona",
        category: "focus",
        key: "focus/current",
        content: "月底完成交接，主力打磨个人助理双端体验",
      },
      ctx,
    );
    expect(upsertOut).toContain("已记住");
    expect(permissions).toBeDefined();

    const searchOut = await registry.get("memory_search")!.run({ query: "交接 双端" }, ctx);
    expect(searchOut).toContain("打磨个人助理双端体验");

    const router = new Router({
      llm: { complete: async () => "ok" },
      longTerm: store,
      memoryStore: store,
      working: new InMemoryWorking(),
      workers: [new ReActWorker("w1")],
    });
    const srv = await startServer({ router, port: 0 });
    cleanups.push(() => srv.close());

    const personaRes = await fetch(`${srv.url}/persona`);
    const personaJson = (await personaRes.json()) as {
      stats: { persona: number };
      persona: { key: string; content: string }[];
    };
    expect(personaJson.stats.persona).toBe(1);
    expect(personaJson.persona[0].key).toBe("focus/current");

    const postRes = await fetch(`${srv.url}/memories`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        layer: "semantic",
        category: "preference",
        key: "preference/editor",
        content: "主力编辑器使用 Cursor 与终端混合工作流",
      }),
    });
    expect(postRes.status).toBe(200);

    const queryRes = await fetch(`${srv.url}/memories?q=编辑器`);
    const queryJson = (await queryRes.json()) as { memories: { key: string }[] };
    expect(queryJson.memories.map((m) => m.key)).toContain("preference/editor");

    const delRes = await fetch(`${srv.url}/memories/${encodeURIComponent("preference/editor")}`, {
      method: "DELETE",
    });
    const delJson = (await delRes.json()) as { removed: number };
    expect(delJson.removed).toBe(1);
  });

  it("双层长期指令去重（提炼侧）：提炼提示附上已有 run_memory 指令，要求已覆盖规则输出 []", async () => {
    const store = new PersonalMemoryStore(":memory:");
    cleanups.push(() => store.close());

    const seenPrompts: string[] = [];
    const captureLlm: LLM = {
      async complete(messages: ChatMessage[]) {
        seenPrompts.push(messages.map((m) => String(m.content ?? "")).join("\n"));
        return "[]";
      },
    };
    const extractor = new MemoryExtractor({
      llm: captureLlm,
      store,
      listInstructions: () => ["回复先给结论，再给数据。", "正式文档不使用 Emoji"],
    });
    await extractor.extractFromExchange({ userText: "跟你确认一下，以后汇报工作都先给结论" });
    const prompt = seenPrompts[0] ?? "";
    expect(prompt).toContain("已有长期指令");
    expect(prompt).toContain("回复先给结论，再给数据。");
    expect(prompt).toContain("正式文档不使用 Emoji");
    expect(prompt).toContain("不要再提炼进 layer=persona");

    // 未注入 listInstructions 时提示不含该小节，保持旧行为零变化
    const plainPrompts: string[] = [];
    const plainExtractor = new MemoryExtractor({
      llm: {
        async complete(messages: ChatMessage[]) {
          plainPrompts.push(messages.map((m) => String(m.content ?? "")).join("\n"));
          return "[]";
        },
      },
      store,
    });
    await plainExtractor.extractFromExchange({ userText: "跟你确认一下，以后汇报工作都先给结论" });
    expect(plainPrompts[0] ?? "").not.toContain("已有长期指令");
  });
});
