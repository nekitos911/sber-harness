import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { canCallTool } from '../server/orchestration-policy.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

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
