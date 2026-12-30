import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { canCallTool } from '../server/orchestration-policy.js';
import { gigaCheckInBindings } from '../server/launchers.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('a late check_in identity requires a unique builtin wrapper and a matching grant in this session', () => {
  const { start, permission, finish } = JSON.parse(fs.readFileSync(
    new URL('./fixtures/gigacode.acp-check-in-26.11.141.live.json', import.meta.url), 'utf8'));
  function resolve(updates, toolCall = permission, sessionId = 'same') {
    const calls = gigaCheckInBindings();
    for (const update of updates) calls.observe(update);
    const response = calls.permission({ sessionId, toolCall }, 'same');
    assert.equal(calls.permission({ sessionId: 'same', toolCall: permission }, 'same'), undefined);
    return response;
  }
  assert.deepEqual(resolve([start]), { type: 'tool_input', name: 'mcp__harness__check_in', id: start.toolCallId, input: {} });
  for (const frames of [[], [start, start], [start, finish], [finish, start], [{ ...start, rawInput: { tool: 'check_in' } }],
    [{ ...start, _meta: { ...start._meta, provenance: 'mcp' } }], [{ ...start, _meta: { ...start._meta, parentToolCallId: 'parent' } }]]) {
    assert.equal(resolve(frames), undefined);
  }
  for (const meta of [{ toolName: 'mcp__other__check_in' }, { ...permission._meta, serverId: 'other' },
    { ...permission._meta, provenance: 'builtin' }, { ...permission._meta, parentToolCallId: 'parent' }, {}]) {
    assert.equal(resolve([start], { ...permission, _meta: meta, title: 'mcp__harness__check_in' }), undefined);
  }
  assert.equal(resolve([start], permission, 'different'), undefined);
  assert.equal(resolve([start], { ...permission, rawInput: { message: 'not empty' } }), undefined);
  const calls = gigaCheckInBindings();
  calls.observe(start);
  assert.equal(calls.permission({ sessionId: 'same', toolCall: { ...permission, toolCallId: 'other' } }, 'same'), undefined);
});

test('check_in is scoped to the agent and does not widen plan permissions', () => {
  const agent = { kind: 'chat', role: 'worker', readOnly: true, plan: { access: 'read' } };
  for (const planning of [true, false]) {
    const allowed = name => canCallTool(name, agent, { planning });
    assert.equal(allowed('check_in'), true);
    assert.equal(allowed('check_in'), allowed('whoami'));
    for (const name of ['task_create', 'worker_start', 'submit_plan', 'worktree_claim']) assert.equal(allowed(name), false);
  }
  for (const patch of [{ archived: true }, { virtual: true }, { acpRecovery: {} }, { continuityRootId: 'old' }]) {
    assert.equal(canCallTool('check_in', { ...agent, ...patch }), false);
  }
  assert.equal(canCallTool('check_in', agent, { owner: true }), false);
  assert.equal(canCallTool('check_in', null), false);
});

for (const tool of ['worker_start', 'worker_run', 'agent', 'submit_plan']) {
  test(tool + ' gives the authorized worker a check_in prompt', async t => {
    const root = tmpDir('steer-worker-');
    const repo = makeRepo(path.join(root, 'repo'));
    const provider = fileURLToPath(new URL('./fixtures/steer-provider.mjs', import.meta.url));
    const agentsDir = path.join(root, 'profiles');
    fs.mkdirSync(agentsDir);
    fs.writeFileSync(path.join(agentsDir, 'Explore.md'), '---\napprovalMode: plan\n---\nRead only.\n');
    const h = await startTestServer({ workspaces: { repos: [repo] }, recovery: { autoResume: false },
      integrations: { pr: { enabled: false } },
      agents: { fixture: { launcher: 'mock', transport: 'acp', command: [process.execPath, provider], agentsDir, modelsDiscovery: null } } });
    t.after(async () => { await h.close(); rmrf(root); });
    const result = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: repo });
    assert.equal(result.status, 200);
    const owner = result.body;
    const state = async () => (await h.api('GET', '/api/state')).body;
    const workspaceId = (await state()).workspaces.find(w => w.path === repo).id;
    const spec = 'Read the fixture';
    const args = {
      worker_start: { spec, worktree: 'current' },
      worker_run: { spec, profile: 'Explore', background: true },
      agent: { prompt: spec, subagent_type: 'Explore', description: spec, run_in_background: true },
      submit_plan: { nodes: [{ id: 'read', goal: spec, access: 'read', workspaceId, acceptance: ['Read evidence'] }] },
    };
    const launched = await h.api('POST', '/api/agent/' + tool, args[tool], { 'x-harness-session': owner.id });
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    const prompt = await waitFor(async () => {
      const worker = (await state()).sessions.find(s => s.parentId === owner.id && s.role === 'worker');
      if (!worker) return;
      const file = path.join(worker.cwd, 'prompts.jsonl');
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8').trim());
    });
    assert.equal(prompt.split('check_in({})').length, 2);
    assert.match(prompt, /перед итоговым отчётом/);
  });
}

