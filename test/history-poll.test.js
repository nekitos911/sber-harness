import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHistory } from '../server/history.js';
import { createAdopter } from '../server/adopt.js';

test('auto history polls bound body reads and revisit changed entries after wrapping', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-history-poll-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const names = Array.from({ length: 9000 }, (_, i) => String(i).padStart(5, '0') + '.json');
  const removed = new Set();
  const recent = new Set([names[300]]);
  t.mock.method(fs.promises, 'readdir', async () => names.filter(name => !removed.has(name)).reverse());
  const stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async file => file === dir ? stat(file) : ({
    ino: 1, size: 8192, mtimeMs: recent.has(path.basename(file)) ? 2 : 1, ctimeMs: 1,
  }));
  let reads = 0;
  let bytes = 0;
  t.mock.method(fs.promises, 'readFile', async file => {
    const name = path.basename(file);
    const header = JSON.stringify({ sessionId: name, cwd: dir, lastUpdated: recent.has(name) ?
      '2026-01-02T00:00:00.000Z' : '2000-01-01T00:00:00.000Z', messages: [] });
    const data = header.padEnd(8192);
    reads++;
    bytes += Buffer.byteLength(data);
    return data;
  });
  const reader = createHistory({ agents: { mock: { history: { dirs: [dir] } } } });
  const since = Date.parse('2026-01-01T00:00:00.000Z');
  const poll = async () => {
    reads = bytes = 0;
    const records = await Array.fromAsync(reader.pollRecords(since));
    return { ids: records.map(({ rec }) => rec.id), reads, bytes };
  };
  const first = await poll();
  removed.add(names[255]); // The previous boundary can disappear without shifting the next batch.
  recent.add(names[0]); // A changed file behind the cursor is picked up on the next sweep.
  const second = await poll();
  t.diagnostic(JSON.stringify({ first, second }));
  assert.deepEqual(first, { ids: [], reads: 256, bytes: 2097152 });
  assert.deepEqual(second, { ids: [names[300]], reads: 256, bytes: 2097152 });
  for (let i = 2; i < Math.ceil(names.length / 256); i++) assert.ok((await poll()).reads <= 256);
  assert.deepEqual((await poll()).ids, [names[0]]);
  assert.deepEqual((await reader.recent(since)).map(({ rec }) => rec.id), [names[300], names[0]]);
});

test('manual adoption waits for a running poll and uses its complete requested window', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const calls = [];
  const history = {
    async *pollRecords(since) { calls.push(['poll', since]); await promise; },
    async *recentRecords(since) { calls.push(['manual', since]); },
  };
  const adopter = createAdopter({ config: {}, store: { db: { sessions: [] } }, sessions: {}, history });
  const poll = adopter.poll();
  assert.equal(adopter.poll(), poll);
  const manual = adopter.adopt(0);
  assert.equal(calls.length, 1);
  resolve();
  await Promise.all([poll, manual]);
  assert.ok(calls[0][1] > 0);
  assert.deepEqual(calls.map(([mode]) => mode), ['poll', 'manual']);
  assert.equal(calls[1][1], 0);
});
