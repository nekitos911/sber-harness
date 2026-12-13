import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, waitFor } from './helpers.js';

test('ручной ввод при паузе запускает только новое сообщение в текущем чате', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const status = async () => (await h.api('GET', '/api/runtime/status')).body;
  const { instanceId } = await status();
  const pause = async value => h.api('POST', '/api/runtime/' + (value ? 'pause' : 'resume'), { instanceId });
  const chat = async () => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: h.dataDir })).body.id;
  const current = await chat(), other = await chat();
  const post = (id, name, manualSend = false) => h.api('POST', '/api/sessions/' + id + '/messages',
    { text: name, clientMessageId: name, manualSend, deliveryMode: 'queue' });
  const receipt = async (id, name) => (await h.api('GET', '/api/sessions/' + id + '/delivery/' + name)).body.receipt.state;
  await pause(true);
  await post(current, 'old-first');
  await post(current, 'old-second');
  await post(other, 'other-chat');
  const accepted = await post(current, 'manual-message', true);
  assert.equal(accepted.status, 200);
  await waitFor(async () => await receipt(current, 'manual-message') === 'completed', { timeout: 8000, what: 'manual send while paused' });
  assert.equal((await post(current, 'manual-message', true)).body.receipt.state, 'completed');
  const state = (await h.api('GET', '/api/state')).body;
  assert.deepEqual(state.sessions.find(s => s.id === current).queue.map(q => q.text), ['old-first', 'old-second']);
  assert.equal(await receipt(other, 'other-chat'), 'queued');
  assert.equal((await status()).mode, 'paused');
  const history = (await h.api('GET', '/api/sessions/' + current + '/messages')).body;
  assert.deepEqual(history.filter(m => m.kind === 'user').map(m => m.text), ['manual-message']);
  const { queue, turnCount } = state.sessions.find(s => s.id === current);
  const now = { targetId: queue[1].id, expectedTurn: turnCount, manualSend: true };
  const send = () => h.api('POST', '/api/sessions/' + current + '/queue/send', now);
  assert.equal((await send()).status, 200);
  await waitFor(async () => await receipt(current, 'old-second') === 'completed');
  assert.equal((await send()).status, 409);
  assert.equal(await receipt(current, 'old-first'), 'queued');
  assert.equal(await receipt(other, 'other-chat'), 'queued');
  assert.equal((await status()).mode, 'paused');
  await pause(false);
  await waitFor(async () => await receipt(other, 'other-chat') === 'completed' && await receipt(current, 'old-first') === 'completed');
});

test('ручной первый запрос с Главной при паузе не размораживает фоновые задачи', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: h.dataDir });
  const { instanceId } = (await h.api('GET', '/api/runtime/status')).body;
  await h.api('POST', '/api/runtime/pause', { instanceId });
  const first = await h.api('POST', '/api/handoff', { input: 'Какие есть файлы?', workspaceId: ws.id, agent: 'mock', manualSend: true });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await h.api('POST', '/api/sessions', { kind: 'chat', cwd: h.dataDir, agent: 'mock', prompt: 'Привет', manualSend: true });
  assert.equal(second.status, 200);
  for (const id of [first.body.session.id, second.body.id]) {
    await waitFor(async () => (await h.api('GET', '/api/sessions/' + id + '/messages')).body.some(m => m.kind === 'assistant'),
      { timeout: 8000, what: 'manual first turn' });
  }
  assert.equal((await h.api('GET', '/api/runtime/status')).body.mode, 'paused');
});

for (const interrupt of [true, false]) test(`одно сообщение вне очереди: ${interrupt ? 'идёт ход' : 'после остановки'}`, async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const { body: chat } = await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'mock', cwd: h.dataDir, prompt: '#hang 30000',
  });
  const route = '/api/sessions/' + chat.id;
  const session = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
  const messages = async () => (await h.api('GET', route + '/messages')).body;
  const post = (id, text) => h.api('POST', route + '/messages', { text, clientMessageId: id, deliveryMode: 'queue' });
  const send = (targetId, expectedTurn = 1) => h.api('POST', route + '/queue/send', { interrupt, targetId, expectedTurn });
  const receipt = async id => (await h.api('GET', route + '/delivery/' + id)).body.receipt;
  const ids = async () => (await session()).queue.map(q => q.clientMessageId);
  await waitFor(async () => (await session()).pid);
  const text = 'Проверить [Файл №1]\n\nВложения:\n1. ' + h.dataDir + '/проверка.txt';
  await post('first-file', 'Первое');
  const target = (await post('chosen-file', text)).body.receipt.id;
  const cancelled = (await post('cancelled-file', 'Отменённое')).body.receipt.id;
  await post('last-file', 'Последнее');
  assert.equal((await h.api('DELETE', route + '/queue/' + cancelled)).status, 200);
  assert.equal((await send(cancelled)).status, 409);
  assert.equal((await send(target, 0)).status, 409);
  assert.equal((await h.api('POST', route + '/queue/send', { targetId: target, interrupt })).status, 400);
  assert.equal((await h.api('POST', route + '/queue/send', { targetId: target, expectedTurn: 1, interrupt: false })).status, 409);
  assert.deepEqual(await ids(), ['first-file', 'chosen-file', 'last-file']);
  if (!interrupt) {
    await h.api('POST', route + '/stop');
    await waitFor(async () => {
      const current = await session();
      return current.status === 'stopped' && !current.stopping && !current.pid;
    });
  } else {
    const { instanceId } = (await h.api('GET', '/api/runtime/status')).body;
    await h.api('POST', '/api/runtime/pause', { instanceId });
    assert.equal((await send(target)).status, 409);
    assert.deepEqual(await ids(), ['first-file', 'chosen-file', 'last-file']);
    await h.api('POST', '/api/runtime/resume', { instanceId });
  }
  const sent = await send(target);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  await waitFor(async () => (await receipt('last-file'))?.state === 'completed');
  const inputs = (await messages()).filter(m => m.kind === 'user' && m.clientMessageId);
  assert.deepEqual(inputs.map(m => m.clientMessageId), ['chosen-file', 'first-file', 'last-file']);
  assert.equal(inputs[0].text, text);
  assert.ok(inputs[1].turn > inputs[0].turn);
  assert.equal((await receipt('cancelled-file')).state, 'cancelled');
  assert.equal((await post('chosen-file', text)).body.receipt.state, 'completed');
  assert.equal((await send(target)).status, 409);
});
