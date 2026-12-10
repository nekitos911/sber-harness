import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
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
