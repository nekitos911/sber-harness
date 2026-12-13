import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { failedMutation, recordGitResult } from '../server/turn-mutations.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const provider = fileURLToPath(new URL('./fixtures/git-retry.mjs', import.meta.url));
const failedCommit = ['git add -A && git commit -F - <<"EOF"\nОписание\nEOF', 1];
const commit = ['git add -A && git commit -F .git\\HARNESS_COMMIT_MSG.txt', 0];
const push = ['git push origin master', 0];
const status = ['git status --short --branch', 0];

async function attempt(t, transport, steps) {
  const cwd = tmpDir();
  const agent = { launcher: 'mock', transport, command: [process.execPath, provider], env: { TEST_TOOL_STEPS: JSON.stringify(steps) } };
  const h = await startTestServer({ agents: { fixture: agent }, recovery: { autoResume: true } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
  const route = '/api/sessions/' + chat.id;
  const clientMessageId = 'test-commit-retry';
  const send = () => h.api('POST', route + '/messages', { text: 'Сохрани изменения', clientMessageId });
  assert.equal((await send()).status, 200);
  const state = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
  const session = await waitFor(async () => {
    const s = await state();
    return s.turnCount && !s.turnClosing && !s.executionQueued && s.status !== 'running' && s;
  });
  const messages = (await h.api('GET', route + '/messages')).body;
  const receipt = (await h.api('GET', route + '/delivery/' + clientMessageId)).body.receipt;
  assert.equal(messages.filter(m => m.tool).length, steps.length);
  assert.equal(messages.find(m => m.clientMessageId === clientMessageId)?.deliveryState, receipt.state);
  return { session, receipt, messages, state, send };
}

for (const transport of ['acp', 'headless']) {
  test('успешный повтор commit после ошибки heredoc не требует восстановления — ' + transport, async t => {
    const steps = [failedCommit, [{ path: '.git\\HARNESS_COMMIT_MSG.txt' }, 0, 'write_file'], commit, push, status];
    const { session, receipt, messages, send, state } = await attempt(t, transport, steps);
    assert.deepEqual(messages.filter(m => m.tool).map(m => m.tool.status), ['error', 'ok', 'ok', 'ok', 'ok']);
    assert.equal(receipt.state, 'completed');
    assert.equal(session.status, 'idle');
    assert.ok(!session.interrupted && !session.acpRecovery && !session.startBlocked);
    assert.ok(!messages.some(m => m.text?.includes('Ход прервался')));
    assert.equal((await send()).body.receipt.state, 'completed');
    assert.equal((await state()).turnCount, 1);
  });

  test('третья попытка commit и push успешна в одном ходе — ' + transport, async t => {
    const steps = [failedCommit, ['git commit -F missing.txt', 128], commit, [push[0], 1], [push[0], 1], push, status];
    const { session, receipt, messages } = await attempt(t, transport, steps);
    assert.equal(session.turnCount, 1);
    assert.equal(session.status, 'idle');
    assert.equal(receipt.state, 'completed');
    assert.equal(messages.filter(m => m.tool?.status === 'error').length, 4);
    assert.ok(!session.interrupted && !session.acpRecovery && !session.startBlocked);
  });
}

test('успешный повтор push именно в ту же ветку закрывает ошибку', async t => {
  const { session, receipt } = await attempt(t, 'acp', [[push[0], 1], push, status]);
  assert.equal(receipt.state, 'completed');
  assert.ok(!session.interrupted);
});

test('push в другую ветку и status не подтверждают первую отправку, в диагностике видна причина', async t => {
  const { session, receipt } = await attempt(t, 'acp', [[push[0], 1], ['git push origin another', 0], status]);
  assert.equal(receipt.state, 'unknown_delivery');
  assert.equal(session.interrupted?.reason, 'unknown_result');
  assert.match(session.interrupted.lastActivity, /git push origin master/);
});

// Model actual call order separately from result order. No processes are started here.
function calls() {
  const turn = { tools: new Map() };
  const start = (command, input = {}, name = 'run_shell_command') => {
    const message = { tool: { id: String(turn.tools.size), name, input: { command, ...input }, status: 'running' } };
    turn.tools.set(message.tool.id, message);
    return (exitCode, fields = {}, confirmed = true) => {
      message.tool = { ...message.tool, status: exitCode ? 'error' : 'ok', exitCode, ...fields };
      recordGitResult(turn, message, confirmed);
      return message.tool;
    };
  };
  return { turn, start };
}

test('квитанция повтора проверяет каталог, ветку, режим и явное завершение команды', () => {
  for (const [command, input, code = 0, fields, confirmed] of [
    ['git status --short --branch'], ['git commit -m "fix"'], ['git push upstream master'], ['git push origin HEAD:another'],
    ['git -C other push origin master'], ['git push --dry-run origin master'], ['git push origin master || true'],
    ['echo git push origin master'], [push[0], { cwd: 'other' }], [push[0], { directory: 'other' }],
    [push[0], { background: true }], [push[0], {}, null], [push[0], {}, 0, { stillRunning: true }],
    [push[0], {}, 0, { bgShell: { state: 'running' } }], [push[0], {}, 0, {}, false],
  ]) {
    const { turn, start } = calls();
    const original = start(push[0])(1);
    start(command, input)(code, fields, confirmed);
    assert.equal(failedMutation(turn), original, command);
  }
});

test('параллельный вызов не повторяет ошибку, а успешная команда не подтверждает оборванный ход', () => {
  const { turn, start } = calls();
  const fail = start('git commit -m "первая попытка"');
  const concurrent = start('git commit -m "параллельно"');
  const error = fail(1);
  concurrent(0);
  assert.equal(failedMutation(turn), error);
  start('git commit --amend -m "другая операция"')(0);
  assert.equal(failedMutation(turn), error);
  start(commit[0])(0);
  assert.equal(failedMutation(turn), undefined);
  assert.equal(failedMutation(turn, false), error);
  const later = start(push[0])(1);
  assert.equal(failedMutation(turn), later);
});

test('ошибка публикации и неясный результат внешнего сервиса сохраняются независимо от commit', () => {
  const { turn, start } = calls();
  const external = start('', { id: 'one' }, 'mcp__test__git_create_pull_request')(1);
  const rejected = start(push[0])(1);
  start(failedCommit[0])(1);
  start(commit[0])(0);
  assert.equal(failedMutation(turn), rejected);
  start(push[0])(0);
  assert.equal(failedMutation(turn), external);
});

test('число неудачных команд не ограничивает исправления агентом', () => {
  const { turn, start } = calls();
  for (let i = 0; i < 10; i++) start('git -C "project a" commit -F msg' + i)(1);
  start('git -C "project b" commit -m "fix"')(0);
  assert.ok(failedMutation(turn));
  start('git -C "project a" commit -m "fix"')(0);
  assert.equal(failedMutation(turn), undefined);
});
