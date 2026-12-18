import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { createOrchestration } from '../server/orchestration.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function openTurn(t, { strategy = 'adaptive', solo = false, approvalMode = 'default', summary = false } = {}) {
  const root = tmpDir();
  const cwd = path.join(root, 'notes');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'index.txt'), 'Index\n');
  fs.writeFileSync(path.join(cwd, 'example.txt'), 'Example\n');
  // Keep the summary's own MCP lease alive after the original request finishes.
  const command = [process.execPath, '--input-type=module', '-e',
    `if (process.argv.some(arg => arg.includes('План: принято'))) await new Promise(resolve => setTimeout(resolve, 25000));
     await import(${JSON.stringify(new URL('../scripts/mock-agent.js', import.meta.url).href)});`, '--', 'mock-agent'];
  const h = await startTestServer({
    workspaces: { root, repos: [] },
    orchestration: { strategy, maxActiveWorkers: 4, maxWorkersPerTask: 3 },
    agents: { gigacode: { enabled: false }, mock: { userHooks: false, spawnGapMs: 0, ...(summary && { command }) } },
  });
  t.after(async () => { await h.close(); rmrf(root); });
  const api = async (method, route, args, expected = 200, headers) => {
    const res = await h.api(method, route, args, headers);
    assert.equal(res.status, expected, route + ' ' + JSON.stringify(res.body));
    return res.body;
  };
  const project = await api('POST', '/api/workspaces', { path: cwd });
  const chat = await api('POST', '/api/sessions', {
    kind: 'chat', agent: 'mock', workspaceId: project.id, cwd, approvalMode,
  });
  const text = 'Update the index and its separate spelling example.' + (solo ? ' Work alone.' : '') + '\n#hang ' + (summary ? 3000 : 25000);
  const messages = '/api/sessions/' + chat.id + '/messages';
  await api('POST', messages, { text, clientMessageId: 'original-request', deliveryMode: 'queue', manualSend: true });
  const sessions = async () => (await api('GET', '/api/state')).sessions;
  const lead = async () => (await sessions()).find(s => s.id === chat.id);
  const owner = await waitFor(async () => {
    const current = await lead();
    return current.turnCount === 1 && current.pid && current.mcpLease && current;
  }, { what: 'live mock turn' });
  assert.ok(!owner.parentId && !owner.routingId && !owner.taskId && !owner.workflow);
  const source = (await api('GET', messages)).find(m => m.kind === 'user' && m.text === text);
  assert.ok(source);
  const headers = actor => ({ 'x-harness-token': deriveMcpToken(h.srv.token, actor.id, actor.mcpLease.id), 'x-harness-session': actor.id });
  const tool = (name, args, expected, actor = owner) => api('POST', '/api/agent/' + name, args, expected, headers(actor));
  const names = async () => (await api('GET', '/api/agent/tools', undefined, 200, headers(owner))).map(t => t.name);
  const children = async () => (await sessions()).filter(s => s.parentId === owner.id);
  const plan = () => tool('plan_status', {});
  const waitNode = (id, state) => waitFor(async () => {
    const node = (await plan()).nodes.find(n => n.id === id);
    if (node?.state === state) return node;
    assert.ok(!['blocked', 'failed', 'cancelled'].includes(node?.state), JSON.stringify(node));
  }, { what: id + ' ' + state });
  const assessLocalEdit = async () => {
    assert.equal(owner.workRoute.assessmentPending, true);
    const context = await tool('inspect_context', { include_work: true });
    assert.equal(context.workAssessment.sourceMessageId, source.id);
    const args = { finding: 'local_edit', source_message_id: source.id, ...(solo && { delegation: 'solo' }) };
    const assessment = await tool('assess_work', args);
    assert.equal(assessment.executionMode, 'solo');
    assert.equal(assessment.assessmentPending, false);
    assert.deepEqual(await children(), []);
    return (await lead()).workRoute;
  };
  const assertSameTurn = async route => {
    const current = await lead();
    assert.equal(current.turnCount, owner.turnCount);
    assert.equal(current.mcpLease?.id, owner.mcpLease.id);
    assert.deepEqual(current.workRoute, route);
  };
  const lateFix = {
    id: 'example-fix', workspaceId: project.id, access: 'write', writePaths: ['example.txt'],
    goal: 'Correct the spelling in the separate example.\n#hang 25000',
    acceptance: ['The example spelling is corrected'],
  };
  return { owner, source, tool, plan, children, waitNode, assessLocalEdit, assertSameTurn, lateFix, names, lead, api, messages };
}

