import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { registerTaskRoutes } from '../server/task-routes.js';
import { registerPrRoutes } from '../server/pr-routes.js';
import { registerFileRoutes } from '../server/file-routes.js';
import { registerHistoryRoutes } from '../server/history-routes.js';
import { createAdopter } from '../server/adopt.js';
import { tmpDir, rmrf } from './helpers.js';

function routes(t) {
  const handlers = new Map();
  const timer = t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }));
  return {
    route: (method, path, handler) => handlers.set(`${method} ${path}`, handler),
    handler: (key) => handlers.get(key),
    tick: () => timer.mock.calls.at(-1).arguments[0](),
    wss: { clients: new Set([{}]) },
  };
}

function temporaryData(t) {
  const dataDir = tmpDir();
  t.after(() => rmrf(dataDir));
  return dataDir;
}

test('tracker activity survives overlapping sync and a rejected tracker write', async (t) => {
  const api = routes(t);
  const listing = Promise.withResolvers();
  const transition = Promise.withResolvers();
  let saveError;
  const config = { dataDir: temporaryData(t), integrations: { tasks: { enabled: true, server: 'fixture', refreshSec: 10,
    format: 'onework-markdown', tools: { find: 'find', transition: 'transition' }, space: 'DEMO', onStartTransition: 'start' } } };
  const calls = [];
  const tracker = registerTaskRoutes({ ...api, config, store: { db: {}, save() { if (saveError) throw saveError; } }, bus: { send() {} },
    tasks: { all: () => [], addLog() {}, key: () => 'DEMO-1' }, orch: { notify() {} },
    mcp: { callTool: (_server, tool) => { calls.push(tool); return tool === 'find' ? listing.promise : transition.promise; } } });
  t.after(tracker.close);
  tracker.scheduleSync();
  assert.equal(tracker.hasUpdateActivity(), false);
  api.tick();
  const sync = api.handler('POST /api/tasks/sync')({ query: {} });
  const write = tracker.trackerOnStart({ id: 'task', externalId: 'DEMO-1' });
  assert.equal(tracker.hasUpdateActivity(), true);
  listing.resolve({ content: [{ type: 'text', text: 'Found 0 issues (has_next: False)' }] });
  await sync;
  assert.equal(tracker.hasUpdateActivity(), true);
  transition.reject(Object.assign(new Error('fixture write refusal'), { mutationOutcome: 'rejected' }));
  await write;
  assert.equal(tracker.hasUpdateActivity(), false);
  assert.deepEqual(calls, ['find', 'transition']);
  saveError = new Error('fixture store refusal');
  await assert.rejects(api.handler('POST /api/tasks/sync')({ query: {} }), saveError);
  assert.equal(tracker.hasUpdateActivity(), false);
  tracker.close();
  api.tick();
  assert.deepEqual(calls, ['find', 'transition', 'find']);
});

test('PR background list stays active through overlapping manual list refresh and close', async (t) => {
  const api = routes(t);
  const background = Promise.withResolvers();
  const manual = Promise.withResolvers();
  const pr = { enabled: true, server: 'fixture-warm', listTool: 'list', refreshSec: 30, me: 'fixture' };
  const calls = [];
  const prs = registerPrRoutes({ ...api, config: { dataDir: temporaryData(t), integrations: { pr } }, db: { workspaces: [], tasks: [] },
    mcp: { callTool: (server) => { calls.push(server); return server === 'fixture-background' ? background.promise : manual.promise; } } });
  t.after(prs.close);
  prs.schedulePrs();
  const list = api.handler('GET /api/prs');
  await list({ query: {} });
  assert.equal(prs.hasUpdateActivity(), false);
  delete pr.me;
  pr.server = 'fixture-background';
  api.tick();
  pr.server = 'fixture-manual';
  const refresh = list({ query: { refresh: '1' } });
  assert.equal(prs.hasUpdateActivity(), true);
  manual.resolve({ content: [{ type: 'text', text: 'login: fixture' }] });
  await refresh;
  assert.equal(prs.hasUpdateActivity(), true);
  prs.close();
  api.tick();
  background.reject(new Error('fixture read failure'));
  await setImmediate();
  assert.deepEqual(calls, ['fixture-background', 'fixture-manual']);
  assert.equal(prs.hasUpdateActivity(), false);
});

