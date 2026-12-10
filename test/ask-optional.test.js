import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { startServer } from '../server/index.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('mock keeps working after optional asks and addressed results survive restart without duplicate delivery', async () => {
  const root = tmpDir();
  const dataDir = path.join(root, 'data');
  const configFile = path.join(root, 'harness.config.json');
  fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
  process.env.MOCK_AGENT_STATE_DIR = path.join(root, 'mock');
  let server;
  const start = () => startServer({
    port: 0, dataDir, configFile,
    configOverrides: { defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } } },
  });
  const api = async (method, endpoint, body) => {
    const response = await fetch(server.url + endpoint, {
      method, headers: { 'x-harness-token': server.token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    server = await start();
    const chat = (await api('POST', '/api/sessions', {
      kind: 'chat', agent: 'mock', cwd: root,
      prompt: '#ask-optional Which config?\n#ask-optional Which color?\n#after-optional',
    })).body;
    const control = (await api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root })).body;
    const history = async () => (await api('GET', '/api/sessions/' + chat.id + '/messages')).body;
    const session = async () => (await api('GET', '/api/state')).body.sessions.find((s) => s.id === chat.id);
    await waitFor(async () => (await session()).status === 'idle' && (await history()).some((m) =>
      m.kind === 'assistant' && m.text.includes('continued independent work')), { timeout: 10000 });
    const waiting = (await history()).filter((m) => m.question?.optional);
    assert.equal(waiting.length, 2);
    assert.ok(waiting.every((m) => !m.question.answered));
    assert.equal((await session()).waitingFor ?? null, null);
    assert.equal((await session()).openQuestionCount, 2);
    await server.close();
    server = await start();
    assert.equal((await session()).openQuestionCount, 2);

    const decide = (id, message, result) => api('POST', '/api/sessions/' + id + '/answer', {
      questionId: message.id, expectedTurn: message.turn, ...result,
    });
    const [first, second] = waiting;
    assert.equal((await decide(control.id, first, { answer: 'Use local config' })).status, 404);
    assert.equal((await decide(chat.id, first, { answer: 'Use local config' })).status, 200);
    assert.equal((await decide(chat.id, first, { answer: 'Use local config' })).status, 200);
    assert.equal((await decide(chat.id, first, { skip: true })).status, 409);
    assert.equal((await decide(chat.id, second, { skip: true })).status, 200);
    assert.equal((await decide(chat.id, second, { skip: true })).status, 200);
    await waitFor(async () => (await history()).filter((m) => m.answerTo === first.id || m.answerTo === second.id).length === 2 &&
      (await session()).status === 'idle', { timeout: 10000 });
    const delivered = (await history()).filter((m) => m.answerTo);
    assert.match(delivered.find((m) => m.answerTo === first.id).text, /Use local config/);
    assert.ok(delivered.find((m) => m.answerTo === second.id).text.includes('questionId=' + second.id));
    assert.equal((await session()).openQuestionCount, 0);
    await server.close();
    server = await start();
    assert.equal((await history()).filter((m) => m.answerTo).length, 2);
    assert.equal((await history()).find((m) => m.id === second.id).question.resolved, 'skipped');
  } finally { await server?.close(); rmrf(root); }
});

test('worker report preserves its optional question and its mirror until the coordinator responds', async () => {
  const h = await startTestServer({ orchestration: { askWaitMin: 1 } });
  try {
    const parent = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock' })).body;
    const headers = { 'x-harness-session': parent.id };
    const worker = (await h.api('POST', '/api/agent/worker_start', {
      worktree: 'current', spec: '#ask-optional Which branch?\n#after-optional\n#done preliminary report',
    }, headers)).body;
    const workerId = worker.id || worker.sessionId;
    assert.ok(workerId, JSON.stringify(worker));
    const state = async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === workerId);
    await waitFor(async () => (await state())?.report?.summary === 'preliminary report', { timeout: 10000 });
    const mirror = (await h.api('GET', '/api/sessions/' + parent.id + '/messages')).body.find((m) =>
      m.question?.originSessionId === workerId && m.question.optional);
    assert.ok(mirror);
    assert.equal(!!mirror.question.answered, false);
    assert.equal((await state()).openQuestionCount, 1);
    const answered = await h.api('POST', '/api/agent/answer_question', {
      session_id: workerId, question_id: mirror.question.originQuestionId, expected_turn: mirror.question.originTurn, answer: 'develop',
    }, headers);
    assert.equal(answered.status, 200);
    await waitFor(async () => (await h.api('GET', '/api/sessions/' + workerId + '/messages')).body.some((m) => m.answerTo === mirror.question.originQuestionId));
    assert.equal((await state()).openQuestionCount, 0);
  } finally { await h.close(); }
});

test('optional answers are recorded while an ACP session waits for explicit recovery', async () => {
  const h = await startTestServer({ agents: {
    acpmock: { launcher: 'mock', transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')] },
  } });
  try {
    const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', prompt: 'initial' })).body;
    const state = async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === chat.id);
    await waitFor(async () => (await state())?.status === 'idle');
    const ask = await h.api('POST', '/api/agent/ask', { question: 'Optional after failure?', blocking: false }, { 'x-harness-session': chat.id });
    await h.api('POST', '/api/sessions/' + chat.id + '/messages', { text: '#terminated-short' });
    await waitFor(async () => (await state()).acpRecovery?.state === 'required');
    const answer = await h.api('POST', '/api/sessions/' + chat.id + '/answer', {
      questionId: ask.body.questionId, expectedTurn: ask.body.expectedTurn, answer: 'Record for recovery',
    });
    assert.equal(answer.status, 200);
    const recovering = await state();
    assert.equal(recovering.acpRecovery.state, 'required');
    assert.equal(recovering.queue.filter((item) => item.answerTo === ask.body.questionId).length, 1);
    assert.equal((await h.api('POST', '/api/sessions/' + chat.id + '/revive')).status, 200);
    const history = async () => (await h.api('GET', '/api/sessions/' + chat.id + '/messages')).body;
    await waitFor(async () => (await history()).some((m) => m.answerTo === ask.body.questionId), { timeout: 10000 });
    assert.equal((await history()).filter((m) => m.answerTo === ask.body.questionId).length, 1);
  } finally { await h.close(); }
});
