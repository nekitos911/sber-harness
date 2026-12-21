import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { startServer } from '../server/index.js';
import { readRegistry } from '../server/registry.js';
import { delegatedSessionId, delegationSource } from '../server/delegation.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('managed #spawn starts two real workers and a confirmed native fork is stopped', async () => {
  const h = await startTestServer({ orchestration: { blockBuiltinAgent: false } });
  try {
    const parent = (await h.api('POST', '/api/sessions', {
      kind: 'chat', agent: 'mock', cwd: h.dataDir, prompt: '#spawn A #done alpha\n#spawn B #done beta',
    })).body;
    const state = async () => (await h.api('GET', '/api/state')).body.sessions;
    const children = await waitFor(async () => {
      const owned = (await state()).filter((s) => s.parentId === parent.id);
      return owned.length === 2 && owned.every((s) => s.report) && owned;
    }, { timeout: 15000 });
    assert.ok(children.every((s) => !s.virtual));
    const settings = JSON.parse(fs.readFileSync(parent.settingsPath, 'utf8'));
    assert.deepEqual(settings.tools.exclude, ['agent', 'fork']);
    assert.ok(settings.mcpServers.harness);
    await h.api('POST', '/api/sessions/' + parent.id + '/messages', { text: '#harness-offline\n#native-fork' });
    await waitFor(async () => (await state()).find((s) => s.id === parent.id)?.harnessLink?.state === 'unavailable');
    await waitFor(async () => (await state()).find((s) => s.id === parent.id)?.delegationBlocked?.reason === 'builtin_tool');
    await waitFor(async () => (await state()).find((s) => s.id === parent.id)?.status === 'stopped');
    const fork = (await state()).find(s => s.id === parent.id + '~mock_native_fork');
    assert.ok(fork?.virtual && fork.parentId === parent.id && fork.status === 'failed');
    assert.deepEqual((await state()).filter((s) => s.parentId === parent.id && !s.virtual).map((s) => s.id), children.map((s) => s.id));
    await h.api('POST', '/api/sessions/' + parent.id + '/messages', { text: '#subagent' });
    await waitFor(async () => (await state()).find((s) => s.id === parent.id)?.delegationBlocked?.reason === 'builtin_child_stream');
    const rows = (await state()).filter(s => s.parentId === parent.id);
    assert.equal(rows.filter(s => !s.virtual).length, 2);
    assert.ok(rows.some(s => s.virtual && s.id === parent.id + '~call_agent_1'));
  } finally { await h.close(); }
});

test('scoped reconnect verifies the original workers, reuses a dispatch and detects a real exit', async () => {
  const root = tmpDir();
  const dataDir = path.join(root, 'data');
  const configFile = path.join(root, 'config.json');
  fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
  process.env.MOCK_AGENT_STATE_DIR = path.join(root, 'mock');
  let server;
  const start = () => startServer({
    port: 0, dataDir, configFile,
    configOverrides: { defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null, firstEventTimeoutMs: 120000 } } },
  });
  const api = async (method, endpoint, body, headers = {}) => {
    const response = await fetch(server.url + endpoint, {
      method, headers: { 'x-harness-token': server.token, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const lookup = async (id) => (await api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
  const known = [];
  try {
    server = await start();
    const parent = (await api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: '#silent 90000' })).body;
    known.push(parent.id);
    await waitFor(async () => (await lookup(parent.id))?.pid);
    const key = JSON.parse(fs.readFileSync(parent.settingsPath, 'utf8')).mcpServers.harness.env.HARNESS_TOKEN;
    const headers = { 'x-harness-token': key, 'x-harness-session': parent.id };
    const call = (tool, args) => api('POST', '/api/agent/' + tool, args, headers);
    const spec = (label) => ({ spec: label + ' #silent 90000', worktree: 'current' });
    const first = await call('worker_start', spec('A'));
    const second = await call('worker_start', spec('B'));
    assert.deepEqual([first.status, second.status], [200, 200], JSON.stringify([first, second]));
    const ids = [first.body.id, second.body.id];
    known.push(...ids);
    assert.notEqual(ids[0], ids[1]);
    const original = [];
    for (const id of ids) {
      const running = await waitFor(async () => { const s = await lookup(id); return s?.pid && s; });
      original.push({ pid: running.pid, attemptId: running.mcpLease.id });
    }
    await server.close();
    server = await start();
    assert.equal((await api('GET', '/api/agent/tools', undefined, headers)).status, 200);
    for (let i = 0; i < ids.length; i++) {
      const w = await waitFor(async () => { const s = await lookup(ids[i]); return s.workerLiveness?.state === 'verified_running' && s; });
      assert.deepEqual([w.pid, w.workerLiveness.attemptId], [original[i].pid, original[i].attemptId]);
    }
    const replay = await call('worker_start', spec('A'));
    assert.deepEqual([replay.body.id, replay.body.reused], [ids[0], true]);
    const gone = await lookup(ids[0]);
    assert.equal(gone.pid, original[0].pid);
    process.kill(gone.pid, 'SIGTERM');
    const lost = await waitFor(async () => {
      const current = await lookup(gone.id);
      return current.workerLiveness?.state === 'lost' && current.workerLiveness;
    });
    assert.equal(lost.attemptId, original[0].attemptId);
    assert.equal((await lookup(ids[1])).pid, original[1].pid);
    const retried = await call('worker_retry', { session_id: ids[0] });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.notEqual(retried.body.id, ids[0]);
    known.push(retried.body.id);
  } finally {
    if (server) {
      for (const id of known) await api('POST', '/api/sessions/' + id + '/stop').catch(() => {});
      await server.close();
    }
    delete process.env.MOCK_AGENT_STATE_DIR;
    rmrf(root);
  }
});

test('historical registry is read-only and stale or duplicate records do not prove an owner exists', () => {
  const root = tmpDir();
  const raw = JSON.stringify({ id: 'legacy', name: 'CLI helper', state: 'working', startedAt: 10, pid: 1234 });
  try {
    for (const name of ['old-first', 'old-copy']) {
      const dir = path.join(root, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'agent.json'), raw);
    }
    const { items, problems } = readRegistry(root, { now: 210000, idleWindowSec: 1 });
    assert.equal(items.length, 1);
    assert.equal(items[0].state, 'unverifiable');
    assert.equal(items[0].readOnly, true);
    assert.equal(items[0].source, 'gigacode');
    assert.equal(items[0].pid, undefined);
    assert.equal(problems.length, 1);
    assert.equal(fs.readFileSync(path.join(root, 'old-first', 'agent.json'), 'utf8'), raw);
  } finally { rmrf(root); }
});

