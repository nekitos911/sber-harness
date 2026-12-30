import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createAcp } from '../server/acp.js';
import { acpModelCatalogue, catalogueHit, createModelCatalog } from '../server/models.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const old = 'Removed-35B';
const bare = 'New-35B';
const small = 'Wide-70B-128k';
const large = 'Wide-70B-262k';
const legacyAlias = 'New-35B-262k';

async function setup(t, transport, { defaultId = undefined, configured = [], discovery = {}, gradeSettings = {}, firstEventTimeoutMs } = {}) {
  const root = tmpDir();
  const stateFile = path.join(root, 'provider.json');
  const log = path.join(root, 'provider.ndjson');
  const command = path.join(root, 'fixture.cmd');
  const set = (models, current, extra = {}) => fs.writeFileSync(stateFile, JSON.stringify({ models, current, ...extra }));
  set([old], old);
  fs.writeFileSync(command, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const h = await startTestServer({ defaultAgent: 'fixture', agents: { fixture: {
    launcher: 'gigacode', command, node: process.execPath, cliEntry: fileURLToPath(new URL('./fixtures/model-catalog-agent.mjs', import.meta.url)),
    transport, approvalMode: 'default', approvalModes: ['default', 'plan'], model: defaultId ?? null, quickArgs: [],
    ...(firstEventTimeoutMs && { firstEventTimeoutMs }),
    models: configured, modelsDiscovery: { prompt: '/models', maxAgeHours: 24, timeoutMs: 2000, ...discovery },
    settings: { agents: { modelGrades: { default: defaultId ?? old, fast: old, explore: old }, allowedGrades: ['default', 'fast', 'explore'],
      modelGradeFallbacks: { default: [bare], fast: [bare], explore: [bare] }, ...gradeSettings } },
    env: { CATALOG_FIXTURE_STATE: stateFile, CATALOG_FIXTURE_LOG: log },
  } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const api = async (method, endpoint, body) => {
    const response = await h.api(method, endpoint, body);
    assert.ok(response.status < 300, JSON.stringify({ endpoint, response }));
    return response.body;
  };
  const open = extra => api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: root, ...extra });
  const get = () => api('GET', '/api/state');
  const session = async id => (await get()).sessions.find(s => s.id === id);
  const requests = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const prompt = (id, key) => api('POST', `/api/sessions/${id}/messages`, { text: 'Work with ' + key, clientMessageId: 'message-' + key });
  const info = () => api('GET', '/api/agents/fixture/info');
  const refresh = () => api('POST', '/api/agents/fixture/models/refresh');
  const done = (id, count = 1) => waitFor(async () => {
    const s = await session(id);
    const messages = await api('GET', `/api/sessions/${id}/messages`);
    assert.ok(s.startRetryAt || !s.modelBlocked && s.status !== 'error', JSON.stringify({ status: s.status, blocked: s.modelBlocked, selection: s.modelSelection,
      retry: s.startRetryAt, messages: messages.slice(-4).map(m => m.text), wire: requests().slice(-8) }));
    return s.status === 'idle' && messages.filter(m => m.kind === 'assistant').length >= count ? s : null;
  }, { what: 'fixture response' });
  return { h, root, set, api, open, get, session, requests, prompt, info, refresh, done };
}

const { models, configOptions } = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode.acp-models-26.11.141.live.json', import.meta.url), 'utf8'));
const main = models.currentModelId;
// Extend the captured one-model response only in the emulator.
function selectable(ids, current = main) {
  return { ...configOptions[0], currentValue: current, options: ids.map(value => ({ value, name: value })) };
}
function modelFrame(ids, current = main) {
  return { models: { currentModelId: current, availableModels: ids.map(modelId =>
    modelId === main ? models.availableModels[0] : { modelId, name: modelId }) }, configOptions: [selectable(ids, current)] };
}

test('a new user coordinator can start with the CLI default before any grades are assigned', async t => {
  const f = await setup(t, 'acp', { gradeSettings: { modelGrades: {}, modelGradeFallbacks: {}, allowedGrades: [] } });
  f.set([main], main, { frame: { models, configOptions } });
  const { id } = await f.open({ role: 'coordinator' });
  await f.prompt(id, 'current-default');
  const chat = await f.done(id);
  assert.equal(chat.cliModel, main);
  assert.equal(chat.role, 'coordinator');
  assert.equal(chat.queue.length, 0);
  assert.equal(f.requests().filter(row => row.method === 'session/prompt').length, 1);
  assert.ok(!f.requests().some(row => ['session/set_model', 'session/set_config_option'].includes(row.method)));
});

test('disabled configured grades still prevent an automatic coordinator selection', async t => {
  const f = await setup(t, 'acp', { gradeSettings: { allowedGrades: [] } });
  f.set([main], main, { frame: { models, configOptions } });
  const { id } = await f.open({ role: 'coordinator' });
  await f.prompt(id, 'no-grades-enabled');
  const chat = await waitFor(async () => { const s = await f.session(id); return s.modelBlocked && s; });
  assert.equal(chat.queue.length, 1);
  assert.ok(!f.requests().some(row => row.method === 'session/prompt'));
});

test('real ACP model projection reports the CLI nominal without load or a trusted context limit', async t => {
  const f = await setup(t, 'acp', { defaultId: main });
  f.set([main], main, { frame: { models, configOptions } });
  const { id } = await f.open({});
  await f.prompt(id, 'nominal');
  const chat = await f.done(id);
  assert.equal(chat.contextWindow?.nominal, 262144);
  assert.equal(chat.contextWindow.source, 'acp');
  assert.equal(chat.contextLimit, null);
  const entry = (await f.refresh()).models.find(m => m.id === main);
  assert.equal(entry.contextWindow.limit, 262144);
  assert.equal(entry.load.level, 'unknown');
  assert.equal(entry.modalities, undefined);
  assert.deepEqual(f.requests().map(row => row.method), ['initialize', 'session/new', 'session/prompt', 'session/new']);
});

for (const optionsOnly of [false, true]) test('ACP session option switches exact IDs on new, warm and loaded sessions, options only=' + optionsOnly, async t => {
  const f = await setup(t, 'acp');
  const ids = [main, small, large];
  const frame = modelFrame(ids);
  if (optionsOnly) delete frame.models;
  f.set(ids, main, { frame });
  const { id } = await f.open({ model: small });
  await f.prompt(id, 'new');
  assert.equal((await f.done(id)).cliModel, small);
  await f.api('PATCH', '/api/sessions/' + id, { model: large });
  await f.prompt(id, 'warm');
  assert.equal((await f.done(id, 2)).cliModel, large);
  const dir = path.join(f.root, 'new-root');
  fs.mkdirSync(dir);
  await f.api('PATCH', '/api/sessions/' + id, { includeDirs: [dir] });
  await f.prompt(id, 'loaded');
  assert.equal((await f.done(id, 3)).cliModel, large);
  const requests = f.requests();
  assert.equal(requests.filter(row => row.method === 'session/load').length, 1);
  assert.deepEqual(requests.filter(row => row.method.startsWith('session/set')).map(row => [row.method, row.configId, row.model]),
    [small, large, large].map(model => ['session/set_config_option', 'model', model]));
  assert.deepEqual(requests.filter(row => row.method === 'session/prompt').map(row => row.model), [small, large, large]);
});

for (const [reason, extra] of [
  ['different value', { configReply: { configOptions: [selectable([main, old, bare])] } }],
  ['no confirmation', { configReply: {} }],
  ['unsupported advertised method', { configUnsupported: true }],
  ['ambiguous reply', { configReply: { configOptions: [selectable([old], old), selectable([old], old)] } }],
  ['contradictory notification', { selectedModel: main }],
  ['timeout', { configTimeout: true }],
]) test('ACP holds the original receipt without retrying an uncertain session option switch: ' + reason, async t => {
  const f = await setup(t, 'acp', { defaultId: old, firstEventTimeoutMs: 6000 });
  const ids = [main, old, bare];
  f.set(ids, main, { frame: modelFrame(ids), ...extra });
  const { id } = await f.open({});
  const sent = await f.prompt(id, 'held');
  await waitFor(async () => (await f.session(id)).modelBlocked || f.requests().some(r => r.method === 'session/prompt'),
    { what: 'model selection outcome' });
  assert.deepEqual(f.requests().map(r => r.method), ['initialize', 'session/new', 'session/set_config_option']);
  const held = await f.session(id);
  assert.equal(held.queue[0].id, sent.receipt.id);
  assert.ok(!held.startRetryAt);
  assert.notEqual(held.cliModel, old);
  if (reason === 'different value') {
    f.set(ids, main, { frame: modelFrame(ids) });
    await f.api('PATCH', '/api/sessions/' + id, { model: bare });
    const receipt = async () => (await f.api('GET', '/api/sessions/' + id + '/delivery/message-held')).receipt;
    await waitFor(async () => (await receipt()).state === 'completed', { what: 'manual selection after a failed switch' });
    assert.equal((await receipt()).id, sent.receipt.id);
    assert.equal((await f.done(id)).cliModel, bare);
    assert.deepEqual(f.requests().filter(row => row.method === 'session/prompt').map(row => row.model), [bare]);
  }
});

test('conflicting model projections never trigger the legacy method or send the prompt', async t => {
  const f = await setup(t, 'acp');
  const ids = [main, small];
  const frame = modelFrame(ids);
  frame.configOptions = [selectable(ids, small)];
  f.set(ids, main, { frame });
  const { id } = await f.open({ model: small });
  const sent = await f.prompt(id, 'conflict');
  await waitFor(async () => (await f.session(id)).modelBlocked, { what: 'conflicting projection' });
  assert.deepEqual(f.requests().map(row => row.method), ['initialize', 'session/new']);
  assert.equal((await f.session(id)).queue[0].id, sent.receipt.id);
});

test('a helper switches just its own session and verifies the returned option before prompting', async t => {
  const root = tmpDir();
  const acp = createAcp();
  t.after(async () => { await acp.close(); rmrf(root); });
  const state = path.join(root, 'state.json');
  const log = path.join(root, 'calls.ndjson');
  const ids = [main, small];
  const configure = extra => fs.writeFileSync(state, JSON.stringify({ models: ids, current: main, frame: modelFrame(ids), ...extra }));
  configure();
  const o = {
    sid: 'catalog-test', agent: 'catalog-test', launcher: { acpArgs: () => ['--acp'] },
    ctx: { harnessMcp: { url: 'http://127.0.0.1:9/mcp' } },
    command: { file: process.execPath, args: [fileURLToPath(new URL('./fixtures/model-catalog-agent.mjs', import.meta.url))] },
    cwd: root, env: { ...process.env, CATALOG_FIXTURE_STATE: state, CATALOG_FIXTURE_LOG: log },
    logFile: path.join(root, 'acp.log'), roots: [root], prompt: 'main', onEvent() {},
  };
  assert.equal((await acp.turn(o).done).sawResult, true);
  const helper = () => acp.helperPrompt(o.agent, 'helper', 3000, false, { sid: o.sid, model: small });
  assert.match(String(await helper()), /Wide-70B-128k/);
  configure({ configReply: {} });
  await assert.rejects(helper(), /не подтвердил/);
  configure({ selectedModel: main });
  await assert.rejects(helper(), /не подтвердил/);
  assert.equal((await acp.turn(o).done).sawResult, true);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(!calls.some(row => row.method === 'session/set_model'));
  assert.deepEqual(calls.filter(row => row.method === 'session/prompt').map(row => row.model), [main, small, main]);
});

for (const active of [true, false]) test('manual model change ' + (active ? 'during a prompt' : 'between prompts') +
  ' preserves the chat, separates queued text, and switches before the next prompt', async t => {
  const f = await setup(t, 'acp', { gradeSettings: { modelGrades: {}, modelGradeFallbacks: {}, allowedGrades: [] } });
  const ids = ['First-70B', 'Second-32B'];
  const [first, second] = ids;
  const gate = path.join(f.root, 'finish-first');
  f.set(ids, first, { traceSession: true, frame: modelFrame(ids, first), ...(active && { promptGate: gate }) });
  const { id } = await f.open({ model: first });
  const route = '/api/sessions/' + id;
  const messages = () => f.api('GET', route + '/messages');
  const prompts = () => f.requests().filter(r => r.method === 'session/prompt');
  const send = key => f.api('POST', route + '/messages', { text: key, clientMessageId: 'message-' + key, manualSend: true, deliveryMode: 'steer' });
  await send('first-prompt');
  if (active) await waitFor(() => prompts().length === 1);
  else await f.done(id);
  const original = await f.session(id);
  await f.api('PATCH', route, { model: second });
  assert.equal((await f.session(id)).model, second);
  assert.equal(prompts().length, 1);
  const next = await send('second-prompt');
  if (active) {
    assert.equal(next.receipt.state, 'queued');
    assert.equal(prompts().length, 1);
    const waiting = await f.session(id);
    assert.equal(waiting.nextModelPending, true);
    assert.equal(waiting.queue[0].inBandTurn, undefined);
    assert.equal(waiting.queue[0].deliveryMode, undefined);
    const rejected = await f.h.api('POST', route + '/queue/send',
      { targetId: next.receipt.id, expectedTurn: waiting.turnCount, manualSend: true });
    assert.equal(rejected.status, 409);
    assert.equal((await send('second-prompt')).receipt.id, next.receipt.id);
    fs.writeFileSync(gate, '');
  }
  const chat = await f.done(id, 2);
  assert.equal(chat.externalSessionId, original.externalSessionId);
  assert.equal(chat.cliModel, second);
  assert.equal(chat.turnCount, 2);
  assert.ok(!chat.nextModelPending);
  assert.equal(chat.queued, 0);
  assert.deepEqual(prompts().map(r => r.model), [first, second]);
  assert.deepEqual(prompts().map(r => r.sessionId), [original.externalSessionId, original.externalSessionId]);
  assert.equal(f.requests().filter(r => r.method === 'session/new').length, 1);
  assert.equal(f.requests().filter(r => r.method === 'session/set_config_option' && r.model === second).length, 1);
  assert.doesNotMatch(prompts()[0].prompt, /second-prompt/);
  assert.equal(prompts()[1].prompt.split('second-prompt').length, 2);
  assert.deepEqual((await messages()).filter(m => m.kind === 'user' && m.from === 'user').map(m => m.text), ['first-prompt', 'second-prompt']);
});

test('a provider model switch cannot silently change the next pinned prompt on warm ACP', async t => {
  const f = await setup(t, 'acp');
  f.set([old, bare], old, { switchTo: bare });
  const { id } = await f.open({ model: old });
  await f.prompt(id, 'first');
  assert.equal((await f.done(id)).cliModel, bare);
  f.set([old, bare], old);
  await f.prompt(id, 'second');
  await f.done(id, 2);
  const prompts = f.requests().filter(row => row.method === 'session/prompt');
  assert.equal(prompts.at(-1).pid, prompts[0].pid);
  assert.equal(prompts.at(-1).model, old);
});

for (const pinned of [true, false]) test('ACP holds the original prompt when set_model confirms a different model, pinned=' + pinned, async t => {
  const f = await setup(t, 'acp', { defaultId: old });
  f.set([old, bare, large], large, { selectedModel: large });
  const { id } = await f.open(pinned ? { model: bare } : {});
  const sent = await f.prompt(id, 'selection');
  const prompts = () => f.requests().filter(row => row.method === 'session/prompt');
  await waitFor(async () => (await f.session(id)).modelBlocked || prompts().length, { what: 'selection outcome' });
  assert.equal(prompts().length, 0);
  const held = await f.session(id);
  assert.equal(held.cliModel, large);
  assert.equal(held.queue[0].id, sent.receipt.id);
  const extra = await f.prompt(id, 'follow-up');
  const waiting = await f.session(id);
  assert.equal(waiting.queued, 2);
  assert.deepEqual(waiting.queue.map(q => q.id), [sent.receipt.id, extra.receipt.id]);
  await f.api('DELETE', '/api/sessions/' + id + '/queue/' + extra.receipt.id);

  f.set([old, bare, large], large, { selectedModel: old });
  await f.api('PATCH', '/api/sessions/' + id, { model: old });
  const receipt = async () => (await f.api('GET', '/api/sessions/' + id + '/delivery/message-selection')).receipt;
  await waitFor(async () => (await receipt()).state === 'completed', { what: 'resumed prompt' });
  assert.equal((await f.done(id)).cliModel, old);
  assert.deepEqual(prompts().map(row => row.model), [old]);
  assert.equal((await receipt()).id, sent.receipt.id);
});

test('model identity prefers exact context variants and accepts only unambiguous legacy aliases', () => {
  assert.equal(catalogueHit([small, large], large), large);
  assert.equal(catalogueHit([small, large], 'Wide-70B'), null);
  assert.equal(catalogueHit([large], small), null);
  assert.equal(catalogueHit([bare], legacyAlias), bare);
});

test('a wire alias change is quiet and a missing assignment is announced once without inventing removals', () => {
  const updates = [];
  const cfg = { settings: { agents: { modelGrades: { default: legacyAlias, fast: old } } } };
  const store = { db: { agentMeta: {} }, save() {} };
  const catalog = createModelCatalog({ config: { agents: { fixture: cfg } }, store, onChange: (_agent, change) => {
    if (change) updates.push(change);
  } });
  const observe = id => catalog.observe('fixture', 'new')({ currentModelId: id, availableModels: [{ modelId: id }] });
  assert.equal(observe(legacyAlias), true);
  assert.equal(catalog.merged('fixture').find(m => m.id === legacyAlias).context, undefined, 'a context suffix alone is not a reported window');
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].added, []);
  assert.deepEqual(updates[0].removed, []);
  assert.deepEqual(updates[0].missing, [{ grade: 'fast', id: old }]);
  assert.equal(observe(bare), true);
  assert.equal(updates.length, 1);
  cfg.model = 'Invalid-New-Config-1';
  catalog.assess('fixture');
  catalog.assess('fixture');
  assert.equal(updates.length, 2);
  assert.deepEqual(updates[1].missing, [{ grade: 'default', id: cfg.model }]);
  assert.deepEqual(updates[1].removed, []);
});

