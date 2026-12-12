import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startTestServer, tmpDir, rmrf, makeRepo } from './helpers.js';
import { accessError } from '../server/access-errors.js';
import { copyWindowsFile } from '../server/explorer-focus.js';

const failure = (fields) => Object.assign(new Error('private-path'), fields);

async function fixture(t, options = {}) {
  const root = tmpDir('access-rest-');
  const cwd = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer({
    workspaces: { repos: [cwd] }, agents: { gigacode: { enabled: false }, mock: { history: { dirs: [] } } },
    integrations: { pr: { enabled: false } },
  }, options);
  t.after(async () => { await h.close(); rmrf(root); });
  return { ...h, cwd, query: '?cwd=' + encodeURIComponent(cwd) };
}

test('Explorer distinguishes elevation, denied, locked and missing without relaunching', async t => {
  let calls = 0, error;
  const { api, cwd } = await fixture(t, { openSpawner() {
    calls++;
    if (calls === 1) throw error;
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('error', error));
    return child;
  } });
  for (const [fields, code] of [
    [{ code: 'EACCES', win32Code: 740 }, 'ELEVATION_REQUIRED'],
    [{ code: 'EPERM' }, 'ACCESS_DENIED'],
    [{ code: 'EPERM', win32Code: 32 }, 'RESOURCE_BUSY'],
    [{ code: 'ENOENT' }, undefined],
  ]) {
    error = failure(fields);
    const before = calls;
    const r = await api('POST', '/api/open', { target: 'explorer', cwd });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, code);
    assert.equal(calls, before + 1);
    if (code) assert.doesNotMatch(r.body.error, /private-path/);
    if (code !== 'ELEVATION_REQUIRED') assert.doesNotMatch(r.body.error, /администратор/i);
  }
  assert.equal((await api('GET', '/api/health')).status, 200);
});

test('file read/write failures keep HTTP status, file bytes and conflict semantics', async t => {
  const { api, cwd, query, srv } = await fixture(t);
  const route = '/api/fs/file' + query + '&path=README.md';
  const file = path.join(cwd, 'README.md');
  const first = await api('GET', route);
  const save = version => api('PUT', '/api/fs/file', { cwd, path: 'README.md', content: 'draft', version });
  const conflict = await save('a'.repeat(64));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.fileConflict, true);
  assert.equal(conflict.body.code, undefined);
  const write = fs.writeFileSync;
  let attempts = 0;
  t.mock.method(fs, 'writeFileSync', (p, ...args) => {
    if (p === file) { attempts++; throw failure({ code: 'EACCES' }); }
    return write(p, ...args);
  });
  const denied = await save(first.body.version);
  assert.equal(denied.status, 500);
  assert.equal(denied.body.code, 'ACCESS_DENIED');
  assert.equal(attempts, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), first.body.content);
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (p, ...args) => {
    if (p === cwd) throw failure({ code: 'EPERM' });
    return list(p, ...args);
  });
  const listing = await api('GET', '/api/fs/list' + query);
  assert.equal(listing.status, 400);
  assert.equal(listing.body.code, 'ACCESS_DENIED');
  const missing = await api('GET', '/api/fs/file' + query + '&path=missing');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, undefined);
  assert.equal((await fetch(srv.url + route)).status, 401);
});

test('a stream denied between stat and open returns JSON and leaves the server running', async t => {
  const { api, cwd, query } = await fixture(t);
  const file = path.join(cwd, 'image.png');
  fs.writeFileSync(file, 'image');
  const create = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (p, ...args) => {
    if (file !== p) return create(p, ...args);
    const stream = new PassThrough();
    queueMicrotask(() => stream.destroy(failure({ code: 'EACCES' })));
    return stream;
  });
  const result = await api('GET', '/api/fs/raw' + query + '&path=image.png');
  assert.equal(result.status, 500);
  assert.equal(result.body.code, 'ACCESS_DENIED');
  assert.equal((await api('GET', '/api/health')).status, 200);
});

test('Git preserves spawn errors but never interprets exit 740 as elevation', async t => {
  const { api, cwd, query } = await fixture(t);
  const exec = childProcess.execFile;
  let attempts = 0, fields, stderr;
  const stub = t.mock.method(childProcess, 'execFile', (name, args, options, done) => {
    if (name !== 'git' || options.cwd !== cwd || args[0] !== 'status') return exec(name, args, options, done);
    attempts++;
    queueMicrotask(() => done(failure(fields), '', stderr));
    return {};
  });
  syncBuiltinESMExports();
  try {
    for (const [f, text, expected, status] of [
      [{ code: 'EACCES', win32Code: 740 }, '', 'ELEVATION_REQUIRED', 500],
      [{ code: 'EPERM' }, '', 'ACCESS_DENIED', 500],
      [{ code: 740 }, 'git failed', undefined, 400],
      [{ code: 128 }, "fatal: Unable to create 'root/.git/index.lock': Permission denied", 'ACCESS_DENIED', 400],
      [{ code: 128 }, 'Permission denied (publickey).', undefined, 400],
    ]) {
      fields = f;
      stderr = text;
      const before = attempts;
      const r = await api('GET', '/api/git/status' + query);
      assert.equal(r.status, status);
      assert.equal(r.body.code, expected);
      assert.equal(attempts, before + 1);
    }
  } finally { stub.mock.restore(); syncBuiltinESMExports(); }
});

test('only the known shell helper can report its own Windows access exit codes', async () => {
  const denied = async () => { throw failure({ code: 740, cmd: 'fixture' }); };
  assert.equal(await copyWindowsFile('file', denied), false);
  await assert.rejects(copyWindowsFile('file', () => 'fixture', denied), error =>
    error.status === 503 && accessError(error)?.code === 'ELEVATION_REQUIRED');
});
