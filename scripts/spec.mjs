#!/usr/bin/env node
// PocketAgent's spec index. Uses Node built-ins only; no install step.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC_DIR = path.join(ROOT, 'spec');
const INDEX_PATH = path.join(SPEC_DIR, 'INDEX.md');

const KINDS = [
  {
    type: 'spec', prefix: 'SPEC', dir: 'specs', heading: '现行规格',
    statuses: ['draft', 'current', 'superseded', 'retired'],
  },
  {
    type: 'adr', prefix: 'ADR', dir: 'decisions', heading: '架构决定（ADR）',
    statuses: ['proposed', 'accepted', 'rejected', 'superseded', 'deprecated'],
  },
  {
    type: 'idea', prefix: 'IDEA', dir: 'issues/ideas', heading: 'Idea 与可行性推演',
    statuses: ['inbox', 'assessing', 'parked', 'graduated', 'rejected'],
  },
  {
    type: 'incident', prefix: 'INC', dir: 'issues/incidents', heading: 'Incident 与根因闭环',
    statuses: ['open', 'investigating', 'mitigated', 'resolved', 'closed', 'blocked'],
  },
  {
    type: 'verification', prefix: 'VER', dir: 'issues/verifications', heading: 'Verification 与测试证据',
    statuses: ['planned', 'running', 'passed', 'failed', 'blocked', 'inconclusive'],
  },
];
const KIND_BY_TYPE = new Map(KINDS.map((kind) => [kind.type, kind]));
const COMMON_FIELDS = ['id', 'type', 'title', 'status', 'date', 'summary', 'related'];
const ALLOWED_FIELDS = new Map(KINDS.map((kind) => [
  kind.type,
  new Set(kind.type === 'adr' ? [...COMMON_FIELDS, 'supersedes', 'supersededBy'] : COMMON_FIELDS),
]));
const ARRAY_FIELDS = new Set(['related', 'supersedes', 'supersededBy']);
const REQUIRED_FIELDS = ['id', 'type', 'title', 'status', 'date', 'summary', 'related'];

function rel(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function parseFrontMatter(raw) {
  const lines = raw.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('missing opening front matter delimiter "---" on line 1');
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === '---') { end = i; break; }
  }
  if (end === -1) throw new Error('missing closing front matter delimiter "---"');
  const data = {};
  for (let i = 1; i < end; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) throw new Error(`front matter line ${i + 1} must be "key: value"`);
    const key = line.slice(0, colon).trim();
    const rawValue = line.slice(colon + 1).trim();
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) throw new Error(`invalid front matter key "${key}" on line ${i + 1}`);
    if (Object.hasOwn(data, key)) throw new Error(`duplicate front matter key "${key}" on line ${i + 1}`);
    if (!rawValue) throw new Error(`empty value for "${key}" on line ${i + 1}`);
    if (rawValue.startsWith('[')) {
      if (!rawValue.endsWith(']')) throw new Error(`unterminated inline array for "${key}" on line ${i + 1}`);
      const inner = rawValue.slice(1, -1).trim();
      if (!inner) { data[key] = []; continue; }
      const items = inner.split(',').map((part) => unquote(part.trim(), key, i + 1));
      if (items.some((item) => !item || item.includes('[') || item.includes(']'))) {
        throw new Error(`invalid inline array item for "${key}" on line ${i + 1}`);
      }
      data[key] = items;
    } else {
      if (rawValue.includes(']') && !rawValue.includes('[')) {
        throw new Error(`unexpected "]" for "${key}" on line ${i + 1}`);
      }
      data[key] = unquote(rawValue, key, i + 1);
    }
  }
  const bodyStart = end + 1;
  const body = lines.slice(bodyStart).join('\n').trim();
  if (!body) throw new Error('record body is empty');
  return { data, body, bodyStart };
}

function unquote(value, key, lineNo) {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    if (value.length < 2) throw new Error(`unterminated quoted value for "${key}" on line ${lineNo}`);
    return value.slice(1, -1);
  }
  if (value.startsWith('"') || value.startsWith("'")) {
    throw new Error(`unterminated quoted value for "${key}" on line ${lineNo}`);
  }
  return value;
}

function validCalendarDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function parseRecord(rawFile, expectedKind) {
  const raw = fs.readFileSync(rawFile, 'utf8');
  const { data } = parseFrontMatter(raw);
  const file = rel(rawFile);
  const problems = [];
  const schemaProblems = [];
  // Replace this block with the schemaProblems/checkSchema declarations only.

  const check = (condition, message) => { if (!condition) problems.push(message); };
  const checkSchema = (condition, message) => { if (!condition) schemaProblems.push(message); };

  for (const field of REQUIRED_FIELDS) checkSchema(Object.hasOwn(data, field), `missing required field "${field}"`);
  for (const field of Object.keys(data)) {
    if (!ALLOWED_FIELDS.get(expectedKind.type).has(field)) schemaProblems.push(`unknown field "${field}" for ${expectedKind.type}`);
  }
  if (typeof data.id !== 'string') {
    problems.push('field "id" must be a scalar');
  } else {
    const match = /^([A-Z]+)-(\d{4})$/.exec(data.id);
    checkSchema(Boolean(match), `id "${data.id}" must be an uppercase prefix and exactly four digits`);
    if (match) checkSchema(match[1] === expectedKind.prefix, `id prefix "${match[1]}" does not match directory prefix "${expectedKind.prefix}"`);
  }
  checkSchema(data.type === expectedKind.type, `type must be "${expectedKind.type}" in this directory`);
  checkSchema(typeof data.title === 'string' && Boolean(data.title), 'title must be a non-empty scalar');
  checkSchema(typeof data.summary === 'string' && Boolean(data.summary), 'summary must be a non-empty scalar');
  if (typeof data.status !== 'string' || !expectedKind.statuses.includes(data.status)) {
    schemaProblems.push(`status "${data.status}" is not allowed for ${expectedKind.type}; use ${expectedKind.statuses.join(' | ')}`);
  }
  checkSchema(typeof data.date === 'string' && validCalendarDate(data.date), 'date must be a real calendar date in YYYY-MM-DD form');
  for (const field of ARRAY_FIELDS) {
    if (Object.hasOwn(data, field)) checkSchema(Array.isArray(data[field]), `field "${field}" must be an inline array such as [${expectedKind.prefix}-0001] or []`);
  }

  const schemaValid = schemaProblems.length === 0;
  const base = path.basename(rawFile);
  const name = new RegExp(`^(${expectedKind.prefix})-(\\d{4})-([a-z0-9]+(?:-[a-z0-9]+)*)\\.md$`).exec(base);
  checkSchema(Boolean(name), `filename must be ${expectedKind.prefix}-NNNN-kebab-slug.md using lowercase ASCII letters, digits and single hyphens`);
  if (name && typeof data.id === 'string') {
    const idFromName = `${name[1]}-${name[2]}`;
    checkSchema(data.id === idFromName, `id "${data.id}" does not match filename ID "${idFromName}"`);
  }
  return { file, data, expectedKind, problems, schemaProblems, schemaValid };
}

function listMarkdown(dir) {
  if (!fs.existsSync(dir)) return [];
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      result.push(...listMarkdown(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      result.push(full);
    }
  }
  return result;
}

function stripNonProse(raw) {
  const lines = raw.split(/\r?\n/);
  const output = [];
  let fence = null;
  let inFrontMatter = lines[0] === '---';
  if (inFrontMatter) {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i] === '---') { inFrontMatter = false; for (let j = i + 1; j < lines.length; j += 1) output.push({ line: lines[j], no: j + 1 }); break; }
    }
    if (inFrontMatter) return [];
  } else {
    for (let i = 0; i < lines.length; i += 1) output.push({ line: lines[i], no: i + 1 });
  }
  const prose = [];
  for (const { line, no } of output) {
    const trimmed = line.trim();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === '') fence = null;
      continue;
    }
    if (fence) continue;
    // Inline code examples are not links. Handle runs of backticks, not just single ticks.
    let cleaned = '';
    let cursor = 0;
    while (cursor < line.length) {
      if (line[cursor] !== '`') { cleaned += line[cursor]; cursor += 1; continue; }
      let ticks = 1;
      while (line[cursor + ticks] === '`') ticks += 1;
      const delimiter = '`'.repeat(ticks);
      const close = line.indexOf(delimiter, cursor + ticks);
      if (close === -1) { cleaned += delimiter; cursor += ticks; continue; }
      cursor = close + ticks;
    }
    prose.push({ line: cleaned, no });
  }
  return prose;
}

