import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitIn, makeRepo, startTestServer } from './helpers.js';

async function fixture(t) {
  const h = await startTestServer();
  t.after(() => h.close());
  const get = async (cwd, route, query = {}) => {
    const result = await h.api('GET', '/api/' + route + '?' + new URLSearchParams({ cwd, ...query }));
    assert.equal(result.status, 200, result.body?.error);
    return result.body;
  };
  return { root: h.dataDir, get };
}

test('parallel repository reads preserve Git patch order, line counts and fresh disk changes', async t => {
  const { root, get } = await fixture(t);
  const clean = makeRepo(path.join(root, 'clean'));
  const changed = makeRepo(path.join(root, 'changed'));
  const files = ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt'];
  const contents = ['one\ntwo', '', 'a\r\nb\r\n', 'x\0y', 'a\n'.repeat(50000), 'last'];
  files.forEach((name, i) => fs.writeFileSync(path.join(changed, name), contents[i]));
  const [cleanStatus, cleanDiff, changedStatus, patch] = await Promise.all([
    get(clean, 'git/status'), get(clean, 'git/diff'), get(changed, 'git/status'), get(changed, 'git/diff'),
  ]);
  assert.deepEqual(cleanStatus.totals, { added: 0, removed: 0 });
  assert.equal(cleanDiff.diff, '');
  assert.deepEqual(changedStatus.files.map(f => f.added), [2, 0, 2, null, 50000, 1]);
  assert.equal(changedStatus.totals.added, 50005);
  assert.deepEqual([...patch.diff.matchAll(/^diff --git a\/(\S+) /gm)].map(m => m[1]), files);
  fs.writeFileSync(path.join(changed, files[0]), 'updated\n');
  assert.equal((await get(changed, 'git/status')).totals.added, 50004);
  assert.match((await get(changed, 'git/diff', { path: files[0] })).diff, /^\+updated$/m);
});

test('the first commit still shows both staged and unstaged edits', async t => {
  const { root, get } = await fixture(t);
  const cwd = path.join(root, 'unborn');
  fs.mkdirSync(cwd);
  gitIn(cwd, 'init', '-q', '-b', 'develop');
  const file = path.join(cwd, 'first.txt');
  fs.writeFileSync(file, 'staged\n');
  gitIn(cwd, 'add', '--', 'first.txt');
  fs.appendFileSync(file, 'worktree\n');
  assert.deepEqual((await get(cwd, 'git/status')).totals, { added: 2, removed: 0 });
  const { diff } = await get(cwd, 'git/diff');
  assert.match(diff, /^\+staged$/m);
  assert.match(diff, /^\+worktree$/m);
});

test('conditional file reads skip unchanged text and detect same-size edits with identical mtime', async t => {
  const { root, get } = await fixture(t);
  const file = path.join(root, 'large.txt');
  const read = (ifVersion) => get(root, 'fs/file', { path: 'large.txt', ...(ifVersion && { ifVersion }) });
  const text = 'abcdefghijklmno\n'.repeat(120000);
  fs.writeFileSync(file, text);
  const { version, content } = await read();
  assert.equal(content, text);
  assert.deepEqual(await read(version), { unchanged: true, version });
  const stat = fs.statSync(file);
  fs.writeFileSync(file, 'X' + text.slice(1));
  fs.utimesSync(file, stat.atime, stat.mtime);
  const changed = await read(version);
  assert.notEqual(changed.version, version);
  assert.equal(changed.content, 'X' + text.slice(1));
  assert.deepEqual(await read(), changed);
});
