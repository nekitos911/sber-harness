import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../server/index.js';
import { CODE_ROOT } from '../server/config.js';
import { continuationCheckpoint, continuationEvidence, continuationPrompt } from '../server/chat-continuation.js';
import { makeRepo, tmpDir, rmrf, waitFor } from './helpers.js';

for (const acp of [true, false]) test(`explicit branch survives restart and reaches the ${acp ? 'ACP prompt' : 'headless argv without Git'}`, async t => {
  const root = tmpDir();
  const cwd = path.join(root, 'проект');
  const extra = path.join(root, 'отдельные материалы');
  const argv = path.join(root, 'argv.jsonl');
  const configFile = path.join(root, 'harness.config.json');
  fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
  fs.mkdirSync(extra);
  if (acp) makeRepo(cwd);
  else fs.mkdirSync(cwd);
  const env = { MOCK_AGENT_STATE_DIR: root, MOCK_AGENT_ARGV_FILE: argv };
  const start = () => startServer({
    port: 0, configFile, dataDir: path.join(root, 'data'),
    configOverrides: {
      defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: false },
      integrations: { tasks: { enabled: false }, pr: { enabled: false } },
      agents: { mock: { modelsDiscovery: null, history: { dirs: [] }, env,
        ...(acp && { transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')] }) } },
    },
  });
  let server = await start();
  t.after(async () => { await server.close(); rmrf(root); });
  const api = async (route, body) => {
    const res = await fetch(server.url + '/api/' + route, {
      method: body ? 'POST' : 'GET', headers: { 'x-harness-token': server.token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.ok(res.ok, data.error);
    return data;
  };
  const session = async id => (await api('state')).sessions.find(s => s.id === id);
  const messages = id => api(`sessions/${id}/messages`);
  const send = (id, text) => api(`sessions/${id}/messages`, { text, manualSend: true });
  const branch = id => api(`sessions/${id}/continue-in-new-chat`, { branch: true });
  const idle = (id, turn) => waitFor(async () => {
    const s = await session(id);
    return s.turnCount === turn && !s.turnClosing && s.status === 'idle' && s;
  }, { what: `turn ${turn} in ${id}` });
  const prompts = s => acp
    ? JSON.parse(fs.readFileSync(path.join(root, 'acp-' + s.externalSessionId + '.json'))).history
    : fs.readFileSync(argv, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(row => row.env.HARNESS_SESSION_ID === s.id).map(row => row.argv[row.argv.indexOf('-p') + 1]);

  const goal = 'Сверь схему заказа';
  const revision = 'Оставь старый формат';
  const progress = acp ? 'Fixture model summary' : 'Hello from mock agent';
  const queued = 'Только старая очередь';
  const source = await api('sessions', {
    kind: 'chat', agent: 'mock', cwd, approvalMode: 'auto', includeDirs: [extra], prompt: goal + ' token=hidden-goal',
  });
  const prior = await idle(source.id, 1);
  await send(source.id, revision + (acp ? '\n#simulate-mutation commit completed' : ''));
  await idle(source.id, 2);
  if (acp) {
    await send(source.id, '#terminated Неизвестный результат');
    await waitFor(async () => (await session(source.id)).acpRecovery?.state === 'required');
    await send(source.id, queued);
  } else {
    await send(source.id, '#busy continuation 1 ' + queued);
    await waitFor(async () => (await session(source.id)).startRetryAt);
    await api(`sessions/${source.id}/cancel-retry`, {});
  }
  const original = await messages(source.id);
  const child = await branch(source.id);
  assert.equal(child.externalSessionId, null);
  assert.deepEqual(child.queue, []);
  assert.ok((await messages(child.id))[0].text.includes(goal));
  assert.deepEqual((await messages(child.id))[0].branchSource, {
    sessionId: source.id, turn: child.branchedFrom.turn, queued: 1,
  });
  await server.close();
  server = await start();
  assert.equal((await session(child.id)).externalSessionId, null);
  const fresh = 'Проверь оставшийся шаг';
  await send(child.id, fresh);
  const first = await idle(child.id, 1);
  const [prompt] = prompts(first);
  assert.ok(prompt.includes(fresh));
  assert.ok(prompt.includes(cwd));
  assert.ok(prompt.includes(goal), 'the first provider request contains the original goal');
  assert.ok(prompt.includes(revision));
  assert.ok(prompt.includes(progress));
  assert.doesNotMatch(prompt, /hidden-goal|Только старая очередь/);
  assert.doesNotMatch(JSON.stringify([child, await messages(child.id)]), /hidden-goal/);
  assert.notEqual(first.externalSessionId, prior.externalSessionId);
  assert.deepEqual(first.includeDirs, []);
  assert.notEqual(first.approvalMode, source.approvalMode);
  assert.equal(first.taskId, null);
  if (acp) {
    assert.match(prompt, /simulated-recovery-effects.txt/);
    assert.match(prompt, /run_shell_command/);
    assert.match(prompt, /Неизвестный результат/);
    assert.equal(fs.readFileSync(path.join(cwd, 'simulated-recovery-effects.txt'), 'utf8'), 'commit\n');
  } else assert.match(prompt, /Git/);
  assert.deepEqual((await messages(child.id)).filter(m => m.kind === 'user').map(m => m.text), [fresh]);
  await send(child.id, 'Следующий вопрос');
  assert.ok(!prompts(await idle(child.id, 2))[1].includes(goal));
  const grandchild = await branch(child.id);
  await api(`sessions/${grandchild.id}/restart`, {});
  await send(grandchild.id, 'Что осталось выяснить?');
  const [again] = prompts(await idle(grandchild.id, 1));
  for (const text of [goal, revision, fresh, 'Следующий вопрос']) assert.ok(again.includes(text), text);
  assert.doesNotMatch(again, /hidden-goal|Только старая очередь/);
  assert.ok((await session(source.id)).queue[0].text.includes(queued));
  assert.deepEqual((await messages(source.id)).map(m => m.id), original.map(m => m.id));
  if (!acp) {
    const separate = await branch(child.id);
    await api(`sessions/${separate.id}/task`, { ref: 'DEMO-772', rename: false });
    await send(separate.id, 'Открой другую карточку');
    const [other] = prompts(await idle(separate.id, 1));
    assert.ok(other.includes('Открой другую карточку') && !other.includes(goal));
  }
});

test('bounded branch evidence excludes drafts, foreign work, secrets and raw tool data', () => {
  const cwd = path.resolve('project');
  const session = { id: 'source', cwd, turnCount: 3, taskId: 'original',
    planProgress: { turn: 3, steps: [{ status: 'completed', text: 'Обновить схему' }, { status: 'pending', text: 'Проверить сборку' }] },
    queue: [{ id: 'retry', from: 'user', text: 'do-not-copy' }] };
  const tree = { cwd, root: null, changes: [], observedAt: Date.now() };
  const large = '💡"\\@#'.repeat(3000);
  const messages = [
    { kind: 'user', id: 'goal', text: 'Начало ' + large + ' конец. password="do-not-copy"' },
    ...Array.from({ length: 60 }, (_, i) => ({ kind: 'user', id: 'm' + i, text: large + ' правка ' + i })),
    { kind: 'question', question: { text: 'Куда?', answer: 'В локальный файл', answeredBy: 'user' } },
    ...Array.from({ length: 6 }, () => ({ kind: 'assistant', text: large + ' готово' })),
    { kind: 'assistant', text: 'Исправлено. Bearer do-not-copy\n-----BEGIN PRIVATE KEY-----\ndo-not-copy\n-----END PRIVATE KEY-----' },
    { kind: 'tool', tool: { name: 'write_file', status: 'ok', input: { file_path: 'changes.md', content: 'do-not-copy' } } },
    { kind: 'tool', tool: { name: 'write_file', status: 'ok', input: { file_path: '../do-not-copy' } } },
    { kind: 'tool', tool: { name: 'publish', status: 'running', input: { command: 'do-not-copy' } } },
    ...Array.from({ length: 300 }, () => ({ kind: 'tool', tool: { name: 'read_file', status: 'ok', output: 'do-not-copy' } })),
    ...[{ sessionId: 'other' }, { taskId: 'different' }, { turn: 4 }, { from: 'harness' }, { agentMessage: {} },
      { deliveryState: 'queued' }, { deliveryState: 'cancelled' }, { queueId: 'retry' }, { planDelivery: true }, { imported: true }]
      .map(extra => ({ kind: 'user', text: 'do-not-copy', ...extra })),
    { kind: 'question', question: { answer: 'do-not-copy', answerDelivery: 'queued' } },
    { kind: 'system', text: 'do-not-copy' },
    { kind: 'thought', text: 'do-not-copy' },
  ];
  const snapshot = continuationCheckpoint(session, messages, tree);
  const summary = continuationEvidence(snapshot);
  assert.ok(!JSON.stringify(snapshot).includes('do-not-copy'));
  assert.ok(summary.length <= 11000 && summary.isWellFormed());
  for (const phrase of ['Начало', 'конец', 'правка 59', 'В локальный файл', 'Исправлено', 'Проверить сборку',
    'Обновить схему', 'changes.md', 'publish', 'Не повторяй']) assert.ok(summary.includes(phrase), phrase);
  const branch = { id: 'child', continuation: snapshot, cwd, branchedFrom: { sessionId: 'source', turn: 3 } };
  assert.ok(continuationPrompt(branch, '/command').startsWith('/command\n'));
  const prompt = continuationPrompt(branch, 'current');
  assert.ok(prompt.length <= 11000 && prompt.isWellFormed());
  assert.doesNotMatch(prompt, /[@#]/);
  const legacy = { ...branch, continuation: { ...snapshot, notes: undefined } };
  assert.equal(continuationPrompt(legacy, 'current'), 'current', 'legacy queue previews were not separated from the goal');
  for (const change of [{ branchedFrom: null }, { branchedFrom: { sessionId: 'source', turn: 2 } },
    { cwd: path.resolve('other') }, { taskId: 'different' }, { workRoute: { taskId: 'different' } }, { parentId: 'owner' }]) {
    const other = { ...branch, ...change };
    assert.equal(continuationPrompt(other, 'current'), 'current');
    assert.equal(continuationCheckpoint(other, [], tree).goalExcerpt, null);
  }
});
