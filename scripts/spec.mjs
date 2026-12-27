#!/usr/bin/env node
/**
 * PocketAgent spec-anchored governance checks and deterministic index writer.
 *
 * Zero third-party dependencies. The YAML-like front matter is deliberately
 * limited to the repository's controlled scalar and inline-array format.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");

const TYPE_ORDER = ["adr", "idea", "bug", "test"];

const TYPES = {
  idea: {
    prefix: "IDEA",
    label: "想法与探索",
    statuses: ["open", "parked", "promoted", "rejected"],
    requiredSections: [
      "背景与问题",
      "约束与已知事实",
      "备选方向与推演",
      "结论与下一步",
    ],
  },
  adr: {
    prefix: "ADR",
    label: "架构决策",
    statuses: ["proposed", "accepted", "rejected", "superseded", "deprecated"],
    requiredSections: [
      "背景与问题",
      "决策",
      "备选方案与淘汰原因",
      "后果",
      "验证与回访",
    ],
  },
  bug: {
    prefix: "BUG",
    label: "缺陷与修复",
    statuses: ["open", "investigating", "fixing", "verifying", "closed", "wontfix"],
    requiredSections: [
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
    label: "验证与证据",
    statuses: ["planned", "passed", "failed", "blocked"],
    requiredSections: [
      "目标与范围",
      "验收标准",
      "测试计划",
      "实测记录",
      "结论与遗留",
    ],
  },
};

const PREFIX_TO_TYPE = {
  IDEA: "idea",
  ADR: "adr",
  BUG: "bug",
  TEST: "test",
};

const COMMON_REQUIRED_FIELDS = [
  "id",
  "type",
  "title",
  "status",
  "created",
  "updated",
  "related",
];
const ADR_FIELDS = ["supersedes", "superseded_by"];
const ADR_REQUIRED_FIELDS = [...COMMON_REQUIRED_FIELDS, ...ADR_FIELDS];
const KNOWN_FIELDS = new Set(ADR_REQUIRED_FIELDS);
const ARRAY_FIELDS = new Set(["related", "supersedes"]);

const ID_PATTERN = /^(IDEA|ADR|BUG|TEST)-(\d{4})$/;
const ADR_ID_PATTERN = /^ADR-\d{4}$/;
const RECORD_FILENAME_PATTERN =
  /^((?:IDEA|ADR|BUG|TEST)-\d{4})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const REQUIRED_FILES = [
  "spec/README.md",
  "spec/architecture/BLUEPRINT.md",
  "spec/templates/idea.md",
  "spec/templates/adr.md",
  "spec/templates/bug.md",
  "spec/templates/test.md",
];

const INDEX_RELATIVE_PATH = "spec/INDEX.md";

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function emptyCounts() {
  return { adr: 0, idea: 0, bug: 0, test: 0 };
}

function countRecords(records) {
  const counts = emptyCounts();
  for (const record of records) {
    if (record.type && Object.prototype.hasOwnProperty.call(counts, record.type)) {
      counts[record.type] += 1;
    }
  }
  return counts;
}

function formatCounts(counts) {
  return TYPE_ORDER.map((type) => `${TYPES[type].prefix} ${counts[type]}`).join(", ");
}

function isValidCalendarDate(value) {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
  );
}

function parseInlineList(raw) {
  const text = raw.trim();
  if (!text.startsWith("[") || !text.endsWith("]")) {
    return { error: "必须是行内数组（如 [] 或 [ADR-0001]）" };
  }
  const inner = text.slice(1, -1).trim();
  if (inner === "") return { value: [] };
  const items = inner.split(",").map((part) => part.trim());
  for (const item of items) {
    if (item === "") {
      return { error: "行内数组不能包含空元素或尾逗号" };
    }
    if (/[\[\]{}"']/.test(item)) {
      return { error: "行内数组元素只能是裸 ID，不能嵌套数组或使用引号" };
    }
  }
  return { value: items };
}

function parseScalar(raw) {
  const text = raw.trim();
  if (text === "") return { error: "值不能为空" };

  if (text.startsWith('"')) {
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      return { error: "双引号字符串语法无效（需要完整的 JSON 转义）" };
    }
    if (typeof value !== "string") return { error: "必须是字符串" };
    return { kind: "string", value };
  }

  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'")) {
      return { error: "单引号字符串未闭合" };
    }
    let value = "";
    for (let index = 1; index < text.length - 1; index += 1) {
      const char = text[index];
      if (char !== "'") {
        value += char;
        continue;
      }
      if (text[index + 1] === "'") {
        value += "'";
        index += 1;
      } else {
        return { error: "单引号字符串中出现未转义的单引号（可用 '' 表示一个单引号）" };
      }
    }
    return { kind: "string", value };
  }

  if (text === "null") return { kind: "null", value: null };

  if (/^[\[\]{}]/.test(text)) {
    return { error: "必须是标量值，不能写成数组或对象" };
  }
  if (/^(?:-\s|\?\s|:\s)/.test(text)) {
    return { error: "纯文本标量不能以 YAML 指示符开头；如有需要请使用引号" };
  }

  return { kind: "string", value: text };
}

/**
 * Replace characters with spaces while preserving newlines and offsets.
 */
