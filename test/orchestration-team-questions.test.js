import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t, names, askWaitMin = 1) {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'team'));
  const h = await startTestServer({ orchestration: { askWaitMin, maxParallelWorkers: 5 } });
  const cleanup = { beforeClose: null };
  t.after(async () => { await cleanup.beforeClose?.(); await h.close(); rmrf(root); });
  const workspaceId = (await h.api('POST', '/api/workspaces', { path: repo })).body.id;
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const tools = (caller, name, args = {}) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': caller });
  const history = async (id) => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const state = async () => (await h.api('GET', '/api/state')).body.sessions;
  const plan = async () => (await tools(owner, 'plan_status')).body;
  const node = async (id) => (await plan()).nodes.find((item) => item.id === id);
  const list = async (caller = owner) => (await tools(caller, 'question_list')).body;
  const begin = async () => {
    const nodes = names.map(([id, goal, dependencies]) => ({
      id, goal, dependencies, workspaceId, access: 'read', acceptance: ['confirmed fact'],
    }));
    const response = await tools(owner, 'submit_plan', { nodes });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return nodes;
  };
  const restart = async () => {
    await h.srv.close();
    const srv = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: {
      defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, orchestration: { askWaitMin },
      agents: { mock: { modelsDiscovery: null } },
    } });
    cleanup.beforeClose = () => srv.close();
    return async (method, route, body, caller) => {
      const res = await fetch(srv.url + route, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json',
        ...(caller ? { 'x-harness-session': caller } : {}) }, body: body && JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
  };
  return { h, owner, tools, history, state, plan, node, list, begin, restart };
}

const answerArgs = (q, revision, answer) => ({
  session_id: q.sessionId, question_id: q.id, expected_turn: q.turn, plan_revision: revision, answer,
});

test('a live coordination question uses the held MCP answer without polling or a stale queued turn', async t => {
  const x = await setup(t, [['writer', 'Collect the report #hang 60000']]);
  await x.begin();
  const worker = await waitFor(async () => (await x.state()).find(s => s.parentId === x.owner && s.status === 'running' && s.turnCount));
  const sent = await x.tools(worker.id, 'ask', { question: 'Where should the report go?', answer_authority: 'coordination' });
  assert.equal(sent.status, 200);
  assert.ok(sent.body.waitMs > 0 && sent.body.waitMs <= 120000);
  const question = (await x.list()).find(item => item.id === sent.body.questionId);
  assert.deepEqual(question.reply, { question_id: question.id, session_id: worker.id, expected_turn: question.turn, plan_revision: 1 });
  assert.equal((await x.tools(x.owner, 'answer_question', { ...question.reply, expected_turn: question.turn + 1, answer: 'stale' })).status, 409);
  const wait = x.h.api('GET', '/api/agent/ask_wait?questionId=' + question.id + '&timeoutMs=5000', undefined, { 'x-harness-session': worker.id });
  const answer = { question_id: question.id, answer: 'Keep in temp' };
  const response = await x.tools(x.owner, 'answer_question', answer);
  assert.equal(response.body.state, 'completed', JSON.stringify(response.body));
  assert.equal((await wait).body.answer, answer.answer);
  assert.equal((await x.tools(x.owner, 'answer_question', answer)).body.duplicate, true);
  assert.equal((await x.history(worker.id)).filter(m => m.answerTo === question.id).length, 1);
  assert.equal((await x.state()).find(s => s.id === worker.id).queued, 0);
});

