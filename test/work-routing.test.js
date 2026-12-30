import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addWorktree, worktrees } from '../server/git.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { createMcpManager, toolResultValue } from '../server/mcp-client.js';
import { teamClaimEvidence, teamIntegrationEvidence } from '../server/orchestration.js';
import { makeRepo, gitIn, reportGate, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const a = makeRepo(path.join(projects, 'alpha'));
  const b = makeRepo(path.join(projects, 'beta'));
  const h = await startTestServer({
    workspaces: { root: projects, repos: [a, b] },
    orchestration: { review: { promptTemplate: '#reviewer round={round} approve-at=1' } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const [alpha, beta] = ['alpha', 'beta'].map((name) => workspaces.find((ws) => ws.name === name));
  const root = workspaces.find((ws) => ws.kind === 'root');
  const tool = (sid, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': sid });
  const submit = (sid, nodes) => tool(sid, 'submit_plan', { nodes });
  const node = (id, repo, dependencies = []) => ({ id, access: 'write', workspaceId: repo.id, goal: 'Обнови контракт #done updated', acceptance: ['tested'], dependencies });
  const checks = await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [alpha.id]: 'node -e "0"', [beta.id]: 'node -e "0"' } } });
  assert.equal(checks.status, 200);
  return { h, state, root, alpha, beta, tool, submit, node };
}

test('a shared-folder coordinator can continue in a fresh chat without resuming the old route or broadening its projects', async t => {
  const { h, state, root, alpha, beta } = await setup(t);
  const read = async id => (await state()).sessions.find(s => s.id === id);
  const history = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  for (const workspaceIds of [[], [alpha.id]]) {
    const text = 'Сверь контракт возврата ' + (workspaceIds.length ? 'альфа' : 'в службах') + ' без изменений.';
    const { body: source } = await h.api('POST', '/api/sessions', {
      cwd: root.path, kind: 'chat', prompt: text, ...(workspaceIds.length && { workspaceIds }),
    });
    const from = await waitFor(async () => {
      const s = await read(source.id);
      return s?.turnCount && !s.turnClosing && s.status === 'idle' && s;
    }, { what: 'shared folder source' });
    assert.ok(from.readOnly && from.routingId && from.atRoot);
    const old = await history(source.id);
    const { body: branch, status } = await h.api('POST', '/api/sessions/' + from.id + '/continue-in-new-chat', { branch: true });
    assert.equal(status, 200, JSON.stringify(branch));
    assert.ok(!branch.turnCount && !branch.externalSessionId && !branch.routingId && !branch.taskId);
    assert.equal(branch.cwd, root.path);
    assert.equal(branch.branchedFrom.sessionId, from.id);
    assert.ok((await history(branch.id)).some(m => m.branchSource?.sessionId === from.id && m.text.includes(text)));
    const send = extra => h.api('POST', '/api/sessions/' + branch.id + '/messages', {
      text: 'Продолжи в этом чате', clientMessageId: 'branch-' + branch.id, ...extra,
    });
    if (workspaceIds.length) assert.equal((await send({ workspaceIds: [beta.id] })).status, 409);
    assert.equal((await send({ manualSend: !workspaceIds.length })).status, 200);
    await waitFor(async () => (await read(branch.id)).turnCount === 1);
    const next = await read(branch.id);
    assert.notEqual(next.routingId, from.routingId);
    assert.equal(next.role, 'coordinator');
    assert.deepEqual(next.workRoute.workspaceIds, workspaceIds);
    assert.deepEqual(await history(from.id), old);
  }
});

test('обычный вход допускает один план с двумя repo, дубль не открывает новые чаты, продолжение сохраняет результаты', async (t) => {
  const { h, state, root, alpha, beta, tool, submit, node } = await setup(t);
  const request = { cwd: root.path, kind: 'chat', prompt: 'Обнови общий контракт и проверь оба сервиса', workspaceIds: [alpha.id, beta.id] };
  const attempts = await Promise.all([h.api('POST', '/api/sessions', request), h.api('POST', '/api/sessions', request)]);
  assert.deepEqual(attempts.map(({ status }) => status), [200, 200]);
  const { id, workRoute } = attempts[0].body;
  assert.equal(attempts[1].body.id, id);
  assert.equal(workRoute.strategy, 'delegate');
  assert.equal((await tool(id, 'worker_start', { spec: '#done duplicate' })).status, 403);
  const plan = await submit(id, [node('a', alpha), node('b', beta)]);
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const checkpoint = async () => (await h.api('GET', '/api/work-runs/' + workRoute.id)).body;
  const accepted = await waitFor(async () => {
    const current = await checkpoint();
    return current.plan?.settledAt && current;
  }, { timeout: 24000, what: 'оба результата приняты' });
  assert.deepEqual(accepted.plan.nodes.map((n) => n.accepted), [['tested'], ['tested']]);
  assert.ok(accepted.plan.nodes.every((n) => n.checkpoints[0]?.head));
  const before = (await state()).sessions.filter((s) => s.parentId === id && s.plan).map((s) => s.id);
  const continued = await h.api('POST', '/api/handoff', { input: `Продолжи ${workRoute.id}` });
  assert.equal(continued.body.session.id, id);
  assert.equal(continued.body.routing.strategy, 'reuse');
  assert.equal(continued.body.routing.revision, 2);
  assert.deepEqual((await checkpoint()).plan.nodes, accepted.plan.nodes);
  assert.deepEqual((await state()).sessions.filter((s) => s.parentId === id && s.plan).map((s) => s.id), before);
  const staleTree = accepted.plan.nodes[0].checkpoints[0].cwd;
  fs.writeFileSync(path.join(staleTree, 'after-check.txt'), 'new changes');
  const stale = await h.api('POST', '/api/handoff', { input: 'Продолжи после правок в дереве', workRunId: workRoute.id });
  assert.equal(stale.body.session.id, id);
  assert.deepEqual((await checkpoint()).reconciliation.invalidated, ['a']);
});

test('a failed writer keeps its card across revision and an accepted sibling keeps its attempt', async (t) => {
  const { h, state, root, alpha, beta, tool, submit, node } = await setup(t);
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path,
    prompt: 'Implement two independent changes', workspaceIds: [alpha.id, beta.id] })).body;
  const broken = { ...node('a', alpha), goal: 'Check the first change\n#fail first check failed' };
  const sibling = node('b', beta);
  const initial = await submit(owner.id, [broken, sibling]);
  assert.equal(initial.status, 200, JSON.stringify(initial.body));
  const complete = () => waitFor(async () => {
    const plan = (await tool(owner.id, 'plan_status', {})).body;
    return plan.settledAt && plan;
  }, { timeout: 60000, what: 'both attempts settled' });
  const first = await complete();
  assert.deepEqual(first.nodes.map(n => n.state), ['failed', 'accepted']);
  const cards = (await state()).tasks.map(t => t.id);
  await waitFor(async () => !(await state()).sessions.find(s => s.id === first.nodes[0].sessionId)?.pid);
  const change = { revision: first.revision, nodes: [node('a', alpha), sibling] };
  assert.equal((await tool(owner.id, 'revise_plan', change)).status, 200);
  assert.equal((await tool(owner.id, 'revise_plan', change)).status, 409);
  const revised = await complete();
  assert.deepEqual(revised.nodes.map(n => n.state), ['accepted', 'accepted'], JSON.stringify(revised.nodes));
  assert.equal(revised.nodes[0].taskId, first.nodes[0].taskId);
  assert.notEqual(revised.nodes[0].sessionId, first.nodes[0].sessionId);
  // The attempt is unchanged. Direct chat opens only when the entire plan is accepted.
  assert.equal(first.nodes[1].canMessage, false);
  assert.deepEqual(revised.nodes[1], { ...first.nodes[1], canMessage: true });
  const contacts = await tool(owner.id, 'worker_list', { scope: 'contacts' });
  assert.ok(contacts.body.contacts.some(c => c.sessionId === first.nodes[1].sessionId));
  assert.deepEqual((await state()).tasks.map(t => t.id), cards);
});