function blankPreservingNewlines(value) {
  return value.replace(/[^\n]/g, " ");
}

/**
 * Remove fenced code blocks (including their fence lines) for structural scans.
 */
function stripFencedCode(text) {
  const lines = text.split("\n");
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (
        marker &&
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length &&
        marker[2].trim() === ""
      ) {
        fence = null;
      }
      lines[index] = "";
      continue;
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length };
      lines[index] = "";
    }
  }
  return lines.join("\n");
}

function stripHtmlComments(text) {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) =>
    blankPreservingNewlines(comment),
  );
}

function stripInlineCode(text) {
  let output = "";
  let index = 0;
  while (index < text.length) {
    if (text[index] !== "`") {
      output += text[index];
      index += 1;
      continue;
    }
    let runEnd = index;
    while (text[runEnd] === "`") runEnd += 1;
    const runLength = runEnd - index;
    let cursor = runEnd;
    let closing = -1;
    while (cursor < text.length) {
      if (text[cursor] !== "`") {
        cursor += 1;
        continue;
      }
      let candidateEnd = cursor;
      while (text[candidateEnd] === "`") candidateEnd += 1;
      if (candidateEnd - cursor === runLength) {
        closing = candidateEnd;
        break;
      }
      cursor = candidateEnd;
    }
    if (closing === -1) {
      output += text.slice(index, runEnd);
      index = runEnd;
      continue;
    }
    output += blankPreservingNewlines(text.slice(index, closing));
    index = closing;
  }
  return output;
}

/**
 * Parse one record file. Returns messages without the file prefix so callers
 * can attach the repository-relative path.
 */
