import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t) {
  const root = tmpDir();
  const h = await startTestServer({ workspaces: { root, repos: [] }, agents: { mock: { userHooks: false, spawnGapMs: 0 } },
    checks: { maxRounds: 1 }, orchestration: { maxActiveWorkers: 4, maxWorkersPerTask: 3, review: { promptTemplate: '#reviewer round={round} approve-at=1' } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const api = async (route, args, actor, status = 200) => {
    const res = await h.api(!args ? 'GET' : route === 'settings' ? 'PUT' : 'POST', '/api/' + route, args,
      actor && { 'x-harness-session': actor.id });
    assert.equal(res.status, status, route + ' ' + JSON.stringify(res.body).slice(0, 400));
    return res.body;
  };
  const add = name => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'item.txt'), 'old');
    return api('workspaces', { path: dir });
  };
  const ws = await add('plain');
  assert.equal(ws.isGit, false);
  const open = (project = ws) => api('sessions', { kind: 'chat', agent: 'mock', cwd: project.path, role: 'coordinator' });
  const owner = await open();
  const tool = (name, args, status = 200, actor = owner) => api('agent/' + name, args, actor, status);
  const node = (id, access = 'read', goal = id + '\n#done ' + id) => ({ id, workspaceId: ws.id, access, goal, acceptance: ['verified'] });
  const plan = (actor = owner) => tool('plan_status', {}, 200, actor);
  const wait = (id, expected, actor) => waitFor(async () => {
    const n = (await plan(actor)).nodes.find(x => x.id === id);
    if (['blocked', 'failed', 'cancelled'].includes(n?.state) && n.state !== expected) assert.fail(JSON.stringify(n));
    return n?.state === expected && n;
  }, { timeout: 20000, what: id + ' ' + expected });
  const disk = () => { h.srv.flush(); return JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')); };
  return { root, ws, api, tool, open, owner, node, plan, wait, add, disk };
}

test('registered plain project reads, writes, verifies and revises without a branch or a second checkout', async t => {
  const { ws, api, tool, node, plan, wait, disk, open } = await setup(t);
  await api('settings', { checks: { byWorkspace: { [ws.id]: 'node -e "require(\'node:assert\').equal(require(\'node:fs\').readFileSync(\'item.txt\',\'utf8\'),\'new\')"' } } });
  const nodes = [node('inspect'), { ...node('edit', 'write', 'edit\n#hang 1800\n#done edited'), dependencies: ['inspect'] },
    { ...node('verify'), dependencies: ['edit'] }];
  const accepted = await tool('submit_plan', { nodes });
  const writer = await wait('edit', 'running');
  const live = (await api('state')).sessions.find(s => s.id === writer.sessionId);
  assert.equal(live.cwd, ws.path);
  assert.ok(!live.inWorktree && !live.worktreePath);
  assert.ok(!live.branch);
  assert.equal((await tool('inspect_context', { include_checks: true }, 200, live)).checks.required, true);
  await tool('inspect_context', { include_git: true }, 403, live);
  await tool('worktree_claim', { paths: ['src/node_modules/dependency'] }, 409, live);
  const claim = await tool('worktree_claim', { paths: ['item.txt'] }, 200, live);
  assert.equal(claim.ok, true);
  fs.writeFileSync(path.join(ws.path, 'item.txt'), 'new');
  await wait('verify', 'accepted');
  const stored = disk().orchestrationPlans[accepted.id];
  const [before, edit, after] = stored.nodes;
  assert.equal(before.evidence.candidates[0].fingerprint, edit.plainBaseline.fingerprint);
  assert.equal(edit.evidence.candidates[0].fingerprint, after.evidence.candidates[0].fingerprint);
  assert.notEqual(edit.plainBaseline.fingerprint, edit.evidence.candidates[0].fingerprint);
  assert.equal(edit.evidence.candidates[0].head, null);
  assert.equal(edit.evidence.checks[0].state, 'passed');
  assert.equal(edit.evidence.review, 'APPROVED');
  assert.equal((await tool('submit_plan', { nodes })).id, accepted.id);
  const revision = await tool('revise_plan', { revision: 1, nodes: [...nodes, { ...node('again'), dependencies: ['verify'] }] });
  assert.equal(revision.revision, 2);
  await wait('again', 'accepted');
  assert.equal((await plan()).nodes[1].sessionId, writer.sessionId);
  assert.deepEqual(fs.readdirSync(ws.path), ['item.txt']);
  const other = await open();
  const reuse = (status = 200) => tool('worker_start', { task_id: edit.taskId }, status, other);
  const acceptedAgain = await reuse();
  assert.equal(acceptedAgain.reused, true);
  assert.equal(acceptedAgain.id, writer.sessionId);
  fs.appendFileSync(path.join(ws.path, 'item.txt'), ' drift');
  await reuse(409);
  await tool('worker_done', { status: 'done', summary: 'Complete' }, 409);
});

test('work areas require explicit scope, reject widening and catch out-of-scope file changes', async t => {
  const { ws, api, tool, node, wait } = await setup(t);
  await api('settings', { orchestration: { workAreaDefault: 'General', workAreaByWorkspace: { [ws.id]: 'Docs' } },
    checks: { byWorkspace: { [ws.id]: 'node -v' } } });
  const inspected = await tool('inspect_context', { workspace_id: ws.id });
  assert.equal(inspected.facilities.workArea, 'Docs');
  const writePaths = ['item.txt'];
  const nodes = [{ ...node('edit', 'write', 'edit\n#hang 1200\n#done edited'), writePaths }];
  const workScope = [{ workspaceId: ws.id, access: 'write', reason: 'Edit project documentation', criteria: ['verified'], writePaths }];
  await tool('worker_start', { spec: 'Unscoped' }, 409);
  await tool('submit_plan', { nodes }, 409);
  await tool('submit_plan', { nodes, workScope });
  await wait('edit', 'running');
  await tool('revise_plan', { nodes: [{ ...nodes[0], writePaths: ['other.txt'] }], revision: 1 }, 403);
  fs.writeFileSync(path.join(ws.path, 'other.txt'), 'unexpected');
  assert.match((await wait('edit', 'blocked')).reason, /writePaths/);
});

test('one plain writer at a time per directory, another project can progress independently', async t => {
  const { ws, api, tool, node, plan, open, add, wait } = await setup(t);
  const peer = await open();
  const second = await add('other');
  const write = node('writer', 'write', 'Edit first project\n#hang 30000');
  await tool('submit_plan', { nodes: [write] });
  const first = await wait('writer', 'running');
  await tool('submit_plan', { nodes: [{ ...write, id: 'later', goal: 'Edit again\n#hang 30000' },
    { ...write, id: 'parallel', workspaceId: second.id, goal: 'Edit second project\n#hang 30000' }] }, 200, peer);
  const other = await wait('parallel', 'running', peer);
  const pending = (await plan(peer)).nodes[0];
  assert.equal(pending.state, 'pending');
  assert.equal(pending.waitReason, 'writer');
  const both = await waitFor(async () => {
    const { sessions } = await api('state');
    const pair = [first, other].map(n => sessions.find(s => s.id === n.sessionId));
    return pair.every(s => s.pid) && pair;
  });
  assert.deepEqual(both.map(s => s.cwd), [ws.path, second.path]);
  await api('sessions/' + first.sessionId + '/stop', {});
  await wait('later', 'running', peer);
  assert.equal((await api('state')).sessions.find(s => s.id === other.sessionId).pid, both[1].pid);
});

test('no change, altered reads and unsupported integration fail closed in a plain directory', async t => {
  const { ws, api, tool, node, open, wait } = await setup(t);
  await api('settings', { checks: { byWorkspace: { [ws.id]: 'node -v' } } });
  await tool('submit_plan', { nodes: [node('one', 'write'), node('two', 'write'),
    { ...node('merge', 'write'), kind: 'integration', dependencies: ['one', 'two'] }] }, 409);
  await tool('submit_plan', { nodes: [node('unchanged', 'write')] });
  assert.match((await wait('unchanged', 'blocked')).reason, /изменений/);
  const reader = await open();
  await tool('submit_plan', { nodes: [node('inspect', 'read', 'read\n#hang 1100\n#done inspected')] }, 200, reader);
  await wait('inspect', 'running', reader);
  fs.unlinkSync(path.join(ws.path, 'item.txt'));
  assert.match((await wait('inspect', 'blocked', reader)).reason, /Снимок чтения/);
});

test('mixed plan preserves Git worktree isolation and the registered folder path', async t => {
  const { root, ws, api, node, tool, wait, disk } = await setup(t);
  const repo = makeRepo(path.join(root, 'git-project'));
  const git = await api('workspaces', { path: repo });
  await api('settings', { checks: { byWorkspace: { [ws.id]: 'node -v', [git.id]: 'node -v' } } });
  const a = node('plain', 'write', 'edit docs\n#hang 4500\n#done updated');
  const b = { ...node('repo', 'write', 'edit code\n#hang 2000\n#done fixed'), workspaceId: git.id };
  const joined = { ...node('followup'), dependencies: [a.id, b.id] };
  const submitted = await tool('submit_plan', { nodes: [a, b, joined] });
  const plain = await wait('plain', 'running');
  fs.writeFileSync(path.join(ws.path, 'item.txt'), 'updated');
  const isolated = await wait('repo', 'running');
  const workers = (await api('state')).sessions;
  const writer = workers.find(s => s.id === isolated.sessionId);
  assert.equal(workers.find(s => s.id === plain.sessionId).cwd, ws.path);
  assert.ok(writer.inWorktree && writer.branch && writer.cwd !== repo);
  fs.appendFileSync(path.join(writer.cwd, 'README.md'), 'updated');
  await wait('followup', 'accepted');
  const plan = disk().orchestrationPlans[submitted.id];
  assert.equal(plan.nodes[0].evidence.candidates[0].kind, 'plain');
  assert.match(plan.nodes[1].evidence.candidates[0].head, /^[a-f0-9]{40,64}$/);
  assert.ok(!fs.readFileSync(path.join(repo, 'README.md'), 'utf8').includes('updated'));
  assert.ok(!fs.existsSync(path.join(ws.path, '.git')));
});

test('rejects root, transient folders, excluded files and a writer with no approved check', async t => {
  const { ws, api, root, node, wait, tool } = await setup(t);
  const dir = path.join(root, 'temporary');
  fs.mkdirSync(dir);
  const ephemeral = await api('workspaces', { path: dir, kind: 'folder' });
  const projects = (await api('state')).workspaces.find(w => w.kind === 'root');
  for (const workspace of [projects, ephemeral]) {
    await tool('inspect_context', { workspace_id: workspace.id }, 404);
    await tool('submit_plan', { nodes: [{ ...node('read'), workspaceId: workspace.id }] }, 400);
  }
  for (const file of ['lib/node_modules/demo/index.js', 'src/.venv/file']) {
    await tool('submit_plan', { nodes: [{ ...node('skip', 'write'), writePaths: [file] }] }, 409);
  }
  fs.writeFileSync(path.join(ws.path, 'package.json'), JSON.stringify({ scripts: {
    test: 'node -e "require(\'node:fs\').writeFileSync(\'unexpected\', \'executed\')"' } }));
  await tool('submit_plan', { nodes: [node('write', 'write', 'edit\n#hang 1000\n#done edited')] });
  await wait('write', 'running');
  fs.writeFileSync(path.join(ws.path, 'item.txt'), 'updated');
  assert.match((await wait('write', 'blocked')).reason, /проверку проекта/);
  assert.ok(!fs.existsSync(path.join(ws.path, 'unexpected')));
});

test('an accepted read cannot authorize a revised plan in a replaced directory with identical bytes', async t => {
  const { ws, node, tool, wait, api } = await setup(t);
  const read = node('inspect');
  await tool('submit_plan', { nodes: [read] });
  await wait('inspect', 'accepted');
  await waitFor(async () => (await api('state')).sessions.every(s => !s.pid && s.status !== 'running' && !s.queued),
    { what: 'the mock releases its cwd on Windows' });
  fs.renameSync(ws.path, ws.path + '-original');
  fs.mkdirSync(ws.path);
  fs.writeFileSync(path.join(ws.path, 'item.txt'), 'old');
  await tool('revise_plan', { revision: 1, nodes: [read, { ...node('edit', 'write'), dependencies: [read.id] }] }, 409);
  await tool('worker_done', { status: 'done', summary: 'Complete' }, 409);
});

test('two scoped writers use the preceding version through a reader, then reject changed checks', async t => {
  const { ws, api, tool, wait, node, disk, open } = await setup(t);
  const check = command => api('settings', { checks: { byWorkspace: { [ws.id]: command } } });
  await check('node -v');
  await api('settings', { orchestration: { workAreaDefault: 'Docs' } });
  const writePaths = ['item.txt'];
  const scope = [{ workspaceId: ws.id, access: 'write', writePaths, criteria: ['verified'], reason: 'Edit the same file in order' }];
  const step = id => ({ ...node(id, 'write', id + '\n#hang 1400\n#done ' + id), writePaths });
  const first = step('first');
  const second = step('second');
  await tool('submit_plan', { nodes: [first, second], workScope: scope }, 409);
  const nodes = [first, { ...node('read'), dependencies: [first.id] }, { ...second, dependencies: ['read'] }];
  const submitted = await tool('submit_plan', { nodes, workScope: scope });
  for (const id of ['first', 'second']) {
    await wait(id, 'running');
    fs.writeFileSync(path.join(ws.path, 'item.txt'), id);
    await wait(id, 'accepted');
  }
  const saved = disk().orchestrationPlans[submitted.id];
  assert.equal(saved.nodes[0].evidence.candidates[0].fingerprint, saved.nodes[2].plainBaseline.fingerprint);
  await api('settings', { orchestration: { workAreaDefault: '' } });
  const other = await open();
  const reuse = status => tool('worker_start', { task_id: saved.nodes[0].taskId }, status, other);
  assert.equal((await reuse(200)).id, saved.nodes[0].sessionId);
  await check('node --version');
  await reuse(409);
  await tool('worker_done', { status: 'done', summary: 'Complete' }, 409);
});

test('exit code zero cannot certify a plain project changed by its own check', async t => {
  const { ws, api, node, tool, wait, disk } = await setup(t);
  await api('settings', { checks: { byWorkspace: { [ws.id]: 'node -e "require(\'node:fs\').appendFileSync(\'item.txt\',\'during-check\')"' } } });
  await tool('submit_plan', { nodes: [node('update', 'write', 'edit\n#hang 1100\n#done updated'),
    { ...node('dependent'), dependencies: ['update'] }] });
  await wait('update', 'running');
  fs.writeFileSync(path.join(ws.path, 'item.txt'), 'new');
  const failed = await wait('update', 'failed');
  assert.ok(!(await api('state')).tasks.some(t => t.id === failed.taskId));
  const task = await waitFor(() => disk().tasks.find(t => t.id === failed.taskId && t.checks?.state === 'failed'));
  assert.equal(task.checks.state, 'failed');
  const [check] = task.log.find(row => row.type === 'checks').data.results;
  assert.equal(check.code, 0);
  assert.equal(check.state, 'stale');
  assert.ok(!(await wait('dependent', 'blocked')).sessionId);
});
