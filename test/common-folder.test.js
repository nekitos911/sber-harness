import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeRepo, tmpDir, rmrf, startTestServer } from './helpers.js';
import { searchFiles } from '../server/fs.js';

test('mentions in a common folder include sibling repos and plain folders, excluding Git internals', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  for (const name of ['ledger', 'payments']) makeRepo(path.join(root, name));
  for (const name of ['devops', 'ops/schemas', 'ops/docs', 'node_modules', 'payments/node_modules']) {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.writeFileSync(path.join(root, name, 'deploy.yml'), 'version: 1');
  }
  const [list, readme, configs] = await Promise.all(['', 'README', 'deploy'].map(q => searchFiles(root, q)));
  assert.deepEqual(readme.map(f => f.path).sort(), ['ledger/README.md', 'payments/README.md']);
  assert.deepEqual(configs.map(f => f.path).sort(), ['devops/deploy.yml', 'ops/docs/deploy.yml', 'ops/schemas/deploy.yml']);
  assert.equal(list.length, 5);
  assert.deepEqual((await searchFiles(path.join(root, 'ledger'), 'deploy')), []);
});

test('Home retries one submitted request but refreshes the same question on a new explicit send', async t => {
  const parent = tmpDir();
  const repo = makeRepo(path.join(parent, 'backend'));
  const other = makeRepo(path.join(parent, 'frontend'));
  const h = await startTestServer({ workspaces: { root: parent, repos: [repo, other] } });
  t.after(async () => { await h.close(); rmrf(parent); });
  const submit = requestId => h.api('POST', '/api/handoff', { agent: 'mock', input: 'Найди в коде проверку лимитов', requestId });
  const first = await submit('search-one');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const retry = await submit('search-one');
  assert.equal(retry.body.session.id, first.body.session.id);
  const next = await submit('search-two');
  assert.equal(next.status, 200);
  assert.notEqual(next.body.session.id, first.body.session.id);
});
