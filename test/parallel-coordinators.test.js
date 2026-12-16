import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createExecutionAdmission } from '../server/execution-admission.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function fixture(t, limit, projects = 1) {
  const root = tmpDir();
  const repos = Array.from({ length: projects }, (_, i) => makeRepo(path.join(root, 'repo-' + i)));
  const agentsDir = path.join(root, 'profiles');
  fs.mkdirSync(agentsDir);
  fs.writeFileSync(path.join(agentsDir, 'Explore.md'), '---\napprovalMode: plan\ntools:\n  - read_file\n---\nRead only.');
  const h = await startTestServer({ workspaces: { repos }, worktreeRoot: path.join(root, 'trees'),
    agents: { mock: { agentsDir, maxStarting: 2, spawnGapMs: 0 } },
    orchestration: { maxActiveWorkers: limit, maxWorkersPerTask: 1, subagentRetention: 'keep' } });
  t.after(async () => { await h.close(); rmrf(root); });
  const api = async (route, args, actor, expected = 200) => {
    const { status, body } = await h.api(args ? 'POST' : 'GET', '/api/' + route, args, actor && { 'x-harness-session': actor.id });
    assert.equal(status, expected, route + ' ' + JSON.stringify(body).slice(0, 300));
    return body;
  };
  const state = () => api('state');
  const workspaces = (await state()).workspaces;
  const open = (cwd, role = 'coordinator') => api('sessions', { kind: 'chat', agent: 'mock', role, cwd });
  const messages = actor => api('sessions/' + actor.id + '/messages');
  return { h, root, repos, api, open, state, messages, ws: repos.map(repo => workspaces.find(w => w.path === repo)) };
}

test('a running lead counts globally but leaves its single task slot for a worker', async t => {
  const { repos: [repo], api, state, open } = await fixture(t, 3);
  const lead = await open(repo);
  await api('sessions/' + lead.id + '/messages', { text: '#hang 30000' });
  const session = async id => (await state()).sessions.find(s => s.id === id);
  await waitFor(async () => (await session(lead.id)).pid);
  const run = spec => api('agent/worker_run', { profile: 'Explore', background: true, spec }, lead);
  const first = await run('First\n#hang 30000');
  await waitFor(async () => (await session(first.sessionId)).pid, { what: 'child runs beside the lead' });
  const second = await run('Second\n#done finished');
  const { executionBudget } = await state();
  assert.equal(executionBudget.usedSlots, 2);
  assert.equal(executionBudget.waitReasons[second.sessionId], 'slot');
  await api('sessions/' + first.sessionId + '/stop', {});
  await waitFor(async () => (await session(second.sessionId)).report?.summary === 'finished');
  assert.ok((await session(lead.id)).pid);
});

for (const limit of [1, 4]) test('ten synchronous coordinators share ' + limit + ' slots and receive only their own results', async t => {
  const { root, repos, api, open, state, messages } = await fixture(t, limit);
  const trees = Array.from({ length: 10 }, (_, i) => path.join(root, 'wt-' + i));
  for (const [i, dir] of trees.entries()) gitIn(repos[0], 'worktree', 'add', '-q', '-b', 'topic-' + i, dir);
  const owners = await Promise.all(trees.map(dir => open(dir)));
  const marker = i => 'proof-' + i + '-ok';
  await Promise.all(owners.map((o, i) => api('sessions/' + o.id + '/messages', { text: '#run Explore #done ' + marker(i) })));
  let peak = 0;
  const workers = await waitFor(async () => {
    const { sessions, executionBudget: budget } = await state();
    const leads = sessions.filter(s => !s.parentId);
    const children = sessions.filter(s => s.parentId);
    assert.ok(budget.usedSlots <= limit);
    peak = Math.max(peak, budget.usedSlots);
    if (!children.some(s => s.report)) assert.ok(leads.filter(s => s.turnCount).length <= limit, 'stampede before first result');
    return !budget.usedSlots && !budget.executionQueued && leads.every(s => s.status === 'idle' && !s.queued) && children;
  }, { timeout: 60000, what: 'all synchronous calls return' });
  assert.equal(peak, limit);
  assert.equal(workers.length, owners.length);
  for (const [i, owner] of owners.entries()) {
    const child = workers.find(s => s.parentId === owner.id);
    assert.equal(child.cwd, trees[i]);
    assert.equal(child.report.summary, marker(i));
    assert.equal(child.turnCount, 1);
    const response = (await messages(owner)).filter(m => m.kind === 'assistant').map(m => m.text).join(' ');
    assert.deepEqual(response.match(/proof-\d+-ok/g), [marker(i)]);
  }
});

