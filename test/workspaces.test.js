// config.workspaces { root, repos }: repos are registered on startup.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, rmrf, makeRepo, startTestServer } from './helpers.js';

const root = tmpDir('харнесс репы ');
after(() => rmrf(root));
makeRepo(path.join(root, 'payments svc'));
makeRepo(path.join(root, 'ledger'));
fs.mkdirSync(path.join(root, 'not-a-repo'));

test('workspaces.root without repos registers every git repo under root', async () => {
  const h = await startTestServer({ workspaces: { root, repos: [] } });
  try {
    const { body } = await h.api('GET', '/api/state');
    assert.deepEqual(body.workspaces.filter((w) => !w.kind).map((w) => w.name).sort(), ['ledger', 'payments svc']);
    assert.deepEqual([body.workspaces[0].kind, body.workspaces[0].path], ['root', root], 'the projects folder is listed first');
  } finally { await h.close(); }
});

test('workspaces.repos picks only the listed ones and skips missing paths', async () => {
  const h = await startTestServer({ workspaces: { root, repos: ['ledger', 'missing'] } });
  try {
    const { body } = await h.api('GET', '/api/state');
    assert.deepEqual(body.workspaces.filter((w) => !w.kind).map((w) => w.name), ['ledger']);
  } finally { await h.close(); }
});

test('a saved workspace becomes a Git repository without losing its id or linked trees', async () => {
  const projects = tmpDir();
  const repo = path.join(projects, 'service');
  fs.mkdirSync(repo);
  const h = await startTestServer({ workspaces: { root: projects, repos: ['service'] } });
  try {
    const original = (await h.api('GET', '/api/state')).body.workspaces.find((w) => w.path === repo);
    assert.equal(original.isGit, false);
    makeRepo(repo);
    const response = await h.api('PUT', '/api/settings', { workspaces: { root: projects, repos: ['service'] } });
    assert.equal(response.status, 200);
    const ws = (await h.api('GET', '/api/state')).body.workspaces.find((w) => w.path === repo);
    assert.equal(ws.id, original.id);
    assert.equal(ws.isGit, true);
    assert.equal((await h.api('GET', `/api/workspaces/${ws.id}/worktrees`)).body[0].branch, 'develop');
  } finally { await h.close(); rmrf(projects); }
});

test('clone uses the same folder as create, rejects duplicate or unsafe destinations', async t => {
  const local = tmpDir();
  const projects = path.join(local, 'мои проекты');
  fs.mkdirSync(projects);
  const url = makeRepo(path.join(local, 'source', 'пример'));
  const h = await startTestServer({ workspaces: { root: projects, repos: [] } });
  t.after(async () => { await h.close(); rmrf(local); });
  const clone = source => h.api('POST', '/api/workspaces/clone', { url: source });
  assert.equal((await clone('path/..')).status, 400);
  const first = await clone(url);
  assert.equal(first.status, 200);
  assert.equal(first.body.path, path.join(projects, 'пример'));
  assert.ok(fs.existsSync(path.join(first.body.path, '.git')));
  assert.equal((await clone(url)).status, 409);
});
