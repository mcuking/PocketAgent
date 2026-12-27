/**
 * 规格治理校验器（scripts/spec.mjs）的回归测试。
 *
 * 只做黑盒验证：每个用例把当前的 scripts/spec.mjs 复制进 os.tmpdir() 下的独立夹具，
 * 用 `node scripts/spec.mjs --write|--check` 驱动，只读写夹具并在结束后清理。
 * 测试不读取仓库里真实的 spec/ 记录，也不依赖当前记录数量或构建产物。
 */

import { afterEach, describe, expect, it } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_SCRIPT = fileURLToPath(new URL("../scripts/spec.mjs", import.meta.url));
const INDEX = "spec/INDEX.md";

const RECORD_DIRS = [
  "spec/specs",
  "spec/decisions",
  "spec/issues/ideas",
  "spec/issues/incidents",
  "spec/issues/verifications",
] as const;

const PATHS = {
  rootReadme: "README.md",
  agents: "AGENTS.md",
  readme: "spec/README.md",
  overview: "spec/architecture/overview.md",
  template: "spec/_templates/SPEC.md",
  spec: "spec/specs/SPEC-0001-minimal-spec.md",
  adr: "spec/decisions/ADR-0001-minimal-decision.md",
  idea: "spec/issues/ideas/IDEA-0001-minimal-idea.md",
  incident: "spec/issues/incidents/INC-0001-minimal-incident.md",
  verification: "spec/issues/verifications/VER-0001-minimal-verification.md",
} as const;

type Kind = "spec" | "adr" | "idea" | "incident" | "verification";
type FieldMap = Record<string, string>;
type FixtureFiles = Record<string, string>;
type Snapshot = Array<[string, string]>;

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface RunOptions {
  cwd?: string;
  scriptPath?: string;
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 夹具与运行器
// ---------------------------------------------------------------------------

function makeTempDir(prefix = "pocketagent-spec-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

function readFixture(root: string, relative: string): string {
  return fs.readFileSync(path.join(root, relative), "utf8");
}

function exists(root: string, relative: string): boolean {
  return fs.existsSync(path.join(root, relative));
}

function remove(root: string, relative: string): void {
  fs.rmSync(path.join(root, relative), { recursive: true, force: true });
}

/** 记录夹具树中每个文件的相对路径与内容摘要，用来断言失败命令不落盘、不改写。 */
function snapshot(root: string): Snapshot {
  const entries: Snapshot = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const relative = path.relative(root, full).split(path.sep).join("/");
        const digest = createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        entries.push([relative, digest]);
      }
    }
  };
  walk(root);
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

function runSpec(root: string, args: string[], options: RunOptions = {}): RunResult {
  const scriptPath = options.scriptPath ?? "scripts/spec.mjs";
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(result.error, undefined, `无法启动校验器：${String(result.error)}`);
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function assertOk(result: RunResult, label: string): void {
  assert.equal(
    result.status,
    0,
    `${label}：预期退出码 0\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  );
  assert.equal(result.stderr, "", `${label}：成功时不应输出 stderr`);
}

function assertFails(result: RunResult, label: string, patterns: readonly string[] = []): void {
  assert.equal(
    result.status,
    1,
    `${label}：预期校验失败退出码 1\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
  );
  assert.equal(result.stdout, "", `${label}：失败时不应输出成功摘要`);
  for (const pattern of patterns) {
    assert.ok(
      result.stderr.includes(pattern),
      `${label}：stderr 应包含 ${JSON.stringify(pattern)}\n${result.stderr}`,
    );
  }
}

/** 断言 --check 与 --write 都以退出码 1 拒绝，且夹具树的每个字节都不变（含旧 INDEX）。 */
function expectRejected(root: string, label: string, patterns: readonly string[]): void {
  const before = snapshot(root);
  for (const mode of ["--check", "--write"] as const) {
    const result = runSpec(root, [mode]);
    assertFails(result, `${label} [${mode}]`, patterns);
    assert.deepEqual(
      snapshot(root),
      before,
      `${label} [${mode}]：失败后不得改动或新增任何夹具文件（包括 INDEX）`,
    );
  }
}

function editFixture(root: string, relative: string, change: (text: string) => string): void {
  const before = readFixture(root, relative);
  const after = change(before);
  assert.notEqual(after, before, `测试必须先实际改变 ${relative}`);
  writeFixture(root, relative, after);
}

function withChange(text: string, before: string, after: string): string {
  const parts = text.split(before);
  assert.equal(parts.length, 2, `夹具模板中应恰有一处 ${JSON.stringify(before)}`);
  return parts.join(after);
}

// ---------------------------------------------------------------------------
// 记录构造器
// ---------------------------------------------------------------------------

const DEFAULT_FIELDS: Record<Kind, FieldMap> = {
  spec: {
    id: "SPEC-0001",
    type: "spec",
    title: "最小夹具规格",
    status: "current",
    date: "2026-12-27",
    summary: "用于校验器回归的最小现行规格。",
    related: "[ADR-0001, IDEA-0001, INC-0001, VER-0001]",
  },
  adr: {
    id: "ADR-0001",
    type: "adr",
    title: "最小夹具决定",
    status: "accepted",
    date: "2026-12-27",
    summary: "用于校验器回归的最小架构决定。",
    related: "[SPEC-0001, VER-0001]",
    supersedes: "[]",
    supersededBy: "[]",
  },
  idea: {
    id: "IDEA-0001",
    type: "idea",
    title: "最小夹具想法",
    status: "inbox",
    date: "2026-12-27",
    summary: "用于校验器回归的最小想法。",
    related: "[SPEC-0001]",
  },
  incident: {
    id: "INC-0001",
    type: "incident",
    title: "最小夹具事件",
    status: "resolved",
    date: "2026-12-27",
    summary: "用于校验器回归的最小事件。",
    related: "[SPEC-0001]",
  },
  verification: {
    id: "VER-0001",
    type: "verification",
    title: "最小夹具验证",
    status: "passed",
    date: "2026-12-27",
    summary: "用于校验器回归的最小验证。",
    related: "[SPEC-0001, ADR-0001]",
  },
};

const DEFAULT_BODY = "# 夹具记录\n\n仅用于校验器回归测试的正文，不代表真实交付证据。\n";

function makeRecord(fields: FieldMap, body = DEFAULT_BODY): string {
  const frontMatter = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `---\n${frontMatter}\n---\n\n${body}`;
}

function recordOf(kind: Kind, overrides: FieldMap = {}, body = DEFAULT_BODY): string {
  return makeRecord({ ...DEFAULT_FIELDS[kind], ...overrides }, body);
}

function withoutField(fields: FieldMap, key: string): FieldMap {
  return Object.fromEntries(Object.entries(fields).filter(([field]) => field !== key));
}

/** 一个最小但覆盖五类记录、模板、架构蓝图与根入口的合法夹具。 */
function baseFiles(): FixtureFiles {
  return {
    [PATHS.rootReadme]:
      "# 夹具仓库\n\n- [工程指南](spec/README.md)\n- [架构蓝图](spec/architecture/overview.md)\n- [现行规格](spec/specs/SPEC-0001-minimal-spec.md)\n- [索引](spec/INDEX.md)\n",
    [PATHS.agents]:
      "# 夹具宪法\n\n见 [工程指南](spec/README.md) 与 [索引](spec/INDEX.md)。\n",
    [PATHS.readme]:
      "# 工程上下文\n\n- [架构蓝图](architecture/overview.md)\n- [索引](INDEX.md)\n- [现行规格](specs/SPEC-0001-minimal-spec.md)\n- [架构决定](decisions/ADR-0001-minimal-decision.md)\n- [想法](issues/ideas/IDEA-0001-minimal-idea.md)\n- [事件](issues/incidents/INC-0001-minimal-incident.md)\n- [验证](issues/verifications/VER-0001-minimal-verification.md)\n",
    [PATHS.overview]:
      "# 架构蓝图\n\n现行规格见 [SPEC-0001](../specs/SPEC-0001-minimal-spec.md)，关键决定见 [ADR-0001](../decisions/ADR-0001-minimal-decision.md)。\n",
    [PATHS.template]:
      "# 模板骨架\n\n模板不是记录；其中的本地链接仍会被校验：见 [架构蓝图](../architecture/overview.md)。\n",
    [PATHS.spec]: recordOf(
      "spec",
      {},
      "# 最小夹具规格\n\n现行契约正文；架构见 [蓝图](../architecture/overview.md)，索引见 [INDEX](../INDEX.md)。\n",
    ),
    [PATHS.adr]: recordOf(
      "adr",
      {},
      "# 最小夹具决定\n\n背景见 [SPEC-0001](../specs/SPEC-0001-minimal-spec.md)。\n",
    ),
    [PATHS.idea]: recordOf(
      "idea",
      {},
      "# 最小夹具想法\n\n见 [SPEC-0001](../../specs/SPEC-0001-minimal-spec.md)。\n",
    ),
    [PATHS.incident]: recordOf(
      "incident",
      {},
      "# 最小夹具事件\n\n见 [SPEC-0001](../../specs/SPEC-0001-minimal-spec.md)。\n",
    ),
    [PATHS.verification]: recordOf(
      "verification",
      {},
      "# 最小夹具验证\n\n见 [SPEC-0001](../../specs/SPEC-0001-minimal-spec.md) 与 [ADR-0001](../../decisions/ADR-0001-minimal-decision.md)。\n",
    ),
  };
}

function createRepo(files: FixtureFiles = baseFiles()): string {
  const root = makeTempDir();
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.copyFileSync(REPO_SCRIPT, path.join(root, "scripts", "spec.mjs"));
  for (const dir of RECORD_DIRS) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const [relative, content] of Object.entries(files)) writeFixture(root, relative, content);
  return root;
}

