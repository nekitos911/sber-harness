import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { nativeWorkflowSessions } from './fixtures/native-workflow-sessions.js';
import { gitIn, makeRepo, rmrf, tmpDir } from './helpers.js';

function setup(t, { storage, includeDirs = [], authority = null, plain = false } = {}) {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const project = plain ? dir => { fs.mkdirSync(dir); return dir; } : makeRepo;
  const cwd = project(path.join(temp, 'implementation'));
  const sa = project(path.join(temp, 'analysis'));
  const workspaces = [cwd, sa].map((dir, index) => ({ id: 'ws' + index, path: dir, isGit: !plain }));
  const messages = [];
  const s = { id: 's1', cwd, workspaceId: 'ws0', includeDirs: includeDirs.map((dir) => path.join(temp, dir)),
    agent: 'mock', workflow: { harness: true, intent: 'implement-description' } };
  const store = { db: {}, commitDb() {} };
  const config = { agents: { mock: { skillsDir: path.join(temp, 'clean-skills'), commandsDir: path.join(temp, 'clean-commands'),
    ...(storage ? { sddStorage: path.join(temp, storage) } : {}) } } };
  const sessions = nativeWorkflowSessions(s, messages, config);
  const createFlow = () => createNativeWorkflow({
    store, sessions, config,
    workspaces: () => workspaces, taskFor: () => authority, checkFor: () => 'node -e "0"', planFor: () => null, childrenFor: () => [],
  });
  const flow = createFlow();
  const put = (root, relative, text) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
    return file;
  };
  const begin = (text = 'Implement the requested behavior.') => flow.beginTurn(s, [{ from: 'user', id: 'request', text }]);
  const prepare = (sources, extra = {}) => flow.prepare(s, { sources, criteria: ['Keep cache compatible'], ...extra });
  return { temp, cwd, sa, workspaces, s, flow, createFlow, messages, put, begin, prepare };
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

test('an explicit SDD path binds the physical file', async (t) => {
  const h = setup(t, { storage: 'sdd' });
  const target = 'docs/target.md';
  h.put(h.cwd, target, '## Requirements\n1. Keep TTL');
  const alternate = h.put(h.sa, target, '## Requirements\n1. Different spec');
  await h.begin('Fix TTL. SDD: ' + target);
  await assert.rejects(h.prepare([{ kind: 'sdd', path: alternate }]), { status: 409 });
  assert.equal((await h.prepare([])).requirements[1].text, 'Keep TTL');
});

test('a labeled SDD URL requires its own observed document read', async t => {
  const h = setup(t);
  const target = 'https://specs.example.invalid/ttl';
  const wrong = 'https://specs.example.invalid/wrong';
  const source = path => ({ kind: 'sdd', path });
  await h.begin('Fix TTL. SDD: [TTL contract](' + target + ')');
  h.messages.push({ id: 'alternate-spec', kind: 'tool', at: Date.now(),
    tool: { status: 'ok', name: 'fetch', input: { url: wrong }, output: '## Requirements\n1. Different spec' } });
  await assert.rejects(h.prepare([source(wrong)]), { status: 409 });
  h.messages.push({ id: 'ttl-contract', kind: 'tool', at: Date.now(),
    tool: { status: 'ok', name: 'fetch', input: { url: target }, output: '## Requirements\n1. Keep TTL' } });
  assert.ok((await h.prepare([source(target)])).requirements.some(({ text }) => text === 'Keep TTL'));
});

test('the absence of SDD does not require adding a source', async t => {
  const h = setup(t);
  await h.begin('Исправь TTL. SDD нет.');
  await h.prepare([]);
  assert.equal(h.flow.state(h.s).phase, 'implementing');
});

