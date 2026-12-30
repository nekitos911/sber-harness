import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createModelCatalog } from '../server/models.js';
import { createSessionContext } from '../server/session-context.js';

test('ACP CLI nominal is display-only, profile scoped, and never replaces an exact measurement', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { models } = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode.acp-models-26.11.141.live.json', import.meta.url), 'utf8'));
  const agent = 'fixture';
  const config = { agents: { fixture: { launcher: 'mock', contextCommand: '/context', modelsDiscovery: { maxAgeHours: 1 } } } };
  const store = { db: { agentMeta: {} }, save() {} };
  const catalog = createModelCatalog({ config, store });
  const context = createSessionContext({ config, store, catalog, followupScope: () => 'test' });
  const cliModel = models.currentModelId;
  const profile = catalog.windowProfile(agent);
  const chat = { id: 'test', agent, cliModel, context: { model: cliModel, profile, tokens: 255000, stepMeasured: true } };
  const view = () => context.contextView(chat);
  assert.equal(catalog.observe(agent, 'new')(models), true);
  assert.equal(view().contextWindow.nominal, 262144);
  assert.equal(view().contextLimit, null);
  assert.equal(view().contextGauge.limit, null);
  assert.deepEqual(context.compactionContext(chat, true), { limit: null, nativeAuto: false, checkpoint: false, high: false });
  now += 3600000;
  assert.equal(view().contextWindow.stale, true);
  assert.equal(catalog.observe(agent, 'load')(models), true);
  assert.equal(view().contextWindow.stale, false);
  context.captureNativeContext(chat, {
    turn: 2, lastItems: [{ from: 'user', text: '/context' }],
    cur: { assistant: { text: 'Model: GigaCode  Context window: 262.1k tokens' } },
  }, { sawResult: true });
  assert.equal(context.contextReport(chat).source, 'cli-session');
  assert.equal(context.contextReport(chat).nominal, 262144);
  assert.equal(context.contextReport(chat).nominalPrecision, 'exact');
  assert.equal(view().contextWindow.nominal, 262144);
  assert.equal(catalog.rememberWindow(agent, cliModel, { limit: 260000, precision: 'exact' }, profile), true);
  assert.equal(catalog.observe(agent, 'new')(models), true);
  assert.equal(view().contextWindow.source, 'context-command');
  assert.equal(view().contextLimit, 260000);
  assert.equal(context.compactionContext(chat, true).high, true);
  config.agents.fixture.env = { PROFILE: 'second' };
  assert.equal(view().contextWindow, null);
});

test('a manual /context -d report belongs to this GigaCode chat and preserves free space reported by the CLI', () => {
  const { models } = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode.acp-models-26.11.141.live.json', import.meta.url), 'utf8'));
  const text = fs.readFileSync(new URL('./fixtures/gigacode-context-acp-26.11.141.live.txt', import.meta.url), 'utf8');
  const config = { agents: { fixture: { launcher: 'gigacode', command: 'not-run', transport: 'acp' } } };
  const store = { db: { agentMeta: {} }, save() {} };
  const catalog = createModelCatalog({ config, store });
  const context = createSessionContext({ config, store, catalog, followupScope: () => 'test' });
  const chat = { id: 'chat', agent: 'fixture', launcherId: 'gigacode', cliModel: models.currentModelId, turnCount: 2, status: 'idle' };
  assert.equal(catalog.observe(chat.agent, 'new')(models), true);
  const observe = input => context.captureNativeContext(chat, {
    turn: chat.turnCount, lastItems: [{ from: 'user', text: input }], cur: { assistant: { text } },
  }, { sawResult: true });
  observe('/context -d extra');
  assert.equal(context.contextReport(chat, true).items.length, 0);
  observe('/context -d');
  const report = context.contextReport(chat, true);
  assert.equal(report.source, 'cli-session');
  assert.equal(report.detail, true);
  assert.equal(report.scope, 'active');
  assert.equal(report.nominal, 262144);
  assert.equal(report.effective, 242144);
  assert.equal(report.reserve, 20000);
  assert.equal(report.free, 205700);
  assert.equal(report.freeApproximate, true);
  assert.equal(report.gauge.rounded, true);
  assert.equal(report.gauge.remaining, 225044);
  assert.equal(report.items.find(item => item.label === 'Skills').tokens, 2000);
  assert.equal(context.contextReport({ ...chat, id: 'other' }, true).items.length, 0);
});

