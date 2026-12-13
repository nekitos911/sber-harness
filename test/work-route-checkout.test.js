import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createStore } from '../server/store.js';
import { createWorkRouting } from '../server/work-routing.js';
import { plainFolderEvidence } from '../server/plain-folder-evidence.js';
import { createOrchestration } from '../server/orchestration.js';
import { turnWorkBrief, TURN_BRIEF_BYTES } from '../server/work-brief.js';
import { tmpDir, rmrf, makeRepo, gitIn, startTestServer } from './helpers.js';

function fixture(t) {
  const dir = tmpDir();
  const root = { id: 'root', kind: 'root', path: dir, name: 'projects' };
  const repos = ['w_a', 'w_b'].map(id => ({ id, name: 'service', path: makeRepo(path.join(dir, id)), isGit: true }));
  const config = { defaultAgent: 'mock', agents: { mock: { launcher: 'mock' } }, git: {}, orchestration: { strategy: 'adaptive' } };
  const load = () => createStore(path.join(dir, 'data'));
  let store = load();
  t.after(() => { store.close(); rmrf(dir); });
  store.db.workspaces.push(root, ...repos);
  const sent = [];
  const find = id => store.db.sessions.find(s => s.id === id);
  const sessions = {
    hooks: {}, find, get: find, cliLive: () => false, isRunning: () => false, note() {},
    resolveAgent: () => ({ agentCfg: config.agents.mock }),
    update: (id, fields) => Object.assign(find(id), fields),
    create() { assert.fail('unexpected session launch'); },
    deliver(id, input) { sent.push({ id, input }); },
  };
  const add = (id, ws = root) => {
    const s = { id, kind: 'chat', agent: 'mock', role: 'solo', cwd: ws.path, workspaceId: ws.id, turnCount: 0 };
    store.db.sessions.push(s);
    return s;
  };
  const router = () => createWorkRouting({ store, config, sessions });
  return { root, repos, add, find, router, sent, config, sessions, get store() { return store; },
    restart() { store.commitDb(); store.close(); store = load(); } };
}

test('root questions, local edits and multi-repo delegation keep separate admission policies', async t => {
  const h = fixture(t);
  const routing = h.router();
  const open = (id, input, ids) => routing.open(h.root, input, {}, { workspaceIds: ids }, h.add(id));
  const q = await open('q', 'Как устроен кеш?', ['w_a']);
  assert.equal(q.routing.strategy, 'direct');
  assert.equal(routing.writerApproval(q.session, 'w_a'), null);
  const one = await open('one', 'Исправь опечатку', ['w_a']);
  assert.equal(one.routing.executionMode, 'solo');
  assert.equal(one.session.readOnly, true);
  assert.ok(routing.writerApproval(one.session, 'w_a'));
  assert.equal(routing.writerApproval(one.session, 'w_b'), null);
  const both = await open('both', 'Обнови контракт сервисов', ['w_a', 'w_b']);
  assert.equal(both.routing.executionMode, 'team');
  assert.equal(both.routing.strategy, 'delegate');
  assert.equal(h.sent.length, 3);
});

test('a registered plain project keeps its physical binding across restart and refuses a replacement folder', async t => {
  const h = fixture(t);
  const dir = path.join(h.root.path, 'manual');
  fs.mkdirSync(dir);
  const ws = { id: 'w_manual', name: 'manual', path: dir, isGit: false };
  h.store.db.workspaces.push(ws, { ...ws, id: 'w_transient', kind: 'folder' });
  const router = h.router();
  const { session, routing } = await router.open(h.root, 'Обнови документацию', {}, { workspaceIds: [ws.id] }, h.add('plain-lead'));
  assert.equal(routing.state, 'ready');
  assert.ok(router.writerApproval(session, ws.id));
  assert.equal(router.writerApproval(session, 'w_transient'), null);
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);
  session.turnCount = 1;
  h.restart();
  const resume = text => h.router().open(h.root, text, {}, { workRunId: routing.id });
  assert.equal((await resume('Продолжи работу')).session.id, session.id);
  fs.renameSync(dir, dir + '-original');
  fs.mkdirSync(dir);
  await assert.rejects(resume('Продолжи исправление'), { status: 409 });
  assert.equal(h.sent.length, 2);
});