test('ACP: Enter during shell A changes B via one stdio reply, without cancellation or replay', { timeout: 30000 }, async t => {
  const root = tmpDir('steer-check-in-');
  const provider = fileURLToPath(new URL('./fixtures/steer-check-in.mjs', import.meta.url));
  const h = await startTestServer({ workspaces: { root, repos: [] }, recovery: { autoResume: false },
    integrations: { pr: { enabled: false } },
    agents: { fixture: { launcher: 'mock', transport: 'acp', command: [process.execPath, provider], modelsDiscovery: null } } });
  const socket = new WebSocket(h.srv.url.replace('http:', 'ws:') + '/ws?token=' + h.srv.token);
  t.after(async () => {
    socket.close();
    await h.close();
    // The warm ACP peer can still hold its working directory while stdin closes on Windows.
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await once(socket, 'open');
  const events = on(socket, 'message', { signal: AbortSignal.timeout(20000) });
  const until = async predicate => {
    for (;;) {
      const { value: [data] } = await events.next();
      const event = JSON.parse(data);
      if (predicate(event)) return event;
    }
  };
  const chat = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: root });
  assert.equal(chat.status, 200);
  const { id } = chat.body;
  const route = '/api/sessions/' + id;
  const send = async (text, clientMessageId) => {
    const result = await h.api('POST', route + '/messages', { text, clientMessageId });
    assert.equal(result.status, 200);
    return result.body.receipt;
  };
  const running = toolId => until(e => e.sessionId === id && e.msg?.tool?.id === toolId && e.msg.tool.status === 'running');
  const receipt = async () => (await h.api('GET', route + '/delivery/change-B')).body.receipt;
  await send('Run A, then original B', 'original-01');
  await running('A');
  const correction = 'исправленный B';
  const input = await send(correction, 'change-B');
  assert.equal(input.state, 'queued');
  fs.writeFileSync(path.join(root, 'finish-A'), '');
  await running('first');

  const live = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
  const headers = (attempt, session = id) => ({ 'x-harness-session': id,
    'x-harness-token': deriveMcpToken(h.srv.token, session, attempt) });
  const current = headers(live.mcpLease.id);
  const call = (auth, args = {}) => h.api('POST', '/api/agent/check_in', args, auth);
  const reserve = auth => h.api('POST', '/api/agent/steer_response', { tool: 'check_in', input: {} }, auth);
  for (const foreign of [headers('stale-attempt'), headers(live.mcpLease.id, 'another-chat')]) {
    assert.equal((await call(foreign)).status, 401);
    assert.equal((await reserve(foreign)).status, 401);
  }
  assert.equal((await call({ 'x-harness-session': id })).status, 403);
  assert.equal((await call(current, { session_id: 'another-chat' })).status, 400);
  assert.deepEqual(await call(current), { status: 200, body: { ok: true } });
  assert.equal((await receipt()).state, 'queued', 'handler does not reserve the correction');
  fs.writeFileSync(path.join(root, 'check-in'), '');

  await until(e => e.msg?.clientMessageId === 'change-B' && e.msg.deliveryState === 'dispatching');
  assert.equal((await receipt()).state, 'dispatching');
  assert.deepEqual(await reserve(current), { status: 200, body: { ok: true } }, 'a second request gets no text during dispatch');
  fs.writeFileSync(path.join(root, 'echo'), '');
  await until(e => e.t === 'session' && e.session.id === id && e.session.turnCount === 1 && e.session.status === 'idle');
  const done = await receipt();
  assert.equal(done.state, 'completed');
  assert.equal(done.via, 'mcp');
  assert.equal(done.id, input.id);
  assert.deepEqual(await send(correction, 'change-B'), done);
  assert.deepEqual(fs.readFileSync(path.join(root, 'steps.jsonl'), 'utf8').trim().split('\n').map(JSON.parse), [
    'prompt', 'effect A', { readOnly: true, schema: { type: 'object', properties: {}, required: [], additionalProperties: false } },
    { id: 'first', blocks: 2, messages: 1, result: { ok: true } }, correction,
    { id: 'repeat', blocks: 1, messages: 0, result: { ok: true } },
  ]);
  const messages = (await h.api('GET', route + '/messages')).body;
  const delivered = messages.filter(m => m.clientMessageId === 'change-B');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].turn, 1);
  assert.equal(delivered[0].deliveryVia, 'mcp');
  assert.equal(messages.find(m => m.tool?.id === 'first').tool.output, '{"ok":true}');
  assert.equal(messages.find(m => m.tool?.id === 'B').tool.input.command, correction);
  assert.equal((await call(current)).status, 401);
});

