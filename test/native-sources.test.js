import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { makeRepo, rmrf, tmpDir } from './helpers.js';

function setup(t, { storage, includeDirs = [] } = {}) {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const cwd = makeRepo(path.join(temp, 'implementation'));
  const sa = makeRepo(path.join(temp, 'analysis'));
  const workspaces = [cwd, sa].map((dir, index) => ({ id: 'ws' + index, path: dir, isGit: true }));
  const messages = [];
  const s = { id: 's1', cwd, workspaceId: 'ws0', includeDirs: includeDirs.map((dir) => path.join(temp, dir)),
    agent: 'mock', workflow: { harness: true, intent: 'implement-description' } };
  const flow = createNativeWorkflow({
    store: { db: {}, commitDb() {} }, sessions: { update: (_, data) => Object.assign(s, data), messages: () => messages },
    config: { agents: { mock: { skillsDir: path.join(temp, 'clean-skills'), commandsDir: path.join(temp, 'clean-commands'),
      ...(storage ? { sddStorage: path.join(temp, storage) } : {}) } } },
    workspaces: () => workspaces, taskFor: () => null, checkFor: () => 'node -e "0"', planFor: () => null, childrenFor: () => [],
  });
  const put = (root, relative, text) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
    return file;
  };
  const begin = (text = 'Implement the requested behavior.') => flow.beginTurn(s, [{ from: 'user', id: 'request', text }]);
  const prepare = (sources, extra = {}) => flow.prepare(s, { sources, criteria: ['Keep cache compatible'], ...extra });
  return { temp, cwd, sa, workspaces, s, flow, messages, put, begin, prepare };
}

const spec = [
  '## ADDED Requirements',
  '### Requirement: Cache behavior',
  'The service SHALL retain its TTL.',
  '',
  '#### Scenario: Cache miss',
  '- **GIVEN** an empty cache',
  '- **WHEN** a caller reads a key',
  '- **THEN** it reads the source once',
  '',
  '### Background',
  'The examples below are explanatory.',
  '~~~markdown',
  '### Requirement: Example only',
  'The service SHALL copy this example.',
  '- [x] Example checkbox',
  '~~~',
  '',
  '<!--',
  '### Requirement: Commented example',
  'The service SHALL ignore this block.',
  '-->',
].join('\n');

test('local source inventory combines all cited files of one OpenSpec change and binds actual requirements to lines', async (t) => {
  const h = setup(t, { storage: 'sdd' });
  const base = 'openspec/changes/cache/';
  const storage = path.join(h.temp, 'sdd');
  const proposal = h.put(storage, base + 'proposal.md', '# Proposal\n- Background note\n1. Example migration\n');
  const tasks = h.put(storage, base + 'tasks.md', '## 1. Work\n- [x] 1.1 Handle misses\n- [ ] 1.2 Preserve TTL\n- Optional reminder\n');
  const specs = h.put(storage, base + 'specs/cache/spec.md', spec);
  const sa = h.put(h.sa, 'criteria.md', '# СА\n## Критерии приёмки\n1. Сохранить TTL\n2) Обрабатывать промах\n\n## Пример\n1. Необязательный пример\n\n| ID | Требование | Приоритет |\n| --- | --- | --- |\n| FR-3 | Свести повторные обращения | высокий |\n\n| Имя | Описание |\n| --- | --- |\n| A | Справочная строка |\n');
  await h.begin('Implement [proposal](<' + proposal + '>), "' + tasks + '" and "' + specs + '".');
  await assert.rejects(h.prepare([{ kind: 'sa', path: 'criteria.md', workspaceId: 'unregistered' }]), { status: 400 });
  const sources = [{ kind: 'sa', path: path.relative(h.sa, sa), workspaceId: 'ws1' },
    ...[proposal, base + 'tasks.md', specs].map((file) => ({ kind: 'sdd', path: file }))];
  await assert.rejects(h.prepare(sources.slice(0, -1), { change: 'cache' }), { status: 409 });
  const prepared = await h.prepare(sources, { change: 'cache' });
  assert.equal(prepared.auditRequired, true);
  assert.equal(prepared.changeDirectory, fs.realpathSync(path.dirname(tasks)));
  assert.equal(h.flow.state(h.s).changeDirectory, prepared.changeDirectory);
  assert.deepEqual(prepared.requirements.map((requirement) => [requirement.id, requirement.text]), [
    ['task:1', 'Keep cache compatible'],
    ['sa:1:3', 'Сохранить TTL'],
    ['sa:1:4', 'Обрабатывать промах'],
    ['sa:1:11', 'FR-3: Свести повторные обращения'],
    ['sdd:3:2', '1.1 Handle misses'],
    ['sdd:3:3', '1.2 Preserve TTL'],
    ['sdd:4:3', 'The service SHALL retain its TTL.'],
    ['sdd:4:5', 'Scenario: Cache miss — GIVEN an empty cache; WHEN a caller reads a key; THEN it reads the source once'],
  ]);
  assert.deepEqual(prepared.requirements.find((item) => item.id === 'sdd:4:5').source, { path: specs, line: 5 });
  assert.ok(prepared.requirements.every((requirement) => requirement.verified === false));
  assert.equal(fs.readFileSync(tasks, 'utf8').includes('- [ ] 1.2 Preserve TTL'), true);
});