test('a revised plan keeps a coordination question on the same attempt and rejects stale replies', async t => {
  const x = await setup(t, [['writer', 'Collect the report #hang 60000'], ['next', 'Read it', ['writer']]]);
  const nodes = await x.begin();
  const worker = await waitFor(async () => (await x.state()).find(s => s.parentId === x.owner && s.status === 'running' && s.turnCount));
  const sent = await x.tools(worker.id, 'ask', { question: 'Where to send?', answer_authority: 'coordination' });
  const question = async () => (await x.list()).find(item => item.id === sent.body.questionId);
  const original = await question();
  nodes[1].goal = 'Read it twice';
  assert.equal((await x.tools(x.owner, 'revise_plan', { revision: 1, nodes })).status, 200);
  const answer = (caller, reply) => x.tools(caller, 'answer_question', { ...reply, answer: 'Keep in temp' });
  assert.equal((await answer(x.owner, original.reply)).status, 409);
  const current = await question();
  assert.equal(current.reply.plan_revision, 2);
  const replay = await x.tools(worker.id, 'ask', { question: 'Where to send?', answer_authority: 'coordination' });
  assert.equal(replay.body.questionId, sent.body.questionId);
  assert.equal((await answer(worker.id, current.reply)).status, 403);
  assert.equal((await answer(x.owner, current.reply)).body.state, 'completed');
  assert.equal((await answer(x.owner, { question_id: current.id })).body.duplicate, true);
  assert.equal((await x.tools(x.owner, 'worker_stop', { session_id: worker.id })).body.stopped, true);
  await waitFor(async () => (await x.node('writer')).state === 'cancelled');
  nodes[0].goal = 'Collect another report #done ready';
  assert.equal((await x.tools(x.owner, 'revise_plan', { revision: 2, nodes })).status, 200);
  assert.equal((await answer(x.owner, { question_id: current.id })).status, 409);
});

test('a revised plan keeps the original goal when an accepted node is copied from plan_status', async t => {
  const x = await setup(t, [['a', 'Read ' + 'данные '.repeat(50) + '#done checked'], ['b', 'Check outputs #fail']]);
  const nodes = await x.begin();
  await waitFor(async () => (await x.node('a')).state === 'accepted' && (await x.node('b')).state === 'failed');
  const accepted = await x.node('a');
  assert.notEqual(accepted.goal, nodes[0].goal);
  const revised = await x.tools(x.owner, 'revise_plan', { revision: 1, nodes: [
    { ...nodes[0], goal: accepted.goal }, { ...nodes[1], goal: 'Check again #done ok' },
  ] });
  assert.equal(revised.status, 200);
  assert.equal(revised.body.nodes[0].state, 'accepted');
  assert.equal(revised.body.nodes[0].attemptId, accepted.attemptId);
});

test('busy coordinator sees one evidence wake and answers only the dependent asking worker', async (t) => {
  const x = await setup(t, [
    ['fact', 'Read repository contract #slow #done cache.rev: catalog-v2'],
    ['asker', 'Use contract #ask-technical cache.rev fact Which cache revision?'],
    ['human', 'Confirm publishing policy #ask Publish production changes?|yes|no'],
    ['dependent', 'Finalize test #done targeted downstream work', ['asker']],
  ]);
  assert.equal((await x.h.api('POST', '/api/sessions/' + x.owner + '/messages', { text: '#hang 30000' })).status, 200);
  await waitFor(async () => (await x.state()).find((s) => s.id === x.owner)?.pid);
  await x.begin();
  const [q, consent] = await waitFor(async () => {
    const list = await x.list();
    const q = list.find((entry) => entry.authority?.kind === 'technical');
    const consent = list.find((entry) => entry.authority?.kind === 'user');
    return q && consent && [q, consent];
  });
  const replay = await x.tools(q.sessionId, 'ask', { question: q.text, answer_authority: 'technical',
    fact_key: q.authority.key, source_nodes: q.authority.sourceNodes });
  assert.equal(replay.body.questionId, q.id);
  assert.equal((await x.tools(x.owner, 'answer_question', answerArgs(consent, 1, 'yes'))).status, 403);
  assert.equal((await x.tools(x.owner, 'answer_question', answerArgs(q, 1, 'made-up'))).status, 409);
  assert.equal((await x.node('dependent')).state, 'pending');
  await waitFor(async () => (await x.node('fact')).state === 'accepted');
  const source = await x.node('fact');
  const inspected = (await x.tools(x.owner, 'worker_inspect', { session_id: source.sessionId })).body;
  assert.equal(inspected.report.summary, 'cache.rev: catalog-v2');
  const ownerBusy = (await x.state()).find((s) => s.id === x.owner);
  assert.ok(ownerBusy.pid && ownerBusy.queued >= 1, 'the evidence wake is queued while the coordinator is busy');
  const answer = answerArgs(q, 1, 'catalog-v2');
  const [first, repeat] = await Promise.all([x.tools(x.owner, 'answer_question', answer), x.tools(x.owner, 'answer_question', answer)]);
  assert.deepEqual([first.status, repeat.status], [200, 200]);
  await waitFor(async () => (await x.node('dependent')).state === 'accepted', { what: 'the addressed answer resumes asker and its dependency' });
  assert.equal((await x.list()).find((entry) => entry.id === consent.id).state, 'pending');
  assert.equal((await x.history(q.sessionId)).filter((m) => m.answerTo === q.id).length, 1);
  assert.equal((await x.history(consent.sessionId)).filter((m) => m.answerTo).length, 0);
  const decision = (await x.list(consent.sessionId)).find((entry) => entry.id === q.id).decision;
  assert.equal(decision.answer, 'catalog-v2');
  assert.equal(decision.answeredBy, x.owner);
  assert.equal(decision.revision, 1);
  assert.equal(decision.sources[0].sessionId, source.sessionId);
  assert.equal(decision.sources[0].attemptId, inspected.plan.attemptId);
});

