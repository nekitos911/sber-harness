import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gitIn, rmrf, startTestServer, tmpDir } from './helpers.js';
import { searchContent } from '../server/fs.js';

function project(t) {
  const cwd = tmpDir();
  t.after(() => rmrf(cwd));
  const write = (file, text) => {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  return { cwd, write };
}

test('content search returns literal line numbers, respects Git ignores and leaves path search alone', async t => {
  const { cwd, write } = project(t);
  gitIn(cwd, 'init', '-q');
  const q = 'Путь.*\\тест';
  write('src/Данные.ts', `Первая\r\n${q} ${q}\r\nПуть 123тест\r\n${q}`);
  write('tracked.txt', q);
  gitIn(cwd, 'add', 'tracked.txt', 'src');
  write('.gitignore', 'tracked.txt\nignored/\n');
  write('ignored/notes.txt', q);
  write('excluded/other.txt', q);
  write('vault.json', q);
  const h = await startTestServer({ git: { excludeFromCommit: ['excluded/'] }, mcpSecretsFile: path.join(cwd, 'vault.json') });
  t.after(() => h.close());
  const search = params => h.api('GET', '/api/fs/search-content?' + new URLSearchParams({ cwd, q, ...params }));
  assert.deepEqual(await search(), { status: 200, body: {
    matches: [{ path: 'src/Данные.ts', line: 2 }, { path: 'src/Данные.ts', line: 4 }], truncated: false,
  } });
  assert.deepEqual((await search({ limit: 1 })).body, { matches: [{ path: 'src/Данные.ts', line: 2 }], truncated: true });
  assert.equal((await search({ limit: 2 })).body.truncated, false);
  write('next.txt', q);
  assert.equal((await search({ limit: 2 })).body.truncated, true);
  write('.gitignore', 'tracked.txt\nignored/\nnext.txt\n');
  assert.equal((await search({ limit: 2 })).body.truncated, false);
  for (const params of [{ q: ' ' }, { q: 'a\nb' }, { q: 'а'.repeat(501) }, { cwd: 'relative' }]) {
    assert.equal((await search(params)).status, 400);
  }
  const paths = await h.api('GET', '/api/fs/search?' + new URLSearchParams({ cwd, q }));
  assert.deepEqual(paths.body, []);
});

test('plain folder search skips secrets, links, binary and generated files, and limits results', async t => {
  const { cwd, write } = project(t);
  const q = 'match';
  for (const file of ['.env', '.private/data', 'secrets/info', 'mcp-secrets.json', 'id_rsa', 'cert.pem',
    'harness.config.local.json', 'node_modules/a.js', 'lib/dist/a.js', 'target/index.ts', 'build/file', 'vendor/test.js']) write(file, q);
  write('config.yml', 'APP_PASSWORD=match');
  write('binary', 'match' + 'x'.repeat(8200) + '\0');
  write('control', 'match\x01');
  write('bad.txt', Buffer.from([109, 97, 116, 99, 104, 255]));
  write('large.txt', q + 'x'.repeat(2 * 1024 * 1024));
  write('a.txt', q);
  fs.linkSync(path.join(cwd, 'a.txt'), path.join(cwd, 'b.txt'));
  write('src/code.ts', 'other\rmatch');
  fs.symlinkSync(path.join(cwd, 'src'), path.join(cwd, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await searchContent(cwd, q), { matches: [{ path: 'src/code.ts', line: 2 }], truncated: false });
  write('src/code.ts', 'match\n'.repeat(110));
  const result = await searchContent(cwd, q, { limit: 1000 });
  assert.equal(result.matches.length, 100);
  assert.equal(result.truncated, true);
  await assert.rejects(searchContent(cwd, q, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  const controller = new AbortController();
  const running = searchContent(cwd, q, { signal: controller.signal });
  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
});

test('default profile handles optional paths and reports partial traversal without returning ignored text', async t => {
  const { cwd, write } = project(t);
  const h = await startTestServer();
  t.after(() => h.close());
  const q = 'sample';
  write('first.txt', q);
  const first = { path: 'first.txt', line: 1 };
  assert.deepEqual(await searchContent(cwd, q, { protectedPaths: [undefined] }), { matches: [first], truncated: false });
  const route = '/api/fs/search-content?' + new URLSearchParams({ cwd, q, limit: 1 });
  assert.deepEqual(await h.api('GET', route), { status: 200, body: { matches: [first], truncated: false } });
  write('nested/.gitignore', '*.txt');
  write('nested/ignored.txt', q);
  assert.deepEqual(await h.api('GET', route), { status: 200, body: { matches: [first], truncated: true } });
});
