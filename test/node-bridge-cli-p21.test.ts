import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeReconnectDelay,
  NODE_CLI_USAGE,
  NodeConnectorConfigError,
  normalizeNodeConnectUrl,
  parseNodeCliArgs,
  redactNodeSecret,
} from "../src/node-bridge.js";

const TOKEN = "cli_secret_Abc_123_xYz";
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("P21 本地节点 CLI 参数解析（纯函数，不启动进程）", () => {
  it("支持环境变量、内联口令以及空格/等号两种参数形式", () => {
    expect(parseNodeCliArgs(["--connect", "https://pa.example.com"], { POCKETAGENT_TOKEN: `  ${TOKEN}  ` })).toEqual({
      help: false,
      options: { connectUrl: "https://pa.example.com", token: TOKEN },
    });
    expect(
      parseNodeCliArgs(
        ["--connect=https://pa.example.com", `--token=${TOKEN}`, "--name=  我的 MacBook  ", "--node-id=node_12345678"],
        {},
      ),
    ).toEqual({
      help: false,
      options: {
        connectUrl: "https://pa.example.com",
        token: TOKEN,
        name: "我的 MacBook",
        nodeId: "node_12345678",
      },
    });
    expect(
      parseNodeCliArgs(["--name", "书房 Mac mini", "--node-id", "abcdefgh", "--token", TOKEN, "--connect", "https://pa.example.com/pa/"], {
        POCKETAGENT_TOKEN: "env-token-should-lose",
      }),
    ).toEqual({
      help: false,
      options: {
        connectUrl: "https://pa.example.com/pa/",
        token: TOKEN,
        name: "书房 Mac mini",
        nodeId: "abcdefgh",
      },
    });
  });

  it("帮助优先于缺少连接参数，并说明 argv 可见性、环境变量、口令文件和本地权限边界", () => {
    expect(parseNodeCliArgs(["--help"])).toEqual({ help: true });
    expect(parseNodeCliArgs(["-h", "--token", TOKEN])).toEqual({ help: true });
    expect(NODE_CLI_USAGE).toContain("pocketagent node --connect");
    expect(NODE_CLI_USAGE).toContain("--token");
    expect(NODE_CLI_USAGE).toMatch(/进程参数/);
    expect(NODE_CLI_USAGE).toMatch(/会出现在进程参数里/);
    expect(NODE_CLI_USAGE).toContain("POCKETAGENT_TOKEN");
    expect(NODE_CLI_USAGE).toContain("--token-file");
    expect(NODE_CLI_USAGE).toMatch(/权限策略/);
    expect(NODE_CLI_USAGE).toMatch(/VaultManager|路径白名单/);
    expect(NODE_CLI_USAGE).toMatch(/符号链接/);
  });

  it("口令文件支持 BOM/空白；最后给出的口令来源生效且不回显口令", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pa-node-cli-"));
    dirs.push(dir);
    const tokenFile = path.join(dir, "token.txt");
    const fromFile = "file_secret_FileToken_789";
    await writeFile(tokenFile, `\uFEFF  ${fromFile}\r\n`, "utf8");
    expect(parseNodeCliArgs(["--connect", "https://pa.example.com", "--token-file", tokenFile])).toEqual({
      help: false,
      options: { connectUrl: "https://pa.example.com", token: fromFile },
    });
    expect(
      parseNodeCliArgs(["--connect", "https://pa.example.com", "--token", TOKEN, "--token-file", tokenFile], {
        POCKETAGENT_TOKEN: "env-should-not-win",
      }),
    ).toEqual({ help: false, options: { connectUrl: "https://pa.example.com", token: fromFile } });
    expect(
      parseNodeCliArgs(["--connect", "https://pa.example.com", "--token-file", tokenFile, "--token", ` ${TOKEN} `], {
        POCKETAGENT_TOKEN: "env-should-not-win",
      }),
    ).toEqual({ help: false, options: { connectUrl: "https://pa.example.com", token: TOKEN } });
    expect(
      parseNodeCliArgs(["--connect=https://pa.example.com", `--token-file=${tokenFile}`, `--token=${TOKEN}`]),
    ).toEqual({ help: false, options: { connectUrl: "https://pa.example.com", token: TOKEN } });

    const missing = path.join(dir, `missing-${TOKEN}.txt`);
    const unreadable = parseNodeCliArgs(["--connect", "https://pa.example.com", "--token-file", missing], {
      POCKETAGENT_TOKEN: TOKEN,
    });
    expect(unreadable).toEqual({ help: false, error: "无法读取 --token-file 指定的口令文件" });
    expect(JSON.stringify(unreadable)).not.toContain(TOKEN);

    const emptyFile = path.join(dir, "empty.txt");
    await writeFile(emptyFile, " \n\t", "utf8");
    const empty = parseNodeCliArgs(["--connect", "https://pa.example.com", "--token-file", emptyFile], {
      POCKETAGENT_TOKEN: TOKEN,
    });
    expect(empty.error).toContain("缺少访问口令");
    expect(JSON.stringify(empty)).not.toContain(TOKEN);
  });

  it("缺少令牌、未知参数或误传位置参数时给出固定错误，不回显令牌", () => {
    const connect = ["--connect", "https://pa.example.com"];
    for (const argv of [[], ["--name", "无地址 Mac"], ["--token", TOKEN]]) {
      const parsed = parseNodeCliArgs(argv, {});
      expect(parsed).toEqual({ help: false, error: "缺少 --connect <云端地址>" });
      expect(JSON.stringify(parsed)).not.toContain(TOKEN);
    }
    const noToken = parseNodeCliArgs(connect, { POCKETAGENT_TOKEN: "   " });
    expect(noToken.error).toBe("缺少访问口令：请设置 POCKETAGENT_TOKEN，或使用 --token-file / --token");
    expect(JSON.stringify(noToken)).not.toContain(TOKEN);

    const withValue = parseNodeCliArgs([...connect, `--bogus=${TOKEN}`], {});
    expect(withValue).toEqual({ help: false, error: "无法识别的参数：--bogus" });
    expect(JSON.stringify(withValue)).not.toContain(TOKEN);
    const withSpaceValue = parseNodeCliArgs([...connect, "--bogus", TOKEN], {});
    expect(withSpaceValue).toEqual({ help: false, error: "无法识别的参数：--bogus" });
    expect(JSON.stringify(withSpaceValue)).not.toContain(TOKEN);
    const positional = parseNodeCliArgs([...connect, TOKEN], {});
    expect(positional).toEqual({ help: false, error: "无法识别的参数：（位置参数）" });
    expect(JSON.stringify(positional)).not.toContain(TOKEN);
  });

  it("按顺序报告缺少的参数值与非法节点 ID/显示名", () => {
    expect(parseNodeCliArgs(["--connect"], {})).toEqual({ help: false, error: "--connect 缺少云端地址" });
    expect(parseNodeCliArgs(["--connect="], {})).toEqual({ help: false, error: "--connect 缺少云端地址" });
    const connect = ["--connect", "https://pa.example.com"];
    expect(parseNodeCliArgs([...connect, "--name"], {})).toEqual({ help: false, error: "--name 缺少节点显示名" });
    expect(parseNodeCliArgs([...connect, "--node-id"], {})).toEqual({ help: false, error: "--node-id 缺少节点 ID" });
    expect(parseNodeCliArgs([...connect, "--token"], {})).toEqual({
      help: false,
      error: "--token 缺少访问口令（也可用 POCKETAGENT_TOKEN 或 --token-file）",
    });
    expect(parseNodeCliArgs([...connect, "--token="], {})).toEqual({
      help: false,
      error: "--token 缺少访问口令（也可用 POCKETAGENT_TOKEN 或 --token-file）",
    });
    expect(parseNodeCliArgs([...connect, "--token-file"], {})).toEqual({
      help: false,
      error: "--token-file 缺少文件路径",
    });
    for (const nodeId of ["short", "bad id", "bad/id", "节点12345678", "a".repeat(97)]) {
      expect(parseNodeCliArgs([...connect, "--node-id", nodeId], { POCKETAGENT_TOKEN: TOKEN })).toEqual({
        help: false,
        error: "--node-id 格式非法",
      });
    }
    for (const nodeId of ["a".repeat(8), "a".repeat(96), "Node_ID-01234567"]) {
      const parsed = parseNodeCliArgs([...connect, "--node-id", nodeId], { POCKETAGENT_TOKEN: TOKEN });
      expect(parsed.error).toBeUndefined();
      expect(parsed.options?.nodeId).toBe(nodeId);
    }
    expect(parseNodeCliArgs([...connect, "--name", "x".repeat(81)], { POCKETAGENT_TOKEN: TOKEN })).toEqual({
      help: false,
      error: "--name 过长（最多 80 字符）",
    });
    const boundary = parseNodeCliArgs([...connect, "--name", ` ${"x".repeat(80)} `], { POCKETAGENT_TOKEN: TOKEN });
    expect(boundary.options?.name).toBe("x".repeat(80));
  });
});