test('contradictory reports never authorize an answer; STOP blocks descendants and a stale revision is rejected', async (t) => {
  const x = await setup(t, [
    ['a', 'Read version A #slow #done cache.rev: catalog-v2'],
    ['b', 'Read version B #slow #done cache.rev: catalog-v3'],
    ['asker', 'Use contract #ask-technical cache.rev a,b Which cache revision?'],
    ['dependent', 'Finalize #done downstream must not run', ['asker']],
  ], 0);
  const nodes = await x.begin();
  const q = await waitFor(async () => (await x.list()).find((entry) => entry.authority?.kind === 'technical'));
  await waitFor(async () => (await x.node('a')).state === 'accepted' && (await x.node('b')).state === 'accepted');
  assert.equal((await x.tools(x.owner, 'answer_question', answerArgs(q, 1, 'catalog-v2'))).status, 409);
  assert.equal((await x.tools(x.owner, 'answer_question', answerArgs(q, 1, 'catalog-v3'))).status, 409);
  assert.equal((await x.list()).find((entry) => entry.id === q.id).state, 'pending');
  assert.equal((await x.tools(x.owner, 'worker_stop', { session_id: q.sessionId })).body.stopped, true);
  await waitFor(async () => (await x.node('dependent')).state === 'blocked');
  assert.equal((await x.node('dependent')).sessionId, undefined);
  assert.equal((await x.node('asker')).state, 'cancelled');
  assert.equal((await x.tools(x.owner, 'worker_inspect', { session_id: q.sessionId })).body.report, null);
  const revised = await x.tools(x.owner, 'revise_plan', { revision: 1, nodes: nodes.map((node) =>
    node.id === 'asker' ? { ...node, goal: 'Use contract #ask-technical cache.rev b Which new cache revision?' } : node) });
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  const next = await waitFor(async () => (await x.list()).find((entry) => entry.id !== q.id && entry.authority?.kind === 'technical'));
  assert.equal(next.authority.revision, 2);
  assert.equal((await x.tools(x.owner, 'answer_question', answerArgs(q, 1, 'catalog-v2'))).status, 409);
  assert.equal((await x.tools(x.owner, 'answer_question', answerArgs(next, 1, 'catalog-v3'))).status, 409);
  assert.equal((await x.tools(x.owner, 'answer_question', answerArgs(next, 2, 'catalog-v3'))).status, 200);
  assert.equal((await x.list()).find((entry) => entry.id === next.id).decision.revision, 2);
});

