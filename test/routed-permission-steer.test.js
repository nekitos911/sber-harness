import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { makeRepo, rmrf, tmpDir, waitFor, waitPidGone } from './helpers.js';

async function setup(t, transport, { defaultMode = 'default', afterMs = 0 } = {}) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const repo = makeRepo(path.join(projects, 'repo'));
  makeRepo(path.join(projects, 'consumer'));
  const configFile = path.join(temp, 'harness.config.json');
  fs.copyFileSync(new URL('../harness.config.json', import.meta.url), configFile);
  const dataDir = path.join(temp, 'data');
  const log = path.join(temp, 'argv.jsonl');
  const shim = path.join(temp, 'fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const profiles = path.join(temp, 'profiles');
  fs.mkdirSync(profiles);
  fs.writeFileSync(path.join(profiles, 'Explore.md'), '---\napprovalMode: plan\ntools:\n  - read_file\n---\nRead only.');
  const configOverrides = {
    defaultAgent: 'fixture', workspaces: { root: projects, repos: ['repo', 'consumer'] },
    mcpServersFrom: null, history: { adopt: false }, integrations: { tasks: { enabled: false } },
    chat: { steerAfterMs: afterMs },
    orchestration: { maxSubagentDepth: 2, subagentRetention: 'keep' },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: path.resolve(transport === 'acp' ? 'scripts/mock-acp-agent.js' : 'scripts/mock-agent.js'),
      transport, approvalMode: defaultMode, approvalModes: ['plan', 'default', 'auto-edit', 'auto'], modelsDiscovery: null,
      agentsDir: profiles, autoSandbox: null, settings: { hooks: { SessionStart: [] } },
      env: { MOCK_AGENT_ARGV_FILE: log, MOCK_AGENT_STATE_DIR: path.join(temp, 'provider') } } },
  };
  const start = () => startServer({ port: 0, dataDir, configFile, configOverrides });
  let srv = await start();
  const api = async (method, endpoint, body, sessionId) => {
    const response = await fetch(srv.url + endpoint, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json',
      ...(sessionId ? { 'x-harness-session': sessionId } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const state = async () => (await api('GET', '/api/state')).body;
  const session = async id => (await state()).sessions.find(s => s.id === id);
  const settle = (id, turn = 1) => waitFor(async () => {
    const s = await session(id);
    return s.turnCount >= turn && s.status !== 'running' && !s.turnClosing && s;
  }, { what: `settled ${id} turn ${turn}` });
  const messages = async id => (await api('GET', `/api/sessions/${id}/messages`)).body;
  const tool = (id, name, args) => api('POST', '/api/agent/' + name, args, id);
  const post = (id, text, clientMessageId, deliveryMode = 'steer') => api('POST', `/api/sessions/${id}/messages`, { text, clientMessageId, deliveryMode });
  const receipt = async (id, key) => (await api('GET', `/api/sessions/${id}/delivery/${key}`)).body.receipt;
  const open = async ({ cwd = repo, prompt, ...fields } = {}) => {
    const r = await api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, ...fields, ...(prompt ? { prompt } : {}) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const { workspaces } = await state();
  const ws = workspaces.find(w => w.name === 'repo');
  const consumer = workspaces.find(w => w.name === 'consumer');
  const routed = async (mode, workspaceIds = [ws.id]) => {
    const s = await open({ cwd: projects, prompt: 'Исправь чтение кеша по описанию, сохрани TTL.', workspaceIds, ...(mode ? { approvalMode: mode } : {}) });
    const done = await settle(s.id);
    assert.ok(done.readOnly && done.routingId, JSON.stringify(done));
    const original = workspaceIds.length > 1 && (await messages(s.id)).find((message) => message.kind === 'user');
    const coverage = original && { requirements: [{ id: 'keep-ttl', criterion: 'Keep TTL', sourceRefs: [{ messageId: original.id, fromLine: 1, toLine: 1 }] }],
      compatibility: { mode: 'independent', reason: 'The reader inspects a separate repository without changing it' } };
    const p = await tool(s.id, 'workflow_prepare', { sources: [], criteria: ['Keep TTL'], workspaceIds, ...(coverage ? { coverage } : {}) });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    return s.id;
  };
  const launch = async (owner, extra = {}) => {
    const r = await tool(owner, 'worker_start', { workspace: ws.id, worktree: 'new-top-level', spec: 'Keep TTL', ...extra });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.id;
  };
  const records = id => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.env.HARNESS_SESSION_ID === id) : [];
  const cliMode = row => row.argv[row.argv.indexOf('--approval-mode') + 1];
  const settings = id => JSON.parse(fs.readFileSync(path.join(dataDir, 'runs', id, 'settings.json'), 'utf8'));
  const stop = id => api('POST', `/api/sessions/${id}/stop`);
  async function close() {
    for (const s of (await state()).sessions) if (s.pid && s.status === 'running') {
      await stop(s.id);
      await waitPidGone(s.pid, 4000);
    }
    await srv.close();
  }
  t.after(async () => { await close(); rmrf(temp); });
  const restart = async () => { await close(); srv = await start(); };
  return { ws, consumer, api, session, state, settle, messages, tool, post, stop, receipt, open, routed, launch, records, cliMode, settings, restart };
}

for (const transport of ['headless', 'acp']) test(`${transport}: routed coordinator stays restricted and its writer inherits the trusted mode across turns and restart`, async t => {
  const h = await setup(t, transport, { defaultMode: 'auto' });
  const owner = await h.routed(transport === 'headless' ? 'auto' : undefined);
  assert.equal(h.cliMode(h.records(owner)[0]), 'default');
  assert.ok(h.settings(owner).tools.exclude.includes('run_shell_command'));
  const writer = await h.launch(owner);
  const first = await h.settle(writer);
  assert.equal(first.approvalMode, 'auto');
  assert.equal(h.cliMode(h.records(writer)[0]), 'auto-edit');
  assert.ok(!h.settings(writer).tools.exclude.includes('run_shell_command'));
  assert.ok(!h.settings(writer).disableAllHooks);
  assert.deepEqual(h.settings(writer).hooks, { SessionStart: [] });
  assert.equal((await h.post(writer, 'Extra check', 'writer-warm')).status, 200);
  await h.settle(writer, 2);
  assert.equal(h.records(writer).length, transport === 'acp' ? 1 : 2);
  if (transport === 'acp') assert.equal((await h.session(writer)).pid, first.pid);
  await h.restart();
  assert.equal((await h.post(writer, 'Check after restart', 'writer-restart')).status, 200);
  await h.settle(writer, 3);
  assert.equal(h.cliMode(h.records(writer).at(-1)), 'auto-edit');
  assert.equal((await h.receipt(writer, 'writer-restart')).state, 'completed');
});

for (const transport of ['headless', 'acp']) test(`${transport}: ordinary steer releases a late Harness wait without killing the provider turn`, async t => {
  const h = await setup(t, transport, { afterMs: 1800 });
  const owner = (await h.open({ prompt: transport === 'acp' ? '#slow' : '#hang 4500' })).id;
  await waitFor(async () => (await h.messages(owner)).some(m => m.kind === 'assistant' && m.turn === 1), { what: 'the active provider emitted output' }).catch(async error => {
    const s = await h.session(owner);
    throw new Error(`${error.message}: status=${s.status}, phase=${s.phase}, preview=${s.preview}`);
  });
  assert.equal((await h.post(owner, 'Ordinary correction', 'safe-steer')).body.receipt.state, 'queued');
  const kid = await h.tool(owner, 'worker_run', { spec: transport === 'acp' ? '#slow' : '#hang 7000', profile: 'Explore' });
  assert.equal(kid.status, 200, JSON.stringify(kid.body));
  assert.equal((await h.session(kid.body.sessionId)).awaitedBy, owner);
  await waitFor(async () => !(await h.session(kid.body.sessionId)).awaitedBy);
  await h.settle(owner, 2);
  const messages = await h.messages(owner);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.turn === 1 && (transport === 'acp' ? (m.text.match(/ slow/g) || []).length === 20 : /Done\./.test(m.text))),
    JSON.stringify(messages.filter(m => m.turn === 1).map(m => [m.kind, m.text])));
  assert.equal((await h.receipt(owner, 'safe-steer')).state, 'completed');
  assert.equal((await h.post(owner, 'Ordinary correction', 'safe-steer')).body.receipt.state, 'completed');
  assert.equal((await h.messages(owner)).filter(m => m.clientMessageId === 'safe-steer').length, 1);
});