test('routed coordinator and sibling repos share discovery and scoped receipts', async (t) => {
  const { h, state, root, alpha, beta, tool, submit } = await setup(t);
  const { body: owner } = await h.api('POST', '/api/sessions', {
    cwd: root.path, kind: 'chat', prompt: 'Обнови общий контракт и проверь оба сервиса\n#hang 12000', workspaceIds: [alpha.id, beta.id],
  });
  assert.equal(owner.role, 'coordinator');
  assert.equal(owner.readOnly, true);
  const nodes = [alpha, beta].map((repo) => ({
    id: repo.name, access: 'read', workspaceId: repo.id, goal: '#hang 8000', acceptance: ['contract'],
  }));
  const plan = await submit(owner.id, nodes);
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const workers = await waitFor(async () => {
    const live = (await state()).sessions.filter((s) => s.parentId === owner.id && s.plan && s.pid);
    return live.length === 2 && live;
  });
  const [a, b] = workers;
  const activeOwner = await waitFor(async () => (await state()).sessions.find((s) => s.id === owner.id && s.pid && s.mcpLease));
  const scoped = (actor, name, args) => h.api('POST', '/api/agent/' + name, args, {
    'x-harness-session': actor.id, 'x-harness-token': deriveMcpToken(h.srv.token, actor.id, actor.mcpLease.id),
  });
  const discovery = (await scoped(a, 'inspect_context', {})).body;
  assert.equal(discovery.team.revision, plan.body.revision);
  assert.ok(discovery.team.members.some((item) => item.sessionId === b.id && item.workspaceId === b.workspaceId && item.canMessage));
  const foreign = (await h.api('POST', '/api/tasks', { title: 'Unrelated task', workspaceId: beta.id })).body;
  assert.equal((await scoped(a, 'task_get', { id: foreign.id })).status, 403);
  const send = (actor, to, subtype = 'info', plan_revision = plan.body.revision) =>
    scoped(actor, 'send_message', { to, body: 'Contract schema confirmed', subtype, plan_revision });
  const directed = await send(activeOwner, b.id);
  assert.equal(directed.status, 200, JSON.stringify(directed.body));
  assert.equal(directed.body.target, b.id);
  const sibling = await send(a, b.id, 'dependency_result');
  assert.equal(sibling.status, 200, JSON.stringify(sibling.body));
  assert.equal((await send(activeOwner, b.id, 'info', plan.body.revision - 1)).status, 409);
  assert.equal((await send(a, '@all')).status, 403);
  const groupArgs = { to: '@all', body: 'Same group operation', client_op_id: 'pinned-plan-recipients' };
  const broadcast = await scoped(activeOwner, 'send_message', groupArgs);
  assert.deepEqual(broadcast.body.targets.map((item) => item.target).sort(), workers.map((worker) => worker.id).sort());
  assert.ok(broadcast.body.targets.every((item) => item.accepted && item.receipt.id));
  assert.equal((await h.api('POST', '/api/sessions/' + b.id + '/stop')).status, 200);
  await waitFor(async () => {
    const snapshot = (await tool(owner.id, 'plan_status', {})).body;
    return snapshot.nodes.find((node) => node.id === b.plan.nodeId).state === 'cancelled';
  });
  const revised = await tool(owner.id, 'revise_plan', { revision: plan.body.revision,
    nodes: nodes.map((node) => node.id === b.plan.nodeId ? { ...node, goal: 'New attempt #hang 8000' } : node) });
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  const replacement = await waitFor(async () => (await state()).sessions.find((s) => s.id !== b.id &&
    s.plan?.planId === plan.body.id && s.plan.nodeId === b.plan.nodeId && s.pid));
  assert.equal((await send(activeOwner, b.id, 'info', revised.body.revision)).status, 403);
  const retry = await scoped(activeOwner, 'send_message', groupArgs);
  assert.deepEqual(retry.body.targets.map((item) => item.target).sort(), workers.map((worker) => worker.id).sort());
  assert.ok(!retry.body.targets.some((item) => item.target === replacement.id));
});

test('team claim projection checks assignment and physical tree, including background leases', () => {
  const tree = path.resolve('fixture-tree');
  const session = { workspaceId: 'ws', worktreePath: tree, status: 'idle' };
  const node = { id: 'api', attemptId: 'current' };
  const plan = { id: 'work' };
  const paths = Array.from({ length: 10 }, (_, n) => n + '.txt');
  const claim = { workspaceId: 'ws', tree, paths, planId: plan.id, nodeId: node.id, attemptId: node.attemptId,
    repo: 'private-common-dir', targets: ['release'], base: 'recorded-base' };
  assert.deepEqual(teamClaimEvidence(claim, session, plan, node),
    { paths: paths.slice(0, 8), total: 10, targets: ['release'], base: 'recorded-base' });
  for (const patch of [{ workspaceId: 'other' }, { tree: path.resolve('other-tree') }, { planId: 'old' }, { nodeId: 'other' }, { attemptId: 'old' }]) {
    assert.equal(teamClaimEvidence({ ...claim, ...patch }, session, plan, node), null);
  }
  assert.equal(teamClaimEvidence(undefined, session, plan, node), null);
});

test('team integration projection preserves the observed failure class and bounds hunk evidence', () => {
  const node = { id: 'combine', workspaceId: 'ws', state: 'blocked', attemptRevision: 2,
    integration: { outcome: { base: 'base', head: 'combined', paths: ['same.txt'], kind: 'checks_failed',
      failedCheck: { commandDigest: 'digest', code: 1, command: 'private command' },
      hunks: [{ nodeId: 'api', path: 'same.txt', ranges: Array(6).fill({ start: 5, count: 1 }) }] } } };
  const outcome = teamIntegrationEvidence(node);
  assert.equal(outcome.kind, 'checks_failed');
  assert.deepEqual(outcome.conflicts, []);
  assert.equal(outcome.hunks[0].ranges.length, 4);
  assert.equal(outcome.hunksTruncated, true);
  assert.equal(outcome.accepted, false);
  assert.ok(!JSON.stringify(outcome).includes('private command'));
  node.integration.outcome.kind = 'path_overlap';
  assert.equal(teamIntegrationEvidence(node).kind, 'unknown');
});

