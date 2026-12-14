import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOrchestration } from '../server/orchestration.js';
import { createTasks } from '../server/tasks.js';

function fixture(t) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'harness-reads-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), tmp);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cwd = path.join(root, 'project'), dataDir = path.join(root, 'runtime');
  fs.mkdirSync(cwd);
  fs.mkdirSync(dataDir);
  const actor = { id: 'chat', agent: 'demo', kind: 'chat', role: 'solo', status: 'running', cwd, workspaceId: 'ws' };
  const db = { sessions: [actor], workspaces: [{ id: 'ws', path: cwd, isGit: false }], tasks: [], seq: { task: 0 }, notifications: [] };
  const store = { dataDir, db, save() {} }, bus = { send() {} };
  const sessions = { hooks: {}, find: id => db.sessions.find(s => s.id === id) };
  const config = { dataDir, agents: { demo: { launcher: 'mock' } }, orchestration: {} };
  const tasks = createTasks({ store, bus });
  const api = createOrchestration({ config, store, bus, tasks, sessions });
  t.after(() => api.closeWaits());
  const call = (name, args, allowed) => api.call(name, args, actor.id, true, allowed);
  const read = (args, allowed) => call('workspace_ops', { action: 'read', path: 'a.txt', ...args }, allowed);
  return { actor, tasks, call, read, cwd, db, sessions };
}

test('task_list brief keeps filters and scope, and task_get restores the full card', async t => {
  const { actor, tasks, call } = fixture(t);
  const description = 'Требования к расчёту. '.repeat(200);
  tasks.create({ title: 'Тариф', workspaceId: 'ws', externalId: 'BILL-12', description });
  tasks.create({ title: 'Итог', deps: ['T-1'] });
  const [full] = await call('task_list', { ready: true });
  assert.equal(full.description, description);
  assert.deepEqual(await call('task_list', { brief: false, ready: true }), [full]);
  const brief = await call('task_list', { brief: true, ready: true });
  assert.deepEqual(brief, [{ id: 'T-1', key: 'BILL-12', title: 'Тариф', workspaceId: 'ws', status: 'todo' }]);
  assert.deepEqual(await call('task_get', { id: brief[0].id }), full);
  assert.equal((await call('task_list', { brief: true }))[1].key, 'T-2');
  assert.deepEqual(await call('task_list', { brief: true, status: 'done' }), []);
  actor.plan = { planId: 'expired', nodeId: 'old' };
  assert.deepEqual(await call('task_list', { brief: true }), []);
  await assert.rejects(call('task_get', { id: full.id }), { status: 403 });
});

test('if_read skips only identical reads and preserves the default response and full Base64', async t => {
  const { cwd, read } = fixture(t);
  const file = path.join(cwd, 'a.txt');
  const content = 'Кириллица 🎯\n'.repeat(500);
  fs.writeFileSync(file, content);
  const first = await read({ if_read: 'new' });
  assert.match(first.readId, /^[a-f0-9]{64}$/);
  assert.equal(first.content, content);
  assert.deepEqual(await read({ encoding: 'utf8', if_read: first.readId }), { unchanged: true, version: first.version });
  assert.deepEqual(await read(), { content, version: first.version });
  const encoded = await read({ encoding: 'base64', if_read: first.readId });
  assert.equal(encoded.content, Buffer.from(content).toString('base64'));
  assert.notEqual(encoded.readId, first.readId);
  const binary = Buffer.alloc(65536);
  fs.writeFileSync(file, binary);
  await assert.rejects(read({ if_read: first.readId }), { status: 400 });
  const next = await read({ encoding: 'base64', if_read: encoded.readId });
  assert.equal(next.content, binary.toString('base64'));
  assert.notEqual(next.readId, encoded.readId);
  assert.deepEqual(await read({ encoding: 'base64', if_read: next.readId }), { unchanged: true, version: next.version });
  assert.deepEqual(await read({ encoding: 'base64' }), { content: next.content, version: next.version });
});

test('if_read is scoped to the authorized workspace, zone and path and never authorizes other actions', async t => {
  const { cwd, actor, read, call } = fixture(t);
  const { temporary } = await call('workspace_ops', { action: 'areas' });
  for (const file of [path.join(cwd, 'a.txt'), path.join(cwd, 'b.txt'), path.join(temporary, 'a.txt')]) fs.writeFileSync(file, 'abc');
  const { readId } = await read({ if_read: 'new' });
  const args = { if_read: readId };
  for (const other of [{ path: 'b.txt' }, { zone: 'temp' }]) {
    const result = await read({ ...other, ...args });
    assert.equal(result.content, 'abc');
    assert.notEqual(result.readId, readId);
  }
  await assert.rejects(read({ ...args, path: '../a.txt' }), { status: 403 });
  await assert.rejects(read({ ...args, action: 'stat' }), { status: 400 });
  await assert.rejects(read({ if_read: 'bogus' }), { status: 400 });
  let valid = true;
  await assert.rejects(read(args, () => { const allowed = valid; valid = false; return allowed; }), { status: 403 });
  actor.workspaceId = 'second';
  assert.equal((await read(args)).content, 'abc');
  actor.status = 'stopped';
  await assert.rejects(read(args), { status: 403 });
});

test('a matching readId cannot override revoked project access in the shared folder', async t => {
  const { actor, read, cwd, db, sessions } = fixture(t);
  Object.assign(actor, { atRoot: true, cwd: path.dirname(cwd), workspaceId: 'root', role: 'coordinator' });
  sessions.rootShellAllowed = () => true;
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'abc');
  const file = 'project/a.txt';
  const { readId } = await read({ path: file, if_read: 'new' });
  let checks = 0;
  await assert.rejects(read({ path: file, if_read: readId }, () => {
    if (++checks === 2) db.prefs = { agentAccessByWorkspace: { ws: { trusted: false } } };
    return true;
  }), { status: 403 });
});
