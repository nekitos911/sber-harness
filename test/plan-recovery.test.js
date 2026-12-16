import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

for (const savedQueue of [true, false]) test('restart reconciles stored plan attempts with ' + (savedQueue ? 'a saved queue' : 'an empty queue'), async (t) => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const config = {
    defaultAgent: 'mock', agents: { mock: { modelsDiscovery: null } }, mcpServersFrom: null,
    integrations: { tasks: { enabled: false } }, history: { adopt: false }, recovery: { autoResume: true },
    workspaces: { repos: [repo] }, orchestration: { askWaitMin: 0, maxActiveWorkers: 1, subagentRetention: 'keep' },
  };
  const h = await startTestServer(config);
  let running = h.srv;
  t.after(async () => { if (running !== h.srv) await running.close(); await h.close(); rmrf(root); });
  let api = h.api;
  const state = async () => (await api('GET', '/api/state')).body;
  const session = async (id) => (await state()).sessions.find(s => s.id === id);
  const tool = (id, name, args) => api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const open = async () => (await api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const messages = async (id) => (await api('GET', '/api/sessions/' + id + '/messages')).body;
  const { id: workspaceId } = (await state()).workspaces.find(w => w.isGit);
  const node = (id, goal, dependencies = [], access = 'read') => ({ id, goal, dependencies, workspaceId, access, acceptance: ['checked'] });
  const owner = await open();
  const first = [
    node('accepted', '#done accepted'),
    node('question', '#ask Which revision?'),
    node('unknown', '#ask Check external result?'),
    node('stopped', '#ask Do not restart this worker'),
  ];
  assert.equal((await tool(owner, 'submit_plan', { nodes: first })).status, 200);
  const plan = async () => (await tool(owner, 'plan_status', {})).body;
  const planNode = async (id) => (await plan()).nodes.find(node => node.id === id);
  const bound = (id) => waitFor(async () => (await planNode(id))?.sessionId, { what: id + ' is attached' });
  const accepted = await bound('accepted');
  await waitFor(async () => (await planNode('accepted')).state === 'accepted');
  const questionId = await bound('question');
  const unknown = await bound('unknown');
  const stopped = await bound('stopped');
  const question = await waitFor(async () => (await messages(questionId)).find(m => m.kind === 'question'));
  const unknownQuestion = await waitFor(async () => (await messages(unknown)).find(m => m.kind === 'question'));
  await waitFor(async () => { const s = await session(unknown); return s?.waitingFor === 'answer' && !s.pid && s.status === 'idle'; });
  const receiptMessage = 'effect-without-known-result';
  const uncertain = await api('POST', '/api/sessions/' + unknown + '/messages', { text: 'External operation from the fixture', clientMessageId: receiptMessage });
  assert.equal(uncertain.body.receipt.state, 'queued');
  await waitFor(async () => (await session(stopped))?.waitingFor === 'answer');
  assert.equal((await api('POST', '/api/sessions/' + stopped + '/stop')).status, 200);
  const blockerOwner = await open();
  const blocker = (await tool(blockerOwner, 'worker_start', { spec: '#hang 60000', worktree: 'new-child', name: 'recovery-blocker' })).body.id;
  try {
    await waitFor(async () => (await session(blocker))?.pid);
    const revised = await tool(owner, 'revise_plan', { revision: 1, nodes: [...first,
      node('safe', '#ask Recovered writer question?', ['accepted'], 'write'),
      node('independent', '#done independent', ['accepted']),
      node('after-question', '#done after answer', ['question']),
      node('after-unknown', '#done must stay pending', ['unknown']),
    ] });
    assert.equal(revised.status, 200, JSON.stringify(revised.body));
    const safe = await bound('safe');
    const safeBefore = await session(safe);
    assert.equal(safeBefore.turnCount, 0);
    const unknownBefore = await session(unknown);
    await h.srv.close();
    const file = path.join(h.dataDir, 'db.json');
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'));
    const writer = persisted.sessions.find(s => s.id === safe);
    const [queued] = writer.queue.splice(0, 1);
    if (savedQueue) {
      assert.equal(queued.clientMessageId, undefined);
      Object.assign(writer, { status: 'running', pid: null, turnCount: 1 });
      fs.writeFileSync(path.join(h.dataDir, 'transcripts', safe + '.json'), JSON.stringify([
        { id: 'm_recorded_writer', queueId: queued.id, kind: 'user', text: queued.text, from: queued.from, at: queued.at, turn: 1 },
      ]));
    }
    const stoppedWorker = persisted.sessions.find(s => s.id === stopped);
    const stoppedTurn = stoppedWorker.turnCount;
    const other = persisted.sessions.find(s => s.id === unknown);
    const submitted = other.queue.splice(other.queue.findIndex(q => q.clientMessageId === receiptMessage), 1)[0];
    assert.equal(submitted.clientMessageId, receiptMessage);
    // Model a crash at two durable checkpoints, without asking a live provider to repeat an effect.
    persisted.headlessInFlight = {
      ...persisted.headlessInFlight,
      ...(savedQueue ? { [safe]: { stage: 'preparing', turn: 1, items: [queued] } } : {}),
      [unknown]: { stage: 'dispatching', turn: unknownBefore.turnCount + 1, items: [submitted] },
      [stopped]: { stage: 'preparing', turn: stoppedTurn + 1, items: [{ id: 'q_stopped', from: 'user', text: 'Do not dispatch after Stop', at: Date.now() }] },
    };
    fs.writeFileSync(file, JSON.stringify(persisted));
    running = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: config });
    api = async (method, tail, body, headers = {}) => {
      const response = await fetch(running.url + tail, { method, headers: { 'x-harness-token': running.token, 'content-type': 'application/json', ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() };
    };
    await api('POST', '/api/sessions/' + blocker + '/stop');
    await waitFor(async () => (await session(safe))?.waitingFor === 'answer', { what: 'the original writer consumes its recovered queue' });
    await waitFor(async () => (await planNode('independent')).state === 'accepted');
    assert.equal((await planNode('accepted')).sessionId, accepted);
    assert.equal((await session(accepted)).turnCount, 1);
    assert.equal((await planNode('safe')).sessionId, safe);
    assert.equal((await session(safe)).cwd, safeBefore.cwd);
    assert.equal((await session(safe)).plan.attemptId, safeBefore.plan.attemptId);
    const restoredMessages = await messages(safe);
    if (savedQueue) assert.deepEqual(restoredMessages.filter(m => m.queueId === queued.id).map(m => m.id), ['m_recorded_writer']);
    else {
      const notice = restoredMessages.filter(m => m.clientMessageId === `plan-continue-${safeBefore.plan.attemptId}-${safe}`);
      assert.equal(notice.length, 1);
      assert.match(notice[0].text, /Принятая зависимость accepted: accepted/);
      assert.match(notice[0].text, /ревизия 2/);
      assert.equal(restoredMessages.some(m => m.queueId === queued.id), false);
    }
    assert.equal((await planNode('unknown')).recovery, 'unknown');
    const recovery = await api('GET', '/api/recovery');
    assert.ok(recovery.body.sessions.some(s => s.id === unknown && s.reason === 'unknown_result'));
    const receipt = await api('GET', '/api/sessions/' + unknown + '/delivery/' + receiptMessage);
    assert.equal(receipt.body.receipt.state, 'unknown_delivery');
    assert.equal((await planNode('after-unknown')).state, 'pending');
    assert.equal((await session(unknown)).turnCount, unknownBefore.turnCount);
    assert.equal((await planNode('stopped')).state, 'cancelled');
    assert.equal((await session(stopped)).status, 'stopped');
    assert.equal((await session(stopped)).turnCount, stoppedTurn);
    assert.equal((await planNode('question')).recovery, 'question');
    const reply = await api('POST', '/api/sessions/' + questionId + '/answer', { questionId: question.id, expectedTurn: question.turn, answer: '#hang 5000' });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    await waitFor(async () => (await session(questionId))?.turnCount === question.turn + 1);
    const acceptedReply = await tool(questionId, 'worker_done', { status: 'done', summary: 'Addressed answer',
      attemptId: (await session(questionId)).plan.attemptId, criteria: ['checked'] });
    assert.equal(acceptedReply.status, 200, JSON.stringify(acceptedReply.body));
    await waitFor(async () => (await planNode('after-question')).state === 'accepted');
    assert.equal((await messages(questionId)).find(m => m.id === question.id).question.answered, true);
    assert.equal((await state()).sessions.filter(s => s.plan?.nodeId === 'safe').length, 1);
    const cannotResume = await api('POST', '/api/recovery/resume', { sessionIds: [unknown] });
    assert.deepEqual(cannotResume.body.resumed, []);
    const reconciledReply = await api('POST', '/api/sessions/' + unknown + '/answer', {
      questionId: unknownQuestion.id, expectedTurn: unknownQuestion.turn, answer: 'External result remains unknown',
    });
    assert.equal(reconciledReply.status, 200, JSON.stringify(reconciledReply.body));
    assert.equal((await session(unknown)).turnCount, unknownBefore.turnCount);
    const reconciled = await api('POST', '/api/recovery/resume', { sessionIds: [unknown] });
    assert.deepEqual(reconciled.body.resumed, [unknown]);
    await waitFor(async () => (await messages(unknown)).some(m => m.turn > unknownBefore.turnCount && m.text?.includes('Сверь изменения рабочего дерева')));
    assert.equal((await planNode('unknown')).recovery, 'unknown');
    assert.equal((await planNode('after-unknown')).state, 'pending');
    assert.ok((await session(unknown)).queue.some(m => m.answerTo === unknownQuestion.id));
    assert.equal((await api('GET', '/api/sessions/' + unknown + '/delivery/' + receiptMessage)).body.receipt.state, 'unknown_delivery');
  } finally { await api('POST', '/api/sessions/' + blocker + '/stop').catch(() => {}); }
});

