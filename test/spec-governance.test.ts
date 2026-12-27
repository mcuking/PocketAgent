import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Black-box regression suite for scripts/spec.mjs.
 *
 * Every fixture lives in its own OS temp directory. The CLI is spawned with an
 * explicit --root and never touches the repository's real spec/ records or the
 * user's runtime state.
 */
const SCRIPT = fileURLToPath(new URL("../scripts/spec.mjs", import.meta.url));
const ADR_ID = "ADR-0001";
const TEST_ID = "TEST-0001";
const ADR_PATH = "spec/issues/adr/ADR-0001-fixture-decision.md";
const TEST_PATH = "spec/issues/test/TEST-0001-fixture-verification.md";
const INDEX_PATH = "spec/INDEX.md";

type RecordType = "idea" | "adr" | "bug" | "test";
type Command = "index" | "check";

const META: Record<
  RecordType,
  { prefix: string; status: string; label: string; sections: string[] }
> = {
  idea: {
    prefix: "IDEA",
    status: "open",
    label: "想法与探索",
    sections: ["背景与问题", "约束与已知事实", "备选方向与推演", "结论与下一步"],
  },
  adr: {
    prefix: "ADR",
    status: "proposed",
    label: "架构决策",
    sections: ["背景与问题", "决策", "备选方案与淘汰原因", "后果", "验证与回访"],
  },
  bug: {
    prefix: "BUG",
    status: "open",
    label: "缺陷与修复",
    sections: [
      "现象与影响",
      "复现与证据",
      "根因分析",
      "修复方案与改动",
      "回归验证",
      "遗留与跟进",
    ],
  },
  test: {
    prefix: "TEST",
    status: "planned",
    label: "验证与证据",
    sections: ["目标与范围", "验收标准", "测试计划", "实测记录", "结论与遗留"],
  },
};

interface BodyOptions {
  omit?: string[];
  overrides?: Record<string, string>;
  duplicate?: string[];
  append?: string;
}

function makeBody(type: RecordType, id: string, title: string, options: BodyOptions = {}): string {
  const lines = [`# ${id}: ${title}`, ""];
  for (const section of META[type].sections) {
    if (options.omit?.includes(section)) continue;
    lines.push(`## ${section}`, "");
    lines.push(options.overrides?.[section] ?? "该章节记录可核验的具体事实、取舍与结论。", "");
    if (options.duplicate?.includes(section)) {
      lines.push(`## ${section}`, "", "重复出现的章节内容。", "");
    }
  }
  if (options.append !== undefined) lines.push(options.append);
  return lines.join("\n");
}

/** 用替换文本取代生成的唯一 H1；传 null 表示完全移除 H1 行。 */
function replaceH1(type: RecordType, id: string, title: string, replacement: string | null): string {
  const lines = makeBody(type, id, title).split("\n");
  assert.ok(lines[0].startsWith(`# ${id}:`), `makeBody 应为 ${id} 生成 H1`);
  assert.equal(lines[1], "", "makeBody 应在 H1 后保留空行");
  return [replacement, ...lines.slice(2)]
    .filter((line): line is string => line !== null)
    .join("\n");
}

interface RecordOptions {
  id?: string;
  type?: RecordType;
  slug?: string;
  path?: string;
  title?: string;
  status?: string;
  created?: string;
  updated?: string;
  related?: string[];
  supersedes?: string[];
  successor?: string | null;
  overrides?: Record<string, string | null>;
  body?: string;
  bodyOptions?: BodyOptions;
}

function makeRecord(options: RecordOptions = {}): string {
  const type = options.type ?? "adr";
  const meta = META[type];
  const id = options.id ?? `${meta.prefix}-0001`;
  const title = options.title ?? `${id} 测试记录`;
  const fields: Record<string, string> = {
    id,
    type,
    title,
    status: options.status ?? meta.status,
    created: options.created ?? "2026-12-27",
    updated: options.updated ?? "2026-12-27",
    related: `[${(options.related ?? []).join(", ")}]`,
  };
  if (type === "adr") {
    fields.supersedes = `[${(options.supersedes ?? []).join(", ")}]`;
    fields.superseded_by = options.successor ?? "null";
  }
  for (const [key, value] of Object.entries(options.overrides ?? {})) {
    if (value === null) delete fields[key];
    else fields[key] = value;
  }
  const body = options.body ?? makeBody(type, id, title, options.bodyOptions);
  return `---\n${Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n")}\n---\n${body}`;
}

function recordPathFor(type: RecordType, id: string, slug = "fixture-record"): string {
  return `spec/issues/${type}/${id}-${slug}.md`;
}

function baseFiles(): Record<string, string> {
  return {
    "AGENTS.md": "# Fixture constitution\n\n[系统架构蓝图](spec/architecture/BLUEPRINT.md)\n",
    "README.md": "# Fixture repository\n\n[Constitution](AGENTS.md)\n",
    "spec/README.md": [
      "# 规格站说明",
      "",
      "[架构蓝图](architecture/BLUEPRINT.md)",
      "[带锚点](architecture/BLUEPRINT.md#section)",
      "[带查询](architecture/BLUEPRINT.md?plain=1)",
      "[目录](architecture)",
      "[百分号编码](architecture/BLUEPRINT%2Emd)",
      "![合法图片链接](architecture)",
      "",
    ].join("\n"),
    "spec/architecture/BLUEPRINT.md": [
      "# 系统架构蓝图（测试夹具）",
      "",
      "[ADR](../issues/adr/ADR-0001-fixture-decision.md) · [TEST](../issues/test/TEST-0001-fixture-verification.md)",
      "",
    ].join("\n"),
    "spec/templates/idea.md": "# IDEA 模板\n\n复制到 `spec/issues/idea/`。\n",
    "spec/templates/adr.md": "# ADR 模板\n\n复制到 `spec/issues/adr/`。\n",
    "spec/templates/bug.md": "# BUG 模板\n\n复制到 `spec/issues/bug/`。\n",
    "spec/templates/test.md": "# TEST 模板\n\n复制到 `spec/issues/test/`。\n",
    [ADR_PATH]: makeRecord({
      id: ADR_ID,
      type: "adr",
      slug: "fixture-decision",
      title: "Fixture decision",
      related: [TEST_ID],
    }),
    [TEST_PATH]: makeRecord({
      id: TEST_ID,
      type: "test",
      slug: "fixture-verification",
      title: "Fixture verification",
      related: [ADR_ID],
    }),
  };
}