test('ACP new/load publishes the latest catalogue, protects pinned queues and sends exact variant IDs', async t => {
  const f = await setup(t, 'acp', { configured: [{ id: legacyAlias, context: '262k' }, { id: small, context: '128k' }],
    gradeSettings: { modelGrades: { default: null, fast: old, explore: old } } });
  const socket = new WebSocket(f.h.srv.url.replace('http:', 'ws:') + '/ws?token=' + f.h.srv.token);
  t.after(() => socket.close());
  const events = [];
  socket.addEventListener('message', e => events.push(JSON.parse(e.data)));
  await once(socket, 'open');
  const pinned = await f.open({ model: old });
  assert.equal(f.requests().length, 0, 'an empty chat never discovers');
  await f.prompt(pinned.id, 'initial');
  await f.done(pinned.id);
  assert.deepEqual((await f.info()).models.filter(m => m.available).map(m => m.id), [old]);
  assert.equal(f.requests().filter(r => r.method === 'session/new').length, 1);
  assert.ok(f.requests().every(r => !r.argvModel));

  const gate = path.join(f.root, 'release-older-catalogue');
  f.set([old], old, { newGate: gate });
  const slow = f.refresh();
  await waitFor(() => f.requests().filter(r => r.method === 'session/new').length === 2, { what: 'older background request captured' });
  f.set([bare, small, large], bare);
  const fresh = await f.open({});
  let completed;
  let newest;
  try {
    await f.prompt(fresh.id, 'default');
    completed = await f.done(fresh.id);
    newest = (await f.info()).catalog;
  } finally {
    fs.writeFileSync(gate, '');
    const observed = await slow;
    if (newest) assert.equal(observed.catalog.revision, newest.revision, 'delayed old snapshot cannot win');
  }
  assert.equal(completed.cliModel, bare);
  assert.equal(completed.contextLimit, 262000, 'only a deliberately configured alias can carry context');
  assert.equal((await f.info()).models.find(m => m.id === bare).contextSource, 'configured');
  assert.deepEqual(newest.change.added, [bare, small, large]);
  assert.deepEqual(newest.change.removed, [old]);
  assert.deepEqual(newest.change.affectedGrades.sort(), ['explore', 'fast']);
  assert.equal(newest.change.fallback, bare);
  await waitFor(() => events.some(e => e.t === 'agent.models' && e.catalog.change?.id === newest.change.id), { what: 'catalog push' });
  assert.equal((await f.get()).notifications.filter(n => n.modelCatalog?.id === newest.change.id).length, 1);
  assert.equal((await f.info()).models.find(m => m.id === old).available, false);

  const failed = await f.prompt(pinned.id, 'held');
  await waitFor(async () => (await f.session(pinned.id)).modelBlocked, { what: 'pinned hold' });
  const queued = await f.session(pinned.id);
  assert.equal(queued.queue[0].id, failed.receipt.id);
  const repeated = await f.prompt(pinned.id, 'held');
  assert.equal(repeated.receipt.id, failed.receipt.id);
  assert.equal((await f.session(pinned.id)).queue.length, 1);
  await f.api('PATCH', `/api/sessions/${pinned.id}`, { model: large });
  const resumed = await f.done(pinned.id, 2);
  assert.equal(resumed.cliModel, large);
  assert.equal(resumed.contextLimit, null, 'the wire ID is exact, but the provider did not report this window');
  assert.ok(f.requests().some(r => r.method === 'session/set_model' && r.model === large));
  assert.deepEqual((await f.info()).models.filter(m => m.id.startsWith('Wide')).map(m => m.id), [small, large]);
  await f.api('PATCH', `/api/sessions/${pinned.id}`, { model: small });
  await f.prompt(pinned.id, 'small-window');
  assert.equal((await f.done(pinned.id, 3)).contextLimit, 128000);
  assert.ok(f.requests().some(r => r.method === 'session/set_model' && r.model === small));

  const dir = path.join(f.root, 'extra');
  fs.mkdirSync(dir);
  f.set([bare], bare, { partial: true });
  await f.api('PATCH', `/api/sessions/${fresh.id}`, { includeDirs: [dir] });
  await f.prompt(fresh.id, 'partial-load');
  await f.done(fresh.id, 2);
  assert.ok(f.requests().some(r => r.method === 'session/load'));
  assert.equal((await f.info()).catalog.revision, newest.revision);

  f.set([bare, small, large, 'Another-Model-9'], 'Another-Model-9');
  await f.api('PATCH', `/api/sessions/${fresh.id}`, { includeDirs: [] });
  await f.prompt(fresh.id, 'complete-load');
  const loaded = await f.done(fresh.id, 3);
  assert.equal(loaded.cliModel, bare, 'the reported provider default cannot replace the configured fallback');
  assert.equal(loaded.contextLimit, 262000);
  assert.ok((await f.info()).models.some(m => m.id === 'Another-Model-9' && m.available));
  const change = (await f.info()).catalog.change.id;
  assert.equal((await f.refresh()).catalog.change.id, change);
  assert.equal((await f.get()).notifications.filter(n => n.modelCatalog?.id === change).length, 1);
});