function validateLinks(docs) {
  const problems = [];
  const pattern = /!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s)\n]+)(?:\s+"[^"\n]*")?\s*\)/g;
  for (const file of docs) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8');
    for (const { line, no } of stripNonProse(raw)) {
      for (const match of line.matchAll(pattern)) {
        let target = match[1];
        if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
        if (!target || target.startsWith('#') || target.startsWith('//') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) continue;
        const pathOnly = target.split('#')[0].split('?')[0];
        if (!pathOnly) continue;
        let decoded;
        try { decoded = decodeURIComponent(pathOnly); } catch { problems.push(`${rel(file)}:${no}: invalid URL encoding in local link target "${target}"`); continue; }
        const resolved = path.resolve(path.dirname(file), decoded);
        if (resolved === INDEX_PATH) continue; // Generated; checked separately.
        if (!fs.existsSync(resolved)) problems.push(`${rel(file)}:${no}: local link target does not exist: "${target}"`);
      }
    }
  }
  return problems;
}

function checkRecords(records, seenIds) {
  const errors = [];
  for (const record of records) {
    for (const problem of [...(record.problems ?? []), ...(record.schemaProblems ?? record.problems ?? [])]) {
      const message = `${record.file}: ${problem}`;
      if (!errors.includes(message)) errors.push(message);
    }
    const { id, type } = record.data;
    if (typeof id !== 'string' || typeof type !== 'string' || !KIND_BY_TYPE.has(type) || record.expectedKind.type !== type || (record.schemaProblems ? !record.schemaValid : record.problems.length)) continue;
    const key = `${type}:${id}`;
    if (seenIds.has(key)) errors.push(`${record.file}: duplicate record id "${id}" (also in ${seenIds.get(key)})`);
    else seenIds.set(key, record.file);
  }
  const byId = new Map();
  for (const record of records) {
    if (typeof record.data.id === 'string' && (record.schemaProblems ? record.schemaValid : !record.problems.length) && !byId.has(record.data.id)) byId.set(record.data.id, record);
  }
  const refPattern = /^(SPEC|ADR|IDEA|INC|VER)-\d{4}$/;
  for (const record of records) {
    const { data, file } = record;
    for (const field of ['related', 'supersedes', 'supersededBy']) {
      if (!Array.isArray(data[field])) continue;
      for (const id of data[field]) {
        if (!refPattern.test(id)) errors.push(`${file}: ${field} entry "${id}" is not a record ID`);
        else if (id === data.id) errors.push(`${file}: ${field} must not reference the record itself`);
        else if (!byId.has(id)) errors.push(`${file}: ${field} references unknown record "${id}"`);
      }
      if (new Set(data[field]).size !== data[field].length) errors.push(`${file}: ${field} contains duplicate IDs`);
    }
    if (data.type !== 'adr' && (Object.hasOwn(data, 'supersedes') || Object.hasOwn(data, 'supersededBy'))) {
      errors.push(`${file}: only ADR records may declare supersedes or supersededBy`);
    }
  }
  // Lifecycle checks apply to ADR lineage, not a generic "related" graph.
  const adrs = new Map(records.filter((r) => r.data.type === 'adr' && typeof r.data.id === 'string' && (r.schemaProblems ? r.schemaValid : !r.problems.length)).map((r) => [r.data.id, r]));
  for (const [id, record] of adrs) {
    const d = record.data;
    for (const field of ['supersedes', 'supersededBy']) {
      if (!Array.isArray(d[field])) continue;
      for (const other of d[field]) {
        if (!/^ADR-\d{4}$/.test(other)) errors.push(`${record.file}: ${field} may only contain ADR IDs, got "${other}"`);
        else if (other !== id && !adrs.has(other)) errors.push(`${record.file}: ${field} references missing ADR "${other}"`);
      }
    }
    const settled = ['accepted', 'superseded'].includes(d.status);
    if (settled) {
      for (const old of Array.isArray(d.supersedes) ? d.supersedes : []) {
        const prior = adrs.get(old);
        if (!prior || prior === record) continue;
        if (prior.data.status !== 'superseded') errors.push(`${record.file}: supersedes ${old}, so ${old} must have status "superseded" (found "${prior.data.status}")`);
        if (!Array.isArray(prior.data.supersededBy) || !prior.data.supersededBy.includes(id)) errors.push(`${record.file}: supersedes ${old}, so ${old} must list "${id}" in supersededBy`);
      }
    }
    if (d.status === 'superseded') {
      if (!Array.isArray(d.supersededBy) || d.supersededBy.length === 0) {
        errors.push(`${record.file}: status "superseded" requires at least one successor in supersededBy`);
      } else {
        for (const newer of d.supersededBy) {
          const next = adrs.get(newer);
          if (!next || next === record) continue;
          if (!Array.isArray(next.data.supersedes) || !next.data.supersedes.includes(id)) errors.push(`${record.file}: ${newer} replaces this ADR but does not list ${id} in supersedes`);
          if (next.data.status === 'proposed' || next.data.status === 'rejected') errors.push(`${record.file}: ${newer} cannot replace ${id} while its status is "${next.data.status}"`);
        }
      }
    }
    if (Array.isArray(d.supersededBy) && d.supersededBy.length > 0 && d.status !== 'superseded') {
      errors.push(`${record.file}: supersededBy is set, so status must be "superseded" (found "${d.status}")`);
    }
  }
  for (const [id, record] of adrs) {
    const visited = new Set([id]);
    let nextIds = Array.isArray(record.data.supersededBy) ? record.data.supersededBy : [];
    while (nextIds.length) {
      const next = adrs.get(nextIds[0]);
      if (!next) break;
      if (visited.has(next.data.id)) { errors.push(`${record.file}: ADR supersession cycle involving ${next.data.id}`); break; }
      visited.add(next.data.id);
      nextIds = Array.isArray(next.data.supersededBy) ? next.data.supersededBy : [];
    }
  }
  return { errors, byId };
}