test('prelaunch preview selects an allowed configured agent only for the same MCP and task', async t => {
  const { h, state, root, alpha, beta, tool, submit } = await setup(t);
  const server = 'exact-proof';
  const cfg = h.srv.config;
  cfg.agentMcpServers = { [server]: { command: process.execPath, args: ['scripts/mock-mcp.js'] } };
  cfg.agents.alternate = { ...cfg.agents.mock };
  cfg.agents.unrelated = { ...cfg.agents.mock, settings: { mcpServers: { [server]: { command: 'wrong-provider' } } } };
  cfg.agents.mock.mcpExclude = [server];
  const lead = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path,
    prompt: 'Implement changes across both repositories\n#hang 30000', workspaceIds: [alpha.id,beta.id] })).body;
  const node = { id: 'check', workspaceId: alpha.id, access: 'write', goal: 'Inspect the fixture\n#hang 10000',
    requiredMcp: [{server,tool:'verify'}], acceptance: ['verified'] };
  const first = await submit(lead.id,[node]);
  assert.equal(first.status,200,JSON.stringify(first.body));
  const preview = (revision = first.body.revision) => tool(lead.id,'inspect_context',{assignment_node: node.id,plan_revision:revision});
  const view = (await preview()).body.assignmentPreview;
  assert.ok(view.agents.includes('alternate'),JSON.stringify(view));
  assert.ok(!view.agents.includes('unrelated'));
  cfg.mcpDisabled = [server];
  assert.deepEqual((await preview()).body.assignmentPreview.agents,[]);
  cfg.mcpDisabled = [];
  const settingsDir = path.join(alpha.path,'.gigacode');
  fs.mkdirSync(settingsDir,{recursive:true});
  const settingsPath = path.join(settingsDir,'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({mcp:{excluded:[server]}}));
  assert.deepEqual((await preview()).body.assignmentPreview.agents,[]);
  fs.unlinkSync(settingsPath);
  const change = agent => tool(lead.id,'revise_plan',{revision:first.body.revision,nodes:[{...node,agent}]});
  assert.equal((await tool(lead.id,'revise_plan',{revision:first.body.revision,nodes:[{...node,agent:'alternate',requiredMcp:[{server,tool:'other'}]}]})).status,409);
  assert.equal((await change('unrelated')).status,403);
  const revised = await change('alternate');
  assert.equal(revised.status,200,JSON.stringify(revised.body));
  const worker = await waitFor(async () => (await state()).sessions.find(s => s.plan?.planId === first.body.id && s.pid));
  assert.equal(worker.agent,'alternate');
  assert.deepEqual(worker.plan.requiredMcp,node.requiredMcp);
  assert.equal((await preview()).status,409);
  assert.equal((await preview(revised.body.revision)).body.assignmentPreview.phase,'next_revision');
  assert.equal((await tool(lead.id,'revise_plan',{revision:revised.body.revision,nodes:[node]})).status,409);
  assert.equal((await state()).sessions.find(s => s.id === worker.id).agent,'alternate');
  assert.equal((await tool(worker.id,'inspect_context',{assignment_node:'check',plan_revision:revised.body.revision})).status,403);
  assert.equal((await tool(worker.id,'mcp_enable',{action:'disable',server,expected_revision:0,plan_revision:revised.body.revision})).status,409);
  const self = await h.api('POST','/api/agent/mcp_enable',{action:'enable',server,expected_revision:0,plan_revision:revised.body.revision},
    {'x-harness-session':worker.id,'x-harness-token':deriveMcpToken(h.srv.token,worker.id,worker.mcpLease.id)});
  assert.equal(self.body.state,'pending',JSON.stringify(self.body));
  assert.equal((await tool(lead.id,'mcp_enable',{action:'replace',servers:[],session_id:worker.id,expected_revision:0,plan_revision:revised.body.revision})).status,409);
});

test('own MCP assignment is atomic, retryable and does not trigger a new chat turn', async t => {
  const { h, state, alpha, tool } = await setup(t);
  const [a,b] = ['fixture-a','fixture-b'];
  h.srv.config.agentMcpServers = Object.fromEntries([a,b].map(n => [n, { command: process.execPath, args: ['scripts/mock-mcp.js'] }]));
  const chat = (await h.api('POST','/api/sessions',{ kind: 'chat', agent: 'mock', cwd: alpha.path, prompt: 'hello' })).body;
  const read = async () => (await state()).sessions.find(s => s.id === chat.id);
  await waitFor(async () => { const s = await read(); return s.externalSessionId && s.status === 'idle' && !s.turnClosing; });
  const send = (action, servers, expected_revision) => tool(chat.id, 'mcp_enable', { action, servers, expected_revision });
  const lost = await fetch(h.srv.url + '/api/agent/mcp_enable', { method: 'POST',
    headers: { 'x-harness-token': h.srv.token, 'x-harness-session': chat.id, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'disable', servers: [a,b], expected_revision: 0 }) });
  assert.equal(lost.status, 200);
  await lost.body.cancel();
  const first = await send('disable',[a,b],0);
  assert.equal(first.status,200,JSON.stringify(first.body));
  assert.equal(first.body.assignmentRevision,1);
  assert.deepEqual(await send('disable',[b,a],0), first);
  assert.deepEqual((await read()).mcpDisabled.filter(n => [a,b].includes(n)), [a,b]);
  assert.equal((await send('enable',[a],0)).status,409);
  assert.equal((await send('enable',[a],1)).body.assignmentRevision,2);
  const changed = await send('replace',[b],2);
  assert.equal(changed.body.assignmentRevision,3);
  assert.deepEqual(await send('replace',[b],2),changed);
  assert.equal((await send('disable',[b],3)).body.assignmentRevision,4);
  assert.equal((await send('replace',[b],2)).status,409);
  h.srv.config.mcpDisabled = [b];
  assert.equal((await send('replace',[a,b],4)).status,403);
  assert.equal((await read()).mcpAssignmentRevision,4);
  assert.equal((await read()).turnCount,1);
  h.srv.config.mcpDisabled = [];
  assert.equal((await h.api('POST','/api/sessions/'+chat.id+'/messages',{text:'#hang 1800'})).status,200);
  await waitFor(async () => (await read()).status === 'running');
  const pending = await send('replace',[a,b],4);
  assert.equal(pending.body.state,'pending');
  assert.deepEqual(await send('replace',[b,a],4),pending);
  h.srv.config.mcpDisabled = [b];
  const blocked = await waitFor(async () => { const s = await read(); return s.workerMcpResult?.state === 'limited' && s; });
  assert.equal(blocked.mcpAssignmentRevision,4);
  assert.deepEqual(blocked.mcpInclude,[]);
  assert.equal(blocked.turnCount,2);
});

