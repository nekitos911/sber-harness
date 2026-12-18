import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { globalAgentPath } from '../server/index.js';

function fixture(t) {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-directories-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'root');
  fs.mkdirSync(root);
  return { tmp, root };
}

test('global agent directories and shipped targets share the runtime root without creating files', t => {
  const { root, tmp } = fixture(t);
  const skill = 'harness-orchestration/SKILL.md';
  assert.equal(globalAgentPath(root, './local/commands'), path.join(root, 'local/commands'));
  assert.equal(globalAgentPath(root, 'local/skills', skill), path.join(root, 'local/skills', skill));
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(globalAgentPath(root, tmp, skill), path.join(tmp, skill));
  assert.equal(globalAgentPath(root, '~/skills'), path.join(os.homedir(), 'skills'));
  assert.throws(() => globalAgentPath('.', 'commands'), { status: 400 });
  for (const dir of ['../outside', 'local/../other', '..\\outside', 'D:relative']) {
    assert.throws(() => globalAgentPath(root, dir), { status: 409 });
  }
});

test('relative agent paths reject linked parents, dangling links and linked shipped files', t => {
  const { root, tmp } = fixture(t);
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(root, 'skills'));
  fs.symlinkSync(outside, path.join(root, 'skills', 'harness-orchestration'), 'junction');
  assert.throws(() => globalAgentPath(path.join(root, 'skills', 'harness-orchestration'), 'commands'), { status: 400 });
  const target = () => globalAgentPath(root, 'skills', 'harness-orchestration/SKILL.md');
  assert.throws(target, { status: 409 });
  fs.rmdirSync(outside);
  assert.throws(target, { status: 409 });
  const file = path.join(tmp, 'original');
  fs.writeFileSync(file, 'original');
  fs.linkSync(file, path.join(root, 'full-task-harness.md'));
  assert.throws(() => globalAgentPath(root, '.', 'full-task-harness.md'), { status: 409 });
});