for (const summary of [false, true]) test('adaptive retry keeps accepted work on ' + (summary ? 'plan summary' : 'original request'), async t => {
  const { owner, names, tool, assessLocalEdit, lateFix, lead, api, messages } = await openTurn(t, { approvalMode: 'auto', summary });
  assert.ok((await names()).includes('retry_plan_nodes'));
  const args = { revision: 1, node_ids: ['check'] };
  await tool('retry_plan_nodes', args, 409);
  await assessLocalEdit();
  const nodes = [{ id: 'list', goal: 'Read notes.\n#done listed' }, { id: 'check', goal: 'Check examples.\n#fail' }]
    .map(node => ({ ...node, access: 'read', workspaceId: lateFix.workspaceId, acceptance: ['checked'] }));
  const plan = await tool('submit_plan', { nodes });
  const actor = await waitFor(async () => {
    const s = await lead();
    if (!s.orchestrationPlan?.settledAt || !s.pid || !s.mcpLease) return;
    if (!summary) return s.turnCount === owner.turnCount && s;
    return (await api('GET', messages)).some(m => m.turn === s.turnCount && m.clientMessageId === 'plan-summary-' + plan.id + '-1') && s;
  }, { what: 'live owner after settlement' });
  const status = () => tool('plan_status', {}, 200, actor);
  const before = await waitFor(async () => {
    const current = await status();
    return current.nodes[1].retryable && current;
  });
  assert.deepEqual(before.nodes.map(n => n.state), ['accepted', 'failed']);
  if (summary) {
    const history = await api('GET', messages);
    assert.ok(!history.some(m => m.turn === actor.turnCount && m.runInfo?.rootShell));
    assert.equal(history.filter(m => m.kind === 'user' && m.from === 'user').length, 1);
    await api('PATCH', '/api/sessions/' + owner.id, { autonomy: 'consult' });
    assert.ok(!(await status()).retry);
    await tool('retry_plan_nodes', args, 403, actor);
    await api('PATCH', '/api/sessions/' + owner.id, { autonomy: 'independent' });
  }
  assert.deepEqual(before.retry, { tool: 'retry_plan_nodes', ...args });
  const after = await tool('retry_plan_nodes', args, 200, actor);
  assert.equal(after.revision, 2);
  assert.equal(after.nodes[0].state, 'accepted');
  assert.equal(after.nodes[0].attemptId, before.nodes[0].attemptId);
  assert.equal(after.nodes[1].retryOfAttempt, before.nodes[1].attemptId);
  assert.equal(after.nodes[0].sessionId, before.nodes[0].sessionId);
});

test('a user stop invalidates the active lead request, including an in-flight retry and its summary', async t => {
  const definition = { id: 'check', access: 'read', workspaceId: 'ws', goal: 'check', acceptance: ['checked'], dependencies: [] };
  const node = { ...definition, state: 'running', attemptId: 'attempt', attemptRevision: 1, sessionId: 'worker' };
  const plan = { id: 'plan', owner: 'owner', revision: 1, nodes: [node], signature: JSON.stringify([definition]) };
  const base = { kind: 'chat', agent: 'mock', approvalMode: 'auto', workspaceId: 'ws', turnCount: 1, status: 'running' };
  const owner = { ...base, id: plan.owner, role: 'coordinator', orchestrationPlan: plan,
    workRoute: { state: 'ready', executionMode: 'team', preference: 'team', workspaceIds: ['ws'] } };
  const worker = { ...base, id: node.sessionId, role: 'worker', parentId: owner.id,
    plan: { nodeId: node.id, planId: plan.id, attemptId: node.attemptId, revision: 1, access: node.access } };
  const db = { sessions: [owner, worker], workspaces: [{ id: 'ws', isGit: true }], orchestrationPlans: { plan }, tasks: [], prefs: {} };
  let request = { id: 'original', turn: 1 };
  const sessions = { hooks: {}, activeUserRequest: () => request, find: id => db.sessions.find(s => s.id === id),
    isRunning: id => sessions.find(id)?.status === 'running', stoppingBackgroundHost: () => false,
    children: () => [], messages: () => [], closePlanReplies() {}, readDelivery: () => null, deliver: () => ({ recorded: true }),
    update: (id, fields) => Object.assign(sessions.find(id), fields) };
  const config = { agents: { mock: { launcher: 'mock' } }, git: {}, orchestration: { strategy: 'team' } };
  const api = createOrchestration({ config, sessions, store: { db, save() {}, commitDb() {}, messages: () => [] },
    bus: { send() {} }, tasks: { find() {} }, routing: { reflectPlan() {} } });
  t.after(() => api.closeWaits());
  const status = () => api.call('plan_status', {}, owner.id, true);
  const retry = () => api.call('retry_plan_nodes', { revision: 1, node_ids: [node.id] }, owner.id, true);
  const pending = retry();
  sessions.hooks.stopRequested(worker, { byUser: true });
  worker.status = 'stopped';
  sessions.hooks.turnEnded(worker, { stopped: true, turn: 1, queueEmpty: true });
  await assert.rejects(pending, { status: 409 });
  for (const planReceipt of [false, true]) {
    request = { ...request, planReceipt };
    const view = await status();
    assert.equal(view.nodes[0].state, 'cancelled');
    assert.equal(view.nodes[0].retryable, false);
    assert.equal(view.retry, undefined);
    await assert.rejects(retry(), { status: 409 });
    assert.equal(plan.revision, 1);
    owner.turnCount++;
  }
  request = { id: 'new', turn: owner.turnCount };
  assert.deepEqual((await status()).retry.node_ids, [node.id]);
  assert.equal((await retry()).revision, 2);
});