test('coordinator assigns a deferred MCP to its active writer at the next safe turn', async t => {
  const { h, state, root, alpha, beta, tool, submit } = await setup(t);
  const server = 'fixture-reader';
  h.srv.config.agentMcpServers = { [server]: { command: process.execPath, args: ['scripts/mock-mcp.js'] } };
  h.srv.config.orchestration.subagentMcpExclude = [server];
  const lead = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path,
    prompt: 'Implement two repository changes\n#hang 30000', workspaceIds: [alpha.id, beta.id] })).body;
  const plan = await submit(lead.id, [{ id: 'writer', workspaceId: alpha.id, access: 'write',
    goal: 'Inspect the existing fixture\n#hang 4000', acceptance: ['reviewed'] }]);
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const worker = await waitFor(async () => (await state()).sessions.find(s => s.parentId === lead.id && s.pid && s.externalSessionId));
  const owner = (await state()).sessions.find(s => s.id === lead.id);
  const args = { server, session_id: worker.id, plan_revision: plan.body.revision };
  const discovery = (await tool(worker.id, 'inspect_context', { mcp_query: server })).body.facilities;
  assert.deepEqual(discovery.mcp.find(row => row.canEnable)?.enableRequest,
    { action: 'enable', server, expected_revision: 0, plan_revision: plan.body.revision });
  const request = (a = args) => h.api('POST', '/api/agent/mcp_enable', a, { 'x-harness-session': owner.id,
    'x-harness-token': deriveMcpToken(h.srv.token, owner.id, owner.mcpLease.id) });
  assert.equal((await request({ ...args, plan_revision: 0 })).status, 409);
  assert.equal((await request({ ...args, session_id: lead.id })).status, 403);
  h.srv.config.orchestration.mcpRoleExclude = { team: [server] };
  assert.equal((await request()).status, 403);
  h.srv.config.orchestration.mcpRoleExclude.team = [];
  h.srv.config.mcpDisabled = [server];
  assert.equal((await request()).status, 403);
  h.srv.config.mcpDisabled = [];
  for (const autonomy of ['consult', 'no_questions']) {
    assert.equal((await h.api('PATCH', '/api/sessions/' + lead.id, { autonomy })).status, 200);
    const result = await request();
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.state, autonomy === 'consult' ? 'proposed' : 'pending');
    if (autonomy === 'consult') assert.equal((await request()).body.noticeId, result.body.noticeId);
    assert.ok(!(await state()).sessions.find(s => s.id === worker.id).mcpInclude?.includes(server));
  }
  assert.equal((await request()).body.state, 'pending');
  const followup = await tool(lead.id, 'send_message', { to: worker.id, body: 'Inspect the next fixture', subtype: 'info' });
  assert.ok(followup.body.receipt.id);
  const next = await waitFor(async () => (await state()).sessions.find(s => s.id === worker.id && s.turnCount === 2 && s.workerMcpResult?.state === 'requested'));
  assert.equal(next.cwd, worker.cwd);
  assert.equal(next.externalSessionId, worker.externalSessionId);
  assert.deepEqual(next.mcpInclude, [server]);
  const settings = JSON.parse(fs.readFileSync(next.settingsPath, 'utf8'));
  assert.ok(!settings.mcp?.excluded?.includes(server));
  const history = (await h.api('GET', '/api/sessions/' + worker.id + '/messages')).body;
  assert.equal(history.filter(m => m.kind === 'system' && m.text.includes('Координатор запросил MCP')).length, 1);
});

for (const loadSession of [true, false]) test('dynamic MCP preserves an active ACP write and original session, loadSession=' + loadSession, async t => {
  const { h, state, root, alpha, beta, tool, submit } = await setup(t);
  const server = 'fixture-reader';
  Object.assign(h.srv.config.agents.mock, { transport: 'acp', command: [process.execPath, path.resolve('scripts/mock-acp-agent.js')],
    env: { MOCK_ACP_NO_LOAD: loadSession ? '0' : '1' } });
  h.srv.config.agentMcpServers = { [server]: { command: process.execPath, args: ['scripts/mock-mcp.js'] } };
  h.srv.config.orchestration.subagentMcpExclude = [server];
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path,
    prompt: 'Implement changes in both repositories', workspaceIds: [alpha.id, beta.id] })).body;
  const plan = await submit(owner.id, [{ id: 'writer', workspaceId: alpha.id, access: 'write',
    goal: 'Apply the fixture operation\n#effecttool', acceptance: ['reviewed'] }]);
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const worker = await waitFor(async () => (await state()).sessions.find(s => s.parentId === owner.id && s.externalSessionId && s.status === 'running'));
  const firstSettings = JSON.parse(fs.readFileSync(worker.settingsPath, 'utf8'));
  assert.ok(firstSettings.mcpServers[server]);
  assert.ok(!firstSettings.mcp?.excluded?.includes(server));
  const request = await tool(owner.id, 'mcp_enable', { action: 'replace', servers: [server],
    expected_revision: 0, session_id: worker.id, plan_revision: plan.body.revision });
  assert.equal(request.body.state, 'pending', JSON.stringify(request.body));
  assert.ok((await tool(owner.id, 'send_message', { to: worker.id, body: 'Inspect the receipt only', subtype: 'info' })).body.receipt.id);
  const result = await waitFor(async () => (await state()).sessions.find(s => s.id === worker.id && s.workerMcpResult && s.turnCount === 2 && s.status === 'idle'),
    { timeout: 20000, what: 'the original queued message starts after the side effect' });
  assert.equal(result.workerMcpResult.state, loadSession ? 'requested' : 'limited', JSON.stringify(result.workerMcpResult));
  assert.equal(result.externalSessionId, worker.externalSessionId);
  assert.equal(!!result.mcpInclude?.includes(server), loadSession);
  const transcript = (await h.api('GET', '/api/sessions/' + worker.id + '/messages')).body;
  assert.ok(transcript.some(m => m.turn === 2 && m.kind === 'assistant' && m.text.includes(loadSession ? 'loaded, ACP mock, turn 2' : 'ACP mock, turn 2')));
  assert.equal(fs.readFileSync(path.join(worker.cwd, 'effect-tool.log'), 'utf8'), 'once\n');
});