test('one slot alternates between two pending plans and preserves attempts on resubmission', async t => {
  const { api, repos, ws, state, open } = await fixture(t, 1, 2);
  const owners = await Promise.all(repos.map(dir => open(dir)));
  const submit = i => api('agent/submit_plan', { nodes: ['first', 'second'].map(id => ({
    id, workspaceId: ws[i].id, access: 'read', goal: 'Inspect\n#hang 350\n#done proof-' + i + '-' + id, acceptance: ['checked'],
  })) }, owners[i]);
  const a = await submit(0);
  const b = await submit(1);
  assert.notEqual(a.id, b.id);
  assert.equal((await submit(0)).id, a.id);
  const workers = await waitFor(async () => {
    const { sessions, executionBudget } = await state();
    assert.ok(executionBudget.usedSlots <= 1);
    const children = sessions.filter(s => s.plan);
    return children.length === 4 && children.every(s => s.report) && children;
  }, { timeout: 45000, what: 'both plans complete' });
  workers.sort((x, y) => x.turnStartedAt - y.turnStartedAt);
  assert.deepEqual(workers.map(s => s.parentId), [owners[0].id, owners[1].id, owners[0].id, owners[1].id]);
  for (const [i, owner] of owners.entries()) {
    const plan = await api('agent/plan_status', {}, owner);
    assert.deepEqual(plan.nodes.map(n => n.state), ['accepted', 'accepted']);
    for (const node of plan.nodes) {
      const worker = workers.find(s => s.id === node.sessionId);
      assert.equal(worker.parentId, owner.id);
      assert.equal(worker.report.summary, 'proof-' + i + '-' + node.id);
      assert.equal(worker.turnCount, 1);
    }
  }
});