test('approved writer and read-only node keep separate policies in an admitted plan', async t => {
  const h = await setup(t, 'headless');
  const owner = await h.routed('auto', [h.ws.id, h.consumer.id]);
  await h.restart();
  const result = await h.tool(owner, 'submit_plan', { nodes: [
    { id: 'writer', workspaceId: h.ws.id, access: 'write', goal: 'Implement fallback', acceptance: ['Keep TTL'], requirementIds: ['keep-ttl'] },
    { id: 'reader', workspaceId: h.consumer.id, access: 'read', goal: 'Inspect the consumer', acceptance: ['Evidence'], profile: 'Explore' },
  ] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const launched = await waitFor(async () => {
    const nodes = (await h.tool(owner, 'plan_status', {})).body.nodes;
    return nodes.every(n => n.sessionId && h.records(n.sessionId).length) && nodes;
  });
  const [writer, reader] = await Promise.all(['writer', 'reader'].map(id => h.session(launched.find(n => n.id === id).sessionId)));
  assert.equal(writer.approvalMode, 'auto');
  assert.equal(h.cliMode(h.records(writer.id)[0]), 'auto-edit');
  assert.equal(reader.readOnly, true);
  assert.equal(h.cliMode(h.records(reader.id)[0]), 'default');
});

test('a user lowering the routed grant survives restart, and worker arguments cannot widen it or move its cwd', async t => {
  const h = await setup(t, 'headless', { defaultMode: 'auto' });
  const owner = await h.routed('auto');
  assert.equal((await h.api('PATCH', `/api/sessions/${owner}`, { approvalMode: 'default' })).status, 200);
  await h.restart();
  const workerId = await h.launch(owner, { approvalMode: 'auto', cwd: h.consumer.path, delegatedMode: 'auto' });
  const worker = await h.settle(workerId);
  assert.equal(worker.approvalMode, 'default');
  assert.equal(worker.workspaceId, h.ws.id);
  assert.notEqual(worker.cwd, h.consumer.path);
  assert.equal(h.cliMode(h.records(workerId)[0]), 'default');
});

test('a read-only profile cannot widen a nested MCP worker even when the owner chose full access', async t => {
  const h = await setup(t, 'headless');
  const owner = (await h.open({ approvalMode: 'auto', prompt: 'Check the environment.' })).id;
  await h.settle(owner);
  const reader = await h.tool(owner, 'worker_run', { spec: 'Look only', profile: 'Explore', approvalMode: 'auto', background: true });
  assert.equal(reader.status, 200, JSON.stringify(reader.body));
  const parent = await h.settle(reader.body.sessionId);
  assert.equal(parent.readOnly, true);
  assert.equal(h.cliMode(h.records(parent.id)[0]), 'default');
  const worker = await h.tool(parent.id, 'worker_run', { spec: 'Search', approvalMode: 'auto', background: true });
  assert.equal(worker.status, 200, JSON.stringify(worker.body));
  const child = await h.settle(worker.body.sessionId);
  assert.equal(child.readOnly, true);
  assert.equal(h.cliMode(h.records(child.id)[0]), 'default');
  const beyondQuota = await h.tool(child.id, 'worker_run', { spec: 'Another level', background: true });
  assert.equal(beyondQuota.status, 409);
});

for (const transport of ['headless', 'acp']) test(`${transport}: unknown steer receipt is fenced across a restart`, async t => {
  const h = await setup(t, transport);
  const { id } = await h.open({ prompt: 'Check the environment.' });
  await h.settle(id);
  const key = 'unknown-steer';
  const text = transport === 'acp' ? '#die' : '#crash';
  assert.equal((await h.post(id, text, key)).status, 200);
  await waitFor(async () => (await h.receipt(id, key))?.state === 'unknown_delivery');
  const launched = h.records(id).length;
  await h.restart();
  assert.equal((await h.post(id, text, key)).body.receipt.state, 'unknown_delivery');
  assert.equal((await h.api('DELETE', `/api/sessions/${id}/delivery/${key}`)).status, 409);
  assert.equal((await h.messages(id)).filter(m => m.clientMessageId === key).length, 1);
  assert.equal(h.records(id).length, launched);
});
