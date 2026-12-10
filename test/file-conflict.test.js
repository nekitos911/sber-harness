import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, tmpDir, rmrf } from './helpers.js';

test('editor saves only against the observed bytes and retains external edits', async (t) => {
  const cwd = tmpDir();
  t.after(() => rmrf(cwd));
  const h = await startTestServer();
  t.after(() => h.close());
  const route = '/api/fs/file';
  const name = 'example.txt';
  const file = path.join(cwd, name);
  const read = () => h.api('GET', route + '?' + new URLSearchParams({ cwd, path: name }));
  const save = (content, version) => h.api('PUT', route, { cwd, path: name, content, version });
  fs.writeFileSync(file, 'original\r\n');
  const original = (await read()).body;
  assert.match(original.version, /^[a-f0-9]{64}$/);

  // Same length and restored mtime: the safety check must depend on bytes.
  const times = fs.statSync(file);
  fs.writeFileSync(file, 'external\r\n');
  fs.utimesSync(file, times.atime, times.mtime);
  const rejected = await save('draft\r\n', original.version);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.fileConflict, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'external\r\n');
  assert.equal((await save('unversioned')).status, 409);

  const observed = (await read()).body;
  fs.writeFileSync(file, 'another external edit\r\n');
  assert.equal((await save('draft\r\n', observed.version)).status, 409);
  const latest = (await read()).body;
  const replies = await Promise.all([save('draft\r\n', latest.version), save('other draft\r\n', latest.version)]);
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
  const winner = replies.find((r) => r.status === 200).body;
  assert.equal((await read()).body.version, winner.version);

  fs.unlinkSync(file);
  assert.equal((await save('stale', winner.version)).status, 409);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await save('copy')).status, 200);
  assert.equal((await save('another copy')).status, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), 'copy');

  const big = ' \t'.repeat(650000);
  assert.equal((await save(big, (await read()).body.version)).status, 200);
  assert.equal((await read()).body.size, big.length);
});
