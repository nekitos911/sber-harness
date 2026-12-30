import assert from 'node:assert/strict';
import test from 'node:test';
import { addTokenUsage, retainDeletedUsage, settleTokenUsage, tokenSnapshot, turnActivity, turnTokenUsage } from '../server/token-usage.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { tmpDir, rmrf, startTestServer, waitFor } from './helpers.js';

test('deletion preserves only settled usage per project, day, Monday-based week and lifetime', () => {
  const db = {};
  const chat = { kind: 'chat', id: 'secret-id', workspaceId: 'w1', title: 'secret-title', cwd: 'secret-path',
    tokensIn: 100, tokensOut: 20, tokenTrackingSince: 1, liveTokenDays: { '2027-01-03': { input: 99 } } };
  const sun = new Date(2027, 0, 3, 10).getTime();
  addTokenUsage(chat, { tokensIn: 4, tokensOut: 1 }, new Date(2026, 11, 31, 12).getTime());
  addTokenUsage(chat, { tokensIn: 10, tokensOut: 3, cacheRead: 7 }, sun);
  const first = retainDeletedUsage(db, chat, sun);
  assert.deepEqual(first.day, { start: '2027-01-03', input: 10, output: 3, cacheInput: 10, cacheRead: 7 });
  assert.deepEqual(first.week, { start: '2026-12-28', input: 14, output: 4, cacheInput: 10, cacheRead: 7 });
  assert.deepEqual(first.all, { input: 114, output: 24, cacheInput: 10, cacheRead: 7 });
  assert.doesNotMatch(JSON.stringify(db), /secret|liveToken/);
  const next = JSON.parse(JSON.stringify(db));
  const mon = new Date(2027, 0, 4, 0, 1).getTime();
  const legacy = { kind: 'chat', workspaceId: 'w1', createdAt: mon, tokensIn: 13, tokensOut: 1 };
  const second = retainDeletedUsage(next, legacy, mon);
  assert.deepEqual(second.day, { start: '2027-01-04', input: 13, output: 1 });
  assert.deepEqual(second.week, second.day);
  assert.equal(second.all.input, 127);
  const third = retainDeletedUsage(next, { ...legacy, tokensOut: 0 }, mon);
  assert.equal(third.all.partial, true);
  assert.equal(third.day.input, 26);
  assert.equal(second.day.input, 13);
  assert.equal(next.deletedTokenUsage.length, 1);
  retainDeletedUsage(next, { ...legacy, workspaceId: 'w2' }, mon);
  assert.equal(next.deletedTokenUsage.length, 2);
  for (const extra of [{ kind: 'terminal' }, { virtual: true }, { tokensIn: 0, tokensOut: 0 }]) {
    assert.equal(retainDeletedUsage(next, { ...legacy, ...extra }, mon), undefined);
  }
});

test('a known gap stays a gap when the provider supplied no numbers and that chat is removed', () => {
  const now = new Date(2027, 0, 3, 10).getTime();
  const s = { kind: 'chat', tokensIn: 0, tokensOut: 0, createdAt: now };
  const db = { sessions: [s, { ...s, tokensIn: 44, tokensOut: 6 }] };
  settleTokenUsage(db, s, { partialUsage: true }, null, now);
  const before = tokenSnapshot(db, now);
  for (const key of ['day', 'week', 'month', 'all']) assert.deepEqual(before[key], { input: 44, output: 6, partial: true });
  retainDeletedUsage(db, db.sessions.shift(), now);
  assert.deepEqual(tokenSnapshot(db, now), before);
});

test('removing a chat publishes an absolute usage snapshot once with session.del', async t => {
  const dataDir = tmpDir();
  const store = createStore(dataDir);
  const { db } = store;
  const events = [];
  const sessions = createSessions({ config: { agents: { mock: { launcher: 'mock' } } },
    store, bus: { send: event => events.push(event) } });
  let closed = false;
  t.after(async () => { if (!closed) await sessions.close(); store.close(); rmrf(dataDir); });
  const row = { id: 's_old', kind: 'chat', agent: 'mock', cwd: dataDir, queue: [], createdAt: Date.now(),
    tokensIn: 90, tokensOut: 10, status: 'idle', archived: true };
  db.sessions.push(row, { ...row, id: 's_next' });
  sessions.remove(row.id);
  sessions.remove('s_next');
  assert.throws(() => sessions.remove(row.id));
  assert.deepEqual(events.filter(e => e.t === 'session.del').map(e => e.deletedUsage.all.input), [90, 180]);
  assert.equal(db.deletedTokenUsage[0].all.output, 20);
  assert.equal(db.sessions.length, 0);
  await sessions.close();
  closed = true;
  store.close();
  const reopened = createStore(dataDir);
  try {
    assert.deepEqual(reopened.db.deletedTokenUsage, db.deletedTokenUsage);
    assert.deepEqual(reopened.db.sessions, []);
  } finally { reopened.close(); }
});