test('shared contracts address admitted producers and consumers across Git worktrees and repositories via MCP stdio', async t => {
  const { h, state, root, alpha, beta, submit } = await setup(t);
  const localReport = reportGate(t);
  h.srv.config.agents.mock.command = localReport.command;
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path,
    prompt: 'Implement shared API contract across both services\n#hang 60000', workspaceIds: [alpha.id, beta.id] })).body;
  h.srv.config.mcpServers.catalogFixture = { agentEnabled: true, url:'http://127.0.0.1:1/discovery-only' };
  const discover = args => h.api('POST', '/api/agent/inspect_context', { mcp_query:'catalogFixture', ...args }, { 'x-harness-session': owner.id });
  const ownPolicy = (await discover({})).body.facilities;
  assert.equal(ownPolicy.mcp[0].direct,false);
  assert.equal(ownPolicy.blocked, false);
  assert.ok([alpha.id, beta.id].includes(ownPolicy.workerRoute.workspaceId));
  const projected = (await discover({workspace_id:alpha.id,role:'worker',read_only:false})).body.facilities;
  assert.equal(projected.preview,true);assert.equal(projected.readOnly,false);
  assert.equal(projected.mcp[0].direct,true);
  assert.equal(projected.mcp[0].connectionState,'unknown');
  const projectedRead = (await discover({workspace_id:alpha.id,role:'worker',read_only:true})).body.facilities;
  assert.equal(projectedRead.mcp[0].direct,false);
  const nodes = [['api', alpha, 'write'], ['local', alpha, 'read'], ['client', beta, 'read']].map(([id, ws, access]) => ({
    id, workspaceId: ws.id, access, goal: 'Inspect the shared API fixture\n#hang 60000',
    acceptance: ['contract checked'], ...(access === 'write' && { writePaths: ['response.json'] }),
  }));
  nodes[1].goal = 'Inspect the local API\n#await-local-report';
  nodes.push({ ...nodes[2], id: 'later', dependencies: ['local'] });
  const submitted = await submit(owner.id, nodes);
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const active = await waitFor(async () => {
    const all = (await state()).sessions.filter(s => s.pid && s.mcpLease);
    return all.some(s => s.id === owner.id) && all.filter(s => s.parentId === owner.id && s.plan).length === 3 &&
      all.some(s => s.plan?.nodeId === 'local' && s.externalSessionId === s.id) && all;
  }, { timeout: 30000, what: 'three admitted workers on two Git repositories' });
  const [writer, local, client] = nodes.map(n => active.find(s => s.plan?.nodeId === n.id));
  const token = s => deriveMcpToken(h.srv.token, s.id, s.mcpLease.id);
  const http = (s, tool, args) => h.api('POST', '/api/agent/' + tool, args,
    { 'x-harness-session': s.id, 'x-harness-token': token(s) });
  const mcp = createMcpManager({ root: process.cwd(), dataDir: h.dataDir, mcpServersFrom: null,
    mcpServers: { peerFixture: { transport: 'stdio', command: process.execPath, args: ['mcp/harness-mcp.js'],
      env: { HARNESS_URL: h.srv.url, HARNESS_TOKEN: token(client), HARNESS_SESSION_ID: client.id } } } });
  const stdio = async (tool, args) => toolResultValue(await mcp.callTool('peerFixture', tool, args));
  const plan_revision = submitted.body.revision;
  fs.writeFileSync(path.join(writer.cwd, 'response.json'), '{}');
  const coordinator = active.find(s => s.id === owner.id);
  const address = 'https://git.example.invalid/fixture/client/pulls/42';
  const name = 'contractReader';
  const endpoint = { command: process.execPath, args: [path.resolve('scripts/mock-mcp.js'), '--fixtures', h.dataDir, '--server', name] };
  fs.writeFileSync(path.join(h.dataDir, name + '.read_contract.json'), JSON.stringify({ address, status: 'read', body: 'The client expects items.' }));
  h.srv.config.mcpServers[name] = { ...endpoint, agentEnabled: false };
  h.srv.config.integrations.scopedOperations = [{ enabled: true, server: name, id: 'read-contract', mode: 'read', tool: 'read_contract',
    roles: ['worker'], profiles: ['mock'], workspaces: [beta.id], urlPrefix: 'https://git.example.invalid/fixture/', urlArg: 'url',
    connection: { ...endpoint, transport: 'stdio', credentialScope: name } }];
  assert.equal((await h.api('PATCH', '/api/tasks/' + coordinator.assignmentId, { pr: { url: address, index: 42 } })).status, 200);
  const facilities = (await http(writer, 'inspect_context', { mcp_query: 'read-contract' })).body.facilities;
  assert.deepEqual(facilities.peerReads.map(p => [p.id, p.sessionId]), [['read-contract', client.id]]);
  assert.deepEqual(facilities.scopedOperations, []);
  const teamPolicy = (nodeId, id = owner.id) => h.api('GET', '/api/sessions/' + id + '/mcp-discovery?nodeId=' + encodeURIComponent(nodeId));
  const activePolicy = await teamPolicy(client.plan.nodeId);
  assert.equal(activePolicy.status, 200);
  assert.equal(activePolicy.body.preview, false);
  assert.deepEqual(activePolicy.body.scopedOperations.map(op => op.id), ['read-contract']);
  const pendingPolicy = await teamPolicy('later');
  assert.equal(pendingPolicy.status, 200, JSON.stringify(pendingPolicy.body));
  assert.equal(pendingPolicy.body.preview, true);
  assert.equal((await teamPolicy('not-in-plan')).status, 404);
  assert.equal((await teamPolicy(client.plan.nodeId, writer.id)).status, 403);
  assert.equal((await http(writer, 'inspect_context', {role:'worker', read_only:false})).status, 403);
  const inspect = await http(writer, 'send_message', { to: client.id, subtype: 'read_request', plan_revision,
    body: 'Read the assigned PR using read-contract, then return the expected response field.' });
  assert.ok(inspect.body.receipt.id);
  const read = await stdio('workflow_read_source', { kind: 'pr' });
  assert.equal(read.body, 'The client expects items.', JSON.stringify(read));
  assert.ok((await stdio('send_message', { to: writer.id, subtype: 'dependency_result', plan_revision, body: read.body })).receipt.id);
  const view = await stdio('worktree_peers', { scope: 'team', session_id: writer.id });
  assert.equal(view.members.length, 1);
  const peer = view.members[0];
  assert.deepEqual(peer.planned.paths, ['response.json']);
  assert.equal(peer.granted, null);
  assert.equal(peer.accepted, null);
  assert.equal(peer.git.sameRepository, false);
  assert.equal(peer.git.targetRelation, 'different_repository');
  assert.equal(peer.git.sameWorktree, false);
  assert.deepEqual(peer.git.changes.map(f => f.path), ['response.json']);
  assert.ok(peer.git.observedAt && peer.git.head);
  const adjacent = await http(local, 'worktree_peers', { scope: 'team', session_id: writer.id });
  assert.equal(adjacent.status, 200, JSON.stringify(adjacent.body));
  assert.equal(adjacent.body.members[0].git.sameRepository, true);
  assert.equal(adjacent.body.members[0].git.sameWorktree, false);
  const request = { to: writer.id, subtype: 'read_request', body: 'Read the response shape and send the field name', plan_revision };
  assert.ok((await stdio('send_message', request)).receipt.id);
  assert.ok((await http(local, 'send_message', request)).body.receipt.id);
  assert.equal((await http(client, 'worktree_claim', { paths: ['forbidden'] })).status, 403);
  const proposal = { to: 'parent', subtype: 'contract_proposal', issue_kind: 'api', evidence: 'response.json has no items field',
    producer_ids: ['api'], consumer_ids: ['client', 'later'], body: 'Expose an items array', plan_revision };
  const first = await stdio('send_message', proposal);
  assert.ok(first.proposalId && first.receipt.id);
  assert.equal((await stdio('send_message', proposal)).receipt.id, first.receipt.id);
  assert.equal((await http(writer, 'inspect_context', {})).body.team.contracts.length, 0);
  assert.equal((await http(client, 'worktree_peers', { scope: 'related', session_id: writer.id })).status, 200);
  assert.equal((await http(local, 'worktree_peers', { scope: 'related', session_id: writer.id })).status, 403);
  const confirm = { to: 'affected', subtype: 'contract_confirmation', proposal_id: first.proposalId,
    body: 'Use items for the producer and consumer', plan_revision };
  assert.equal((await http(writer, 'send_message', confirm)).status, 403);
  const confirmed = await http(coordinator, 'send_message', confirm);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.deepEqual(confirmed.body.targets.map(v => v.target).sort(), [writer.id, client.id].sort());
  assert.deepEqual((await http(coordinator, 'send_message', confirm)).body.targets.map(t => t.receipt.id),
    confirmed.body.targets.map(t => t.receipt.id));
  assert.equal((await http(writer, 'inspect_context', {})).body.team.contracts[0].confirmedBy, owner.id);
  assert.equal((await http(local, 'inspect_context', {})).body.team.contracts.length, 0);
  assert.equal((await http(client, 'send_message', { ...proposal, to: writer.id })).status, 403);
  assert.equal((await http(coordinator, 'send_message', { ...confirm, plan_revision: 0 })).status, 409);
  const unrelated = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: beta.path })).body;
  assert.equal((await http(client, 'worktree_peers', { scope: 'team', session_id: unrelated.id })).status, 403);
  assert.equal((await http(client, 'send_message', { ...request, to: unrelated.id })).status, 403);
  const settled = await http(local, 'worker_done', { status: 'done', summary: 'Inspected local API',
    attemptId: local.plan.attemptId, criteria: nodes[1].acceptance });
  assert.equal(settled.status, 200, JSON.stringify(settled.body));
  localReport.release();
  const finished = await waitFor(async () => (await state()).sessions.find(s => s.id === local.id &&
    s.finishedAt && !s.pid && !s.turnClosing), { what: 'local participant exited after worker_done' });
  assert.ok(['idle', 'done'].includes(finished.status), finished.status);
  const late = await waitFor(async () => (await state()).sessions.find(s => s.plan?.nodeId === 'later' && s.pid && s.mcpLease),
    { timeout: 25000, what: 'dependent receives the already confirmed contract' }).catch(async error => {
    const snapshot = (await http(coordinator, 'plan_status', {})).body;
    throw new Error(error.message + ' ' + JSON.stringify(snapshot.nodes?.map(({ id, state, reason, waitReason }) => ({ id, state, reason, waitReason }))));
  });
  const lateView = await http(late, 'inspect_context', {});
  assert.equal(lateView.body.team.contracts[0].id, first.proposalId);
  assert.ok(lateView.body.team.members.find(m => m.sessionId === local.id).accepted.snapshots[0].fingerprint);
  assert.equal((await http(writer, 'send_message', { ...request, to: local.id })).status, 409);
  const lateNotices = (await state()).sessions.find(s => s.id === late.id).queue
    .filter(q => q.agentMessage?.subtype === 'contract_confirmation');
  const history = (await h.api('GET', '/api/sessions/' + late.id + '/messages')).body;
  assert.equal(lateNotices.length + history.filter(m => m.agentMessage?.subtype === 'contract_confirmation').length, 1);
});

