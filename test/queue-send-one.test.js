import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, waitFor } from './helpers.js';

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
