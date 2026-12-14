import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function fixture(t) {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer({ orchestration: { review: { promptTemplate: '#reviewer round={round} approve-at=1' } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const post = (url, args, caller) => h.api('POST', url, args, caller ? { 'x-harness-session': caller.id } : {});
  const workspace = (await post('/api/workspaces', { path: repo })).body;
  const lead = () => post('/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo }).then(r => r.body);
  const card = async (externalId, title, target = 'develop') => {
    const r = await post('/api/tasks', { title, workspaceId: workspace.id, targets: [target] });
    assert.ok(r.body.id, JSON.stringify(r.body));
    const tagged = await h.api('PATCH', '/api/tasks/' + r.body.id, { externalId, source: 'fixture' });
    assert.equal(tagged.body.externalId, externalId);
    return tagged.body;
  };
  return { h, repo, workspace, lead, card, tool: (caller, name, args) => post('/api/agent/' + name, args, caller),
    treeCount: () => gitIn(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length };
}

test('two leaders racing helper aliases and direct starts admit one writer per ticket and release', async t => {
  const { repo, workspace, lead, card, tool, treeCount } = await fixture(t);
  gitIn(repo, 'branch', 'release/2');
  const [a, b] = await Promise.all([lead(), lead()]);
  const first = await card('TKT-101', 'Keep the previous invoice number');
  const duplicate = await card('TKT-101', 'Preserve fiscal identifiers');
  const args = { worktree: 'new', workspace: workspace.id };
  const races = await Promise.all([
    tool(a, 'worker_run', { ...args, spec: 'task_id=' + first.id + '\nKeep invoice numbering #hang 3000', background: true }),
    tool(b, 'agent', { ...args, task_id: duplicate.id, prompt: 'Preserve the identifier #hang 3000', run_in_background: true }),
    tool(b, 'worker_start', { ...args, task_id: first.id }),
  ]);
  assert.deepEqual(races.map(r => r.status).sort(), [200, 409, 409], JSON.stringify(races));
  assert.equal(treeCount(), 2);
  assert.equal((await tool(a, 'worker_start', { ...args, task_id: duplicate.id })).status, 409);
  assert.equal(treeCount(), 2);
  const ticket = await card('TKT-102', first.title);
  const release = await card('TKT-101', first.title, 'release/2');
  for (const task of [ticket, release]) {
    const started = await tool(b, 'worker_start', { ...args, task_id: task.id, branch: 'feature/' + task.id });
    assert.equal(started.status, 200, JSON.stringify(started));
  }
  assert.equal(treeCount(), 4);
});

test('direct dispatch reuses the accepted plan result only while its requirements, candidate and target revision match', async t => {
  const { repo, h, workspace, lead, tool, treeCount } = await fixture(t);
  const [owner, caller] = await Promise.all([lead(), lead()]);
  await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [workspace.id]: 'node -e "0"' } } });
  const nodes = [{ id: 'writer', goal: 'Keep invoice sequence #done recorded result', workspaceId: workspace.id,
    access: 'write', acceptance: ['Invoice number remains stable'] }];
  const submission = await tool(owner, 'submit_plan', { nodes });
  assert.equal(submission.status, 200, JSON.stringify(submission));
  const result = await waitFor(async () => {
    const plan = (await tool(owner, 'plan_status', {})).body;
    const node = plan.nodes[0];
    const state = (await h.api('GET', '/api/state')).body;
    const worker = state.sessions.find(s => s.id === node.sessionId);
    return node.state === 'accepted' && !worker.pid && { worker, node };
  }, { timeout: 25000, what: 'accepted worker and process exit' });
  const request = () => tool(caller, 'worker_start', { task_id: result.node.taskId, worktree: 'new' });
  const reuse = await request();
  assert.equal(reuse.status, 200, JSON.stringify(reuse));
  assert.deepEqual([reuse.body.id, reuse.body.reused], [result.worker.id, true]);
  const changedRequest = await tool(caller, 'worker_start', { task_id: result.node.taskId, spec: 'Change the tax code as well', worktree: 'new' });
  assert.equal(changedRequest.status, 409);
  const extra = path.join(result.worker.cwd, 'different.txt');
  fs.writeFileSync(extra, 'changed after acceptance');
  assert.equal((await request()).status, 409);
  fs.unlinkSync(extra);
  assert.equal((await request()).body.id, result.worker.id);
  const url = '/api/tasks/' + result.node.taskId;
  const card = (await h.api('GET', '/api/state')).body.tasks.find(task => task.id === result.node.taskId);
  await h.api('PATCH', url, { description: 'Invoice sequence must now be unique per customer' });
  assert.equal((await request()).status, 409);
  await h.api('PATCH', url, { description: card.description });
  assert.equal((await request()).body.id, result.worker.id);
  gitIn(repo, 'commit', '--allow-empty', '-m', 'new release revision');
  assert.equal((await request()).status, 409);
  assert.equal(treeCount(), 2);
  const revised = await tool(owner, 'revise_plan', { revision: 1, nodes: [{ ...nodes[0],
    goal: 'Use the approved per-customer sequence #done recorded result', acceptance: ['Customer sequence is stable'] }] });
  assert.equal(revised.status, 200, JSON.stringify(revised));
  const next = await waitFor(async () => {
    const node = (await tool(owner, 'plan_status', {})).body.nodes[0];
    if (node.state === 'blocked') assert.fail(node.reason);
    return node.state === 'accepted' && node;
  }, { timeout: 25000, what: 'authorized second revision' });
  assert.equal(next.taskId, result.node.taskId);
  assert.notEqual(next.sessionId, result.worker.id);
});

test('similar business criteria are returned only as an advisory to the requesting lead', async t => {
  const { workspace, lead, tool } = await fixture(t);
  const [a, b] = await Promise.all([lead(), lead()]);
  const submit = (owner, goal) => tool(owner, 'submit_plan', { nodes: [{ id: 'writer', goal, acceptance: ['Invoice sequence is stable'],
    workspaceId: workspace.id, access: 'write' }] });
  const one = await submit(a, 'Preserve invoice sequence for credits #hang 3000');
  const two = await submit(b, 'Keep invoice sequence for credits #hang 3000');
  assert.equal(one.status, 200);
  assert.equal(two.status, 200, JSON.stringify(two));
  assert.notEqual(two.body.id, one.body.id);
  assert.equal(two.body.suggestions[0].kind, 'possible_duplicate');
  assert.equal(two.body.suggestions[0].owner, a.id);
  assert.notEqual(two.body.nodes[0].state, 'cancelled');
});
test('a clean text merge breaks the HTTP contract only on the combined candidate; the independent repository finishes', async t => {
  const { h, repo, workspace, lead, tool } = await fixture(t);
  const apiFile = "module.exports = (_req, res) => res.end(JSON.stringify({ id: 17, code: '17' }));";
  fs.writeFileSync(path.join(repo, 'api.cjs'), apiFile);
  fs.writeFileSync(path.join(repo, 'consumer.cjs'), "module.exports = data => String(data.id);");
  fs.writeFileSync(path.join(repo, 'check.cjs'), `
    const assert = require('node:assert/strict');
    const server = require('node:http').createServer(require('./api.cjs'));
    server.listen(0, '127.0.0.1', async () => {
      try {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/invoice');
        assert.equal(require('./consumer.cjs')(await response.json()), '17');
      } catch (error) { console.error(error.message); process.exitCode = 1; }
      finally { server.close(); }
    });
  `);
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-qm', 'REST contract baseline');
  const independent = makeRepo(path.join(path.dirname(repo), 'independent'));
  const otherWs = (await h.api('POST', '/api/workspaces', { path: independent })).body;
  await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [workspace.id]: 'node check.cjs', [otherWs.id]: 'node -e "0"' } } });
  const owner = await lead();
  const writer = (id, writePaths) => ({ id, workspaceId: workspace.id, goal: 'Update contract\n#hang 6500\n#done changed',
    acceptance: ['invoice remains readable'], access: 'write', writePaths });
  const submission = await tool(owner, 'submit_plan', { nodes: [
    writer('api', ['api.cjs']), writer('consumer', ['consumer.cjs']),
    { id: 'combined', dependencies: ['api', 'consumer'], workspaceId: workspace.id, goal: 'Verify contract', acceptance: ['invoice remains readable'], access: 'write', kind: 'integration' },
    { id: 'independent', workspaceId: otherWs.id, goal: 'Independent change #done verified', acceptance: ['project check passed'], access: 'write' },
  ] });
  assert.equal(submission.status, 200, JSON.stringify(submission));
  const view = async () => (await tool(owner, 'plan_status', {})).body;
  const checkout = async id => waitFor(async () => {
    const node = (await view()).nodes.find(node => node.id === id);
    if (node.reason) assert.fail(node.reason);
    const state = (await h.api('GET', '/api/state')).body;
    return state.sessions.find(s => s.id === node.sessionId)?.cwd;
  }, { timeout: 35000, what: id + ' checkout' });
  const [api, consumer] = await Promise.all(['api', 'consumer'].map(checkout));
  fs.writeFileSync(path.join(api, 'api.cjs'), apiFile.replace(", code: '17'", ''));
  fs.writeFileSync(path.join(consumer, 'consumer.cjs'), "module.exports = data => data.code;");
  const plan = await waitFor(async () => { const p = await view(); return p.settledAt && p; }, { timeout: 60000, what: 'REST candidate check' });
  assert.deepEqual(plan.nodes.map(n => [n.id, n.state]), [
    ['api', 'accepted'], ['consumer', 'accepted'], ['combined', 'blocked'], ['independent', 'accepted'],
  ], JSON.stringify(plan.nodes));
  const candidate = plan.nodes[2].integrationPath;
  assert.ok(candidate);
  const left = gitIn(api, 'stash', 'create');
  const right = gitIn(consumer, 'stash', 'create');
  const mergedTree = gitIn(repo, 'merge-tree', '--write-tree', left, right);
  for (const file of ['api.cjs', 'consumer.cjs']) {
    assert.equal(gitIn(repo, 'show', mergedTree + ':' + file), fs.readFileSync(path.join(candidate, file), 'utf8'));
  }
  const combined = spawnSync(process.execPath, ['check.cjs'], { windowsHide: true, cwd: candidate, encoding: 'utf8', timeout: 10000 });
  assert.equal(combined.status, 1);
  assert.match(combined.stderr, /undefined/);
  assert.match(combined.stderr, /17/);
  assert.equal(fs.readFileSync(path.join(candidate, 'api.cjs'), 'utf8'), fs.readFileSync(path.join(api, 'api.cjs'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(candidate, 'consumer.cjs'), 'utf8'), fs.readFileSync(path.join(consumer, 'consumer.cjs'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(repo, 'api.cjs'), 'utf8'), apiFile);
});