test('простой вопрос в общей папке открывает один чат без допуска плана', async (t) => {
  const { h, state, root, alpha, submit, node } = await setup(t);
  const response = await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path, prompt: 'Что такое worktree?' });
  assert.equal(response.status, 200);
  assert.equal(response.body.workRoute.strategy, 'direct');
  await waitFor(() => fs.existsSync(response.body.settingsPath), { what: 'настройки координатора' });
  const settings = JSON.parse(fs.readFileSync(response.body.settingsPath, 'utf8'));
  assert.ok(settings.tools.exclude.includes('run_shell_command'));
  assert.ok(settings.tools.exclude.includes('agent'));
  assert.deepEqual(Object.keys(settings.mcpServers), ['harness']);
  assert.equal((await submit(response.body.id, [node('x', alpha)])).status, 409);
  assert.equal((await state()).sessions.filter((s) => s.parentId === response.body.id).length, 0);
});

test('похожее имя, неизвестный ID и неоднозначный repo не запускают исполнителя', async (t) => {
  const { h, alpha, submit, node } = await setup(t);
  const goals = await Promise.all(['Обнови обработку запросов', 'Проверь обработку запросов'].map((input) =>
    h.api('POST', '/api/handoff', { input, workspaceIds: [alpha.id] })));
  assert.ok(goals.every((goal) => goal.status === 200));
  const ambiguous = await h.api('POST', '/api/handoff', { input: 'Продолжи обработку запросов', workspaceIds: [alpha.id] });
  const unknown = await h.api('POST', '/api/handoff', { input: 'Продолжи EXAMPLE-111' });
  for (const response of [ambiguous, unknown]) {
    assert.equal(response.status, 200);
    assert.equal(response.body.routing.state, 'selection_required');
    assert.equal(response.body.session.turnCount ?? 0, 0);
    assert.equal((await submit(response.body.session.id, [node('x', alpha)])).status, 409);
  }
  const candidates = (await h.api('GET', '/api/work-runs/' + ambiguous.body.routing.id)).body.candidates;
  assert.equal(candidates.length, 2);
  const picked = await h.api('POST', '/api/sessions/' + ambiguous.body.session.id + '/messages', {
    text: 'Продолжи: первый вариант', workRunId: goals[0].body.routing.id,
  });
  assert.equal(picked.body.sessionId, goals[0].body.session.id);
});

test('продолжение учитывает похожие поручения в очереди до первого запуска', async t => {
  const { h, alpha } = await setup(t);
  const { instanceId } = (await h.api('GET', '/api/runtime/status')).body;
  assert.equal((await h.api('POST', '/api/runtime/pause', { instanceId })).status, 200);
  const send = async input => (await h.api('POST', '/api/handoff', { input, workspaceIds: [alpha.id] })).body;
  const first = await send('Обнови обработку запросов');
  const second = await send('Проверь обработку запросов');
  assert.equal(first.session.turnCount, 0);
  assert.equal(second.session.turnCount, 0);
  const next = await send('Продолжи обработку запросов');
  assert.equal(next.routing.state, 'selection_required');
  assert.deepEqual(new Set(next.routing.candidates.map(c => c.sessionId)), new Set([first.session.id, second.session.id]));
  assert.equal(next.session.turnCount, 0);
});

test('рабочее дерево с dirty изменениями не становится базой writer', async (t) => {
  const { h, alpha, submit, node } = await setup(t);
  const filename = path.join(alpha.path, 'dirty.txt');
  fs.writeFileSync(filename, 'Незакоммичённый результат\n');
  const run = await h.api('POST', '/api/handoff', { input: 'Исправь контракт', workspaceIds: [alpha.id] });
  const rejected = await submit(run.body.session.id, [node('x', alpha)]);
  assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
  assert.equal(fs.readFileSync(filename, 'utf8'), 'Незакоммичённый результат\n');
  assert.match(gitIn(alpha.path, 'status', '--porcelain'), /dirty/);
});

test('продолжение /full-task с ранее назначенным worker оставляет один workflow', async (t) => {
  const { h, root, alpha, state, tool, submit, node } = await setup(t);
  const coordinator = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path, prompt: '/full-task Согласуй исправление' })).body;
  await waitFor(async () => (await state()).sessions.find((s) => s.id === coordinator.id)?.turnCount, { what: 'legacy turn' });
  const writer = await tool(coordinator.id, 'worker_start', { workspace: alpha.name, spec: '#done legacy worker' });
  assert.equal(writer.status, 200, JSON.stringify(writer.body));
  const continued = await h.api('POST', '/api/handoff', { input: 'Продолжи ранее розданные задания', sessionId: coordinator.id });
  assert.equal(continued.body.session.id, coordinator.id);
  assert.equal(continued.body.routing.strategy, 'reuse');
  assert.equal((await submit(coordinator.id, [node('repeat', alpha)])).status, 409);
  const workers = (await state()).sessions.filter((s) => s.parentId === coordinator.id);
  assert.deepEqual(workers.map((s) => s.id), [writer.body.id]);
});

test('параллельные результаты одного repo сохраняются отдельно и блокируют неподтверждённое объединение', async (t) => {
  const { h, alpha, submit, node } = await setup(t);
  const base = gitIn(alpha.path, 'rev-parse', 'HEAD').trim();
  const run = await h.api('POST', '/api/handoff', { input: 'Обнови две независимые части контракта', workspaceIds: [alpha.id] });
  const res = await submit(run.body.session.id, [node('one', alpha), node('two', alpha), node('combine', alpha, ['one', 'two'])]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const result = await waitFor(async () => {
    const route = (await h.api('GET', '/api/work-runs/' + run.body.routing.id)).body;
    return route.plan?.settledAt && route.plan;
  }, { timeout: 24000, what: 'завершение проверки на двух деревьях' });
  const [one, two, combine] = result.nodes;
  assert.deepEqual(result.nodes.map((n) => n.state), ['accepted', 'accepted', 'blocked']);
  assert.match(combine.reason, /one.*two.*сохранены/);
  const paths = [one, two].map((n) => n.checkpoints[0].cwd);
  assert.notEqual(paths[0], paths[1]);
  assert.ok(paths.every((cwd) => fs.existsSync(cwd) && gitIn(cwd, 'rev-parse', 'HEAD').trim() === base));
  assert.equal(gitIn(alpha.path, 'rev-parse', 'HEAD').trim(), base);
});

test('точное Git-дерево выбирает нужного worker при одинаковых именах веток', async (t) => {
  const { h, alpha, beta, state } = await setup(t);
  const a = path.join(path.dirname(alpha.path), 'alpha-checkout');
  const b = path.join(path.dirname(beta.path), 'beta-checkout');
  gitIn(alpha.path, 'worktree', 'add', '-b', 'feature/same', a);
  gitIn(beta.path, 'worktree', 'add', '-b', 'feature/same', b);
  const sA = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: a, title: 'Одинаковое название' })).body;
  const sB = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: b, title: 'Одинаковое название' })).body;
  const file = path.join(a, 'pending.txt');
  fs.writeFileSync(file, 'user work');
  const reused = await h.api('POST', '/api/handoff', { input: 'Продолжи изменения', worktree: a });
  assert.equal(reused.status, 200);
  assert.equal(reused.body.session.id, sA.id);
  assert.equal(reused.body.routing.strategy, 'reuse');
  assert.equal(fs.readFileSync(file, 'utf8'), 'user work');
  const current = await state();
  assert.equal(current.sessions.length, 2);
  assert.equal(current.sessions.find((session) => session.id === sB.id).turnCount ?? 0, 0);
});

