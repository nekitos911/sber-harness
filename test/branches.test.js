// GET /api/git/branches + POST /api/git/checkout with real git (temp dirs with Cyrillic letters and spaces).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, makeRepo, tmpDir, rmrf, gitIn, waitFor } from './helpers.js';

const root = tmpDir();
const repo = path.join(root, 'сервис репо');
const elsewhere = path.join(root, 'другой worktree');
let h;

const commit = (cwd, file, text, msg) => {
  fs.writeFileSync(path.join(cwd, file), text);
  gitIn(cwd, 'add', '-A');
  gitIn(cwd, 'commit', '-q', '-m', msg);
};

before(async () => {
  makeRepo(repo);
  const origin = path.join(root, 'origin.git');
  gitIn(root, 'init', '-q', '--bare', origin);
  gitIn(repo, 'remote', 'add', 'origin', origin);
  gitIn(repo, 'push', '-q', '-u', 'origin', 'develop');
  gitIn(repo, 'switch', '-q', '-c', 'feature/remote-only');
  commit(repo, 'remote.txt', 'r\n', 'remote work');
  gitIn(repo, 'push', '-q', 'origin', 'feature/remote-only');
  gitIn(repo, 'switch', '-q', 'develop');
  gitIn(repo, 'branch', '-q', '-D', 'feature/remote-only');
  gitIn(repo, 'switch', '-q', '-c', 'feature/local');
  commit(repo, 'local.txt', 'l\n', 'local work');
  gitIn(repo, 'switch', '-q', '-c', 'feature/conflict', 'develop');
  commit(repo, 'README.md', 'other\n', 'conflicting readme');
  gitIn(repo, 'switch', '-q', 'develop');
  gitIn(repo, 'worktree', 'add', '-q', '-b', 'feature/elsewhere', elsewhere);
  h = await startTestServer();
});
after(async () => {
  await h.close();
  rmrf(root);
});

const q = encodeURIComponent(repo);
const state = async () => (await h.api('GET', '/api/state')).body;

test('branches: local first with upstream and worktree, then origin-only ones', async () => {
  const { current, branches } = (await h.api('GET', `/api/git/branches?cwd=${q}`)).body;
  assert.equal(current, 'develop');
  const by = Object.fromEntries(branches.map((b) => [b.name, b]));
  assert.deepEqual(Object.keys(by).sort(), ['develop', 'feature/conflict', 'feature/elsewhere', 'feature/local', 'feature/remote-only']);
  assert.deepEqual([by.develop.current, by.develop.remote, by.develop.upstream], [true, false, 'origin/develop']);
  assert.equal(path.resolve(by.develop.worktree), path.resolve(repo));
  assert.equal(path.resolve(by['feature/elsewhere'].worktree), path.resolve(elsewhere));
  assert.deepEqual([by['feature/remote-only'].remote, by['feature/remote-only'].upstream, by['feature/remote-only'].worktree], [true, 'origin/feature/remote-only', null]);
  assert.equal(branches.at(-1).name, 'feature/remote-only', 'remote-only branches come last');
  assert.ok(by['feature/local'].lastCommitAt > 0);
});

test('worktree base picker lists full remote refs and creates the branch at the selected commit', async () => {
  const ref = 'upstream/release';
  gitIn(repo, 'update-ref', 'refs/remotes/' + ref, 'feature/local');
  const list = (await h.api('GET', `/api/git/branches?cwd=${q}&allRemotes=1`)).body.branches;
  for (const name of ['develop', 'origin/develop', ref, 'feature/elsewhere']) assert.ok(list.some((b) => b.name === name), name);
  const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
  const wt = await h.api('POST', `/api/workspaces/${ws.id}/worktrees`, { name: 'from-picker', base: ref });
  assert.equal(wt.status, 200, wt.body.error);
  assert.equal(wt.body.head, gitIn(repo, 'rev-parse', ref));
  assert.equal(gitIn(repo, 'branch', '--show-current'), 'develop');
});

