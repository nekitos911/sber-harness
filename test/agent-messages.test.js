import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, waitFor } from './helpers.js';
import { deriveMcpToken } from '../server/mcp-lease.js';

test('agent messages use sender-scoped receipts and never replace an addressed answer', async (t) => {
  const h = await startTestServer();
  t.after(() => h.close());
  const api = (name, args, actor) => h.api('POST', '/api/agent/' + name, args, actor ? { 'x-harness-session': actor } : {});
  const chat = async (prompt) => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', prompt })).body;
  const state = async () => (await h.api('GET', '/api/state')).body;
  const history = async (id) => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const parent = await chat();
  const first = (await api('worker_start', { spec: '#hang 5000', worktree: 'current' }, parent.id)).body;
  const second = await chat();
  await waitFor(async () => (await state()).sessions.find((s) => s.id === first.id)?.pid);
  const nonAnswer = { to: first.id, body: 'Use the baseline', client_op_id: 'dependency-1' };
  const question = await api('ask', { question: 'Which baseline?', blocking: false }, first.id);
  assert.equal(question.status, 200);
  const sent = await api('send_message', nonAnswer, parent.id);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.accepted, true);
  assert.equal(sent.body.target, first.id);
  assert.equal(sent.body.receipt.state, 'queued');
  assert.equal('delivered' in sent.body, false);
  assert.equal((await api('send_message', nonAnswer, parent.id)).body.receipt.id, sent.body.receipt.id);
  assert.equal((await api('send_message', { ...nonAnswer, subtype: 'proposed_change' }, parent.id)).status, 409);
  const other = await api('send_message', { ...nonAnswer, to: second.id }, parent.id);
  assert.equal(other.status, 200);
  assert.notEqual(other.body.receipt.id, sent.body.receipt.id);
  assert.equal((await api('send_message', { ...nonAnswer, senderSessionId: second.id }, parent.id)).status, 400);
  assert.equal((await api('send_message', { ...nonAnswer, to: parent.id }, parent.id)).status, 400);
  const important = await api('send_message', { to: first.id, body: 'Correction while the command is running',
    subtype: 'proposed_change' }, parent.id);
  assert.equal(important.status, 200);
  assert.equal(important.body.receipt.state, 'queued');
  assert.equal((await history(first.id)).find((m) => m.id === question.body.questionId).question.answered, undefined);
  const response = await api('answer_question', { session_id: first.id, question_id: question.body.questionId,
    expected_turn: question.body.expectedTurn, answer: 'Use develop' }, parent.id);
  assert.equal(response.status, 200);
  const inbox = await api('send_message', { to: 'user', body: 'Status for the human', client_op_id: 'inbox-1' }, parent.id);
  assert.equal(inbox.body.receipt.state, 'published');
  assert.equal((await api('send_message', { to: 'user', body: 'Status for the human', client_op_id: 'inbox-1' }, parent.id)).body.receipt.id, inbox.body.receipt.id);
  const delivered = await waitFor(async () => (await history(first.id)).find((m) => m.text === nonAnswer.body && m.from === parent.id));
  assert.equal(delivered.agentMessage.senderSessionId, parent.id);
  assert.equal(delivered.agentMessage.kind, 'message');
  const transcript = await history(first.id);
  const correction = transcript.find((message) => message.text === 'Correction while the command is running');
  assert.equal(correction.agentMessage.priority, 'important');
  assert.ok(correction.turn > 1);
  assert.ok(transcript.some((message) => message.turn === 1 && message.kind === 'assistant' && message.text.includes('Done.')));
  assert.ok(transcript.indexOf(correction) < transcript.findIndex((message) => message.id === delivered.id));
  assert.equal((await api('send_message', nonAnswer, parent.id)).body.receipt.id, sent.body.receipt.id);
});

test('a live MCP actor can send a typed result and a repeated worker report wakes its coordinator once', async (t) => {
  const h = await startTestServer();
  t.after(() => h.close());
  const parent = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock' })).body;
  const started = (await h.api('POST', '/api/agent/worker_start', { spec: '#hang 5000', worktree: 'current' },
    { 'x-harness-session': parent.id })).body;
  const actor = await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === started.id && s.pid && s.mcpLease));
  const headers = { 'x-harness-session': actor.id, 'x-harness-token': deriveMcpToken(h.srv.token, actor.id, actor.mcpLease.id) };
  const sent = await h.api('POST', '/api/agent/send_message', { to: 'parent', subtype: 'dependency_result', body: 'The exact dependency result' }, headers);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.target, parent.id);
  const report = { status: 'done', summary: 'A unique worker report' };
  assert.equal((await h.api('POST', '/api/agent/worker_done', report, headers)).status, 200);
  assert.equal((await h.api('POST', '/api/agent/worker_done', report, headers)).body.duplicate, true);
  const messages = await waitFor(async () => {
    const current = (await h.api('GET', '/api/sessions/' + parent.id + '/messages')).body;
    return current.some((message) => message.text.includes(report.summary)) && current;
  });
  assert.equal(messages.filter((message) => message.text.includes(report.summary) && message.agentMessage?.kind === 'report').length, 1);
  assert.equal(messages.find((message) => message.text === 'The exact dependency result').agentMessage.priority, 'important');
});
