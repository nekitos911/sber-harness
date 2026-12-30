import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function fixture(t, unborn = false) {
  const dir = tmpDir('discard-');
  const root = path.join(dir, 'проверка');
  if (unborn) {
    fs.mkdirSync(root);
    gitIn(root, 'init', '-q');
  } else makeRepo(root);
  const h = await startTestServer({ integrations: { pr: { enabled: false } } });
  t.after(async () => { await h.close(); rmrf(dir); });
  const discard = (paths, cwd = root, snapshot) => h.api('POST', '/api/git/discard', { cwd, paths, confirm: true, snapshot });
  const preview = paths => h.api('POST', '/api/git/discard-preview', { cwd: root, paths });
  const write = (file, text) => fs.writeFileSync(path.join(root, file), text);
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');
  const git = (...args) => gitIn(root, ...args);
  return { root, git, write, read, discard, preview };
}

test('discard before the first commit handles intent-to-add alongside indexed files', async t => {
  const { root, git, write, read, discard, preview } = await fixture(t, true);
  write('added', 'added');
  write('intent', 'intent');
  write('other', 'staged');
  git('add', 'added', 'other');
  git('add', '-N', 'intent');
  write('other', 'pending');
  const paths = ['added', 'intent'];
  const { snapshot, files } = (await preview(paths)).body;
  assert.equal((await discard(paths, root, snapshot)).status, 200);
  assert.deepEqual(files.map(f => f.status), ['A', 'A']);
  assert.equal(git('ls-files'), 'other');
  assert.equal(git('show', ':other'), 'staged');
  assert.equal(read('other'), 'pending');
  for (const p of paths) assert.throws(() => read(p), { code: 'ENOENT' });
});

test('discard treats brackets literally for tracked and newly staged paths', async t => {
  const { git, write, read, discard } = await fixture(t);
  write('[a].txt', 'old');
  write('a.txt', 'old');
  git('add', '-A');
  git('commit', '-qm', 'literal');
  write('a.txt', 'other staged');
  write('b.txt', 'other added');
  write('[b].txt', 'added');
  git('add', '-A');
  write('a.txt', 'other pending');
  write('[a].txt', 'discard');
  const result = await discard(['[a].txt', '[b].txt']);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(read('a.txt'), 'other pending');
  assert.equal(git('show', ':a.txt'), 'other staged');
  assert.equal(git('show', ':b.txt'), 'other added');
  assert.equal(read('[a].txt'), 'old');
  assert.throws(() => read('[b].txt'), { code: 'ENOENT' });
});

test('discard from a subdirectory cannot target a different file under the same name', async t => {
  const { root, git, write, read, discard } = await fixture(t);
  const cwd = path.join(root, 'nested');
  fs.mkdirSync(cwd);
  write('nested/README.md', 'other');
  git('add', '-A');
  git('commit', '-qm', 'nested');
  write('README.md', 'top');
  write('nested/README.md', 'pending');
  const result = await discard(['README.md'], cwd);
  assert.equal(result.status, 409);
  assert.equal(read('nested/README.md'), 'pending');
  assert.equal(read('README.md'), 'top');
});

test('discard never silently drops one side of a staged rename or a replacement at a deleted path', async t => {
  const { root, git, write, read, discard } = await fixture(t);
  const file = 'новое имя.md';
  git('mv', 'README.md', file);
  write(file, 'changed after rename');
  const before = git('ls-files', '-s');
  assert.equal((await discard([file])).status, 409);
  assert.equal(git('ls-files', '-s'), before);
  assert.equal(read(file), 'changed after rename');
  git('restore', '--staged', '--', file);
  write('README.md', 'untracked replacement');
  write('extra', 'preserve batch');
  assert.equal((await discard(['extra', 'README.md'])).status, 409);
  assert.equal(read('extra'), 'preserve batch');
  assert.equal(read('README.md'), 'untracked replacement');
  assert.equal(fs.existsSync(path.join(root, file)), true);
});

test('discard refuses to overwrite an untracked directory replacing a tracked file', async t => {
  const { root, write, read, discard } = await fixture(t);
  fs.unlinkSync(path.join(root, 'README.md'));
  fs.mkdirSync(path.join(root, 'README.md'));
  write('README.md/unselected', 'other');
  const result = await discard(['README.md']);
  assert.equal(read('README.md/unselected'), 'other');
  assert.equal(result.status, 409);
});

