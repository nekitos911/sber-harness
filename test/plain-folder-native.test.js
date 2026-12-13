import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { assertPlainPaths, finalPlainCandidate, isPlainExcluded, plainChangedPaths, plainFolderEvidence, plainFolderIdentity } from '../server/plain-folder-evidence.js';
import { nativeWorkflowSessions } from './fixtures/native-workflow-sessions.js';

function fixture(t) {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'native plain ')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = path.join(temp, 'Рабочая папка');
  fs.mkdirSync(cwd);
  const ws = { id: 'plain', name: 'Проект', path: cwd, isGit: false };
  const file = path.join(cwd, 'report.txt');
  const script = path.join(temp, 'check.cjs');
  fs.writeFileSync(script, "if (!require('node:fs').readFileSync('report.txt', 'utf8').startsWith('OK')) process.exit(7)");
  const config = { agents: { mock: {} }, git: { excludeFromCommit: ['*.log', 'cache/'] } };
  const state = { command: '"' + process.execPath + '" "' + script + '"', workspaces: [ws], plan: null, receipts: [] };
  function session(id, lead = false, node = null) {
    const s = { id, agent: 'mock', cwd: lead ? temp : cwd, ...(lead ? { atRoot: true } : { workspaceId: ws.id }),
      workflow: { harness: true, intent: 'implement-description' } };
    const messages = [{ kind: 'user', from: 'user', text: 'Собрать отчёт', id: 'm1', queueId: 'q1', at: 1 }];
    const store = { db: {}, commitDb() {} };
    const sessions = nativeWorkflowSessions(s, messages, config);
    const create = () => createNativeWorkflow({ store, config, sessions,
      workspaces: () => state.workspaces, taskFor: () => null, childrenFor: () => [], planFor: () => state.plan, planNodeFor: () => node,
      checkFor: () => state.command, recordCheck: (_, receipt) => state.receipts.push(receipt) });
    const flow = create();
    const start = () => flow.beginTurn(s, [{ id: 'q1', text: 'Собрать отчёт', from: 'user' }]);
    const prepare = (extra = {}) => flow.prepare(s, { sources: [], criteria: ['Собрать отчёт'], paths: ['report.txt'],
      estimatedLines: 1, obvious: true, workspaceIds: [ws.id], ...extra });
    const begin = async () => {
      if (await flow.beginReview(s)) {
        const record = flow.state(s);
        for (let i = 0; i < record.reviewCount; i++) await flow.acceptReview(s, record.requirements.map(r => r.id),
          () => ({ id: 'reviewer-' + i, observed: true, family: 'family-' + i, providerSession: 'mock-' + i }));
      }
      return flow.beginVerify(s);
    };
    const finish = attempt => flow.verify(s, { id: attempt.id, outcome: 'passed',
      items: attempt.requirements.map(({ id }) => ({ id, projectCheck: true })) });
    return { s, flow, start, prepare, begin, finish, create, store, messages, sessions };
  }
  const snapshot = () => plainFolderEvidence(ws, cwd, config.git.excludeFromCommit, { files: true });
  return { temp, cwd, file, script, ws, state, session, snapshot };
}