function write(root: string, relative: string, content: string | Buffer): void {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function read(root: string, relative: string): string {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

function remove(root: string, relative: string): void {
  fs.rmSync(path.join(root, relative), { recursive: true, force: true });
}

function exists(root: string, relative: string): boolean {
  return fs.existsSync(path.join(root, relative));
}

function edit(root: string, relative: string, change: (before: string) => string): void {
  const before = read(root, relative);
  const after = change(before);
  assert.notEqual(after, before, `测试必须先实际改变 ${relative}`);
  write(root, relative, after);
}

function replaceOnce(root: string, relative: string, before: string, after: string): void {
  const original = read(root, relative);
  assert.equal(original.split(before).length - 1, 1, `期望 ${relative} 中恰有一处 ${before}`);
  edit(root, relative, (text) => text.replace(before, () => after));
}

function addRecord(root: string, options: RecordOptions): string {
  const type = options.type ?? "adr";
  const id = options.id ?? `${META[type].prefix}-0002`;
  const relative = options.path ?? recordPathFor(type, id, options.slug);
  write(root, relative, makeRecord(options));
  return relative;
}

function runSpec(rootOrArgs: string | string[], maybeArgs: string[] = []): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const args =
    typeof rootOrArgs === "string" ? [...maybeArgs, "--root", rootOrArgs] : rootOrArgs;
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(result.error, undefined, `无法运行规格校验器：${String(result.error)}`);
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function runCommand(root: string, command: Command) {
  return runSpec(root, [command]);
}

function assertOk(
  result: { status: number | null; stdout: string; stderr: string },
  label: string,
): void {
  assert.equal(result.status, 0, `${label}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
}

function assertRejected(
  result: { status: number | null; stdout: string; stderr: string },
  patterns: Array<string | RegExp>,
  label = "",
): void {
  assert.notEqual(result.status, 0, `${label}\n预期拒绝，实际退出码为 0：${result.stdout}`);
  assert.equal(result.stdout, "", `${label} 失败时不应打印成功输出`);
  for (const pattern of patterns) {
    if (typeof pattern === "string") {
      assert.ok(result.stderr.includes(pattern), `${label} stderr 应包含 ${pattern}\n${result.stderr}`);
    } else {
      assert.match(result.stderr, pattern, label);
    }
  }
}

function hasErrorAt(result: { stderr: string }, file: string, message: string | RegExp): boolean {
  return result.stderr
    .split("\n")
    .some(
      (line) =>
        line.startsWith(`${file}: `) &&
        (typeof message === "string" ? line.includes(message) : message.test(line)),
    );
}

function withColdRepo(run: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pocketagent-spec-"));
  try {
    for (const [relative, content] of Object.entries(baseFiles())) write(root, relative, content);
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function withReadyRepo(run: (root: string) => void): void {
  withColdRepo((root) => {
    const indexed = runCommand(root, "index");
    assertOk(indexed, "夹具初始化：index");
    const checked = runCommand(root, "check");
    assertOk(checked, "夹具初始化：check");
    run(root);
  });
}

function expectRejected(
  mutate: (root: string) => void,
  patterns: Array<string | RegExp>,
  options: { command?: Command; label?: string } = {},
): void {
  const command = options.command ?? "check";
  withReadyRepo((root) => {
    mutate(root);
    const before = fs.readFileSync(path.join(root, INDEX_PATH));
    const result = runCommand(root, command);
    assertRejected(result, patterns, options.label);
    assert.deepEqual(fs.readFileSync(path.join(root, INDEX_PATH)), before, "失败命令不得改写索引");
  });
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

describe("规格治理：索引生成与稳定基线", () => {
  it("冷启动 index 创建唯一派生索引，check 只读通过，重复生成逐字节幂等", () => {
    withColdRepo((root) => {
      assert.equal(exists(root, INDEX_PATH), false, "冷启动不应预置 INDEX");
      const indexed = runCommand(root, "index");
      assertOk(indexed, "cold index");
      assert.equal(
        indexed.stdout.trim(),
        "spec index written: spec/INDEX.md (2 records; ADR 1, IDEA 0, BUG 0, TEST 1)",
      );
      assert.equal(indexed.stderr, "");
      const first = fs.readFileSync(path.join(root, INDEX_PATH));
      const text = first.toString("utf8");
      assert.ok(text.startsWith("# 工程记录索引\n"), "生成的索引应有稳定标题");
      assert.ok(text.includes("当前记录：2 条（ADR 1 · IDEA 0 · BUG 0 · TEST 1）。"));
      assert.ok(text.includes("| [ADR-0001](issues/adr/ADR-0001-fixture-decision.md) | proposed |"));
      assert.ok(text.includes("| [TEST-0001](issues/test/TEST-0001-fixture-verification.md) | planned |"));
      assert.ok(text.includes("[规格站说明](README.md)"));
      assert.ok(text.includes("[系统架构蓝图](architecture/BLUEPRINT.md)"));
      assert.equal(text.includes("\r"), false);
      assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"));
      assert.equal(text.includes(root), false, "索引不得泄漏夹具的宿主绝对路径");
      assert.equal(exists(root, "spec/issues/idea"), false);
      assert.equal(exists(root, "spec/issues/bug"), false);

      const checked = runCommand(root, "check");
      assertOk(checked, "cold check");
      assert.equal(
        checked.stdout.trim(),
        "spec check passed: 2 records (ADR 1, IDEA 0, BUG 0, TEST 1)",
      );
      assert.equal(checked.stderr, "");
      assert.deepEqual(fs.readFileSync(path.join(root, INDEX_PATH)), first, "check 不得写文件");

      const regenerated = runCommand(root, "index");
      assertOk(regenerated, "second index");
      const second = fs.readFileSync(path.join(root, INDEX_PATH));
      assert.ok(first.equals(second), "第二次生成必须逐字节相同");
      assert.equal(sha256(first), sha256(second));
      assertOk(runCommand(root, "check"), "idempotent check");
    });
  });

  it("AGENTS 与规格说明在冷启动时可预先链接尚未生成的 INDEX，生成后通过 check", () => {
    withColdRepo((root) => {
      edit(root, "AGENTS.md", (text) => `${text}\n[工程记录索引](spec/INDEX.md)\n`);
      edit(root, "spec/README.md", (text) => `${text}\n[全量索引](INDEX.md#记录)\n`);
      assert.equal(exists(root, INDEX_PATH), false);
      const indexed = runCommand(root, "index");
      assertOk(indexed, "bootstrap links index");
      assert.ok(read(root, INDEX_PATH).includes("[系统架构蓝图](architecture/BLUEPRINT.md)"));
      assertOk(runCommand(root, "check"), "bootstrap links check");
    });
  });

  it("不存在的 spec/issues 与空目录都表示零条记录，不擅自创建类型目录", () => {
    withColdRepo((root) => {
      write(root, "spec/architecture/BLUEPRINT.md", "# 空记录夹具蓝图\n\n本夹具没有记录链接。\n");
      remove(root, "spec/issues");
      const indexed = runCommand(root, "index");
      assertOk(indexed, "zero records index");
      assert.equal(
        indexed.stdout.trim(),
        "spec index written: spec/INDEX.md (0 records; ADR 0, IDEA 0, BUG 0, TEST 0)",
      );
      const text = read(root, INDEX_PATH);
      assert.ok(text.includes("当前记录：0 条（ADR 0 · IDEA 0 · BUG 0 · TEST 0）。"));
      for (const type of ["adr", "idea", "bug", "test"] as const) {
        assert.ok(text.includes(`### ${META[type].prefix} — ${META[type].label} (0)`));
        assert.ok(text.includes(`暂无记录；新增时复制 \`templates/${type}.md\`。`));
      }
      assertOk(runCommand(root, "check"), "zero records check");
      assert.equal(exists(root, "spec/issues"), false);
    });
    withColdRepo((root) => {
      write(root, "spec/architecture/BLUEPRINT.md", "# 空记录夹具蓝图\n\n本夹具没有记录链接。\n");
      remove(root, "spec/issues");
      fs.mkdirSync(path.join(root, "spec/issues"));
      const indexed = runCommand(root, "index");
      assertOk(indexed, "empty issues dir index");
      assert.equal(exists(root, "spec/issues/idea"), false);
      assertOk(runCommand(root, "check"), "empty issues dir check");
    });
  });

  it("规格与记录接受 CRLF 输入，生成索引仍为确定性的 LF 文本", () => {
    withColdRepo((root) => {
      edit(root, ADR_PATH, (text) => text.replace(/\n/g, "\r\n"));
      edit(root, TEST_PATH, (text) => text.replace(/\n/g, "\r\n"));
      edit(root, "spec/README.md", (text) => text.replace(/\n/g, "\r\n"));
      assertOk(runCommand(root, "index"), "CRLF index");
      const indexed = read(root, INDEX_PATH);
      assert.equal(indexed.includes("\r"), false);
      assertOk(runCommand(root, "check"), "CRLF check");
    });
  });

  it("promoted IDEA 必须通过双向 related 锚定产出记录", () => {
    withColdRepo((root) => {
      addRecord(root, { id: "IDEA-0001", type: "idea", status: "promoted", related: [ADR_ID] });
      replaceOnce(root, ADR_PATH, `related: [${TEST_ID}]`, `related: [${TEST_ID}, IDEA-0001]`);
      assertOk(runCommand(root, "index"), "promoted with evidence index");
      assertOk(runCommand(root, "check"), "promoted with evidence check");
      const text = read(root, INDEX_PATH);
      assert.ok(text.includes("当前记录：3 条（ADR 1 · IDEA 1 · BUG 0 · TEST 1）。"));
      assert.ok(text.includes("| [IDEA-0001](issues/idea/IDEA-0001-fixture-record.md) | promoted |"));
    });
    expectRejected(
      (root) => {
        addRecord(root, { id: "IDEA-0001", type: "idea", status: "promoted", related: [] });
      },
      ["status=promoted 的 IDEA 必须至少关联一条产出记录"],
      { label: "promoted 无关联" },
    );
  });

  it("索引按 ADR、IDEA、BUG、TEST 分组并按 ID 排序，关联列排序且标题转义竖线", () => {
    withColdRepo((root) => {
      const ideaSlugs = new Map([
        ["IDEA-0010", "later-idea"],
        ["IDEA-0002", "earlier-idea"],
      ]);
      for (const [id, slug] of [...ideaSlugs.entries()].reverse()) {
        addRecord(root, {
          id,
          type: "idea",
          slug,
          title: id === "IDEA-0002" ? "Idea | quoted title" : "Later idea",
          related: id === "IDEA-0002" ? [TEST_ID, ADR_ID] : [ADR_ID],
        });
      }
      addRecord(root, {
        id: "BUG-0009",
        type: "bug",
        slug: "escaped-pipe",
        title: "Bug | pipe",
      });
      replaceOnce(
        root,
        ADR_PATH,
        `related: [${TEST_ID}]`,
        `related: [${TEST_ID}, IDEA-0010, IDEA-0002]`,
      );
      replaceOnce(
        root,
        TEST_PATH,
        `related: [${ADR_ID}]`,
        `related: [${ADR_ID}, IDEA-0002]`,
      );
      const indexed = runCommand(root, "index");
      assertOk(indexed, "ordered index");
      assert.equal(
        indexed.stdout.trim(),
        "spec index written: spec/INDEX.md (5 records; ADR 1, IDEA 2, BUG 1, TEST 1)",
      );
      const text = read(root, INDEX_PATH);
      const adrAt = text.indexOf("### ADR — 架构决策 (1)");
      const ideaAt = text.indexOf("### IDEA — 想法与探索 (2)");
      const bugAt = text.indexOf("### BUG — 缺陷与修复 (1)");
      const testAt = text.indexOf("### TEST — 验证与证据 (1)");
      assert.ok(adrAt >= 0 && adrAt < ideaAt && ideaAt < bugAt && bugAt < testAt);
      assert.ok(text.indexOf("IDEA-0002-earlier-idea.md") < text.indexOf("IDEA-0010-later-idea.md"));
      assert.ok(text.includes("| [IDEA-0002](issues/idea/IDEA-0002-earlier-idea.md) | open | Idea \\| quoted title | 2026-12-27 |"));
      assert.ok(text.includes("| [BUG-0009](issues/bug/BUG-0009-escaped-pipe.md) | open | Bug \\| pipe |"));
      const ideaRow = text.split("\n").find((line) => line.startsWith("| [IDEA-0002]("));
      assert.ok(ideaRow !== undefined);
      assert.ok(
        ideaRow.endsWith(
          `[ADR-0001](issues/adr/ADR-0001-fixture-decision.md), [TEST-0001](issues/test/TEST-0001-fixture-verification.md) |`,
        ),
        `related 应按 ID 排序：${ideaRow}`,
      );
      assertOk(runCommand(root, "check"), "ordered check");
    });
  });

  it("缺少、手改或 CRLF 化的 INDEX 被 check 拒绝，且 check 不改写文件", () => {
    withColdRepo((root) => {
      const result = runCommand(root, "check");
      assertRejected(result, ["spec/INDEX.md: 索引缺失或不是常规文件", "pnpm spec:index"]);
      assert.equal(exists(root, INDEX_PATH), false);
    });
    withReadyRepo((root) => {
      replaceOnce(root, INDEX_PATH, "| proposed |", "| accepted |");
      const tampered = fs.readFileSync(path.join(root, INDEX_PATH));
      const result = runCommand(root, "check");
      assertRejected(result, ["spec/INDEX.md: 索引与当前记录不一致", "pnpm spec:index"]);
      assert.deepEqual(fs.readFileSync(path.join(root, INDEX_PATH)), tampered);
    });
    withReadyRepo((root) => {
      edit(root, INDEX_PATH, (text) => text.replace(/\n/g, "\r\n"));
      const crlf = fs.readFileSync(path.join(root, INDEX_PATH));
      assertRejected(runCommand(root, "check"), ["spec/INDEX.md: 索引与当前记录不一致"]);
      assert.deepEqual(fs.readFileSync(path.join(root, INDEX_PATH)), crlf);
    });
  });

  it("记录变坏时 index 非零退出并保留旧索引；合法但过期的索引可由 index 重建", () => {
    expectRejected(
      (root) => {
        replaceOnce(root, ADR_PATH, "status: proposed", "status: done");
      },
      ["spec/issues/adr/ADR-0001-fixture-decision.md: 字段 status 不是 adr 的合法状态"],
      { command: "index", label: "broken record must not overwrite INDEX" },
    );
    withColdRepo((root) => {
      replaceOnce(root, ADR_PATH, "status: proposed", "status: done");
      assertRejected(runCommand(root, "index"), ["字段 status 不是 adr 的合法状态"]);
      assert.equal(exists(root, INDEX_PATH), false, "冷启动失败不得留下索引");
    });
    withReadyRepo((root) => {
      addRecord(root, {
        id: "IDEA-0001",
        type: "idea",
        slug: "linked-idea",
        related: [ADR_ID],
      });
      replaceOnce(root, ADR_PATH, `related: [${TEST_ID}]`, `related: [${TEST_ID}, IDEA-0001]`);
      assertOk(runCommand(root, "index"), "seed three records");
      assert.ok(read(root, INDEX_PATH).includes("IDEA-0001-linked-idea.md"));
      remove(root, recordPathFor("idea", "IDEA-0001", "linked-idea"));
      replaceOnce(root, ADR_PATH, `related: [${TEST_ID}, IDEA-0001]`, `related: [${TEST_ID}]`);
      assertRejected(runCommand(root, "check"), ["索引与当前记录不一致"]);
      const rebuilt = runCommand(root, "index");
      assertOk(rebuilt, "合法过期索引可重建");
      const text = read(root, INDEX_PATH);
      assert.ok(text.includes("当前记录：2 条（ADR 1 · IDEA 0 · BUG 0 · TEST 1）。"));
      assert.equal(text.includes("IDEA-0001"), false);
      assertOk(runCommand(root, "check"), "rebuilt check");
    });
  });
});