test('a technical question and its evidence survive restart without an extra coordinator wake', async (t) => {
  const x = await setup(t, [
    ['fact', 'Read saved API contract #done cache.rev: catalog-v2'],
    ['asker', 'Use contract #ask-technical cache.rev fact Which cache revision?'],
  ], 0);
  await x.begin();
  const q = await waitFor(async () => (await x.list()).find((entry) => entry.authority?.kind === 'technical'));
  const ready = () => x.history(x.owner).then((messages) => messages.filter((m) =>
    m.teamIntent === 'question' && m.agentMessage?.questionId === q.id));
  await waitFor(async () => (await ready()).length === 1);
  await waitFor(async () => !(await x.state()).some((s) => s.pid));
  const api = await x.restart();
  const after = await api('POST', '/api/agent/question_list', {}, x.owner);
  assert.equal(after.body.find((entry) => entry.id === q.id).state, 'pending');
  const input = answerArgs(q, 1, 'catalog-v2');
  const answered = await api('POST', '/api/agent/answer_question', input, x.owner);
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal((await api('POST', '/api/agent/answer_question', input, x.owner)).body.duplicate, true);
  const resumed = await waitFor(async () => {
    const messages = (await api('GET', '/api/sessions/' + q.sessionId + '/messages')).body;
    return messages.filter((m) => m.answerTo === q.id).length === 1 && messages;
  });
  assert.match(resumed.find((m) => m.answerTo === q.id).text, /catalog-v2/);
  const ownerHistory = (await api('GET', '/api/sessions/' + x.owner + '/messages')).body;
  assert.equal(ownerHistory.filter((m) => m.teamIntent === 'question' && m.agentMessage?.questionId === q.id).length, 1);
});


test('parked question turns leave a dispatch slot for the queued source', async (t) => {
  const x = await setup(t, [
    ['first', 'Use contract #ask-technical cache.rev fact Which cache revision?'],
    ['second', 'Use contract #ask-technical cache.rev fact Which cache revision?'],
    ['third', 'Use contract #ask-technical cache.rev fact Which cache revision?'],
    ['fact', 'Read saved API contract #done cache.rev: catalog-v2'],
  ]);
  await x.begin();
  const source = await waitFor(async () => {
    const node = await x.node('fact');
    return node.state === 'accepted' && node;
  }, { what: 'the fact source starts despite three parked questions' });
  assert.equal((await x.tools(x.owner, 'worker_inspect', { session_id: source.sessionId })).body.report.summary, 'cache.rev: catalog-v2');
  assert.equal((await x.list()).filter((row) => row.state === 'pending').length, 3);
});

test('a cascaded dependency failure delivers one addressed technical wake across ticks and restart', async t => {
  const x = await setup(t, [
    ['gate', 'Wait for the gate\n#hang 30000'],
    ['fact', 'Read repository contract #done cache.rev: catalog-v2', ['gate']],
    ['asker', 'Use contract #ask-technical cache.rev fact Which cache revision?'],
  ], 0);
  const nodes = await x.begin();
  const q = await waitFor(async () => (await x.list()).find(entry => entry.authority?.kind === 'technical'));
  // The asker can start before its independent sibling is admitted.
  const gate = await waitFor(async () => (await x.state()).find(s => s.parentId === x.owner &&
    s.plan?.nodeId === 'gate' && s.status === 'running' && s.turnCount > 0),
    { what: 'the gate worker to start before stopping its turn' });
  const stop = await x.tools(x.owner, 'worker_stop', { session_id: gate.id });
  assert.equal(stop.body.stopped, true, JSON.stringify(stop.body));
  await waitFor(async () => (await x.node('fact')).state === 'blocked');
  assert.equal((await x.node('fact')).sessionId, undefined);
  const addressed = async () => (await x.history(x.owner)).filter(m =>
    m.teamIntent === 'question' && m.agentMessage?.questionId === q.id);
  const wakes = await waitFor(async () => {
    const messages = await addressed();
    return messages.length && messages;
  }, { timeout: 3000, what: 'the addressed unresolved evidence notification' });
  assert.equal(wakes[0].agentMessage.subtype, 'technical_evidence_unresolved');
  assert.equal((await x.tools(x.owner, 'submit_plan', { nodes })).status, 200);
  assert.equal((await x.list()).find(entry => entry.id === q.id).state, 'pending');
  assert.equal((await x.tools(x.owner, 'answer_question', answerArgs(q, 1, 'catalog-v2'))).status, 409);
  assert.equal((await addressed()).length, 1);
  await waitFor(async () => !(await x.state()).some(s => s.pid));
  const api = await x.restart();
  const questions = (await api('POST', '/api/agent/question_list', {}, x.owner)).body;
  assert.equal(questions.find(entry => entry.id === q.id).state, 'pending');
  const history = (await api('GET', '/api/sessions/' + x.owner + '/messages')).body;
  assert.equal(history.filter(m => m.teamIntent === 'question' && m.agentMessage?.questionId === q.id).length, 1);
});