test('a confirmed window survives an unambiguous catalogue spelling change on the first ACP turn', () => {
  const agent = 'fixture';
  const bare = 'Sample-7';
  const labelled = 'Sample-7-32k';
  const alternate = 'Sample-7-64k';
  const config = { agents: { fixture: { launcher: 'mock', contextCommand: '/context' } } };
  const open = (db = { agentMeta: {} }) => {
    const store = { db, save() {} };
    const catalog = createModelCatalog({ config, store });
    const context = createSessionContext({ config, store, catalog, followupScope: () => 'fixture' });
    const observe = (...ids) => assert.equal(catalog.observe(agent, 'new')({
      currentModelId: ids[0], availableModels: ids.map(modelId => ({ modelId })),
    }), true);
    const firstTurn = cliModel => ({
      id: 'new', agent, cliModel, status: 'running', turnCount: 1,
      context: { model: cliModel, profile: catalog.windowProfile(agent), tokens: 12000, turn: 1 },
    });
    return { catalog, context, observe, firstTurn };
  };
  const db = { agentMeta: {} };
  const prior = open(db);
  prior.observe(bare);
  const failure = fs.readFileSync(new URL('./fixtures/gigacode.compression-failed.txt', import.meta.url), 'utf8');
  prior.context.captureNativeContext({ id: 'old', agent, cliModel: bare }, {
    turn: 1, lastItems: [{ from: 'user', text: '/context' }], cur: { assistant: { text: failure } },
  }, { error: failure, compressionFailure: true });
  const unknown = prior.context.contextView(prior.firstTurn(bare));
  assert.equal(unknown.contextWindow, null);
  assert.equal(unknown.contextGauge.used, 12000);
  assert.equal(unknown.contextGauge.limit, null);

  const message = 'Model: Sample-7\nContext window: 32768\nEffective window: 31500\nAuto threshold: 24000\nHard limit: 31000';
  const turn = { turn: 2, lastItems: [{ from: 'user', text: '/context' }], cur: { assistant: { text: message } } };
  prior.context.captureNativeContext({ id: 'old', agent, cliModel: bare, turnCount: 2 }, turn, { sawResult: true });

  const current = open(JSON.parse(JSON.stringify(db)));
  current.observe(labelled);
  const chat = current.firstTurn(bare);
  const view = current.context.contextView(chat);
  assert.equal(view.contextWindow.model, labelled);
  assert.equal(view.contextWindow.source, 'context-command');
  assert.equal(view.contextWindow.limit, 32768);
  assert.equal(view.contextWindow.effective, 31500);
  assert.equal(view.contextWindow.thresholds.hard, 31000);
  assert.equal(view.contextGauge.used, 12000);
  assert.equal(view.contextGauge.limit, 24000);
  assert.equal(view.contextGauge.basis, 'auto');
  assert.deepEqual(current.context.contextReport(chat).gauge, view.contextGauge);

  current.observe(labelled, alternate);
  const variant = current.context.contextView(current.firstTurn(alternate));
  assert.equal(variant.contextWindow.source, 'catalogue-label');
  assert.equal(variant.contextGauge.limit, null);
  assert.equal(current.catalog.merged(agent).find(model => model.id === labelled).contextWindow.source, 'catalogue-label');

  current.observe(labelled);
  config.agents.fixture.env = { SYNTHETIC_PROFILE: 'second' };
  const changed = current.context.contextView(current.firstTurn(bare));
  assert.equal(changed.contextWindow.source, 'catalogue-label');
  assert.equal(changed.contextGauge.limit, null);
});