test('headless retries a provably rejected default only once, or keeps the exact queue receipt', async t => {
  const f = await setup(t, 'headless', { defaultId: old + '-262k' });
  await f.refresh();
  const chat = await f.open({});
  await f.prompt(chat.id, 'initial');
  await f.done(chat.id);
  f.set([bare, small], bare);
  const sent = await f.prompt(chat.id, 'old-default');
  assert.equal((await f.done(chat.id, 2)).cliModel, bare);
  assert.deepEqual(f.requests().filter(r => r.method === 'headless').map(r => r.argvModel), [old, old, bare]);
  assert.equal((await fallbackWarnings(f, chat.id)).length, 1);
  assert.ok(f.requests().filter(r => r.method === 'discovery').every(r => r.argvModel === null));
  const user = (await f.api('GET', `/api/sessions/${chat.id}/messages`)).filter(m => m.clientMessageId === 'message-old-default');
  assert.equal(user.length, 1);
  assert.equal(user[0].queueId, sent.receipt.id);

  await waitFor(async () => (await f.info()).models.some(m => m.id === bare && m.available));
  const previous = await f.info();
  f.set([], null);
  const blocked = await f.prompt(chat.id, 'no-provider-default');
  await waitFor(async () => (await f.session(chat.id)).modelBlocked, { what: 'missing default hold' });
  assert.equal((await f.session(chat.id)).queue[0].id, blocked.receipt.id);
  const invalidDiscovery = (await f.refresh()).catalog;
  assert.equal(invalidDiscovery.at, previous.catalog.at);
  assert.equal(invalidDiscovery.change?.id, previous.catalog.change?.id);
  assert.deepEqual((await f.info()).models, previous.models);
  const requests = f.requests().filter(r => r.method === 'headless').length;
  await f.prompt(chat.id, 'wait-for-choice');
  assert.equal(f.requests().filter(r => r.method === 'headless').length, requests);
  f.set([bare, small], bare);
  await f.api('PATCH', `/api/sessions/${chat.id}`, { model: bare });
  await f.done(chat.id, 3);
  assert.equal((await f.session(chat.id)).queue.length, 0);

  for (const grade of ['default', 'fast', 'explore']) {
    const worker = await f.h.api('POST', '/api/agent/worker_run', {
      spec: 'Read the fixture', model: grade, approvalMode: 'plan', background: true,
    }, { 'x-harness-session': chat.id });
    assert.equal(worker.status, 200);
    const launched = await waitFor(async () => {
      const session = await f.session(worker.body.sessionId);
      return session?.cliModel ? session : null;
    }, { what: 'role uses a live model' });
    assert.equal(launched.cliModel, bare);
    assert.equal(f.requests().filter(row => row.method === 'headless').at(-1).argvModel, bare);
  }
});