function parseRecordFile(absPath, relativePath, relativeToIssues) {
  const errors = [];
  let rawText;
  try {
    rawText = fs.readFileSync(absPath, "utf8");
  } catch (error) {
    return { record: null, body: null, errors: [`无法读取记录：${error.message}`] };
  }

  const text = rawText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  if (lines[0] !== "---") {
    return { record: null, body: null, errors: ["缺少受控 front matter（首行必须是 ---）"] };
  }

  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex === -1) {
    return { record: null, body: null, errors: ["front matter 未闭合（缺少结束 ---）"] };
  }

  const fields = Object.create(null);
  const seen = new Set();

  for (let index = 1; index < closingIndex; index += 1) {
    const line = lines[index];
    const match = /^([a-z_]+):[ \t]+(.*)$/.exec(line);
    if (!match) {
      errors.push(`front matter 第 ${index + 1} 行不是受控的 "key: value"`);
      continue;
    }
    const key = match[1];
    const rawValue = match[2].trim();
    if (!KNOWN_FIELDS.has(key)) {
      errors.push(`front matter 未知字段 ${key}`);
      continue;
    }
    if (seen.has(key)) {
      errors.push(`front matter 字段 ${key} 重复出现`);
      continue;
    }
    seen.add(key);
    if (rawValue === "") {
      errors.push(`字段 ${key} 缺少值`);
      continue;
    }

    if (ARRAY_FIELDS.has(key)) {
      const parsed = parseInlineList(rawValue);
      if (parsed.error) {
        errors.push(`字段 ${key} ${parsed.error}`);
      } else {
        fields[key] = { kind: "array", value: parsed.value };
      }
    } else {
      const parsed = parseScalar(rawValue);
      if (parsed.error) {
        errors.push(`字段 ${key} ${parsed.error}`);
      } else {
        fields[key] = { kind: parsed.kind, value: parsed.value };
      }
    }
  }

  const declaredType =
    fields.type && fields.type.kind === "string" ? fields.type.value : undefined;
  const isDeclaredAdr = declaredType === "adr";

  for (const key of COMMON_REQUIRED_FIELDS) {
    if (!seen.has(key)) errors.push(`缺少必填字段 ${key}`);
  }
  if (isDeclaredAdr) {
    for (const key of ADR_FIELDS) {
      if (!seen.has(key)) errors.push(`ADR 缺少必填字段 ${key}`);
    }
  } else {
    for (const key of ADR_FIELDS) {
      if (seen.has(key)) {
        errors.push(`字段 ${key} 仅适用于 ADR，当前记录不得声明`);
      }
    }
  }

  const readString = (key) => {
    const field = fields[key];
    if (!field) return undefined;
    if (field.kind !== "string") {
      errors.push(`字段 ${key} 必须是字符串`);
      return undefined;
    }
    return field.value;
  };

  let typeValid = false;
  const typeValue = readString("type");
  if (typeValue !== undefined) {
    if (Object.prototype.hasOwnProperty.call(TYPES, typeValue)) {
      typeValid = true;
    } else {
      errors.push("字段 type 必须是 idea、adr、bug、test 之一");
    }
  }

  let id;
  const idValue = readString("id");
  if (idValue !== undefined) {
    const match = ID_PATTERN.exec(idValue);
    if (!match) {
      errors.push("字段 id 必须为 IDEA、ADR、BUG 或 TEST 加四位数字（如 ADR-0001）");
    } else {
      id = idValue;
      if (typeValid && PREFIX_TO_TYPE[match[1]] !== typeValue) {
        errors.push(`字段 id 前缀 ${match[1]} 与 type ${typeValue} 不一致`);
      }
    }
  }

  let title;
  const titleValue = readString("title");
  if (titleValue !== undefined) {
    if (titleValue.trim() === "") {
      errors.push("字段 title 不能为空");
    } else if (/[\u0000-\u001f\u007f]/.test(titleValue)) {
      errors.push("字段 title 不能包含控制字符或换行");
    } else {
      title = titleValue;
    }
  }

  let status;
  const statusValue = readString("status");
  if (statusValue !== undefined && typeValid) {
    if (TYPES[typeValue].statuses.includes(statusValue)) {
      status = statusValue;
    } else {
      errors.push(
        `字段 status 不是 ${typeValue} 的合法状态（可用：${TYPES[typeValue].statuses.join("、")}）`,
      );
    }
  }

  let created;
  const createdValue = readString("created");
  if (createdValue !== undefined) {
    if (isValidCalendarDate(createdValue)) {
      created = createdValue;
    } else {
      errors.push("字段 created 必须是真实存在的 YYYY-MM-DD 日期");
    }
  }

  let updated;
  const updatedValue = readString("updated");
  if (updatedValue !== undefined) {
    if (isValidCalendarDate(updatedValue)) {
      updated = updatedValue;
    } else {
      errors.push("字段 updated 必须是真实存在的 YYYY-MM-DD 日期");
    }
  }
  if (created !== undefined && updated !== undefined && updated < created) {
    errors.push("字段 updated 不能早于 created");
  }

  let related;
  if (fields.related && fields.related.kind === "array") {
    related = [];
    const itemsSeen = new Set();
    for (const item of fields.related.value) {
      if (!ID_PATTERN.test(item)) {
        errors.push(`字段 related 含无效记录 ID ${JSON.stringify(item)}`);
        continue;
      }
      if (itemsSeen.has(item)) {
        errors.push(`字段 related 存在重复关联 ${item}`);
        continue;
      }
      itemsSeen.add(item);
      if (id !== undefined && item === id) {
        errors.push(`字段 related 不能自关联 ${id}`);
        continue;
      }
      related.push(item);
    }
  }

  let supersedes;
  let supersededBy;
  if (isDeclaredAdr) {
    if (fields.supersedes && fields.supersedes.kind === "array") {
      supersedes = [];
      const itemsSeen = new Set();
      for (const item of fields.supersedes.value) {
        if (!ID_PATTERN.test(item)) {
          errors.push(`字段 supersedes 含无效记录 ID ${JSON.stringify(item)}`);
          continue;
        }
        if (itemsSeen.has(item)) {
          errors.push(`字段 supersedes 存在重复关联 ${item}`);
          continue;
        }
        itemsSeen.add(item);
        if (id !== undefined && item === id) {
          errors.push(`字段 supersedes 不能自关联 ${id}`);
          continue;
        }
        supersedes.push(item);
      }
    }

    const successor = fields.superseded_by;
    if (successor) {
      if (successor.kind === "null") {
        supersededBy = null;
      } else if (successor.kind === "string") {
        if (!ADR_ID_PATTERN.test(successor.value)) {
          errors.push("字段 superseded_by 必须为 null 或 ADR-NNNN");
        } else if (id !== undefined && successor.value === id) {
          errors.push(`字段 superseded_by 不能指向自身 ${id}`);
        } else {
          supersededBy = successor.value;
        }
      } else {
        errors.push("字段 superseded_by 必须为 null 或 ADR-NNNN");
      }
    }
  }

  const record = {
    file: relativePath,
    id,
    type: typeValid ? typeValue : undefined,
    title,
    status,
    created,
    updated,
    related,
    supersedes,
    superseded_by: supersededBy,
  };

  // Path, directory, type, ID, and filename must all describe the same record.
  const segments = relativeToIssues.split("/");
  const filename = segments[segments.length - 1];
  const directory = segments.length === 2 ? segments[0] : undefined;

  if (segments.length !== 2) {
    errors.push(
      "记录必须直接位于 spec/issues/<idea|adr|bug|test>/ 下，文件名以 .md 结尾",
    );
  }
  if (directory !== undefined) {
    if (!Object.prototype.hasOwnProperty.call(TYPES, directory)) {
      errors.push(`记录目录 ${directory}/ 无效，只能是 idea、adr、bug 或 test`);
    } else if (typeValid && directory !== typeValue) {
      errors.push(`记录目录 ${directory}/ 与字段 type ${typeValue} 不一致`);
    }
  }

  const filenameMatch = RECORD_FILENAME_PATTERN.exec(filename);
  if (!filenameMatch) {
    errors.push(
      "文件名必须为 <ID>-<kebab-slug>.md，slug 仅使用小写英文字母、数字与单个连字符",
    );
  } else {
    const filenameId = filenameMatch[1];
    if (id !== undefined && filenameId !== id) {
      errors.push(`文件名 ID ${filenameId} 与字段 id ${id} 不一致`);
    }
    if (typeValid) {
      const expectedPrefix = `${TYPES[typeValue].prefix}-`;
      if (!filenameId.startsWith(expectedPrefix)) {
        errors.push(`文件名 ID ${filenameId} 与字段 type ${typeValue} 不一致`);
      }
    }
  }

  return { record, body: lines.slice(closingIndex + 1).join("\n"), errors };
}

