import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';

const original = 'Реализуй изменение TTL по СА и SDD.';
const conflict = 'TTL 30 в СА и TTL 60 в SDD';
const input = { sources: [], criteria: ['Сохранить согласованный TTL'], workspaceIds: ['repo'] };

function fixture() {
  const session = { id: 'lead', atRoot: true, cwd: process.cwd(), workflow: { harness: true, intent: 'implement-description' } };
  const store = { db: {}, commitDb() {} };
  const messages = [];
  const sessions = {
    find: () => session,
    messages: () => messages,
    update: (_, patch) => Object.assign(session, patch),
  };
  const create = () => createNativeWorkflow({
    store, sessions, config: {},
    workspaces: () => [{ id: 'repo', isGit: true, path: process.cwd() }],
    taskFor: () => null,
  });
  const deliver = (flow, item) => {
    messages.push({ kind: 'user', from: item.from, text: item.text, queueId: item.id, ...(item.answerTo ? { answerTo: item.answerTo } : {}) });
    return flow.beginTurn(session, [item]);
  };
  return { session, create, deliver, messages };
}

async function blockedFixture() {
  const f = fixture();
  const workflow = f.create();
  await f.deliver(workflow, { id: 'q-original', from: 'user', text: original });
  await workflow.prepare(f.session, { ...input, conflict });
  return { ...f, workflow };
}

test('retries, agent reports and repeated user text keep a reported conflict blocked after restart', async () => {
  const { session, create, deliver, workflow } = await blockedFixture();
  await assert.rejects(() => workflow.prepare(session, input), { status: 409 });
  const restarted = create();
  restarted.recover();
  await deliver(restarted, { id: 'q-agent', from: 'writer', text: 'TTL 30, начинаю.' });
  await deliver(restarted, { id: 'q-replay', from: 'user', text: original, recorded: true });
  await deliver(restarted, { id: 'q-repeat', from: 'user', text: '  Реализуй изменение TTL  по СА и SDD. ' });
  for (const [index, text] of ['Как статус?', 'Продолжай.'].entries()) {
    assert.match(await deliver(restarted, { id: 'q-status-' + index, from: 'user', text }), /ждёт вашего решения/);
  }
  assert.equal(session.nativeWorkflow.revision, 1);
  assert.equal(session.nativeWorkflow.phase, 'blocked');
  await assert.rejects(() => restarted.prepare(session, input), { status: 409 });
  await deliver(restarted, { id: 'q-new', from: 'user', text: 'Уточнение: принимаем TTL 30 по СА.' });
  assert.equal(session.nativeWorkflow.revision, 2);
  assert.equal(session.nativeWorkflow.phase, 'preparing');
  await restarted.prepare(session, input);
  assert.equal(session.nativeWorkflow.phase, 'implementing');
});

test('only an addressed human answer to a current question releases the conflict', async () => {
  const { session, deliver, workflow, messages } = await blockedFixture();
  messages.push(
    { id: 'old', kind: 'question', at: 1, question: { answeredBy: 'user', answer: 'Старая версия', answeredAt: 2 } },
    { id: 'worker', kind: 'question', at: Date.now(), question: { answeredBy: 'coordinator', answer: 'Выбираю TTL 60', answeredAt: Date.now() } },
    { id: 'status', kind: 'question', at: Date.now(), question: { answeredBy: 'user', answer: 'Статус?', answeredAt: Date.now() } },
  );
  await deliver(workflow, { id: 'q-forward', from: 'user', text: 'Старая версия', answerTo: 'old' });
  assert.equal(session.nativeWorkflow.phase, 'blocked');
  await assert.rejects(() => workflow.prepare(session, input), { status: 409 });

  messages.push({ id: 'decision', kind: 'question', at: Date.now(), question: { answeredBy: 'user', answer: 'TTL 30', answeredAt: Date.now() } });
  await workflow.prepare(session, input); // same-turn replies do not enqueue a new turn
  assert.equal(session.nativeWorkflow.revision, 2);
  assert.equal(session.nativeWorkflow.phase, 'implementing');
});
