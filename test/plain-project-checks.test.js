import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';
import { createWorkspaceOperations, workspaceFenced } from '../server/workspace-operations.js';
import { plainFolderIdentity } from '../server/plain-folder-evidence.js';

test('only registered projects can configure and run a check, including a promoted plain folder', async t => {
  const root = tmpDir();
  const cwd = path.join(root, 'notes');
  fs.mkdirSync(cwd);
  const h = await startTestServer({ workspaces: { root } });
  t.after(async () => { await h.close(); rmrf(root); });
  const folder = (await h.api('POST', '/api/workspaces', { path: cwd, kind: 'folder' })).body;
  const shared = (await h.api('GET', '/api/state')).body.workspaces.find(w => w.kind === 'root');
  const save = (id, value) => h.api('PUT', '/api/settings', { checks: { byWorkspace: { [id]: value } } });
  const run = (workspaceId, command) => h.api('POST', '/api/checks/run', { workspaceId, command });
  const cmd = 'node -e "console.log(42)"';
  for (const id of [shared.id, folder.id, 'missing']) {
    assert.equal((await save(id, cmd)).status, 400);
    assert.equal((await run(id, cmd)).status, 404);
  }
  const project = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  assert.equal(project.id, folder.id);
  assert.equal(project.isGit, false);
  assert.equal((await save(project.id, cmd)).body.checks.byWorkspace[project.id], cmd);
  const mixed = await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [shared.id]: cmd, [project.id]: null } } });
  assert.equal(mixed.status, 400);
  assert.equal((await h.api('GET', '/api/settings')).body.checks.byWorkspace[project.id], cmd);
  const settings = () => h.api('GET', '/api/projects/settings?workspaceId=' + project.id).then(r => r.body.projects[0]);
  assert.equal((await settings()).check.effective, cmd);
  const result = await run(project.id);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.state, 'passed');
  assert.equal(result.body.output.trim(), '42');
  assert.equal(result.body.head, null);
  assert.equal((await settings()).check.lastRun.state, 'passed');
  const change = await run(project.id, 'node -e "require(\'fs\').writeFileSync(\'changed.txt\',\'new\')"');
  assert.equal(change.body.state, 'stale');
  assert.equal(change.body.ok, false);
  assert.equal((await save(project.id, null)).body.checks.byWorkspace[project.id], undefined);
  assert.equal((await settings()).check.override, null);
  assert.equal(fs.existsSync(path.join(cwd, '.git')), false);
});

test('a plain writer checks one attempt, respects write scope and rejects a replaced root', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  const ws = { id: 'plain', path: root, isGit: false };
  const actor = { id: 'worker', workspaceId: ws.id, plan: { planId: 'p', nodeId: 'n', attemptId: '1' } };
  const store = { dataDir: dir, db: { workspaces: [ws] }, commitDb() {} };
  const ctx = { plainWorkspace: ws, plainRootId: (await plainFolderIdentity(ws)).rootId, root, git: false,
    check: true, write: true, allows: file => file === 'allowed.txt', timeoutMs: 5000, excludeFromCommit: ['cache/'] };
  let runs = 0;
  const sessions = {
    hooks: {}, withWorkerWait: (_, fn) => fn(),
    async integrationExecution(_, id, valid, run) {
      assert.ok(valid());
      runs++;
      return run();
    },
  };
  const operate = createWorkspaceOperations({ store, sessions, authorize: () => ctx, configuredCheck: () => 'node -e "console.log(23)"' });
  const call = (action, data) => operate(actor, { action, ...data });
  assert.equal(workspaceFenced({ role: 'solo', cwd: root }), false);
  assert.equal(workspaceFenced({ role: 'worker', plainRootId: ctx.plainRootId }), true);
  const write = { path: 'allowed.txt', text: 'one' };
  await assert.rejects(call('git_status'), { status: 403 });
  await assert.rejects(call('write', { ...write, path: 'other.txt' }), { status: 403 });
  await assert.rejects(call('write', { ...write, temporary: true }), { status: 403 });
  const saved = await call('write', write);
  assert.equal((await call('read', { path: write.path })).content, 'one');
  const { id } = await call('check_start');
  assert.equal((await call('check_start')).id, id);
  const checked = await call('check_wait', { id });
  assert.equal(checked.state, 'passed');
  assert.equal(checked.head, null);
  assert.equal(checked.output.trim(), '23');
  assert.equal(runs, 1);
  assert.equal(store.db.publicationChecks, undefined);
  fs.mkdirSync(path.join(root, 'cache'));
  fs.writeFileSync(path.join(root, 'cache/out'), 'ignored');
  assert.equal((await call('check_status', { id })).state, 'passed');
  await call('write', { ...write, version: saved.version, text: 'two' });
  assert.equal((await call('check_status', { id })).state, 'stale');
  actor.plan.attemptId = '2';
  await assert.rejects(call('check_status', { id }), { status: 404 });
  delete actor.plan;
  Object.assign(actor, { role: 'worker', plainRootId: ctx.plainRootId });
  const direct = await call('check_start');
  assert.notEqual(direct.id, id);
  assert.equal((await call('check_wait', { id: direct.id })).state, 'passed');
  assert.equal(runs, 2);
  fs.renameSync(root, path.join(dir, 'saved'));
  fs.mkdirSync(root);
  await assert.rejects(call('write', write), { status: 409 });
  await assert.rejects(call('check_start'), { status: 409 });
  assert.equal(runs, 2);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('managed plain reads, listing and writes use the snapshot exclusions even without a write claim', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const root = path.join(dir, 'project');
  const src = path.join(root, 'src');
  fs.mkdirSync(src, { recursive: true });
  const ws = { id: 'plain', path: root, isGit: false };
  const { rootId } = await plainFolderIdentity(ws);
  const store = { dataDir: dir, db: { workspaces: [ws] }, commitDb() {} };
  const actor = { id: 'worker', role: 'worker', workspaceId: ws.id, plainRootId: rootId };
  const ctx = { root, git: false, write: false, excludeFromCommit: ['cache/'], allows: () => true };
  const run = createWorkspaceOperations({ store, authorize: () => ctx });
  for (const name of ['src/node_modules', 'src/.venv', 'cache', 'src/node_modules_notes']) {
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, 'item'), 'x');
  }
  const link = path.join(src, 'alias');
  fs.symlinkSync(path.join(src, 'node_modules'), link, process.platform === 'win32' ? 'junction' : 'dir');
  const list = async p => (await run(actor, { action: 'list', path: p })).entries.map(item => item.name);
  assert.deepEqual(await list('.'), ['src']);
  assert.deepEqual(await list('src'), ['node_modules_notes']);
  await assert.rejects(list('src/node_modules'), { status: 409 });
  await assert.rejects(run(actor, { action: 'stat', path: 'cache' }), { status: 409 });
  if (process.platform === 'win32') await assert.rejects(run(actor, { action: 'read', path: 'CACHE/item' }), { status: 409 });
  await assert.rejects(run(actor, { action: 'search', path: 'src/.venv/item', text: 'x' }), { status: 409 });
  for (const file of ['src/node_modules/item', 'src\\.venv\\item', 'cache/item', 'src/alias/item']) {
    await assert.rejects(run(actor, { action: 'read', path: file }), e => [403, 409].includes(e.status));
  }
  assert.equal((await run(actor, { action: 'read', path: 'src/node_modules_notes/item' })).content, 'x');
  const ordinary = { id: 'chat', role: 'solo', workspaceId: ws.id };
  assert.equal((await run(ordinary, { action: 'read', path: 'src/.venv/item' })).content, 'x');
  Object.assign(ctx, { plainWorkspace: ws, plainRootId: rootId, write: true });
  for (const p of ['src/node_modules/new', 'cache/new', 'src/alias/new']) {
    await assert.rejects(run(actor, { action: 'write', path: p, text: 'blocked' }), e => [403, 409].includes(e.status));
    assert.ok(!fs.existsSync(path.join(root, p)));
  }
});