test('headless input without a client ID has a durable pre-spawn checkpoint', async t => {
  const root = tmpDir();
  const config = { defaultAgent: 'mock', agents: { mock: { modelsDiscovery: null } },
    mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: true } };
  const h = await startTestServer(config);
  t.after(async () => { await h.close(); rmrf(root); });
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root });
  const file = path.join(h.dataDir, 'db.json');
  const checkpoints = [];
  const rename = fs.renameSync;
  const observe = t.mock.method(fs, 'renameSync', (source, destination) => {
    rename(source, destination);
    if (destination === file) {
      const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
      const flight = snapshot.headlessInFlight?.[chat.id];
      if (flight && checkpoints.at(-1)?.stage !== flight.stage) checkpoints.push(flight);
    }
  });
  const text = 'Original headless input';
  try {
    assert.equal((await h.api('POST', '/api/sessions/' + chat.id + '/messages', { text })).status, 200);
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.some(s => s.id === chat.id && s.turnCount === 1 && s.status === 'idle'));
  } finally { observe.mock.restore(); }
  assert.deepEqual(checkpoints.map(flight => flight.stage), ['preparing', 'dispatching']);
  assert.ok(checkpoints[0].items[0].id);
  assert.equal(checkpoints[0].items[0].clientMessageId, undefined);
  assert.equal(checkpoints[0].items[0].text, text);
  assert.equal(checkpoints[1].items[0].id, checkpoints[0].items[0].id);
});