describe("P21 连接地址、退避与脱敏纯函数", () => {
  it("规范化公网 HTTPS 与回环 HTTP，保留路径前缀并拒绝不安全形态", () => {
    expect(normalizeNodeConnectUrl("https://pa.example.com")).toBe("https://pa.example.com");
    expect(normalizeNodeConnectUrl("  https://pa.example.com/  ")).toBe("https://pa.example.com");
    expect(normalizeNodeConnectUrl("https://pa.example.com///")).toBe("https://pa.example.com");
    expect(normalizeNodeConnectUrl("https://pa.example.com/prefix/")).toBe("https://pa.example.com/prefix");
    expect(normalizeNodeConnectUrl("https://pa.example.com:8443/a/b")).toBe("https://pa.example.com:8443/a/b");
    for (const [loopback, expected] of [
      ["http://127.0.0.1:8787", "http://127.0.0.1:8787"],
      ["http://127.0.0.1:8787/", "http://127.0.0.1:8787"],
      ["http://localhost:8787/pa/", "http://localhost:8787/pa"],
      ["http://[::1]:8787/", "http://[::1]:8787"],
    ] as const) {
      expect(normalizeNodeConnectUrl(loopback)).toBe(expected);
    }
    expect(normalizeNodeConnectUrl("http://[::1]:8787/pa/")).toBe("http://[::1]:8787/pa");
  });

  it("拒绝远端明文 HTTP、内嵌凭据、查询串、锚点与非法协议，错误不回显原值", () => {
    const cases = [
      "http://pa.example.com",
      "http://192.168.1.10:8787",
      "https://user:super-secret-password@pa.example.com",
      "https://pa.example.com?token=super-secret-query",
      "https://pa.example.com/#super-secret-hash",
      "ftp://pa.example.com/path",
      "not a url super-secret-raw",
      "",
    ];
    for (const raw of cases) {
      let caught: unknown;
      try {
        normalizeNodeConnectUrl(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(NodeConnectorConfigError);
      expect(String((caught as Error).message)).not.toContain("super-secret");
      expect(String((caught as Error).message)).not.toContain("token=");
    }
  });

  it("重连延迟为封顶的指数退避，并只在边界内抖动", () => {
    const fixed = { initialDelayMs: 100, maxDelayMs: 1_000, multiplier: 2, jitterRatio: 0 };
    expect([1, 2, 3, 4, 5, 6, 100].map((attempt) => computeReconnectDelay(attempt, fixed))).toEqual([
      100, 200, 400, 800, 1_000, 1_000, 1_000,
    ]);
    expect(computeReconnectDelay(0, fixed)).toBe(100);
    const jitter = { initialDelayMs: 100, maxDelayMs: 1_000, multiplier: 2, jitterRatio: 0.2 };
    expect(computeReconnectDelay(1, jitter, () => 0)).toBe(80);
    expect(computeReconnectDelay(1, jitter, () => 1)).toBe(120);
    expect(computeReconnectDelay(1, jitter, () => 0.5)).toBe(100);
    // 抖动后仍不超过 max。
    expect(computeReconnectDelay(5, jitter, () => 1)).toBe(1_000);
    expect(computeReconnectDelay(5, jitter, () => 0)).toBe(800);
    // 默认参数为 500ms 起、30s 封顶、2 倍增长；极端抖动仍落在 [400,600]。
    expect(computeReconnectDelay(1, {}, () => 0)).toBe(400);
    expect(computeReconnectDelay(1, {}, () => 1)).toBe(600);
    expect(computeReconnectDelay(20, {}, () => 1)).toBe(30_000);
    expect(computeReconnectDelay(20, {}, () => 0)).toBe(24_000);
    const fractional = { initialDelayMs: 5, maxDelayMs: 20, multiplier: 1.5, jitterRatio: 0.25 };
    expect(computeReconnectDelay(2, fractional, () => 0)).toBe(6);
    expect(computeReconnectDelay(2, fractional, () => 1)).toBe(9);
  });

  it("脱敏替换全部口令出现位置，不把替换符当成模式", () => {
    expect(redactNodeSecret(`a ${TOKEN} b ${TOKEN} c`, TOKEN)).toBe("a [REDACTED] b [REDACTED] c");
    expect(redactNodeSecret("no secret here", TOKEN)).toBe("no secret here");
    expect(redactNodeSecret("keep me", "")).toBe("keep me");
    expect(redactNodeSecret("x $& y $&", "$&")).toBe("x [REDACTED] y [REDACTED]");
    expect(redactNodeSecret(`prefix-${TOKEN}-suffix`, TOKEN)).toBe("prefix-[REDACTED]-suffix");
  });
});
