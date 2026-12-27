import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./spec.mjs', import.meta.url));
const DIRECTORIES = ['specs', 'decisions', 'issues/ideas', 'issues/incidents', 'issues/verifications'];
const SPEC_FILE = 'spec/specs/SPEC-0001-example.md';
const INDEX_FILE = 'spec/INDEX.md';

function record(overrides = {}, body = '# Fixture record\n\nExample body.\n') {
  const fields = {
    id: 'SPEC-0001', type: 'spec', title: 'Example record', status: 'current',
    date: '2024-02-29', summary: 'A fixture for the CLI.', related: [], ...overrides,
  };
  const header = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${Array.isArray(value) ? `[${value.join(', ')}]` : value}`);
  return ['---', ...header, '---', '', body].join('\n');
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pocketagent-spec-'));
  // Only this test's newly created directory may be removed.
  t.after(() => {
    assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('pocketagent-spec-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (file, contents) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
  };
  for (const dir of DIRECTORIES) fs.mkdirSync(path.join(root, 'spec', dir), { recursive: true });
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts/spec.mjs'));
  write('spec/README.md', '# Fixture guide\n');
  write(SPEC_FILE, record());
  return {
    root,
    write,
    read: (file) => fs.readFileSync(path.join(root, file), 'utf8'),
    exists: (file) => fs.existsSync(path.join(root, file)),
    run: (...args) => {
      // ROOT must come from the copied script, independently of the caller's cwd.
      const result = spawnSync(process.execPath, [path.join(root, 'scripts/spec.mjs'), ...args], {
        cwd: os.tmpdir(), encoding: 'utf8', timeout: 10_000,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null, result.stderr);
      return result;
    },
  };
}

function succeeds(result, pattern) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  if (pattern) assert.match(result.stdout, pattern);
}

function rejectsWithoutWriting(f, expected) {
  const sentinel = '# Existing index must survive validation failure\n';
  f.write(INDEX_FILE, sentinel);
  for (const mode of ['--write', '--check']) {
    const result = f.run(mode);
    assert.equal(result.status, 1, `${mode}: ${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, expected);
    assert.equal(f.read(INDEX_FILE), sentinel, `${mode} changed the index after a validation error`);
  }
}

function adr(f, id, fields) {
  f.write(`spec/decisions/${id}-example.md`, record({ id, type: 'adr', status: 'accepted', ...fields }));
}

