import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { plainChangedPaths, plainFolderEvidence } from '../server/plain-folder-evidence.js';

for (const change of ['rewrite', 'same-size edit', 'addition']) test(`plain snapshot rejects a late ${change} in an already scanned directory`, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plain snapshot ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const ws = { id: 'plain', path: root, isGit: false };
  const dir = path.join(root, 'docs');
  fs.mkdirSync(dir);
  const report = path.join(dir, 'report.txt');
  fs.writeFileSync(report, '1\n2\n3\n4\n5\n6\n7');
  // Make even a same-size edit observable on filesystems with coarse timestamps.
  fs.utimesSync(report, 1000000000, 1000000000);
  fs.utimesSync(dir, 1000000000, 1000000000);
  for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(root, `z${i}.txt`), 'test');
  const full = () => plainFolderEvidence(ws, root, [], { files: true, lines: true });
  const before = await full();
  assert.equal(before.lines['docs/report.txt'], 7);

  // The ninth root entry opens only after the first batch and its subtree have finished.
  const open = fs.promises.open;
  const target = change === 'addition' ? path.join(dir, 'added.txt') : report;
  const hook = t.mock.method(fs.promises, 'open', async (file, ...args) => {
    if (file === path.join(root, 'z8.txt')) fs.writeFileSync(target, change === 'same-size edit' ? '1\n2\n3\n4\n5\n6\n8' : '1');
    return open(file, ...args);
  });
  await assert.rejects(plainFolderEvidence(ws, root), { status: 409 });
  hook.mock.restore();

  const after = await full();
  assert.deepEqual(plainChangedPaths(before, after), ['docs/' + path.basename(target)]);
  assert.equal(after.fingerprint, (await plainFolderEvidence(ws, root)).fingerprint);
});