test('live step snapshots replace samples, keep local days and never increment settled counters', () => {
  const session = { tokensIn: 100, tokensOut: 7 };
  const meter = turnTokenUsage();
  const start = new Date(2026, 11, 31, 23, 59).getTime();
  assert.equal(meter.liveDays, undefined);
  assert.equal(meter.observeFallback({ input: 90, output: 1 }, start), true);
  assert.deepEqual(meter.liveDays, { '2026-12-31': { input: 90, output: 1 } });
  meter.observe({ type: 'usage', input: 10, output: 1 }, start);
  const first = meter.liveDays;
  assert.equal(meter.observeFallback({ input: 900, output: 1 }, start), false);
  meter.observe({ type: 'usage', input: 10, output: 2, cacheRead: 8 }, start);
  meter.observe({ type: 'tool_result' });
  meter.observe({ type: 'tool_result' });
  meter.observe({ type: 'usage', input: 20, output: 3 }, start);
  const second = meter.liveDays;
  meter.observe({ type: 'tool_result' });
  meter.observe({ type: 'usage', input: 30, output: 4 }, start + 60000);
  assert.deepEqual(first, { '2026-12-31': { input: 10, output: 1 } });
  assert.deepEqual(second, { '2026-12-31': { input: 30, output: 5, cacheInput: 10, cacheRead: 8 } });
  assert.deepEqual(meter.liveDays, { '2026-12-31': { input: 30, output: 5, cacheInput: 10, cacheRead: 8 }, '2027-01-01': { input: 30, output: 4 } });
  assert.deepEqual(session, { tokensIn: 100, tokensOut: 7 });
  const interrupted = { tokensIn: 0, tokensOut: 0 };
  addTokenUsage(interrupted, meter.total(null, true), start + 60000);
  assert.deepEqual([interrupted.tokensIn, interrupted.tokensOut, interrupted.tokenUsagePartial], [60, 9, true]);
  addTokenUsage(session, meter.total({ inputTokens: 25, outputTokens: 8 }), start + 60000);
  assert.deepEqual([session.tokensIn, session.tokensOut], [125, 15]);
});

