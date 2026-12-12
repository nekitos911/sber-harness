import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('кэш контекста не запускает CLI, объединяет замеры и устаревает при новом ходе, смене модели и сжатии', async (t) => {
  const cwd = tmpDir('context-report-');
  const log = path.join(cwd, 'argv.jsonl');
  const h = await startTestServer({ agents: { mock: {
    compressCommand: '/compress', modelsDiscovery: { prompt: '/models' },
    env: { MOCK_AGENT_ARGV_FILE: log, MOCK_AGENT_CONTEXT_DELAY_MS: '400' },
  } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const runArgs = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).argv) : [];
  const launches = (text) => runArgs().filter(args => args[args.indexOf('-p') + 1] === text).length;
  assert.equal((await h.api('POST', '/api/agents/mock/models/refresh')).status, 200);
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, model: 'Qwen-Demo-4' })).body;
  const route = `/api/sessions/${id}`;
  const details = route + '/context?detail=1';
  const refresh = details + '&refresh=1';
  const chat = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
  const idle = (turn) => waitFor(async () => {
    const state = await chat();
    return state.turnCount >= turn && state.status === 'idle' && !state.turnClosing && state;
  });
  const send = (text) => h.api('POST', route + '/messages', { text });
  const notMeasured = await h.api('GET', details);
  assert.deepEqual(notMeasured.body.items, []);
  assert.equal(launches('/context detail'), 0);

  const [first, duplicate] = await Promise.all([h.api('GET', refresh), h.api('GET', refresh)]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(duplicate, first);
  assert.equal(launches('/context detail'), 1);
  assert.equal(first.body.model, 'Qwen-Demo-4');
  assert.equal(first.body.scope, 'estimate');
  assert.equal(first.body.used, null);
  assert.equal(first.body.free, null);
  assert.equal(first.body.effective, 242100);
  assert.equal(first.body.tier, 'safe');
  assert.equal(first.body.gauge.basis, 'auto');
  assert.equal(first.body.gauge.limitDisplay, '183.5k');
  assert.equal(first.body.gauge.estimated, true);
  assert.equal(first.body.displays.effective, '242.1k');
  assert.equal(first.body.items[1].children[0].display, '250');
  assert.deepEqual((await chat()).contextGauge, first.body.gauge);
  assert.deepEqual(await h.api('GET', details), first);
  assert.equal(launches('/context detail'), 1);

  await send('#usage');
  await idle(1);
  const stale = (await h.api('GET', details)).body;
  assert.equal(stale.scope, 'unknown');
  assert.equal(stale.used, 120500);
  assert.equal(stale.gauge.limit, null);
  assert.deepEqual(stale.items, []);

  const cancelled = h.api('GET', refresh);
  await waitFor(() => launches('/context detail') === 2);
  await send('Продолжай работу');
  assert.equal((await cancelled).status, 409);
  await idle(2);
  assert.deepEqual((await h.api('GET', details)).body.items, []);

  await send('/context detail');
  await idle(3);
  const native = (await h.api('GET', details)).body;
  assert.equal(native.source, 'cli-session');
  assert.equal(native.scope, 'estimate');
  assert.equal((await chat()).contextWindow.policyScope, 'active');
  await send('/compress');
  await idle(4);
  const compressed = (await h.api('GET', details)).body;
  assert.equal(compressed.stale, true);
  assert.deepEqual(compressed.items, []);
  assert.equal(compressed.used, null);
  assert.equal(compressed.gauge.used, null);
  assert.equal(compressed.gauge.limit, 183500);

  assert.equal((await h.api('PATCH', route, { model: 'GLM-5.3-Flash' })).status, 200);
  await send('#usage');
  assert.equal((await idle(5)).cliModel, 'GLM-5.3-Flash');
  const switched = (await h.api('GET', details)).body;
  assert.equal(switched.model, 'GLM-5.3-Flash');
  assert.equal(switched.effective, null);
  assert.equal(switched.gauge.limit, null);
  assert.deepEqual(switched.items, []);
});

test('активный ход показывает датированный кеш detail, замер не вытесняет сообщения', async t => {
  const cwd = tmpDir('context-busy-');
  const log = path.join(cwd, 'argv.jsonl');
  const h = await startTestServer({ agents: { mock: { env: { MOCK_AGENT_ARGV_FILE: log } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, model: 'Qwen-Demo-4', prompt: '#usage' })).body;
  const route = '/api/sessions/' + id;
  const details = route + '/context?detail=1';
  const state = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
  const idle = turn => waitFor(async () => {
    const s = await state();
    return s.turnCount >= turn && s.status === 'idle' && !s.turnClosing && !s.queued;
  });
  await idle(1);
  const brief = (await h.api('GET', route + '/context?refresh=1')).body;
  const fallback = (await h.api('GET', details)).body;
  assert.equal(fallback.detail, false);
  assert.ok(brief.items.length);
  assert.deepEqual(fallback.items, brief.items);
  const snapshot = (await h.api('GET', details + '&refresh=1')).body;
  assert.equal(snapshot.gauge.used, 120500);
  assert.equal(snapshot.gauge.limit, 183500);
  assert.equal(snapshot.gauge.basis, 'auto');
  assert.equal(snapshot.gauge.percent, 65.7);
  assert.equal(snapshot.nominal, 262100);
  const post = text => h.api('POST', route + '/messages', { text, deliveryMode: 'queue' });
  await post('#slow');
  await waitFor(async () => (await state()).status === 'running');
  await post('После хода');
  const cached = (await h.api('GET', details)).body;
  assert.equal(cached.stale, true);
  assert.equal(cached.at, snapshot.at);
  assert.deepEqual(cached.items, snapshot.items);
  assert.equal(cached.gauge.used, 120500);
  assert.equal(cached.gauge.limit, 183500);
  assert.equal((await h.api('GET', details + '&refresh=1')).status, 409);
  await idle(3);
  const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).argv).map(args => args[args.indexOf('-p') + 1]);
  assert.equal(prompts.filter(prompt => prompt === '/context detail').length, 1);
  assert.deepEqual(prompts.slice(-2), ['#slow', 'После хода']);
});

