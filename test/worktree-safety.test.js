import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { git, worktrees } from '../server/git.js';
import { createWorktreeCleanup, cleanupStatus, unchangedOrphan, verifyWorktreeOwner } from '../server/worktree-cleanup.js';
import { registerWorkspaceRoutes } from '../server/workspace-routes.js';

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-safety-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = { id: 'w', path: path.join(root, 'repo'), isGit: true };
  await git(root, ['init', '-q', '-b', 'main', ws.path]);
  const dir = path.join(root, 'linked');
  await git(ws.path, ['worktree', 'add', '--orphan', '-b', 'feature', dir]);
  const wt = (await worktrees(ws.path)).find(w => !w.main);
  return { ws, wt, root };
}

test('ownership rejects another repository, another branch and a copied git pointer', async t => {
  const { ws, wt, root } = await fixture(t);
  assert.ok(verifyWorktreeOwner(ws, wt));
  const other = path.join(root, 'other');
  await git(root, ['init', '-q', other]);
  assert.throws(() => verifyWorktreeOwner({ path: other }, wt), { status: 409 });
  assert.throws(() => verifyWorktreeOwner(ws, { ...wt, branch: 'wrong' }), { status: 409 });
  const copy = path.join(root, 'copy');
  fs.mkdirSync(copy);
  fs.copyFileSync(path.join(wt.path, '.git'), path.join(copy, '.git'));
  assert.throws(() => verifyWorktreeOwner(ws, { ...wt, path: copy }), { status: 409 });
});

test('cleanup sees ignored, staged and untracked files without touching the main index', async t => {
  const { ws, wt } = await fixture(t);
  for (const [file, text] of Object.entries({ '.gitignore': 'hidden.txt', 'hidden.txt': 'secret', staged: '1', extra: '2' }))
    fs.writeFileSync(path.join(wt.path, file), text);
  await git(wt.path, ['add', '--', 'staged']);
  const status = await cleanupStatus(wt.path);
  for (const item of ['!! hidden.txt', 'A  staged', '?? extra']) assert.ok(status.includes(item), status);
  assert.equal(await cleanupStatus(ws.path), '');
});

test('orphan comparison uses an isolated tree snapshot and notices extra files', async t => {
  const { ws, wt, root } = await fixture(t);
  const dir = path.join(root, 'orphan');
  fs.mkdirSync(dir);
  for (const p of [dir, wt.path]) fs.writeFileSync(path.join(p, 'file'), 'saved');
  await git(wt.path, ['add', '--', 'file']);
  const tree = (await git(wt.path, ['write-tree'])).stdout.trim();
  assert.equal(await unchangedOrphan(ws.path, dir, tree), true);
  fs.writeFileSync(path.join(dir, 'file'), 'changed');
  assert.equal(await unchangedOrphan(ws.path, dir, tree), false);
  fs.writeFileSync(path.join(dir, 'file'), 'saved');
  fs.writeFileSync(path.join(dir, 'extra'), 'local');
  assert.equal(await unchangedOrphan(ws.path, dir, tree), false);
  assert.equal(await cleanupStatus(ws.path), '');
});

test('single and batch reservations exclude overlapping paths and release on failure', async t => {
  const { ws, wt } = await fixture(t);
  const cleanup = createWorktreeCleanup({ keyOf: path.normalize, getWorkspace: () => ws,
    samePath: (a, b) => a === b, isPrimary: () => false, getMeta: () => ({}), activity: () => [], baseOf: () => 'main' });
  const row = { workspaceId: ws.id, path: wt.path };
  await assert.rejects(cleanup.preview(Array(151).fill(row), 'sleep'), { status: 400 });
  const preview = await cleanup.preview(Array(150).fill(row), 'sleep');
  assert.equal(preview.rows.length, 1);
  await assert.rejects(cleanup.exclusive(wt.path, async () => {
    assert.equal(cleanup.reservedPath(path.join(wt.path, 'src')), true);
    assert.equal(cleanup.reservedPath(wt.path + '-2'), false);
    await assert.rejects(cleanup.exclusive(path.dirname(wt.path), () => {}), { status: 409 });
    const result = await cleanup.apply(preview.id);
    assert.equal(result.rows[0].outcome, 'skipped');
    assert.match(result.rows[0].reasons[0], /обрабатывается/);
    throw new Error('test');
  }), /test/);
  assert.equal(cleanup.reservedPath(wt.path), false);
});