describe("规格治理：ADR 接受与显式取代链", () => {
  it("接受 A←B，并允许继续演化为 A←B←C 的有向链", () => {
    withReadyRepo((root) => {
      edit(root, ADR_PATH, (text) =>
        text
          .replace("status: proposed", "status: superseded")
          .replace("superseded_by: null", "superseded_by: ADR-0002"),
      );
      addRecord(root, {
        id: "ADR-0002",
        type: "adr",
        slug: "successor-b",
        status: "accepted",
        title: "Successor B",
        supersedes: [ADR_ID],
      });
      assertOk(runCommand(root, "index"), "A←B index");
      assertOk(runCommand(root, "check"), "A←B check");
      let text = read(root, INDEX_PATH);
      assert.ok(text.includes("当前记录：3 条（ADR 2 · IDEA 0 · BUG 0 · TEST 1）。"));
      assert.ok(text.includes("| [ADR-0001](issues/adr/ADR-0001-fixture-decision.md) | superseded |"));
      assert.ok(
        text.includes("| [ADR-0002](issues/adr/ADR-0002-successor-b.md) | accepted | Successor B |"),
      );

      edit(root, recordPathFor("adr", "ADR-0002", "successor-b"), (record) =>
        record
          .replace("status: accepted", "status: superseded")
          .replace("superseded_by: null", "superseded_by: ADR-0003"),
      );
      addRecord(root, {
        id: "ADR-0003",
        type: "adr",
        slug: "successor-c",
        status: "accepted",
        title: "Successor C",
        supersedes: ["ADR-0002"],
      });
      assertOk(runCommand(root, "index"), "A←B←C index");
      assertOk(runCommand(root, "check"), "A←B←C check");
      text = read(root, INDEX_PATH);
      assert.ok(text.includes("当前记录：4 条（ADR 3 · IDEA 0 · BUG 0 · TEST 1）。"));
      assert.ok(
        text.includes("| [ADR-0002](issues/adr/ADR-0002-successor-b.md) | superseded |"),
      );
      assert.ok(text.includes("| [ADR-0003](issues/adr/ADR-0003-successor-c.md) | accepted |"));
      assert.ok(text.indexOf("ADR-0001-fixture-decision.md") >= 0);
    });
  });

  it("拒绝新 ADR 提议中或未采纳时宣告取代已接受记录", () => {
    for (const status of ["proposed", "rejected", "deprecated"] as const) {
      expectRejected(
        (root) => {
          edit(root, ADR_PATH, (text) =>
            text
              .replace("status: proposed", "status: superseded")
              .replace("superseded_by: null", "superseded_by: ADR-0002"),
          );
          addRecord(root, {
            id: "ADR-0002",
            type: "adr",
            slug: "not-adopted",
            status,
            supersedes: [ADR_ID],
          });
        },
        [
          `supersedes 非空要求当前 ADR 状态为 accepted 或 superseded（实际 ${status}）`,
          "superseded_by 目标 ADR-0002 必须为 accepted 或 superseded",
        ],
        { label: `successor status ${status}` },
      );
    }
  });

  it("拒绝只改新 ADR、却未把旧 ADR 标为 superseded 并填写继任者", () => {
    expectRejected(
      (root) => {
        addRecord(root, {
          id: "ADR-0002",
          type: "adr",
          status: "accepted",
          supersedes: [ADR_ID],
        });
      },
      [
        "supersedes 目标 ADR-0001 必须为 superseded（实际 proposed）",
        "替代关系不对称：ADR-0001.superseded_by 应为 ADR-0002",
      ],
    );
  });

  it("拒绝旧 ADR 已指向继任者、但继任者未声明 supersedes 的不对称", () => {
    expectRejected(
      (root) => {
        edit(root, ADR_PATH, (text) =>
          text
            .replace("status: proposed", "status: superseded")
            .replace("superseded_by: null", "superseded_by: ADR-0002"),
        );
        addRecord(root, { id: "ADR-0002", type: "adr", status: "accepted", supersedes: [] });
      },
      ["替代关系不对称：ADR-0002.supersedes 未包含 ADR-0001"],
    );
  });

  it("只允许 superseded 状态填写非空 superseded_by，且必须指向有效继任者", () => {
    expectRejected(
      (root) => {
        edit(root, ADR_PATH, (text) => text.replace("superseded_by: null", "superseded_by: ADR-0002"));
        addRecord(root, { id: "ADR-0002", type: "adr", status: "accepted", supersedes: [] });
      },
      [
        "只有 status=superseded 的 ADR 可以填写 superseded_by（当前 proposed）",
        "替代关系不对称：ADR-0002.supersedes 未包含 ADR-0001",
      ],
      { label: "proposed with successor" },
    );
    expectRejected(
      (root) => {
        edit(root, ADR_PATH, (text) =>
          text.replace("status: proposed", "status: superseded").replace("superseded_by: null", "superseded_by: ADR-0099"),
        );
      },
      ["superseded_by 指向不存在的 ADR ADR-0099"],
      { label: "missing successor" },
    );
    expectRejected(
      (root) => {
        edit(root, ADR_PATH, (text) =>
          text.replace("status: proposed", "status: superseded").replace("superseded_by: null", "superseded_by: ADR-0002"),
        );
        // ADR-0002 的 ID 前缀与声明的 type 不一致；即使文件本身另有错误，
        // 旧 ADR 的继任者解析也必须检查目标 type，而不是只看 ID 前缀。
        addRecord(root, {
          id: "ADR-0002",
          type: "bug",
          status: "open",
          path: "spec/issues/bug/ADR-0002-wrong-kind.md",
          related: [],
        });
      },
      [
        "superseded_by 只能指向 ADR 记录（ADR-0002 的 type 不是 adr）",
        "字段 id 前缀 ADR 与 type bug 不一致",
      ],
      { label: "successor id claims ADR but type is bug" },
    );
  });

  it("status=superseded 必须有继任者，不能用空指针静默退休", () => {
    expectRejected(
      (root) => {
        replaceOnce(root, ADR_PATH, "status: proposed", "status: superseded");
      },
      ["status=superseded 的 ADR 必须填写 superseded_by 指向继任 ADR"],
    );
  });

  it("拒绝 supersedes 指向非 ADR、缺失、重复或自身", () => {
    const cases: Array<{
      name: string;
      supersedes: string[];
      pattern: string;
      status?: string;
      id?: string;
    }> = [
      {
        name: "non-adr target",
        supersedes: [TEST_ID],
        pattern: `supersedes 只能指向 ADR 记录（${TEST_ID} 不是 ADR）`,
      },
      {
        name: "missing target",
        supersedes: ["ADR-0099"],
        pattern: "supersedes 指向不存在的 ADR ADR-0099",
      },
      {
        name: "duplicate target",
        supersedes: [ADR_ID, ADR_ID],
        pattern: `supersedes 存在重复关联 ${ADR_ID}`,
      },
      {
        name: "self target",
        id: "ADR-0002",
        supersedes: ["ADR-0002"],
        pattern: "字段 supersedes 不能自关联 ADR-0002",
      },
    ];
    for (const entry of cases) {
      expectRejected(
        (root) => {
          if (entry.id === undefined) {
            edit(root, ADR_PATH, (text) =>
              text
                .replace("status: proposed", "status: superseded")
                .replace("superseded_by: null", "superseded_by: ADR-0002"),
            );
          }
          addRecord(root, {
            id: entry.id ?? "ADR-0002",
            type: "adr",
            status: entry.status ?? "accepted",
            supersedes: entry.supersedes,
          });
        },
        [entry.pattern],
        { label: entry.name },
      );
    }
  });

  it("拒绝 supersedes 指向声明为其他 type 的 ADR 形状记录", () => {
    expectRejected(
      (root) => {
        addRecord(root, {
          id: "ADR-0002",
          type: "bug",
          status: "open",
          path: "spec/issues/bug/ADR-0002-wrong-kind.md",
          related: [],
        });
        replaceOnce(
          root,
          TEST_PATH,
          `related: [${ADR_ID}]`,
          `related: [${ADR_ID}, ADR-0002]`,
        );
        edit(root, ADR_PATH, (text) =>
          text
            .replace(`related: [${TEST_ID}]`, `related: [${TEST_ID}, ADR-0002]`)
            .replace("status: proposed", "status: accepted")
            .replace("supersedes: []", "supersedes: [ADR-0002]"),
        );
      },
      ["supersedes 只能指向 ADR 记录（ADR-0002 的 type 不是 adr）"],
      { label: "supersedes wrong declared type" },
    );
  });

  it("拒绝 superseded_by 不是裸 null 或 ADR-NNNN，以及指向自身", () => {
    for (const value of ['"null"', "nullish", "ADR-2", "ADR-00002", "TEST-0001"]) {
      expectRejected(
        (root) => {
          replaceOnce(root, ADR_PATH, "superseded_by: null", `superseded_by: ${value}`);
        },
        ["字段 superseded_by 必须为 null 或 ADR-NNNN"],
        { label: `bad successor scalar ${value}` },
      );
    }
    expectRejected(
      (root) => {
        replaceOnce(root, ADR_PATH, "superseded_by: null", "superseded_by: ADR-0001");
      },
      ["字段 superseded_by 不能指向自身 ADR-0001"],
    );
  });

  it("拒绝新→旧指针构成环，即使每条边单独看都满足状态与双向要求", () => {
    expectRejected(
      (root) => {
        edit(root, ADR_PATH, (text) =>
          text
            .replace("status: proposed", "status: superseded")
            .replace("supersedes: []", "supersedes: [ADR-0002]")
            .replace("superseded_by: null", "superseded_by: ADR-0002"),
        );
        addRecord(root, {
          id: "ADR-0002",
          type: "adr",
          status: "superseded",
          supersedes: [ADR_ID],
          successor: ADR_ID,
        });
      },
      [/ADR 替代关系存在环：ADR-000\d → ADR-000\d → ADR-000\d/],
    );
  });

  it("多条 ADR 错误并存时逐一报告而不是遇到第一条就停止", () => {
    expectRejected(
      (root) => {
        edit(root, ADR_PATH, (text) =>
          text
            .replace("status: proposed", "status: superseded")
            .replace("superseded_by: null", "superseded_by: ADR-0002"),
        );
        addRecord(root, {
          id: "ADR-0002",
          type: "adr",
          status: "rejected",
          supersedes: [TEST_ID, "ADR-0099"],
        });
      },
      [
        "当前 ADR 状态为 accepted 或 superseded（实际 rejected）",
        `supersedes 只能指向 ADR 记录（${TEST_ID} 不是 ADR）`,
        "supersedes 指向不存在的 ADR ADR-0099",
        "superseded_by 目标 ADR-0002 必须为 accepted 或 superseded（实际 rejected）",
      ],
      { label: "multiple independent ADR errors" },
    );
  });
});

