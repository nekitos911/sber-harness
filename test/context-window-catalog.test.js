import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createModelCatalog, parseCatalogue } from '../server/models.js';

test('ACP accepts only a positive integer nominal from the matching row and ignores unrelated metadata', () => {
  const config = { agents: { fixture: { launcher: 'mock' } } };
  const store = { db: { agentMeta: {} }, save() {} };
  const catalog = createModelCatalog({ config, store });
  const observe = limit => catalog.observe('fixture', 'new')({ currentModelId: 'A', availableModels: [
    { modelId: 'A', _meta: { contextLimit: limit, status: 'GREEN', modalities: ['video'] } },
    { modelId: 'B', contextLimit: 16000, _meta: { contextLimit: 32000 } },
  ] });
  for (const limit of [100000, null, 0, -1, 0.1, '262144', Number.MAX_SAFE_INTEGER + 1, undefined]) {
    assert.equal(observe(limit), true);
    const [a, b] = catalog.merged('fixture');
    assert.equal(a.contextWindow?.limit, limit === 100000 ? 100000 : undefined);
    assert.equal(a.load.level, 'unknown');
    assert.equal(b.contextWindow.limit, 32000);
    assert.equal(a.modalities, undefined);
    assert.equal(a.acpNominal, undefined);
  }
});

test('таблица CLI связывает размер с указанным ID, включая точные и округлённые значения', () => {
  assert.deepEqual(parseCatalogue('Доступные модели:\n\n| ID | Контекст |\n|---|---|\n| Qwen4-35B | 262\u202f144 |\n| GLM-5.3-Flash | 1,2 M |\n| GigaChat-4 | |'), [
    { id: 'Qwen4-35B', reportedWindow: { limit: 262144, precision: 'exact' } },
    { id: 'GLM-5.3-Flash', reportedWindow: { limit: 1200000, precision: 'approximate' } },
    { id: 'GigaChat-4' },
  ]);
});

test('обычное обнаружение каталога сохраняет точное окно без повторного запроса после обновления ID', async () => {
  const config = { agents: { fixture: { launcher: 'mock', modelsDiscovery: { prompt: '/models' } } } };
  const store = { db: { agentMeta: {} }, save() {} };
  const catalog = createModelCatalog({ config, store });
  let probes = 0;
  catalog.useAcp(async () => {
    probes++;
    return 'Available models:\n\n| ID | context |\n|---|---|\n| Qwen4-35B | 262 144 |';
  });
  await catalog.discover('fixture');
  await catalog.ensureFresh('fixture');
  assert.equal(probes, 1);
  catalog.observe('fixture', 'new')({ currentModelId: 'Qwen4-35B', availableModels: [{ modelId: 'Qwen4-35B' }] });
  const { contextWindow } = catalog.merged('fixture')[0];
  assert.equal(contextWindow.limit, 262144);
  assert.equal(contextWindow.precision, 'exact');
  assert.equal(contextWindow.source, 'catalogue');
});

test('окно измеряется для точного ID и профиля и переживает обновление каталога и перезапуск', () => {
  const config = { agents: { fixture: { modelsDiscovery: { maxAgeHours: 1 } }, other: {} } };
  const store = { db: { agentMeta: {} }, save() {} };
  const open = () => createModelCatalog({ config, store });
  let catalog = open();
  const observe = (availableModels) => catalog.observe('fixture', 'new')({ currentModelId: 'Qwen4-35B', availableModels });
  const bare = { modelId: 'Qwen4-35B' };
  const variant = { modelId: 'Qwen4-35B-128k' };
  const window = (id = bare.modelId) => catalog.merged('fixture').find((entry) => entry.id === id).contextWindow;
  assert.equal(observe([bare, variant]), true);
  assert.equal(window(), undefined);
  assert.equal(window(variant.modelId).limit, 128000);
  assert.equal(window(variant.modelId).source, 'catalogue-label');
  assert.equal(catalog.rememberWindow('fixture', bare.modelId, { limit: 262144, precision: 'exact' }, catalog.windowProfile('fixture')), true);
  assert.equal(observe([bare, variant]), true);
  catalog = open();
  assert.equal(window().limit, 262144);
  assert.equal(window().precision, 'exact');
  assert.equal(window(variant.modelId).precision, 'approximate');
  assert.deepEqual(catalog.merged('other'), []);
  const scope = catalog.windowProfile('fixture');
  config.agents.fixture.env = { PROFILE: 'second' };
  assert.notEqual(catalog.windowProfile('fixture'), scope);
  assert.equal(catalog.rememberWindow('fixture', bare.modelId, { limit: 262144, precision: 'exact' }, scope), false);
  assert.equal(window(), undefined);
});