test('a whole change includes the specification alongside its tasks', async (t) => {
  const h = setup(t);
  const directory = 'openspec/changes/cache';
  const tasks = directory + '/tasks.md';
  h.put(h.cwd, tasks, '- [ ] Handle misses');
  h.put(h.cwd, directory + '/specs/cache/spec.md', spec);
  const facts = ['cache compatible', 'miss handled', 'TTL retained', 'single source read'];
  const readme = h.put(h.cwd, 'README.md', facts.join('\n'));
  await h.begin('Implement ' + directory + '/');
  const prepared = await h.prepare([{ kind: 'sdd', path: tasks }], { change: 'cache' });
  assert.ok(prepared.requirements.some(({ text }) => text === 'The service SHALL retain its TTL.'));
  await h.flow.beginReview(h.s);
  const ids = prepared.requirements.map(({ id }) => id);
  await h.flow.acceptReview(h.s, ids, () => ({ id: 'fixture-reviewer' }));
  h.s.turnCount = 1;
  h.s.mcpLease = { id: 'test-lease' };
  const verification = await h.flow.beginVerify(h.s);
  const tool = 'read_file';
  const input = { path: readme };
  for (const [index, requirementId] of ids.entries()) {
    h.flow.expect(h.s, { id: verification.id, requirementId, tool, input,
      expect: { path: ['$text'], op: 'contains', value: facts[index] } });
  }
  h.messages.push({ id: 'implementation-read', kind: 'tool', sessionId: h.s.id, turn: 1, at: Date.now(),
    tool: { status: 'ok', name: tool, input, output: fs.readFileSync(readme, 'utf8'), evidenceLease: h.s.mcpLease.id } });
  const result = await h.flow.verify(h.s, { id: verification.id, outcome: 'passed',
    items: ids.map(id => ({ id, evidence: ['implementation-read'] })) });
  assert.equal(result.outcome, 'passed');
  await h.flow.readyToFinish(h.s);
  h.put(h.cwd, directory + '/specs/cache/spec.md', spec + '\nThe service SHALL keep new entries.');
  await assert.rejects(h.flow.readyToFinish(h.s), { status: 409, message: /SDD|OpenSpec/ });

  await h.flow.beginTurn(h.s, [{ from: 'user', id: 'partial', text: 'Implement ' + tasks }]);
  const partial = await h.prepare([{ kind: 'sdd', path: tasks }], { change: 'cache' });
  assert.ok(!partial.requirements.some(({ text }) => text === 'The service SHALL retain its TTL.'));
});

test('a slug alone lists candidate changes from the workspace and configured storage', async (t) => {
  const h = setup(t, { storage: 'sdd' });
  const directory = 'openspec/changes/cache';
  const workspace = h.put(h.cwd, directory + '/tasks.md', '- [ ] Keep old TTL');
  const storage = h.put(path.join(h.temp, 'sdd'), directory + '/tasks.md', '- [ ] Keep new TTL');
  await h.begin();
  const prepared = await h.prepare([], { change: 'cache' });
  assert.equal(prepared.needsChange, true);
  assert.deepEqual(new Set(prepared.changeCandidates), new Set([path.dirname(workspace), path.dirname(storage)]));
});