function cell(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function renderIndex(byId) {
  const records = [...byId.values()];
  const lines = [
    '# PocketAgent 工程记录索引',
    '',
    '> 本文件由 `node scripts/spec.mjs --write` 确定性生成，请勿手动编辑。运行 `pnpm spec:check` 校验记录、链接与本索引。',
    '',
    `共 ${records.length} 条有效记录；\`spec/_templates/\` 下的空白模板不是记录，不参与编号、引用或本索引。日期为记录日期，不代表历史决定或测试发生日期。权威说明与生命周期见 [工程上下文指南](README.md)。`,
    '',
  ];
  for (const kind of KINDS) {
    const list = records.filter((r) => r.data.type === kind.type).sort((a, b) => a.data.id.localeCompare(b.data.id));
    if (kind.type === 'adr') lines.push('<a id="adr"></a>', '');
    lines.push(`## ${kind.heading}`, '');
    if (list.length === 0) {
      lines.push('（暂无）', '');
      continue;
    }
    lines.push('| 编号 | 状态 | 日期 | 标题 | 摘要 |', '| --- | --- | --- | --- | --- |');
    for (const record of list) {
      const d = record.data;
      lines.push(`| [${d.id}](${record.file.slice('spec/'.length)}) | \`${d.status}\` | ${cell(d.date)} | ${cell(d.title)} | ${cell(d.summary)} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !['--write', '--check', '--help'].includes(args[0])) {
    console.error('Usage: node scripts/spec.mjs --write | --check');
    process.exitCode = 2;
    return;
  }
  if (args[0] === '--help') {
    console.log('Usage: pnpm spec:index (write generated index) | pnpm spec:check (validate records, links and index)');
    return;
  }
  const write = args[0] === '--write';
  const errors = [];
  const records = [];
  for (const kind of KINDS) {
    const dir = path.join(SPEC_DIR, kind.dir);
    if (!fs.existsSync(dir)) { errors.push(`missing directory spec/${kind.dir}`); continue; }
    for (const file of listMarkdown(dir).sort()) {
      try { records.push(parseRecord(file, kind)); }
      catch (error) { errors.push(`${rel(file)}: ${error.message}`); }
    }
  }
  const { errors: relationErrors, byId } = checkRecords(records, new Map());
  errors.push(...relationErrors);
  const expected = renderIndex(byId);
  // Record docs plus the human entry points. Template links are validated too; templates are not records.
  const docs = [path.join(ROOT, 'AGENTS.md'), path.join(ROOT, 'README.md'), ...listMarkdown(path.join(ROOT, 'docs')), ...listMarkdown(SPEC_DIR).filter((file) => file !== INDEX_PATH)].sort();
  errors.push(...validateLinks(docs));
  if (!write) {
    if (!fs.existsSync(INDEX_PATH)) errors.push('spec/INDEX.md is missing; run pnpm spec:index');
    else if (fs.readFileSync(INDEX_PATH, 'utf8') !== expected) errors.push('spec/INDEX.md is stale or not generated deterministically; run pnpm spec:index');
  }
  if (errors.length) {
    console.error(`spec validation failed (${errors.length} ${errors.length === 1 ? 'problem' : 'problems'}):`);
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  if (write) {
    fs.mkdirSync(SPEC_DIR, { recursive: true });
    fs.writeFileSync(INDEX_PATH, expected);
  }
  const counts = KINDS.map((kind) => `${kind.prefix} ${records.filter((r) => r.expectedKind.type === kind.type).length}`).join(', ');
  console.log(`${write ? 'index written' : 'spec check passed'}: ${records.length} records (${counts}); ${docs.length} markdown files scanned for local links`);
}

main();