test('resume verifies the last linked plain snapshot without declaring the first author stale', async t => {
  const h = fixture(t);
  const cwd = path.join(h.root.path, 'manual');
  fs.mkdirSync(cwd);
  const ws = { id: 'w_manual', name: 'manual', path: cwd, isGit: false };
  h.store.db.workspaces.push(ws);
  const router = h.router();
  const { session, routing } = await router.open(h.root, 'Обнови документацию', {}, { workspaceIds: [ws.id] }, h.add('lead'));
  session.turnCount = 1;
  const file = path.join(cwd, 'doc.md');
  const snapshot = async () => ({ cwd, ...await plainFolderEvidence(ws, cwd) });
  const before = await snapshot();
  fs.writeFileSync(file, 'One');
  const first = await snapshot();
  fs.writeFileSync(file, 'Two');
  const second = await snapshot();
  const writer = (id, dependencies, plainBaseline, candidate) => ({
    id, workspaceId: ws.id, access: 'write', state: 'accepted', acceptance: [id], dependencies,
    plainBaseline, evidence: { candidates: [candidate] },
  });
  h.store.db.orchestrationPlans = { docs: { id: 'docs', owner: session.id, revision: 1,
    baselines: h.store.db.workRuns[routing.id].workspaceBindings,
    nodes: [writer('one', [], before, first), writer('two', ['one'], first, second)] } };
  const resume = async text => {
    await router.open(h.root, text, {}, { workRunId: routing.id });
    return router.inspect(routing.id).reconciliation.invalidated;
  };
  assert.deepEqual(await resume('Продолжи работу'), []);
  h.store.db.prefs = { checksByWorkspace: { [ws.id]: 'node -v' } };
  assert.deepEqual(await resume('Сверь актуальность проверок'), ['one', 'two']);
  h.store.db.prefs = {};
  fs.writeFileSync(file, 'Drift');
  assert.deepEqual(await resume('Ещё раз сверь результат'), ['one', 'two']);
});

test('Home accepts a mixed group of Git and plain project cards, never a transient chat folder', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'git'));
  const dir = path.join(root, 'plain');
  fs.mkdirSync(dir);
  const h = await startTestServer({ workspaces: { root, repos: [repo, dir] } });
  t.after(async () => { await h.close(); rmrf(root); });
  const projects = (await h.api('GET', '/api/state')).body.workspaces.filter(w => !w.kind);
  assert.equal(projects.length, 2);
  const taskIds = [];
  for (const ws of projects) {
    const task = await h.api('POST', '/api/tasks', { title: 'Проверить ' + ws.name, workspaceId: ws.id });
    assert.equal(task.status, 200);
    taskIds.push(task.body.id);
  }
  const send = extra => h.api('POST', '/api/handoff', { input: 'Выполни обе задачи', taskIds, ...extra });
  const result = await send({});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.routing.executionMode, 'team');
  assert.deepEqual(result.body.routing.workspaceIds, projects.map(w => w.id));
  assert.equal((await send({ workspaceId: projects[0].id })).status, 409);
  const temp = path.join(root, 'temp');
  fs.mkdirSync(temp);
  const ws = (await h.api('POST', '/api/workspaces', { path: temp, kind: 'folder' })).body;
  const blocked = await h.api('POST', '/api/handoff', { input: 'Проверь папку', workspaceIds: [ws.id] });
  assert.equal(blocked.body.routing.state, 'selection_required');
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);
});

test('restart keeps solo steps and rejects a different checkout even under an exact run ID', async t => {
  const h = fixture(t);
  const owner = h.add('lead');
  const { routing } = await h.router().open(h.root, 'Исправь кеш', {}, { workspaceIds: ['w_a'] }, owner);
  Object.assign(owner, { turnCount: 1, planOpen: ['Проверить TTL', 'ghp_abcdefghijklmnopqrstuvwxyz'] });
  h.restart();
  const resume = text => h.router().open(h.root, text, {}, { workRunId: routing.id });
  const { session } = await resume('Доделай там всё оставшееся');
  assert.equal(session.workRoute.revision, 2);
  const brief = turnWorkBrief(session, [h.sent.at(-1).input], h.store.db, [], 2);
  assert.match(brief, /Проверить TTL/);
  assert.doesNotMatch(brief, /ghp_/);
  assert.ok(Buffer.byteLength(brief) <= TURN_BRIEF_BYTES);
  const otherTree = path.join(h.root.path, 'alternate');
  gitIn(h.repos[0].path, 'worktree', 'add', '-b', 'other', otherTree);
  h.store.db.workspaces.find(w => w.id === 'w_a').path = otherTree;
  await assert.rejects(resume('Продолжи работу'), { status: 409 });
  assert.equal(h.sent.length, 2);
});

test('project launch rejects ambiguous names, mismatched cards and busy checkouts before creating a worker', async t => {
  const h = fixture(t);
  const owner = h.add('project', h.repos[0]);
  const busy = h.add('busy', h.repos[0]);
  busy.status = 'running';
  const task = { id: 't', workspaceId: 'w_a' };
  const tasks = { find: id => id === task.id ? task : null, get: () => task };
  const api = createOrchestration({ config: h.config, store: h.store, sessions: h.sessions, tasks, bus: { send() {} } });
  const start = args => api.call('worker_start', { spec: 'edit', worktree: 'current', ...args }, owner.id);
  await assert.rejects(start({ workspace: 'SERVICE' }), /точный ID/);
  await assert.rejects(start({ workspace: 'w_b', task_id: 't' }), /репозиторием карточки/);
  await assert.rejects(start({ workspace: 'w_a' }), /занято другим чатом/);
  Object.assign(busy, { status: 'idle', bgShells: ['active'] });
  await assert.rejects(start({ workspace: 'w_a' }), /занято другим чатом/);
  assert.equal(h.sent.length, 0);
});