describe("规格治理：Markdown 本地链接与扫描边界", () => {
  it("接受相对文件、目录、锚点、查询串、编码路径、尖括号、标题、图片与外部链接", () => {
    withColdRepo((root) => {
      edit(root, "spec/README.md", (text) =>
        [
          text,
          "[尖括号](<architecture/BLUEPRINT.md>)",
          '[带标题](architecture/BLUEPRINT.md "蓝图标题")',
          "![图片](architecture/BLUEPRINT.md)",
          "[编码目录](architecture%2F)",
          "[纯锚点](#本地章节)",
          "[HTTP](https://example.invalid/not-a-local-file)",
          "[mail](mailto:nobody@example.invalid)",
          "[协议相对](//example.invalid/not-a-local-file)",
          "[不存在的锚点目标文件仍须存在](missing.md#x)",
          "",
        ].join("\n"),
      );
      // missing.md 上一行故意悬空，单独移除后再做正例；其余链接均应接受。
      edit(root, "spec/README.md", (text) =>
        text.replace("[不存在的锚点目标文件仍须存在](missing.md#x)\n", ""),
      );
      const indexed = runCommand(root, "index");
      assertOk(indexed, "valid links index");
      assertOk(runCommand(root, "check"), "valid links check");
    });
  });

  it("忽略 fenced、行内代码、HTML 注释、模板、非扫描 README 中的坏链接", () => {
    withReadyRepo((root) => {
      edit(root, "spec/README.md", (text) =>
        [
          text,
          "```md",
          "[围栏反引号内坏链接](does-not-exist-backtick.md)",
          "```",
          "~~~",
          "[围栏波浪线内坏链接](does-not-exist-tilde.md)",
          "~~~",
          "`[行内代码坏链接](does-not-exist-inline.md)`",
          "<!-- [注释坏链接](does-not-exist-comment.md) -->",
          "<!--",
          "[多行注释坏链接](does-not-exist-multiline-comment.md)",
          "-->",
          "",
        ].join("\n"),
      );
      edit(root, "spec/templates/idea.md", (text) =>
        `${text}\n[模板占位坏链接](../../issues/idea/IDEA-9999-placeholder.md)\n`,
      );
      edit(root, "README.md", (text) => `${text}\n[README 非扫描坏链接](does-not-exist-readme.md)\n`);
      write(root, "docs-not-scanned.md", "[任意非规格坏链接](does-not-exist-random.md)\n");
      const checked = runCommand(root, "check");
      assertOk(checked, "ignored link contexts check");
      assertOk(runCommand(root, "index"), "ignored link contexts index unchanged");
    });
  });

  it("拒绝悬空目标、仓库外路径、绝对路径、坏编码，并给出源文档归属", () => {
    const cases: Array<{ target: string; message: string }> = [
      { target: "missing.md", message: '本地链接目标不存在 "missing.md"' },
      { target: "../../outside.md", message: '本地链接越出仓库边界 "../../outside.md"' },
      { target: "/tmp/absolute.md", message: '本地链接必须使用仓库内相对路径 "/tmp/absolute.md"' },
      { target: "architecture/%ZZ.md", message: '本地链接包含无效的百分号编码 "architecture/%ZZ.md"' },
      { target: "../../", message: '本地链接越出仓库边界 "../../"' },
    ];
    for (const entry of cases) {
      withReadyRepo((root) => {
        edit(root, "spec/README.md", (text) => `${text}\n[坏链接](${entry.target})\n`);
        const result = runCommand(root, "check");
        assertRejected(result, [entry.message], entry.target);
        assert.ok(
          hasErrorAt(result, "spec/README.md", entry.message),
          `错误应归属于 spec/README.md：\n${result.stderr}`,
        );
        assert.ok(
          result.stderr.includes("spec/README.md: "),
          "stderr 必须包含源相对路径",
        );
        assert.equal(result.stderr.includes(root), false, "诊断不得泄漏绝对路径");
      });
    }
  });

  it("AGENTS.md 的坏链接以 AGENTS.md 归属报告，即使其他规格文档完全合法", () => {
    withReadyRepo((root) => {
      edit(root, "AGENTS.md", (text) => `${text}\n[断掉的宪法链接](spec/ghost.md)\n`);
      const result = runCommand(root, "check");
      assertRejected(result, ['本地链接目标不存在 "spec/ghost.md"']);
      assert.ok(hasErrorAt(result, "AGENTS.md", '本地链接目标不存在 "spec/ghost.md"'));
    });
  });

  it("同一坏链接被多条路径引用时逐条源位置报告，但不会重复报告同一源内的一处", () => {
    withReadyRepo((root) => {
      edit(root, "AGENTS.md", (text) => `${text}\n[断链](spec/missing-shared.md)\n`);
      edit(root, "spec/README.md", (text) => `${text}\n[断链](missing-shared.md)\n`);
      edit(root, "spec/architecture/BLUEPRINT.md", (text) =>
        `${text}\n[断链](missing-shared.md)\n`,
      );
      const result = runCommand(root, "check");
      assertRejected(result, ['本地链接目标不存在']);
      const lines = result.stderr.split("\n").filter((line) => line.includes("missing-shared.md"));
      assert.equal(lines.length, 3, `应仅有三处源链接错误：\n${result.stderr}`);
      assert.ok(hasErrorAt(result, "AGENTS.md", "本地链接目标不存在"));
      assert.ok(hasErrorAt(result, "spec/README.md", "本地链接目标不存在"));
      assert.ok(hasErrorAt(result, "spec/architecture/BLUEPRINT.md", "本地链接目标不存在"));
    });
  });

  it("fenced 或注释中的伪标题不会污染链接区域判定", () => {
    withReadyRepo((root) => {
      edit(root, "spec/README.md", (text) =>
        [
          text,
          "```md",
          "[围栏中的坏链接](fenced-continues.md)",
          "```",
          "````",
          "[更长围栏内的坏链接](still-fenced.md)",
          "```",
          "[更短围栏不会提前闭合的坏链接](shorter-fence-inside.md)",
          "````",
          "",
          "[围栏关闭后的真实坏链接](after-fence-missing.md)",
          "",
          "<!--",
          "[注释中的伪标题与坏链接](inside-comment.md)",
          "-->",
          "",
        ].join("\n"),
      );
      const result = runCommand(root, "check");
      assertRejected(result, [
        '本地链接目标不存在 "after-fence-missing.md"',
      ]);
      assert.equal(result.stderr.includes("fenced-continues.md"), false);
      assert.equal(result.stderr.includes("still-fenced.md"), false);
      assert.equal(result.stderr.includes("shorter-fence-inside.md"), false);
      assert.equal(result.stderr.includes("inside-comment.md"), false);
    });
  });
});

