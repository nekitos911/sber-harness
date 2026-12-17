import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { gitIn, makeRepo, rmrf, tmpDir, startTestServer, waitFor } from './helpers.js';
import { captureLocalCommit, reconcileLocalCommit } from '../server/verified-commit-result.js';
import { failedMutation } from '../server/turn-mutations.js';

test('real ACP turn can continue after a confirmed commit with an erroneous receipt', async t => {
  const cwd = makeRepo(tmpDir());
  fs.writeFileSync(path.join(cwd, 'proof-fixture.txt'), 'fixture');
  gitIn(cwd, 'add', 'proof-fixture.txt');
  gitIn(cwd, 'commit', '-qm', 'before');
  const before = gitIn(cwd, 'rev-parse', 'HEAD');
  const h = await startTestServer({ agents: { fixture: { launcher: 'mock', transport: 'acp', approvalMode: 'auto',
    command: [process.execPath, path.resolve('test/fixtures/acp-commit-proof.mjs')], env: { COMMIT_PROOF_DIR: cwd } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: cwd });
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', workspaceId: ws.id, cwd, prompt: 'Commit the fixture' });
  const s = await waitFor(async () => {
    const row = (await h.api('GET', '/api/state')).body.sessions.find(x => x.id === chat.id);
    return row?.turnCount && !row.turnClosing && row.status !== 'running' && row;
  });
  assert.equal(gitIn(cwd, 'rev-parse', 'HEAD^'), before);
  assert.equal(s.status, 'idle');
  assert.ok(!s.interrupted);
  const messages = (await h.api('GET', '/api/sessions/' + s.id + '/messages')).body;
  assert.ok(messages.some(m => m.kind === 'system' && m.text.includes('Git подтвердил локальный коммит')));
});

test('a local commit is reconciled only against a fresh matching HEAD and a clean checkout', async t => {
  const cwd = makeRepo(tmpDir());
  t.after(() => rmrf(cwd));
  const begin = command => {
    const tool = { id: 'step', status: 'running', name: 'run_shell_command', input: { command } };
    const turn = { tools: new Map([[tool.id, { tool }]]) };
    return { tool, turn, pending: captureLocalCommit(turn, tool, cwd) };
  };
  const check = ({ turn, tool }) => {
    Object.assign(tool, { status: 'error', exitCode: 1 });
    return reconcileLocalCommit(turn, cwd);
  };
  const command = 'echo Task 102 update > ".git/message.txt" && git commit -F ".git/message.txt"';
  const matching = begin(command), other = begin('git commit -m "another task"'), dirty = begin(command);
  await Promise.all([matching.pending, other.pending, dirty.pending]);
  assert.equal(await check(begin(command)), null);
  fs.appendFileSync(path.join(cwd, 'README.md'), 'updated');
  gitIn(cwd, 'commit', '-am', 'Task 102 update');
  const head = gitIn(cwd, 'rev-parse', 'HEAD');
  assert.equal(await check(matching), head);
  assert.equal(failedMutation(matching.turn), undefined);
  assert.equal(failedMutation(matching.turn, false), matching.tool);
  assert.equal(await check(other), null);
  fs.appendFileSync(path.join(cwd, 'README.md'), 'pending');
  assert.equal(await check(dirty), null);
  for (const unsafe of [command + ' && git push', command.replace('&&', '&'), command.replace('commit', 'commit --amend'),
    command.replace('message.txt', 'wrong.txt'), 'git -C other commit -m "Task 102 update"', 'git push origin main']) {
    assert.equal(begin(unsafe).pending, undefined);
  }
});