function createReadyRepo(): string {
  const root = createRepo();
  assertOk(runSpec(root, ["--write"]), "夹具初始化 --write");
  return root;
}

// ---------------------------------------------------------------------------
// CLI 入口
// ---------------------------------------------------------------------------

describe("校验器 CLI 入口", () => {
  it("--help 退出 0 并输出用法，不读写夹具", () => {
    const root = createRepo();
    const before = snapshot(root);
    const result = runSpec(root, ["--help"]);
    assert.equal(result.status, 0, `--help 应退出 0\nstderr: ${result.stderr}`);
    assert.equal(result.stderr, "");
    expect(result.stdout).toContain("Usage");
    expect(result.stdout).toContain("spec:index");
    expect(result.stdout).toContain("spec:check");
    assert.deepEqual(snapshot(root), before, "--help 不得改动或创建任何夹具文件");
    expect(exists(root, INDEX)).toBe(false);
  });

  it("非法参数组合以退出码 2 拒绝，且不读写夹具", () => {
    const root = createRepo();
    const before = snapshot(root);
    const cases: string[][] = [
      [],
      ["--bogus"],
      ["--write", "--check"],
      ["--check", "--check"],
      ["--help", "extra"],
      ["--write", "--root", "."],
    ];
    for (const args of cases) {
      const result = runSpec(root, args);
      assert.equal(
        result.status,
        2,
        `参数 ${JSON.stringify(args)} 应以退出码 2 拒绝\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
      assert.equal(result.stdout, "", `参数 ${JSON.stringify(args)} 不应输出成功摘要`);
      expect(result.stderr).toContain("Usage");
      assert.deepEqual(snapshot(root), before, `参数 ${JSON.stringify(args)} 不得改动或创建文件`);
    }
    expect(exists(root, INDEX)).toBe(false);
  });

  it("ROOT 由脚本位置推导：从其他 cwd 启动仍只操作夹具根目录", () => {
    const root = createRepo();
    const elsewhere = makeTempDir("pocketagent-spec-cwd-");
    const script = path.join(root, "scripts", "spec.mjs");

    const write = runSpec(root, ["--write"], { cwd: elsewhere, scriptPath: script });
    assertOk(write, "从其他 cwd 执行 --write");
    expect(write.stdout).toContain("index written: 5 records");
    expect(exists(root, INDEX)).toBe(true);
    expect(fs.readdirSync(elsewhere)).toEqual([]);

    const check = runSpec(root, ["--check"], { cwd: elsewhere, scriptPath: script });
    assertOk(check, "从其他 cwd 执行 --check");
    expect(check.stdout).toContain("spec check passed: 5 records");
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 索引生成与校验基线
// ---------------------------------------------------------------------------

describe("索引生成与校验基线", () => {
  it("冷启动：--check 报缺索引且不写文件，--write 生成索引后校验通过", () => {
    const root = createRepo();
    const before = snapshot(root);

    const coldCheck = runSpec(root, ["--check"]);
    assertFails(coldCheck, "冷启动 --check", ["spec/INDEX.md", "missing"]);
    expect(coldCheck.stderr).not.toContain("local link target");
    assert.deepEqual(snapshot(root), before, "冷启动 --check 不得创建索引或改写夹具");

    const write = runSpec(root, ["--write"]);
    assertOk(write, "冷启动 --write");
    expect(write.stdout).toContain("index written: 5 records");
    expect(write.stdout).toContain("(SPEC 1, ADR 1, IDEA 1, INC 1, VER 1)");
    expect(write.stdout).toContain("10 markdown files scanned");

    const indexPath = path.join(root, INDEX);
    const first = fs.readFileSync(indexPath);
    const text = first.toString("utf8");
    expect(text).toContain("# PocketAgent 工程记录索引");
    expect(text).toContain("## 行为规格");
    for (const [id, target] of [
      ["SPEC-0001", "specs/SPEC-0001-minimal-spec.md"],
      ["ADR-0001", "decisions/ADR-0001-minimal-decision.md"],
      ["IDEA-0001", "issues/ideas/IDEA-0001-minimal-idea.md"],
      ["INC-0001", "issues/incidents/INC-0001-minimal-incident.md"],
      ["VER-0001", "issues/verifications/VER-0001-minimal-verification.md"],
    ] as const) {
      expect(text).toContain(`[${id}](${target})`);
    }
    expect(text).toContain(
      "| [SPEC-0001](specs/SPEC-0001-minimal-spec.md) | `current` | 2026-12-27 | 最小夹具规格 | 用于校验器回归的最小现行规格。 |",
    );
    expect(text).toContain(
      "| [ADR-0001](decisions/ADR-0001-minimal-decision.md) | `accepted` | 2026-12-27 | 最小夹具决定 | 用于校验器回归的最小架构决定。 |",
    );
    expect(text).not.toContain("_templates/SPEC.md");
    expect(text).not.toContain("模板骨架");
    expect(text).not.toContain("SPEC-NNNN");
    expect(text.includes(root)).toBe(false);
    expect(text.includes("\r")).toBe(false);
    expect(text.endsWith("\n")).toBe(true);

    const warmCheck = runSpec(root, ["--check"]);
    assertOk(warmCheck, "写入后 --check");
    expect(warmCheck.stdout).toContain("spec check passed: 5 records");
    expect(warmCheck.stdout).toContain("(SPEC 1, ADR 1, IDEA 1, INC 1, VER 1)");
    expect(warmCheck.stdout).toContain("10 markdown files scanned");
    expect(fs.readFileSync(indexPath).equals(first)).toBe(true);
  });

  it("五类目录齐全、零记录的最小仓库可生成空索引并通过 --check", () => {
    const root = createRepo({});
    expect(exists(root, INDEX)).toBe(false);

    const write = runSpec(root, ["--write"]);
    assertOk(write, "空仓库 --write");
    expect(write.stdout).toContain("index written: 0 records");
    expect(write.stdout).toContain("(SPEC 0, ADR 0, IDEA 0, INC 0, VER 0)");

    const index = readFixture(root, INDEX);
    expect(index).toContain("# PocketAgent 工程记录索引");
    expect((index.match(/^## /gm) ?? []).length).toBe(5);
    expect(index).not.toContain("SPEC-0001");

    const check = runSpec(root, ["--check"]);
    assertOk(check, "空仓库 --check");
    expect(check.stdout).toContain("spec check passed: 0 records");
  });

  it("重复 --write 逐字节幂等；相同输入的独立夹具生成相同索引且不含绝对路径", () => {
    const rootA = createReadyRepo();
    const rootB = createReadyRepo();
    const firstA = fs.readFileSync(path.join(rootA, INDEX));
    const firstB = fs.readFileSync(path.join(rootB, INDEX));

    expect(firstA.equals(firstB)).toBe(true);
    const text = firstA.toString("utf8");
    expect(text.includes(rootA)).toBe(false);
    expect(text.includes(rootB)).toBe(false);
    expect(text.includes(os.tmpdir())).toBe(false);

    assertOk(runSpec(rootA, ["--write"]), "重复 --write");
    const secondA = fs.readFileSync(path.join(rootA, INDEX));
    expect(secondA.equals(firstA)).toBe(true);

    assertOk(runSpec(rootA, ["--check"]), "幂等后 --check");
    expect(fs.readFileSync(path.join(rootA, INDEX)).equals(firstA)).toBe(true);
  });

  it("INDEX 过期：--check 失败且不自动重建，--write 重建后通过", () => {
    const root = createReadyRepo();
    const canonical = fs.readFileSync(path.join(root, INDEX));
    editFixture(root, PATHS.spec, (text) =>
      withChange(text, "title: 最小夹具规格", "title: 修订后的夹具规格"),
    );

    const stale = runSpec(root, ["--check"]);
    assertFails(stale, "过期 INDEX", ["spec/INDEX.md", "stale"]);
    expect(fs.readFileSync(path.join(root, INDEX)).equals(canonical)).toBe(true);

    const rebuilt = runSpec(root, ["--write"]);
    assertOk(rebuilt, "重建 INDEX --write");
    const index = readFixture(root, INDEX);
    expect(index).toContain("| 修订后的夹具规格 |");
    expect(index).not.toContain("| 最小夹具规格 |");
    expect(fs.readFileSync(path.join(root, INDEX)).equals(canonical)).toBe(false);

    assertOk(runSpec(root, ["--check"]), "重建后 --check");
  });

  it("INDEX 被手改：--check 失败且不修复，--write 覆盖回确定性内容", () => {
    const root = createReadyRepo();
    const canonical = fs.readFileSync(path.join(root, INDEX));
    editFixture(root, INDEX, (text) => `${text}\n<!-- 手工改动 -->\n`);
    const handEdited = fs.readFileSync(path.join(root, INDEX));

    const check = runSpec(root, ["--check"]);
    assertFails(check, "手改 INDEX", ["spec/INDEX.md", "stale"]);
    expect(fs.readFileSync(path.join(root, INDEX)).equals(handEdited)).toBe(true);

    const write = runSpec(root, ["--write"]);
    assertOk(write, "手改后 --write");
    expect(fs.readFileSync(path.join(root, INDEX)).equals(canonical)).toBe(true);
    assertOk(runSpec(root, ["--check"]), "恢复后 --check");
  });
});

// ---------------------------------------------------------------------------
// 失败写入与冷启动保护
// ---------------------------------------------------------------------------

describe("失败写入与冷启动保护", () => {
  it("校验失败时 --write 不改写已有索引，也不留下临时文件", () => {
    const root = createReadyRepo();
    const indexBefore = fs.readFileSync(path.join(root, INDEX));
    const brokenFile = "spec/issues/ideas/IDEA-0002-broken-status.md";
    writeFixture(
      root,
      brokenFile,
      recordOf("idea", { id: "IDEA-0002", title: "坏状态记录", related: "[]", status: "open" }),
    );
    const afterMutation = snapshot(root);

    const result = runSpec(root, ["--write"]);
    assertFails(result, "失败 --write", [brokenFile, "status", "open"]);
    expect(fs.readFileSync(path.join(root, INDEX)).equals(indexBefore)).toBe(true);
    assert.deepEqual(
      snapshot(root),
      afterMutation,
      "失败 --write 不得改写索引或留下临时/半成品文件",
    );
  });

  it("冷启动校验失败时 --write 不创建 INDEX，也不留下临时文件", () => {
    const root = createRepo();
    const brokenFile = "spec/issues/ideas/IDEA-0002-dangling-related.md";
    writeFixture(
      root,
      brokenFile,
      recordOf("idea", { id: "IDEA-0002", title: "悬空引用记录", related: "[IDEA-0099]" }),
    );
    const before = snapshot(root);

    const result = runSpec(root, ["--write"]);
    assertFails(result, "冷启动失败 --write", [brokenFile, "related", "IDEA-0099"]);
    expect(exists(root, INDEX)).toBe(false);
    assert.deepEqual(snapshot(root), before, "冷启动失败不得创建 INDEX 或任何临时文件");
  });

  it("索引路径不可写时明确失败退出，不落半成品", () => {
    const root = createReadyRepo();
    remove(root, INDEX);
    fs.mkdirSync(path.join(root, INDEX));
    const before = snapshot(root);

    const result = runSpec(root, ["--write"]);
    assert.equal(
      result.status,
      1,
      `写入失败应非零退出（实际 ${String(result.status)}）\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    );
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.trim().length > 0, "写入失败应有错误输出");
    assert.deepEqual(snapshot(root), before, "写入失败不得留下半成品文件");
    expect(fs.statSync(path.join(root, INDEX)).isDirectory()).toBe(true);
  });

  it("任一记录目录缺失时两种模式都失败，冷启动不创建索引", () => {
    const root = createRepo();
    remove(root, "spec/issues/incidents");

    expectRejected(root, "缺少记录目录", ["missing directory spec/issues/incidents"]);
    expect(exists(root, INDEX)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 记录结构校验
// ---------------------------------------------------------------------------

describe("记录结构与字段校验", () => {
  it("损坏或不可解析的 front matter / 空正文被拒绝", () => {
    const validIdea0002 = recordOf("idea", {
      id: "IDEA-0002",
      title: "坏记录",
      related: "[]",
    });
    const cases: Array<{ name: string; content: string; hints: string[] }> = [
      {
        name: "缺少起始分隔符",
        content: withChange(validIdea0002, "---\nid: IDEA-0002", "id: IDEA-0002"),
        hints: ["front matter"],
      },
      {
        name: "缺少结束分隔符",
        content: withChange(validIdea0002, "\n---\n\n# 夹具记录", "\n\n# 夹具记录"),
        hints: ["front matter"],
      },
      {
        name: "非 key: value 行",
        content: withChange(
          validIdea0002,
          "type: idea\n",
          "type: idea\nthis is not a key value line\n",
        ),
        hints: ["front matter"],
      },
      {
        name: "重复字段",
        content: withChange(
          validIdea0002,
          "id: IDEA-0002\n",
          "id: IDEA-0002\nid: IDEA-0002\n",
        ),
        hints: ["duplicate", "id"],
      },
      {
        name: "空标量值",
        content: recordOf("idea", { id: "IDEA-0002", title: "", related: "[]" }),
        hints: ["title"],
      },
      {
        name: "未闭合的行内数组",
        content: recordOf("idea", { id: "IDEA-0002", related: "[SPEC-0001" }),
        hints: ["related"],
      },
      {
        name: "未闭合的引号",
        content: recordOf("idea", { id: "IDEA-0002", title: '"未闭合', related: "[]" }),
        hints: ["title"],
      },
      {
        name: "空正文",
        content: recordOf("idea", { id: "IDEA-0002", related: "[]" }, ""),
        hints: ["body"],
      },
    ];
    const file = "spec/issues/ideas/IDEA-0002-broken-idea.md";
    for (const { name, content, hints } of cases) {
      const root = createRepo();
      writeFixture(root, file, content);
      expectRejected(root, `坏记录：${name}`, [file, ...hints]);
    }
  });

  it("七个必填字段逐个缺失都被拒绝", () => {
    const fields: FieldMap = {
      ...DEFAULT_FIELDS.idea,
      id: "IDEA-0002",
      title: "缺字段记录",
      related: "[]",
    };
    const file = "spec/issues/ideas/IDEA-0002-missing-field.md";
    for (const field of ["id", "type", "title", "status", "date", "summary", "related"] as const) {
      const root = createRepo();
      writeFixture(root, file, makeRecord(withoutField(fields, field)));
      expectRejected(root, `缺少必填字段 ${field}`, [file, `missing required field "${field}"`]);
    }
  });

  it("未知字段被拒绝（含旧治理体系的 created/updated）", () => {
    const cases: Array<{ file: string; kind: Kind; overrides: FieldMap; field: string }> = [
      {
        file: "spec/issues/ideas/IDEA-0002-unknown-field.md",
        kind: "idea",
        overrides: { id: "IDEA-0002", title: "多字段记录", related: "[]", priority: "high" },
        field: "priority",
      },
      {
        file: "spec/specs/SPEC-0002-legacy-field.md",
        kind: "spec",
        overrides: {
          id: "SPEC-0002",
          title: "旧字段记录",
          related: "[]",
          updated: "2026-12-27",
        },
        field: "updated",
      },
    ];
    for (const { file, kind, overrides, field } of cases) {
      const root = createRepo();
      writeFixture(root, file, recordOf(kind, overrides));
      expectRejected(root, `未知字段 ${field}`, [file, "unknown field", field]);
    }
  });

  it("状态白名单按类型生效：不能借用其他类型的合法状态或旧状态词", () => {
    const cases: Array<{ kind: Kind; file: string; overrides: FieldMap; badStatus: string }> = [
      {
        kind: "spec",
        file: "spec/specs/SPEC-0002-invalid-status.md",
        overrides: { id: "SPEC-0002", title: "坏状态规格", related: "[]", status: "accepted" },
        badStatus: "accepted",
      },
      {
        kind: "adr",
        file: "spec/decisions/ADR-0002-invalid-status.md",
        overrides: { id: "ADR-0002", title: "坏状态决定", related: "[]", status: "current" },
        badStatus: "current",
      },
      {
        kind: "idea",
        file: "spec/issues/ideas/IDEA-0002-invalid-status.md",
        overrides: { id: "IDEA-0002", title: "坏状态想法", related: "[]", status: "open" },
        badStatus: "open",
      },
      {
        kind: "incident",
        file: "spec/issues/incidents/INC-0002-invalid-status.md",
        overrides: { id: "INC-0002", title: "坏状态事件", related: "[]", status: "accepted" },
        badStatus: "accepted",
      },
      {
        kind: "verification",
        file: "spec/issues/verifications/VER-0002-invalid-status.md",
        overrides: { id: "VER-0002", title: "坏状态验证", related: "[]", status: "closed" },
        badStatus: "closed",
      },
    ];
    for (const { kind, file, overrides, badStatus } of cases) {
      const root = createRepo();
      writeFixture(root, file, recordOf(kind, overrides));
      expectRejected(root, `${kind} 使用非法状态 ${badStatus}`, [file, "status", badStatus]);
    }
  });

  it("date 必须是真实存在的 YYYY-MM-DD 日历日期", () => {
    const badDates = [
      "2026-02-30",
      "2025-02-29",
      "2026-13-01",
      "2026-00-10",
      "2026-04-31",
      "2026-1-01",
      "2026/12/27",
      "2026-12-27T00:00:00Z",
    ];
    const file = "spec/issues/ideas/IDEA-0002-bad-date.md";
    for (const date of badDates) {
      const root = createRepo();
      writeFixture(
        root,
        file,
        recordOf("idea", { id: "IDEA-0002", title: "坏日期记录", related: "[]", date }),
      );
      expectRejected(root, `非法日期 ${date}`, [file, "date"]);
    }
  });

  it("related 与 ADR 取代字段必须是单行数组，不能写成标量", () => {
    const cases: Array<{ file: string; kind: Kind; overrides: FieldMap; field: string }> = [
      {
        file: "spec/issues/ideas/IDEA-0002-scalar-related.md",
        kind: "idea",
        overrides: { id: "IDEA-0002", title: "标量 related", related: "SPEC-0001" },
        field: "related",
      },
      {
        file: "spec/decisions/ADR-0002-scalar-supersedes.md",
        kind: "adr",
        overrides: { id: "ADR-0002", title: "标量 supersedes", related: "[]", supersedes: "ADR-0001" },
        field: "supersedes",
      },
      {
        file: "spec/decisions/ADR-0002-scalar-superseded-by.md",
        kind: "adr",
        overrides: { id: "ADR-0002", title: "标量 supersededBy", related: "[]", supersededBy: "ADR-0001" },
        field: "supersededBy",
      },
    ];
    for (const { file, kind, overrides, field } of cases) {
      const root = createRepo();
      writeFixture(root, file, recordOf(kind, overrides));
      expectRejected(root, `${field} 写成标量`, [file, "inline array", field]);
    }
  });

  it("正例：成对引号标量、空数组与真实闰日可解析并写入索引", () => {
    const root = createReadyRepo();
    writeFixture(
      root,
      "spec/specs/SPEC-0002-quoted-spec.md",
      recordOf("spec", {
        id: "SPEC-0002",
        title: '"带引号的夹具规格"',
        summary: "'单引号夹具摘要'",
        related: "[]",
        date: "2024-02-29",
      }),
    );

    assertOk(runSpec(root, ["--write"]), "带引号记录 --write");
    const index = readFixture(root, INDEX);
    expect(index).toContain("| 带引号的夹具规格 |");
    expect(index).toContain("| 单引号夹具摘要 |");
    expect(index).not.toContain('"带引号的夹具规格"');
    expect(index).not.toContain("'单引号夹具摘要'");
    assertOk(runSpec(root, ["--check"]), "带引号记录 --check");
  });

  it("坏文件名（大写、下划线、连续连字符、缺 slug、非四位编号、小写前缀）被拒绝", () => {
    const cases: Array<{ name: string; file: string; overrides: FieldMap }> = [
      {
        name: "大写与下划线 slug",
        file: "spec/specs/SPEC-0002-Bad_Slug.md",
        overrides: { id: "SPEC-0002", title: "坏文件名记录", related: "[]" },
      },
      {
        name: "连续连字符",
        file: "spec/specs/SPEC-0002-bad--slug.md",
        overrides: { id: "SPEC-0002", title: "坏文件名记录", related: "[]" },
      },
      {
        name: "缺少 slug",
        file: "spec/specs/SPEC-0002.md",
        overrides: { id: "SPEC-0002", title: "坏文件名记录", related: "[]" },
      },
      {
        name: "编号不是四位",
        file: "spec/specs/SPEC-002-bad-slug.md",
        overrides: { id: "SPEC-0002", title: "坏文件名记录", related: "[]" },
      },
      {
        name: "前缀小写",
        file: "spec/specs/spec-0002-bad-slug.md",
        overrides: { id: "SPEC-0002", title: "坏文件名记录", related: "[]" },
      },
      {
        name: "slug 以连字符结尾",
        file: "spec/specs/SPEC-0002-bad-slug-.md",
        overrides: { id: "SPEC-0002", title: "坏文件名记录", related: "[]" },
      },
    ];
    for (const { name, file, overrides } of cases) {
      const root = createRepo();
      writeFixture(root, file, recordOf("spec", overrides));
      expectRejected(root, `坏文件名：${name}`, [file, "filename"]);
    }
  });

  it("ID 编号、前缀、type 与所在目录必须一致", () => {
    const cases: Array<{
      name: string;
      file: string;
      kind: Kind;
      overrides: FieldMap;
      patterns: string[];
    }> = [
      {
        name: "id 与文件名编号不一致",
        file: "spec/specs/SPEC-0002-alpha.md",
        kind: "spec",
        overrides: { id: "SPEC-0003", title: "编号错位记录", related: "[]" },
        patterns: ['id "SPEC-0003"', 'filename ID "SPEC-0002"'],
      },
      {
        name: "id 不是四位数字",
        file: "spec/specs/SPEC-0002-alpha.md",
        kind: "spec",
        overrides: { id: "SPEC-2", title: "短编号记录", related: "[]" },
        patterns: ['id "SPEC-2"', "four digits"],
      },
      {
        name: "ADR 记录放进 specs 目录",
        file: "spec/specs/SPEC-0002-wrong-dir.md",
        kind: "adr",
        overrides: { id: "ADR-0002", title: "错目录决定", related: "[]" },
        patterns: ['type must be "spec"', "ADR-0002"],
      },
      {
        name: "SPEC 记录放进 decisions 目录",
        file: "spec/decisions/ADR-0002-wrong-dir.md",
        kind: "spec",
        overrides: { id: "SPEC-0002", title: "错目录规格", related: "[]" },
        patterns: ['type must be "adr"', "SPEC-0002"],
      },
    ];
    for (const { name, file, kind, overrides, patterns } of cases) {
      const root = createRepo();
      writeFixture(root, file, recordOf(kind, overrides));
      expectRejected(root, `记录与路径不一致：${name}`, [file, ...patterns]);
    }
  });

  it("重复记录 ID（同类型同编号、不同 slug）被拒绝", () => {
    const root = createRepo();
    writeFixture(
      root,
      "spec/specs/SPEC-0002-alpha.md",
      recordOf("spec", { id: "SPEC-0002", title: "重复编号记录甲", related: "[]" }),
    );
    writeFixture(
      root,
      "spec/specs/SPEC-0002-beta.md",
      recordOf("spec", { id: "SPEC-0002", title: "重复编号记录乙", related: "[]" }),
    );

    expectRejected(root, "重复记录 ID", [
      "spec/specs/SPEC-0002-beta.md",
      "duplicate record id",
      "SPEC-0002",
    ]);
  });
});

// ---------------------------------------------------------------------------
// related 引用
// ---------------------------------------------------------------------------

describe("related 引用约束", () => {
  it("related 指向不存在的记录时失败", () => {
    const root = createRepo();
    const file = "spec/issues/ideas/IDEA-0002-dangling-related.md";
    writeFixture(root, file, recordOf("idea", { id: "IDEA-0002", title: "悬空引用", related: "[IDEA-0099]" }));
    expectRejected(root, "related 悬空", [file, "related", "IDEA-0099", "unknown record"]);
  });

  it("related 引用自身时失败", () => {
    const root = createRepo();
    const file = "spec/issues/ideas/IDEA-0002-self-related.md";
    writeFixture(root, file, recordOf("idea", { id: "IDEA-0002", title: "自引用", related: "[IDEA-0002]" }));
    expectRejected(root, "related 自引用", [file, "related", "IDEA-0002", "itself"]);
  });

  it("related 中重复列出同一 ID 时失败", () => {
    const root = createRepo();
    const file = "spec/issues/ideas/IDEA-0002-duplicate-related.md";
    writeFixture(
      root,
      file,
      recordOf("idea", { id: "IDEA-0002", title: "重复引用", related: "[SPEC-0001, SPEC-0001]" }),
    );
    expectRejected(root, "related 重复", [file, "related", "duplicate"]);
  });

  it("related 元素必须是合法记录 ID（旧 TEST 前缀或短编号被拒绝）", () => {
    const cases: Array<{ file: string; related: string; bad: string }> = [
      {
        file: "spec/issues/ideas/IDEA-0002-short-ref.md",
        related: "[SPEC-1]",
        bad: "SPEC-1",
      },
      {
        file: "spec/issues/ideas/IDEA-0002-legacy-ref.md",
        related: "[TEST-0001]",
        bad: "TEST-0001",
      },
    ];
    for (const { file, related, bad } of cases) {
      const root = createRepo();
      writeFixture(root, file, recordOf("idea", { id: "IDEA-0002", title: "坏引用", related }));
      expectRejected(root, `非法 related 元素 ${bad}`, [file, "related", bad, "not a record ID"]);
    }
  });
});

// ---------------------------------------------------------------------------
// ADR 取代关系与状态规则
// ---------------------------------------------------------------------------

describe("ADR 取代关系与状态规则", () => {
  it("合法的三段取代链（accepted → superseded → superseded）可通过并进入索引", () => {
    const root = createReadyRepo();
    writeFixture(
      root,
      PATHS.adr,
      recordOf(
        "adr",
        {
          status: "superseded",
          related: "[SPEC-0001, VER-0001, ADR-0002]",
          supersedes: "[]",
          supersededBy: "[ADR-0002]",
        },
        "# 最小夹具决定\n\n已被 ADR-0002 取代。\n",
      ),
    );
    writeFixture(
      root,
      "spec/decisions/ADR-0002-second-decision.md",
      recordOf(
        "adr",
        {
          id: "ADR-0002",
          title: "第二决定",
          status: "superseded",
          related: "[ADR-0001, ADR-0003]",
          supersedes: "[ADR-0001]",
          supersededBy: "[ADR-0003]",
        },
        "# 第二决定\n\n取代 ADR-0001，随后被 ADR-0003 取代。\n",
      ),
    );
    writeFixture(
      root,
      "spec/decisions/ADR-0003-third-decision.md",
      recordOf(
        "adr",
        {
          id: "ADR-0003",
          title: "第三决定",
          status: "accepted",
          related: "[ADR-0002]",
          supersedes: "[ADR-0002]",
          supersededBy: "[]",
        },
        "# 第三决定\n\n取代 ADR-0002。\n",
      ),
    );

    const write = runSpec(root, ["--write"]);
    assertOk(write, "合法取代链 --write");
    expect(write.stdout).toContain("index written: 7 records");
    expect(write.stdout).toContain("(SPEC 1, ADR 3, IDEA 1, INC 1, VER 1)");

    const index = readFixture(root, INDEX);
    expect(index).toContain(
      "| [ADR-0001](decisions/ADR-0001-minimal-decision.md) | `superseded` | 2026-12-27 |",
    );
    expect(index).toContain(
      "| [ADR-0002](decisions/ADR-0002-second-decision.md) | `superseded` | 2026-12-27 |",
    );
    expect(index).toContain(
      "| [ADR-0003](decisions/ADR-0003-third-decision.md) | `accepted` | 2026-12-27 |",
    );
    expect(index.indexOf("[ADR-0001]")).toBeLessThan(index.indexOf("[ADR-0002]"));
    expect(index.indexOf("[ADR-0002]")).toBeLessThan(index.indexOf("[ADR-0003]"));

    assertOk(runSpec(root, ["--check"]), "合法取代链 --check");
  });

  it("正例：proposed 提案可预先声明 supersedes，旧 ADR 暂不改状态", () => {
    const root = createReadyRepo();
    writeFixture(
      root,
      "spec/decisions/ADR-0002-proposed-decision.md",
      recordOf("adr", {
        id: "ADR-0002",
        title: "待定提案",
        status: "proposed",
        related: "[]",
        supersedes: "[ADR-0001]",
        supersededBy: "[]",
      }),
    );

    assertOk(runSpec(root, ["--write"]), "proposed 预声明 --write");
    const index = readFixture(root, INDEX);
    expect(index).toContain(
      "| [ADR-0001](decisions/ADR-0001-minimal-decision.md) | `accepted` | 2026-12-27 |",
    );
    expect(index).toContain(
      "| [ADR-0002](decisions/ADR-0002-proposed-decision.md) | `proposed` | 2026-12-27 |",
    );
    assertOk(runSpec(root, ["--check"]), "proposed 预声明 --check");
  });

  it("正例：无取代关系的 ADR 可为 rejected 或 deprecated", () => {
    const root = createReadyRepo();
    writeFixture(
      root,
      PATHS.adr,
      recordOf("adr", {
        status: "deprecated",
        supersedes: "[]",
        supersededBy: "[]",
      }),
    );
    writeFixture(
      root,
      "spec/decisions/ADR-0002-rejected-decision.md",
      recordOf("adr", {
        id: "ADR-0002",
        title: "被驳回决定",
        status: "rejected",
        related: "[]",
        supersedes: "[]",
        supersededBy: "[]",
      }),
    );

    assertOk(runSpec(root, ["--write"]), "rejected/deprecated --write");
    const index = readFixture(root, INDEX);
    expect(index).toContain(
      "| [ADR-0001](decisions/ADR-0001-minimal-decision.md) | `deprecated` | 2026-12-27 |",
    );
    expect(index).toContain(
      "| [ADR-0002](decisions/ADR-0002-rejected-decision.md) | `rejected` | 2026-12-27 |",
    );
    assertOk(runSpec(root, ["--check"]), "rejected/deprecated --check");
  });

  it("新 ADR 声明 supersedes 但旧 ADR 未改状态/未回列时失败", () => {
    const root = createRepo();
    const newAdr = "spec/decisions/ADR-0002-second-decision.md";
    writeFixture(
      root,
      newAdr,
      recordOf("adr", {
        id: "ADR-0002",
        title: "第二决定",
        status: "accepted",
        related: "[]",
        supersedes: "[ADR-0001]",
        supersededBy: "[]",
      }),
    );

    expectRejected(root, "supersedes 未双向落地", [
      newAdr,
      "supersedes",
      "ADR-0001",
      "status",
      "superseded",
      "supersededBy",
    ]);
  });

  it("旧 ADR 标记 superseded 并指向新 ADR，但新 ADR 未回列 supersedes 时失败", () => {
    const root = createRepo();
    writeFixture(
      root,
      PATHS.adr,
      recordOf("adr", {
        status: "superseded",
        related: "[SPEC-0001, VER-0001, ADR-0002]",
        supersedes: "[]",
        supersededBy: "[ADR-0002]",
      }),
    );
    writeFixture(
      root,
      "spec/decisions/ADR-0002-second-decision.md",
      recordOf("adr", {
        id: "ADR-0002",
        title: "第二决定",
        status: "accepted",
        related: "[ADR-0001]",
        supersedes: "[]",
        supersededBy: "[]",
      }),
    );

    expectRejected(root, "supersededBy 缺少对应 supersedes", [
      PATHS.adr,
      "ADR-0002",
      "supersedes",
    ]);
  });

  it("status 为 superseded 时必须至少有一个 supersededBy 继任者", () => {
    const root = createRepo();
    writeFixture(
      root,
      PATHS.adr,
      recordOf("adr", {
        status: "superseded",
        supersedes: "[]",
        supersededBy: "[]",
      }),
    );

    expectRejected(root, "superseded 缺继任者", [PATHS.adr, "superseded", "supersededBy"]);
  });

  it("未标 superseded 却填写 supersededBy 时失败", () => {
    const root = createRepo();
    writeFixture(
      root,
      PATHS.adr,
      recordOf("adr", {
        status: "accepted",
        related: "[SPEC-0001, VER-0001, ADR-0002]",
        supersedes: "[]",
        supersededBy: "[ADR-0002]",
      }),
    );
    writeFixture(
      root,
      "spec/decisions/ADR-0002-proposed-decision.md",
      recordOf("adr", {
        id: "ADR-0002",
        title: "待定提案",
        status: "proposed",
        related: "[ADR-0001]",
        supersedes: "[ADR-0001]",
        supersededBy: "[]",
      }),
    );

    expectRejected(root, "未 superseded 却声明 supersededBy", [
      PATHS.adr,
      "supersededBy",
      "accepted",
    ]);
  });

  it("proposed 或 rejected 的新 ADR 不能实际取代旧 ADR", () => {
    for (const status of ["proposed", "rejected"] as const) {
      const root = createRepo();
      writeFixture(
        root,
        PATHS.adr,
        recordOf("adr", {
          status: "superseded",
          related: "[SPEC-0001, VER-0001, ADR-0002]",
          supersedes: "[]",
          supersededBy: "[ADR-0002]",
        }),
      );
      writeFixture(
        root,
        "spec/decisions/ADR-0002-second-decision.md",
        recordOf("adr", {
          id: "ADR-0002",
          title: "第二决定",
          status,
          related: "[ADR-0001]",
          supersedes: "[ADR-0001]",
          supersededBy: "[]",
        }),
      );

      expectRejected(root, `${status} 后继不得实际取代旧 ADR`, [
        PATHS.adr,
        "ADR-0002",
        "cannot replace",
        `"${status}"`,
      ]);
    }
  });

  it("只有 ADR 可以声明 supersedes / supersededBy", () => {
    const cases: Array<{ file: string; kind: Kind; overrides: FieldMap; field: string }> = [
      {
        file: "spec/specs/SPEC-0002-extra-supersedes.md",
        kind: "spec",
        overrides: {
          id: "SPEC-0002",
          title: "越权规格",
          related: "[]",
          supersedes: "[ADR-0001]",
        },
        field: "supersedes",
      },
      {
        file: "spec/issues/ideas/IDEA-0002-extra-superseded-by.md",
        kind: "idea",
        overrides: {
          id: "IDEA-0002",
          title: "越权想法",
          related: "[]",
          supersededBy: "[ADR-0001]",
        },
        field: "supersededBy",
      },
    ];
    for (const { file, kind, overrides, field } of cases) {
      const root = createRepo();
      writeFixture(root, file, recordOf(kind, overrides));
      expectRejected(root, `${kind} 声明 ${field}`, [
        file,
        "only ADR records may declare",
        field,
      ]);
    }
  });

  it("supersedes / supersededBy 只能包含 ADR ID", () => {
    const root = createRepo();
    const file = "spec/decisions/ADR-0002-second-decision.md";
    writeFixture(
      root,
      file,
      recordOf("adr", {
        id: "ADR-0002",
        title: "第二决定",
        status: "accepted",
        related: "[]",
        supersedes: "[SPEC-0001]",
        supersededBy: "[]",
      }),
    );

    expectRejected(root, "取代字段引用非 ADR", [
      file,
      "supersedes",
      "SPEC-0001",
      "only contain ADR IDs",
    ]);
  });

  it("supersedes / supersededBy 指向不存在的 ADR 时失败", () => {
    const cases: Array<{ label: string; file: string; setup: () => FixtureFiles }> = [
      {
        label: "supersedes 悬空",
        file: "spec/decisions/ADR-0002-second-decision.md",
        setup: () => ({
          "spec/decisions/ADR-0002-second-decision.md": recordOf("adr", {
            id: "ADR-0002",
            title: "第二决定",
            status: "accepted",
            related: "[]",
            supersedes: "[ADR-0099]",
            supersededBy: "[]",
          }),
        }),
      },
      {
        label: "supersededBy 悬空",
        file: PATHS.adr,
        setup: () => ({
          [PATHS.adr]: recordOf("adr", {
            status: "superseded",
            related: "[SPEC-0001, VER-0001]",
            supersedes: "[]",
            supersededBy: "[ADR-0099]",
          }),
        }),
      },
    ];
    for (const { label, file, setup } of cases) {
      const root = createRepo();
      for (const [relative, content] of Object.entries(setup())) {
        writeFixture(root, relative, content);
      }
      expectRejected(root, label, [file, "ADR-0099", "missing ADR"]);
    }
  });

  it("ADR 的 supersedes / supersededBy 也不能自引或重复", () => {
    const cases: Array<{
      label: string;
      extra: FixtureFiles;
      target: string;
      field: string;
      pattern: string;
    }> = [
      {
        label: "supersedes 自引",
        extra: {
          "spec/decisions/ADR-0002-second-decision.md": recordOf("adr", {
            id: "ADR-0002",
            title: "第二决定",
            status: "accepted",
            related: "[]",
            supersedes: "[ADR-0002]",
            supersededBy: "[]",
          }),
        },
        target: "spec/decisions/ADR-0002-second-decision.md",
        field: "supersedes",
        pattern: "itself",
      },
      {
        label: "supersedes 重复",
        extra: {
          [PATHS.adr]: recordOf("adr", {
            status: "superseded",
            related: "[SPEC-0001, VER-0001, ADR-0002]",
            supersedes: "[]",
            supersededBy: "[ADR-0002]",
          }),
          "spec/decisions/ADR-0002-second-decision.md": recordOf("adr", {
            id: "ADR-0002",
            title: "第二决定",
            status: "accepted",
            related: "[ADR-0001]",
            supersedes: "[ADR-0001, ADR-0001]",
            supersededBy: "[]",
          }),
        },
        target: "spec/decisions/ADR-0002-second-decision.md",
        field: "supersedes",
        pattern: "duplicate",
      },
      {
        label: "supersededBy 自引",
        extra: {
          "spec/decisions/ADR-0002-second-decision.md": recordOf("adr", {
            id: "ADR-0002",
            title: "第二决定",
            status: "superseded",
            related: "[]",
            supersedes: "[]",
            supersededBy: "[ADR-0002]",
          }),
        },
        target: "spec/decisions/ADR-0002-second-decision.md",
        field: "supersededBy",
        pattern: "itself",
      },
    ];
    for (const { label, extra, target, field, pattern } of cases) {
      const root = createRepo(extra);
      expectRejected(root, label, [target, field, pattern]);
    }
  });

  it("ADR 取代链成环时失败（A ↔ B 互相 supersededBy）", () => {
    const root = createRepo();
    writeFixture(
      root,
      PATHS.adr,
      recordOf("adr", {
        status: "superseded",
        related: "[SPEC-0001, VER-0001, ADR-0002]",
        supersedes: "[ADR-0002]",
        supersededBy: "[ADR-0002]",
      }),
    );
    writeFixture(
      root,
      "spec/decisions/ADR-0002-second-decision.md",
      recordOf("adr", {
        id: "ADR-0002",
        title: "第二决定",
        status: "superseded",
        related: "[ADR-0001]",
        supersedes: "[ADR-0001]",
        supersededBy: "[ADR-0001]",
      }),
    );

    expectRejected(root, "ADR 取代环", [
      PATHS.adr,
      "cycle",
      "ADR-0001",
    ]);
  });

  it("非首后继分支上的隐藏 ADR 环也能被检出且不写索引", () => {
    const root = createReadyRepo();
    writeFixture(
      root,
      PATHS.adr,
      recordOf("adr", {
        status: "superseded",
        related: "[SPEC-0001, VER-0001]",
        supersedes: "[ADR-0003]",
        supersededBy: "[ADR-0002, ADR-0003]",
      }),
    );
    writeFixture(
      root,
      "spec/decisions/ADR-0002-terminal.md",
      recordOf("adr", {
        id: "ADR-0002",
        title: "终端后继",
        status: "accepted",
        related: "[]",
        supersedes: "[ADR-0001, ADR-0003]",
      }),
    );
    writeFixture(
      root,
      "spec/decisions/ADR-0003-branch-cycle.md",
      recordOf("adr", {
        id: "ADR-0003",
        title: "分支环后继",
        status: "superseded",
        related: "[]",
        supersedes: "[ADR-0001]",
        supersededBy: "[ADR-0002, ADR-0001]",
      }),
    );

    expectRejected(root, "非首后继 ADR 取代环", ["ADR supersession cycle"]);
  });

  it("坏文件名或文件名与 ID 不一致的记录不能满足其他记录的 related 引用", () => {
    const root = createReadyRepo();
    writeFixture(
      root,
      PATHS.spec,
      recordOf("spec", { related: "[SPEC-0002, ADR-0001, VER-0001]" }),
    );
    writeFixture(
      root,
      "spec/specs/SPEC-0002-Bad_slug.md",
      recordOf("spec", { id: "SPEC-0002", title: "坏文件名规格", related: "[]" }),
    );

    expectRejected(root, "坏文件名不进引用表", [
      "spec/specs/SPEC-0002-Bad_slug.md",
      'related references unknown record "SPEC-0002"',
    ]);
  });
});

// ---------------------------------------------------------------------------
// 本地 Markdown 链接
// ---------------------------------------------------------------------------

describe("本地 Markdown 链接校验", () => {
  it("代码块、行内代码、外部与锚点链接不误报，真实坏链接仍被捕获", () => {
    const root = createReadyRepo();
    editFixture(root, PATHS.readme, (text) =>
      [
        text,
        "",
        "行内代码忽略：`[缺失](missing-inline.md)` 与 ``[缺失](missing-double-backtick.md)``。",
        "",
        "```md",
        "[缺失](missing-fenced.md)",
        "```",
        "",
        "~~~text",
        "[缺失](missing-tilde-fenced.md)",
        "~~~",
        "",
        "外部链接忽略：[站点](https://example.com/missing)、[锚点](#local-anchor)、[协议相对](//example.com/missing)、[邮件](mailto:someone@example.com)。",
        "",
      ].join("\n"),
    );

    const clean = runSpec(root, ["--check"]);
    assertOk(clean, "代码/外链不应触发链接错误");
    expect(clean.stdout).toContain("spec check passed");

    editFixture(root, PATHS.readme, (text) => `${text}\n真实坏链接：[缺失](missing-real-target.md)\n`);
    expectRejected(root, "代码忽略后仍能抓到真实坏链接", [
      PATHS.readme,
      "missing-real-target.md",
    ]);
  });

  it("所有被扫描的文档（spec README、记录正文、模板、架构蓝图、根入口）都校验本地链接", () => {
    const cases: Array<{ name: string; file: string; link: string; target: string }> = [
      {
        name: "spec/README.md",
        file: PATHS.readme,
        link: "\n[缺失](missing-readme-target.md)\n",
        target: "missing-readme-target.md",
      },
      {
        name: "记录正文",
        file: PATHS.spec,
        link: "\n[缺失](../decisions/ADR-0099-missing.md)\n",
        target: "../decisions/ADR-0099-missing.md",
      },
      {
        name: "模板 spec/_templates/SPEC.md",
        file: PATHS.template,
        link: "\n[缺失](../architecture/missing-overview.md)\n",
        target: "../architecture/missing-overview.md",
      },
      {
        name: "架构蓝图 spec/architecture/overview.md",
        file: PATHS.overview,
        link: "\n[缺失](../specs/SPEC-0099-missing.md)\n",
        target: "../specs/SPEC-0099-missing.md",
      },
      {
        name: "AGENTS.md",
        file: PATHS.agents,
        link: "\n[缺失](spec/missing-agents-target.md)\n",
        target: "spec/missing-agents-target.md",
      },
      {
        name: "根 README.md",
        file: PATHS.rootReadme,
        link: "\n[缺失](spec/missing-root-readme-target.md)\n",
        target: "spec/missing-root-readme-target.md",
      },
    ];
    for (const { name, file, link, target } of cases) {
      const root = createReadyRepo();
      editFixture(root, file, (text) => text + link);
      expectRejected(root, `缺目标链接：${name}`, [file, target]);
    }
  });

  it("带标题、图片与尖括号形式的本地链接同样校验目标", () => {
    const root = createReadyRepo();
    editFixture(root, PATHS.readme, (text) =>
      [
        text,
        "",
        '带标题：[缺失](missing-title.md "标题")',
        "图片：![缺失图片](missing-image.png)",
        "尖括号：[缺失](<missing-angle-bracket.md>)",
        "",
      ].join("\n"),
    );

    expectRejected(root, "多种 Markdown 链接形式", [
      PATHS.readme,
      "missing-title.md",
      "missing-image.png",
      "missing-angle-bracket.md",
    ]);
  });
});