function listMarkdownFiles(directory) {
  const files = [];
  const entries = fs
    .readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listMarkdownFiles(absolute));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(absolute);
    }
  }
  return files;
}

function parseHeadings(body) {
  // Comments cannot create headings; blanking them preserves line positions.
  const lines = stripHtmlComments(body).split("\n");
  const headings = [];
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (
        marker &&
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length &&
        marker[2].trim() === ""
      ) {
        fence = null;
      }
      continue;
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length };
      continue;
    }
    const heading = /^(#{1,2})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (!heading) continue;
    const level = heading[1].length;
    const text = (heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, "").trim();
    headings.push({ level, text, line: index });
  }
  return { lines, headings };
}

/**
 * A required section needs substantive content, not only whitespace, comments
 * (already blanked), deeper headings, or empty fenced code markers.
 */
function hasMeaningfulSectionContent(lines) {
  let fence = null;
  for (const line of lines) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence !== null) {
      if (
        marker &&
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length &&
        marker[2].trim() === ""
      ) {
        fence = null;
      } else if (line.trim() !== "") {
        return true;
      }
      continue;
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length };
      continue;
    }
    if (/^ {0,3}#{3,6}(?:[ \t]|$)/.test(line)) continue;
    if (line.trim() !== "") return true;
  }
  return false;
}

function validateBody(record, body, errors) {
  const { lines, headings } = parseHeadings(body);
  const h1Headings = headings.filter((heading) => heading.level === 1);

  if (h1Headings.length !== 1) {
    errors.push(`正文必须恰有一个 H1 标题（实际发现 ${h1Headings.length} 个）`);
  } else {
    const h1 = h1Headings[0].text;
    if (record.id !== undefined) {
      const prefix = `${record.id}:`;
      if (!h1.startsWith(prefix) || h1.slice(prefix.length).trim() === "") {
        errors.push(`H1 标题必须以 "# ${record.id}:" 开头并写明主题`);
      }
    } else if (!/^(IDEA|ADR|BUG|TEST)-\d{4}:\s*\S/.test(h1)) {
      errors.push('H1 标题必须以 "# <ID>:" 开头并写明主题');
    }
  }

  const required = record.type ? TYPES[record.type].requiredSections : [];
  for (const section of required) {
    const matches = headings.filter(
      (heading) => heading.level === 2 && heading.text === section,
    );
    if (matches.length === 0) {
      errors.push(`缺少必需章节 "## ${section}"`);
      continue;
    }
    if (matches.length > 1) {
      errors.push(`必需章节 "## ${section}" 重复出现 ${matches.length} 次`);
      continue;
    }
    const heading = matches[0];
    const nextBoundary = headings.find(
      (candidate) => candidate.line > heading.line && candidate.level <= 2,
    );
    const endLine = nextBoundary ? nextBoundary.line : lines.length;
    const contentLines = lines.slice(heading.line + 1, endLine);
    if (!hasMeaningfulSectionContent(contentLines)) {
      errors.push(`必需章节 "## ${section}" 内容为空（注释与空白不算内容）`);
    }
  }
}

