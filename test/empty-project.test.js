import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { startServer } from '../server/index.js';
import { rmrf, startTestServer, tmpDir } from './helpers.js';

test('create an empty project from its name, optionally initialize Git, and preserve existing folders', async (t) => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const h = await startTestServer({ workspaces: { root, repos: [] } });
  t.after(() => h.close());
  const state = (await h.api('GET', '/api/state')).body;
  assert.equal(state.defaultProjectsDir, root);
  assert.ok(state.features.includes('workspace-create'));
  const create = (name, initGit = false) => h.api('POST', '/api/workspaces/create', { name, initGit });
  const plain = await create('Новый проект');
  assert.equal(plain.status, 200);
  assert.equal(plain.body.isGit, false);
  assert.deepEqual(await fs.readdir(plain.body.path), []);
  await fs.writeFile(path.join(plain.body.path, 'notes.txt'), 'already working');
  assert.equal((await create('Новый проект', true)).status, 409);
  assert.deepEqual(await fs.readdir(plain.body.path), ['notes.txt']);
  const repo = await create('Git project', true);
  assert.equal(repo.body.isGit, true);
  assert.deepEqual(await fs.readdir(repo.body.path), ['.git']);
  assert.equal((await create('nested/project')).status, 400);
});

test('new project opens exactly one empty chat, including concurrent submissions and a lost response across restart', async t => {
  const root = tmpDir();
  const cfg = { defaultAgent: 'mock', workspaces: { root, repos: [] }, history: { adopt: false }, mcpServersFrom: null,
    agents: { mock: { modelsDiscovery: null }, gigacode: { enabled: false } } };
  const h = await startTestServer(cfg);
  let restarted;
  t.after(async () => { await restarted?.close(); await h.close(); rmrf(root); });
  const url = '/api/workspaces/start';
  const body = { parent: root, name: 'Проект с пробелами', requestId: 'start-plain-101', initGit: false };
  assert.equal((await h.api('POST', url, { ...body, requestId: '__' })).status, 400);
  assert.deepEqual(await fs.readdir(root), []);
  const [a, b] = await Promise.all([h.api('POST', url, body), h.api('POST', url, body)]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200);
  const { workspace, session } = a.body;
  assert.equal(session.id, b.body.session.id);
  assert.equal(session.workspaceId, workspace.id);
  assert.equal(workspace.path, path.join(root, body.name));
  assert.equal(session.cwd, workspace.path);
  assert.equal(session.turnCount ?? 0, 0);
  assert.ok(!session.pid && !session.queue.length);
  assert.deepEqual((await h.api('GET', '/api/sessions/' + session.id + '/messages')).body, []);
  assert.equal((await h.api('GET', '/api/state')).body.sessions.length, 1);
  assert.equal((await h.api('POST', url, { ...body, initGit: true })).status, 409);
  assert.equal((await h.api('POST', url, { ...body, requestId: 'unrelated-start' })).status, 409);
  assert.deepEqual(await fs.readdir(workspace.path), []);
  await h.srv.close();
  restarted = await startServer({ port: 0, configFile: h.configFile, dataDir: h.dataDir, configOverrides: cfg });
  const response = await fetch(restarted.url + url, { method: 'POST', headers: {
    'x-harness-token': restarted.token, 'content-type': 'application/json',
  }, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).session.id, session.id);
  await fs.rename(workspace.path, workspace.path + '-original');
  await fs.mkdir(workspace.path);
  const stale = await fetch(restarted.url + url, { method: 'POST', headers: {
    'x-harness-token': restarted.token, 'content-type': 'application/json',
  }, body: JSON.stringify(body) });
  assert.equal(stale.status, 409);
  assert.deepEqual(await fs.readdir(workspace.path), []);
});

test('after Git fails the folder survives and only its owner request can retry initialization', async t => {
  const root = tmpDir();
  const h = await startTestServer({ workspaces: { root, repos: [] } });
  t.after(async () => { await h.close(); rmrf(root); });
  const body = { parent: root, name: 'Git retry', requestId: 'first-project-git', initGit: true };
  const url = '/api/workspaces/start';
  const dir = path.join(root, body.name);
  const previous = process.env.PATH;
  let first, other;
  try {
    process.env.PATH = root;
    first = await h.api('POST', url, body);
    other = await h.api('POST', url, { ...body, name: 'Replaced', requestId: 'replaced-start' });
  } finally { process.env.PATH = previous; }
  assert.equal(first.body.projectStep, 'git', JSON.stringify(first.body));
  assert.equal(other.body.projectStep, 'git');
  await fs.writeFile(path.join(dir, 'keep.txt'), 'do not lose');
  assert.equal((await h.api('POST', url, { ...body, requestId: 'new-request-id' })).status, 409);
  const ok = await h.api('POST', url, body);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.workspace.isGit, true);
  assert.equal(ok.body.session.turnCount ?? 0, 0);
  assert.equal(await fs.readFile(path.join(dir, 'keep.txt'), 'utf8'), 'do not lose');
  const replaced = path.join(root, 'Replaced');
  await fs.rename(replaced, path.join(root, 'Old'));
  await fs.mkdir(replaced);
  assert.equal((await h.api('POST', url, { ...body, name: 'Replaced', requestId: 'replaced-start' })).status, 409);
  assert.deepEqual(await fs.readdir(replaced), []);
});

test('retry creating the first chat after the selected agent becomes available preserves Git and the existing folder', async t => {
  const root = tmpDir();
  const h = await startTestServer({ workspaces: { root, repos: [] } });
  t.after(async () => { await h.close(); rmrf(root); });
  const body = { parent: root, name: 'Retry chat', requestId: 'start-retry-chat', initGit: true };
  const url = '/api/workspaces/start';
  for (const agent of Object.values(h.srv.config.agents)) agent.enabled = false;
  const first = await h.api('POST', url, body);
  assert.equal(first.body.projectStep, 'chat', JSON.stringify(first.body));
  const folder = path.join(root, body.name);
  const gitConfig = path.join(folder, '.git', 'config');
  const before = await fs.stat(gitConfig);
  await fs.writeFile(path.join(folder, 'draft'), 'text');
  h.srv.config.agents.mock.enabled = true;
  const ok = await h.api('POST', url, body);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.session.agent, 'mock');
  assert.equal(ok.body.session.turnCount ?? 0, 0);
  assert.equal((await fs.stat(gitConfig)).mtimeMs, before.mtimeMs);
  assert.equal(await fs.readFile(path.join(folder, 'draft'), 'utf8'), 'text');
  assert.equal((await h.api('DELETE', '/api/sessions/' + ok.body.session.id)).status, 200);
  assert.equal((await h.api('POST', url, body)).status, 409);
  assert.equal((await h.api('GET', '/api/state')).body.sessions.length, 0);
});
