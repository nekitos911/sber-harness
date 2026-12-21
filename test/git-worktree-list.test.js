import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { worktrees } from '../server/git.js';
import { gitIn, tmpDir, rmrf } from './helpers.js';

test('worktree listing checks linked metadata asynchronously and notices replacements', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const repo = path.join(dir, 'main');
  const linked = path.join(dir, 'linked');
  gitIn(dir, 'init', '-q', '-b', 'main', repo);
  gitIn(repo, 'worktree', 'add', '--orphan', '-b', 'topic', linked);
  const marker = path.join(linked, '.git');
  const pointer = fs.readFileSync(marker);
  const opens = t.mock.method(fs, 'openSync');
  const list = await worktrees(repo);
  assert.deepEqual(list.map(w => w.branch), ['main', 'topic']);
  assert.notEqual(list[1].available, false);
  assert.ok(!opens.mock.calls.some(call => call.arguments[0] === marker));
  fs.truncateSync(marker);
  fs.writeFileSync(marker, 'gitdir: ../main/.git\n', { flag: 'r+' });
  assert.equal((await worktrees(repo))[1].available, false);
  fs.writeFileSync(marker, pointer, { flag: 'r+' });
  assert.notEqual((await worktrees(repo))[1].available, false);
});