test('приоритет CLI, detail, старого замера, ручного и общего окна привязан к профилю', async () => {
  const id = 'Qwen4-35B';
  const fixture = { launcher: 'mock', models: [{ id, context: '99999' }, { id: 'Other-2' }],
    contextFallbackTokens: 77777, modelsDiscovery: { prompt: '/models' } };
  const store = { db: { agentMeta: {} }, save() {} };
  const catalog = createModelCatalog({ config: { agents: { fixture } }, store });
  const read = (model = id) => catalog.merged('fixture').find((entry) => entry.id === model).contextWindow;
  assert.equal(read().source, 'configured');
  assert.equal(read('Other-2').source, 'global-fallback');
  const profile = catalog.windowProfile('fixture');
  catalog.rememberWindow('fixture', id, { limit: 222000, precision: 'exact' }, profile);
  catalog.rememberWindow('fixture', id, { limit: 222100, precision: 'approximate', detail: true, effective: 202100,
    thresholds: { auto: 183000 }, policyPrecision: 'approximate' }, profile);
  assert.equal(read().limit, 222100);
  catalog.useAcp(async () => 'Available models:\n\n| ID | context |\n|---|---|\n| Qwen4-35B | 262 144 |');
  await catalog.discover('fixture');
  assert.equal(read().source, 'catalogue');
  assert.equal(read().limit, 262144);
  assert.equal(read().effective, 202100);
  assert.equal(read().policyPrecision, 'approximate');
  catalog.rememberWindow('fixture', id, { limit: 233000, precision: 'exact', detail: true }, profile);
  assert.equal(read().limit, 262144);
  for (const window of store.db.agentMeta.fixture.catalog.windows[id.toLowerCase()]) window.at = 0;
  assert.equal(read().stale, true);
  fixture.env = { PROFILE: 'second' };
  assert.equal(read().source, 'configured');
  assert.equal(read().limit, 99999);
  assert.equal(catalog.rememberWindow('fixture', id, { limit: 262144, precision: 'exact' }, profile), false);
  fixture.models = [{ id }];
  assert.equal(read().source, 'global-fallback');
  fixture.contextFallbackTokens = null;
  assert.equal(read(), undefined);
});

test('загрузка из каталога, окна и доступность обновляются независимо', async (t) => {
  const config = { agents: { fixture: { launcher: 'mock', models: [{ id: 'Other-1' }], modelsDiscovery: { prompt: '/models' } } } };
  const store = { db: { agentMeta: {} }, save() {} };
  const open = () => createModelCatalog({ config, store });
  let catalog = open();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const item = (id) => catalog.merged('fixture').find(model => model.id === id);
  const observe = (ids) => catalog.observe('fixture', 'new')({ currentModelId: ids[0], availableModels: ids.map(modelId => ({ modelId })) });
  const empty = { level: 'unknown', source: null, at: null, expiresAt: null };
  assert.deepEqual(item('Other-1').load, empty);

  let probes = 0;
  catalog.useAcp(async () => {
    probes++;
    return { current: 'Model-1', models: [{ id: 'Model-1', reportedWindow: { limit: 262144, precision: 'exact' } }, { id: 'Model-2' }, { id: 'Model-3' }],
      metrics: [{ id: 'Model-1', status: 'GREEN' }, { id: 'Model-2', status: 'RED' }, { id: 'Model-3', status: 'UNKNOWN_STATUS' }, { id: 'Unlisted-4', status: 'RED' }] };
  });
  await Promise.all([catalog.discover('fixture'), catalog.discover('fixture')]);
  assert.equal(probes, 1);
  const live = item('Model-1').load;
  assert.equal(live.level, 'low');
  assert.equal(live.source, 'catalogue');
  assert.equal(live.at, now);
  assert.ok(live.expiresAt > now);
  assert.equal(item('Model-1').contextWindow.limit, 262144);
  assert.equal(item('Model-2').load.level, 'high');
  assert.equal(item('Model-3').load.level, 'unknown');
  assert.equal(item('Model-3').available, true);
  assert.equal(item('Unlisted-4'), undefined);
  assert.equal(item('Other-1').available, false);

  observe(['Model-2']);
  assert.equal(item('Model-1').available, false);
  assert.deepEqual(item('Model-1').load, live);
  catalog = open();
  assert.deepEqual(item('Model-1').load, live);
  now = live.expiresAt;
  assert.deepEqual(item('Model-1').load, { ...live, level: 'unknown' });
  assert.equal(item('Model-1').contextWindow.limit, 262144);
  config.agents.fixture.env = { PROFILE: 'second' };
  assert.deepEqual(item('Model-1').load, empty);
});

