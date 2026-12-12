import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSessionRoutes } from '../server/session-routes.js';

function navigation(list) {
  let read;
  registerSessionRoutes({ intake: {}, sessions: { messages: () => list }, route(method, pattern, handler) {
    if (method === 'GET' && pattern === '/api/sessions/:id/messages') read = handler;
  } });
  return (query = {}) => read({ params: { id: 's' }, query: { view: 'user-nav', ...query } });
}

test('навигация по 10 003 запросам сохраняет нумерацию и не читает ответы', () => {
  const list = Array.from({ length: 10003 }, (_, i) => [
    { id: 'u' + i, at: i, kind: 'user', text: 'Вопрос ' + i },
    { id: 'a' + i, kind: 'assistant', get text() { throw Error('ответ не нужен'); } },
  ]).flat();
  const read = navigation(list);
  const summary = read({ anchor: 'a9900', limit: '0' });
  assert.deepEqual(summary, { count: 10003, before: 9901, total: 10003, offset: 0, items: [] });
  assert.equal(read().items.length, 100);
  const last = read({ offset: '10000' });
  assert.deepEqual(last.items.map(row => row.n), [10001, 10002, 10003]);
  assert.equal(read({ q: 'ВОПРОС 7182' }).items[0].n, 7183);
  assert.equal(read({ q: 'вопрос', offset: '600' }).items[0].n, 601);
});

test('только сообщения человека, поиск за пределами превью, ограниченный размер ответа', () => {
  const read = navigation([
    { kind: 'user', from: 'harness', text: 'секрет' },
    { kind: 'user', from: 's_worker', text: 'секрет' },
    { kind: 'tool', get tool() { throw Error('инструмент не нужен'); } },
    { kind: 'user', id: 'first', at: 1, text: 'а'.repeat(100000) + 'искомое' },
    { kind: 'user', from: 'user', id: 'second', at: 2, text: 'искомое', displayText: 'Коротко\nи ясно' },
  ]);
  assert.equal(read({ q: 'секрет' }).total, 0);
  const page = read({ q: 'искомое' });
  assert.equal(page.total, 2);
  assert.equal(page.items[0].text.length, 160);
  assert.deepEqual(page.items[1], { id: 'second', n: 2, at: 2, text: 'Коротко и ясно' });
  assert.ok(JSON.stringify(page).length < 512);
});