test('real ACP samples keep both cache spellings inside input and do not charge parallel calls twice', async () => {
  const { acpEvents } = await import('../server/acp.js');
  const { readFileSync } = await import('node:fs');
  const rows = readFileSync(new URL('./fixtures/gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
    .trim().split(/\r?\n/).map(line => JSON.parse(line).params?.update).filter(Boolean);
  const meter = turnTokenUsage();
  const actual = { tokensIn: 0, tokensOut: 0 };
  for (const event of rows.flatMap(acpEvents)) meter.observe(event);
  addTokenUsage(actual, meter.total());
  assert.deepEqual([actual.tokensIn, actual.tokensOut], [126194, 276]);
  assert.deepEqual([actual.tokensCacheInput, actual.tokensCacheRead], [126194, 82944]);
  assert.equal(actual.tokensIn - actual.tokensCacheRead, 43250);
  assert.deepEqual(Object.values(actual.tokenDays), Object.values(meter.liveDays));
});

test('a matching prompt total with cache cannot move earlier steps across midnight or a reset snapshot', () => {
  const before = new Date(2026, 11, 31, 23, 59).getTime();
  const after = before + 60000;
  for (const [cacheRead, known] of [[15, true], [8, false]]) {
    const meter = turnTokenUsage();
    meter.observe({ type: 'usage', input: 20, output: 1, cacheRead: 10 }, before);
    meter.observe({ type: 'tool_result' });
    meter.observe({ type: 'usage', input: 10, output: 2, cacheRead: 5 }, after);
    const session = { kind: 'chat', tokensIn: 0, tokensOut: 0, createdAt: before, tokenTrackingSince: before };
    const db = { sessions: [session] };
    settleTokenUsage(db, session, meter.total({ inputTokens: 30, outputTokens: 3, cacheRead }), null, after);
    const snapshot = tokenSnapshot(db, after);
    assert.deepEqual(snapshot.all, { input: 30, output: 3, cacheInput: 30, cacheRead });
    assert.deepEqual(snapshot.month, { input: 10, output: 2, ...(known && { cacheInput: 10, cacheRead: 5 }) });
    assert.deepEqual(snapshot.day, snapshot.month);
    assert.equal(session.tokenDays['2026-12-31'].input, 20);
    retainDeletedUsage(db, session, after);
    db.sessions = [];
    assert.deepEqual(tokenSnapshot(db, after), snapshot);
  }
});

test('activity without token receipts respects the same 31-day limit before and after reset', () => {
  const s = { kind: 'chat', tokensIn: 0, tokensOut: 0, createdAt: 1 };
  const db = { sessions: [s] };
  const activity = { text: { count: 1, chars: 2 } };
  for (const month of [0, 1]) {
    if (month) db.tokenResetHistory = [tokenSnapshot(db, new Date(2028, 1, 1).getTime())];
    for (let day = 1; day <= 33; day++) {
      settleTokenUsage(db, s, {}, activity, new Date(2028, month, day, 12).getTime());
    }
    const meter = month ? s.tokenMeter : s;
    assert.equal(Object.keys(meter.tokenDays).length, 31);
    assert.equal(meter.tokenActivity.text.count, 33);
  }
});

test('older deleted aggregates outside the current month-to-date cannot inflate a reset', () => {
  const db = { sessions: [], deletedTokenUsage: [{ workspaceId: null, all: { input: 100, output: 20 },
    week: { start: '2027-01-11', input: 80, output: 15 }, day: { start: '2027-01-12', input: 40, output: 5 } }] };
  const now = new Date(2027, 0, 7).getTime();
  assert.deepEqual(tokenSnapshot(db, now).month, { input: 0, output: 0 });
  retainDeletedUsage(db, { kind: 'chat', createdAt: now, tokensIn: 3, tokensOut: 1 }, now);
  assert.deepEqual(tokenSnapshot(db, now).month, { input: 3, output: 1 });
});

test('one model prompt can replace its own steps, not the steps before a compression retry', () => {
  const meter = turnTokenUsage();
  const start = new Date(2026, 11, 31, 23, 59).getTime();
  meter.observe({ type: 'usage', input: 100, output: 4, cacheRead: 90 }, start);
  meter.observe({ type: 'usage', input: 100, output: 10, cacheRead: 90 }, start);
  meter.nextPrompt();
  assert.equal(meter.reported, false);
  assert.equal(meter.liveDays['2026-12-31'].input, 100);
  meter.observe({ type: 'usage', input: 70, output: 9 }, start + 60000);
  meter.nextPrompt({ inputTokens: 50, outputTokens: 4 });
  meter.observe({ type: 'usage', input: 80, output: 15, cacheRead: 90 }, start + 61000);
  assert.equal(meter.liveDays['2027-01-01'].input, 130);
  const s = { tokensIn: 0, tokensOut: 0 };
  addTokenUsage(s, meter.total({ inputTokens: 61, outputTokens: 5, cacheRead: 20 }), start + 62000);
  assert.deepEqual([s.tokensIn, s.tokensOut], [211, 19]);
  assert.deepEqual([s.tokensCacheInput, s.tokensCacheRead], [161, 110]);
  assert.equal(s.tokenDays['2027-01-01'].cacheRead, 20);
  assert.equal(s.tokenDays['2027-01-01'].cacheInput, 61);
});

test('daily token deltas survive restart and midnight without attributing old counters to today', () => {
  const session = { tokensIn: 1000, tokensOut: 100 };
  const start = new Date(2026, 11, 31, 23, 59).getTime();
  addTokenUsage(session, { tokensIn: 8, tokensOut: 3 }, start);
  const next = JSON.parse(JSON.stringify(session));
  addTokenUsage(next, { tokensIn: 5, tokensOut: 1 }, start + 60000);
  addTokenUsage(next, { tokensIn: 6, tokensOut: 2 }, start + 90000);
  assert.deepEqual(next.tokenDays, { '2026-12-31': { input: 8, output: 3 }, '2027-01-01': { input: 11, output: 3 } });
  assert.equal(next.tokenTrackingSince, start);
  assert.deepEqual([next.tokensIn, next.tokensOut], [1019, 106]);
  addTokenUsage(next, { tokensIn: 7 }, new Date(2027, 0, 7).getTime());
  assert.deepEqual(Object.keys(next.tokenDays), ['2026-12-31', '2027-01-01', '2027-01-07']);
  assert.deepEqual([next.tokensIn, next.tokensOut], [1026, 106]);
  addTokenUsage(next, { tokensIn: NaN, tokensOut: -1 }, new Date(2027, 0, 8).getTime());
  assert.equal(next.tokenDays['2027-01-08'], undefined);
  assert.deepEqual([next.tokensIn, next.tokensOut], [1026, 106]);
  addTokenUsage(next, { tokensIn: 4 }, new Date(2027, 0, 31).getTime());
  assert.deepEqual(Object.keys(next.tokenDays), ['2027-01-01', '2027-01-07', '2027-01-31']);
});

test('calendar totals, deleted chats, reset epochs and visible activity remain distinct', () => {
  const last = new Date(2026, 11, 31, 23).getTime();
  const first = new Date(2027, 0, 1, 1).getTime();
  const s = { kind: 'chat', tokensIn: 0, tokensOut: 0, createdAt: last, tokenTrackingSince: last };
  const db = { sessions: [s] };
  const activity = turnActivity([
    { turn: 1, kind: 'user', text: 'old' },
    { turn: 2, kind: 'user', text: 'text' },
    { turn: 2, kind: 'tool', tool: { name: 'read_file', input: { path: '/sample/SKILL.md' }, output: 'private' } },
    { turn: 2, kind: 'tool', tool: { name: 'mcp__test__list', output: 'private' } },
    { turn: 2, kind: 'tool', tool: { name: 'read_file', output: 'private' } },
    { turn: 2, kind: 'assistant', text: 'private' },
  ], 2, 20);
  assert.equal(activity.text.chars, 4);
  assert.equal(activity.instructions.chars, 16);
  assert.equal(activity.skills.count, 1);
  assert.equal(activity.mcp.chars, 7);
  assert.equal(activity.files.count, 1);
  assert.doesNotMatch(JSON.stringify(activity), /private|SKILL/);
  settleTokenUsage(db, s, { tokensIn: 12, tokensOut: 8 }, activity, last);
  settleTokenUsage(db, s, { tokensIn: 15, tokensOut: 3, cacheRead: 7 }, activity, first);
  const snapshot = tokenSnapshot(db, first);
  assert.equal(snapshot.all.input, 27);
  assert.equal(snapshot.month.input, 15);
  assert.equal(snapshot.week.input, 27);
  assert.equal(snapshot.day.cacheRead, 7);
  assert.equal(snapshot.all.activity.skills.count, 2);
  db.tokenResetHistory = [snapshot];
  assert.equal(tokenSnapshot(db, first).all.input, 0);
  settleTokenUsage(db, s, { tokensIn: 6, tokensOut: 2 }, activity, first + 1);
  assert.equal(s.tokensIn, 33);
  const after = tokenSnapshot(db, first + 2);
  assert.equal(after.all.input, 6);
  assert.equal(after.month.activity.skills.count, 1);
  retainDeletedUsage(db, s, first + 2);
  db.sessions = [];
  assert.deepEqual(tokenSnapshot(db, first + 2), after);
  db.tokenResetHistory.unshift(after);
  db.deletedTokenUsage = [];
  assert.equal(retainDeletedUsage(db, s), undefined);
  assert.equal(tokenSnapshot(db).all.input, 0);
  assert.equal(snapshot.all.input, 27);
});

test('reset needs explicit current confirmation and does not erase the transcript or rebook deleted usage', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const state = async () => (await h.api('GET', '/api/state')).body;
  const reset = (expectedResetAt = 0, confirm = true) => h.api('POST', '/api/token-usage/reset', { confirm, expectedResetAt });
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', prompt: '#usage' })).body;
  const route = '/api/sessions/' + id;
  const idle = turn => waitFor(async () => (await state()).sessions.find(s => s.id === id && s.turnCount === turn && s.status === 'idle'));
  const one = await idle(1);
  assert.equal((await reset(0, false)).status, 400);
  const result = await reset();
  assert.equal(result.status, 200);
  const [row] = result.body.history;
  for (const period of ['day', 'week', 'month', 'all']) assert.equal(row[period].input, one.tokensIn);
  assert.equal((await reset()).status, 409);
  assert.equal((await reset(row.at)).status, 409);
  assert.ok((await h.api('GET', route + '/messages')).body.some(m => m.kind === 'user'));
  await h.api('POST', route + '/messages', { text: 'again' });
  const two = await idle(2);
  assert.equal(two.tokenMeter.since, row.at);
  assert.equal(two.tokenMeter.tokensIn, two.tokensIn - one.tokensIn);
  assert.equal((await h.api('DELETE', route)).status, 200);
  assert.equal((await state()).deletedTokenUsage[0].all.input, two.tokenMeter.tokensIn);
  assert.equal((await reset(row.at)).status, 200);
  const end = await state();
  assert.equal(end.tokenResetHistory.length, 2);
  assert.equal(end.tokenResetHistory[0].all.input, two.tokenMeter.tokensIn);
  assert.deepEqual(end.deletedTokenUsage, []);
});
