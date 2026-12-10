import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as git from '../server/git.js';
import { gitIn, makeRepo, rmrf, tmpDir } from './helpers.js';

test('staged excluded paths block the commit and leave the entire index intact', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const repo = makeRepo(path.join(dir, 'repo'));
  fs.mkdirSync(path.join(repo, 'tools'));
  fs.writeFileSync(path.join(repo, 'tools', 'notes.log'), 'local');
  fs.writeFileSync(path.join(repo, 'README.md'), 'ready');
  gitIn(repo, 'add', '-A');
  const before = gitIn(repo, 'write-tree');
  const head = gitIn(repo, 'rev-parse', 'HEAD');
  await assert.rejects(git.commit(path.join(repo, 'tools'), 'work', [], ['*.log'], { staged: true }), { status: 409 });
  assert.equal(gitIn(repo, 'write-tree'), before);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), head);
  gitIn(repo, 'restore', '--staged', '--', 'tools/notes.log');
  await git.commit(repo, 'work', [], ['*.log'], { staged: true });
  assert.equal(gitIn(repo, 'show', '--format=', '--name-only', 'HEAD'), 'README.md');
});

test('concurrent requests for the same branch reuse the same worktree', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const repo = makeRepo(path.join(dir, 'repo'));
  const [a, b] = await Promise.all([git.addWorktree(repo, { branch: 'feature/a' }), git.addWorktree(repo, { branch: 'feature/a' })]);
  assert.equal(path.resolve(a.path), path.resolve(b.path));
  assert.equal((await git.worktrees(repo)).length, 2);
});