test('discard never removes a staged descendant when restoring its old parent file', async t => {
  const { root, git, write, discard } = await fixture(t);
  git('rm', '-q', 'README.md');
  fs.mkdirSync(path.join(root, 'README.md'));
  write('README.md/child', 'index only');
  git('add', 'README.md/child');
  fs.unlinkSync(path.join(root, 'README.md/child'));
  fs.rmdirSync(path.join(root, 'README.md'));
  const before = git('ls-files', '-s');
  const result = await discard(['README.md']);
  assert.equal(git('ls-files', '-s'), before);
  assert.equal(result.status, 409);
});

test('discard refuses to replace an unselected file above a deleted path', async t => {
  const { root, git, write, read, discard } = await fixture(t);
  fs.mkdirSync(path.join(root, 'каталог'));
  write('каталог/file', 'base');
  git('add', '-A');
  git('commit', '-qm', 'child');
  fs.unlinkSync(path.join(root, 'каталог/file'));
  fs.rmdirSync(path.join(root, 'каталог'));
  write('каталог', 'unselected');
  const result = await discard(['каталог/file']);
  assert.equal(read('каталог'), 'unselected');
  assert.equal(result.status, 409);
});

test('discard revalidates the entire selection before touching the first file, including same-status edits', async t => {
  const { root, git, write, read, discard, preview } = await fixture(t);
  const paths = ['новый', 'README.md'];
  write('новый', 'first');
  write('README.md', 'stage A');
  git('add', 'README.md');
  write('README.md', 'pending');
  const result = await preview(paths);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.files.map(f => [f.path, f.x, f.y]), [['новый', '?', '?'], ['README.md', 'M', 'M']]);
  write('README.md', 'stage B');
  git('add', 'README.md');
  write('README.md', 'pending');
  assert.equal((await discard(paths, root, result.body.snapshot)).status, 409);
  assert.equal(git('show', ':README.md'), 'stage B');
  const next = await preview(paths);
  write('README.md', 'changed');
  assert.equal((await discard(paths, root, next.body.snapshot)).status, 409);
  assert.equal(read('новый'), 'first');
  assert.equal(read('README.md'), 'changed');
  const final = await preview(paths);
  assert.equal((await discard(['новый'], root, final.body.snapshot)).status, 409);
  write('other', 'preserve');
  assert.equal((await discard(paths, root, final.body.snapshot)).status, 200);
  assert.equal(read('other'), 'preserve');
  assert.equal(read('README.md'), 'line 1\nline 2\nline 3\n');
  assert.throws(() => read('новый'), { code: 'ENOENT' });
  assert.equal((await discard(paths, root, final.body.snapshot)).status, 409);
});

test('discard checks index entries after a slow status read, before removing any file', async t => {
  const { root, git, write, read, discard, preview } = await fixture(t);
  const filter = path.join(root, '.git', 'wait.cjs');
  const arm = path.join(root, '.git', 'arm');
  fs.writeFileSync(filter, `
    const fs = require('node:fs'), path = require('node:path');
    const bytes = fs.readFileSync(0);
    const until = Date.now() + 15000;
    if (fs.existsSync(path.join(__dirname, 'arm'))) {
      fs.writeFileSync(path.join(__dirname, 'ready'), '');
      while (fs.existsSync(path.join(__dirname, 'arm')) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    process.stdout.write(bytes);
  `);
  git('config', 'filter.wait.clean', '"' + process.execPath.replaceAll('\\', '/') + '" "' + filter.replaceAll('\\', '/') + '"');
  write('.gitattributes', 'README.md filter=wait\n');
  write('README.md', 'stage A');
  git('add', 'README.md');
  write('README.md', 'pending');
  write('other', 'stage B');
  const oid = git('hash-object', '-w', 'other');
  const paths = ['other', 'README.md'];
  const { snapshot } = (await preview(paths)).body;
  fs.writeFileSync(arm, '');
  const request = discard(paths, root, snapshot);
  try {
    await waitFor(() => fs.existsSync(path.join(root, '.git', 'ready')));
    git('update-index', '--cacheinfo', '100644,' + oid + ',README.md');
  } finally { fs.unlinkSync(arm); }
  assert.equal((await request).status, 409);
  assert.equal(git('show', ':README.md'), 'stage B');
  assert.equal(read('README.md'), 'pending');
  assert.equal(read('other'), 'stage B');
});