test('manual worktrees use the project base while explicit refs and existing branches take priority', async () => {
  const cwd = makeRepo(path.join(root, 'manual-base'));
  const develop = gitIn(cwd, 'rev-parse', 'HEAD');
  gitIn(cwd, 'switch', '-qc', 'feature/current');
  commit(cwd, 'current.txt', 'current\n', 'different checkout');
  const head = gitIn(cwd, 'rev-parse', 'HEAD');
  assert.notEqual(develop, head);
  gitIn(cwd, 'branch', 'feature/existing');
  gitIn(cwd, 'switch', '-qc', 'feature/other-base', 'develop');
  commit(cwd, 'other.txt', 'other\n', 'alternate base');
  const other = gitIn(cwd, 'rev-parse', 'HEAD');
  gitIn(cwd, 'switch', '-q', 'feature/current');
  gitIn(cwd, 'update-ref', 'refs/remotes/origin/develop', develop);
  gitIn(cwd, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  gitIn(cwd, 'update-ref', 'refs/remotes/origin/remote-base', other);
  gitIn(cwd, 'remote', 'add', 'origin', path.join(root, 'offline'));
  const external = path.join(root, 'external-manual');
  gitIn(cwd, 'worktree', 'add', '-qb', 'feature/external', external);
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: cwd });
  const route = `/api/workspaces/${ws.id}/worktrees`;
  const setBase = (base) => h.api('PUT', '/api/settings', { git: { baseByWorkspace: { [ws.id]: base } } });
  const add = async (name, base) => {
    const r = await h.api('POST', route, { name, base });
    assert.equal(r.status, 200, r.body.error);
    assert.equal(r.body.head, gitIn(r.body.path, 'rev-parse', 'HEAD'));
    return r.body;
  };
  const info = async (wt) => (await h.api('GET', '/api/worktrees/info?' + new URLSearchParams({ path: wt.path }))).body;

  assert.equal((await setBase('develop')).status, 200);
  const fromProject = await add('feature/default');
  assert.equal(fromProject.head, develop);
  assert.deepEqual((await info(fromProject)).meta.createdFrom, { ref: 'refs/heads/develop', commit: develop });
  const explicit = await add('feature/override', 'HEAD');
  assert.equal(explicit.head, head);
  assert.deepEqual((await info(explicit)).meta.createdFrom, { ref: 'refs/heads/feature/current', commit: head });
  assert.equal((await add('feature/existing', 'develop')).head, head);
  assert.equal((await add('feature/explicit-branch', 'feature/other-base')).head, other);
  const reused = await add('feature/external', 'develop');
  assert.equal((await info(reused)).createdBy, 'external');
  assert.equal((await info(reused)).meta.createdFrom, undefined);
  assert.equal((await setBase('feature/other-base')).status, 200);
  assert.equal((await add('feature/changed-project-base')).head, other);
  assert.equal((await add('feature/still-selected', 'develop')).head, develop);
  assert.equal((await setBase('remote-base')).status, 200);
  const remote = await add('feature/cached-remote-base');
  assert.equal(remote.head, other);
  assert.deepEqual((await info(remote)).meta.createdFrom, { ref: 'refs/remotes/origin/remote-base', commit: other });
  assert.equal((await setBase('missing')).status, 200);
  assert.equal((await h.api('POST', route, { name: 'feature/missing-base' })).status, 400);
  assert.equal((await add('feature/explicit-with-missing-base', 'develop')).head, develop);
  assert.equal(gitIn(cwd, 'rev-parse', 'HEAD'), head);
  h.srv.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8'));
  assert.ok(Object.values(saved.worktreeMeta).some((m) => m.createdFrom?.ref === 'refs/heads/develop' && m.createdFrom.commit === develop));
});

test('checkout: create from, track a remote-only branch, refuse busy branches/folders, git errors as 400', async () => {
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;

  const created = await h.api('POST', '/api/git/checkout', { cwd: repo, branch: 'feature/new', create: true, from: 'feature/local' });
  assert.deepEqual(created.body, { branch: 'feature/new' });
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), gitIn(repo, 'rev-parse', 'feature/local'));
  await waitFor(async () => (await state()).sessions.find((s) => s.id === chat.id).branch === 'feature/new', { what: 'session.branch refreshed' });

  assert.deepEqual((await h.api('POST', '/api/git/checkout', { cwd: repo, branch: 'origin/feature/remote-only' })).body, { branch: 'feature/remote-only' });
  assert.equal(gitIn(repo, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/feature/remote-only');

  const taken = await h.api('POST', '/api/git/checkout', { cwd: repo, branch: 'feature/elsewhere' });
  assert.equal(taken.status, 409);
  assert.match(taken.body.error, /в другом рабочем дереве/);

  assert.equal((await h.api('POST', '/api/git/checkout', { cwd: repo, branch: 'develop' })).status, 200);
  fs.writeFileSync(path.join(repo, 'README.md'), 'dirty change\n');
  const dirty = await h.api('POST', '/api/git/checkout', { cwd: repo, branch: 'feature/conflict' });
  assert.equal(dirty.status, 400);
  assert.match(dirty.body.error, /overwritten|README\.md/);
  gitIn(repo, 'checkout', '--', 'README.md');

  assert.equal((await h.api('POST', '/api/git/checkout', { cwd: repo, branch: 'nope/missing' })).status, 404);
  assert.equal((await h.api('POST', '/api/git/checkout', { cwd: repo, branch: 'bad..name' })).status, 400);

  await h.api('POST', `/api/sessions/${chat.id}/messages`, { text: '#silent' });
  await waitFor(async () => (await state()).sessions.find((s) => s.id === chat.id).status === 'running');
  const busy = await h.api('POST', '/api/git/checkout', { cwd: repo, branch: 'feature/local' });
  assert.equal(busy.status, 409);
  assert.match(busy.body.error, /сейчас работает агент/);
  await h.api('POST', `/api/sessions/${chat.id}/stop`);
  await waitFor(async () => (await state()).sessions.find((s) => s.id === chat.id).pid === null);
});