test('plain snapshots cover new, deleted and modified files, bind the root and never follow a link', async t => {
  const { ws, cwd, file, temp, snapshot } = fixture(t);
  fs.writeFileSync(file, 'abc');
  fs.writeFileSync(path.join(cwd, '__proto__'), 'ok');
  const a = await snapshot();
  assert.equal(a.kind, 'plain');
  assert.equal(a.head, null);
  assert.equal(a.rootId, (await plainFolderIdentity(ws, cwd)).rootId);
  assert.ok(Object.hasOwn(a.files, '__proto__'));
  fs.writeFileSync(path.join(cwd, 'process.log'), 'ignored');
  assert.equal((await snapshot()).fingerprint, a.fingerprint);
  fs.writeFileSync(file, 'def');
  fs.mkdirSync(path.join(cwd, 'docs'));
  fs.writeFileSync(path.join(cwd, 'docs', 'план.md'), 'new');
  fs.unlinkSync(path.join(cwd, '__proto__'));
  const b = await snapshot();
  assert.deepEqual(plainChangedPaths(a, b).sort(), ['__proto__', 'docs/план.md', 'report.txt']);
  const outside = path.join(temp, 'other');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(cwd, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(snapshot(), { status: 409 });
  fs.unlinkSync(path.join(cwd, 'link'));
  fs.renameSync(cwd, path.join(temp, 'previous'));
  fs.mkdirSync(cwd);
  const swapped = await snapshot();
  assert.notEqual(swapped.rootId, b.rootId);
  assert.throws(() => plainChangedPaths(b, swapped), { status: 409 });
  fs.mkdirSync(path.join(cwd, '.git'));
  await assert.rejects(snapshot(), { status: 409 });
});

test('only an explicitly registered plain project can enter the native file workflow', async t => {
  const h = fixture(t);
  for (const kind of ['root', 'folder']) {
    h.ws.kind = kind;
    await assert.rejects(h.session(kind).start(), { status: 403 });
    const lead = h.session('lead-' + kind, true);
    await lead.start();
    await assert.rejects(lead.prepare(), { status: 400 });
  }
  delete h.ws.kind;
  const wrong = h.session('wrong');
  wrong.s.cwd = h.temp;
  await assert.rejects(wrong.start(), { status: 409 });
  const missing = h.session('missing');
  missing.s.workspaceId = 'unregistered';
  await assert.rejects(missing.prepare({ workspaceIds: [] }), { status: 403 });
  const w = h.session('changed');
  await w.start();
  fs.writeFileSync(h.file, 'changed before preparation');
  await assert.rejects(w.prepare(), { status: 409 });
  assert.equal(fs.existsSync(path.join(h.cwd, '.git')), false);
});

test('native plain writer runs the configured check and invalidates accepted proof after a same-size edit', async t => {
  const h = fixture(t), w = h.session('writer');
  await w.start();
  await w.prepare();
  fs.writeFileSync(h.file, 'OK 1');
  const attempt = await w.begin();
  assert.equal(w.flow.state(w.s).reviewCount, 0);
  assert.equal(attempt.candidate.kind, 'plain');
  assert.equal(attempt.candidate.head, null);
  assert.equal(attempt.candidate.files, undefined);
  assert.equal(attempt.candidate.lines, undefined);
  assert.equal((await w.finish(attempt)).trust, 'local-check');
  assert.equal(h.state.receipts[0].fingerprint, attempt.candidate.fingerprint);
  assert.equal(h.state.receipts[0].code, 0);
  await w.create().readyToFinish(w.s);
  fs.writeFileSync(h.file, 'OK 2');
  await assert.rejects(w.flow.readyToFinish(w.s), { status: 409 });
  assert.equal(w.flow.state(w.s).verification, null);
  assert.equal(fs.existsSync(path.join(h.cwd, '.git')), false);
});

test('plain review uses both file versions and preserves explicit, binary and permission review', async t => {
  for (const [file, before, after, required, expected] of [
    ['report.txt', 'x\n'.repeat(10), 'y\n'.repeat(10), false, 0],
    ['report.txt', 'x\n'.repeat(20), 'y', false, 1],
    ['report.txt', 'old', 'new', true, 1],
    ['binary.bin', 'old', 'a\0b', false, 1],
    ['permissions.json', '{}', '{"admin":true}', false, 2],
  ]) {
    const h = fixture(t), w = h.session('writer');
    fs.writeFileSync(path.join(h.cwd, file), before);
    await w.start();
    await w.prepare({ paths: [file], reviewRequired: required });
    fs.writeFileSync(path.join(h.cwd, file), after);
    await w.flow.beginReview(w.s);
    assert.equal(w.flow.state(w.s).reviewCount, expected, file);
  }
});

test('a queued check cannot run in a replacement folder with identical files', async t => {
  const h = fixture(t), w = h.session('writer');
  fs.writeFileSync(h.file, 'OK');
  fs.writeFileSync(h.script, "require('node:fs').writeFileSync('unexpected', 'started')");
  await w.start();
  await w.prepare();
  const attempt = await w.begin();
  w.sessions.integrationExecution = (_s, _id, _valid, run) => {
    fs.renameSync(h.cwd, path.join(h.temp, 'old'));
    fs.mkdirSync(h.cwd);
    fs.writeFileSync(h.file, 'OK');
    return run();
  };
  await assert.rejects(w.finish(attempt), { status: 409 });
  assert.equal(fs.existsSync(path.join(h.cwd, 'unexpected')), false);
  assert.equal(w.flow.state(w.s).verification, null);
});

test('a stale dependency or a changed read-only tree cannot start a verification', async t => {
  const h = fixture(t);
  const node = { plainBaseline: await h.snapshot(), access: 'write', writePaths: ['report.txt'] };
  fs.writeFileSync(h.file, 'changed before worker admission');
  const writer = h.session('writer', false, node);
  await writer.start();
  await assert.rejects(writer.prepare(), /Входной снимок/);
  const reader = h.session('reader');
  reader.s.readOnly = true;
  await reader.start();
  await reader.prepare();
  fs.writeFileSync(h.file, 'different');
  await assert.rejects(reader.begin(), /на чтение/);
  assert.equal(h.state.receipts.length, 0);
});

test('plain observations bind an actual file read to the current attempt without a project command', async t => {
  const h = fixture(t), w = h.session('reader');
  h.state.command = null;
  fs.writeFileSync(h.file, 'OK');
  Object.assign(w.s, { turnCount: 1, mcpLease: { id: 'local' } });
  await w.start();
  await w.prepare();
  const attempt = await w.begin();
  const input = { path: h.file };
  w.flow.expect(w.s, { id: attempt.id, requirementId: 'task:1', tool: 'read_file', input,
    expect: { path: ['$text'], op: 'equals', value: 'OK' } });
  w.messages.push({ id: 'read', sessionId: w.s.id, turn: w.s.turnCount, at: Date.now(), kind: 'tool',
    tool: { name: 'read_file', status: 'ok', evidenceLease: 'local', input, output: fs.readFileSync(h.file, 'utf8') } });
  const report = await w.flow.verify(w.s, { id: attempt.id, outcome: 'passed', items: [{ id: 'task:1', evidence: ['read'] }] });
  assert.equal(report.trust, 'observed-tools');
  await w.flow.readyToFinish(w.s);
  fs.mkdirSync(path.join(h.cwd, '.git'));
  await assert.rejects(w.flow.readyToFinish(w.s), { status: 409, message: /Git/ });
  assert.equal(w.flow.state(w.s).phase, 'blocked');
  assert.equal(w.flow.state(w.s).verification, null);
});

test('missing evidence, a failing check and edits during the check cannot become success', async t => {
  const h = fixture(t);
  fs.writeFileSync(h.file, 'bad');
  const w = h.session('writer');
  await w.start();
  await w.prepare();
  const attempt = await w.begin();
  const result = await w.finish(attempt);
  assert.notEqual(result.outcome, 'passed');
  assert.equal(h.state.receipts[0].code, 7);
  await assert.rejects(w.flow.readyToFinish(w.s), { status: 409 });
  const other = h.session('next');
  await other.start();
  await other.prepare();
  fs.writeFileSync(h.script, "require('node:fs').writeFileSync('report.txt', 'OK')");
  await assert.rejects(other.finish(await other.begin()), { status: 409, message: /изменился во время проверки/ });
  assert.equal(other.flow.state(other.s).verification, null);
  h.state.command = null;
  const noCheck = h.session('no-check');
  await noCheck.start();
  await noCheck.prepare();
  await assert.rejects(noCheck.finish(await noCheck.begin()), { status: 409, message: /не подтверждён/ });
});

test('a plain native plan accepts a contiguous write/read/write chain and rechecks every receipt and the final files', async t => {
  const h = fixture(t), lead = h.session('lead', true);
  const task = 'Собрать отчёт';
  const coverage = { requirements: [{ id: 'report', criterion: task, sourceRefs: [{ messageId: 'm1', fromLine: 1, toLine: 1 }] }] };
  const workScope = [{ workspaceId: h.ws.id, access: 'write', reason: 'Локальная папка', writePaths: ['report.txt'], criteria: [task] }];
  lead.store.db.prefs = { workAreaDefault: 'Документация' };
  await lead.start();
  await assert.rejects(lead.prepare({ coverage }), /workScope/);
  await lead.prepare({ coverage, workScope });
  const binding = await plainFolderIdentity(h.ws);
  const node = (id, dependencies, access = 'write') => ({ id, workspaceId: h.ws.id, state: 'accepted', access, dependencies,
    goal: task, acceptance: [task], ...(access === 'write' && { writePaths: ['report.txt'], requirementIds: ['report'] }) });
  async function writer(id, dependencies) {
    const w = h.session(id);
    const plainBaseline = await h.snapshot();
    Object.assign(w.s, { plainRootId: binding.rootId, writerRoot: binding.tree });
    await w.start();
    await w.prepare();
    fs.writeFileSync(h.file, 'OK ' + id);
    await w.finish(await w.begin());
    const { verification: proof } = await w.flow.readyToFinish(w.s);
    assert.equal(proof.integrationCheck.commandDigest.length, 64);
    return { ...node(id, dependencies), plainBaseline,
      evidence: { candidates: [proof.candidate], trust: proof.trust, checks: [...proof.items, proof.integrationCheck] } };
  }
  const first = await writer('first', []);
  const read = { ...node('read', ['first'], 'read'), plainBaseline: await plainFolderEvidence(h.ws, h.cwd),
    evidence: { candidates: first.evidence.candidates } };
  const last = await writer('last', ['read']);
  const plan = h.state.plan = { id: 'p', revision: 1, nodes: [last, read, first], baselines: { [h.ws.id]: binding } };
  assert.notEqual(first.evidence.candidates[0].fingerprint, last.evidence.candidates[0].fingerprint);
  const attempt = await lead.begin();
  const { trees } = lead.flow.state(lead.s).verification;
  assert.equal(trees.length, 1);
  assert.equal(trees[0].fingerprint, last.evidence.candidates[0].fingerprint);
  assert.equal((await lead.finish(attempt)).trust, 'accepted-results');
  await lead.flow.readyToFinish(lead.s);
  assert.equal(h.state.receipts.length, 2);
  const altered = patch => ({ ...plan, nodes: [{ ...last, ...patch }, read, first] });
  assert.throws(() => finalPlainCandidate(altered({ dependencies: [] }), h.ws), { status: 409 });
  assert.throws(() => finalPlainCandidate(altered({ plainBaseline: first.plainBaseline }), h.ws), { status: 409 });
  assert.throws(() => finalPlainCandidate(altered({ dependencies: ['last'] }), h.ws), { status: 409 });
  assert.throws(() => finalPlainCandidate(altered({ evidence: { candidates: first.evidence.candidates } }), h.ws), { status: 409 });
  const receipt = first.evidence.checks.pop();
  await assert.rejects(lead.flow.readyToFinish(lead.s), /Проверка проекта/);
  first.evidence.checks.push(receipt);
  h.state.command += ' --changed';
  await assert.rejects(lead.flow.readyToFinish(lead.s), /Проверка проекта/);
  h.state.command = h.state.command.slice(0, -10);
  fs.writeFileSync(h.file, 'OK next');
  await assert.rejects(lead.flow.readyToFinish(lead.s), /после приёмки/);
});

test('dependency trees stay outside snapshots, explicit paths and observation probes are refused', async t => {
  const h = fixture(t);
  const expected = await h.snapshot();
  for (const dir of ['node_modules', 'backend/.venv', 'nested/app/node_modules']) {
    const folder = path.join(h.cwd, dir);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'huge'), '');
    fs.truncateSync(path.join(folder, 'huge'), 64 * 1024 * 1024 + 1);
    assert.ok(isPlainExcluded(dir + '/'));
    assert.throws(() => assertPlainPaths([dir + '/secret.js']), { status: 409 });
  }
  assert.equal((await h.snapshot()).fingerprint, expected.fingerprint);
  for (const name of ['node_modules.ts', '.venv-local', 'vendor', 'dist', 'build']) fs.writeFileSync(path.join(h.cwd, name), 'source');
  const included = await h.snapshot();
  assert.equal(Object.keys(included.files).length, 5);
  const w = h.session('worker');
  await w.start();
  for (const file of ['backend/.venv/huge', 'node_modules/huge', path.join(h.cwd, 'nested/app/node_modules/huge'), 'process.log']) {
    await assert.rejects(w.prepare({ paths: [file] }), /не входит/);
  }
  const lead = h.session('lead', true);
  await lead.start();
  await assert.rejects(lead.prepare({ workScope: [{ workspaceId: h.ws.id, access: 'write', writePaths: ['backend/.venv/new.txt'],
    criteria: ['Собрать отчёт'], reason: 'Несопоставимая область' }] }), /не входит/);
  fs.writeFileSync(path.join(h.cwd, 'backend/.venv/source.md'), '- Сформировать отчёт');
  await assert.rejects(w.prepare({ sources: [{ kind: 'sa', path: 'backend/.venv/source.md' }] }), { status: 400 });
  fs.mkdirSync(path.join(h.cwd, 'cache'));
  fs.writeFileSync(path.join(h.cwd, 'cache/source.md'), '- Сформировать отчёт');
  await assert.rejects(w.prepare({ sources: [{ kind: 'sa', path: 'cache/source.md' }] }), { status: 409, message: /не входит/ });
  await w.prepare();
  const attempt = await w.begin();
  assert.throws(() => w.flow.expect(w.s, { id: attempt.id, requirementId: 'task:1', tool: 'read_file',
    input: { path: 'backend/.venv/huge' }, expect: { path: ['$text'], op: 'contains', value: 'passed' } }), /не входит/);
});