function normalizeLinkTarget(raw) {
  let target = raw.trim();
  if (target.startsWith("<")) {
    const end = target.indexOf(">");
    if (end !== -1) return target.slice(1, end);
  }
  const titled = /^(\S+)\s+(?:"[^"]*"|'[^']*'|\([^)]*\))$/.exec(target);
  if (titled) target = titled[1];
  return target;
}

function validateLocalLinks(absPath, relativePath, rootAbs, allowedMissingPaths = null) {
  const errors = [];
  let text;
  try {
    text = fs
      .readFileSync(absPath, "utf8")
      .replace(/^\uFEFF/, "")
      .replace(/\r\n?/g, "\n");
  } catch (error) {
    return [`无法读取文件以校验本地链接：${error.message}`];
  }

  const visible = stripInlineCode(stripHtmlComments(stripFencedCode(text)));
  const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
  let match;
  while ((match = linkPattern.exec(visible)) !== null) {
    const rawTarget = match[1].trim();
    const target = normalizeLinkTarget(match[1]);
    if (target === "") continue;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) || target.startsWith("//")) {
      continue;
    }
    if (target.startsWith("#")) continue;

    const suffixIndex = target.search(/[?#]/);
    const rawPath = suffixIndex === -1 ? target : target.slice(0, suffixIndex);
    if (rawPath === "") continue;

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      errors.push(`本地链接包含无效的百分号编码 "${rawTarget}"`);
      continue;
    }
    if (path.isAbsolute(decodedPath)) {
      errors.push(`本地链接必须使用仓库内相对路径 "${rawTarget}"`);
      continue;
    }

    const resolved = path.resolve(path.dirname(absPath), decodedPath);
    const relative = path.relative(rootAbs, resolved);
    if (
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      errors.push(`本地链接越出仓库边界 "${rawTarget}"`);
      continue;
    }
    if (
      !fs.existsSync(resolved) &&
      !(allowedMissingPaths && allowedMissingPaths.has(resolved))
    ) {
      errors.push(`本地链接目标不存在 "${rawTarget}"`);
    }
  }
  return errors;
}

function requireNonEmptyFile(rootAbs, relativePath, errors) {
  const absPath = path.join(rootAbs, ...relativePath.split("/"));
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    errors.push({ file: relativePath, message: "必需文件缺失" });
    return;
  }
  if (!stat.isFile()) {
    errors.push({ file: relativePath, message: "必需文件不是常规文件" });
    return;
  }
  try {
    if (fs.readFileSync(absPath, "utf8").trim() === "") {
      errors.push({ file: relativePath, message: "必需文件不能为空" });
    }
  } catch (error) {
    errors.push({ file: relativePath, message: `无法读取必需文件：${error.message}` });
  }
}

function indexHref(file) {
  const prefix = "spec/";
  return file.startsWith(prefix) ? file.slice(prefix.length) : file;
}