for (const projects of [1, 2]) test('two task writers overlap without sharing trees or reports across ' + projects + ' repositories', async t => {
  const { repos, ws, api, open, state, messages } = await fixture(t, 2, projects);
  const owners = await Promise.all([open(repos[0]), open(repos.at(-1))]);
  const tasks = await Promise.all(owners.map((_, i) => api('tasks', {
    title: 'Independent task ' + i, description: 'Wait for test input\n#hang 30000', workspaceId: ws[i % projects].id,
  })));
  const start = (i, status) => api('agent/worker_start', { task_id: tasks[i].id, worktree: 'new' }, owners[i], status);
  const children = await Promise.all([start(0), start(1)]);
  const [a, b] = await waitFor(async () => {
    const { sessions } = await state();
    const writers = children.map(c => sessions.find(s => s.id === c.id));
    return writers.every(s => s?.pid && s.status === 'running') && writers;
  }, { timeout: 25000, what: 'both mock processes alive' });
  assert.notEqual(a.pid, b.pid);
  for (const [i, child] of [a, b].entries()) {
    process.kill(child.pid, 0);
    assert.equal(child.parentId, owners[i].id);
    assert.equal(child.taskId, tasks[i].id);
    assert.equal(fs.realpathSync(gitIn(child.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir')),
      fs.realpathSync(path.join(repos[i % projects], '.git')));
  }
  fs.writeFileSync(path.join(a.cwd, 'private.txt'), 'only A');
  assert.ok(!fs.existsSync(path.join(b.cwd, 'private.txt')));
  await start(0, 409);
  const other = await open(b.cwd);
  await api('agent/worker_start', { spec: 'Competing writer', worktree: 'current' }, other, 409);
  if (projects === 2) {
    await api('agent/worker_done', { status: 'failed', summary: 'failed-A' }, a);
    assert.equal((await state()).sessions.find(s => s.id === a.id).report.status, 'failed');
  }
  // The mock remains inside #hang after a manual report. Release its process before waiting for mail.
  await api('sessions/' + a.id + '/stop', {});
  await waitFor(async () => !(await state()).sessions.find(s => s.id === a.id).pid, { what: 'first writer exited' });
  const live = (await state()).sessions.filter(s => s.parentId);
  assert.equal(live.length, 2);
  assert.equal(live.find(s => s.id === b.id).pid, b.pid);
  process.kill(b.pid, 0);
  const result = { status: 'done', summary: 'success-B' };
  await api('agent/worker_done', result, b);
  assert.equal((await api('agent/worker_done', result, b)).duplicate, true);
  const reports = async owner => (await messages(owner)).filter(m => m.agentMessage?.kind === 'report')
    .map(m => [m.from, m.agentMessage.status, m.text.match(/success-B|failed-A/g)]);
  await waitFor(async () => (await reports(owners[0])).length && (await reports(owners[1])).length,
    { what: 'each owner received a report' });
  assert.deepEqual(await reports(owners[1]), [[b.id, 'done', ['success-B']]]);
  assert.deepEqual(await reports(owners[0]), projects === 1 ? [[a.id, 'stopped', null]] : [[a.id, 'failed', ['failed-A']]]);
});

test('a configured coordinator waits before its first turn while an ordinary solo question stays interactive', async t => {
  const { repos: [repo], api, open, state, messages } = await fixture(t, 1);
  const lead = await open(repo);
  const team = await open(repo, 'coordinator');
  const solo = await open(repo, 'solo');
  const send = (target, text) => api('sessions/' + target.id + '/messages', { text });
  const session = async target => (await state()).sessions.find(s => s.id === target.id);
  await send(lead, '#hang 30000');
  await waitFor(async () => (await session(lead)).pid);
  await send(team, 'Implement two independent changes in parallel\n#say ready');
  await send(solo, 'What is caching?');
  await waitFor(async () => (await messages(solo)).some(m => m.kind === 'assistant'));
  assert.ok((await session(team)).executionQueued);
  assert.equal((await session(team)).turnCount, 0);
  await api('sessions/' + lead.id + '/stop', {});
  await waitFor(async () => (await messages(team)).some(m => m.kind === 'assistant' && m.text.includes('ready')));
  assert.equal((await session(team)).role, 'coordinator');
  assert.equal((await session(team)).turnCount, 1);
});

test('ready children advance first but bounded priority admits a waiting coordinator', async () => {
  const running = ['busy'];
  const order = [];
  const gate = createExecutionAdmission({ config: { orchestration: { maxActiveWorkers: 1 } },
    running: () => running, taskKey: s => s.id });
  for (const id of ['lead', 'child-1', 'child-2', 'child-3', 'child-4']) {
    gate.start({ id }, () => { running.push(id); order.push(id); }, () => true, false, id === 'lead');
  }
  for (let i = 0; i < 5; i++) {
    running.pop();
    gate.wake();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(running.length, 1);
  }
  assert.deepEqual(order, ['child-1', 'child-2', 'lead', 'child-3', 'child-4']);
});

test('a solo actor promoted by assess_work reclaims a slot before receiving the tool result', async t => {
  const { h, repos: [repo], api, state, open } = await fixture(t, 1);
  const lead = await open(repo);
  await api('sessions/' + lead.id + '/messages', { text: '#hang 30000' });
  const session = async id => (await state()).sessions.find(s => s.id === id);
  await waitFor(async () => (await session(lead.id)).pid);
  const solo = await api('sessions', { kind: 'chat', agent: 'mock', cwd: repo, approvalMode: 'default',
    prompt: 'У этих двух частей нет общих зависимостей. Возьмём обе. #hang 30000' });
  const lease = await waitFor(async () => (await session(solo.id)).mcpLease);
  const headers = { 'x-harness-token': deriveMcpToken(h.srv.token, solo.id, lease.id), 'x-harness-session': solo.id };
  const info = await h.api('POST', '/api/agent/inspect_context', { include_work: true }, headers);
  assert.equal(info.status, 200);
  const pending = h.api('POST', '/api/agent/assess_work', { source_message_id: info.body.workAssessment.sourceMessageId,
    action: 'new', finding: 'independent_parts' }, headers);
  await waitFor(async () => (await session(solo.id)).role === 'coordinator');
  const budget = (await state()).executionBudget;
  assert.equal(budget.usedSlots, 1);
  assert.equal(budget.waitReasons[solo.id], 'slot');
  await api('sessions/' + lead.id + '/stop', {});
  assert.equal((await pending).body.executionMode, 'team');
  assert.equal((await state()).executionBudget.usedSlots, 1);
  assert.equal((await session(solo.id)).turnCount, 1);
});