test('зависимый routed writer получает отдельное дерево на чистом принятом HEAD', async (t) => {
  const { h, alpha, submit, node } = await setup(t);
  const run = await h.api('POST', '/api/handoff', { input: 'Обнови контракт и проверь потребителя', workspaceIds: [alpha.id] });
  const result = await submit(run.body.session.id, [node('first', alpha), node('dependent', alpha, ['first'])]);
  assert.equal(result.status, 200);
  const settled = await waitFor(async () => {
    const route = (await h.api('GET', '/api/work-runs/' + run.body.routing.id)).body;
    return route.plan?.settledAt && route.plan;
  }, { timeout: 24000, what: 'зависимый узел в отдельном дереве' });
  assert.deepEqual(settled.nodes.map((n) => n.state), ['accepted', 'accepted']);
  const [first, dependent] = settled.nodes.map((n) => n.checkpoints[0]);
  assert.equal(dependent.head, first.head);
  assert.notEqual(dependent.cwd, first.cwd);
});

test('routed messages keep receipts when the first reply is lost and the chat has already started', async (t) => {
  const { h, root } = await setup(t);
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const url = '/api/sessions/' + source.id + '/messages';
  const msg = { text: 'Что такое worktree?', clientMessageId: 'route-first-message' };
  const sent = await h.api('POST', url, msg);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.sessionId, source.id);
  assert.equal(sent.body.receipt.clientMessageId, msg.clientMessageId);
  const transcript = async () => (await h.api('GET', url)).body;
  await waitFor(async () => (await transcript()).some((m) => m.kind === 'assistant'));
  const replay = await h.api('POST', url, msg);
  assert.equal(replay.body.receipt.id, sent.body.receipt.id);
  assert.equal(replay.body.routing.id, sent.body.routing.id);
  assert.equal((await h.api('POST', url, { ...msg, text: 'another message' })).status, 409);
  assert.equal((await transcript()).filter((m) => m.clientMessageId === msg.clientMessageId).length, 1);
});

test('rerouting carries receipt and delivery mode to the verified owner', async (t) => {
  const { h, root, alpha, submit, node } = await setup(t);
  const created = (await h.api('POST', '/api/handoff', { input: 'Проверь контракт', workspaceIds: [alpha.id], approvalMode: 'plan' })).body;
  assert.equal(created.session.approvalMode, 'plan');
  assert.equal((await submit(created.session.id, [node('no-write', alpha)])).status, 409);
  const defaultRun = (await h.api('POST', '/api/handoff', { input: 'Проверь другой контракт', workspaceIds: [alpha.id], approvalMode: 'default' })).body;
  const cannotWiden = await h.api('POST', '/api/handoff', { input: 'Продолжи в режиме plan', workRunId: defaultRun.routing.id, approvalMode: 'plan' });
  assert.equal(cannotWiden.status, 409);
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const url = '/api/sessions/' + source.id + '/messages';
  const msg = { text: 'Продолжи проверку', workRunId: created.routing.id, clientMessageId: 'route-transfer-message', deliveryMode: 'steer' };
  const sent = await h.api('POST', url, msg);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.sessionId, created.session.id);
  assert.equal(sent.body.receipt.clientMessageId, msg.clientMessageId);
  const replay = await h.api('POST', url, msg);
  assert.equal(replay.body.receipt.id, sent.body.receipt.id);
  assert.equal((await h.api('POST', url, { ...msg, deliveryMode: 'queue' })).status, 409);
  assert.equal((await h.api('POST', '/api/sessions/' + source.id + '/messages', { ...msg, clientMessageId: 'short' })).status, 400);
});