test('ответ начатого обновления нельзя записать в другой профиль', async () => {
  const fixture = { launcher: 'mock', models: [{ id: 'Model-1' }], modelsDiscovery: { prompt: '/models' } };
  const store = { db: { agentMeta: {} }, save() {} };
  const catalog = createModelCatalog({ config: { agents: { fixture } }, store });
  let release;
  catalog.useAcp(() => new Promise(resolve => { release = resolve; }));
  const refresh = catalog.discover('fixture');
  fixture.env = { PROFILE: 'second' };
  release({ current: 'Model-1', models: [{ id: 'Model-1', reportedWindow: { limit: 262144, precision: 'exact' } }], metrics: [{ id: 'Model-1', status: 'RED' }] });
  await refresh;
  const [model] = catalog.merged('fixture');
  assert.equal(model.available, null);
  assert.equal(model.load.level, 'unknown');
  assert.equal(model.contextWindow, undefined);
});

test('смена настроек профиля или версии публикует серый индикатор в новой ревизии', async (t) => {
  const fixture = { launcher: 'mock', modelsDiscovery: { prompt: '/models' } };
  const store = { db: { agentMeta: {} }, save() {} };
  const updates = [];
  const catalog = createModelCatalog({ config: { agents: { fixture } }, store, onChange(agent) {
    updates.push({ revision: catalog.info(agent).revision, load: catalog.merged(agent)[0]?.load });
  } });
  const observed = { current: 'Model-1', models: [{ id: 'Model-1' }], metrics: [{ id: 'Model-1', status: 'YELLOW' }] };
  catalog.useAcp(async () => observed);
  for (const change of [() => { fixture.env = { PROFILE: 'second' }; },
    () => { store.db.agentMeta.fixture.connection = { probe: { version: '26.11.141' } }; },
    () => catalog.refreshLoadIdentity('fixture', true)]) {
    await catalog.discover('fixture');
    const previous = updates.at(-1);
    assert.equal(previous.load.level, 'elevated');
    change();
    assert.equal(catalog.info('fixture').revision, updates.at(-1).revision);
    assert.ok(updates.at(-1).revision > previous.revision);
    assert.deepEqual(updates.at(-1).load, { level: 'unknown', source: null, at: null, expiresAt: null });
    assert.equal(catalog.merged('fixture')[0].available, true);
  }
});

test('смена профиля и сброс кеша исключают запоздалый ACP session/new и session/load', () => {
  const fixture = { launcher: 'mock' };
  const catalog = createModelCatalog({ config: { agents: { fixture } }, store: { db: { agentMeta: {} }, save() {} } });
  const snapshot = { currentModelId: 'Model-1', availableModels: [{ modelId: 'Model-1' }] };
  const creating = catalog.observe('fixture', 'new');
  fixture.env = { PROFILE: 'second' };
  assert.equal(creating(snapshot), false);
  const loading = catalog.observe('fixture', 'load');
  catalog.refreshLoadIdentity('fixture', true);
  assert.equal(loading(snapshot), false);
  assert.equal(catalog.known('fixture').size, 0);
  assert.equal(catalog.observe('fixture', 'new')(snapshot), true);
});

