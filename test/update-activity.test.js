import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createOrchestration } from '../server/orchestration.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { createWorktreeRetention } from '../server/worktree-retention.js';
import { rmrf, tmpDir, waitFor } from './helpers.js';

function fixture(t) {
  const cwd = tmpDir('update-activity-');
  const store = createStore(path.join(cwd, 'data'));
  const config = {
    root: cwd,
    defaultAgent: 'mock',
    agents: { mock: {
      launcher: 'mock', transport: 'acp', userHooks: false,
      command: [process.execPath, fileURLToPath(new URL('../scripts/mock-acp-agent.js', import.meta.url))],
    } },
    git: {}, orchestration: {},
  };
  const bus = { send() {} };
  const sessions = createSessions({ store, config, bus, getUrl: () => '', issueAgentToken: () => 'fixture' });
  const orch = createOrchestration({ config, store, sessions, bus, tasks: { find() {} } });
  t.after(async () => { orch.closeWaits(); await sessions.close(); store.close(); rmrf(cwd); });
  return { cwd, store, sessions, orch };
}

test('store reports pending writes without flushing, and a closed store cannot certify persistence', t => {
  const { store } = fixture(t);
  store.commitDb();
  assert.equal(store.hasPendingWrites(), false);
  store.save();
  assert.equal(store.hasPendingWrites(), true);
  assert.equal(store.hasPendingWrites(), true);
  store.flush();
  assert.equal(store.hasPendingWrites(), false);
  store.close();
  assert.equal(store.hasPendingWrites(), true);
});

test('session activity follows a synthetic ACP turn but allows warm idle and archived chats', async t => {
  const { cwd, store, sessions, orch } = fixture(t);
  const chat = await sessions.create({ cwd, branch: 'fixture' });
  assert.equal(sessions.hasUpdateActivity(), false);
  sessions.deliver(chat.id, { text: 'Reply to this synthetic prompt' });
  assert.equal(sessions.hasUpdateActivity(), true);
  await waitFor(() => chat.warm && chat.finishedAt && !sessions.isRunning(chat.id));
  assert.equal(sessions.hasUpdateActivity(), false);
  sessions.archive(chat.id);
  (store.db.deliveryBySession ??= {})[chat.id] = { old: { state: 'unknown_delivery' } };
  assert.equal(sessions.hasUpdateActivity(), false);
  assert.equal(orch.hasUpdateActivity(), false);
});

test('a queued and running background check blocks update and clears on rejection', async t => {
  const { sessions } = fixture(t);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const pending = sessions.integrationExecution({ id: 'check-owner' }, 'check', () => true, () => {
    started.resolve();
    return gate.promise;
  });
  assert.equal(sessions.hasUpdateActivity(), true);
  await started.promise;
  assert.equal(sessions.hasUpdateActivity(), true);
  gate.reject(new Error('synthetic failure'));
  await assert.rejects(pending, /synthetic failure/);
  assert.equal(sessions.hasUpdateActivity(), false);
});

test('plan recovery is visible without treating old plans as active', async t => {
  const { store, orch } = fixture(t);
  store.db.orchestrationPlans.old = { id: 'old', owner: 'retired-chat', settledAt: 1, nodes: [{ state: 'accepted' }] };
  assert.equal(orch.hasUpdateActivity(), false);
  const recovery = orch.resumePlans();
  assert.equal(orch.hasUpdateActivity(), true);
  await recovery;
  assert.equal(orch.hasUpdateActivity(), false);
});

test('a failed orchestration recovery releases the update probe', async t => {
  const { store, orch } = fixture(t);
  t.mock.method(store, 'commitDb', () => { throw new Error('synthetic write failure'); });
  const recovery = orch.resumePlans();
  assert.equal(orch.hasUpdateActivity(), true);
  await assert.rejects(recovery, /synthetic write failure/);
  assert.equal(orch.hasUpdateActivity(), false);
});

test('automatic worktree retention blocks update through the deletion attempt and clears on failure', async t => {
  const { store, sessions } = fixture(t);
  const deletion = Promise.withResolvers();
  store.db.worktreeRetention = { nextRunAt: 0, rules: {
    enabled: true, merged: true, unchanged: false, inactive: true, days: 5, includeAgentTrees: true,
  } };
  const retention = createWorktreeRetention({ store, cleanup: { cleanDue: () => deletion.promise } });
  sessions.hooks.worktreeRetentionBusy = () => retention.view().running;
  assert.equal(sessions.hasUpdateActivity(), false);
  const run = retention.runDue();
  assert.equal(sessions.hasUpdateActivity(), true);
  deletion.reject(new Error('synthetic deletion failure'));
  await run;
  assert.equal(sessions.hasUpdateActivity(), false);
});

test('removing an archived chat reports activity until its run folder deletion settles', async t => {
  const { cwd, store, sessions } = fixture(t);
  const chat = await sessions.create({ cwd, branch: 'fixture' });
  const runs = path.join(store.dataDir, 'runs');
  const dir = path.join(runs, chat.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'fixture.log'), 'fixture');
  sessions.archive(chat.id);
  assert.equal(sessions.hasUpdateActivity(), false);
  sessions.remove(chat.id);
  assert.equal(sessions.hasUpdateActivity(), true);
  await waitFor(() => !sessions.hasUpdateActivity());
  assert.equal(fs.readdirSync(runs).some(name => name.startsWith(chat.id)), false);
});