test('a later explicit procedure replaces the earlier procedure for the same stage', async (t) => {
  const h = setup(t);
  const file = 'openspec/changes/cache/tasks.md';
  h.put(h.cwd, file, '- [ ] Keep TTL');
  const request = async (id, text) => {
    h.messages.push({ kind: 'user', from: 'user', queueId: id, text });
    await h.flow.beginTurn(h.s, [{ from: 'user', id, text }]);
  };
  await request('one', 'Run /opsx-verify and /opsx-validate.');
  const sources = [{ kind: 'sdd', path: file }];
  await h.prepare(sources);
  await request('two', 'Correction. Run /openspec-verify instead. Run /openspec-validate-change instead.');
  await h.prepare(sources);
  assert.equal(h.flow.state(h.s).verifyProcedure, 'openspec-verify');
  assert.equal(h.flow.state(h.s).validateProcedure, 'openspec-validate-change');
  await request('three', 'Keep the compatibility constraint.');
  await h.prepare(sources);
  assert.equal(h.flow.state(h.s).verifyProcedure, 'openspec-verify');
  assert.equal(h.flow.state(h.s).validateProcedure, 'openspec-validate-change');
  await request('four', 'Run /opsx-verify and /openspec-verify.');
  await assert.rejects(h.prepare(sources), { status: 409 });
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
    await h.flow.acceptReview(h.s, ids, () => ({ id: 'fixture-reviewer' }));
  }
  const verification = await h.flow.beginVerify(h.s);
  const result = await h.flow.verify(h.s, { outcome: 'passed', id: verification.id, items: ids.map((id) => ({ id, projectCheck: true })) });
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

test('tracker link completeness is required even with no returned relations', async (t) => {
  const snapshot = { linksStatus: 'unavailable', related: [] };
  const h = setup(t, { authority: { id: 'synthetic-task', sourceSnapshot: snapshot } });
  await h.begin();
  await assert.rejects(h.prepare([]), { status: 409 });
  snapshot.linksStatus = 'disabled';
  await h.prepare([]);
  assert.equal(h.flow.state(h.s).phase, 'implementing');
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

test('обнаруженные СА и SDD обязательны, свежий отчёт читается автоматически, техническое расхождение закрывается по коду', async (t) => {
  const authority = { id: 'task', documentSources: [], sourceSnapshot: { status: 'read', digest: 'first' } };
  const h = setup(t, { authority });
  const sa = 'https://wiki.example/requirements';
  const url = 'https://wiki.example/tech-sdd';
  authority.documentSources = [{ kind: 'sa', path: sa, required: true }, { kind: 'sdd', path: url, required: true }];
  await h.begin();
  const read = (input, output, at = Date.now()) => h.messages.push({ id: 'read-' + h.messages.length, kind: 'tool', at,
    tool: { status: 'ok', name: 'fetch', input, output } });
  const text = '## Requirements\n1. Не менять контракт TTL';
  read({ url: sa }, '## Критерии приёмки\n1. Сохранить TTL\n');
  read({ url }, text, 1);
  read({ note: url, url: 'https://wiki.example/other' }, text);
  await assert.rejects(h.prepare([]), /свежий успешный/);
  assert.deepEqual(h.flow.detail(h.s).sources.map(({ status }) => status), ['read', 'unavailable']);
  read({ url }, text);
  const review = await h.prepare([]);
  assert.equal(review.auditRequired, true);
  assert.equal(review.method.guidance.sddVerify, false);
  assert.ok(review.requirements.some((item) => item.text === 'Не менять контракт TTL'));
  const audit = review.requirements.map(({ id }) => ({
    id, code: 'README.md', decision: 'sdd-clarification', reason: 'Исходный контракт сохранён, SDD уточняет чтение того же TTL',
  }));
  assert.equal((await h.prepare([], { audit })).phase, undefined);
  assert.equal(h.flow.state(h.s).phase, 'implementing');
  read({ url }, text + '\n2. Новый контракт');
  await assert.rejects(h.flow.beginReview(h.s), /Содержимое удалённого СА или SDD изменилось/);
});

test('единственный явно указанный локальный документ подхватывается при пустом списке источников', async t => {
  const h = setup(t);
  h.put(h.cwd, 'SDD.md', '## Requirements\n1. Keep TTL\n');
  Object.assign(h.s.workflow, { intent: 'implement-sdd', requiredSources: ['SDD.md'] });
  await h.begin('Implement according to SDD.md');
  const result = await h.prepare([]);
  assert.ok(result.sources.some(row => row.path === 'SDD.md' && row.status === 'read'));
  assert.equal(result.warning, undefined);
});

test('локальный Markdown с ревизией принимается только при совпадении файла с коммитом', async t => {
  const h = setup(t);
  h.put(h.cwd, 'SDD.md', '## Requirements\n1. Keep TTL\n');
  gitIn(h.cwd, 'add', 'SDD.md');
  gitIn(h.cwd, 'commit', '-qm', 'Fixture specification');
  const revision = gitIn(h.cwd, 'rev-parse', 'HEAD').slice(0, 9);
  await h.begin();
  const prepare = () => h.prepare([{ kind: 'sdd', workspaceId: 'ws0', path: 'SDD.md', revision }]);
  h.put(h.cwd, 'SDD.md', 'Different requirements');
  await assert.rejects(prepare, /содержимое|отличается/i);
  h.put(h.cwd, 'SDD.md', '## Requirements\n1. Keep TTL\n');
  const result = await prepare();
  assert.equal(result.warning, undefined);
  assert.ok(result.sources.some(row => row.path === 'SDD.md' && row.status === 'read'));
});

test('OpenSpec from a tracker task requires opsx-verify even when the agent omits it', async t => {
  const authority = { id: 'task', documentSources: [], sourceSnapshot: { status: 'read', digest: 'first' } };
  const h = setup(t, { authority });
  const file = h.put(h.cwd, 'openspec/changes/cache/tasks.md', '- [ ] Keep TTL');
  await h.begin();
  const prepared = await h.prepare([{ kind: 'sdd', path: file }], { verifyRequired: false });
  assert.equal(h.flow.state(h.s).verifyProcedure, 'opsx-verify');
  h.s.cliModel = 'Alpha-1';
  await h.flow.beginReview(h.s);
  await h.flow.acceptReview(h.s, prepared.requirements.map(r => r.id), () => ({ id: 'reviewer' }));
  h.s.cliModel = 'Alpha-1-128k';
  await assert.rejects(h.flow.beginVerify(h.s), /opsx-verify/);
  assert.equal(h.s.nativeWorkflow.change, 'cache');
  assert.equal(h.s.nativeWorkflow.verifyName, 'opsx-verify');
  assert.equal(h.s.nativeWorkflow.missingResource, 'verify');
});

test('tracker default can be specialized on re-prepare but an explicit procedure stays pinned', async t => {
  const h = setup(t, { authority: { id: 'task', documentSources: [], sourceSnapshot: { status: 'read', digest: 'first' } } });
  const sources = [{ kind: 'sdd', path: h.put(h.cwd, 'openspec/changes/cache/tasks.md', '- [ ] Keep TTL') }];
  await h.begin();
  await h.prepare(sources);
  h.flow.mark(h.s, 'blocked', 'Procedure unavailable');
  await h.prepare(sources, { verifyProcedure: 'openspec-verify' });
  assert.equal(h.flow.state(h.s).verifyProcedure, 'openspec-verify');
  h.flow.mark(h.s, 'blocked', 'Procedure unavailable');
  await assert.rejects(h.prepare(sources, { verifyProcedure: 'opsx-verify' }), { status: 409 });
});

test('обычный SDD во внешнем хранилище готовится без OpenSpec change', async (t) => {
  const h = setup(t, { storage: 'documentation' });
  const doc = h.put(path.join(h.temp, 'documentation'), 'design.md', '## Requirements\n1. Keep TTL\n');
  await h.begin();
  const prepared = await h.prepare([{ kind: 'sdd', path: doc }]);
  assert.equal(prepared.needsChange, undefined);
  assert.equal(prepared.warning, undefined);
  assert.equal(h.s.nativeWorkflow?.missingResource, undefined);
  assert.equal(h.s.nativeWorkflow?.warning, undefined);
  assert.equal(prepared.method.guidance.sddVerify, false);
  assert.equal(h.flow.state(h.s).verifyRequired, false);
  assert.ok(prepared.requirements.some(({ text }) => text === 'Keep TTL'));
});

test('условный validate остаётся рекомендацией, обязательные имена двух процедур сохраняются', async t => {
  const h = setup(t);
  const change = 'openspec/changes/ttl/spec.md';
  h.put(h.cwd, change, spec);
  await h.begin('Реализуй ' + change);
  h.messages.push({ kind: 'user', from: 'user', text: 'Выполни /opsx:validate, если есть. Обязательно запусти /opsx-validate и /opsx-verify.' });
  await h.prepare([{ kind: 'sdd', path: change }]);
  const record = h.flow.state(h.s);
  assert.equal(record.validateProcedure, 'opsx-validate');
  assert.equal(record.verifyProcedure, 'opsx-verify');
});

test('штатный набор GigaCode с verify не требует отдельной команды validate', async t => {
  const h = setup(t);
  for (const action of ['update', 'verify', 'sync', 'propose', 'onboard', 'new', 'ff', 'explore', 'continue', 'bulk-archive', 'archive', 'apply']) {
    h.put(h.cwd, '.gigacode/commands/opsx-' + action + '.md', 'Procedure ' + action);
  }
  const change = 'openspec/changes/ttl/spec.md';
  h.put(h.cwd, change, spec);
  await h.begin('Реализуй ' + change);
  const prepared = await h.prepare([{ kind: 'sdd', path: change }]);
  assert.equal(prepared.warning, undefined);
  assert.equal(h.flow.state(h.s).missingResource, undefined);
  await h.flow.beginReview(h.s);
  await h.flow.acceptReview(h.s, prepared.requirements.map(({ id }) => id), () => ({ id: 'fixture-reviewer' }));
  const verify = await h.flow.beginVerify(h.s);
  assert.equal(verify.resource.name, 'opsx-verify');
  assert.equal(verify.warning, undefined);
});

async function changeProcedures(t, files) {
  const h = setup(t, { plain: true });
  const source = 'openspec/changes/ledger-reconcile/spec.md';
  h.put(h.cwd, source, spec);
  for (const file of files) h.put(h.cwd, '.gigacode/' + file, 'Procedure {{args}}\n');
  await h.begin('Реализуй по SDD ' + source);
  const prepared = await h.prepare([{ kind: 'sdd', path: source }]);
  return { ...h, prepared };
}

test('native apply binds the selected change to the command without rewriting the method', async t => {
  const h = await changeProcedures(t, ['commands/opsx-apply.md']);
  const method = h.flow.skill(h.s, { name: 'apply', phase: 'implementation' });
  assert.deepEqual(h.prepared.apply, { kind: 'command', name: 'opsx-apply' });
  assert.equal(method.text, 'Procedure {{args}}\n');
  assert.equal(method.invocation.command, '/opsx-apply ledger-reconcile');
});

test('native completion commands bind the same change only for the assigned verifier', async t => {
  const h = await changeProcedures(t, ['commands/opsx/verify.md', 'commands/opsx-validate.md']);
  await h.flow.beginReview(h.s);
  await h.flow.acceptReview(h.s, h.prepared.requirements.map(({ id }) => id), () => ({ id: 'fixture-reviewer' }));
  const attempt = await h.flow.beginVerify(h.s);
  const reader = { id: 'reader', cwd: h.cwd, turnCount: 1, mcpLease: { id: 'lease' } };
  h.flow.bindVerifier(h.s, attempt.id, reader.id);
  const commands = [];
  for (const [stage, name] of [['validate', 'opsx-validate'], ['verify', 'opsx:verify']]) {
    const args = { id: attempt.id, phase: 'completion', name };
    assert.throws(() => h.flow.verifierMethod(h.s, args, { ...reader, id: 'other' }), { status: 409 });
    assert.throws(() => h.flow.verifierMethod(h.s, { ...args, id: 'old' }, reader), { status: 409 });
    const method = h.flow.verifierMethod(h.s, args, reader);
    assert.equal(method.text, 'Procedure {{args}}\n');
    assert.equal(method.kind, 'command');
    assert.equal(method.name, name);
    commands.push(method.invocation.command);
    assert.deepEqual(h.flow.verifierMethod(h.s, args, reader).invocation, method.invocation);
    assert.equal(h.flow.state(h.s).verification.deliveries[stage].digest, createHash('sha256').update(method.text).digest('hex'));
  }
  assert.deepEqual(commands, ['/opsx-validate ledger-reconcile', '/opsx:verify ledger-reconcile']);
});

test('native apply leaves skill arguments unchanged', async t => {
  const h = await changeProcedures(t, ['skills/openspec-apply-change/SKILL.md']);
  const method = h.flow.skill(h.s, { name: 'apply', phase: 'implementation' });
  assert.deepEqual(method.invocation, { tool: 'skill', args: { skill: 'openspec-apply-change' } });
});

test('native apply keeps the CLI change argument exactly once', async t => {
  const h = await changeProcedures(t, []);
  const dir = path.join(h.temp, 'fake-cli');
  h.put(dir, process.platform === 'win32' ? 'openspec.cmd' : 'openspec', '');
  const old = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => { process.env.PATH = old; });
  const method = h.flow.skill(h.s, { name: 'apply', phase: 'implementation' });
  assert.equal(method.kind, 'cli');
  assert.equal(method.invocation.command, 'openspec instructions apply --change ledger-reconcile --json');
});

test('точный OpenSpec change допускает CLI validate без slash-команды', async (t) => {
  const h = setup(t);
  const dir = path.join(h.temp, 'cli');
  const file = h.put(dir, process.platform === 'win32' ? 'openspec.cmd' : 'openspec', '');
  const old = process.env.PATH;
  process.env.PATH = dir + path.delimiter + old;
  t.after(() => { process.env.PATH = old; });
  const change = 'openspec/changes/ttl/spec.md';
  h.put(h.cwd, change, spec);
  await h.begin('Реализуй ' + change);
  const prepared = await h.prepare([{ kind: 'sdd', path: change }]);
  assert.equal(prepared.apply.kind, 'cli');
  assert.match(h.flow.skill(h.s, { name: 'apply', phase: 'implementation' }).text, /openspec instructions apply --change ttl/);
  await h.flow.beginReview(h.s);
  await h.flow.acceptReview(h.s, prepared.requirements.map(({ id }) => id), () => ({ id: 'fixture-reviewer' }));
  const verify = await h.flow.beginVerify(h.s);
  assert.equal(verify.resource.kind, 'cli');
  assert.equal(verify.resource.file, file);
  assert.equal(verify.resource.text, 'openspec validate ttl --strict');
  assert.equal(verify.missingResource, 'verify');
});

test('после перезапуска старый ответ MCP не заменяет новое чтение удалённого SDD', async (t) => {
  const h = setup(t);
  const url = 'https://wiki.example/design';
  await h.begin();
  const observation = { id: 'old-remote', kind: 'tool', at: Date.now(),
    tool: { name: 'fetch', input: { url }, status: 'ok', output: '## Requirements\n1. Keep TTL' } };
  h.messages.push(observation);
  await h.prepare([{ kind: 'sdd', path: url }]);
  observation.at = 1;
  const restarted = h.createFlow();
  await assert.rejects(restarted.beginReview(h.s), /Перечитайте удалённый источник/);
  h.messages.push({ ...observation, id: 'current-remote', at: Date.now() });
  assert.equal((await restarted.beginReview(h.s)).pending, false);
});

test('непустая страница входа, отказ и ошибочный целевой адрес не подтверждают удалённый документ', async (t) => {
  const h = setup(t);
  const url = 'https://wiki.example/spec';
  await h.begin();
  const read = (output) => h.messages.push({ id: 'tool-' + h.messages.length, kind: 'tool', at: Date.now(),
    tool: { name: 'fetch', input: { url }, status: 'ok', output } });
  for (const body of [
    '<!doctype html><title>Login</title><form>Please sign in to continue<input type="password"></form>',
    '# Please sign in to view this page\nOur wiki requires a project account.',
    '# Access Denied\nYour account is missing the required group.',
    JSON.stringify({ address: url, status: 403, body: '## Requirements\n1. Forbidden' }),
    JSON.stringify({ address: url, finalUrl: 'https://auth.example/login', status: 200, body: '## Requirements\n1. Wrong page' }),
    JSON.stringify({ address: url, readAt: 1, status: 200, body: '## Requirements\n1. Cached result' }),
  ]) {
    read(body);
    await assert.rejects(h.prepare([{ kind: 'sa', path: url }]), { status: 409 });
    assert.equal(h.flow.detail(h.s).sources[0].status, 'unavailable');
  }
  read(JSON.stringify({ address: url, readAt: Date.now(), status: 200, contentType: 'text/markdown', body: '## Requirements\n1. Keep TTL' }));
  assert.ok((await h.prepare([{ kind: 'sa', path: url }])).requirements.some(({ text }) => text === 'Keep TTL'));
});

test('сбой справочного чтения не блокирует источник требований, а нетипичный адрес включается после подтверждения документа', async (t) => {
  const url = 'https://wiki.example/x/573';
  const optional = 'https://wiki.example/background';
  const authority = { id: 'task', documentSources: [], sourceSnapshot: { status: 'read', digest: 'first', referenceLinks: [
    { url, status: 'potential' }, { url: optional, status: 'reference' },
  ] } };
  const h = setup(t, { authority });
  await h.begin();
  for (const [address, output, status] of [[url, '## Критерии приёмки\n1. Сохранить TTL', 'ok'], [optional, '# Access Denied\nNo rights', 'ok']]) {
    h.messages.push({ id: address, kind: 'tool', at: Date.now(), tool: { status, name: 'get_document', input: { url: address }, output } });
  }
  const result = await h.prepare([{ kind: 'sa', path: url }]);
  assert.ok(result.requirements.some(({ text }) => text === 'Сохранить TTL'));
  assert.equal(h.flow.state(h.s).phase, 'implementing');
  const inventory = h.flow.detail(h.s).sources;
  assert.equal(inventory.find(({ path }) => path === url).required, true);
  assert.equal(inventory.find(({ path }) => path === optional).classification, 'reference');
  assert.equal(inventory.find(({ path }) => path === optional).status, 'unavailable');
});

test('для задачи только с СА автоматически читается её документ из зарегистрированного проекта', async (t) => {
  const authority = { id: 'task', documentSources: [], sourceSnapshot: { status: 'read', digest: 'first' } };
  const h = setup(t, { authority });
  const doc = h.put(h.sa, 'requirements.md', '## Критерии приёмки\n1. Сохранить TTL\n');
  authority.documentSources = [{ kind: 'sa', path: doc, required: true }];
  await h.begin();
  const prepared = await h.prepare([]);
  assert.ok(prepared.requirements.some((item) => item.text === 'Сохранить TTL'));
  assert.equal(prepared.needsChange, undefined);
  assert.equal(h.flow.state(h.s).verifyRequired, false);
});
