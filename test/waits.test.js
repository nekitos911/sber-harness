import assert from 'node:assert/strict';
import { test } from 'node:test';
import path from 'node:path';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { startServer } from '../server/index.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const tools = (h, sid, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': sid });
const history = async (h, sid) => (await h.api('GET', '/api/sessions/' + sid + '/messages')).body;
const session = async (h, sid) => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === sid);
const create = async (h, prompt) => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', prompt })).body;
const workerWait = (h, parent, child, token, timeoutMs = 0) => h.api('GET', '/api/agent/worker_wait?sessionId=' + child + '&timeoutMs=' + timeoutMs, undefined, { 'x-harness-session': parent, ...(token ? { 'x-harness-token': token } : {}) });

const config = { defaultAgent: 'mock', agents: { mock: { modelsDiscovery: null, maxStarting: 1 } }, mcpServersFrom: null, history: { adopt: false } };
async function restart(h, configOverrides) {
  await h.srv.close();
  const srv = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides });
  return { srv, dataDir: h.dataDir, configFile: h.configFile, async api(method, route, data, headers = {}) {
    const r = await fetch(srv.url + route, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json', ...headers }, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: r.status, body: await r.json() };
  } };
}

test('an addressed question releases sibling waits and the lost poll can be retried', async () => {
  const h = await startTestServer({ ...config, orchestration: { askWaitMin: 1 } });
  try {
    const parent = await create(h);
    const branch = await tools(h, parent.id, 'worker_run', { spec: '#slow #done sibling complete' });
    assert.equal(branch.status, 200);
    const branchPoll = workerWait(h, parent.id, branch.body.sessionId, undefined, 12000);
    const child = await tools(h, parent.id, 'worker_run', { spec: '#ask Which branch?' });
    assert.equal(child.status, 200);
    const childPoll = workerWait(h, parent.id, child.body.sessionId, undefined, 12000);
    const q = await waitFor(async () => (await history(h, child.body.sessionId)).find((m) => m.kind === 'question'));
    const sibling = await session(h, branch.body.sessionId);
    assert.equal(sibling.status, 'running');
    assert.equal(sibling.report ?? null, null);
    const lease = deriveMcpToken(h.srv.token, sibling.id, sibling.mcpLease.id);
    const siblingHeaders = { 'x-harness-session': sibling.id, 'x-harness-token': lease };
    assert.equal((await h.api('POST', '/api/agent/whoami', {}, siblingHeaders)).status, 200);
    assert.equal((await workerWait(h, sibling.id, child.body.sessionId, lease)).status, 403);
    assert.equal((await h.api('POST', '/api/agent/question_list', {}, siblingHeaders)).body.length, 0);
    assert.equal((await h.api('POST', '/api/agent/answer_question', { session_id: child.body.sessionId, question_id: q.id, expected_turn: q.turn, answer: 'wrong actor' }, siblingHeaders)).status, 403);
    const first = await childPoll;
    assert.equal(first.body.status, 'asked');
    const again = await workerWait(h, parent.id, child.body.sessionId);
    assert.deepEqual(again.body, first.body);
    const released = await branchPoll;
    assert.equal(released.body.status, 'background');
    assert.deepEqual((await workerWait(h, parent.id, branch.body.sessionId)).body, released.body);
    assert.equal((await history(h, parent.id)).filter((m) => m.question?.originQuestionId === q.id).length, 1);
    const another = await create(h);
    const handoff = { to: another.id, body: 'Owner-directed handoff' };
    assert.equal((await h.api('POST', '/api/agent/send_message', handoff, siblingHeaders)).status, 403);
    assert.equal((await history(h, another.id)).length, 0);
    assert.equal((await h.api('POST', '/api/agent/send_message', handoff)).status, 200);
    await waitFor(async () => (await history(h, another.id)).some((m) => m.kind === 'user' && m.text === handoff.body));
    assert.equal((await tools(h, another.id, 'answer_question', { session_id: child.body.sessionId, question_id: q.id, expected_turn: q.turn, answer: 'wrong actor' })).status, 403);
    assert.equal((await tools(h, parent.id, 'answer_question', { session_id: child.body.sessionId, question_id: q.id, expected_turn: q.turn, answer: 'develop' })).status, 200);
    await waitFor(async () => (await session(h, branch.body.sessionId))?.report?.summary === 'sibling complete');
  } finally { await h.close(); }
});