test('adaptive local edit can submit one newly discovered fix in the same live turn', async t => {
  const { owner, tool, children, waitNode, assessLocalEdit, assertSameTurn, lateFix } = await openTurn(t);
  const route = await assessLocalEdit();
  const input = { nodes: [lateFix], scopeFromNodes: true };
  const submitted = await tool('submit_plan', input);
  assert.equal(submitted.owner, owner.id);
  assert.equal(submitted.revision, 1);
  const worker = await waitNode(lateFix.id, 'running');
  assert.deepEqual(worker.writePaths, ['example.txt']);
  assert.equal((await tool('submit_plan', input)).id, submitted.id);
  assert.deepEqual((await children()).map(s => s.id), [worker.sessionId]);
  await assertSameTurn(route);
});

test('a late plan revision adds one fix and preserves running and accepted attempts', async t => {
  const { tool, plan, children, waitNode, assessLocalEdit, assertSameTurn, lateFix } = await openTurn(t);
  const route = await assessLocalEdit();
  const initialNodes = [
    { id: 'list-notes', goal: 'List the note files.\n#done List captured', acceptance: ['Note files listed'] },
    { id: 'check-index', goal: 'Check the index headings.\n#hang 25000', acceptance: ['Index headings checked'] },
  ].map(node => ({ ...node, workspaceId: lateFix.workspaceId, access: 'read' }));
  const original = await tool('submit_plan', { nodes: initialNodes });
  const accepted = await waitNode('list-notes', 'accepted');
  const running = await waitNode('check-index', 'running');
  const prior = await plan();
  assert.equal(prior.id, original.id);
  assert.ok(!prior.settledAt);

  const nodes = [...initialNodes, lateFix];
  const readCriteria = initialNodes.flatMap(node => node.acceptance);
  const workScope = [{
    workspaceId: lateFix.workspaceId, access: 'write', writePaths: lateFix.writePaths,
    reason: 'Correct the separate example and keep the original checks',
    criteria: [...readCriteria, ...lateFix.acceptance], readCriteria,
  }];
  const resubmitted = await tool('submit_plan', { nodes, workScope }, 409);
  assert.match(resubmitted.error, /требует отдельной ревизии/);
  assert.deepEqual((await plan()).nodes.map(n => n.id), initialNodes.map(n => n.id));

  const revised = await tool('revise_plan', { revision: prior.revision, nodes, workScope });
  assert.equal(revised.id, original.id);
  assert.equal(revised.revision, prior.revision + 1);
  const added = await waitNode(lateFix.id, 'running');
  const current = await plan();
  for (const previous of [accepted, running]) {
    const node = current.nodes.find(n => n.id === previous.id);
    assert.ok(previous.attemptId);
    assert.equal(node.state, previous.state);
    assert.equal(node.sessionId, previous.sessionId);
    assert.equal(node.attemptId, previous.attemptId);
    assert.equal(node.attemptRevision, previous.attemptRevision);
  }
  assert.equal(added.attemptRevision, revised.revision);
  assert.deepEqual((await children()).map(s => s.id).sort(), [accepted.sessionId, running.sessionId, added.sessionId].sort());
  await assertSameTurn(route);
});

test('explicit delegation=solo prevents late implementation delegation', async t => {
  const { tool, plan, children, assessLocalEdit, assertSameTurn, lateFix, names } = await openTurn(t, { solo: true, approvalMode: 'auto' });
  const route = await assessLocalEdit();
  assert.ok(!(await names()).includes('retry_plan_nodes'));
  const rejected = await tool('submit_plan', { nodes: [lateFix], scopeFromNodes: true }, 409);
  assert.match(rejected.error, /просит работать одному/);
  assert.equal((await plan()).hasPlan, false);
  assert.deepEqual(await children(), []);
  await assertSameTurn(route);
});

test('an explicit solo strategy prevents adaptive team selection during the live turn', async t => {
  const { owner, source, tool, plan, children, assertSameTurn, names } = await openTurn(t, { strategy: 'solo' });
  assert.ok(!(await names()).includes('retry_plan_nodes'));
  assert.equal(owner.workRoute.preference, 'solo');
  assert.equal(owner.workRoute.executionMode, 'solo');
  assert.equal(owner.workRoute.assessmentPending, false);
  const rejected = await tool('assess_work', { finding: 'independent_parts', source_message_id: source.id }, 409);
  assert.match(rejected.error, /в автоматическом режиме/);
  assert.equal((await plan()).hasPlan, false);
  assert.deepEqual(await children(), []);
  await assertSameTurn(owner.workRoute);
});
