import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { acpIdleWorkScope, acpRecoveryReason } from '../server/acp-recovery.js';
import { loadConfig } from '../server/config.js';
import { startServer } from '../server/index.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('a short synthetic ACP idle deadline holds a sent prompt even without observed side effects', async () => {
  const result = await delay(5, { promptIdleTimeout: true, promptSent: true, sessionId: 'old' });
  assert.equal(acpRecoveryReason(result), 'unknown_delivery');
  for (const other of [{ promptSent: false }, { stopped: true }, { sawResult: true }, { cancelUnsettled: true }]) {
    assert.notEqual(acpRecoveryReason({ ...result, ...other }), 'unknown_delivery');
  }
});

for (const mode of ['default', 'inspect', 'timeout-twice', 'manual', 'live-off', 'stop']) {
  test('ACP idle recovery with ' + mode, async t => {
    const cwd = tmpDir();
    const log = path.join(cwd, 'prompts.jsonl');
    const original = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) =>
      original(callback, ms === 3600000 ? 500 : ms, ...args));
    const h = await startTestServer({ ...(['inspect', 'timeout-twice', 'live-off', 'stop'].includes(mode) && { recovery: { autoResume: true } }),
      ...(mode === 'manual' && { recovery: { autoResume: false } }),
      agents: { mock: { transport: 'acp', userHooks: false, modelsDiscovery: null,
        command: [process.execPath, fileURLToPath(new URL('./fixtures/acp-idle-recovery-peer.mjs', import.meta.url))],
        env: { IDLE_RECOVERY_LOG: log, IDLE_RECOVERY_MODE: mode } } } });
    t.after(async () => { await h.close(); rmrf(cwd); });
    const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd });
    assert.equal(opened.status, 200);
    const id = opened.body.id;
    const route = '/api/sessions/' + id;
    const send = (text, clientMessageId) => h.api('POST', route + '/messages', { text, clientMessageId, deliveryMode: 'queue' });
    const current = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
    const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
    assert.equal((await send('ORIGINAL-NEVER-REPLAY', 'original-001')).status, 200);
    await waitFor(() => calls().length === 1);
    if (mode === 'live-off') {
      const saved = await h.api('PUT', '/api/settings', { recovery: { autoResume: false } });
      assert.equal(saved.status, 200, saved.body.error);
    }
    if (mode === 'stop') {
      assert.equal((await h.api('POST', route + '/stop')).status, 200);
      await waitFor(async () => (await current()).status === 'stopped');
      assert.equal(calls().length, 1);
      return;
    }
    assert.equal((await send('QUEUED-FOR-USER', 'queued-001')).status, 200);
    const automatic = mode === 'inspect' || mode === 'timeout-twice';
    const inspected = mode === 'inspect';
    const settled = await waitFor(async () => {
      const session = await current();
      return (inspected ? session.startBlocked === 'reconciliation'
        : session.acpRecovery?.state === (automatic ? 'exhausted' : 'required')) && session;
    }, { timeout: 5000, what: mode });
    assert.equal(settled.queued, 1);
    assert.equal(calls().length, automatic ? 2 : 1);
    if (automatic) {
      const prompt = calls()[1].prompt;
      assert.doesNotMatch(prompt, /ORIGINAL-NEVER-REPLAY|QUEUED-FOR-USER/);
      assert.match(prompt, /отдельным блоком истории/);
      assert.doesNotMatch(prompt, /read_chat_history|question_list|exit_plan_mode/);
      assert.match(prompt, /Не меняй файлы/);
    }
    const history = (await h.api('GET', route + '/messages')).body;
    const requests = history.filter(m => m.text === 'ORIGINAL-NEVER-REPLAY');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].deliveryState, 'unknown_delivery');
    if (inspected || mode === 'timeout-twice' || mode === 'manual') {
      await h.srv.close();
      const restarted = await startServer({ configFile: h.configFile, configOverrides: { ...h.srv.config, recovery: { autoResume: true } },
        dataDir: h.dataDir, port: 0 });
      try {
        const get = async suffix => (await fetch(restarted.url + suffix, { headers: { 'x-harness-token': restarted.token } })).json();
        const after = (await get('/api/state')).sessions.find(s => s.id === id);
        assert.equal(after.turnCount, settled.turnCount);
        assert.equal(after.queued, 1);
        if (inspected) assert.equal(after.startBlocked, 'reconciliation');
        else assert.equal(after.acpRecovery.state, mode === 'manual' ? 'required' : 'exhausted');
        assert.equal((await get(route + '/messages')).filter(m => m.text === 'ORIGINAL-NEVER-REPLAY').length, 1);
        await delay(50);
        assert.equal(calls().length, automatic ? 2 : 1);
      } finally { await restarted.close(); }
    }
  });
}

test('completed work metadata permits an idle inspection while uncertain or active work blocks it', () => {
  const plan = { settledAt: 1, nodes: [{ state: 'accepted' }] };
  assert.equal(acpIdleWorkScope({ workflow: { harness: true } }, plan, { phase: 'done' }), true);
  assert.equal(acpIdleWorkScope({ workflow: { harness: true } }, plan, { phase: 'implementing' }), false);
  assert.equal(acpIdleWorkScope({}, { ...plan, settledAt: null }), false);
  for (const patch of [{ unknown: true }, { recovery: 'interrupted' }, { state: 'running' }]) {
    assert.equal(acpIdleWorkScope({}, { ...plan, nodes: [{ ...plan.nodes[0], ...patch }] }), false);
  }
  assert.equal(acpIdleWorkScope({ workspaceCheck: { state: 'running' } }, plan), false);
});

test('a chat with a settled old plan starts a read-only inspection after a new user request times out', async t => {
  const cwd = tmpDir();
  const log = path.join(cwd, 'prompts.jsonl');
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) =>
    original(callback, ms === 3600000 ? 500 : ms, ...args));
  const store = createStore(path.join(cwd, 'data'));
  const config = loadConfig({ dataDir: store.dataDir, overrides: { defaultAgent: 'mock', mcpServersFrom: null,
    recovery: { autoResume: true }, agents: { mock: { transport: 'acp', userHooks: false, modelsDiscovery: null,
      command: [process.execPath, fileURLToPath(new URL('./fixtures/acp-idle-recovery-peer.mjs', import.meta.url))],
      env: { IDLE_RECOVERY_LOG: log, IDLE_RECOVERY_MODE: 'inspect' } } } } });
  const sessions = createSessions({ store, config, bus: { send() {} }, getUrl: () => '', issueAgentToken: () => 'fixture' });
  t.after(async () => { await sessions.close(); store.close(); rmrf(cwd); });
  const chat = await sessions.create({ cwd });
  chat.orchestrationPlan = { id: 'old-plan', owner: chat.id, settledAt: 1, nodes: [{ state: 'accepted' }] };
  sessions.deliver(chat.id, { text: 'ORIGINAL-NEVER-REPLAY', clientMessageId: 'original-001' });
  await waitFor(() => chat.startBlocked === 'reconciliation', { timeout: 5000 });
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(calls.length, 2);
  assert.match(calls[1].prompt, /Не меняй файлы/);
  assert.doesNotMatch(calls[1].prompt, /ORIGINAL-NEVER-REPLAY/);
  assert.equal(sessions.readDelivery(chat.id, 'original-001').receipt.state, 'unknown_delivery');
});
