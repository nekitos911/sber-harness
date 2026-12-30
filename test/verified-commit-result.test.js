import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { gitIn, makeRepo, rmrf, tmpDir, startTestServer, waitFor } from './helpers.js';
import { captureLocalCommit, reconcileLocalCommit, publishedCommit } from '../server/verified-commit-result.js';
import { failedMutation } from '../server/turn-mutations.js';
import { createStore } from '../server/store.js';
import { createSessions } from '../server/sessions.js';
import { loadConfig } from '../server/config.js';

for (const outcome of ['success', 'rejected']) test('post-commit check with a later push: ' + outcome, async t => {
  const root = tmpDir();
  const cwd = makeRepo(path.join(root, 'checkout'));
  const remote = path.join(root, 'origin.git');
  gitIn(cwd, 'init', '--bare', '-q', remote);
  gitIn(cwd, 'remote', 'add', 'origin', remote);
  gitIn(cwd, 'branch', '-M', 'main');
  gitIn(cwd, 'push', '-q', 'origin', 'main');
  const before = gitIn(cwd, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(cwd, 'proof-fixture.txt'), 'unrelated');
  const h = await startTestServer({ agents: { fixture: { launcher: 'mock', transport: 'acp', approvalMode: 'auto',
    command: [process.execPath, path.resolve('test/fixtures/acp-commit-proof.mjs')],
    env: { COMMIT_PROOF_DIR: cwd, COMMIT_PROOF_PUBLISH: outcome } } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: cwd });
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', workspaceId: ws.id, cwd, prompt: 'Commit and publish' });
  const s = await waitFor(async () => {
    const row = (await h.api('GET', '/api/state')).body.sessions.find(x => x.id === chat.id);
    return row?.turnCount && !row.turnClosing && row.status !== 'running' && row;
  });
  const messages = (await h.api('GET', '/api/sessions/' + s.id + '/messages')).body;
  const head = gitIn(cwd, 'rev-parse', 'HEAD');
  assert.equal(gitIn(cwd, 'rev-parse', 'HEAD^'), before);
  assert.equal(gitIn(cwd, 'rev-parse', 'origin/main'), outcome === 'success' ? head : before);
  assert.equal(messages.filter(m => m.tool?.exitCode === 1).length, outcome === 'success' ? 1 : 2);
  if (outcome === 'rejected') {
    assert.equal(s.interrupted?.reason, 'unknown_result');
    assert.ok(!messages.some(m => m.kind === 'system' && m.text.includes(head.slice(0, 12))));
    return;
  }
  assert.equal(s.status, 'idle');
  assert.ok(!s.interrupted);
  assert.ok(messages.some(m => m.kind === 'system' && m.text.includes(head.slice(0, 12)) && m.text.includes('origin/main')));
  assert.ok(!messages.some(m => m.systemInfo === 'operation-review'));
  const steps = messages.filter(m => m.tool);
  const [created, sent] = structuredClone(steps);
  const read = structuredClone(sent);
  read.tool.id = 'check';
  const shell = (row, command, output) => {
    row.tool.input.command = command;
    row.tool.output = 'Command: ' + command + '\nDirectory: (root)\nOutput: ' + output +
      '\nError: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: (none)';
  };
  shell(sent, 'git push origin main', 'updated');
  shell(read, 'git ls-remote origin refs/heads/main', head + '\trefs/heads/main');
  assert.ok(!await publishedCommit([created, sent], cwd));
  assert.equal((await publishedCommit([created, sent, read], cwd))?.head, head);
  shell(read, 'git ls-remote origin refs/heads/main', before + '\trefs/heads/main');
  assert.ok(!await publishedCommit([...steps, read], cwd));
  for (const [index, patch] of [[0, { execution: false }], [0, { unconfirmed: true }],
    [0, { outputTruncated: true }], [1, { exitCode: 1 }], [1, { timedOut: true }],
    [1, { output: steps[1].tool.output.replace(head, before) }]]) {
    const copy = structuredClone(steps);
    Object.assign(copy[index].tool, patch);
    assert.ok(!await publishedCommit(copy, cwd));
  }
  for (const extra of [' && git push origin other', ' && git reset --hard', ' && npm test',
    ' && git show --output=copy.txt', ' || git status', ' && git commit --amend']) {
    const [a, b] = structuredClone(steps);
    a.tool.output = a.tool.output.replace(a.tool.input.command, a.tool.input.command + extra);
    a.tool.input.command += extra;
    assert.ok(!await publishedCommit([a, b], cwd), extra);
  }
  // Recover a completed turn of the previous release, without sending a
  // message, touching the remote, or resuming unrelated work.
  const dataDir = path.join(root, 'recorded');
  const config = loadConfig({ root, dataDir, configFile: h.configFile, overrides: {
    defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: false },
  } });
  const store = createStore(dataDir);
  const id = s.id;
  const activity = steps[0].tool.input.command;
  const old = { id, kind: 'chat', agent: 'mock', workspaceId: ws.id, cwd, transport: 'acp', role: 'solo',
    status: 'error', turnCount: 1, queue: [], errorKind: 'turn', lastAcpTurn: { turn: 1, stopReason: 'end_turn' },
    interrupted: { at: 1, reason: 'unknown_result', lastActivity: 'run_shell_command ' + activity.slice(0, 160) + '…' } };
  store.db.workspaces.push({ id: ws.id, path: cwd, name: 'checkout' });
  store.db.sessions.push(old);
  (store.db.deliveryBySession ??= {})[id] = { 'm:request-1': { id: 'queued', clientMessageId: 'request-1', state: 'completed' } };
  const add = row => store.putMessage(id, { turn: 1, sessionId: id, at: 1, ...row });
  add({ id: 'request', kind: 'user', text: 'Publish', from: 'user', clientMessageId: 'request-1', queueId: 'queued', deliveryState: 'completed' });
  steps.forEach(add);
  add({ id: 'answer', kind: 'assistant', text: 'Done' });
  add({ id: 'notice', kind: 'system', systemInfo: 'operation-review', text: 'Check the outcome' });
  const sessions = createSessions({ store, config, bus: { send() {} }, getUrl: () => '', issueAgentToken: () => 'fixture' });
  try {
    fs.renameSync(remote, remote + '-offline');
    await sessions.resumeRuns();
    assert.equal(old.status, 'idle');
    assert.equal(old.turnCount, 1);
    assert.equal(store.messages(id).length, 5);
    assert.ok(store.messages(id).at(-1).text.includes(head.slice(0, 12)));
    assert.equal(gitIn(cwd, 'rev-parse', 'HEAD'), head);
    gitIn(cwd, 'update-ref', 'refs/remotes/origin/main', before);
    assert.ok(!await publishedCommit(steps, cwd));
  } finally { await sessions.close(); store.close(); }
});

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
