import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentGit } from '../server/agent-git.js';

test('a repeated PR instruction waits for its own turn and checks the requested branch pair', async () => {
  const session = { id: 's_example', kind: 'chat', agent: 'mock', gitChat: true, cwd: process.cwd(), turnCount: 1 };
  const history = [];
  const sent = [];
  const outcomes = [];
  const api = createAgentGit({
    config: { git: { defaultBase: 'develop' }, agents: { mock: {} }, integrations: { pr: {} } },
    sessions: { list: () => [session], find: () => session, messages: () => history, deliver: (_, item) => sent.push(item) },
    tasks: {}, samePath: (a, b) => a === b, gitSuggest: async () => ({ branch: 'feature/demo', base: 'develop' }),
    notify() {},
  });
  let observed = null;
  const input = { cwd: session.cwd, branch: 'feature/demo', base: 'develop', title: 'Update', prLookup: async () => observed };
  const job = { step() {}, fail: (error) => outcomes.push({ error }), done: (value) => outcomes.push(value) };
  await api.gitViaAgent('pr', input, job);
  history.push({ kind: 'user', text: sent[0].text, clientMessageId: 'earlier-request', turn: 1 },
    { kind: 'assistant', text: 'RESULT: https://code.example/PR/1', turn: 1 });
  api.settleGitRequests(session, false);
  await new Promise(setImmediate);
  assert.deepEqual(outcomes, []);
  session.turnCount++;
  history.push({ ...sent[0], kind: 'user', turn: 2 },
    { kind: 'assistant', turn: 2, text: 'RESULT: https://code.example/PR/1' });
  api.settleGitRequests(session, false);
  await new Promise(setImmediate);
  assert.match(outcomes[0].error, /не подтвердил/);
  await api.gitViaAgent('pr', input, job);
  assert.notEqual(sent[0].clientMessageId, sent[1].clientMessageId);
  session.turnCount++;
  history.push({ ...sent[1], kind: 'user', turn: 3 });
  observed = 'https://code.example/PR/2';
  api.settleGitRequests(session, false);
  await new Promise(setImmediate);
  assert.deepEqual(outcomes[1], { ok: true, url: observed });

  for (const op of ['pr', 'push']) {
    const previous = outcomes.length;
    await api.gitViaAgent(op, input, job);
    session.turnCount++;
    history.push({ ...sent.at(-1), kind: 'user', turn: session.turnCount },
      { kind: 'assistant', turn: session.turnCount, text: 'RESULT: ERROR проверка не завершена' });
    api.settleGitRequests(session, false);
    await new Promise(setImmediate);
    assert.equal(outcomes.length, previous + 1);
    assert.deepEqual(outcomes.at(-1), { error: 'проверка не завершена' });
  }
});