test('routed ACP reconciliation after 400 uses only its own live lease and reads requirements', async (t) => {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const repo = makeRepo(path.join(projects, 'alpha'));
  const options = path.resolve('scripts/mock-acp-agent.js');
  const h = await startTestServer({
    workspaces: { root: projects, repos: [repo] },
    recovery: { autoResume: false },
    agents: { routeacp: { launcher: 'mock', transport: 'acp', acpClientFs: true,
      command: [process.execPath, options], approvalMode: 'default', approvalModes: ['default'], modelsDiscovery: null } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const result = await h.api('POST', '/api/sessions', { kind: 'chat', cwd: projects, agent: 'routeacp', prompt: 'Исходная цель #slow' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { id, settingsPath } = result.body;
  const state = async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
  const messages = () => h.api('GET', `/api/sessions/${id}/messages`).then((res) => res.body);
  const headers = (key, session = id) => ({ 'x-harness-token': key, 'x-harness-session': session });
  const call = (key, tool, args, session) => h.api('POST', '/api/agent/' + tool, args, headers(key, session));
  const exchange = async () => {
    if (!fs.existsSync(settingsPath)) return null;
    const bridge = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).mcpServers.harness.env.HARNESS_TOKEN;
    const lease = await call(bridge, 'credential', {});
    return lease.status === 200 ? lease.body.token : null;
  };
  const normal = await waitFor(exchange, { what: 'normal ACP lease' });
  assert.equal((await call(normal, 'worker_start', { spec: 'duplicate' })).status, 403);
  const ask = await call(normal, 'ask', { question: 'Добавить диагностику?', blocking: false });
  assert.equal(ask.status, 200);
  assert.equal(ask.body.blocking, false);
  assert.equal((await h.api('POST', `/api/sessions/${id}/answer`, {
    questionId: ask.body.questionId, expectedTurn: ask.body.expectedTurn, skip: true,
  })).status, 200);
  await waitFor(async () => (await state()).status === 'idle', { timeout: 15000 });
  await h.api('POST', `/api/sessions/${id}/messages`, { text: '#terminated-short', clientMessageId: 'routed-terminated-input' });
  await waitFor(async () => (await state()).acpRecovery?.state === 'required');
  assert.equal((await call(normal, 'read_chat_history', {})).status, 401);
  assert.equal((await h.api('POST', `/api/sessions/${id}/continue-in-new-chat`, {})).body.id, id);
  const recovery = await waitFor(exchange, { what: 'new recovery ACP lease' });
  assert.notEqual(recovery, normal);
  const list = await h.api('GET', '/api/agent/tools', undefined, headers(recovery));
  assert.ok(list.body.some((entry) => entry.name === 'read_chat_history'));
  assert.ok(!list.body.some((entry) => entry.name === 'ask' || entry.name === 'submit_plan'));
  const history = await call(recovery, 'read_chat_history', { scope: 'requirements' });
  assert.equal(history.status, 200);
  assert.ok(history.body.entries.some((entry) => entry.text.includes('Исходная цель')));
  assert.equal((await call(recovery, 'read_chat_history', { session_id: 'any-other-chat' })).status, 400);
  assert.equal((await call(recovery, 'read_chat_history', {}, 'foreign-session')).status, 401);
  assert.equal((await call(recovery, 'ask', { question: 'side effect', blocking: false })).status, 409);
  await waitFor(async () => !(await state()).acpRecovery, { timeout: 15000 });
  assert.equal((await messages()).filter((m) => m.clientMessageId === 'routed-terminated-input').length, 1);
});

test('a routed branch is new even when two Git aliases race for the same name', async (t) => {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const repo = makeRepo(path.join(temp, 'repo'));
  const alias = path.join(temp, 'alias');
  fs.symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const start = gitIn(repo, 'rev-parse', 'HEAD').trim();
  const options = { branch: 'feature/routed', start, requireNew: true };
  const outcomes = await Promise.allSettled([addWorktree(repo, options), addWorktree(alias, options)]);
  const made = outcomes.find((entry) => entry.status === 'fulfilled');
  const denied = outcomes.find((entry) => entry.status === 'rejected');
  assert.equal(denied?.reason.status, 409);
  assert.equal(made.value.head, start);
  assert.equal((await worktrees(repo)).length, 2);
  const local = path.join(made.value.path, 'pending.txt');
  fs.writeFileSync(local, 'preserve');
  await assert.rejects(addWorktree(alias, options), { status: 409 });
  assert.equal(fs.readFileSync(local, 'utf8'), 'preserve');
});

test('source GET and DELETE reconcile routed delivery without touching another source', async (t) => {
  const { h, state, root, alpha } = await setup(t);
  const owner = (await h.api('POST', '/api/handoff', { input: 'Проверь контракт #hang 5000', workspaceIds: [alpha.id] })).body;
  await waitFor(async () => (await state()).sessions.find((s) => s.id === owner.session.id)?.status === 'running');
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const other = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const data = { text: 'Продолжи сводку', workRunId: owner.routing.id, clientMessageId: 'route-source-cancel-key', deliveryMode: 'steer' };
  const path = '/api/sessions/' + source.id;
  const receipt = '/delivery/' + data.clientMessageId;
  assert.equal((await h.api('POST', path + '/messages', data)).status, 200);
  const read = await h.api('GET', path + receipt);
  assert.equal(read.body.routingStatus, 'routed');
  assert.equal(read.body.sessionId, owner.session.id);
  assert.equal(read.body.receipt.state, 'queued');
  assert.equal((await h.api('GET', '/api/sessions/' + other.id + receipt)).status, 404);
  assert.equal((await h.api('DELETE', '/api/sessions/' + other.id + receipt)).body.receipt.state, 'cancelled');
  assert.equal((await h.api('GET', path + receipt)).body.receipt.state, 'queued');
  assert.equal((await h.api('POST', path + '/messages', { ...data, workspaceIds: ['w_wrong'] })).status, 409);
  assert.equal((await h.api('DELETE', path + receipt)).body.routingStatus, 'cancelled');
  assert.equal((await h.api('POST', path + '/messages', data)).body.receipt.state, 'cancelled');
  assert.ok(!(await state()).sessions.find((s) => s.id === owner.session.id).queue.some((q) => q.clientMessageId === data.clientMessageId));
});

test('selection has no receipt and a pre-admission tombstone prevents routing', async (t) => {
  const { h, state, root } = await setup(t);
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const path = '/api/sessions/' + source.id;
  const data = { text: 'Продолжи неизвестную задачу', clientMessageId: 'route-selection-request' };
  const receipt = '/delivery/' + data.clientMessageId;
  const sent = await h.api('POST', path + '/messages', data);
  assert.equal(sent.body.routingStatus, 'selection_required');
  assert.equal(sent.body.receipt, undefined);
  assert.deepEqual((await h.api('GET', path + receipt)).body, sent.body);
  assert.equal((await h.api('DELETE', path + receipt)).body.routingStatus, 'cancelled');
  assert.equal((await h.api('POST', path + '/messages', data)).body.routingStatus, 'cancelled');
  const next = { ...data, clientMessageId: 'route-before-admission' };
  const count = (await state()).sessions.length;
  assert.equal((await h.api('DELETE', path + '/delivery/' + next.clientMessageId)).body.receipt.state, 'cancelled');
  assert.equal((await h.api('POST', path + '/messages', next)).body.receipt.state, 'cancelled');
  assert.equal((await state()).sessions.length, count);
});

test('a pending route is durably observable and cancellation during async creation prevents delivery', async () => {
  const { createWorkRouting } = await import('../server/work-routing.js');
  const source = { id: 's_origin', kind: 'chat' };
  const target = { id: 's_empty', kind: 'chat' };
  const sessions = {
    continuityId: (id) => id === 's_old' ? source.id : id,
    get: () => source, find: () => null, resolveAgent: () => ({ agentCfg: {} }),
    create: () => new Promise((resolve) => { release = resolve; }),
    remove: (id) => { assert.equal(id, target.id); removed = true; },
    deliver: () => assert.fail('an operator-cancelled route never sends a prompt'),
  };
  let release, removed = false;
  const store = { db: { workspaces: [], tasks: [], sessions: [] }, commitDb() {} };
  const router = createWorkRouting({ store, sessions, config: { defaultAgent: 'mock', agents: { mock: { launcher: 'mock' } } } });
  const delivery = { sourceId: 's_old', clientMessageId: 'route-pending-alias' };
  const opening = router.open({ id: 'root', path: process.cwd() }, 'точная цель', {}, {}, null, delivery);
  await waitFor(() => release);
  assert.equal(router.readMessage(source.id, delivery.clientMessageId).routingStatus, 'pending');
  assert.equal(createWorkRouting({ store, sessions, config: {} }).readMessage(source.id, delivery.clientMessageId).routingStatus, 'interrupted');
  assert.equal(router.cancelMessage('s_old', delivery.clientMessageId).routingStatus, 'cancelled');
  release(target);
  await opening;
  assert.equal(removed, true);
  assert.equal(router.replayMessage('точная цель', {}, delivery).routingStatus, 'cancelled');
  assert.throws(() => router.replayMessage('другая цель', {}, delivery), { status: 409 });
});

test('a same-ID receipt in the target chat is never claimed or cancelled by a route', async (t) => {
  const { h, state, root, alpha } = await setup(t);
  const target = (await h.api('POST', '/api/handoff', { input: 'Проверь #hang 5000', workspaceIds: [alpha.id] })).body;
  await waitFor(async () => (await state()).sessions.find((s) => s.id === target.session.id)?.status === 'running');
  const source = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const id = 'route-target-collision';
  const direct = '/api/sessions/' + target.session.id;
  const origin = '/api/sessions/' + source.id;
  const key = '/delivery/' + id;
  assert.equal((await h.api('POST', direct + '/messages', { text: 'Чужая очередь', clientMessageId: id })).status, 200);
  const original = (await h.api('GET', direct + key)).body.receipt;
  const routed = { text: 'Продолжи сводку', workRunId: target.routing.id, clientMessageId: id };
  assert.equal((await h.api('POST', origin + '/messages', routed)).status, 409);
  assert.equal((await h.api('GET', origin + key)).body.routingStatus, 'rejected');
  assert.equal((await h.api('DELETE', origin + key)).body.routingStatus, 'cancelled');
  assert.deepEqual((await h.api('GET', direct + key)).body.receipt, original);
});