test('a warm ACP rejection after session/prompt is never replayed', async t => {
  const f = await setup(t, 'acp');
  const chat = await f.open({ model: old });
  await f.prompt(chat.id, 'initial');
  await f.done(chat.id);
  f.set([bare], bare);
  await f.prompt(chat.id, 'uncertain');
  await waitFor(async () => (await f.session(chat.id)).modelBlocked, { what: 'model refusal after dispatch' });
  const [message] = (await f.api('GET', `/api/sessions/${chat.id}/messages`))
    .filter(m => m.clientMessageId === 'message-uncertain');
  assert.equal(message.deliveryState, 'unknown_delivery');
  assert.equal((await f.session(chat.id)).queue.length, 0);
  assert.equal(f.requests().filter(r => r.method === 'session/prompt').length, 2);
  const queued = await f.prompt(chat.id, 'only-later');
  assert.equal((await f.session(chat.id)).queue[0].id, queued.receipt.id);
  await f.api('PATCH', `/api/sessions/${chat.id}`, { model: bare });
  await f.done(chat.id, 2);
  assert.equal(f.requests().filter(r => r.method === 'session/prompt').length, 3);
});

test('worker_start, worker_run, agent and retry stay inside configured grades when the caller pinned a different model', async t => {
  const outside = 'Outside-77B';
  const restricted = 'Restricted-10B';
  const f = await setup(t, 'headless', { gradeSettings: { modelGrades: { default: old, review: restricted }, allowedGrades: ['default'],
    modelGradeFallbacks: { default: [bare] } } });
  f.set([old, bare, restricted, outside], outside);
  await f.refresh();
  const caller = await f.open({ model: outside });
  await f.prompt(caller.id, 'user-picked');
  assert.equal((await f.done(caller.id)).cliModel, outside);
  const call = (tool, args) => f.h.api('POST', '/api/agent/' + tool, args, { 'x-harness-session': caller.id });
  const count = (await f.get()).sessions.length;
  for (const [tool, args] of [['worker_start', { spec: 'Read worker fixture' }], ['worker_run', { spec: 'Read sub-agent fixture', background: true }],
    ['agent', { prompt: 'Read alias fixture', run_in_background: true }]]) {
    for (const model of [outside, restricted, 'review']) {
      const refused = await call(tool, { ...args, model });
      assert.equal(refused.status, 409, `${tool}/${model}: ${JSON.stringify(refused.body)}`);
    }
  }
  assert.equal((await f.get()).sessions.length, count);
  let workerId;
  for (const [tool, args] of [['worker_start', { spec: 'Read worker fixture' }], ['worker_run', { spec: 'Read sub-agent fixture', background: true }],
    ['agent', { prompt: 'Read alias fixture', run_in_background: true }]]) {
    const r = await call(tool, args);
    assert.equal(r.status, 200, `${tool}: ${JSON.stringify(r.body)}`);
    const id = r.body.sessionId ?? r.body.id;
    if (tool === 'worker_start') workerId = id;
    await waitFor(async () => (await f.session(id)).cliModel === old, { what: `${tool} configured model` });
  }
  await f.api('PATCH', `/api/sessions/${workerId}`, { model: outside });
  await f.prompt(workerId, 'specific-worker-chat');
  await waitFor(async () => {
    const s = await f.session(workerId);
    return s.cliModel === outside && !s.pid && s.status === 'idle';
  }, { what: 'the explicit choice applies to that worker chat' });
  await f.api('POST', `/api/sessions/${workerId}/stop`);
  const retry = await call('worker_retry', { session_id: workerId });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.notEqual(retry.body.id, workerId);
  await waitFor(async () => (await f.session(retry.body.id)).cliModel === old, { what: 'the replacement chat starts on the grade' });
});