test('delegation distinguishes namespaces, explicit native provenance and mere bare names', () => {
  assert.equal(delegationSource('mcp__harness__agent', 'builtin'), 'harness');
  assert.equal(delegationSource('agent', 'builtin'), 'native');
  assert.equal(delegationSource('agent'), 'ambiguous');
  assert.equal(delegationSource('fork'), 'native');
  assert.equal(delegatedSessionId('The worker session ID is s_fake'), null);
  assert.equal(delegatedSessionId(JSON.stringify({ content: [{ type: 'text', text: '{"sessionId":"s_real"}' }] })), 's_real');
});

test('builtin keeps managed dispatches unique and reserves the current Git tree for one writer', async t => {
  const h = await startTestServer({ orchestration: { subagents: 'builtin' } });
  t.after(h.close);
  const cwd = makeRepo(path.join(h.dataDir, 'repo'));
  const parent = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd })).body;
  const call = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': parent.id });
  const run = spec => call('worker_run', { spec: spec + ' #silent 90000', background: true });
  const first = await run('First');
  assert.equal(first.status, 200);
  assert.equal((await run('First')).body.sessionId, first.body.sessionId);
  assert.equal((await run('Second')).status, 409);
  assert.equal((await call('worker_start', { spec: 'Other', worktree: 'current' })).status, 409);
  const reader = await call('worker_run', { spec: 'Inspect #silent 90000', approvalMode: 'plan', background: true });
  assert.equal(reader.status, 200);
  const start = () => call('worker_start', { spec: 'Separate #silent 90000', worktree: 'new-child' });
  const [a, b] = await Promise.all([start(), start()]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.ok(a.body.id);
  assert.equal(b.body.id, a.body.id);
  assert.equal((await start()).body.id, a.body.id);
});

test('legacy blockBuiltinAgent updates the mode unless the client supplied subagents', async t => {
  const h = await startTestServer();
  t.after(h.close);
  const check = async (orchestration, mode) => {
    assert.equal((await h.api('PUT', '/api/settings', { orchestration })).status, 200);
    const saved = (await h.api('GET', '/api/settings')).body.orchestration;
    assert.equal(saved.subagents, mode);
    assert.equal(saved.blockBuiltinAgent, mode === 'harness');
  };
  await check({ blockBuiltinAgent: false }, 'builtin');
  await check({ blockBuiltinAgent: true }, 'harness');
  await check({ blockBuiltinAgent: true, subagents: 'builtin' }, 'builtin');
});

test('the agent alias shares the Git worktree writer reservation with worker_start', async () => {
  const h = await startTestServer({ agents: { mock: { firstEventTimeoutMs: 120000 } } });
  try {
    const cwd = makeRepo(path.join(h.dataDir, 'repo'));
    const parent = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd })).body;
    const headers = { 'x-harness-session': parent.id };
    const first = await h.api('POST', '/api/agent/worker_start', { spec: 'First #silent 90000', worktree: 'current' }, headers);
    assert.equal(first.status, 200);
    const second = await h.api('POST', '/api/agent/agent', { prompt: 'Second writer', worktree: 'current' }, headers);
    assert.equal(second.status, 409);
    assert.match(second.body.error, /дерево занято исполнителем/);
  } finally { await h.close(); }
});