test('Stop clears a blocking question on an idle worker without recording consent', async () => {
  const h = await startTestServer();
  try {
    const parent = await create(h);
    const child = await tools(h, parent.id, 'worker_run', { spec: '#ask Continue deployment?' });
    assert.equal(child.status, 200);
    const id = child.body.sessionId;
    await waitFor(async () => {
      const current = await session(h, id);
      return current.status === 'idle' && current.waitingFor === 'answer';
    });
    const q = (await history(h, id)).find((m) => m.kind === 'question');
    const stopped = await tools(h, parent.id, 'worker_stop', { session_id: id });
    assert.deepEqual(stopped.body, { stopped: true });
    const closed = (await history(h, id)).find((m) => m.id === q.id).question;
    assert.equal(closed.resolved, 'cancelled');
    assert.equal(closed.answer ?? null, null);
    assert.equal((await session(h, id)).waitingFor, null);
    assert.equal((await workerWait(h, parent.id, id)).body.status, 'stopped');
    assert.equal((await history(h, parent.id)).find((m) => m.question?.originQuestionId === q.id).question.resolved, 'cancelled');
  } finally { await h.close(); }
});

test('restart keeps the original blocking deadline and expires the question without consent', async () => {
  const configOverrides = { ...config, orchestration: { askWaitMin: 0.06 } };
  const h = await startTestServer(configOverrides);
  let restarted;
  try {
    const child = await create(h);
    const asked = await tools(h, child.id, 'ask', { question: 'Go ahead?' });
    const id = asked.body.questionId;
    const before = (await history(h, child.id)).find((m) => m.id === id);
    assert.ok(before.questionDeadlineAt > Date.now());
    restarted = await restart(h, configOverrides);
    assert.deepEqual((await restarted.api('GET', '/api/agent/ask_wait?questionId=' + id + '&timeoutMs=0', undefined, { 'x-harness-session': child.id })).body, { done: true, answer: null });
    assert.equal((await session(restarted, child.id)).waitingFor, 'answer');
    const after = await waitFor(async () => (await history(restarted, child.id)).find((m) => m.id === id && m.question.resolved === 'expired'), { timeout: 6500 });
    assert.equal(after.questionDeadlineAt, before.questionDeadlineAt);
    assert.equal(after.question.answer ?? null, null);
  } finally { await restarted?.srv.close(); await h.close(); }
});

test('native ACP question expires without submit and a queued user message can run', async () => {
  const h = await startTestServer({ ...config, orchestration: { askWaitMin: 0.06 }, agents: { ...config.agents, acpwait: {
    launcher: 'mock', transport: 'acp', approvalMode: 'default', approvalModes: ['default'],
    command: [process.execPath, path.join(process.cwd(), 'scripts', 'mock-acp-agent.js')],
  } } });
  try {
    const created = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpwait', prompt: '#ask' });
    assert.equal(created.status, 200);
    const id = created.body.id;
    const q = await waitFor(async () => {
      if ((await session(h, id)).waitingFor === 'answer') return (await history(h, id)).find((m) => m.kind === 'question');
    });
    const text = 'Separate input after the question';
    assert.equal((await h.api('POST', '/api/sessions/' + id + '/messages', { text, deliveryMode: 'queue' })).status, 200);
    const messages = await waitFor(async () => {
      const current = await session(h, id);
      const all = await history(h, id);
      return current.status === 'idle' && all.some((m) => m.kind === 'user' && m.text === text) && all;
    }, { timeout: 10000, what: 'native cancellation and subsequent input' });
    const closed = messages.find((m) => m.id === q.id).question;
    assert.equal(closed.resolved, 'expired');
    assert.equal(closed.answer ?? null, null);
    assert.ok(!messages.some((m) => m.text?.includes('вопрос: submit')));
    assert.equal(messages.filter((m) => m.kind === 'user' && m.text === text).length, 1);
  } finally { await h.close(); }
});