test('fresh GigaCode automatic chat blocks when only an unauthorized provider default is available', async t => {
  const f = await setup(t, 'headless', { gradeSettings: { allowedGrades: ['default'], modelGradeFallbacks: {} } });
  f.set([large], large);
  await f.refresh();
  const chat = await f.open({});
  const receipt = await f.prompt(chat.id, 'closed-pool');
  await waitFor(async () => {
    assert.equal(f.requests().filter(row => row.method === 'headless').length, 0, 'outside-pool provider default must never launch');
    return (await f.session(chat.id)).modelBlocked;
  }, { what: 'no authorized default' });
  assert.equal((await f.session(chat.id)).queue[0].id, receipt.receipt.id);
  assert.equal(f.requests().filter(row => row.method === 'headless').length, 0);
});

// The reported diagnostic "Internal error: 404 Model not found" can arrive
// as a message with a separate detail, or as the full message.
const missing404 = { message: 'Internal error', code: -32603, status: 404, details: '404 Model not found' };

async function fallbackWarnings(f, id) {
  const rows = await f.api('GET', '/api/sessions/' + id + '/messages');
  return rows.filter(m => m.kind === 'system' && /^⚠.*резервн/iu.test(m.text));
}

for (const mode of ['unlisted', 'set-model', 'set-option', 'refusal', 'explicit-default']) {
  test('ACP selects the first configured reserve and warns once: ' + mode, async t => {
    const f = await setup(t, 'acp', { defaultId: old,
      gradeSettings: { allowedGrades: ['default'], modelGradeFallbacks: { default: [bare, large] } } });
    const reject = mode === 'refusal' || mode === 'explicit-default';
    const s = await f.open(mode === 'explicit-default' ? { model: old } : {});
    f.set(mode === 'unlisted' ? [large, bare] : [large, old, bare], large, {
      frame: mode === 'set-option' ? modelFrame([large, old, bare], large) : undefined,
      rejectSelection: mode === 'set-model' || mode === 'set-option' ? old : undefined,
      refusals: reject ? { [old]: missing404 } : {},
    });
    const sent = await f.prompt(s.id, 'fallback-' + mode);
    const done = await f.done(s.id);
    assert.equal(done.cliModel, bare);
    assert.equal(done.modelSelection.chosen, bare);
    const calls = f.requests().filter(row => row.method === 'session/prompt');
    assert.deepEqual(calls.map(row => row.model), reject ? [old, bare] : [bare]);
    const messages = await f.api('GET', '/api/sessions/' + s.id + '/messages');
    const copies = messages.filter(row => row.clientMessageId === 'message-fallback-' + mode);
    assert.equal(copies.length, 1);
    assert.equal(copies[0].queueId, sent.receipt.id);
    assert.equal(copies[0].deliveryState, 'completed');
    const warnings = await fallbackWarnings(f, s.id);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].text.includes(old) && warnings[0].text.includes(bare), warnings[0].text);
    if (reject) assert.match(warnings[0].text, /404/);
  });
}

test('a later catalogue removes a stale warm primary before the next prompt', async t => {
  const f = await setup(t, 'acp', { defaultId: old });
  f.set([old, bare], old);
  const s = await f.open({});
  await f.prompt(s.id, 'warm-one');
  await f.done(s.id);
  f.set([bare], bare);
  await f.refresh();
  await f.prompt(s.id, 'fresh-choice');
  assert.equal((await f.done(s.id, 2)).cliModel, bare);
  assert.deepEqual(f.requests().filter(x => x.method === 'session/prompt').map(x => x.model), [old, bare]);
  assert.equal((await fallbackWarnings(f, s.id)).length, 1);
});

