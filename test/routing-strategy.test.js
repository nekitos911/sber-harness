import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../server/index.js';
import { batchTaskTargets, exactTaskIntent } from '../server/task-intent.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('Auto evaluates ambiguous work once, RU and EN questions stay direct, Plan caps saved auto-edit', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer({ workspaces: { root, repos: [repo] } });
  t.after(async () => { await h.close(); rmrf(root); });
  const open = async (prompt, cwd = root) => {
    const result = await h.api('POST', '/api/sessions', { kind: 'chat', prompt, cwd, approvalMode: 'auto-edit' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const settings = strategy => h.api('PUT', '/api/settings', { orchestration: { strategy } });
  const trees = () => gitIn(repo, 'worktree', 'list', '--porcelain');
  const before = trees();
  for (const prompt of ['Как работает кеш', 'How does the cache work?', 'Какой сейчас статус?', 'Any updates?']) {
    const s = await open(prompt);
    assert.deepEqual([s.workRoute.executionMode, s.workRoute.strategy, s.parentId, s.taskId], ['solo', 'direct', null, null]);
    assert.equal(s.workRoute.assessmentPending, true);
  }
  for (const prompt of ['Сравни реализации кеширования в проектах', 'Compare caching implementations across projects']) {
    assert.equal((await open(prompt)).investigationOnly, true);
  }
  assert.equal(trees(), before);
  const owner = await open('Evaluate the service workload');
  assert.equal(owner.workRoute.assessmentPending, true);
  const assess = finding => call(owner.id, 'assess_work', { finding });
  assert.equal((await assess('arbitrary')).status, 400);
  const team = (await assess('independent_parts')).body;
  assert.equal(team.executionMode, 'team');
  assert.equal(team.nextAction, 'submit_plan');
  assert.match(team.hint, /workspace_list.*разным исполнителям.*plan_status/);
  assert.equal((await assess('independent_parts')).status, 200);
  assert.equal((await assess('answer')).status, 409);
  const local = await open('Fix the typo in README.md', repo);
  await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === local.id)?.status === 'idle');
  assert.equal((await h.api('GET', '/api/state')).body.sessions.find(s => s.id === local.id).workRoute.executionMode, 'solo');
  const parallel = await open('Two independent changes in this repository.\n#hang 8000', repo);
  const available = await waitFor(async () => {
    const r = await call(parallel.id, 'inspect_context', { include_work: true });
    return r.status === 200 && r.body.workAssessment;
  });
  assert.equal((await call(parallel.id, 'assess_work', { finding: 'independent_parts', action: 'new',
    source_message_id: available.sourceMessageId })).body.executionMode, 'team');
  await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === parallel.id)?.workRoute?.executionMode === 'team');
  assert.equal((await call(parallel.id, 'worktree_claim', { paths: ['README.md'] })).status, 403);
  assert.equal((await call(parallel.id, 'worker_start', { spec: 'bypass' })).status, 403);
  assert.equal((await settings('plan')).status, 200);
  const ordinary = await open('Prepare the changes', repo);
  const routed = await open('Prepare the rollout');
  assert.equal(routed.workRoute.executionMode, 'plan');
  for (const s of [ordinary, local, routed]) {
    assert.equal((await call(s.id, 'worker_start', { spec: 'edit' })).status, 403);
    assert.equal((await call(s.id, 'submit_plan', { nodes: [] })).status, 403);
  }
  const send = await h.api('POST', '/api/sessions/' + local.id + '/messages', { text: 'Plan the next change' });
  assert.equal(send.status, 200);
  await waitFor(async () => {
    const current = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === local.id);
    return current.turnCount >= 2 && current.status === 'idle';
  });
  const snapshot = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === local.id);
  const settingsFile = JSON.parse(fs.readFileSync(snapshot.settingsPath, 'utf8'));
  assert.ok(settingsFile.tools.exclude.includes('run_shell_command'));
  assert.ok(settingsFile.tools.exclude.includes('write_file'));
  assert.equal(snapshot.approvalPolicy.mode, 'plan');
  assert.equal(snapshot.approvalPolicy.requested, 'auto-edit');
  assert.equal(trees(), before);
  assert.equal((await settings('adaptive')).status, 200);
  assert.equal((await h.api('GET', '/api/state')).body.sessions.find(s => s.id === local.id).approvalPolicy.mode, 'auto-edit');
  assert.equal((await h.api('POST', '/api/sessions/' + routed.id + '/messages', { text: 'Proceed with implementation' })).status, 200);
  await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === routed.id)?.workRoute?.preference === 'adaptive');
});