for (const nativeAuto of [true, false]) test(`native auto ${nativeAuto ? 'enabled' : 'disabled'} persists past report expiry and controls compaction ownership`, async (t) => {
  const cwd = tmpDir('context-native-policy-');
  const log = path.join(cwd, 'argv.jsonl');
  const profileFile = path.join(cwd, 'settings.json');
  fs.writeFileSync(profileFile, '{}');
  const h = await startTestServer({ agents: { mock: {
    compressCommand: '/compress', userSettingsPath: profileFile,
    env: { MOCK_AGENT_ARGV_FILE: log, MOCK_AGENT_CONTEXT_WINDOW: '262144',
      ...(nativeAuto ? {} : { MOCK_AGENT_CONTEXT_AUTO_OFF: '1' }) },
  } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, model: 'Qwen-Demo-4', prompt: '#usage' })).body;
  const route = `/api/sessions/${id}`;
  const details = route + '/context?detail=1';
  const state = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
  const idle = (turn) => waitFor(async () => {
    const s = await state();
    return s.turnCount >= turn && s.status === 'idle' && !s.turnClosing && s;
  });
  const send = async (text) => assert.equal((await h.api('POST', route + '/messages', { text })).status, 200);
  await idle(1);
  await send('/context detail');
  const known = await idle(2);
  assert.equal(known.contextWindow.source, 'context-command');
  assert.equal(known.contextWindow.precision, 'exact');
  assert.equal(known.contextWindow.nativeAuto, nativeAuto);
  assert.equal(known.contextGauge.limit, nativeAuto ? 183500 : 242100);
  const now = Date.now;
  const clock = t.mock.method(Date, 'now', () => now() + 6 * 60000);
  const expired = (await h.api('GET', details)).body;
  clock.mock.restore();
  assert.equal(expired.stale, true);
  assert.deepEqual(expired.gauge, known.contextGauge);

  await send('#usagehigh');
  const high = await idle(3);
  assert.equal(high.contextGauge.used, 230000);
  assert.equal(high.contextGauge.level, nativeAuto ? 'auto' : 'warn');
  assert.equal(high.contextWindow.policyAt, known.contextWindow.policyAt);
  const refreshed = (await h.api('GET', details)).body;
  assert.deepEqual(refreshed.items, []);
  assert.deepEqual(refreshed.gauge, high.contextGauge);

  await send('Продолжай работу');
  const resolved = await idle(nativeAuto ? 4 : 5);
  assert.equal(resolved.turnCount, nativeAuto ? 4 : 5);
  const sent = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).argv)
    .map(args => args[args.indexOf('-p') + 1]);
  assert.equal(sent.filter(text => text === '/compress').length, nativeAuto ? 0 : 1);
  fs.writeFileSync(profileFile, '{"model":{"name":"Qwen-Demo-4"}}');
  const profileClock = t.mock.method(Date, 'now', () => now() + 2000);
  const changedProfile = await state();
  profileClock.mock.restore();
  assert.equal(changedProfile.contextGauge.limit, null);
  assert.notEqual(changedProfile.contextWindow?.policyScope, 'active');
});

test('headless acknowledgement without context numbers is cached per profile and command', async (t) => {
  const cwd = tmpDir('context-ack-');
  const log = path.join(cwd, 'argv.jsonl');
  const h = await startTestServer({ agents: { mock: {
    env: { MOCK_AGENT_ARGV_FILE: log, MOCK_AGENT_CONTEXT_ACK_ONLY: '1' },
  } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, model: 'Qwen-Demo-4', prompt: '#usage' })).body;
  const route = `/api/sessions/${id}/context`;
  await waitFor(async () => {
    const state = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
    return state.turnCount === 1 && state.status === 'idle' && !state.turnClosing;
  });
  const refresh = route + '?detail=1&refresh=1';
  const first = await h.api('GET', refresh);
  assert.equal(first.status, 502);
  assert.match(first.body.error, /не возвращает чисел/);
  assert.deepEqual(await h.api('GET', refresh), first);
  assert.equal((await h.api('GET', route + '?refresh=1')).status, 200);
  const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).argv)
    .map(args => args[args.indexOf('-p') + 1]);
  assert.equal(prompts.filter(prompt => prompt === '/context detail').length, 1);
});