for (const mode of ['running', 'paused', 'stopped']) test(`returning exact ACP model respects a ${mode} queue and never selects a fallback`, async t => {
  const f = await setup(t, 'acp', { defaultId: bare });
  f.set([old, bare], old);
  const chat = await f.open({ model: old });
  await f.prompt(chat.id, 'prime-exact');
  await f.done(chat.id);
  const prompts = () => f.requests().filter(row => row.method === 'session/prompt');
  const base = '/api/sessions/' + chat.id;
  f.set([bare], bare);
  await f.refresh();
  const queued = await f.prompt(chat.id, 'same-model-return');
  await waitFor(async () => (await f.session(chat.id)).modelBlocked, { what: 'the original model is missing' });
  const receipt = async () => (await f.api('GET', base + '/delivery/message-same-model-return')).receipt;
  assert.equal((await receipt()).state, 'queued');
  assert.equal(prompts().length, 1);

  const runtime = await f.api('GET', '/api/runtime/status');
  const control = action => f.api('POST', '/api/runtime/' + action, { instanceId: runtime.instanceId });
  if (mode === 'paused') await control('pause');
  if (mode === 'stopped') await f.api('POST', base + '/stop');
  f.set([old, bare], bare);
  await f.refresh();
  assert.ok((await f.info()).models.some(model => model.id === old && model.available === true));
  if (mode === 'paused') {
    assert.equal((await receipt()).state, 'queued');
    assert.equal(prompts().length, 1);
    await control('resume');
  } else if (mode === 'stopped') {
    assert.equal((await f.session(chat.id)).status, 'stopped');
    assert.equal((await receipt()).state, 'queued');
    assert.deepEqual(prompts().map(row => row.model), [old]);
    return;
  }
  await waitFor(async () => (await receipt()).state === 'completed', { timeout: 3000, what: 'automatic wake on exact model return' });
  await f.refresh();
  assert.equal((await receipt()).id, queued.receipt.id);
  assert.deepEqual(prompts().map(row => row.model), [old, old]);
  assert.match(prompts()[1].prompt, /same-model-return/);
  const history = await f.api('GET', base + '/messages');
  assert.equal(history.filter(message => message.clientMessageId === 'message-same-model-return').length, 1);
});

for (const observedVariant of [false, true]) test(`returning pinned ACP model uses the confirmed alias with observedVariant=${observedVariant}`, async t => {
  const f = await setup(t, 'acp', { defaultId: bare });
  const returned = old + '-128k';
  const competing = old + '-262k';
  const initial = observedVariant ? returned : old;
  f.set([initial, bare], initial);
  const chat = await f.open({ model: old });
  await f.prompt(chat.id, 'prime-alias');
  await f.done(chat.id);
  const prompts = () => f.requests().filter(row => row.method === 'session/prompt');
  f.set([bare], bare);
  await f.refresh();
  const queued = await f.prompt(chat.id, 'alias-return');
  await waitFor(async () => (await f.session(chat.id)).modelBlocked, { what: 'the pinned model is absent' });
  const receipt = async () => (await f.api('GET', `/api/sessions/${chat.id}/delivery/message-alias-return`)).receipt;

  const unavailable = [[bare, old + '1'], [bare, returned, competing], [bare]];
  if (observedVariant) unavailable.splice(1, 0, [bare, competing]);
  for (const models of unavailable) {
    f.set(models, bare);
    await f.refresh();
    assert.equal((await f.session(chat.id)).modelBlocked, true);
    assert.equal((await receipt()).state, 'queued');
    assert.equal(prompts().length, 1);
  }

  f.set([bare, returned], bare);
  await f.refresh();
  await waitFor(async () => (await receipt()).state === 'completed', { timeout: 3000, what: 'wake on a confirmed alias' });
  assert.equal((await receipt()).id, queued.receipt.id);
  assert.equal((await f.session(chat.id)).model, old, 'do not change the stored pin');
  assert.deepEqual(prompts().map(row => row.model), [initial, returned]);
});

for (const effect of [false, true]) test(`returning exact ACP model never replays a submitted request with effect=${effect}`, async t => {
  const f = await setup(t, 'acp', { defaultId: bare });
  f.set([old, bare], old, { refusals: { [old]: { message: 'Internal error: 404 Model not found', code: -32603, status: null, effect } } });
  const chat = await f.open({ model: old });
  const input = await f.prompt(chat.id, 'submitted-exact');
  const receipt = async () => (await f.api('GET', `/api/sessions/${chat.id}/delivery/message-submitted-exact`)).receipt;
  const expected = effect ? 'unknown_delivery' : 'queued';
  await waitFor(async () => {
    const state = await f.session(chat.id);
    return (effect ? state.acpRecovery?.state === 'required' : state.modelBlocked) && (await receipt()).state === expected;
  });
  f.set([bare], bare);
  await f.refresh();
  f.set([old, bare], bare);
  await f.refresh();
  assert.ok((await f.info()).models.some(model => model.id === old && model.available === true));
  assert.deepEqual(f.requests().filter(row => row.method === 'session/prompt').map(row => row.model), [old]);
  assert.equal((await receipt()).state, expected);
  assert.equal((await receipt()).id, input.receipt.id);
});

test('a provider 404 advances once per configured model and leaves one original receipt if none can start', async t => {
  const f = await setup(t, 'acp', { defaultId: old, gradeSettings: { allowedGrades: ['default'] } });
  f.set([old, bare, large], large, { refusals: {
    [old]: { message: 'Internal error: 404 Model not found', code: -32603, status: null },
    [bare]: { message: 'Model not found', code: 404, status: 404 },
  } });
  const s = await f.open({});
  const first = await f.prompt(s.id, 'all-rejected');
  const blocked = await waitFor(async () => {
    const state = await f.session(s.id);
    return state.modelBlocked && state;
  }, { what: 'the configured chain is exhausted' });
  assert.deepEqual(blocked.queue.map(row => row.id), [first.receipt.id]);
  assert.deepEqual(f.requests().filter(row => row.method === 'session/prompt').map(row => row.model), [old, bare]);
  assert.equal((await f.api('GET', '/api/sessions/' + s.id + '/delivery/message-all-rejected')).receipt.state, 'queued');
  assert.equal((await fallbackWarnings(f, s.id)).length, 1);
});

