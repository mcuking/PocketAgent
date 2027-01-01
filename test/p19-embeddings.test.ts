import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  ModelHub,
  OpenAIEmbeddingsClient,
  PersonalMemoryStore,
} from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface MockEmbedServer {
  url: string;
  close: () => Promise<void>;
  /** 记录每次请求收到的 input 文本，供断言 */
  seen: string[][];
}

/**
 * 构造一个本地 Mock /embeddings 服务：
 * 把「火锅 / 辛辣 / 红油 / 辣」相关文本映射到方向 A（索引 0），
 * 把「感冒 / 忌 / 清淡 / 生病」相关文本映射到方向 B（索引 1），
 * 其余文本均匀散布，模拟真实语义向量里「字面零重合但语义相近」的场景。
 */
async function startMockEmbedServer(): Promise<MockEmbedServer> {
  const seen: string[][] = [];
  const srv = http.createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.startsWith("/embeddings")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let parsed: { input?: string[] } = {};
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        parsed = {};
      }
      const inputs = Array.isArray(parsed.input) ? parsed.input : [];
      seen.push(inputs.map(String));
      const data = inputs.map((text, index) => {
        const t = String(text).toLowerCase();
        // 关键词分组：A 组 = 「辣/红油/火锅/重口/刺激/麻辣/术后/恢复/忌/避免/spicy/hotpot」
        const spicy = /火锅|红油|麻辣|香辣|辣|重口|刺激|术后|恢复|忌|避免|spicy|hotpot|chili/.test(t) ? 1 : 0;
        // B 组 = 「咖啡/美式/清晨/早上/早」
        const coffee = /咖啡|美式|清晨|早上|早/.test(t) ? 1 : 0;
        // 8 维向量：[spicy, coffee, len, 0, 0, 0, 0, bias]
        const vec = [
          spicy,
          coffee,
          Math.min(t.length / 30, 1),
          0,
          0,
          0,
          0,
          0.01,
        ];
        // L2 归一化
        const norm = Math.hypot(...vec);
        const unit = norm > 0 ? vec.map((v) => v / norm) : vec;
        return { index, embedding: unit };
      });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          object: "list",
          data,
          model: "mock-embed-8",
        }),
      );
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    seen,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

describe("P19 OpenAIEmbeddingsClient 远程语义向量接入", () => {
  it("按 OpenAI 协议调用 /embeddings，批量返回 L2 归一化向量", async () => {
    const mock = await startMockEmbedServer();
    cleanups.push(mock.close);

    const client = new OpenAIEmbeddingsClient({
      baseUrl: mock.url,
      model: "mock-embed-8",
      apiKey: "sk-test",
    });

    const r = await client.embed(["今晚能吃红油火锅吗", "术后恢复期严格控制饮食"]);
    expect(r.vectors).toHaveLength(2);
    expect(r.model).toBe("mock-embed-8");

    // 两条都落入「辣/重口/恢复」语义组 → 向量第 0 维（spicy 方向）应显著为正
    expect(r.vectors[0][0]).toBeGreaterThan(0.3);
    expect(r.vectors[1][0]).toBeGreaterThan(0.3);
    // L2 范数应为 1
    const n0 = Math.hypot(...Array.from(r.vectors[0]));
    expect(n0).toBeCloseTo(1, 5);
  });

  it("ModelHub 的 embedding 槽位：未配置返回 null，配置后走远程，绝不回退 smart", async () => {
    const mock = await startMockEmbedServer();
    cleanups.push(mock.close);

    // 1. 完全未配置 embedding 槽位 → embed 返回 null（上层回退本地哈希）
    const hub1 = new ModelHub({
      config: {
        providers: {
          chat: {
            protocol: "openai-completions",
            baseUrl: mock.url,
            apiKey: "sk-test",
            models: [{ id: "fake-chat" }],
          },
        },
        roles: { smart: "chat/fake-chat" },
      },
      env: {},
    });
    expect(await hub1.embed(["任何文本"])).toBeNull();
    expect(hub1.getEmbeddingSpec()).toBeNull();

    // 2. 配置 embedding 槽位 → 正常调用远程
    const hub2 = new ModelHub({
      config: {
        providers: {
          chat: {
            protocol: "openai-completions",
            baseUrl: mock.url,
            apiKey: "sk-test",
            models: [{ id: "fake-chat" }],
          },
          emb: {
            protocol: "openai-completions",
            baseUrl: mock.url,
            apiKey: "sk-test",
            models: [{ id: "mock-embed-8" }],
          },
        },
        roles: {
          smart: "chat/fake-chat",
          embedding: "emb/mock-embed-8",
        },
      },
      env: {},
    });
    const spec = hub2.getEmbeddingSpec();
    expect(spec?.spec).toBe("emb/mock-embed-8");
    const out = await hub2.embed(["今晚想吃红油火锅"]);
    expect(out).not.toBeNull();
    expect(out!.vectors).toHaveLength(1);
    expect(out!.model).toBe("mock-embed-8");
  });
});