describe("规格治理：受控 front matter、状态与日期", () => {
  it("接受 BOM、CRLF、YAML 单引号与 JSON 双引号、闰日和裸 null 字符串", () => {
    withReadyRepo((root) => {
      edit(root, ADR_PATH, (text) =>
        `\uFEFF${text
          .replace("title: Fixture decision", "title: 'It''s a ''quoted'' title | ok'")
          .replace("created: 2026-12-27", "created: 2024-02-29")
          .replace("updated: 2026-12-27", "updated: 2024-02-29")
          .replace(/\n/g, "\r\n")}`,
      );
      edit(root, TEST_PATH, (text) =>
        text
          .replace(
            "title: Fixture verification",
            'title: "Double \\"escaped\\" title"',
          )
          .replace("created: 2026-12-27", "created: 2024-02-29")
          .replace("updated: 2026-12-27", "updated: 2024-02-29"),
      );
      addRecord(root, {
        id: "BUG-0002",
        type: "bug",
        slug: "quoted-null",
        overrides: { title: '"null"' },
      });
      addRecord(root, {
        id: "BUG-0003",
        type: "bug",
        slug: "plain-scalar-symbols",
        overrides: { title: "'- dash: colon # hash'" },
      });

      const indexed = runCommand(root, "index");
      assertOk(indexed, "带 BOM 与合法引号的 index");
      assert.ok(
        indexed.stdout.includes(
          "spec index written: spec/INDEX.md (4 records; ADR 1, IDEA 0, BUG 2, TEST 1)",
        ),
        indexed.stdout,
      );
      const adrBytes = fs.readFileSync(path.join(root, ADR_PATH));
      assert.deepEqual([...adrBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      assert.ok(adrBytes.includes(Buffer.from("\r\n")));
      const text = read(root, INDEX_PATH);
      assert.ok(text.includes("It's a 'quoted' title \\| ok"), text);
      const adrRow = text.split("\n").find((line) => line.startsWith(`| [${ADR_ID}](`));
      assert.ok(adrRow !== undefined && adrRow.includes("| 2024-02-29 |"), "闰日应作为真实日期保留");
      assert.ok(text.includes('| Double "escaped" title |'), text);
      assert.ok(text.includes("| null |"), text);
      assert.ok(text.includes("| - dash: colon # hash |"), text);
      assert.equal(text.includes("\\r"), false, "生成的索引必须只用 LF");
      assertOk(runCommand(root, "check"), "带 BOM 与合法引号的 check");
    });
  });

  it("接受四类记录的全部合法状态，并在索引中保留真实状态", () => {
    withReadyRepo((root) => {
      const expected: Array<[string, RecordType, string]> = [
        [ADR_ID, "adr", "proposed"],
        ["ADR-0002", "adr", "accepted"],
        ["ADR-0003", "adr", "rejected"],
        ["ADR-0004", "adr", "deprecated"],
        ["IDEA-0002", "idea", "open"],
        ["IDEA-0003", "idea", "parked"],
        ["IDEA-0004", "idea", "rejected"],
        ["BUG-0002", "bug", "open"],
        ["BUG-0003", "bug", "investigating"],
        ["BUG-0004", "bug", "fixing"],
        ["BUG-0005", "bug", "verifying"],
        ["BUG-0006", "bug", "closed"],
        ["BUG-0007", "bug", "wontfix"],
        [TEST_ID, "test", "planned"],
        ["TEST-0002", "test", "passed"],
        ["TEST-0003", "test", "failed"],
        ["TEST-0004", "test", "blocked"],
      ];
      for (const [id, type, status] of expected) {
        if (id === ADR_ID || id === TEST_ID) continue;
        addRecord(root, { id, type, status, slug: `status-${status}` });
      }
      assertOk(runCommand(root, "index"), "合法状态矩阵 index");
      const checked = runCommand(root, "check");
      assertOk(checked, "合法状态矩阵 check");
      assert.equal(
        checked.stdout.trim(),
        "spec check passed: 17 records (ADR 4, IDEA 3, BUG 6, TEST 4)",
      );
      const indexText = read(root, INDEX_PATH);
      for (const [id, , status] of expected) {
        const row = indexText.split("\n").find((line) => line.startsWith(`| [${id}](`));
        assert.ok(row !== undefined, `索引缺少 ${id}`);
        assert.ok(row.includes(`| ${status} |`), `${id} 应展示 ${status}：${row}`);
      }
    });
  });

  it("逐一拒绝旧状态、跨类型状态、大小写错误和空字符串状态，且不改写索引", () => {
    withReadyRepo((root) => {
      const cases: Array<{
        id: string;
        type: RecordType;
        status: string;
        available: string;
      }> = [
        {
          id: "ADR-0002",
          type: "adr",
          status: "dropped",
          available: "proposed、accepted、rejected、superseded、deprecated",
        },
        {
          id: "IDEA-0002",
          type: "idea",
          status: "confirmed",
          available: "open、parked、promoted、rejected",
        },
        {
          id: "IDEA-0003",
          type: "idea",
          status: "fixed",
          available: "open、parked、promoted、rejected",
        },
        {
          id: "BUG-0002",
          type: "bug",
          status: "planned",
          available: "open、investigating、fixing、verifying、closed、wontfix",
        },
        {
          id: "TEST-0002",
          type: "test",
          status: "closed",
          available: "planned、passed、failed、blocked",
        },
        {
          id: "BUG-0003",
          type: "bug",
          status: "Open",
          available: "open、investigating、fixing、verifying、closed、wontfix",
        },
        {
          id: "TEST-0003",
          type: "test",
          status: "''",
          available: "planned、passed、failed、blocked",
        },
      ];
      const before = fs.readFileSync(path.join(root, INDEX_PATH));
      for (const item of cases) {
        const relative = addRecord(root, {
          id: item.id,
          type: item.type,
          status: item.status,
          slug: "invalid-status",
        });
        const result = runCommand(root, "check");
        assertRejected(result, [
          `字段 status 不是 ${item.type} 的合法状态（可用：${item.available}）`,
        ], relative);
        assert.ok(
          hasErrorAt(
            result,
            relative,
            `字段 status 不是 ${item.type} 的合法状态（可用：${item.available}）`,
          ),
        );
        assert.deepEqual(fs.readFileSync(path.join(root, INDEX_PATH)), before);
      }
      assert.equal(
        runCommand(root, "index").status,
        1,
        "坏状态存在时 index 也必须非零退出",
      );
      assert.deepEqual(
        fs.readFileSync(path.join(root, INDEX_PATH)),
        before,
        "失败的 index 不得覆盖原索引",
      );
    });
  });

  it("拒绝空值、空白、null、控制字符、数组或对象形态的标题与 superseded_by", () => {
    withReadyRepo((root) => {
      const titleCases: Array<[string, string]> = [
        ['""', "字段 title 不能为空"],
        ["'   '", "字段 title 不能为空"],
        ["null", "字段 title 必须是字符串"],
        ["bad\ttab", "字段 title 不能包含控制字符或换行"],
        ["bad\u0001title", "字段 title 不能包含控制字符或换行"],
        ["bad\u007ftitle", "字段 title 不能包含控制字符或换行"],
        ["[x]", "字段 title 必须是标量值，不能写成数组或对象"],
        ["{a: b}", "字段 title 必须是标量值，不能写成数组或对象"],
      ];
      let number = 2;
      for (const [rawTitle, message] of titleCases) {
        const id = `ADR-${String(number).padStart(4, "0")}`;
        const relative = addRecord(root, {
          id,
          type: "adr",
          slug: "title-scalar",
          overrides: { title: rawTitle },
        });
        const result = runCommand(root, "check");
        assertRejected(result, [message], relative);
        assert.ok(hasErrorAt(result, relative, message), result.stderr);
        number += 1;
      }
      for (const rawPointer of ['["ADR-0001"]', "{}"]) {
        const id = `ADR-${String(number).padStart(4, "0")}`;
        const relative = addRecord(root, {
          id,
          type: "adr",
          slug: "pointer-scalar",
          overrides: { superseded_by: rawPointer },
        });
        const result = runCommand(root, "check");
        const message = "字段 superseded_by 必须是标量值，不能写成数组或对象";
        assertRejected(result, [message], relative);
        assert.ok(hasErrorAt(result, relative, message), result.stderr);
        number += 1;
      }
    });
  });

  it("拒绝未闭合或语法错误的双引号、单引号与未加引号的 YAML 指示符", () => {
    withReadyRepo((root) => {
      const cases: Array<[string, string]> = [
        ['"unterminated', "字段 title 双引号字符串语法无效（需要完整的 JSON 转义）"],
        ['"bad \\q"', "字段 title 双引号字符串语法无效（需要完整的 JSON 转义）"],
        ["'oops", "字段 title 单引号字符串未闭合"],
        [
          "'a'b'",
          "字段 title 单引号字符串中出现未转义的单引号（可用 '' 表示一个单引号）",
        ],
        [
          "- item",
          "字段 title 纯文本标量不能以 YAML 指示符开头；如有需要请使用引号",
        ],
        [
          "? item",
          "字段 title 纯文本标量不能以 YAML 指示符开头；如有需要请使用引号",
        ],
        [
          ": item",
          "字段 title 纯文本标量不能以 YAML 指示符开头；如有需要请使用引号",
        ],
      ];
      let number = 2;
      for (const [rawTitle, message] of cases) {
        const id = `ADR-${String(number).padStart(4, "0")}`;
        const relative = addRecord(root, {
          id,
          type: "adr",
          slug: "quoted-scalar",
          overrides: { title: rawTitle },
        });
        const result = runCommand(root, "check");
        assertRejected(result, [message], relative);
        assert.ok(hasErrorAt(result, relative, message), result.stderr);
        number += 1;
      }
    });
  });

  it("拒绝相关字段的标量、未闭合、尾逗号、嵌套、引号或对象元素写法", () => {
    withReadyRepo((root) => {
      const listMessage = "必须是行内数组（如 [] 或 [ADR-0001]）";
      const cases: Array<{ field: "related" | "supersedes"; raw: string; message: string }> = [
        { field: "related", raw: "TEST-0001", message: listMessage },
        { field: "related", raw: "null", message: listMessage },
        { field: "related", raw: '"null"', message: listMessage },
        { field: "related", raw: '"ADR-0001"', message: listMessage },
        { field: "related", raw: "123", message: listMessage },
        { field: "related", raw: "[TEST-0001", message: listMessage },
        { field: "related", raw: "[TEST-0001,]", message: "行内数组不能包含空元素或尾逗号" },
        { field: "related", raw: "[TEST-0001, ]", message: "行内数组不能包含空元素或尾逗号" },
        { field: "related", raw: "[[ADR-0001]]", message: "行内数组元素只能是裸 ID，不能嵌套数组或使用引号" },
        { field: "related", raw: '["ADR-0001"]', message: "行内数组元素只能是裸 ID，不能嵌套数组或使用引号" },
        { field: "related", raw: "['ADR-0001']", message: "行内数组元素只能是裸 ID，不能嵌套数组或使用引号" },
        { field: "related", raw: "[{ADR-0001}]", message: "行内数组元素只能是裸 ID，不能嵌套数组或使用引号" },
        { field: "supersedes", raw: "ADR-0001", message: listMessage },
        { field: "supersedes", raw: "null", message: listMessage },
        { field: "supersedes", raw: '"ADR-0001"', message: listMessage },
        { field: "supersedes", raw: "123", message: listMessage },
        { field: "supersedes", raw: "[ADR-0001", message: listMessage },
        { field: "supersedes", raw: "[ADR-0001,]", message: "行内数组不能包含空元素或尾逗号" },
        { field: "supersedes", raw: '[ADR-0001,"ADR-0001"]', message: "行内数组元素只能是裸 ID，不能嵌套数组或使用引号" },
        { field: "supersedes", raw: "[[ADR-0001]]", message: "行内数组元素只能是裸 ID，不能嵌套数组或使用引号" },
      ];
      const before = fs.readFileSync(path.join(root, INDEX_PATH));
      let number = 2;
      for (const item of cases) {
        const id = `ADR-${String(number).padStart(4, "0")}`;
        const relative = addRecord(root, {
          id,
          type: "adr",
          slug: "list-syntax",
          overrides: { [item.field]: item.raw },
        });
        const message = `字段 ${item.field} ${item.message}`;
        const result = runCommand(root, "check");
        assertRejected(result, [message], relative);
        assert.ok(hasErrorAt(result, relative, message), result.stderr);
        number += 1;
      }
      assert.deepEqual(fs.readFileSync(path.join(root, INDEX_PATH)), before);
    });
  });

  it("只接受真实日历日期，并要求 updated 不早于 created", () => {
    withReadyRepo((root) => {
      const cases: Array<{
        field: "created" | "updated";
        value: string;
        message: string;
      }> = [
        { field: "created", value: "2026-1-01", message: "字段 created 必须是真实存在的 YYYY-MM-DD 日期" },
        { field: "created", value: "2026-02-30", message: "字段 created 必须是真实存在的 YYYY-MM-DD 日期" },
        { field: "created", value: "2023-02-29", message: "字段 created 必须是真实存在的 YYYY-MM-DD 日期" },
        { field: "created", value: "20261227", message: "字段 created 必须是真实存在的 YYYY-MM-DD 日期" },
        { field: "created", value: "2026-12-27T00:00:00Z", message: "字段 created 必须是真实存在的 YYYY-MM-DD 日期" },
        { field: "updated", value: "2026-13-01", message: "字段 updated 必须是真实存在的 YYYY-MM-DD 日期" },
        { field: "updated", value: "2026-04-31", message: "字段 updated 必须是真实存在的 YYYY-MM-DD 日期" },
        { field: "updated", value: "2026-02-29", message: "字段 updated 必须是真实存在的 YYYY-MM-DD 日期" },
        { field: "updated", value: "''", message: "字段 updated 必须是真实存在的 YYYY-MM-DD 日期" },
        { field: "updated", value: "2026-12-26", message: "字段 updated 不能早于 created" },
        { field: "created", value: "2027-01-01", message: "字段 updated 不能早于 created" },
      ];
      let number = 2;
      for (const item of cases) {
        const id = `ADR-${String(number).padStart(4, "0")}`;
        const relative = addRecord(root, {
          id,
          type: "adr",
          slug: "calendar-date",
          [item.field]: item.value,
        });
        const result = runCommand(root, "check");
        assertRejected(result, [item.message], relative);
        assert.ok(hasErrorAt(result, relative, item.message), result.stderr);
        number += 1;
      }
    });
  });
});

describe("规格治理：front matter 完整性与关系约束", () => {
  it("拒绝缺少起始标记、未闭合、坏行语法，以及重复或未知字段", () => {
    withReadyRepo((root) => {
      const original = read(root, ADR_PATH);
      const openingRemoved = original.replace(/^---\n/, "");
      assert.notEqual(openingRemoved, original);
      write(root, ADR_PATH, openingRemoved);
      let result = runCommand(root, "check");
      assertRejected(result, ["缺少受控 front matter（首行必须是 ---）"]);
      assert.ok(hasErrorAt(result, ADR_PATH, "缺少受控 front matter（首行必须是 ---）"));

      const closingRemoved = original.replace("\n---\n# ", "\n# ");
      assert.notEqual(closingRemoved, original);
      write(root, ADR_PATH, closingRemoved);
      result = runCommand(root, "check");
      assertRejected(result, ["front matter 未闭合（缺少结束 ---）"]);
      assert.ok(hasErrorAt(result, ADR_PATH, "front matter 未闭合（缺少结束 ---）"));

      const grammar = /front matter 第 \d+ 行不是受控的 "key: value"/;
      write(root, ADR_PATH, original.replace("title: Fixture decision", "title:"));
      result = runCommand(root, "check");
      assertRejected(result, [grammar]);
      assert.ok(hasErrorAt(result, ADR_PATH, grammar), result.stderr);

      write(root, ADR_PATH, original.replace("title: Fixture decision", "title:Fixture decision"));
      result = runCommand(root, "check");
      assertRejected(result, [grammar]);
      assert.ok(hasErrorAt(result, ADR_PATH, grammar), result.stderr);

      write(root, ADR_PATH, original.replace("\n---\n# ", "\nnot a controlled field\n---\n# "));
      result = runCommand(root, "check");
      assertRejected(result, [grammar]);
      assert.ok(hasErrorAt(result, ADR_PATH, grammar), result.stderr);
      write(root, ADR_PATH, original);
      assertOk(runCommand(root, "check"), "恢复夹具后应重新通过");

      const recordPath = addRecord(root, {
        id: "ADR-0002",
        type: "adr",
        slug: "repeated-key",
      });
      edit(root, recordPath, (text) =>
        text.replace("\n---\n# ADR-0002", "\ntitle: Added duplicate\n---\n# ADR-0002"),
      );
      result = runCommand(root, "check");
      assertRejected(result, ["front matter 字段 title 重复出现"]);
      assert.ok(hasErrorAt(result, recordPath, "front matter 字段 title 重复出现"), result.stderr);

      const unknownPath = addRecord(root, {
        id: "ADR-0003",
        type: "adr",
        slug: "unknown-key",
        overrides: { owner: "someone" },
      });
      result = runCommand(root, "check");
      assertRejected(result, ["front matter 未知字段 owner"]);
      assert.ok(hasErrorAt(result, unknownPath, "front matter 未知字段 owner"), result.stderr);
    });
  });

  it("逐项拒绝缺失的公共必填字段、空值与 ADR 专属字段", () => {
    withReadyRepo((root) => {
      const cases: Array<{ id: string; override: Record<string, string | null>; message: string }> = [
        { id: "ADR-0002", override: { id: null }, message: "缺少必填字段 id" },
        { id: "ADR-0003", override: { type: null }, message: "缺少必填字段 type" },
        { id: "ADR-0004", override: { title: null }, message: "缺少必填字段 title" },
        { id: "ADR-0005", override: { title: "   " }, message: "字段 title 缺少值" },
        { id: "ADR-0006", override: { status: null }, message: "缺少必填字段 status" },
        { id: "ADR-0007", override: { created: null }, message: "缺少必填字段 created" },
        { id: "ADR-0008", override: { updated: null }, message: "缺少必填字段 updated" },
        { id: "ADR-0009", override: { related: null }, message: "缺少必填字段 related" },
        { id: "ADR-0010", override: { supersedes: null }, message: "ADR 缺少必填字段 supersedes" },
        { id: "ADR-0011", override: { superseded_by: null }, message: "ADR 缺少必填字段 superseded_by" },
      ];
      for (const item of cases) {
        const relative = addRecord(root, {
          id: item.id,
          type: "adr",
          slug: "required-field",
          overrides: item.override,
        });
        const result = runCommand(root, "check");
        assertRejected(result, [item.message], relative);
        assert.ok(hasErrorAt(result, relative, item.message), result.stderr);
      }

      const nonAdr = addRecord(root, {
        id: "IDEA-0002",
        type: "idea",
        slug: "adr-only-fields",
        overrides: { supersedes: "[]", superseded_by: "null" },
      });
      let result = runCommand(root, "check");
      for (const field of ["supersedes", "superseded_by"]) {
        const message = `字段 ${field} 仅适用于 ADR，当前记录不得声明`;
        assertRejected(result, [message], nonAdr);
        assert.ok(hasErrorAt(result, nonAdr, message), result.stderr);
      }

    });
  });

  it("拒绝单向 related，并指出缺少回链的对方记录", () => {
    expectRejected(
      (root) => {
        replaceOnce(root, TEST_PATH, `related: [${ADR_ID}]`, "related: []");
      },
      ["关联不对称：TEST-0001.related 未包含 ADR-0001"],
      { label: "测试记录未回链 ADR" },
    );
    expectRejected(
      (root) => {
        replaceOnce(root, ADR_PATH, `related: [${TEST_ID}]`, "related: []");
      },
      ["关联不对称：ADR-0001.related 未包含 TEST-0001"],
      { label: "ADR 未回链测试记录" },
    );
  });

  it("拒绝悬空、自关联、重复与多个畸形 ID 的 related，不掩盖其他错误", () => {
    withReadyRepo((root) => {
      const originalTest = read(root, TEST_PATH);
      edit(root, TEST_PATH, (text) =>
        text.replace(`related: [${ADR_ID}]`, `related: [${ADR_ID}, BUG-0099]`),
      );
      let result = runCommand(root, "check");
      assertRejected(result, ["related 指向不存在的记录 BUG-0099"]);
      assert.ok(hasErrorAt(result, TEST_PATH, "related 指向不存在的记录 BUG-0099"), result.stderr);
      write(root, TEST_PATH, originalTest);

      const selfPath = addRecord(root, {
        id: "IDEA-0002",
        type: "idea",
        slug: "self-related",
        related: ["IDEA-0002"],
      });
      result = runCommand(root, "check");
      assertRejected(result, ["字段 related 不能自关联 IDEA-0002"]);
      assert.ok(hasErrorAt(result, selfPath, "字段 related 不能自关联 IDEA-0002"), result.stderr);

      const originalAdr = read(root, ADR_PATH);
      replaceOnce(
        root,
        ADR_PATH,
        `related: [${TEST_ID}]`,
        `related: [${TEST_ID}, TEST-0001]`,
      );
      result = runCommand(root, "check");
      assertRejected(result, ["字段 related 存在重复关联 TEST-0001"]);
      assert.ok(hasErrorAt(result, ADR_PATH, "字段 related 存在重复关联 TEST-0001"), result.stderr);
      write(root, ADR_PATH, originalAdr);

      const malformedPath = addRecord(root, {
        id: "IDEA-0003",
        type: "idea",
        slug: "malformed-related",
        related: ["bug-0002", "BUG-0002-extra", "BUG-2"],
      });
      result = runCommand(root, "check");
      for (const item of ["bug-0002", "BUG-0002-extra", "BUG-2"]) {
        const message = `字段 related 含无效记录 ID ${JSON.stringify(item)}`;
        assertRejected(result, [message], malformedPath);
        assert.ok(hasErrorAt(result, malformedPath, message), result.stderr);
      }
      assert.equal(
        result.stderr.split("\n").filter((line) => line.startsWith(`${malformedPath}: `)).length,
        3,
        "畸形 related 记录应恰有三条归属错误，不能多出对称或悬空噪音",
      );
    });
  });

  it("promoted IDEA 的 related 必须真实存在且双向，不能用无效目标冒充产出", () => {
    withReadyRepo((root) => {
      const dangling = addRecord(root, {
        id: "IDEA-0002",
        type: "idea",
        status: "promoted",
        slug: "promoted-dangling",
        related: ["ADR-0099"],
      });
      let result = runCommand(root, "check");
      assertRejected(result, ["related 指向不存在的记录 ADR-0099"]);
      assert.ok(hasErrorAt(result, dangling, "related 指向不存在的记录 ADR-0099"), result.stderr);
      assert.equal(result.stderr.includes("必须至少关联一条"), false, result.stderr);
    });
    withReadyRepo((root) => {
      const asymmetric = addRecord(root, {
        id: "IDEA-0002",
        type: "idea",
        status: "promoted",
        slug: "promoted-missing-backlink",
        related: [ADR_ID],
      });
      const result = runCommand(root, "check");
      assertRejected(result, ["未包含 IDEA-0002"]);
      assert.ok(
        hasErrorAt(
          result,
          asymmetric,
          "关联不对称：ADR-0001.related 未包含 IDEA-0002",
        ),
        result.stderr,
      );
      assert.equal(result.stderr.includes("必须至少关联一条"), false, result.stderr);
    });
  });

  it("已登记但 type 非法的关联目标仍参与对称检查，同时报告自身类型错误", () => {
    withReadyRepo((root) => {
      const idea = addRecord(root, {
        id: "IDEA-0002",
        type: "idea",
        status: "open",
        slug: "points-to-bogus-type",
        related: ["BUG-0099"],
      });
      const bogus = addRecord(root, {
        id: "BUG-0099",
        type: "bug",
        slug: "bogus-type",
        overrides: { type: "bogus" },
      });
      const result = runCommand(root, "check");
      assertRejected(result, ["字段 type 必须是 idea、adr、bug、test 之一"]);
      assert.ok(hasErrorAt(result, bogus, "字段 type 必须是 idea、adr、bug、test 之一"), result.stderr);
      assert.ok(
        hasErrorAt(result, idea, "关联不对称：BUG-0099.related 未包含 IDEA-0002"),
        result.stderr,
      );
    });
  });
});

describe("规格治理：必需文件与命令行边界", () => {
  it("六个必需文件缺失、为空、仅空白或变成目录时，check 与 index 均拒绝且不改索引", () => {
    withReadyRepo((root) => {
      const previousIndex = fs.readFileSync(path.join(root, INDEX_PATH));
      const requiredFiles = [
        "spec/README.md",
        "spec/architecture/BLUEPRINT.md",
        "spec/templates/idea.md",
        "spec/templates/adr.md",
        "spec/templates/bug.md",
        "spec/templates/test.md",
      ];
      const variants: Array<{
        label: string;
        arrange: (relative: string) => void;
        message: string;
      }> = [
        {
          label: "缺失",
          arrange: (relative) => remove(root, relative),
          message: "必需文件缺失",
        },
        {
          label: "零字节",
          arrange: (relative) => write(root, relative, ""),
          message: "必需文件不能为空",
        },
        {
          label: "仅空白",
          arrange: (relative) => write(root, relative, " \t\r\n\n"),
          message: "必需文件不能为空",
        },
        {
          label: "被目录替换",
          arrange: (relative) => {
            remove(root, relative);
            fs.mkdirSync(path.join(root, relative), { recursive: true });
          },
          message: "必需文件不是常规文件",
        },
      ];
      for (const relative of requiredFiles) {
        const original = fs.readFileSync(path.join(root, relative));
        for (const variant of variants) {
          variant.arrange(relative);
          for (const command of ["check", "index"] as const) {
            const result = runCommand(root, command);
            const label = `${relative} ${variant.label} ${command}`;
            assert.equal(result.status, 1, `${label}\n${result.stderr}`);
            assert.equal(result.stdout, "", label);
            assert.ok(hasErrorAt(result, relative, variant.message), `${label}\n${result.stderr}`);
            assert.deepEqual(
              fs.readFileSync(path.join(root, INDEX_PATH)),
              previousIndex,
              `${label} 不得改写索引`,
            );
          }
          remove(root, relative);
          write(root, relative, original);
        }
        assertOk(runCommand(root, "check"), `恢复 ${relative} 后应通过`);
      }
    });
  });

  it("AGENTS.md 可以缺席，但存在时必须是常规文件", () => {
    withReadyRepo((root) => {
      const original = fs.readFileSync(path.join(root, "AGENTS.md"));
      remove(root, "AGENTS.md");
      const coldCheck = runCommand(root, "check");
      assertOk(coldCheck, "无 AGENTS 的 check");
      assert.equal(coldCheck.stdout.trim(), "spec check passed: 2 records (ADR 1, IDEA 0, BUG 0, TEST 1)");
      assertOk(runCommand(root, "index"), "无 AGENTS 的 index");
      assertOk(runCommand(root, "check"), "无 AGENTS 重建索引后的 check");

      fs.mkdirSync(path.join(root, "AGENTS.md"));
      for (const command of ["check", "index"] as const) {
        const result = runCommand(root, command);
        assert.equal(result.status, 1, `${command}\n${result.stderr}`);
        assert.equal(result.stdout, "");
        assert.ok(hasErrorAt(result, "AGENTS.md", "存在但不是常规文件"), result.stderr);
      }
      remove(root, "AGENTS.md");
      write(root, "AGENTS.md", original);
      assertOk(runCommand(root, "check"), "恢复 AGENTS.md 后应通过");
    });
  });

  it("根路径不存在或不是目录时以退出码 1 拒绝，且不输出成功信息", () => {
    withReadyRepo((root) => {
      const missing = path.join(root, "not-here");
      const file = path.join(root, "plain-file.txt");
      write(root, "plain-file.txt", "not a directory");
      for (const command of ["check", "index"] as const) {
        const absent = runSpec([command, "--root", missing]);
        assert.equal(absent.status, 1, absent.stderr);
        assert.equal(absent.stdout, "");
        assert.equal(absent.stderr, ".: 校验根目录不存在或无法访问\n");
        const notDir = runSpec([command, "--root", file]);
        assert.equal(notDir.status, 1, notDir.stderr);
        assert.equal(notDir.stdout, "");
        assert.equal(notDir.stderr, ".: 校验根路径必须是目录\n");
      }
    });
  });

  it("非法参数统一退出 2、打印用法且不创建索引", () => {
    withColdRepo((root) => {
      const cases: Array<{ args: string[]; error: string }> = [
        { args: [], error: "缺少子命令" },
        { args: ["build"], error: '未知子命令 "build"' },
        { args: ["check", "--wat"], error: '未知参数 "--wat"' },
        { args: ["index", "unexpected"], error: '未知参数 "unexpected"' },
        { args: ["check", "--root"], error: "--root 缺少目录参数" },
        { args: ["index", "--root", ""], error: "--root 不能为空" },
        { args: ["check", "--root", root, "--root", root], error: "--root 只能指定一次" },
        { args: ["check", "--root", root, "--verbose"], error: '未知参数 "--verbose"' },
        { args: ["--root", root], error: '未知子命令 "--root"' },
      ];
      for (const item of cases) {
        const result = runSpec(item.args);
        assert.equal(result.status, 2, `${item.error}\n${result.stderr}`);
        assert.equal(result.stdout, "");
        assert.equal(
          result.stderr,
          `spec: ${item.error}\nusage: node scripts/spec.mjs <index|check> [--root <dir>]\n`,
        );
        assert.equal(exists(root, INDEX_PATH), false, "参数错误不得写出 INDEX");
      }
      // 只由空白组成的 --root 是合法字符串参数，会作为不存在的路径进入校验并退出 1。
      const whitespaceRoot = runSpec(["index", "--root", "   "]);
      assert.equal(whitespaceRoot.status, 1, whitespaceRoot.stderr);
      assert.equal(whitespaceRoot.stdout, "");
      assert.equal(whitespaceRoot.stderr, ".: 校验根目录不存在或无法访问\n");
      assert.equal(exists(root, INDEX_PATH), false);
    });
  });

  it("--root 隔离到指定目录，冷启动坏记录时 index 失败不留下 INDEX", () => {
    withColdRepo((root) => {
      assert.equal(exists(root, INDEX_PATH), false);
      const indexed = runSpec(["index", "--root", root]);
      assertOk(indexed, "冷启动显式 --root index");
      assert.equal(
        indexed.stdout.trim(),
        "spec index written: spec/INDEX.md (2 records; ADR 1, IDEA 0, BUG 0, TEST 1)",
      );
      assert.equal(exists(root, INDEX_PATH), true);
      assertOk(runSpec(["check", "--root", root]), "显式 --root check");

      replaceOnce(root, ADR_PATH, "status: proposed", "status: dropped");
      remove(root, INDEX_PATH);
      const failed = runSpec(["index", "--root", root]);
      assert.equal(failed.status, 1, failed.stderr);
      assert.equal(failed.stdout, "");
      assert.ok(
        hasErrorAt(
          failed,
          ADR_PATH,
          "字段 status 不是 adr 的合法状态（可用：proposed、accepted、rejected、superseded、deprecated）",
        ),
        failed.stderr,
      );
      assert.equal(exists(root, INDEX_PATH), false, "失败的冷启动不得留下半成品 INDEX");
    });
  });

  it("INDEX 位置被目录占用时 check 报缺失或非常规文件，index 报告写入失败", () => {
    withReadyRepo((root) => {
      remove(root, INDEX_PATH);
      fs.mkdirSync(path.join(root, INDEX_PATH), { recursive: true });
      let result = runCommand(root, "check");
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(
        hasErrorAt(
          result,
          INDEX_PATH,
          "索引缺失或不是常规文件，请运行 pnpm spec:index 重新生成",
        ),
        result.stderr,
      );
      result = runCommand(root, "index");
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^spec\/INDEX\.md: 写入索引失败：/m);
      assert.equal(fs.statSync(path.join(root, INDEX_PATH)).isDirectory(), true);
      remove(root, INDEX_PATH);
      assertOk(runCommand(root, "index"), "清理目录占用后可重新生成");
      assertOk(runCommand(root, "check"), "重建后 check");
    });
  });

  it("默认根 check 只读运行并保持真实工作区的索引字节不变", () => {
    const repositoryRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const realIndex = path.join(repositoryRoot, INDEX_PATH);
    const before = fs.readFileSync(realIndex);
    const result = runSpec(["check"]);
    assertOk(result, "默认根只读 check");
    assert.match(result.stdout, /^spec check passed: \d+ records \(ADR \d+, IDEA \d+, BUG \d+, TEST \d+\)\n$/);
    assert.deepEqual(fs.readFileSync(realIndex), before, "默认根 check 不得改写真实 INDEX");
  });
});

describe("规格治理：记录身份、路径与扫描边界", () => {
  it("拒绝重复 ID，并同时指出字段 ID 前缀、文件名 ID 与 type 的不一致", () => {
    withReadyRepo((root) => {
      // 排序在既有 fixture 之后，确保首次出现者是 ADR-0001-fixture-decision.md。
      const duplicate = addRecord(root, {
        id: ADR_ID,
        type: "adr",
        slug: "second-copy",
      });
      let result = runCommand(root, "check");
      assertRejected(result, [`记录 ID ADR-0001 重复（首次出现在 ${ADR_PATH}）`]);
      assert.ok(
        hasErrorAt(result, duplicate, `记录 ID ADR-0001 重复（首次出现在 ${ADR_PATH}）`),
        result.stderr,
      );

      const fieldAndFilenamePrefix = addRecord(root, {
        id: "BUG-0002",
        type: "adr",
        slug: "field-prefix",
      });
      assert.equal(
        fieldAndFilenamePrefix,
        "spec/issues/adr/BUG-0002-field-prefix.md",
      );
      result = runCommand(root, "check");
      assertRejected(result, [
        "字段 id 前缀 BUG 与 type adr 不一致",
        "文件名 ID BUG-0002 与字段 type adr 不一致",
      ]);
      assert.ok(
        hasErrorAt(result, fieldAndFilenamePrefix, "字段 id 前缀 BUG 与 type adr 不一致"),
        result.stderr,
      );
      assert.ok(
        hasErrorAt(result, fieldAndFilenamePrefix, "文件名 ID BUG-0002 与字段 type adr 不一致"),
        result.stderr,
      );
      assert.equal(
        result.stderr
          .split("\n")
          .filter((line) => line.startsWith(`${fieldAndFilenamePrefix}: `)).length,
        2,
        result.stderr,
      );

      const wrongFilenameId = "spec/issues/adr/ADR-0092-wrong-id.md";
      addRecord(root, {
        id: "ADR-0093",
        type: "adr",
        path: wrongFilenameId,
      });
      result = runCommand(root, "check");
      assertRejected(result, ["文件名 ID ADR-0092 与字段 id ADR-0093 不一致"]);
      assert.ok(
        hasErrorAt(result, wrongFilenameId, "文件名 ID ADR-0092 与字段 id ADR-0093 不一致"),
        result.stderr,
      );
      assert.equal(
        result.stderr
          .split("\n")
          .filter((line) => line.startsWith(`${wrongFilenameId}: `)).length,
        1,
        result.stderr,
      );
    });
  });

  it("拒绝不直接位于合法类型目录的记录，以及目录与 type 不一致的记录", () => {
    withReadyRepo((root) => {
      const layoutMessage =
        "记录必须直接位于 spec/issues/<idea|adr|bug|test>/ 下，文件名以 .md 结尾";
      const flat = addRecord(root, {
        id: "ADR-0002",
        type: "adr",
        slug: "flat-in-issues",
        path: "spec/issues/ADR-0002-flat-in-issues.md",
      });
      const deep = addRecord(root, {
        id: "ADR-0003",
        type: "adr",
        slug: "too-deep",
        path: "spec/issues/adr/nested/ADR-0003-too-deep.md",
      });
      let result = runCommand(root, "check");
      assertRejected(result, [layoutMessage]);
      for (const relative of [flat, deep]) {
        assert.ok(hasErrorAt(result, relative, layoutMessage), result.stderr);
        assert.equal(
          result.stderr
            .split("\n")
            .filter((line) => line.startsWith(`${relative}: `)).length,
          1,
          result.stderr,
        );
      }

      const unknown = addRecord(root, {
        id: "ADR-0004",
        type: "adr",
        slug: "notes-directory",
        path: "spec/issues/notes/ADR-0004-notes-directory.md",
      });
      const wrongDirectory = addRecord(root, {
        id: "ADR-0005",
        type: "adr",
        slug: "wrong-directory",
        path: "spec/issues/bug/ADR-0005-wrong-directory.md",
      });
      result = runCommand(root, "check");
      assertRejected(result, [
        "记录目录 notes/ 无效，只能是 idea、adr、bug 或 test",
        "记录目录 bug/ 与字段 type adr 不一致",
      ]);
      assert.ok(
        hasErrorAt(
          result,
          unknown,
          "记录目录 notes/ 无效，只能是 idea、adr、bug 或 test",
        ),
        result.stderr,
      );
      assert.ok(
        hasErrorAt(result, wrongDirectory, "记录目录 bug/ 与字段 type adr 不一致"),
        result.stderr,
      );
      assert.equal(
        result.stderr
          .split("\n")
          .filter((line) => line.startsWith(`${unknown}: `)).length,
        1,
        result.stderr,
      );
      assert.equal(
        result.stderr
          .split("\n")
          .filter((line) => line.startsWith(`${wrongDirectory}: `)).length,
        1,
        result.stderr,
      );
    });
  });

  it("拒绝不符合 <ID>-<小写 kebab-slug>.md 的文件名，并逐项给出文件名归属", () => {
    withReadyRepo((root) => {
      const badNames = [
        "spec/issues/adr/ADR-0010-UpperCase.md",
        "spec/issues/adr/ADR-0011-bad_slug.md",
        "spec/issues/adr/ADR-0012-bad--slug.md",
        "spec/issues/adr/ADR-0013-trailing-.md",
        "spec/issues/adr/ADR-0014.md",
        "spec/issues/adr/ADR-15-too-short-id.md",
      ];
      const slugMessage =
        "文件名必须为 <ID>-<kebab-slug>.md，slug 仅使用小写英文字母、数字与单个连字符";
      const created = badNames.map((relative, index) =>
        addRecord(root, {
          id: `ADR-${String(index + 10).padStart(4, "0")}`,
          type: "adr",
          path: relative,
        }),
      );
      const result = runCommand(root, "check");
      assertRejected(result, [slugMessage]);
      for (const relative of created) {
        assert.ok(hasErrorAt(result, relative, slugMessage), relative);
        assert.equal(
          result.stderr
            .split("\n")
            .filter((line) => line.startsWith(`${relative}: `)).length,
          1,
          `预期 ${relative} 恰有一条文件名错误\n${result.stderr}`,
        );
      }
    });
  });

  it("忽略非 .md、非普通文件与 templates 下的内容，不把注释模板当作记录或链接来源", () => {
    withReadyRepo((root) => {
      const before = fs.readFileSync(path.join(root, INDEX_PATH));
      write(
        root,
        "spec/issues/adr/ADR-0099-not-markdown.txt",
        "完全不是 front matter 或合法记录\n",
      );
      write(
        root,
        "spec/issues/adr/ADR-0099-also-not.markdown",
        "也不是受检记录 [坏](missing.md)\n",
      );
      write(
        root,
        "spec/issues/adr/ADR-0099-uppercase.MD",
        "扩展名大小写不符，不应被扫描\n",
      );
      write(root, "spec/issues/adr/ADR-0099-no-extension", "没有扩展名\n");
      write(
        root,
        "spec/templates/adr.md",
        "# 注释模板\n\n[模板中的悬空链接](does-not-exist.md)\n\n不是记录正文。\n",
      );
      const outside = path.join(root, "outside-spec.md");
      fs.writeFileSync(outside, "完全不是合法记录。\n");
      fs.symlinkSync(outside, path.join(root, "spec/issues/adr/ADR-0099-symlink.md"));
      const linkedDirectory = path.join(root, "outside-directory");
      fs.mkdirSync(linkedDirectory);
      fs.writeFileSync(path.join(linkedDirectory, "ADR-0098-linked.md"), "不是合法记录\n");
      fs.symlinkSync(linkedDirectory, path.join(root, "spec/issues/linked-directory"));

      const checked = runCommand(root, "check");
      assertOk(checked, "非受检内容不应破坏 check");
      assert.equal(checked.stderr, "");
      assert.equal(
        checked.stdout.trim(),
        "spec check passed: 2 records (ADR 1, IDEA 0, BUG 0, TEST 1)",
      );
      assert.deepEqual(fs.readFileSync(path.join(root, INDEX_PATH)), before);
    });
  });

  it("spec/issues 被普通文件占用时报告记录目录必须是目录，不把它当作空记录集", () => {
    withReadyRepo((root) => {
      remove(root, "spec/issues");
      write(root, "spec/issues", "not a directory\n");
      const result = runCommand(root, "check");
      assertRejected(result, ["记录目录必须是目录"]);
      assert.ok(hasErrorAt(result, "spec/issues", "记录目录必须是目录"), result.stderr);
    });
  });
});

describe("规格治理：正文结构、必需章节与围栏边界", () => {
  it("H1 必须唯一、使用半角冒号、写明主题并与字段 ID 对应，注释与围栏中的伪 H1 不计入", () => {
    withReadyRepo((root) => {
      const variants: Array<{
        id: string;
        path?: string;
        body: string;
        messages: string[];
      }> = [];
      const addVariant = (
        id: string,
        replacement: string | null,
        messages: string[],
        overrides: { path?: string } = {},
      ) => {
        const title = `${id} H1 校验记录`;
        variants.push({
          id,
          ...overrides,
          body: replaceH1("adr", id, title, replacement),
          messages,
        });
      };
      const countZero = "正文必须恰有一个 H1 标题（实际发现 0 个）";
      const countTwo = "正文必须恰有一个 H1 标题（实际发现 2 个）";

      addVariant("ADR-0002", null, [countZero]);
      addVariant(
        "ADR-0003",
        "# ADR-0003: ADR-0003 H1 校验记录\n# ADR-0003: 第二个一级标题",
        [countTwo],
      );
      addVariant(
        "ADR-0004",
        "# ADR-0004：全角冒号不能替代半角冒号",
        ['H1 标题必须以 "# ADR-0004:" 开头并写明主题'],
      );
      addVariant("ADR-0005", "# ADR-0005:", [
        'H1 标题必须以 "# ADR-0005:" 开头并写明主题',
      ]);
      addVariant("ADR-0006", "# ADR-0099: 写错了编号", [
        'H1 标题必须以 "# ADR-0006:" 开头并写明主题',
      ]);
      variants.push({
        id: "ADR-1",
        path: "spec/issues/adr/ADR-0007-generic-h1.md",
        body: makeBody("adr", "ADR-1", "ADR-1 H1 校验记录"),
        messages: [
          "字段 id 必须为 IDEA、ADR、BUG 或 TEST 加四位数字（如 ADR-0001）",
          'H1 标题必须以 "# <ID>:" 开头并写明主题',
        ],
      });

      const hiddenId = "ADR-0008";
      const hiddenTitle = `${hiddenId} H1 校验记录`;
      const hiddenBody = [
        replaceH1("adr", hiddenId, hiddenTitle, null),
        "",
        "<!--",
        `# ${hiddenId}: 注释中的伪标题`,
        "-->",
        "",
        "~~~text",
        `# ${hiddenId}: 围栏中的伪标题`,
        "~~~",
        "",
      ].join("\n");
      variants.push({ id: hiddenId, body: hiddenBody, messages: [countZero] });

      const created = variants.map((variant) => ({
        ...variant,
        file: addRecord(root, {
          id: variant.id,
          type: "adr",
          slug: "h1-case",
          path: variant.path,
          body: variant.body,
        }),
      }));
      const result = runCommand(root, "check");
      const expectedMessages = variants.flatMap((variant) => variant.messages);
      assertRejected(result, ["索引与当前记录不一致", ...expectedMessages]);
      for (const variant of created) {
        for (const message of variant.messages) {
          assert.ok(hasErrorAt(result, variant.file, message), `${variant.file}\n${result.stderr}`);
        }
        assert.equal(
          result.stderr
            .split("\n")
            .filter((line) => line.startsWith(`${variant.file}: `)).length,
          variant.messages.length,
          `${variant.file} 不应出现未预期的额外错误\n${result.stderr}`,
        );
      }
      const lines = result.stderr.trimEnd().split("\n");
      assert.equal(lines.length, expectedMessages.length + 1, result.stderr);
      assert.ok(hasErrorAt(result, INDEX_PATH, "索引与当前记录不一致"), result.stderr);
    });
  });

  it("四种记录的 20 个必需 H2 逐一拒绝缺失、重复、空值、空白、仅注释、仅深层标题与空围栏", () => {
    withReadyRepo((root) => {
      const before = fs.readFileSync(path.join(root, INDEX_PATH));
      const types: RecordType[] = ["idea", "adr", "bug", "test"];
      const scenarios: Array<
        (section: string) => { bodyOptions: BodyOptions; message: string }
      > = [
        (section) => ({
          bodyOptions: { omit: [section] },
          message: `缺少必需章节 "## ${section}"`,
        }),
        (section) => ({
          bodyOptions: { duplicate: [section] },
          message: `必需章节 "## ${section}" 重复出现 2 次`,
        }),
        (section) => ({
          bodyOptions: { overrides: { [section]: "" } },
          message: `必需章节 "## ${section}" 内容为空（注释与空白不算内容）`,
        }),
        (section) => ({
          bodyOptions: { overrides: { [section]: "   \t  \n\n" } },
          message: `必需章节 "## ${section}" 内容为空（注释与空白不算内容）`,
        }),
        (section) => ({
          bodyOptions: { overrides: { [section]: "<!-- 仅有一句注释，不是实质内容 -->" } },
          message: `必需章节 "## ${section}" 内容为空（注释与空白不算内容）`,
        }),
        (section) => ({
          bodyOptions: {
            overrides: { [section]: "### 三级小节\n#### 四级小节\n##### 五级小节\n###### 六级小节" },
          },
          message: `必需章节 "## ${section}" 内容为空（注释与空白不算内容）`,
        }),
        (section) => ({
          bodyOptions: { overrides: { [section]: "```md\n\n```" } },
          message: `必需章节 "## ${section}" 内容为空（注释与空白不算内容）`,
        }),
        (section) => ({
          bodyOptions: { overrides: { [section]: "~~~\n\n~~~" } },
          message: `必需章节 "## ${section}" 内容为空（注释与空白不算内容）`,
        }),
      ];
      const malformed: Array<{ file: string; message: string }> = [];
      let serial = 100;
      for (const type of types) {
        for (const section of META[type].sections) {
          for (const scenario of scenarios) {
            const id = `${META[type].prefix}-${String(serial).padStart(4, "0")}`;
            serial += 1;
            const { bodyOptions, message } = scenario(section);
            const file = addRecord(root, { id, type, slug: "section-matrix", bodyOptions });
            malformed.push({ file, message });
          }
        }
      }

      const result = runCommand(root, "check");
      assertRejected(result, ["索引与当前记录不一致"]);
      assert.equal(malformed.length, 160);
      const lines = result.stderr.trimEnd().split("\n");
      assert.equal(lines.length, malformed.length + 1, result.stderr);
      assert.ok(hasErrorAt(result, INDEX_PATH, "索引与当前记录不一致"), result.stderr);
      for (const item of malformed) {
        assert.ok(hasErrorAt(result, item.file, item.message), `${item.file}\n${result.stderr}`);
        assert.equal(
          lines.filter((line) => line.startsWith(`${item.file}: `)).length,
          1,
          `${item.file} 应恰好报告一条章节错误\n${result.stderr}`,
        );
      }
      assert.deepEqual(
        fs.readFileSync(path.join(root, INDEX_PATH)),
        before,
        "校验失败不得改写索引",
      );
    });
  });

  it("接受小节、额外 H2、非空围栏、多行注释后的真实标题、闭合井号与带 info 的加长围栏", () => {
    withReadyRepo((root) => {
      const ideaId = "IDEA-0002";
      addRecord(root, {
        id: ideaId,
        type: "idea",
        slug: "nested-subsection-and-appendix",
        bodyOptions: {
          overrides: { 背景与问题: "### 小节标题\n\n具体事实。" },
          append: ["", "## 额外附录", "", "额外说明可以存在，不影响必需章节的边界。", ""].join("\n"),
        },
      });

      const adrId = "ADR-0002";
      const adrTitle = `${adrId} 测试记录`;
      const adrBase = makeBody("adr", adrId, adrTitle, {
        overrides: { 决策: "```text\n示例证据\n```" },
      });
      const decisionHeading = "\n## 决策\n";
      assert.equal(adrBase.split(decisionHeading).length - 1, 1);
      const adrBody = adrBase.replace(
        decisionHeading,
        "\n<!--\n这段跨行注释位于真实 H2 之前\n第二行注释\n-->\n\n## 决策\n",
      );
      addRecord(root, {
        id: adrId,
        type: "adr",
        slug: "fenced-evidence-and-comment",
        body: adrBody,
      });

      const bugId = "BUG-0002";
      const bugTitle = `${bugId} 测试记录`;
      const bugLines = makeBody("bug", bugId, bugTitle).split("\n");
      assert.ok(bugLines[0].startsWith(`# ${bugId}:`));
      bugLines[0] = `# ${bugId}: ${bugTitle} ###`;
      const bugBody = [
        "<!--",
        "跨行前置注释",
        "-->",
        "",
        bugLines.join("\n"),
      ].join("\n");
      addRecord(root, {
        id: bugId,
        type: "bug",
        slug: "comment-before-h1-and-closing-hashes",
        body: bugBody,
      });

      const testId = "TEST-0002";
      addRecord(root, {
        id: testId,
        type: "test",
        slug: "longer-closing-fence",
        bodyOptions: {
          overrides: {
            目标与范围: "真实验收标准前置说明。\n\n```md\n\n````",
          },
        },
      });

      const indexed = runCommand(root, "index");
      assertOk(indexed, "合法正文变体应可重建索引");
      assert.equal(
        indexed.stdout.trim(),
        "spec index written: spec/INDEX.md (6 records; ADR 2, IDEA 1, BUG 1, TEST 2)",
      );
      const checked = runCommand(root, "check");
      assertOk(checked, "合法正文变体应通过 check");
      assert.equal(
        checked.stdout.trim(),
        "spec check passed: 6 records (ADR 2, IDEA 1, BUG 1, TEST 2)",
      );
      assert.equal(checked.stderr, "");
    });
  });

  it("加长围栏内较短的围栏与伪必需 H2 不闭合围栏，只报告真实缺失章节", () => {
    withReadyRepo((root) => {
      const relative = addRecord(root, {
        id: "TEST-0002",
        type: "test",
        slug: "fenced-missing-section",
        bodyOptions: {
          omit: ["验收标准"],
          append: ["````markdown", "```md", "## 验收标准", "````"].join("\n"),
        },
      });
      const before = fs.readFileSync(path.join(root, INDEX_PATH));
      const result = runCommand(root, "check");
      const missing = '缺少必需章节 "## 验收标准"';
      assertRejected(result, [missing, "索引与当前记录不一致"]);
      const lines = result.stderr.trimEnd().split("\n");
      assert.deepEqual(
        lines.filter((line) => line.startsWith(`${relative}: `)),
        [`${relative}: ${missing}`],
        result.stderr,
      );
      assert.equal(lines.length, 2, result.stderr);
      assert.equal(result.stderr.includes("重复"), false, result.stderr);
      assert.deepEqual(fs.readFileSync(path.join(root, INDEX_PATH)), before);
    });
  });

  it("注释与波浪线围栏中的伪 H2 既不补足缺失章节也不制造重复章节", () => {
    withReadyRepo((root) => {
      const relative = addRecord(root, {
        id: "ADR-0002",
        type: "adr",
        slug: "hidden-decision-headings",
        bodyOptions: {
          omit: ["决策"],
          append: ["<!--", "## 决策", "-->", "", "~~~md", "## 决策", "~~~"].join("\n"),
        },
      });
      const before = fs.readFileSync(path.join(root, INDEX_PATH));
      const result = runCommand(root, "check");
      const missing = '缺少必需章节 "## 决策"';
      assertRejected(result, [missing, "索引与当前记录不一致"]);
      const lines = result.stderr.trimEnd().split("\n");
      assert.deepEqual(
        lines.filter((line) => line.startsWith(`${relative}: `)),
        [`${relative}: ${missing}`],
        result.stderr,
      );
      assert.equal(lines.length, 2, result.stderr);
      assert.equal(result.stderr.includes("重复出现"), false, result.stderr);
      assert.deepEqual(fs.readFileSync(path.join(root, INDEX_PATH)), before);
    });
  });
});