test('restart hands off a missed coordinator poll once and preserves the question for an owner answer', async () => {
  const options = { ...config, orchestration: { askWaitMin: 0 } };
  const h = await startTestServer(options);
  let live;
  try {
    const parent = await create(h);
    const child = await tools(h, parent.id, 'worker_run', { spec: '#ask Select a branch?' });
    assert.equal(child.status, 200);
    const id = child.body.sessionId;
    const q = await waitFor(async () => {
      const childSession = await session(h, id);
      return childSession.status === 'idle' && childSession.pendingQuestion;
    });
    live = await restart(h, options);
    const wakeCount = async (server) => (await history(server, parent.id)).filter((m) => m.kind === 'user' && m.from === id && m.agentMessage?.questionId === q.id).length;
    await waitFor(async () => await wakeCount(live) === 1 && (await session(live, parent.id)).status === 'idle');

    const polled = await tools(live, parent.id, 'worker_run', { spec: '#ask Second branch?' });
    assert.equal(polled.status, 200);
    const polledId = polled.body.sessionId;
    await waitFor(async () => (await session(live, polledId)).pendingQuestion);
    const first = await workerWait(live, parent.id, polledId);
    assert.equal(first.body.status, 'asked');

    live = await restart(live, options);
    assert.deepEqual((await workerWait(live, parent.id, polledId)).body, first.body);
    assert.equal((await history(live, parent.id)).filter((m) => m.kind === 'user' && m.from === polledId && m.agentMessage?.kind === 'question').length, 0);
    assert.equal((await session(live, id)).waitingFor, 'answer');
    assert.equal(await wakeCount(live), 1);
    assert.equal((await history(live, parent.id)).filter((m) => m.question?.originQuestionId === q.id).length, 1);
    const answer = { session_id: id, question_id: q.id, expected_turn: q.turn, answer: 'develop' };
    assert.equal((await live.api('POST', '/api/agent/answer_question', answer)).status, 200);
    assert.equal((await live.api('POST', '/api/agent/answer_question', answer)).status, 200);
    await waitFor(async () => (await history(live, id)).some((m) => m.answerTo === q.id));
    assert.equal((await history(live, id)).filter((m) => m.answerTo === q.id).length, 1);
  } finally { await live?.srv.close(); await h.close(); }
});

test('a blocked caller cannot start another synchronous wait and can resolve a managed question after restart', async () => {
  const options = { ...config, orchestration: { askWaitMin: 0 } };
  const root = tmpDir();
  const h = await startTestServer(options);
  let live;
  try {
    const repo = makeRepo(path.join(root, 'repo'));
    const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
    const parent = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
    const plan = await tools(h, parent.id, 'submit_plan', { nodes: [
      { id: 'read', goal: 'Inspect #ask Which revision?', access: 'read', workspaceId: ws.id, acceptance: ['read'] },
    ] });
    assert.equal(plan.status, 200);
    const worker = await waitFor(async () => {
      const state = (await h.api('GET', '/api/state')).body;
      return state.sessions.find((s) => s.plan?.planId === plan.body.id && s.status === 'idle' && s.pendingPlanQuestions?.length);
    }, { what: 'managed worker waiting for its answer' });
    const [q] = worker.pendingPlanQuestions;
    const mirror = (await history(h, parent.id)).find((m) => m.question?.originQuestionId === q);
    const blocked = await create(h);
    await tools(h, blocked.id, 'ask', { question: 'Confirm the goal?' });
    const loop = await tools(h, blocked.id, 'worker_run', { spec: 'Would start a new synchronous wait' });
    assert.equal(loop.status, 409);
    assert.match(loop.body.error, /блокирующий вопрос/);
    assert.equal((await h.api('GET', '/api/state')).body.sessions.some((s) => s.parentId === blocked.id), false);
    const decision = await tools(h, parent.id, 'ask', { question: 'Can the parent close its own question?' });
    assert.equal((await h.api('POST', '/api/sessions/' + parent.id + '/stop')).status, 200);
    assert.equal((await history(h, parent.id)).find((m) => m.id === decision.body.questionId).question.resolved, 'cancelled');
    assert.ok(!(await history(h, parent.id)).find((m) => m.question?.originQuestionId === q).question.answered);
    live = await restart(h, options);
    assert.deepEqual((await session(live, worker.id)).pendingPlanQuestions, [q]);
    const answer = { session_id: worker.id, question_id: q, expected_turn: mirror.question.originTurn, answer: 'develop' };
    assert.equal((await tools(live, parent.id, 'answer_question', answer)).status, 403);
    assert.equal((await live.api('POST', '/api/agent/answer_question', answer)).status, 200);
    assert.deepEqual((await session(live, worker.id)).pendingPlanQuestions, []);
    assert.equal((await session(live, worker.id)).plan.attemptId, worker.plan.attemptId);
    await waitFor(async () => (await history(live, worker.id)).some((m) => m.answerTo === q));
  } finally { await live?.srv.close(); await h.close(); rmrf(root); }
});