function measuredChat() {
  const agent = 'fixture';
  const cliModel = 'Sample-7';
  const config = { agents: { fixture: { launcher: 'mock', contextCommand: '/context' } } };
  const chat = { id: 's', agent, cliModel, turnCount: 1, status: 'idle' };
  const store = { db: { agentMeta: {}, sessions: [chat] }, save() {} };
  const catalog = createModelCatalog({ config, store });
  const context = createSessionContext({ config, store, catalog, followupScope: () => 'fixture' });
  const profile = catalog.windowProfile(agent);
  const step = tokens => {
    chat.context = { model: cliModel, profile, tokens, at: Date.now(), turn: 1, stepMeasured: true };
  };
  const window = () => catalog.rememberWindow(agent, cliModel, { limit: 100000, precision: 'exact' }, profile);
  return { chat, context, step, window };
}

test('после перевода часов назад замер будущего окна, разбивки или шага не управляет сжатием', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { chat, context, step, window } = measuredChat();
  context.prepareMeasurement(chat, true, '/context').accept('Model: Sample-7\nContext window: 100000\nEffective window: 90000\nUsed: 19000');
  assert.equal(context.contextReport(chat, true).gauge.used, 19000);
  now -= 2000;
  const report = context.contextReport(chat, true);
  assert.equal(report.stale, true);
  assert.equal(report.gauge.used, null);
  step(90000);
  assert.equal(context.contextView(chat).contextWindow.stale, true);
  assert.equal(context.compactionContext(chat, true).high, false);
  window();
  assert.equal(context.compactionContext(chat, true).high, true);
  now += 1000;
  step(90000);
  now -= 1000;
  assert.equal(context.contextView(chat).contextMatchesWindow, false);
  assert.equal(context.compactionContext(chat, true).high, false);
});

test('новое номинальное окно не делает будущую политику сжатия актуальной', t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { chat, context, step, window } = measuredChat();
  const text = 'Model: Sample-7\nContext window: 100000\nEffective window: 50000\nAuto-compaction: off';
  context.captureNativeContext(chat, {
    turn: 1, lastItems: [{ from: 'user', text: '/context' }], cur: { assistant: { text } },
  }, { sawResult: true });
  now -= 2000;
  window();
  step(60000);
  const view = context.contextView(chat);
  assert.equal(view.contextLimit, 100000);
  assert.equal(view.contextGauge.limit, null);
  assert.equal(context.compactionContext(chat, true).high, false);
  now += 2000;
  assert.equal(context.compactionContext(chat, true).high, true);
});

test('нечисловой или неполный счётчик шага не разрешает сжатие', () => {
  const { chat, context, step, window } = measuredChat();
  window();
  for (const tokens of ['90000', -1, 90000.5, Number.MAX_SAFE_INTEGER + 1, null]) {
    step(tokens);
    assert.equal(context.contextView(chat).contextMatchesWindow, false);
    assert.equal(context.compactionContext(chat, true).high, false);
  }
});

test('порог помощника виден в кольце и защищает от двойного сжатия, но не запускает раннее сохранение', () => {
  const { chat, context, step, window } = measuredChat();
  window();
  step(60000);
  const text = 'Model: Sample-7\nContext window: 100000\nEffective window: 90000\nAuto threshold: 75000';
  context.prepareMeasurement(chat, true, '/context').accept(text);
  assert.equal(context.contextView(chat).contextGauge.limit, 75000);
  assert.equal(context.compactionContext(chat, true).checkpoint, false);
  step(90000);
  const guard = context.compactionContext(chat, true);
  assert.equal(guard.high && !guard.nativeAuto, false);
  step(60000);
  context.captureNativeContext(chat, {
    turn: 2, lastItems: [{ from: 'user', text: '/context' }], cur: { assistant: { text } },
  }, { sawResult: true });
  assert.equal(context.compactionContext(chat, true).checkpoint, true);
  assert.equal(context.compactionContext(chat, true).nativeAuto, true);
});