test('a mock ACP plan checks the same plain paths for permissions and file reads', async t => {
  const dir = tmpDir();
  const root = path.join(dir, 'project');
  fs.mkdirSync(path.join(root, '.venv'), { recursive: true });
  fs.writeFileSync(path.join(root, '.venv/item'), 'hidden');
  fs.writeFileSync(path.join(root, 'item'), 'visible');
  const fixture = path.join(dir, 'provider.mjs');
  const result = path.join(dir, 'observed.json');
  fs.writeFileSync(fixture, String.raw`
    import fs from 'node:fs';
    import { createInterface } from 'node:readline';
    const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    const pending = new Map();
    let serial = 0;
    const ask = (method, params) => new Promise(resolve => {
      const id = 'q' + ++serial;
      pending.set(id, resolve);
      send({ id, method, params });
    });
    createInterface({ input: process.stdin }).on('line', async line => {
      const { id, method, params, result, error } = JSON.parse(line);
      if (!method) return pending.get(id)?.(result ?? error);
      if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      if (method === 'session/new') return send({ id, result: { sessionId: 'fixture' } });
      if (method !== 'session/prompt') return id !== undefined && send({ id, result: {} });
      const sessionId = params.sessionId;
      const rows = [];
      for (const path of ['item', '.venv/item']) {
        const permission = await ask('session/request_permission', { sessionId, toolCall: {
          toolCallId: 'p' + serial, _meta: { toolName: 'read_file' }, rawInput: { path },
        }, options: [{ optionId: 'once', kind: 'allow_once' }] });
        const read = await ask('fs/read_text_file', { sessionId, path });
        rows.push({ permission: permission.outcome, read });
      }
      fs.writeFileSync(process.env.TEST_RESULT, JSON.stringify(rows));
      send({ id, result: { stopReason: 'end_turn' } });
    });
  `);
  const h = await startTestServer({ agents: { fixture: { launcher: 'mock', transport: 'acp', acpClientFs: true,
    command: [process.execPath, fixture], approvalMode: 'auto', approvalModes: ['default', 'auto'], userHooks: false,
    env: { TEST_RESULT: result } } } });
  t.after(async () => { await h.close(); rmrf(dir); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: root });
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', approvalMode: 'auto', cwd: root });
  const plan = await h.api('POST', '/api/agent/submit_plan', { nodes: [
    { id: 'read', goal: 'Inspect item', workspaceId: ws.id, access: 'read', acceptance: ['read'] },
  ] }, { 'x-harness-session': lead.id });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const [allowed, denied] = await waitFor(() => fs.existsSync(result) && JSON.parse(fs.readFileSync(result, 'utf8')));
  assert.equal(allowed.permission.optionId, 'once');
  assert.equal(allowed.read.content, 'visible');
  assert.equal(denied.permission.outcome, 'cancelled');
  assert.ok(denied.read.code && !denied.read.content, JSON.stringify(denied));
});