function escapeTableCell(value) {
  return String(value ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|");
}

/**
 * Pure deterministic renderer. Callers must only pass validated records.
 */
export function renderIndex(records) {
  const counts = countRecords(records);
  const byId = new Map();
  for (const record of records) {
    if (record.id !== undefined) byId.set(record.id, record);
  }

  const lines = [
    "# 工程记录索引",
    "",
    "本文件由 `pnpm spec:index` 生成，请勿手工编辑；使用 `pnpm spec:check` 校验漂移。",
    "",
    "入口：[规格站说明](README.md) · [系统架构蓝图](architecture/BLUEPRINT.md)",
    "",
    `当前记录：${records.length} 条（${TYPE_ORDER.map((type) => `${TYPES[type].prefix} ${counts[type]}`).join(" · ")}）。`,
    "",
  ];

  for (const type of TYPE_ORDER) {
    const group = records
      .filter((record) => record.type === type)
      .slice()
      .sort((left, right) =>
        left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
      );
    lines.push(`### ${TYPES[type].prefix} — ${TYPES[type].label} (${group.length})`, "");
    if (group.length === 0) {
      lines.push(`暂无记录；新增时复制 \`templates/${type}.md\`。`, "");
      continue;
    }
    lines.push(
      "| ID | 状态 | 标题 | 更新 | 关联 |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const record of group) {
      const relatedCell =
        Array.isArray(record.related) && record.related.length > 0
          ? record.related
              .slice()
              .sort((left, right) =>
                left < right ? -1 : left > right ? 1 : 0,
              )
              .map((relatedId) => {
                const target = byId.get(relatedId);
                return target
                  ? `[${relatedId}](${indexHref(target.file)})`
                  : relatedId;
              })
              .join(", ")
          : "—";
      lines.push(
        `| [${record.id}](${indexHref(record.file)}) | ${escapeTableCell(record.status)} | ${escapeTableCell(record.title)} | ${escapeTableCell(record.updated)} | ${relatedCell} |`,
      );
    }
    lines.push("");
  }

  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

/**
 * Validate the whole specification. Read-only; never writes INDEX.md.
 */
export function validateSpec(root = DEFAULT_ROOT, options = {}) {
  const requireIndex = options.requireIndex !== false;
  const errors = [];
  let rootAbs;
  let rootStat;
  try {
    rootAbs = path.resolve(root);
    rootStat = fs.statSync(rootAbs);
  } catch {
    return {
      root: typeof rootAbs === "string" ? rootAbs : String(root),
      records: [],
      counts: emptyCounts(),
      errors: [{ file: ".", message: "校验根目录不存在或无法访问" }],
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      root: rootAbs,
      records: [],
      counts: emptyCounts(),
      errors: [{ file: ".", message: "校验根路径必须是目录" }],
    };
  }

  for (const required of REQUIRED_FILES) {
    requireNonEmptyFile(rootAbs, required, errors);
  }

  const specAbs = path.join(rootAbs, "spec");
  const issuesAbs = path.join(specAbs, "issues");
  const records = [];

  if (fs.existsSync(issuesAbs)) {
    let issuesStat;
    try {
      issuesStat = fs.statSync(issuesAbs);
    } catch (error) {
      issuesStat = null;
      errors.push({ file: "spec/issues", message: `无法访问记录目录：${error.message}` });
    }
    if (issuesStat && !issuesStat.isDirectory()) {
      errors.push({ file: "spec/issues", message: "记录目录必须是目录" });
    } else if (issuesStat) {
      let markdownFiles = [];
      try {
        markdownFiles = listMarkdownFiles(issuesAbs);
      } catch (error) {
        errors.push({ file: "spec/issues", message: `无法枚举记录：${error.message}` });
      }
      for (const absPath of markdownFiles) {
        const relativePath = toPosix(path.relative(rootAbs, absPath));
        const relativeToIssues = toPosix(path.relative(issuesAbs, absPath));
        const { record, body, errors: fileErrors } = parseRecordFile(
          absPath,
          relativePath,
          relativeToIssues,
        );
        for (const message of fileErrors) {
          errors.push({ file: relativePath, message });
        }
        if (!record) continue;
        records.push(record);

        const bodyErrors = [];
        validateBody(record, body, bodyErrors);
        for (const message of bodyErrors) {
          errors.push({ file: relativePath, message });
        }
      }
    }
  }

  // Cross-record identity and relationship checks.
  const byId = new Map();
  for (const record of records) {
    if (record.id === undefined) continue;
    const existing = byId.get(record.id);
    if (existing) {
      errors.push({
        file: record.file,
        message: `记录 ID ${record.id} 重复（首次出现在 ${existing.file}）`,
      });
    } else {
      byId.set(record.id, record);
    }
  }

  for (const record of records) {
    if (record.id === undefined || !Array.isArray(record.related)) continue;
    for (const relatedId of record.related) {
      const target = byId.get(relatedId);
      if (!target) {
        errors.push({
          file: record.file,
          message: `related 指向不存在的记录 ${relatedId}`,
        });
        continue;
      }
      if (!Array.isArray(target.related) || !target.related.includes(record.id)) {
        errors.push({
          file: record.file,
          message: `关联不对称：${relatedId}.related 未包含 ${record.id}`,
        });
      }
    }
  }

  for (const record of records) {
    if (
      record.type === "idea" &&
      record.status === "promoted" &&
      (!Array.isArray(record.related) || record.related.length === 0)
    ) {
      errors.push({
        file: record.file,
        message: "status=promoted 的 IDEA 必须至少关联一条产出记录（related 非空）",
      });
    }
  }

  for (const record of records) {
    if (record.type !== "adr" || record.id === undefined) continue;
    if (Array.isArray(record.supersedes)) {
      if (
        record.supersedes.length > 0 &&
        record.status !== undefined &&
        record.status !== "accepted" &&
        record.status !== "superseded"
      ) {
        errors.push({
          file: record.file,
          message: `supersedes 非空要求当前 ADR 状态为 accepted 或 superseded（实际 ${record.status}）`,
        });
      }
      for (const oldId of record.supersedes) {
        if (!oldId.startsWith("ADR-")) {
          errors.push({
            file: record.file,
            message: `supersedes 只能指向 ADR 记录（${oldId} 不是 ADR）`,
          });
          continue;
        }
        const oldRecord = byId.get(oldId);
        if (!oldRecord) {
          errors.push({
            file: record.file,
            message: `supersedes 指向不存在的 ADR ${oldId}`,
          });
          continue;
        }
        if (oldRecord.type !== "adr") {
          errors.push({
            file: record.file,
            message: `supersedes 只能指向 ADR 记录（${oldId} 的 type 不是 adr）`,
          });
          continue;
        }
        if (oldRecord.status !== "superseded") {
          errors.push({
            file: record.file,
            message: `supersedes 目标 ${oldId} 必须为 superseded（实际 ${oldRecord.status ?? "未知"}）`,
          });
        }
        if (oldRecord.superseded_by !== record.id) {
          errors.push({
            file: record.file,
            message: `替代关系不对称：${oldId}.superseded_by 应为 ${record.id}`,
          });
        }
      }
    }

    if (record.status === "superseded") {
      if (record.superseded_by === null || record.superseded_by === undefined) {
        errors.push({
          file: record.file,
          message: "status=superseded 的 ADR 必须填写 superseded_by 指向继任 ADR",
        });
      }
    }

    if (record.superseded_by !== undefined) {
      if (record.status !== undefined && record.status !== "superseded" && record.superseded_by !== null) {
        errors.push({
          file: record.file,
          message: `只有 status=superseded 的 ADR 可以填写 superseded_by（当前 ${record.status}）`,
        });
      }
      if (record.superseded_by !== null) {
        const successorId = record.superseded_by;
        const successor = byId.get(successorId);
        if (!successor) {
          errors.push({
            file: record.file,
            message: `superseded_by 指向不存在的 ADR ${successorId}`,
          });
        } else if (successor.type !== "adr") {
          errors.push({
            file: record.file,
            message: `superseded_by 只能指向 ADR 记录（${successorId} 的 type 不是 adr）`,
          });
        } else {
          if (successor.status !== "accepted" && successor.status !== "superseded") {
            errors.push({
              file: record.file,
              message: `superseded_by 目标 ${successorId} 必须为 accepted 或 superseded（实际 ${successor.status ?? "未知"}）`,
            });
          }
          if (!Array.isArray(successor.supersedes) || !successor.supersedes.includes(record.id)) {
            errors.push({
              file: record.file,
              message: `替代关系不对称：${successorId}.supersedes 未包含 ${record.id}`,
            });
          }
        }
      }
    }
  }

  // Supersession must form chains, never cycles.
  const visitState = new Map();
  const stack = [];
  const visitAdr = (id) => {
    const record = byId.get(id);
    if (!record || record.type !== "adr") return;
    visitState.set(id, 1);
    stack.push(id);
    for (const oldId of Array.isArray(record.supersedes) ? record.supersedes : []) {
      const oldRecord = byId.get(oldId);
      if (!oldRecord || oldRecord.type !== "adr") continue;
      const state = visitState.get(oldId) ?? 0;
      if (state === 1) {
        const start = stack.indexOf(oldId);
        const cycle = [...stack.slice(start), oldId];
        errors.push({
          file: record.file,
          message: `ADR 替代关系存在环：${cycle.join(" → ")}`,
        });
      } else if (state === 0) {
        visitAdr(oldId);
      }
    }
    stack.pop();
    visitState.set(id, 2);
  };
  for (const id of byId.keys()) {
    if (!visitState.has(id)) visitAdr(id);
  }

  const indexAbs = path.join(rootAbs, "spec", "INDEX.md");
  if (requireIndex) {
    let indexText = null;
    let indexStat = null;
    try {
      indexStat = fs.statSync(indexAbs);
    } catch {
      indexStat = null;
    }
    if (!indexStat || !indexStat.isFile()) {
      errors.push({
        file: INDEX_RELATIVE_PATH,
        message: "索引缺失或不是常规文件，请运行 pnpm spec:index 重新生成",
      });
    } else {
      try {
        indexText = fs.readFileSync(indexAbs, "utf8");
      } catch (error) {
        errors.push({
          file: INDEX_RELATIVE_PATH,
          message: `无法读取索引：${error.message}`,
        });
      }
      if (indexText !== null && indexText !== renderIndex(records)) {
        errors.push({
          file: INDEX_RELATIVE_PATH,
          message: "索引与当前记录不一致（已过期或被手工修改），请运行 pnpm spec:index 重新生成",
        });
      }
    }
  }

  // Local markdown links in the constitution and under spec/, excluding templates.
  const linkSources = [];
  const agentsAbs = path.join(rootAbs, "AGENTS.md");
  if (fs.existsSync(agentsAbs)) {
    if (fs.statSync(agentsAbs).isFile()) {
      linkSources.push({ abs: agentsAbs, rel: "AGENTS.md" });
    } else {
      errors.push({ file: "AGENTS.md", message: "存在但不是常规文件" });
    }
  }
  try {
    for (const absPath of listMarkdownFiles(specAbs)) {
      const relativeToSpec = toPosix(path.relative(specAbs, absPath));
      if (relativeToSpec === "templates" || relativeToSpec.startsWith("templates/")) {
        continue;
      }
      // `index` rebuilds INDEX.md, so an old stale file must not block regeneration.
      if (!requireIndex && relativeToSpec === "INDEX.md") continue;
      linkSources.push({
        abs: absPath,
        rel: toPosix(path.relative(rootAbs, absPath)),
      });
    }
  } catch (error) {
    errors.push({ file: "spec", message: `无法枚举规格文档以校验本地链接：${error.message}` });
  }

  // In index mode the freshly rendered INDEX.md is the one file that does not
  // exist yet on a cold start; docs may legitimately link to it already.
  const allowedMissingPaths = requireIndex ? null : new Set([indexAbs]);
  for (const source of linkSources) {
    for (const message of validateLocalLinks(
      source.abs,
      source.rel,
      rootAbs,
      allowedMissingPaths,
    )) {
      errors.push({ file: source.rel, message });
    }
  }

  return {
    root: rootAbs,
    records,
    counts: countRecords(records),
    errors,
  };
}

/**
 * Validate all inputs first, then write INDEX.md. On any validation error the
 * existing INDEX.md is left untouched.
 */
export function indexSpec(root = DEFAULT_ROOT) {
  const result = validateSpec(root, { requireIndex: false });
  if (result.errors.length > 0) {
    return { ok: false, ...result };
  }
  const output = renderIndex(result.records);
  const indexPath = path.join(result.root, "spec", "INDEX.md");
  try {
    fs.mkdirSync(path.dirname(indexPath), { recursive: true });
    fs.writeFileSync(indexPath, output, { encoding: "utf8" });
  } catch (error) {
    return {
      ok: false,
      ...result,
      errors: [{ file: INDEX_RELATIVE_PATH, message: `写入索引失败：${error.message}` }],
    };
  }
  return { ok: true, ...result, output, indexPath };
}

/**
 * Read-only validation including INDEX.md freshness and exact byte-equivalent
 * LF text.
 */
export function checkSpec(root = DEFAULT_ROOT) {
  const result = validateSpec(root, { requireIndex: true });
  return { ok: result.errors.length === 0, ...result };
}

function parseArguments(argv) {
  if (argv.length === 0) return { error: "缺少子命令" };
  const command = argv[0];
  if (command !== "index" && command !== "check") {
    return { error: `未知子命令 "${command}"` };
  }
  let rootArg = null;
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument !== "--root") {
      return { error: `未知参数 "${argument}"` };
    }
    if (rootArg !== null) return { error: "--root 只能指定一次" };
    if (index + 1 >= argv.length) return { error: "--root 缺少目录参数" };
    rootArg = argv[index + 1];
    index += 1;
  }
  if (rootArg === "") return { error: "--root 不能为空" };
  return {
    command,
    root: rootArg === null ? DEFAULT_ROOT : path.resolve(rootArg),
  };
}

function main(argv) {
  const parsed = parseArguments(argv);
  if (parsed.error) {
    console.error(`spec: ${parsed.error}`);
    console.error("usage: node scripts/spec.mjs <index|check> [--root <dir>]");
    return 2;
  }
  if (parsed.command === "index") {
    const result = indexSpec(parsed.root);
    if (!result.ok) {
      for (const error of result.errors) {
        console.error(`${error.file}: ${error.message}`);
      }
      return 1;
    }
    console.log(
      `spec index written: spec/INDEX.md (${result.records.length} records; ${formatCounts(result.counts)})`,
    );
    return 0;
  }
  const result = checkSpec(parsed.root);
  if (!result.ok) {
    for (const error of result.errors) {
      console.error(`${error.file}: ${error.message}`);
    }
    return 1;
  }
  console.log(
    `spec check passed: ${result.records.length} records (${formatCounts(result.counts)})`,
  );
  return 0;
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`spec: 未预期错误：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
