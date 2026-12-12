import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessions } from '../server/sessions.js';
import { createExecutionAdmission } from '../server/execution-admission.js';
import { createModelCatalog } from '../server/models.js';
import { registerSessionRoutes } from '../server/session-routes.js';
import { tmpDir, rmrf } from './helpers.js';

test('one model snapshot per agent, refreshed on the next state request', async t => {
  const dataDir = tmpDir();
  const agents = { a: { launcher: 'mock' }, b: { launcher: 'mock' } };
  const db = { sessions: [], tasks: [], agentMeta: {} };
  let merges = 0, defaults = 0, limit = 100;
  const catalog = {
    running(agent) { defaults++; return agent; },
    merged(agent) { merges++; return [{ id: agent, available: true, contextWindow: { limit, precision: 'exact' } }]; },
  };
  const sessions = createSessions({ config: { agents }, store: { db, dataDir, save() {} }, catalog, bus: { send() {} } });
  t.after(async () => { await sessions.close(); rmrf(dataDir); });
  for (let i = 0; i < 100; i++) db.sessions.push({ id: String(i), agent: i % 2 ? 'a' : 'b', kind: 'chat', queue: [] });
  const first = sessions.views();
  assert.deepEqual([merges, defaults], [2, 2]);
  assert.deepEqual(first, db.sessions.map(sessions.view));
  limit = 200;
  assert.equal(sessions.views()[0].contextLimit, 200);
  assert.equal(first[0].contextLimit, 100);
});

test('blocked requests share capacity reads only until a worker starts', async () => {
  let scans = 0;
  const active = ['other'];
  const gate = createExecutionAdmission({ config: { orchestration: { maxActiveWorkers: 1, maxWorkersPerTask: 1 } },
    running() { scans++; return active; }, taskKey: s => s.id, memoryPressure: () => false });
  for (let i = 0; i < 100; i++) gate.start({ id: String(i) }, () => active.push(String(i)), () => true);
  await Promise.resolve();
  assert.equal(scans, 2);
  active.pop();
  gate.wake();
  await Promise.resolve();
  assert.deepEqual(active, ['0']);
  assert.equal(scans, 4);
});

test('catalogue preserves first spelling and ambiguous suffixes', () => {
  const models = ['Alpha-32k', 'ALPHA-32K', 'Alpha-64k'].map(id => ({ id }));
  const catalog = createModelCatalog({ config: { agents: { mock: { models: [{ id: 'alpha' }, { id: 'alpha-32k' }] } } },
    store: { db: { agentMeta: { mock: { catalog: { at: Date.now(), models } } } } } });
  assert.deepEqual(catalog.merged('mock').map(m => [m.id, m.available]),
    [['alpha', false], ['Alpha-32k', true], ['Alpha-64k', true]]);
});

test('tool output uses the transcript index and preserves missing ID errors', () => {
  let read;
  const messages = [{ get id() { throw Error('unexpected scan'); } }, { id: 'last', tool: { output: 'ok' } }];
  const sessions = { messages: () => messages, messageIndex: (_, id) => id === 'last' ? 1 : -1 };
  registerSessionRoutes({ intake: {}, sessions, route(method, url, fn) {
    if (method === 'GET' && url.endsWith('/:mid/output')) read = mid => fn({ params: { id: 's', mid } });
  } });
  assert.deepEqual(read('last'), { output: 'ok' });
  assert.throws(() => read('gone'), { status: 404 });
});
