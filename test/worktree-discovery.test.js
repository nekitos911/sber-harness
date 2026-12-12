import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startServer } from '../server/index.js';
import { createSessionPlacement } from '../server/session-placement.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir } from './helpers.js';

async function runtime(t, root, repo) {
  const configOverrides = { workspaces: { repos: [repo] }, defaultAgent: 'mock', history: { adopt: false },
    mcpServersFrom: null, integrations: { tasks: { enabled: false } }, agents: { mock: { modelsDiscovery: null } } };
  const h = await startTestServer(configOverrides);
  let restarted;
  t.after(async () => { await restarted?.close(); await h.close(); rmrf(root); });
  const get = async url => {
    const srv = restarted ?? h.srv;
    const res = await fetch(srv.url + '/api/' + url, { headers: { 'x-harness-token': srv.token }, signal: AbortSignal.timeout(15000) });
    const data = await res.json();
    assert.equal(res.status, 200, data.error);
    return data;
  };
  const ws = (await get('state')).workspaces.find(w => w.path === repo);
  assert.ok(ws.isGit);
  return {
    list: (enrich = false) => get('workspaces/' + ws.id + '/worktrees' + (enrich ? '?enrich=1' : '')),
    info: dir => get('worktrees/info?path=' + encodeURIComponent(dir)),
    branches: (dir = repo) => get('git/branches?cwd=' + encodeURIComponent(dir)),
    status: dir => get('git/status?cwd=' + encodeURIComponent(dir)),
    restart: async () => {
      await h.srv.close();
      restarted = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides });
    },
  };
}

test('Runtime lists external trees and independent refs before startup, after refresh and after restart', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const linked = path.join(root, 'другое дерево');
  const detached = path.join(root, 'detached');
  gitIn(repo, 'worktree', 'add', '-q', '-b', 'external', linked);
  const { list, branches, status, restart } = await runtime(t, root, repo);
  const initial = await list();
  assert.deepEqual(initial.map(w => [w.path, w.main, w.branch, w.createdBy]), [
    [repo, true, 'develop', 'user'], [linked, false, 'external', 'external'],
  ]);
  gitIn(repo, 'branch', 'without-tree');
  gitIn(repo, 'worktree', 'add', '-q', '--detach', detached);
  const head = gitIn(repo, 'rev-parse', 'HEAD');
  const check = async () => {
    const rows = await list();
    assert.equal(rows.length, 3);
    const wt = rows.find(w => w.path === detached);
    assert.deepEqual([wt.branch, wt.head, wt.detached], [null, head, true]);
    const refs = await branches(detached);
    assert.equal(refs.current, null);
    assert.equal(refs.branches.find(b => b.name === 'without-tree').worktree, null);
    assert.equal(refs.branches.find(b => b.name === 'external').worktree, linked);
    assert.equal((await status(detached)).branch, null);
  };
  await check();
  await check();
  await restart();
  await check();
  gitIn(repo, 'worktree', 'remove', linked);
  assert.equal((await list()).some(w => w.path === linked), false);
  assert.equal((await branches()).branches.find(b => b.name === 'external').worktree, null);
});

test('unborn main and linked trees keep their name, with no synthetic commit or detached state', async t => {
  const root = tmpDir();
  const repo = path.join(root, 'new');
  const linked = path.join(root, 'orphan');
  gitIn(root, 'init', '-q', '-b', 'first', repo);
  const { list, branches, status } = await runtime(t, root, repo);
  gitIn(repo, 'worktree', 'add', '-q', '--orphan', '-b', 'second', linked);
  const rows = await list(true);
  for (const [dir, name] of [[repo, 'first'], [linked, 'second']]) {
    const wt = rows.find(w => w.path === dir);
    assert.deepEqual([wt.branch, wt.head, wt.detached, wt.available, wt.ahead], [name, '', false, undefined, null]);
    assert.equal((await status(dir)).branch, name);
    assert.deepEqual(await branches(dir), { current: name, branches: [] });
  }
  gitIn(linked, 'commit', '-q', '--allow-empty', '-m', 'first');
  const updated = (await list()).find(w => w.path === linked);
  assert.equal(updated.head, gitIn(linked, 'rev-parse', 'HEAD'));
  assert.equal(updated.enriched, false, 'pre-commit facts must not follow HEAD across a change');
  assert.equal((await branches()).branches.find(b => b.name === 'second').worktree, linked);
});

test('missing, corrupt and replaced checkouts never supply a usable HEAD or a branch location', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const { list, branches, info } = await runtime(t, root, repo);
  const names = ['missing', 'broken', 'replaced'];
  for (const name of names) gitIn(repo, 'worktree', 'add', '-q', '-b', name, path.join(root, name));
  assert.ok((await list(true)).every(w => w.enriched));
  fs.renameSync(path.join(root, 'missing'), path.join(root, 'moved'));
  fs.renameSync(path.join(repo, '.git/worktrees/broken/HEAD'), path.join(repo, '.git/worktrees/broken/old'));
  const replaced = path.join(root, 'replaced');
  fs.renameSync(path.join(replaced, '.git'), path.join(replaced, 'old'));
  gitIn(replaced, 'init', '-q', '-b', 'replaced');
  for (const rows of [await list(), await list(true)]) {
    assert.equal(rows.length, 4);
    for (const name of names) {
      const w = rows.find(w => w.path === path.join(root, name));
      assert.deepEqual([w.available, w.head, w.detached, w.enriched, w.dirty], [false, '', false, false, null], name);
    }
  }
  const refs = await branches();
  for (const name of names) assert.equal(refs.branches.find(b => b.name === name).worktree, null);
  assert.equal((await info(replaced)).available, false);
  const ws = { id: 'w', isGit: true, path: repo };
  const placement = createSessionPlacement({ dataDir: root, db: { workspaces: [ws] } });
  assert.equal((await placement.placeFor(replaced, { selected: ws, retry: false })).worktreePath, null);
  assert.equal(gitIn(replaced, 'symbolic-ref', '--short', 'HEAD'), 'replaced');
  assert.ok(fs.existsSync(path.join(replaced, 'old')));
});

test('enrichment rejects a detached HEAD pointing to a missing object and leaves Git metadata intact', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const linked = path.join(root, 'dangling');
  gitIn(repo, 'worktree', 'add', '-q', '--detach', linked);
  const { list } = await runtime(t, root, repo);
  const file = path.join(repo, '.git/worktrees/dangling/HEAD');
  const missing = '1'.repeat(gitIn(repo, 'rev-parse', 'HEAD').length) + '\n';
  fs.writeFileSync(file, missing);
  const rows = await list(true);
  assert.ok(rows.find(w => w.main).enriched);
  const wt = rows.find(w => w.path === linked);
  assert.deepEqual([wt.available, wt.head, wt.detached], [false, '', false]);
  assert.equal(fs.readFileSync(file, 'utf8'), missing);
});
