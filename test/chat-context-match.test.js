import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRelatedChats } from '../server/related-chats.js';

const chat = (id, fields = {}) => ({ id, workspaceId: 'w_one', cwd: '/repo', kind: 'chat', role: 'solo', agent: 'mock',
  status: 'idle', turnCount: 2, lastActivityAt: Date.now(), title: 'Кеш каталога', ...fields });
function setup(others, { enabled = true, read } = {}) {
  const local = chat('s_11111111', { title: 'Новый чат' });
  const calls = [];
  const all = [local, ...others];
  const store = { db: { sessions: all }, lookupMessages: (id, budget) => {
    calls.push(id);
    assert.ok(budget.remaining > 0 && budget.remaining <= 2 * 1024 * 1024);
    if (read) return read(id);
    return [
      { id: 'm1', turn: 1, kind: 'user', text: 'Не менять TTL', from: 'user' },
      { id: 'm2', turn: 1, kind: 'assistant', text: 'Проверили ключи каталога. API_TOKEN=private-marker' },
      { id: 'm3', turn: 1, kind: 'tool', text: 'remove-me', tool: { output: 'remove-me' } },
      { id: 'm4', turn: 2, kind: 'assistant', text: 'running-marker' },
    ];
  } };
  const chats = createRelatedChats({ store, sessions: { chatTrusted: s => !s.untrusted, peerTurn: () => false,
    find: id => all.find(s => s.id === id), hooks: { workspaceToolAllowed: () => true } },
    findWs: () => ({ id: 'w_one', path: '/repo' }), enabled: () => enabled });
  return { calls, hint: text => chats.hint(local, text, false) ?? '' };
}

test('related context cites a completed turn and keeps a live owner in place', () => {
  const peer = chat('s_22222222', { status: 'running' });
  const { calls, hint } = setup([peer]);
  const result = hint('Продолжи кеш каталога');
  assert.match(result, /s_22222222/);
  assert.match(result, /Проверили ключи каталога/);
  assert.match(result, /Не менять TTL/);
  assert.match(result, /m2/);
  assert.doesNotMatch(result, /private-marker|remove-me|running-marker/);
  assert.deepEqual(calls, [peer.id]);
});

test('ambiguous references ask locally without transferring or loading private answers', () => {
  const { calls, hint } = setup([chat('s_22222222'), chat('s_33333333')]);
  const result = hint('Продолжи кеш каталога');
  assert.match(result, /Уточни/);
  assert.match(result, /s_33333333/);
  assert.doesNotMatch(result, /не менять TTL/i);
  assert.deepEqual(calls, []);
});

test('exact source, archive, failed reads, a new task and a blind role are distinguished', () => {
  const id = 's_22222222';
  const peer = chat(id);
  const a = setup([peer]);
  assert.match(a.hint('Продолжи ' + id), /Не менять TTL/);
  for (const fields of [{ untrusted: true }, { workspaceId: 'other' }, { taskId: 'other' }, { archived: true },
    { role: 'reviewer' }, { parentId: 'another' }, { blindReview: true }, { acpRecovery: {} }]) {
    const { hint, calls } = setup([chat(id, fields)]);
    assert.equal(hint('Продолжи ' + id), '');
    assert.equal(calls.length, 0);
  }
  assert.equal(setup([peer], { enabled: false }).hint('Продолжи ' + id), '');
  const other = setup([peer]);
  for (const msg of ['Привет', '/context', 'Измени цвет', 'Начни сначала', 'Не продолжай кеш каталога', 'Продолжи не кеш каталога']) {
    assert.equal(other.hint(msg), '');
  }
  assert.deepEqual(other.calls, []);
  assert.doesNotThrow(() => setup([peer], { read: () => { throw Error('unreadable'); } }).hint('Продолжи ' + id));
});