test('active includeDirs observer blocks force and batch even when its chat looks idle', async t => {
  const { ws, wt } = await fixture(t);
  const routes = new Map();
  const db = { workspaces: [ws], tasks: [], sessions: [{ id: 's', cwd: ws.path, status: 'idle', includeDirs: [wt.path] }] };
  await registerWorkspaceRoutes({
    config: {}, store: { db }, getWs: () => ws, physicalPath: fs.realpathSync.native,
    route: (method, url, fn) => routes.set(method + ' ' + url, fn),
    sessions: { hooks: {}, reresolveWorkspaces() {}, archiveOrphanWorkers() {}, autoArchive() {}, purge() {}, activeRuntimeSessions: () => ['s'] },
    orch: { worktreeMeta: () => ({ createdBy: 'user' }) }, projectSettings: { baseFor: () => 'main' },
  });
  const remove = routes.get('DELETE /api/workspaces/:id/worktrees');
  await assert.rejects(remove({ params: ws, body: { path: wt.path, force: true } }), /фоновый процесс/);
  const preview = routes.get('POST /api/worktrees/cleanup/preview');
  const result = await preview({ body: { operation: 'sleep', rows: [{ workspaceId: ws.id, path: wt.path }] } });
  assert.match(result.rows[0].reasons[0], /фоновый процесс/);
  assert.ok(fs.existsSync(wt.path));
});

test('fast list returns placement while enrichment is blocked and explicit refresh reads new changes', async t => {
  const { ws, wt } = await fixture(t);
  const routes = new Map();
  const task = { id: 'task', status: 'in_progress' };
  const db = { workspaces: [ws], tasks: [task], sessions: [
    { cwd: path.join(wt.path, 'src'), status: 'running' },
    { cwd: ws.path, worktreePath: wt.path, status: 'idle' },
    { cwd: wt.path, worktreePath: ws.path, status: 'idle' },
    { cwd: wt.path, archived: true },
    { cwd: wt.path, virtual: true },
  ] };
  await registerWorkspaceRoutes({
    config: {}, store: { db }, getWs: () => ws,
    route: (method, url, fn) => routes.set(method + ' ' + url, fn),
    sessions: { hooks: {}, reresolveWorkspaces() {}, archiveOrphanWorkers() {}, autoArchive() {}, purge() {} },
    projectSettings: { baseForAsync: async () => 'main' },
    orch: {
      worktreeMeta: () => ({}),
      async linkAgentWorktrees([[workspace, list]]) {
        task.worktrees = list.filter(row => !row.main).map(row => ({ workspaceId: workspace.id, path: row.path }));
      },
    },
  });
  const get = routes.get('GET /api/workspaces/:id/worktrees');
  const read = async enrich => (await get({ params: ws, query: enrich ? { enrich: '1' } : {} })).find(row => !row.main);
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const execFile = childProcess.execFile;
  childProcess.execFile = function (file, args, opts, callback) {
    if (file !== 'git' || args[0] !== 'status' || opts.cwd !== wt.path) return execFile(file, args, opts, callback);
    blocked.resolve();
    return execFile(file, args, opts, (...result) => release.promise.then(() => callback(...result)));
  };
  syncBuiltinESMExports();
  const rich = read(true);
  const timeout = AbortSignal.timeout(3000);
  const timedOut = new Promise((_, reject) => timeout.addEventListener('abort', () => reject(timeout.reason), { once: true }));
  try {
    await Promise.race([blocked.promise, rich, timedOut]);
    const row = await Promise.race([read(false), timedOut]);
    assert.deepEqual([row.enriched, row.dirty, row.ahead, row.available], [false, null, null, undefined]);
    assert.deepEqual([row.taskId, row.sessions, row.running], [task.id, 2, 1]);
  } finally {
    release.resolve();
    childProcess.execFile = execFile;
    syncBuiltinESMExports();
    await rich;
  }
  assert.equal((await read(false)).dirty, 0);
  fs.writeFileSync(path.join(wt.path, 'change.txt'), 'new change');
  assert.equal((await read(true)).dirty, 1);
  assert.equal((await read(false)).dirty, 1);

  const tree = (await git(ws.path, ['write-tree'])).stdout.trim();
  const commit = async (message, parents = []) =>
    (await git(ws.path, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit-tree', tree, '-m', message, ...parents])).stdout.trim();
  const base = await commit('base');
  const head = await commit('change', ['-p', base]);
  await git(ws.path, ['update-ref', 'refs/heads/main', base]);
  await git(ws.path, ['update-ref', 'refs/heads/feature', head]);
  assert.deepEqual([(await read(false)).head, (await read(false)).dirty], [head, null]);
  assert.equal((await read(true)).ahead, 1);
  await git(ws.path, ['update-ref', 'refs/heads/main', head, base]);
  const info = routes.get('GET /api/worktrees/info');
  assert.equal((await info({ query: { path: wt.path } })).ahead, 0);

  fs.renameSync(path.join(wt.path, '.git'), path.join(wt.path, 'old-gitfile'));
  await git(wt.path, ['init', '-q', '-b', 'feature']);
  const unavailable = await read(false);
  assert.deepEqual([unavailable.available, unavailable.head, unavailable.dirty, unavailable.ahead], [false, '', null, null]);
});
