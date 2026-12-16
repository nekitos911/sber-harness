import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createModelCatalog } from '../server/models.js';
import { createSessionContext } from '../server/session-context.js';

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