for (const [label, refusal] of [
  ['after a tool', { ...missing404, effect: true }],
  ['after partial output', { ...missing404, partial: true }],
  ['a 404 echoed in a diagnostic', { ...missing404, details: 'tool output: 404 Model not found' }],
  ['unrelated 404', { ...missing404, details: '404 File not found' }],
  ['connection error', { message: 'Internal error: Connection error', code: -32603, status: 503 }],
  ['forbidden', { ...missing404, status: 403 }],
]) {
  test('no reserve replay for ' + label, async t => {
    const f = await setup(t, 'acp', { defaultId: old });
    f.set([old, bare], old, { refusals: { [old]: refusal } });
    const s = await f.open({});
    await f.prompt(s.id, 'no-replay');
    await waitFor(async () => {
      const current = await f.session(s.id);
      return current.turnCount && current.status !== 'running' && !current.turnClosing;
    }, { what: 'the failed turn settles' });
    assert.deepEqual(f.requests().filter(x => x.method === 'session/prompt').map(x => x.model), [old]);
    assert.equal((await fallbackWarnings(f, s.id)).length, 0);
  });
}

test('an ACP model quota uses the next available grade fallback after Retry-After with the same receipt', async t => {
  const f = await setup(t, 'acp', { gradeSettings: { allowedGrades: ['default'], modelGradeFallbacks: { default: [small, bare] } } });
  const chat = await f.open({});
  f.set([old, bare, large], large, { refusals: { [old]: { message: 'The quota for the model was exhausted', retryAfter: '1' } } });
  const sent = await f.prompt(chat.id, 'model-quota');
  assert.equal((await f.done(chat.id)).cliModel, bare);
  const prompts = f.requests().filter(r => r.method === 'session/prompt');
  assert.deepEqual(prompts.map(r => r.model), [old, bare]);
  assert.ok(prompts[1].at - prompts[0].at >= 1000, JSON.stringify(prompts));
  const [message, ...duplicate] = (await f.api('GET', `/api/sessions/${chat.id}/messages`)).filter(m => m.clientMessageId === 'message-model-quota');
  assert.equal(message.queueId, sent.receipt.id);
  assert.deepEqual(duplicate, []);
  assert.equal((await fallbackWarnings(f, chat.id)).length, 1);
});

test('exhausted ACP grade reserves leave the receipt queued without trying the provider default', async t => {
  const f = await setup(t, 'acp');
  const chat = await f.open({});
  const refusal = { message: 'The quota for the model was exhausted' };
  f.set([old, bare, large], large, { refusals: { [old]: refusal, [bare]: refusal } });
  const sent = await f.prompt(chat.id, 'quota-exhausted');
  const blocked = await waitFor(async () => {
    const s = await f.session(chat.id);
    assert.ok(s.status !== 'error' || s.modelBlocked || s.startRetryAt, JSON.stringify({ selection: s.modelSelection, wire: f.requests() }));
    return s.modelBlocked && s;
  }, { what: 'exhaustion blocks pending input' });
  assert.equal(blocked.queue[0]?.id, sent.receipt.id);
  assert.deepEqual(f.requests().filter(r => r.method === 'session/prompt').map(r => r.model), [old, bare]);
  const receipt = await f.api('GET', `/api/sessions/${chat.id}/delivery/message-quota-exhausted`);
  assert.equal(receipt.receipt.state, 'queued');
});

const busyFrames = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode.acp-model-busy-26.11.141.live.json', import.meta.url), 'utf8'));
for (const [label, frame] of Object.entries(busyFrames)) for (const active of [false, true]) {
  test('manual model choice preserves the same ACP history and receipt across ' + label + ', active=' + active, async t => {
    const f = await setup(t, 'acp', { gradeSettings: { modelGrades: {}, modelGradeFallbacks: {}, allowedGrades: [] } });
    const ids = ['First-70B', 'Second-32B'];
    const [first, second] = ids;
    const baseFrame = { traceSession: true, frame: modelFrame(ids, first) };
    f.set(ids, first, baseFrame);
    const { id } = await f.open({ model: first });
    const base = '/api/sessions/' + id;
    const requests = () => f.requests().filter(row => row.method === 'session/prompt');
    await f.prompt(id, 'remember');
    const original = await f.done(id);
    const gate = path.join(f.root, 'release');
    const refused = { code: frame.code, message: frame.message, details: frame.data?.details, status: null, retryAfter: '1' };
    f.set(ids, first, { ...baseFrame, ...(active && { promptGate: gate }), refusals: { [first]: refused } });
    const sent = await f.prompt(id, 'busy');
    const receipt = async () => (await f.api('GET', base + '/delivery/message-busy')).receipt;
    await waitFor(() => requests().length === 2);
    if (!active) {
      const blocked = await waitFor(async () => { const s = await f.session(id); return s.modelBlocked && !s.turnClosing && s; });
      assert.equal(blocked.externalSessionId, original.externalSessionId);
      assert.deepEqual(blocked.queue.map(row => row.id), [sent.receipt.id]);
      assert.equal((await receipt()).state, 'queued');
      assert.ok(!blocked.acpRecovery && !blocked.interrupted);
    }
    await f.api('PATCH', base, { model: second });
    const changedAt = Date.now();
    if (active) fs.writeFileSync(gate, '');
    await waitFor(async () => (await receipt()).state === 'completed', { what: 'model switch after refused prompt' });
    const result = await f.done(id, 2);
    assert.equal(result.cliModel, second);
    assert.equal(result.externalSessionId, original.externalSessionId);
    assert.equal(result.queued, 0);
    assert.equal((await receipt()).id, sent.receipt.id);
    assert.deepEqual(requests().map(row => row.model), [first, first, second]);
    assert.ok(requests().every(row => row.sessionId === original.externalSessionId));
    assert.ok(requests()[2].at >= (active ? changedAt : requests()[1].at) + 1000);
    assert.equal(requests()[2].prompt.split('Work with busy').length, 2);
    const rows = await f.api('GET', base + '/messages');
    if (!active) {
      const error = rows.find(m => m.action === 'pick-model');
      assert.equal(error?.retryQueueId, sent.receipt.id);
      assert.equal(error?.retrySettled, 'completed');
    }
    const user = rows.filter(m => m.kind === 'user' && m.from === 'user');
    assert.deepEqual(user.map(m => m.text), ['Work with remember', 'Work with busy']);
  });
}

for (const [label, refusal] of [['ambiguous 503', { message: 'Service Unavailable', code: 503, status: 503 }],
  ['overload after starting an operation', { message: 'Model is overloaded. Please retry later.', code: 503, status: 503, effect: true }],
  ['overload after partial output', { message: 'Model is overloaded. Please retry later.', code: 503, status: 503, partial: true }]]) {
  test('a model change does not replay a prompt after ' + label, async t => {
    const f = await setup(t, 'acp');
    const { id } = await f.open({ model: old });
    f.set([old, bare], old, { refusals: { [old]: refusal } });
    await f.prompt(id, 'no-retry');
    await waitFor(async () => (await f.session(id)).status === 'error');
    await f.api('PATCH', '/api/sessions/' + id, { model: bare });
    const session = await f.session(id);
    assert.equal(session.turnCount, 1);
    assert.equal(session.queued, 0);
    assert.equal((await f.api('GET', '/api/sessions/' + id + '/delivery/message-no-retry')).receipt.state, 'unknown_delivery');
    assert.equal(f.requests().filter(row => row.method === 'session/prompt').length, 1);
  });
}