test('restart fences one interrupted placement; explicit rework adopts its original checkout', async t => {
  const { h, repo, lead, card, treeCount } = await fixture(t);
  const a = await lead();
  const ticket = await card('TKT-31', 'Preserve approved invoice');
  const other = await card('TKT-32', 'Update report');
  const target = path.join(path.dirname(repo), 'interrupted');
  gitIn(repo, 'worktree', 'add', '-b', 'feature/interrupted', target, 'develop');
  await h.api('PATCH', '/api/tasks/' + ticket.id, { branch: 'feature/interrupted' });
  await h.srv.close();
  const file = path.join(h.dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.dispatchAdmissions = { [ticket.id]: { id: 'admission_interrupted', taskId: ticket.id, tree: target } };
  fs.writeFileSync(file, JSON.stringify(db));
  const service = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile,
    configOverrides: { defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, integrations: { tasks: { enabled: false } },
      agents: { mock: { modelsDiscovery: null } } } });
  try {
    const post = async (endpoint, args, caller) => {
      const headers = { 'content-type': 'application/json', 'x-harness-token': service.token };
      if (caller) headers['x-harness-session'] = caller.id;
      const response = await fetch(service.url + endpoint, { method: 'POST', headers, body: JSON.stringify(args) });
      return { status: response.status, body: await response.json() };
    };
    const start = task => post('/api/agent/worker_start', { task_id: task.id, worktree: 'new' }, a);
    for (let retry = 0; retry < 2; retry++) {
      const blocked = await start(ticket);
      assert.equal(blocked.status, 409);
      assert.match(blocked.body.error, /admission_interrupted/);
    }
    assert.equal(treeCount(), 2);
    assert.equal((await start(other)).status, 200);
    const rework = await post('/api/tasks/' + ticket.id + '/rework', { notes: 'Use the revised invoice number format' });
    assert.equal(rework.status, 200, JSON.stringify(rework));
    assert.equal(path.resolve(rework.body.cwd), path.resolve(target), JSON.stringify(rework));
    assert.equal((await start(ticket)).status, 409);
    assert.equal(treeCount(), 3);
    await post('/api/sessions/' + rework.body.id + '/stop', {});
  } finally { await service.close(); }
});
