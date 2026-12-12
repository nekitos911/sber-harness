import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT, loadConfig } from '../server/config.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { rmrf, tmpDir, waitFor } from './helpers.js';

test('ACP max_tokens while waiting to resume preserves the next turn across slot and memory waits', async t => {
  const MiB = 1024 ** 2;
  let free = 900;
  t.mock.method(process, 'constrainedMemory', () => 2048 * MiB);
  t.mock.method(process, 'availableMemory', () => free * MiB);
  const dataDir = tmpDir();
  const configFile = path.join(dataDir, 'harness.config.json');
  fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
  const config = loadConfig({ dataDir, configFile, overrides: {
    orchestration: { maxActiveWorkers: 1 },
    agents: { pooled: { launcher: 'mock', transport: 'acp', acpMaxLoaded: 1, spawnGapMs: 0,
      approvalMode: 'default', command: [process.execPath, path.join(CODE_ROOT, 'scripts/mock-acp-agent.js')],
      env: { MOCK_AGENT_STATE_DIR: dataDir } } },
  } });
  const store = createStore(dataDir);
  const sessions = createSessions({ config, store, bus: { send() {} }, getUrl: () => '', issueAgentToken: () => '' });
  const slot = Promise.withResolvers();
  t.after(async () => { slot.resolve(); await sessions.close(); store.close(); rmrf(dataDir); });
  const s = await sessions.create({ agent: 'pooled', role: 'worker', prompt: '#permread #maxtokens' });
  const permissionId = await waitFor(() => store.messages(s.id).find(m => m.kind === 'permission')?.permission.id);
  sessions.deliver(s.id, { text: 'next', deliveryMode: 'queue' });

  // The provider finishes while another operation still owns the worker's released slot.
  const resume = sessions.withWorkerWait(s.id, async () => {});
  const check = sessions.integrationExecution(s, 'check', () => true, () => slot.promise);
  await waitFor(() => sessions.executionQueued(s.id) && sessions.activeChecks());
  sessions.permission(s.id, { permissionId, optionId: 'reject' });
  await resume;
  assert.equal(s.turnCount, 1);
  assert.equal(sessions.executionStats().waitReasons[s.id], 'slot');
  free = 0;
  slot.resolve();
  await check;
  assert.equal(sessions.executionStats().waitReasons[s.id], 'memory');
  assert.equal(sessions.executionStats().usedSlots, 0);
  assert.equal(s.turnCount, 1);
  free = 310;
  await waitFor(() => s.turnCount === 2 && s.status === 'idle');
  assert.equal(s.queue.length, 0);
  assert.equal(store.messages(s.id).filter(m => m.kind === 'user' && m.text === 'next').length, 1);
});
