import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fuzzyScore, searchFiles } from '../server/fs.js';

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-mentions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function listing(t, paths) {
  const mock = t.mock.method(childProcess, 'execFile', (command, args, { cwd }, done) => {
    assert.equal(command, 'git');
    assert.deepEqual(args, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
    done(null, paths(cwd).join('\0') + '\0', '');
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test('mention results match the full stable sort for empty, Cyrillic, mixed-case and spaced queries', async t => {
  const root = temp(t);
  const names = ['SessionList.tsx', 'src/сессии.ts', 'Мой Файл.md', 'Счёт.js', 'src/my-file.ts'];
  const paths = ['Å.md', 'Å.md', ...Array.from({ length: 1500 }, (_, i) =>
    (1500 - i).toString(36) + '/' + names[i % names.length])];
  listing(t, () => [...paths, paths[0]]);
  assert.equal(fuzzyScore('ABC', 'a b c'), 45.97);
  assert.equal(fuzzyScore('src/Проект/Мой Файл.ts', 'МФ'), 17.78);
  assert.equal(fuzzyScore('abc/X.md', 'acx'), 8.92);
  assert.equal(fuzzyScore('abc', 'ca'), null);
  for (const q of ['', ' \t ', 's', 'SeS', 'СЁ', 'с е с', 'МФ', 'мой ф', 'src/м', 'my-F', 'Å', 'xyz123']) {
    const expected = q.trim() ? paths.map(p => ({ path: p, score: fuzzyScore(p, q) }))
      .filter(hit => hit.score !== null)
      .sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
      : paths.slice().sort().map(p => ({ path: p, score: 0 }));
    for (const [limit, count] of [['1', 1], [2.7, 2], [0, 30], [-1, 1], [20, 20], [1000, 100]]) {
      assert.deepEqual(await searchFiles(root, q, limit), expected.slice(0, count), JSON.stringify({ q, limit }));
    }
  }
});

test('mention lookups share a listing, refresh after 10s and evict the oldest of 16 workspaces', async t => {
  const root = temp(t);
  const dirs = Array.from({ length: 17 }, (_, i) => path.join(root, String(i)));
  for (const dir of dirs) fs.mkdirSync(dir);
  let now = Date.now(), reads = 0;
  t.mock.method(Date, 'now', () => now);
  listing(t, cwd => [path.basename(cwd) + '/File' + ++reads + '.js']);
  const [empty, typed] = await Promise.all([searchFiles(dirs[0]), searchFiles(dirs[0], 'file1')]);
  assert.equal(reads, 1);
  assert.equal(typed[0].path, '0/File1.js');
  empty[0].path = 'mutated';
  now += 9999;
  assert.deepEqual(await searchFiles(dirs[0]), [{ path: '0/File1.js', score: 0 }]);
  now++;
  assert.deepEqual(await searchFiles(dirs[0], 'file1'), []);
  assert.equal((await searchFiles(dirs[0]))[0].path, '0/File2.js');
  for (const dir of dirs.slice(1, 16)) await searchFiles(dir, 'file');
  assert.equal((await searchFiles(dirs[0], 'file2'))[0].path, '0/File2.js');
  assert.equal(reads, 17);
  await searchFiles(dirs[16]);
  await searchFiles(dirs[0]);
  assert.equal(reads, 19);
});

test('plain folders keep the walk exclusions, skip directory links and revalidate a cached root', async t => {
  const parent = temp(t);
  const root = path.join(parent, 'без Git');
  for (const dir of ['docs', 'src/node_modules', '.git', '../outside']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'Мой Файл.md'), 'not indexed');
  }
  fs.symlinkSync(path.join(parent, 'outside'), path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await searchFiles(root), [{ path: 'docs/Мой Файл.md', score: 0 }]);
  assert.deepEqual((await searchFiles(root, 'м ф')).map(row => row.path), ['docs/Мой Файл.md']);
  assert.deepEqual(await searchFiles(root, 'not indexed'), []);
  fs.renameSync(root, path.join(parent, 'moved'));
  await assert.rejects(searchFiles(root), { status: 400 });
});
