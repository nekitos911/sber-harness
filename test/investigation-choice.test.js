import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function openInvestigation(t, rootChat, approvalMode = 'default') {
  const temp = tmpDir('read-then-change-');
  const root = path.join(temp, 'projects'), repo = makeRepo(path.join(root, 'example'));
  const app = await startTestServer({ workspaces: { root, repos: [repo] }, defaultAgent: 'fixture',
    agents: { fixture: { launcher: 'mock', transport: 'acp', command: [process.execPath, path.resolve('scripts/mock-acp-agent.js')],
      approvalMode, approvalModes: ['default', 'plan', 'auto-edit', 'auto'], modelsDiscovery: null } } });
  t.after(async () => { await app.close(); rmrf(temp); });
  const result = await app.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: rootChat ? root : repo, approvalMode });
  assert.equal(result.status, 200);
  const id = result.body.id, base = '/api/sessions/' + id;
  const state = async () => (await app.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
  const rows = async () => (await app.api('GET', base + '/messages')).body;
  const settled = turn => waitFor(async () => {
    const s = await state();
    return s.turnCount === turn && !s.turnClosing && s.status === 'idle' && !s.queued && s;
  }, { what: 'ход ' + turn, timeout: 30000 });
  const send = async (text, clientMessageId, extra = {}) => {
    const response = await app.api('POST', base + '/messages', { text, clientMessageId, manualSend: true, deliveryMode: 'queue', ...extra });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.sessionId ?? id, id);
    return response.body;
  };
  await send('Разберись, почему дата неверная', 'original-why');
  const first = await settled(1);
  assert.equal(first.investigationOnly, true);
  assert.ok(first.externalSessionId);
  const tool = (name, body) => app.api('POST', '/api/agent/' + name, body, { 'x-harness-session': id });
  return { send, settled, rows, first, state, tool, answer: body => app.api('POST', base + '/answer', body),
    stop: () => app.api('POST', base + '/stop', {}), model: () => app.api('PATCH', base, { model: 'Qwen-Demo-4' }) };
}

for (const rootChat of [true, false]) {
  const label = rootChat ? 'в общей папке' : 'в проекте';
  test('смена модели после остановки ' + label + ' оставляет правку в очереди', async t => {
    const { send, state, rows, stop, model } = await openInvestigation(t, rootChat);
    await send('Продолжай проверку. #slow', 'long-read-only');
    await waitFor(async () => (await state()).turnCount === 2 && (await state()).status === 'running');
    const queued = await send('Теперь поправь код в README.md', 'edit-not-started');
    assert.equal(queued.receipt.state, 'queued');
    assert.equal((await stop()).status, 200);
    await waitFor(async () => (await state()).status === 'stopped' && !(await state()).stopping);
    const changed = await model();
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const current = await state();
    assert.equal(current.status, 'stopped');
    assert.equal(current.turnCount, 2);
    assert.ok(current.queue.some(item => item.clientMessageId === 'edit-not-started'));
    assert.ok(!(await rows()).some(item => item.clientMessageId === 'edit-not-started'));
  });
  test('после исследования ' + label + ' выбор привязан к этой отправке и сохраняет контекст', async t => {
    const { send, settled, rows, first, state, answer } = await openInvestigation(t, rootChat);
    const sent = await send('Сделай это', 'ambiguous-please');
    assert.equal(sent.receipt.state, 'queued');
    assert.equal((await send('Сделай это', 'ambiguous-please')).receipt.id, sent.receipt.id);
    assert.equal((await state()).turnCount, 1);
    const questions = (await rows()).filter(m => m.kind === 'question' && !m.question.answered);
    assert.equal(questions.length, 1);
    const [q] = questions;
    assert.deepEqual(q.question.options.map(o => o.value), ['implement', 'check']);
    const request = { questionId: q.id, expectedTurn: q.turn, answer: 'implement' };
    assert.equal((await answer({ ...request, expectedTurn: 0 })).status, 409);
    const response = await answer(request);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const after = await settled(2);
    assert.equal(after.investigationOnly, false);
    assert.equal(after.externalSessionId, first.externalSessionId);
    assert.deepEqual((await rows()).filter(m => m.kind === 'user').map(m => m.text), ['Разберись, почему дата неверная', 'Сделай это']);
    assert.equal((await answer({ ...request, answer: 'check' })).status, 409);
  });
  test('после исследования ' + label + ' явная правка с цитатой сохраняет владельца и не требует выбора', async t => {
    const { send, settled, rows, first, state, tool } = await openInvestigation(t, rootChat);
    await send('Сделай выводы, ничего не меняй', 'summary-only');
    assert.equal((await settled(2)).investigationOnly, true);
    const ref = (await rows()).find(m => m.kind === 'assistant' && m.text?.trim());
    assert.ok(ref);
    await send('Теперь поправь формат даты в README.md. #slow', 'apply-change', { replyTo: ref.id });
    if (rootChat) {
      await waitFor(async () => (await state()).turnCount === 3 && (await state()).status === 'running');
      const source = (await rows()).find(m => m.clientMessageId === 'apply-change');
      assert.equal((await state()).workRoute.assessmentPending, true);
      const result = await tool('assess_work', { finding: 'local_edit', source_message_id: source.id, action: 'new' });
      assert.equal(result.status, 200, JSON.stringify(result.body));
    }
    const after = await settled(3);
    assert.equal(after.investigationOnly, false);
    assert.equal(after.externalSessionId, first.externalSessionId);
    assert.equal(after.openQuestionCount || 0, 0);
    if (rootChat) assert.equal(after.workRoute.executionMode, 'solo');
  });
}