test('file checks stay active until writer refusal and observing clients leave idle state clear', async (t) => {
  const api = routes(t);
  const execution = Promise.withResolvers();
  const dataDir = temporaryData(t);
  const db = { sessions: [], workspaces: [{ id: 'fixture', path: dataDir, isGit: true }] };
  const closeFiles = registerFileRoutes({ ...api, config: {}, store: { db, dataDir },
    projectSettings: { configuredCheck: () => 'fixture' },
    sessions: { integrationExecution: () => execution.promise } });
  t.after(closeFiles);
  await api.tick();
  assert.equal(closeFiles.hasUpdateActivity(), false);
  const check = api.handler('POST /api/checks/run')({ body: { workspaceId: 'fixture' } });
  assert.equal(closeFiles.hasUpdateActivity(), true);
  execution.reject(new Error('fixture write refusal'));
  await assert.rejects(check, /fixture write refusal/);
  assert.equal(closeFiles.hasUpdateActivity(), false);
});

test('SDD timer reports only the running scan and skips a new scan after close', async (t) => {
  const api = routes(t);
  const read = Promise.withResolvers();
  const dataDir = temporaryData(t);
  const sdd = path.join(dataDir, '.superpowers', 'sdd');
  const readdir = fs.promises.readdir;
  const scan = t.mock.method(fs.promises, 'readdir', (dir, ...args) =>
    dir === sdd ? read.promise : readdir(dir, ...args));
  const closeFiles = registerFileRoutes({ ...api, config: {},
    store: { dataDir, db: { sessions: [{ id: 'fixture', cwd: dataDir, status: 'running' }] } }, sessions: {} });
  t.after(closeFiles);
  assert.equal(closeFiles.hasUpdateActivity(), false);
  const pass = api.tick();
  assert.equal(closeFiles.hasUpdateActivity(), true);
  closeFiles();
  await api.tick();
  assert.equal(closeFiles.hasUpdateActivity(), true);
  assert.equal(scan.mock.callCount(), 1);
  read.resolve([]);
  await pass;
  assert.equal(closeFiles.hasUpdateActivity(), false);
});

test('history startup work is cleared after completion or close', async (t) => {
  const api = routes(t);
  const options = { ...api, config: { agents: {} }, store: { db: { sessions: [] } }, sessions: {} };
  const closeHistory = registerHistoryRoutes(options);
  t.after(closeHistory);
  assert.equal(closeHistory.hasUpdateActivity(), true);
  await setImmediate();
  assert.equal(closeHistory.hasUpdateActivity(), false);
  const closeBeforeStart = registerHistoryRoutes(options);
  assert.equal(closeBeforeStart.hasUpdateActivity(), true);
  closeBeforeStart();
  assert.equal(closeBeforeStart.hasUpdateActivity(), false);
});

test('history close lets the active poll settle and skips queued adoption', async () => {
  const scan = Promise.withResolvers();
  let manual = 0;
  const adopter = createAdopter({ config: {}, store: { db: { sessions: [] } }, sessions: {}, history: {
    async *pollRecords() { await scan.promise; },
    async *recentRecords() { manual++; },
  } });
  const poll = adopter.poll();
  const adoption = adopter.adopt();
  assert.equal(adopter.hasUpdateActivity(), true);
  adopter.close();
  assert.equal(adopter.hasUpdateActivity(), true);
  scan.reject(new Error('fixture read failure'));
  await assert.rejects(poll, /fixture read failure/);
  await adoption;
  assert.equal(adopter.hasUpdateActivity(), false);
  assert.equal(manual, 0);
});