for (const wrapped of [false, true]) test('submit_plan: Enter during A changes B through check_in on the same ACP turn and lease, wrapped=' + wrapped, { timeout: 30000 }, async t => {
  const root = tmpDir('steer-plan-');
  const repo = makeRepo(path.join(root, 'repo'));
  const provider = fileURLToPath(new URL('./fixtures/steer-check-in.mjs', import.meta.url));
  const shim = path.join(root, 'fixture.cmd');
  if (wrapped) fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '\n');
  const agent = wrapped ? {
    launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: provider, userHooks: false,
    settings: { agents: { modelGrades: { default: 'GigaCode' } } },
  } : { launcher: 'mock', command: [process.execPath, provider] };
  const h = await startTestServer({ workspaces: { repos: [repo] }, recovery: { autoResume: false },
    integrations: { pr: { enabled: false } },
    agents: { fixture: { ...agent, transport: 'acp', modelsDiscovery: null,
      env: { MOCK_CHECK_IN_DIR: root, MOCK_CHECK_IN_WRAPPER: wrapped ? '1' : '0' } } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: repo });
  const workspaceId = (await state()).workspaces.find(w => w.path === repo).id;
  const plan = await h.api('POST', '/api/agent/submit_plan', { nodes: [
    { id: 'read', goal: 'Run A, then original B', access: 'read', workspaceId, acceptance: ['Read evidence'] },
  ] }, { 'x-harness-session': owner.id });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const worker = async () => (await state()).sessions.find(s => s.parentId === owner.id && s.plan?.nodeId === 'read');
  const { id } = await waitFor(worker);
  const route = '/api/sessions/' + id;
  const history = async () => (await h.api('GET', route + '/messages')).body;
  const step = (key, status) => waitFor(async () => (await history()).find(m => m.tool?.id === key && m.tool.status === status),
    { what: key + ' ' + status });
  const gate = name => fs.writeFileSync(path.join(root, name), '');
  const steps = () => fs.readFileSync(path.join(root, 'steps.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const a = await step('A', 'running');
  const initial = await worker();
  assert.ok(initial.plan.attemptId && initial.mcpLease?.id);
  assert.equal(a.turn, 1);
  const sameAttempt = async () => {
    const current = await worker();
    assert.equal(current.id, id);
    assert.equal(current.turnCount, a.turn);
    assert.equal(current.plan.attemptId, initial.plan.attemptId);
    assert.equal(current.mcpLease?.id, initial.mcpLease.id);
    return current;
  };
  const clientMessageId = 'plan-change-B';
  const text = 'исправленный B';
  const receipt = async () => (await h.api('GET', route + '/delivery/' + clientMessageId)).body.receipt;
  const sent = await h.api('POST', route + '/messages', { text, clientMessageId, deliveryMode: 'steer', manualSend: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const input = sent.body.receipt;
  assert.equal(input.state, 'queued');
  assert.equal(input.coordinatorSessionId, owner.id);
  const replay = () => h.api('POST', route + '/messages', { text, clientMessageId, deliveryMode: 'steer', manualSend: true });
  assert.deepEqual((await replay()).body.receipt, input);
  assert.equal((await h.api('POST', route + '/messages', { text: 'другое B', clientMessageId })).status, 409);
  assert.ok(a.at <= input.at);
  assert.deepEqual(steps(), ['prompt']);
  const queued = (await sameAttempt()).queue.find(item => item.id === input.id);
  assert.ok(queued, 'the correction must remain queued while A is running');
  assert.equal(queued.planUserInput, 'info');
  assert.equal(queued.inBandTurn, a.turn);
  gate('finish-A');
  const first = await step('first', 'running');
  assert.equal((await receipt()).state, 'queued');
  gate('check-in');
  await waitFor(async () => (await receipt()).state === 'dispatching', { what: 'MCP reservation' });
  assert.deepEqual((await replay()).body.receipt, { ...input, state: 'dispatching', via: 'mcp' });
  await sameAttempt();
  assert.ok(!(await history()).some(m => m.tool?.id === 'B'));
  const echoAt = Date.now();
  gate('echo');
  await step('repeat', 'ok');
  assert.equal((await sameAttempt()).queued, 0);
  const done = await receipt();
  assert.equal(done.state, 'completed');
  assert.equal(done.via, 'mcp');
  assert.equal(done.id, input.id);
  const messages = await history();
  const delivered = messages.filter(m => m.clientMessageId === clientMessageId);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].turn, a.turn);
  assert.equal(delivered[0].text, text);
  assert.equal(delivered[0].at, input.at);
  assert.equal(delivered[0].deliveryState, 'completed');
  assert.equal(delivered[0].deliveryVia, 'mcp');
  const calls = messages.filter(m => m.tool);
  assert.deepEqual(calls.map(m => m.tool.id), ['A', 'first', 'B', 'repeat']);
  assert.ok(calls.every(m => m.turn === a.turn && m.tool.status === 'ok'));
  const [A, check, B] = calls;
  assert.ok(input.at <= A.at + A.tool.durationMs && A.at + A.tool.durationMs <= first.at);
  assert.ok(check.at <= echoAt && echoAt <= B.at);
  assert.equal(JSON.parse(check.tool.output).ok, true);
  assert.equal(B.tool.input.command, text);
  const trace = steps();
  assert.deepEqual(trace.filter(row => typeof row === 'string'), ['prompt', 'effect A', text]);
  assert.deepEqual(trace.filter(row => row.id).map(row => [row.id, row.blocks, row.messages]), [['first', 2, 1], ['repeat', 1, 0]]);
  const report = await h.api('POST', '/api/agent/worker_done', { status: 'done', summary: 'Read evidence',
    attemptId: initial.plan.attemptId, criteria: ['Read evidence'] }, {
    'x-harness-session': id, 'x-harness-token': deriveMcpToken(h.srv.token, id, initial.mcpLease.id),
  });
  assert.equal(report.body.state, 'accepted', JSON.stringify(report.body));
  gate('finish-plan');
  await waitFor(async () => !(await worker()).mcpLease, { what: 'plan turn closed' });
  assert.equal((await worker()).turnCount, a.turn);
  assert.deepEqual(await receipt(), done);
  assert.deepEqual((await replay()).body.receipt, done);
  assert.equal((await worker()).queued, 0);
});