test('истечение доступности меняет ревизию один раз и разрешает обновление ровно на границе TTL', async t => {
  const fixture = { launcher: 'mock', modelsDiscovery: { prompt: '/models', maxAgeHours: 1 } };
  const catalog = createModelCatalog({ config: { agents: { fixture } }, store: { db: { agentMeta: {} }, save() {} } });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let probes = 0;
  catalog.useAcp(async () => { probes++; return { current: 'Main', models: [{ id: 'Main' }] }; });
  await catalog.discover('fixture');
  const first = catalog.info('fixture').revision;
  now += 3600000;
  assert.equal(catalog.merged('fixture')[0].available, null);
  const expired = catalog.info('fixture').revision;
  assert.ok(expired > first);
  assert.equal(catalog.info('fixture').revision, expired);
  await catalog.ensureFresh('fixture');
  assert.equal(probes, 2);
  assert.equal(catalog.merged('fixture')[0].available, true);
  now -= 1000;
  assert.equal(catalog.known('fixture').size, 0);
  await catalog.ensureFresh('fixture');
  assert.equal(probes, 3);
});

test('ошибка одной метрики не скрывает корректные измерения других точных ID', async () => {
  const fixture = { launcher: 'mock', modelsDiscovery: { prompt: '/models' } };
  const catalog = createModelCatalog({ config: { agents: { fixture } }, store: { db: { agentMeta: {} }, save() {} } });
  catalog.useAcp(async () => ({ current: 'Main', models: [{ id: 'Main' }, { id: 'Bad' }, { id: 'Main-128k' }],
    metrics: [{ id: 'Main', status: 'GREEN' }, null, { id: 'Bad', status: 'RED' }, { id: 'Bad', status: 'GREEN' },
      { id: 'Bad', status: 'RED' }, { id: 'Main-262k', status: 'RED' }] }));
  await catalog.discover('fixture');
  assert.deepEqual(catalog.merged('fixture').map(m => m.load.level), ['low', 'unknown', 'unknown']);
});

test('текстовая колонка загрузки и противоречивые метрики не создают наблюдение', async () => {
  assert.equal(parseCatalogue('Available models:\n| ID | Context | Load |\n|---|---|---|\n| Model-1 | 128k | GREEN |'), null);
  const config = { agents: { fixture: { launcher: 'mock', modelsDiscovery: { prompt: '/models' } } } };
  const catalog = createModelCatalog({ config, store: { db: { agentMeta: {} }, save() {} } });
  catalog.useAcp(async () => ({ current: 'Model-1', models: [{ id: 'Model-1' }],
    metrics: [{ id: 'Model-1', status: 'GREEN' }, { id: 'Model-1', status: 'RED' }] }));
  await catalog.discover('fixture');
  const [model] = catalog.merged('fixture');
  assert.equal(model.available, true);
  assert.deepEqual(model.load, { level: 'unknown', source: null, at: null, expiresAt: null });
});

test('противоречие сбрасывает прошлую загрузку только у затронутого ID, смена регистра её не переносит', async () => {
  const fixture = { launcher: 'mock', modelsDiscovery: { prompt: '/models' } };
  const catalog = createModelCatalog({ config: { agents: { fixture } }, store: { db: { agentMeta: {} }, save() {} } });
  const models = ['First', 'Second', 'Third', 'Fourth'].map(id => ({ id }));
  const update = async metrics => {
    catalog.useAcp(async () => ({ current: 'First', models, metrics }));
    await catalog.discover('fixture');
  };
  await update(models.map(({ id }) => ({ id, status: 'GREEN' })));
  const previous = catalog.merged('fixture')[2].load;
  await update([{ id: 'First', status: 'GREEN' }, { id: 'First', status: 'RED' },
    { id: 'Second', status: null }, { id: 'Fourth', status: 'YELLOW' }]);
  const list = catalog.merged('fixture');
  assert.deepEqual(list.map(m => m.load.level), ['unknown', 'unknown', 'low', 'elevated']);
  assert.deepEqual(list[2].load, previous);
  assert.ok(list.every(m => m.available));
  catalog.observe('fixture', 'new')({ currentModelId: 'third', availableModels: [{ modelId: 'third' }] });
  assert.equal(catalog.merged('fixture').find(m => m.id === 'third').load.level, 'unknown');
});