test('writes all record kinds in stable order and checks without changing the index', (t) => {
  const f = fixture(t);
  f.write('spec/specs/SPEC-0003-future.md', record({ id: 'SPEC-0003', status: 'draft' }));
  f.write('spec/specs/SPEC-0002-previous.md', record({ id: 'SPEC-0002', status: 'superseded' }));
  adr(f, 'ADR-0001', { related: ['SPEC-0001'] });
  f.write('spec/issues/ideas/IDEA-0001-example.md', record({ id: 'IDEA-0001', type: 'idea', status: 'inbox' }));
  f.write('spec/issues/incidents/INC-0001-example.md', record({ id: 'INC-0001', type: 'incident', status: 'open' }));
  f.write('spec/issues/verifications/VER-0001-example.md', record({ id: 'VER-0001', type: 'verification', status: 'planned' }));
  succeeds(f.run('--write'), /index written: 7 records/);
  const first = f.read(INDEX_FILE);
  assert.match(first, /## 行为规格\n/);
  const ids = [...first.matchAll(/\| \[([A-Z]+-\d{4})\]/g)].map((match) => match[1]);
  assert.deepEqual(ids, ['SPEC-0001', 'SPEC-0002', 'SPEC-0003', 'ADR-0001', 'IDEA-0001', 'INC-0001', 'VER-0001']);
  succeeds(f.run('--write'));
  assert.equal(f.read(INDEX_FILE), first);
  succeeds(f.run('--check'), /spec check passed: 7 records/);
  assert.equal(f.read(INDEX_FILE), first);
});

test('check rejects a missing or stale index without creating or replacing it', (t) => {
  const f = fixture(t);
  let result = f.run('--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /spec\/INDEX\.md is missing/);
  assert.equal(f.exists(INDEX_FILE), false);
  succeeds(f.run('--write'));
  f.write(INDEX_FILE, `${f.read(INDEX_FILE)}\nManual change\n`);
  const stale = f.read(INDEX_FILE);
  result = f.run('--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /stale or not generated deterministically/);
  assert.equal(f.read(INDEX_FILE), stale);
});

test('help and invalid arguments do not create an index', (t) => {
  const f = fixture(t);
  succeeds(f.run('--help'), /Usage:/);
  for (const args of [[], ['--unknown'], ['--write', '--check']]) {
    const result = f.run(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Usage:/);
  }
  assert.equal(f.exists(INDEX_FILE), false);
});

const invalidRecords = [
  ['missing related', record({ related: undefined }), /missing required field "related"/],
  ['scalar related', record({ related: 'SPEC-0002' }), /field "related" must be an inline array/],
  ['unknown field', record({ typo: 'unexpected' }), /unknown field "typo"/],
  ['duplicate field', record().replace('title: Example record', 'title: Example record\ntitle: Duplicate'), /duplicate front matter key "title"/],
  ['missing delimiter', record().slice(4), /missing opening front matter delimiter/],
  ['empty body', record({}, ''), /record body is empty/],
  ['invalid date', record({ date: '2025-02-29' }), /date must be a real calendar date/],
  ['invalid status', record({ status: 'accepted' }), /status "accepted" is not allowed for spec/],
  ['wrong type', record({ type: 'adr' }), /type must be "spec" in this directory/],
  ['wrong ID prefix', record({ id: 'ADR-0001' }), /id prefix "ADR" does not match directory prefix "SPEC"/],
  ['array ID', record({ id: ['SPEC-0001'] }), /field "id" must be a scalar/],
  ['unknown related record', record({ related: ['SPEC-0099'] }), /related references unknown record "SPEC-0099"/],
  ['self reference', record({ related: ['SPEC-0001'] }), /related must not reference the record itself/],
  ['malformed reference', record({ related: ['not-an-id'] }), /related entry "not-an-id" is not a record ID/],
  ['duplicate reference', record({ related: ['SPEC-0099', 'SPEC-0099'] }), /related contains duplicate IDs/],
  ['non-ADR supersession', record({ supersedes: ['ADR-0001'] }), /only ADR records may declare supersedes or supersededBy/],
];

for (const [name, contents, error] of invalidRecords) {
  test(`rejects ${name} without writing the index`, (t) => {
    const f = fixture(t);
    f.write(SPEC_FILE, contents);
    rejectsWithoutWriting(f, error);
  });
}

test('rejects duplicate IDs in separate valid record filenames', (t) => {
  const f = fixture(t);
  f.write('spec/specs/SPEC-0001-duplicate.md', record());
  rejectsWithoutWriting(f, /duplicate record id "SPEC-0001"/);
});

for (const [name, file, error] of [
  ['invalid filename', 'spec/specs/SPEC-0002-Bad_slug.md', /filename must be SPEC-NNNN-kebab-slug\.md/],
  ['filename ID mismatch', 'spec/specs/SPEC-0003-example.md', /id "SPEC-0002" does not match filename ID "SPEC-0003"/],
]) {
  test(`${name} prevents a record from satisfying references`, (t) => {
    const f = fixture(t);
    f.write(SPEC_FILE, record({ related: ['SPEC-0002'] }));
    f.write(file, record({ id: 'SPEC-0002' }));
    rejectsWithoutWriting(f, error);
    assert.match(f.run('--write').stderr, /related references unknown record "SPEC-0002"/);
  });
}

test('templates and architecture are excluded from records but not local link validation', (t) => {
  const f = fixture(t);
  f.write('spec/_templates/EXAMPLE.md', 'An intentionally incomplete template.\n');
  f.write('spec/architecture/overview.md', '# A map without record front matter\n');
  succeeds(f.run('--write'), /index written: 1 records/);
  assert.match(f.read(INDEX_FILE), /共 1 条有效记录/);
  f.write('spec/_templates/EXAMPLE.md', '[broken template link](missing.md)\n');
  rejectsWithoutWriting(f, /spec\/_templates\/EXAMPLE\.md:1: local link target does not exist/);
});

test('template IDs cannot satisfy related references', (t) => {
  const f = fixture(t);
  f.write('spec/_templates/SPEC.md', record({ id: 'SPEC-0002' }));
  f.write(SPEC_FILE, record({ related: ['SPEC-0002'] }));
  rejectsWithoutWriting(f, /related references unknown record "SPEC-0002"/);
});

test('local links allow queries, fragments and encoded spaces while ignoring code and external URLs', (t) => {
  const f = fixture(t);
  f.write('spec/architecture/a document.md', '# Link target\n');
  f.write('README.md', [
    '[space](spec/architecture/a%20document.md?view=1#heading)',
    '[angle](<spec/architecture/a document.md>)',
    '[anchor](#not-checked)',
    '[external](https://example.invalid/missing)',
    '[protocol relative](//example.invalid/missing)',
    '[generated](spec/INDEX.md)',
    '`[inline example](missing.md)`',
    '``[inline with ` tick](missing.md)``',
    '```md', '[fenced example](missing.md)', '```',
    '~~~md', '[other fence](missing.md)', '~~~',
  ].join('\n'));
  succeeds(f.run('--write'));
  succeeds(f.run('--check'));
});

test('reports broken links in root entry points (including optional README.en.md) and invalid local URL encoding', (t) => {
  const f = fixture(t);
  f.write('AGENTS.md', '[missing](absent.md)\n');
  rejectsWithoutWriting(f, /AGENTS\.md:1: local link target does not exist: "absent\.md"/);
  f.write('AGENTS.md', '[invalid](%E0%A4%A.md)\n');
  rejectsWithoutWriting(f, /invalid URL encoding in local link target/);
  f.write('AGENTS.md', '# Clean\n');
  f.write('README.en.md', '[broken english link](spec/absent-en.md)\n');
  rejectsWithoutWriting(f, /README\.en\.md:1: local link target does not exist: "spec\/absent-en\.md"/);
});

test('accepts a branched ADR succession graph that converges without a cycle', (t) => {
  const f = fixture(t);
  adr(f, 'ADR-0001', { status: 'superseded', supersededBy: ['ADR-0002', 'ADR-0003'] });
  adr(f, 'ADR-0002', { status: 'superseded', supersedes: ['ADR-0001'], supersededBy: ['ADR-0004'] });
  adr(f, 'ADR-0003', { status: 'superseded', supersedes: ['ADR-0001'], supersededBy: ['ADR-0004'] });
  adr(f, 'ADR-0004', { supersedes: ['ADR-0002', 'ADR-0003'] });
  succeeds(f.run('--write'), /index written: 5 records/);
  succeeds(f.run('--check'));
});

test('proposed ADR supersession does not require the accepted predecessor to retire', (t) => {
  const f = fixture(t);
  adr(f, 'ADR-0001', {});
  adr(f, 'ADR-0002', { status: 'proposed', supersedes: ['ADR-0001'] });
  succeeds(f.run('--write'));
  succeeds(f.run('--check'));
});

test('rejects missing reciprocal ADR supersession links', (t) => {
  const f = fixture(t);
  adr(f, 'ADR-0001', { status: 'superseded', supersededBy: ['ADR-0002'] });
  adr(f, 'ADR-0002', {});
  rejectsWithoutWriting(f, /ADR-0002 replaces this ADR but does not list ADR-0001 in supersedes/);
});

test('rejects superseded ADRs without a successor and unsettled replacements', (t) => {
  const f = fixture(t);
  adr(f, 'ADR-0001', { status: 'superseded' });
  rejectsWithoutWriting(f, /requires at least one successor in supersededBy/);
  adr(f, 'ADR-0001', { status: 'superseded', supersededBy: ['ADR-0002'] });
  adr(f, 'ADR-0002', { status: 'proposed', supersedes: ['ADR-0001'] });
  rejectsWithoutWriting(f, /cannot replace ADR-0001 while its status is "proposed"/);
});

test('rejects an ADR cycle hidden behind a non-first successor', (t) => {
  const f = fixture(t);
  // Every first successor terminates at ADR-0002; only the second edge closes the cycle.
  adr(f, 'ADR-0001', { status: 'superseded', supersedes: ['ADR-0003'], supersededBy: ['ADR-0002', 'ADR-0003'] });
  adr(f, 'ADR-0002', { supersedes: ['ADR-0001', 'ADR-0003'] });
  adr(f, 'ADR-0003', { status: 'superseded', supersedes: ['ADR-0001'], supersededBy: ['ADR-0002', 'ADR-0001'] });
  rejectsWithoutWriting(f, /ADR supersession cycle/);
});