test('switching models during Retry-After retains the refused receipt and the next request boundary', async t => {
  const f = await setup(t, 'acp');
  f.set([old, bare, large], old, { refusals: { [old]: { message: 'The quota for the model was exhausted', retryAfter: '2' } } });
  const chat = await f.open({});
  const first = await f.prompt(chat.id, 'refused-request');
  await waitFor(async () => (await f.session(chat.id)).startRetryAt > Date.now(), { what: 'provider cooldown scheduled' });
  const later = await f.prompt(chat.id, 'separate-request');
  await f.api('PATCH', `/api/sessions/${chat.id}`, { model: large });
  assert.equal((await f.done(chat.id, 2)).cliModel, large);
  const calls = f.requests().filter(row => row.method === 'session/prompt');
  assert.deepEqual(calls.map(row => row.model), [old, large, large]);
  assert.ok(calls[1].at - calls[0].at >= 2000, JSON.stringify(calls));
  assert.match(calls[1].prompt, /refused-request/);
  assert.doesNotMatch(calls[1].prompt, /separate-request/);
  assert.match(calls[2].prompt, /separate-request/);
  for (const [key, sent] of [['refused-request', first], ['separate-request', later]]) {
    const done = await f.api('GET', `/api/sessions/${chat.id}/delivery/message-${key}`);
    assert.equal(done.receipt.id, sent.receipt.id);
    assert.equal(done.receipt.state, 'completed');
  }
  assert.equal((await f.session(chat.id)).startRetryAt, null);
});

for (const [label, refusal] of [['account throttle', { message: 'Account request limit exceeded' }],
  ['account quota mentioning the model', { message: 'Account quota reached for the model' }],
  ['model quota after a tool call', { message: 'The quota for the model was exhausted', effect: true }]]) {
  test(`ACP ${label} cannot replay the prompt on another model`, async t => {
    const f = await setup(t, 'acp');
    const chat = await f.open({});
    f.set([old, bare], old, { refusals: { [old]: refusal } });
    await f.prompt(chat.id, label.replaceAll(' ', '-'));
    const route = `/api/sessions/${chat.id}/messages`;
    const delivery = await waitFor(async () => (await f.api('GET', route)).find(m => m.kind === 'user' && m.deliveryState === 'unknown_delivery'),
      { what: 'unsafe replay held by the ACP recovery gate' });
    assert.ok(delivery.queueId);
    assert.deepEqual(f.requests().filter(r => r.method === 'session/prompt').map(r => r.model), [old]);
  });
}

test('real turns share headless refresh in flight and warm ACP checks its TTL without a discovery prompt', async t => {
  const guard = process.env.HARNESS_TEST_NO_REAL_CLI;
  delete process.env.HARNESS_TEST_NO_REAL_CLI;
  t.after(() => {
    if (guard !== undefined) process.env.HARNESS_TEST_NO_REAL_CLI = guard;
  });
  const headless = await setup(t, 'headless', { discovery: { maxAgeHours: 0.00005 } });
  const first = await headless.open({});
  const second = await headless.open({});
  assert.equal(headless.requests().length, 0);
  headless.set([old], old, { delayDiscovery: 250 });
  await Promise.all([headless.prompt(first.id, 'headless-first'), headless.prompt(second.id, 'headless-second')]);
  await Promise.all([headless.done(first.id), headless.done(second.id)]);
  assert.equal(headless.requests().filter(row => row.method === 'discovery').length, 1);

  const warm = await setup(t, 'acp', { discovery: { maxAgeHours: 0.00005 } });
  const chat = await warm.open({ model: old });
  await warm.prompt(chat.id, 'warm-initial');
  await warm.done(chat.id);
  assert.equal(warm.requests().filter(row => row.method === 'session/new').length, 1);
  await delay(200);
  warm.set([bare], bare);
  await warm.prompt(chat.id, 'warm-next');
  await waitFor(async () => (await warm.session(chat.id)).modelBlocked, { what: 'warm TTL blocked expired pinned model' });
  assert.equal(warm.requests().filter(row => row.method === 'session/new').length, 2);
  assert.equal(warm.requests().filter(row => row.method === 'session/prompt').length, 1);
  assert.equal(warm.requests().filter(row => row.method === 'discovery').length, 0);
});
test('real ACP catalogue reports unsuffixed Qwen IDs without a measured window size', () => {
  const source = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode.acp-models.live.json', import.meta.url), 'utf8'));
  const snapshot = acpModelCatalogue(source.models);
  assert.equal(snapshot.current, 'GLM-5.3-Flash');
  assert.equal(snapshot.models.length, 6);
  assert.ok(snapshot.models.some(m => m.id === 'Qwen3.8-Flash-Next'));
  assert.ok(snapshot.models.some(m => m.id === 'Qwen4-35B'));
  assert.ok(snapshot.models.every(m => m.context === undefined));
  const catalog = createModelCatalog({ config: { agents: { fixture: { launcher: 'mock' } } }, store: { db: { agentMeta: {} }, save() {} } });
  assert.equal(catalog.observe('fixture', 'new')(source.models), true);
  for (const model of catalog.merged('fixture')) {
    assert.equal(model.available, true);
    assert.deepEqual(model.load, { level: 'unknown', source: null, at: null, expiresAt: null });
    assert.equal(model.contextWindow, undefined);
  }
});

test('one catalogue refresh coalesces requests without changing a pinned model or inventing load', async t => {
  const f = await setup(t, 'headless');
  const chat = await f.open({ model: old });
  f.set([old, bare, large], old, { delayDiscovery: 200 });
  const [first, second] = await Promise.all([f.refresh(), f.refresh()]);
  assert.equal(first.catalog.revision, second.catalog.revision);
  assert.deepEqual(f.requests().map(row => row.method), ['discovery']);
  const items = Object.fromEntries((await f.info()).models.map(model => [model.id, model]));
  for (const id of [old, bare, large]) {
    assert.deepEqual(items[id].load, { level: 'unknown', source: null, at: null, expiresAt: null });
  }
  assert.equal(items[large].available, true);
  assert.equal((await f.session(chat.id)).model, old);
  assert.equal((await f.session(chat.id)).cliModel ?? null, null);
  f.set([old, bare, large], old, { badDiscovery: true });
  await f.refresh();
  assert.equal((await f.info()).models.find(model => model.id === old).load.at, items[old].load.at, 'a failed refresh cannot manufacture an observation');
  assert.equal((await f.session(chat.id)).model, old);
});
