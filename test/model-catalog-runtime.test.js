import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { acpModelCatalogue, catalogueHit, createModelCatalog } from '../server/models.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const old = 'Removed-35B';
const bare = 'New-35B';
const small = 'Wide-70B-128k';
const large = 'Wide-70B-262k';
const legacyAlias = 'New-35B-262k';

async function setup(t, transport, { defaultId = undefined, configured = [], discovery = {} } = {}) {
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
    models: configured, modelsDiscovery: { prompt: '/models', maxAgeHours: 24, timeoutMs: 2000, ...discovery },
    settings: { agents: { modelGrades: { default: defaultId ?? null, fast: old, explore: old } } },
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
    return s.status === 'idle' && messages.filter(m => m.kind === 'assistant').length >= count ? s : null;
  }, { what: 'fixture response' });
  return { h, root, set, api, open, get, session, requests, prompt, info, refresh, done };
}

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
  const f = await setup(t, 'acp', { configured: [{ id: legacyAlias, context: '262k' }, { id: small, context: '128k' }] });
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
  await f.prompt(fresh.id, 'default');
  const completed = await f.done(fresh.id);
  assert.equal(completed.cliModel, bare);
  assert.equal(completed.contextLimit, 262000, 'only a deliberately configured alias can carry context');
  assert.equal((await f.info()).models.find(m => m.id === bare).contextSource, 'configured');
  const newest = (await f.info()).catalog;
  assert.deepEqual(newest.change.added, [bare, small, large]);
  assert.deepEqual(newest.change.removed, [old]);
  assert.deepEqual(newest.change.affectedGrades.sort(), ['explore', 'fast']);
  assert.equal(newest.change.fallback, bare);
  fs.writeFileSync(gate, '');
  assert.equal((await slow).catalog.revision, newest.revision, 'delayed old snapshot cannot win');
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
  assert.equal(loaded.cliModel, 'Another-Model-9');
  assert.equal(loaded.contextLimit, null, 'the previous configured window stays with its own model');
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
  assert.deepEqual(f.requests().filter(r => r.method === 'headless').map(r => r.argvModel), [old, old, null]);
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
  assert.equal((await f.refresh()).catalog.change.id, previous.catalog.change.id);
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
    assert.equal(f.requests().filter(row => row.method === 'headless').at(-1).argvModel, null);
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
});