test('snapshot limits reject incomplete evidence instead of truncating the project', async t => {
  const h = fixture(t);
  fs.writeFileSync(h.file, '');
  fs.truncateSync(h.file, 64 * 1024 * 1024);
  assert.ok((await h.snapshot()).fingerprint);
  fs.appendFileSync(h.file, '!');
  await assert.rejects(h.snapshot(), { status: 409, message: /64 МиБ/ });
  const original = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (dir, ...args) =>
    dir === h.cwd ? Array.from({ length: 50001 }, (_, i) => String(i)) : original(dir, ...args));
  await assert.rejects(h.snapshot(), { status: 409, message: /50 000/ });
});

test('snapshot and explicit access agree for case aliases, custom directory exclusions and similar names', async t => {
  const h = fixture(t);
  const exclude = ['cache/', '*.LOG'];
  for (const file of ['CACHE/file', 'CACHE-notes/file', 'src/Run.log', 'src/.VENv/item', 'src/Node_Modules/item']) {
    fs.mkdirSync(path.dirname(path.join(h.cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(h.cwd, file), 'test');
  }
  const { files } = await plainFolderEvidence(h.ws, h.cwd, exclude, { files: true });
  assert.ok(Object.hasOwn(files, 'CACHE-notes/file'));
  for (const file of ['CACHE/file', 'src/Run.log', 'src/.VENv/item', 'src/Node_Modules/item']) {
    const excluded = process.platform === 'win32';
    assert.equal(isPlainExcluded(file, exclude), excluded);
    assert.equal(isPlainExcluded(file.replaceAll('/', '\\'), exclude), excluded);
    assert.equal(Object.hasOwn(files, file), !excluded);
  }
  assert.ok(isPlainExcluded('cache/file', ['cache/']));
  assert.ok(isPlainExcluded('src/nested/file', ['src/nested/']));
  assert.ok(!isPlainExcluded('src/cache/file', ['cache/']));
});
