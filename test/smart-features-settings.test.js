import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTestServer } from './helpers.js';
import { startServer } from '../server/index.js';
import { smartEnabled } from '../server/smart-features.js';

const defaults = { context: true, skills: true, followThrough: true, advice: true };
const isolated = {
  defaultAgent: 'mock', agents: { gigacode: { enabled: false }, mock: { modelsDiscovery: null, userHooks: false } },
  workspaces: { root: null, repos: [] }, mcpServersFrom: null, history: { adopt: false },
  integrations: { tasks: { enabled: false }, pr: { enabled: false } },
};

test('smart feature defaults, partial settings updates and explicit opt-outs survive a restart', async (t) => {
  const h = await startTestServer(isolated);
  t.after(() => h.close());
  const update = (smartFeatures) => h.api('PUT', '/api/settings', { orchestration: { smartFeatures } });
  const get = async () => (await h.api('GET', '/api/settings')).body.orchestration;
  assert.deepEqual((await get()).smartFeatures, defaults);
  for (const key of Object.keys(defaults)) assert.equal(smartEnabled({}, key), true);
  const saved = await update({ context: false, followThrough: false });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.orchestration.smartFeatures, { ...defaults, context: false, followThrough: false });
  assert.equal(smartEnabled(saved.body, 'context'), false);
  await update({ advice: false });
  await h.api('PUT', '/api/settings', { orchestration: { strategy: 'solo' } });
  for (const invalid of [null, [], false, { context: null }, { skills: 'false' }, { advice: 0 }, { context: true, typo: false }]) {
    assert.equal((await update(invalid)).status, 400);
  }
  const expected = { context: false, skills: true, followThrough: false, advice: false };
  assert.deepEqual((await get()).smartFeatures, expected);
  await h.srv.close();
  const next = await startServer({ port: 0, configFile: h.configFile, dataDir: h.dataDir, configOverrides: isolated });
  try {
    const res = await fetch(next.url + '/api/settings', { headers: { 'x-harness-token': next.token } });
    const { orchestration } = await res.json();
    assert.deepEqual(orchestration.smartFeatures, expected);
    assert.equal(orchestration.strategy, 'solo');
  } finally { await next.close(); }
});

test('the legacy plan reminder stays off until the extra turn is explicitly enabled', async (t) => {
  const h = await startTestServer(isolated);
  t.after(() => h.close());
  const set = async (orchestration) => (await h.api('PUT', '/api/settings', { orchestration })).body.orchestration;
  assert.equal((await set({ planCheck: false })).smartFeatures.followThrough, false);
  assert.equal((await set({ smartFeatures: { skills: false } })).planCheck, false);
  const updated = await set({ smartFeatures: { followThrough: true } });
  assert.equal(updated.planCheck, true);
  assert.deepEqual(updated.smartFeatures, { ...defaults, skills: false });
});