test('seven repository cards retain tracker identities and pending work across two coordinators, three slots and restart', async t => {
  const root = tmpDir();
  const repos = Array.from({ length: 7 }, (_, i) => makeRepo(path.join(root, 'repo-' + i)));
  const config = { workspaces: { root, repos }, orchestration: { maxActiveWorkers: 3, maxWorkersPerTask: 3 } };
  const h = await startTestServer(config);
  let reopened;
  t.after(async () => {
    if (reopened) {
      for (const s of (await request('GET', '/api/state')).body.sessions.filter(s => s.pid)) await request('POST', '/api/sessions/' + s.id + '/stop');
      await reopened.close();
    }
    await h.close();
    rmrf(root);
  });
  async function request(method, url, body, headers = {}) {
    if (!reopened) return h.api(method, url, body, headers);
    const res = await fetch(reopened.url + url, { method, headers: { 'x-harness-token': reopened.token, 'content-type': 'application/json', ...headers },
      body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  const api = async (...args) => {
    const result = await request(...args);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const workspaces = (await api('GET', '/api/state')).workspaces.filter(w => w.isGit && !w.kind);
  assert.equal(workspaces.length, 7);
  const tasks = [];
  for (const [i, ws] of workspaces.entries()) {
    const card = await api('POST', '/api/tasks', { title: 'Refresh [META]', workspaceId: ws.id, labels: ['META'] });
    tasks.push(await api('PATCH', '/api/tasks/' + card.id, { externalId: 'DEMO-' + (i + 1) }));
  }
  const ids = tasks.map(t => t.id);
  const expected = tasks.map(({ id: taskId, workspaceId, externalId }) => ({ taskId, workspaceId, externalId }));
  assert.equal(new Set(expected.map(t => t.externalId)).size, 7);
  assert.deepEqual(batchTaskTargets('Возьми все задачи с припиской META.', tasks, []), expected);
  assert.deepEqual(batchTaskTargets('Run all tasks tagged META', tasks, []), expected);
  tasks.reverse();
  ids.reverse();
  expected.reverse();
  const input = 'Update the seven cards';
  assert.equal((await request('POST', '/api/handoff', { input, taskIds: ids, workspaceId: workspaces[0].id })).status, 409);
  const plain = await api('POST', '/api/sessions', { kind: 'chat', cwd: root, prompt: 'What is caching?' });
  const { session: owner, routing } = await api('POST', '/api/handoff', { input, taskIds: ids });
  assert.deepEqual(routing.targets, expected);
  assert.deepEqual(routing.workspaceIds, expected.map(t => t.workspaceId));
  assert.equal(routing.executionMode, 'team');
  assert.equal((await api('POST', '/api/handoff', { input, taskIds: [...ids].reverse() })).session.id, owner.id);
  const peer = (await api('POST', '/api/handoff', { input: 'Inspect the other service', workspaceIds: [workspaces[0].id] })).session;
  const tool = (id, name, args) => request('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const nodes = tasks.map(({ id, workspaceId }) => ({ id, taskId: id, workspaceId, access: 'write', goal: 'Check the card\n#hang 30000\n#done checked', acceptance: ['checked'] }));
  assert.equal((await tool(owner.id, 'submit_plan', { nodes: nodes.slice(0, 3) })).status, 409);
  const second = await tool(peer.id, 'submit_plan', { nodes: [{ id: 'read', goal: 'Inspect the service\n#hang 30000\n#done inspected', workspaceId: workspaces[0].id, access: 'read', acceptance: ['checked'] }] });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const submitted = await tool(owner.id, 'submit_plan', { nodes });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  assert.deepEqual(submitted.body.targets, expected);
  const state = () => api('GET', '/api/state');
  const three = await waitFor(async () => {
    const ss = (await state()).sessions;
    const live = ss.filter(s => s.plan && s.pid);
    assert.ok(live.length <= 3);
    return live.length === 3 && ss;
  }, { timeout: 60000, what: 'three admitted worker processes' });
  assert.equal(three.find(s => s.id === plain.id).parentId, null);
  assert.equal(three.find(s => s.id === plain.id).orchestrationPlan, undefined);
  assert.equal(new Set(three.filter(s => s.plan && s.pid).map(s => s.parentId)).size, 2);
  const original = three.find(s => s.id === owner.id).orchestrationPlan;
  assert.equal(original.nodes.filter(n => n.state === 'pending').length, 5, JSON.stringify(original.nodes));
  await api('POST', '/api/sessions/' + owner.id + '/stop');
  h.srv.flush();
  await h.srv.close();
  reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: { ...config,
    defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } } } });
  const restored = await tool(owner.id, 'plan_status', {});
  assert.equal(restored.body.id, original.id);
  assert.deepEqual(restored.body.targets, expected);
  assert.deepEqual(restored.body.nodes.map(n => n.taskId), ids);
  assert.equal((await state()).tasks.length, 7);
  assert.ok(restored.body.nodes.some(n => n.state === 'pending'));
  for (const n of original.nodes.filter(n => n.sessionId)) assert.equal(restored.body.nodes.find(row => row.id === n.id).sessionId, n.sessionId);
});

test('explicit batches bind all ten board identities, never a partial or incidental set', () => {
  const tasks = Array.from({ length: 10 }, (_, n) => ({ id: 'T-' + n, externalId: 'DEMO-' + n, workspaceId: 'w_' + n }));
  const template = 'https://tracker.example/{key}';
  const lines = tasks.map(t => template.replace('{key}', t.externalId)).join('\n');
  const batch = (s, scope = []) => batchTaskTargets(s, tasks, scope, template);
  assert.equal(exactTaskIntent('Сделай задачи ' + lines, template), null);
  assert.equal(exactTaskIntent('Поправь баг DEMO-3 проверь тесты', template, () => true).notes, 'проверь тесты');
  assert.equal(exactTaskIntent('Объясни баг DEMO-3', template, () => true), null);
  const request = 'Возьми пачку задач:\n' + lines;
  const expected = tasks.map(({ id: taskId, ...task }) => ({ taskId, ...task }));
  assert.deepEqual(batch(request), expected);
  assert.deepEqual(batch('Выполни задачи T-2, T-1'), [expected[2], expected[1]]);
  assert.equal(batch(request, ['w_1']), null);
  assert.equal(batch(request.replace('tracker.example', 'other.example')), null);
  assert.equal(batch('Сравни задачи T-1, T-2'), null);
  assert.equal(batch('Сделай задачи T-1, T-2 кроме T-1'), null);
  assert.equal(batch('Сделай задачи T-1, T-2, DEMO-99'), null);
  tasks[4].hidden = true;
  assert.equal(batch(request), null);
});