test('different changes and the same slug in different repositories are not merged', async (t) => {
  const h = setup(t);
  const chosen = 'openspec/changes/cache/tasks.md';
  const other = 'openspec/changes/search/tasks.md';
  h.put(h.cwd, chosen, '- [ ] Cache work');
  h.put(h.cwd, other, '- [ ] Search work');
  const duplicate = h.put(h.sa, chosen, '- [ ] Different cache change');
  await h.begin('Implement ' + chosen + ' and ' + other);
  const source = (file) => ({ kind: 'sdd', path: file });
  await assert.rejects(h.prepare([source(chosen), source(other)]), { status: 409 });
  await h.flow.beginTurn(h.s, [{ from: 'user', id: 'corrected', text: 'Implement ' + chosen }]);
  await assert.rejects(h.prepare([source(chosen), source(duplicate)]), { status: 409 });
  const url = 'https://specs.example.invalid/openspec/changes/search/specs/lookup/spec.md';
  h.messages.push({ id: 'remote-spec', kind: 'tool', at: Date.now(), tool: { status: 'ok', name: 'fetch', input: { url }, output: spec } });
  await assert.rejects(h.prepare([source(chosen), source(url)]), { status: 409 });
  await h.flow.beginTurn(h.s, [{ from: 'user', id: 'remote', text: 'Implement ' + url }]);
  assert.equal((await h.prepare([source(url)])).needsChange, true);
  await assert.rejects(h.prepare([source(url)], { change: 'cache' }), { status: 409 });
});

test('authorized includeDirs work in a clean profile and a source edit invalidates completed verify', async (t) => {
  const h = setup(t, { includeDirs: ['analysis notes'] });
  const text = '# Критерии приёмки\n1. Не менять TTL\n';
  const file = h.put(h.s.includeDirs[0], 'criteria.md', text);
  await h.begin();
  const prepared = await h.prepare([{ kind: 'sa', path: 'criteria.md' }], { obvious: true, paths: ['README.md'], estimatedLines: 1 });
  const ids = prepared.requirements.map(({ id }) => id);
  assert.deepEqual(ids, ['task:1', 'sa:1:2']);
  if (h.flow.state(h.s).reviewRequired) {
    await h.flow.beginReview(h.s);
    await h.flow.acceptReview(h.s, ids, 'fixture-reviewer');
  }
  const verification = await h.flow.beginVerify(h.s);
  const result = await h.flow.verify(h.s, { outcome: 'passed', id: verification.id, items: ids.map((id) => ({ id })) });
  assert.equal(result.trust, 'local-check');
  await h.flow.readyToFinish(h.s);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  const oldInclude = h.s.includeDirs[0];
  const replacement = path.join(h.temp, 'replacement notes');
  h.put(replacement, 'criteria.md', text);
  h.s.includeDirs = [replacement];
  await assert.rejects(h.flow.readyToFinish(h.s), { status: 409 });
  h.s.includeDirs = [oldInclude];
  fs.appendFileSync(file, '2. Изменённый пункт\n');
  await assert.rejects(h.flow.readyToFinish(h.s), { status: 409, message: /источник|изменил/i });
  h.flow.mark(h.s, 'done');
  h.s.report = { status: 'done' };
  const reply = await h.flow.beginTurn(h.s, [{ from: 'user', id: 'status-drift', text: 'Статус?' }]);
  assert.match(reply, /источник изменились/);
  assert.equal(h.flow.state(h.s).revision, 2);
  assert.equal(h.s.report, null);
  const revised = await h.prepare([{ kind: 'sa', path: 'criteria.md' }], { obvious: true, paths: ['README.md'], estimatedLines: 1 });
  assert.equal(revised.previousVerification.revision, 1);
  assert.ok(revised.requirements.every((item) => !item.verified && !item.priorEvidence));
});

test('sources respect physical boundaries and protect private metadata on synthetic folders', async (t) => {
  const h = setup(t);
  const outside = h.put(h.temp, 'outside/criteria.md', '1. Unrelated text');
  const secret = h.put(h.cwd, '.gigacode/criteria.md', '1. Fake local settings');
  await h.begin();
  const tryPath = (file) => h.prepare([{ kind: 'sa', path: file }]);
  await assert.rejects(tryPath(outside), { status: 400 });
  await assert.rejects(tryPath(secret), { status: 400 });
  fs.symlinkSync(path.dirname(outside), path.join(h.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(tryPath('linked/criteria.md'), { status: 400 });
});

test('plain prose needs explicit criteria and remote sources only use exact recorded observations', async (t) => {
  const h = setup(t);
  h.put(h.cwd, 'background.md', '# Background\nParagraph.\n- An illustrative note.\n1. A sequence in an example.\n');
  await h.begin();
  const url = 'https://specs.example.invalid/requirements';
  await assert.rejects(h.prepare([{ kind: 'sa', path: url }]), { status: 409 });
  h.messages.push({ id: 'old', kind: 'tool', at: Date.now(), tool: { status: 'ok', name: 'fetch', input: { url }, output: '## Acceptance criteria\n1. Superseded' } });
  h.messages.push({ id: 'observed', kind: 'tool', at: Date.now(), tool: { status: 'ok', name: 'fetch', input: { url }, output: '## Acceptance criteria\n1. Existing callers still work' } });
  const prepared = await h.prepare([{ kind: 'sa', path: 'background.md' }, { kind: 'sa', path: url }]);
  assert.deepEqual(prepared.requirements.map(({ id }) => id), ['task:1', 'sa:2:2']);
  assert.equal(h.flow.state(h.s).sources[1].observation, 'observed');
});
