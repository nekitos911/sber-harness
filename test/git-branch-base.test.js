import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { registerGitRoutes } from '../server/git-routes.js';
import { createTaskTemplates } from '../server/orchestration-templates.js';
import { createProjectSettings } from '../server/project-settings.js';
import { gitIn, makeRepo, rmrf, tmpDir } from './helpers.js';

function fixture(t) {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const repo = makeRepo(path.join(root, 'repo'));
  const linked = path.join(root, 'linked');
  gitIn(repo, 'worktree', 'add', '-q', '-b', 'feature/APP-71', linked);
  const project = { id: 'w', path: repo, isGit: true };
  const db = { tasks: [], sessions: [], workspaces: [project], prefs: { baseByWorkspace: {} } };
  const store = { db };
  const config = { git: { defaultBase: 'fallback', excludeFromCommit: [], commitTitleTemplate: '{title}', prTitleTemplate: '{title}' } };
  const tasks = { find: id => db.tasks.find(task => task.id === id), key: task => task.id };
  const projectSettings = createProjectSettings({ config, store });
  const orch = createTaskTemplates({ config, db, tasks, projectSettings, gitCfg: () => config.git,
    findWs: id => db.workspaces.find(w => w.id === id) });
  let handler, diff;
  registerGitRoutes({ store, config, orch, route(method, url, fn) {
    if (method === 'GET' && url === '/api/git/suggest') handler = fn;
    if (method === 'GET' && url === '/api/git/diff') diff = fn;
  } });
  const suggest = (query = {}) => handler({ query: { cwd: linked, view: 'base', ...query } });
  const verify = async (expected, query = {}) => {
    const full = await suggest({ ...query, view: undefined });
    assert.ok(full.commit && full.pr);
    assert.equal(full.pr.base, expected);
    assert.deepEqual(await suggest(query), { branch: full.branch, base: expected });
  };
  return { db, repo, linked, suggest, verify, diff };
}

const task = (id, base, extra) => ({ id, workspaceId: 'w', targets: [base], title: id, ports: [], log: [], ...extra });

test('tab base matches PR priority across task keys, worktrees, recent chats and the last port', async t => {
  const { db, linked, verify, suggest } = fixture(t);
  db.prefs.baseByWorkspace.w = 'project';
  db.tasks.push(task('APP-7', 'not-a-prefix'), task('APP-71', 'key', { targets: ['key', 'secondary'] }));
  await verify('key');
  db.tasks.push(task('APP-88', 'exact', { branch: 'feature/APP-71' }));
  await verify('exact');
  db.tasks.push(task('tree', 'tree-base', { worktrees: [{ path: linked }] }));
  await verify('tree-base');
  db.sessions.push({ cwd: linked, taskId: 'tree', lastActivityAt: 1 }, { cwd: linked, taskId: 'APP-7', lastActivityAt: 2 });
  await verify('not-a-prefix');
  db.tasks[1].ports.push({ cwd: linked, target: 'old' }, { cwd: linked, target: 'release/new' });
  await verify('release/new');
  await verify('requested', { base: 'requested' });
  await assert.rejects(suggest({ base: '--all' }), { status: 400 });
});

test('branch and project changes are reflected in main, linked and detached checkouts', async t => {
  const { db, repo, linked, verify, suggest, diff } = fixture(t);
  await verify('fallback');
  gitIn(repo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  gitIn(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  await verify('develop');
  const head = gitIn(linked, 'rev-parse', 'HEAD');
  assert.deepEqual(await diff({ query: { cwd: linked, scope: 'base' } }), {
    branch: 'feature/APP-71', head, base: 'develop', baseHead: head, baseRef: 'refs/heads/develop', diff: '',
  });
  db.prefs.baseByWorkspace.w = 'release/local';
  await verify('release/local', { cwd: repo });
  await verify('release/local');
  gitIn(linked, 'switch', '-q', '-c', 'next');
  assert.deepEqual(await suggest(), { branch: 'next', base: 'release/local' });
  gitIn(linked, 'switch', '-q', '--detach');
  assert.deepEqual(await suggest(), { branch: null, base: 'release/local' });
});

test('base-only never reads status, templates or log, automatic detection uses asynchronous refs', async t => {
  const { db, linked, repo, suggest } = fixture(t);
  const calls = [];
  const mocks = ['execFile', 'execFileSync', 'spawn'].map(method => {
    const run = childProcess[method];
    return t.mock.method(childProcess, method, (command, args, options, ...rest) => {
      assert.equal(command, 'git');
      assert.ok([repo, linked].includes(options.cwd));
      calls.push([method, args[0]]);
      return run(command, args, options, ...rest);
    });
  });
  syncBuiltinESMExports();
  try {
    db.tasks.push(task('APP-71', 'task'));
    assert.equal((await suggest()).base, 'task');
    db.tasks = [];
    db.prefs.baseByWorkspace.w = 'manual';
    assert.equal((await suggest()).base, 'manual');
    assert.deepEqual(calls, []);
    delete db.prefs.baseByWorkspace.w;
    assert.equal((await suggest()).base, 'fallback');
    assert.deepEqual(calls, [['execFile', 'for-each-ref']]);
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
});
