// config.workspaces { root, repos }: repos are registered on startup.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../server/index.js';
import { tmpDir, rmrf, makeRepo, startTestServer, gitIn } from './helpers.js';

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

test('discovery ignores linked trees and local copies and respects removing a project across restarts', async t => {
  const dir = tmpDir();
  const main = makeRepo(path.join(dir, 'service'));
  const linked = path.join(dir, 'linked');
  const clone = path.join(dir, 'local');
  gitIn(main, 'worktree', 'add', '-q', '-b', 'trial', linked);
  gitIn(dir, 'clone', '-q', linked, clone);
  const configOverrides = { workspaces: { root: dir, repos: [] }, history: { adopt: false }, mcpServersFrom: null };
  const h = await startTestServer(configOverrides);
  let restarted;
  t.after(async () => { await restarted?.close(); await h.close(); rmrf(dir); });
  const workspaces = (await h.api('GET', '/api/state')).body.workspaces.filter(w => !w.kind);
  assert.deepEqual(workspaces.map(w => w.path), [main]);
  assert.equal((await h.api('DELETE', '/api/workspaces/' + workspaces[0].id)).status, 200);
  const added = await h.api('POST', '/api/workspaces', { path: linked });
  assert.equal(added.status, 200);
  await h.srv.close();
  restarted = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides });
  const state = await (await fetch(restarted.url + '/api/state', { headers: { 'x-harness-token': restarted.token } })).json();
  assert.deepEqual(state.workspaces.filter(w => !w.kind).map(w => w.path), [linked]);
  assert.ok(fs.existsSync(path.join(main, '.git')));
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

test('выбор внешнего проекта сохраняет общую папку, прежний ID и адрес запуска', async t => {
  const outside = tmpDir('другие проекты ');
  const repo = makeRepo(path.join(outside, 'ledger'));
  const configOverrides = { workspaces: { repos: [path.join(root, 'ledger'), path.join(root, 'payments svc')] }, defaultAgent: 'mock', history: { adopt: false }, mcpServersFrom: null };
  const h = await startTestServer(configOverrides);
  let restarted;
  t.after(async () => { await restarted?.close(); await h.close(); rmrf(outside); });
  const list = async () => (await h.api('GET', '/api/state')).body.workspaces;
  const shared = (await list()).find(w => w.kind === 'root');
  assert.equal(shared.path, root);
  const open = () => h.api('POST', '/api/workspaces', { path: repo });
  const [a, b] = await Promise.all([open(), open()]);
  assert.equal(a.status, 200);
  assert.equal(a.body.id, b.body.id);
  assert.equal((await list()).filter(w => w.path === repo).length, 1);
  assert.deepEqual((await list()).find(w => w.kind === 'root'), shared);
  const request = await h.api('POST', '/api/handoff', { input: 'Проверь проект', workspaceId: a.body.id, agent: 'mock' });
  assert.equal(request.status, 200);
  assert.equal(request.body.session.cwd, repo);
  assert.equal(request.body.session.workspaceId, a.body.id);
  const plain = path.join(outside, 'папка без Git');
  fs.mkdirSync(plain);
  const previous = await h.api('POST', '/api/workspaces', { path: plain, kind: 'folder' });
  const project = await h.api('POST', '/api/workspaces', { path: plain });
  assert.equal(project.body.id, previous.body.id);
  assert.equal(project.body.kind, undefined);
  assert.equal(project.body.isGit, false);
  const plainRequest = await h.api('POST', '/api/handoff', { input: 'Проверь документы', workspaceId: project.body.id, agent: 'mock' });
  assert.equal(plainRequest.status, 200);
  assert.equal(plainRequest.body.session.cwd, plain);
  assert.equal(plainRequest.body.session.workspaceId, previous.body.id);
  assert.equal(fs.existsSync(path.join(plain, '.git')), false);
  const missing = await h.api('POST', '/api/workspaces', { path: path.join(outside, 'нет диска') });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /Папка не найдена/);
  assert.deepEqual((await list()).find(w => w.kind === 'root'), shared);
  await h.srv.close();
  restarted = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides });
  const state = await (await fetch(restarted.url + '/api/state', { headers: { 'x-harness-token': restarted.token } })).json();
  assert.deepEqual(state.workspaces.find(w => w.kind === 'root'), shared);
  assert.deepEqual(state.workspaces.find(w => w.id === a.body.id), a.body);
  assert.deepEqual(state.workspaces.find(w => w.id === project.body.id), project.body);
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