describe("P19 记忆库语义检索升级与一键重建索引", () => {
  it("字面零重合时本地哈希完全抓不到，远程 embedding 精准召回", async () => {
    const store = new PersonalMemoryStore(":memory:");
    cleanups.push(() => store.close());

    store.upsert({
      layer: "semantic",
      category: "preference",
      key: "diet/avoid",
      content: "术后恢复期严格控制饮食，避免重口与刺激性食物",
    });
    store.upsert({
      layer: "semantic",
      category: "preference",
      key: "diet/coffee",
      content: "早上习惯喝一杯美式咖啡",
    });

    const q = "spicy hotpot";
    // 默认（未注入远程）检索：本地哈希只描述字面字符，
    // 与存储内容（饮食控制/重口/刺激）零字面重合的英文查询，相似度不足以推入结果列表
    const missHits = store.search({ query: q });
    expect(missHits.find((m) => m.key === "diet/avoid")).toBeUndefined();

    // 注入远程查询向量来源（Mock），先 prime，再 search 就能精准召回
    const mock = await startMockEmbedServer();
    cleanups.push(mock.close);
    const client = new OpenAIEmbeddingsClient({
      baseUrl: mock.url,
      model: "mock-embed-8",
    });
    store.setQueryEmbedder((texts) => client.embed(texts));
    await store.primeQueryVector(q);

    const hits = store.search({ query: q });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].key).toBe("diet/avoid");
    expect(hits[0].content).toContain("避免重口与刺激性食物");
  });

  it("切换远程 embedding 模型后 reindex 重建索引，维度与 spec 全部对齐", async () => {
    const mock = await startMockEmbedServer();
    cleanups.push(mock.close);

    const store = new PersonalMemoryStore(":memory:");
    cleanups.push(() => store.close());

    // 先用本地哈希写入两条（默认 embedding_spec 应为 local-hash-128）
    store.upsert({
      layer: "semantic",
      key: "diet/avoid",
      content: "肠胃炎恢复期间忌辛辣",
    });
    store.upsert({
      layer: "semantic",
      key: "person/old_zhang",
      content: "老张是后端负责人",
    });
    expect(store.getEmbeddingSpec()).toBe("local-hash-128");
    expect(store.getEmbeddingDims()).toBe(128);

    // 用 Mock 远程引擎（8 维）重建索引
    const client = new OpenAIEmbeddingsClient({
      baseUrl: mock.url,
      model: "mock-embed-8",
    });
    const updated = await store.reindexEmbeddings(
      (texts) => client.embed(texts),
      "mock/mock-embed-8",
    );
    expect(updated).toBe(2);
    expect(store.getEmbeddingSpec()).toBe("mock/mock-embed-8");
    expect(store.getEmbeddingDims()).toBe(8);

    // 远程向量检索仍能命中
    store.setQueryEmbedder((texts) => client.embed(texts));
    await store.primeQueryVector("红油火锅能吃吗");
    const hits = store.search({ query: "红油火锅能吃吗" });
    expect(hits[0]?.key).toBe("diet/avoid");
  });

  it("维度不一致的旧数据在检索时自动现场降级，绝不报错", async () => {
    const mock = await startMockEmbedServer();
    cleanups.push(mock.close);

    const store = new PersonalMemoryStore(":memory:");
    cleanups.push(() => store.close());

    store.upsert({
      layer: "semantic",
      key: "note/misc",
      content: "随便一条本地记录",
    });

    // 没 reindex，存储向量仍是 128 维本地哈希；但查询向量被强制 prime 成 8 维远程向量
    const client = new OpenAIEmbeddingsClient({
      baseUrl: mock.url,
      model: "mock-embed-8",
    });
    store.setQueryEmbedder((texts) => client.embed(texts));
    await store.primeQueryVector("红油火锅");

    // 不应抛错；内部应对存储向量现场重算（computeLocalEmbedding 兜底）以匹配查询向量维度
    expect(() => store.search({ query: "红油火锅" })).not.toThrow();
  });

  it("并发预取远程查询向量互不覆盖：慢查询 A 与快查询 B 各自命中预期，失败查询只清自身缓存", async () => {
    const store = new PersonalMemoryStore(":memory:");
    cleanups.push(() => store.close());

    store.upsert({
      layer: "semantic",
      key: "diet/avoid",
      content: "术后恢复期严格控制饮食，避免重口与刺激性食物",
    });
    store.upsert({
      layer: "semantic",
      key: "diet/brew",
      content: "早上习惯喝一杯美式咖啡",
    });

    // 可控延迟假 embedder：「辣」组慢（50ms）→ 方向 0；「咖啡」组快（10ms）→ 方向 1；
    // 含 boom 的文本模拟远程失败（抛错）
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const delayedEmbed = async (texts: string[]) => {
      const vectors = await Promise.all(
        texts.map(async (text) => {
          const t = text.toLowerCase();
          if (t.includes("boom")) {
            await sleep(10);
            throw new Error("模拟远程 embedding 失败");
          }
          const spicy = /火锅|辣|辛辣|刺激|重口|spicy|hotpot/.test(t);
          await sleep(spicy ? 50 : 10);
          const v = new Float32Array(8);
          v[spicy ? 0 : 1] = 1;
          return v;
        }),
      );
      return { vectors, model: "delayed-embed-8" };
    };

    // 先把库存向量重建到假模型的 8 维空间，再挂为查询向量来源
    await store.reindexEmbeddings(delayedEmbed, "fake/delayed-embed-8");
    store.setQueryEmbedder(delayedEmbed);

    // 并发预取：A 慢（50ms）、B 快（10ms）。旧单槽实现会被后完成的 A 覆盖，
    // 新实现按查询字符串各自缓存，互不干扰
    const queryA = "spicy hotpot";
    const queryB = "morning coffee";
    const [vecA, vecB] = await Promise.all([
      store.primeQueryVector(queryA),
      store.primeQueryVector(queryB),
    ]);
    expect(vecA).not.toBeNull();
    expect(vecB).not.toBeNull();
    expect(vecA![0]).toBeCloseTo(1, 5);
    expect(vecB![1]).toBeCloseTo(1, 5);

    // 显式传向量（免共享状态依赖）：A 只命中「辣」语义的记忆
    const hitsA = store.search({ query: queryA, queryVector: vecA });
    expect(hitsA.map((m) => m.key)).toEqual(["diet/avoid"]);
    // 缓存命中路径（与既有旧单测同写法）：B 只命中「咖啡」语义的记忆
    const hitsB = store.search({ query: queryB });
    expect(hitsB.map((m) => m.key)).toEqual(["diet/brew"]);

    // 失败查询只移除自身缓存项，绝不清空其他并发查询的缓存
    const vecC = await store.primeQueryVector("boom 触发失败");
    expect(vecC).toBeNull();
    const hitsA2 = store.search({ query: queryA });
    expect(hitsA2.map((m) => m.key)).toEqual(["diet/avoid"]);
    const hitsB2 = store.search({ query: queryB });
    expect(hitsB2.map((m) => m.key)).toEqual(["diet/brew"]);
  });
});
