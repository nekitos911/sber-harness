// A turn that broke (a crash, a dropped connection) or went silent is continued by the harness, not dropped: a few
// attempts with pauses, then a notification with «Повторить».
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';
import { CODE_ROOT } from '../server/config.js';

const root = tmpDir();
let h;
before(async () => {
  h = await startTestServer({
    session: { stallSec: 1, stallCheckSec: 0.3, revive: { attempts: 2, delaysSec: [0.2, 0.3], stallWakeMin: 0.02 } },
    // one cold start at a time (agents.<id>.maxStarting)
    agents: { mockone: { launcher: 'mock', label: 'Mock one', approvalMode: 'auto', approvalModes: ['default', 'auto'], maxStarting: 1, spawnGapMs: 0, modelsDiscovery: null } },
  });
});
after(async () => {
  await h.close();
  rmrf(root);
});

const session = async (id) => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
const messages = async (id) => (await h.api('GET', `/api/sessions/${id}/messages`)).body;
const chat = async (prompt) => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt })).body;
  await waitFor(async () => (await session(s.id)).status === 'idle', { what: 'first turn' });
  return s;
};
const settled = (id) => waitFor(async () => { const s = await session(id); return s.status !== 'running' && !s.pid && s; }, { what: 'settled' });

test('a crash in the middle of the work: continued by itself with the same session; the count starts over after a good turn', async () => {
  const s = await chat('привет');
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'сделай #crash' });
  const cont = await waitFor(async () => (await messages(s.id)).find((m) => m.kind === 'user' && /Предыдущий ход оборвался/.test(m.text)), { timeout: 15000, what: 'continuation' });
  assert.match(cont.text, /Продолжи с того места/);
  const done = await waitFor(async () => { const x = await session(s.id); return x.status === 'idle' && !x.pid && !x.revive && x; }, { timeout: 15000, what: 'good turn' });
  assert.equal(done.status, 'idle');
  const ms = await messages(s.id);
  assert.ok(ms.some((m) => m.kind === 'system' && /продолжу сам через .+ \(попытка 1 из 2\)/.test(m.text)));
  assert.ok(!(await h.api('GET', '/api/state')).body.notifications.some((n) => n.sessionId === s.id && n.kind === 'escalation'), 'no alarm for a turn that came back');
});

test('attempts run out: one notification with «Повторить», which continues it again', async () => {
  const s = await chat('привет');
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'сделай #crashalways' });
  const n = await waitFor(async () => (await h.api('GET', '/api/state')).body.notifications.find((x) =>
    x.sessionId === s.id && x.kind === 'escalation' && /после 2 повторов/.test(x.text)), { timeout: 20000, what: 'gave up' });
  assert.deepEqual(n.actions, ['retry', 'open']);
  assert.match(n.text, /после 2 повторов/);
  const x = await settled(s.id);
  assert.equal(x.revive.gaveUp, true);
  const before = (await messages(s.id)).filter((m) => /Предыдущий ход оборвался/.test(m.text)).length;
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/revive`)).status, 200);
  await waitFor(async () => (await messages(s.id)).filter((m) => /Предыдущий ход оборвался/.test(m.text)).length === before + 1, { what: 'manual retry' });
});

test('silence warns without stopping a live turn', async () => {
  const s = await chat('привет');
  const previous = new Set((await h.api('GET', '/api/state')).body.notifications.map(n => n.id));
  await h.api('POST', '/api/sessions/' + s.id + '/messages', { text: '#silent 30000' });
  const notice = await waitFor(async () => (await h.api('GET', '/api/state')).body.notifications
    .find((n) => n.sessionId === s.id && n.kind === 'escalation' && !previous.has(n.id)), { what: 'silence warning for the current turn' });
  assert.deepEqual(notice.actions, ['open']);
  const running = await session(s.id);
  assert.equal(running.status, 'running');
  assert.ok(running.pid);
  await h.api('POST', '/api/sessions/' + s.id + '/stop');
  await settled(s.id);
  assert.ok(!(await messages(s.id)).some((m) => /Предыдущий ход оборвался/.test(m.text)));
});

test('settings: attempts and the wake-up time; bad values are refused', async () => {
  const s = (await h.api('PUT', '/api/settings', { session: { revive: { attempts: 5, stallWakeMin: 30 } } })).body;
  assert.deepEqual(s.session.revive, { attempts: 5, stallWakeMin: 30 });
  assert.equal((await h.api('PUT', '/api/settings', { session: { revive: { attempts: 99 } } })).status, 400);
});

test('«Extension store is busy» at start: the same message again a few seconds later, no «не запустился»', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: `#busy start-${Date.now()} 1 привет` })).body;
  const ok = await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'assistant' && /Hello from mock agent/.test(m.text)), { timeout: 20000, what: 'started on the retry' });
  assert.ok(ok);
  const ms = await messages(s.id);
  assert.ok(ms.some((m) => m.kind === 'system' && /занят другим запуском \(ExtensionStoreBusyError\) — повторяю через \d+ с \(попытка 1 из 4\)/.test(m.text)));
  assert.ok(!ms.some((m) => m.kind === 'error'), 'no error card for a collision that cleared');
});

test('GigaCode\'s «Unable to update lock within the stale threshold» at start: retried the same way', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: `#busylock lock-${Date.now()} 1 привет` })).body;
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'assistant' && /Hello from mock agent/.test(m.text)), { timeout: 20000, what: 'started on the retry' });
  const ms = await messages(s.id);
  assert.ok(ms.some((m) => m.kind === 'system' && /занят другим запуском \(Unable to update lock within the stale threshold\)/.test(m.text)));
  assert.ok(!ms.some((m) => m.kind === 'error'), 'no error card');
});

test('GigaCode\'s «protected storage is unavailable» at start: retried the same way', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: `#busysecret secret-${Date.now()} 1 привет` })).body;
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'assistant' && /Hello from mock agent/.test(m.text)), { timeout: 20000, what: 'started on the retry' });
  const ms = await messages(s.id);
  assert.ok(ms.some((m) => m.kind === 'system' && /занят другим запуском \(protected storage is unavailable\)/.test(m.text)));
  assert.ok(!ms.some((m) => m.kind === 'error'), 'no error card');
});

test('«Повторить» on a chat that cannot start: one «продолжи» stays in its queue, not one more per click', async () => {
  const dir = path.join(root, 'исчезнет');
  fs.mkdirSync(dir);
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: dir, prompt: 'привет' })).body;
  await waitFor(async () => (await session(s.id)).status === 'idle', { what: 'first turn' });
  rmrf(dir); // the next turns cannot start: their messages go back to the queue
  for (let i = 0; i < 3; i++) {
    assert.equal((await h.api('POST', `/api/sessions/${s.id}/revive`)).status, 200);
    await settled(s.id);
  }
  const q = (await session(s.id)).queue;
  assert.equal(q.filter((x) => /Предыдущий ход оборвался/.test(x.text)).length, 1, JSON.stringify(q.map((x) => x.text.slice(0, 40))));
});

test('a helper that never starts ends its caller\'s wait with «failed» — the orchestrator does not hang', async () => {
  const caller = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: `#run helper #busy never-${Date.now()} 99 #done ок` })).body;
  const said = await waitFor(async () => (await messages(caller.id)).find((m) => m.kind === 'assistant' && /worker_run result:/.test(m.text)), { timeout: 60000, what: 'the wait ended' });
  assert.match(said.text, /Субагент не смог работать/);
});

test('«Прервать и отправить»: the running step ends at its next boundary (not mid-word), the queued message goes', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: 'привет' })).body;
  await waitFor(async () => (await session(s.id)).status === 'idle', { what: 'first turn' });
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: '#slow долго' });
  await waitFor(async () => (await session(s.id)).status === 'running', { what: 'running' });
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'assistant' && /slow/.test(m.text)), { what: 'it writes' });
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'срочно вот это' });
  assert.equal((await session(s.id)).queued, 1);
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/queue/send`, { interrupt: true })).status, 200);
  await waitFor(async () => { const ms = await messages(s.id); const i = ms.findIndex((m) => m.text === 'срочно вот это'); return i >= 0 && ms.slice(i).some((m) => m.kind === 'assistant'); }, { timeout: 20000, what: 'the queued message ran' });
  const ms = await messages(s.id);
  assert.ok(!ms.some((m) => m.text === 'Остановлено пользователем'), 'not a Stop');
  assert.equal(ms.find((m) => m.kind === 'assistant' && /slow/.test(m.text)).text.match(/slow/g).length, 20, 'the answer it was writing is whole');
  assert.equal((await session(s.id)).queued, 0);
});

test('cold starts of one agent wait for a slot (maxStarting): the second chat says it waits, then runs', async () => {
  // the first process says nothing for a while: it holds the only start slot
  const a = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mockone', cwd: root, prompt: '#silent 2500' })).body;
  await waitFor(async () => (await session(a.id)).pid, { what: 'first started' });
  const b = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mockone', cwd: root, prompt: 'привет' })).body;
  const waiting = await waitFor(async () => { const x = await session(b.id); return x.startWait === 1 && x; }, { what: 'second waits' });
  assert.equal(waiting.phase, 'starting');
  assert.equal(waiting.pid, null, 'nothing spawned while the slot is taken');
  await waitFor(async () => { const x = await session(b.id); return x.status === 'idle' && !x.startWait; }, { timeout: 15000, what: 'second ran after the first' });
  assert.ok((await messages(b.id)).some((m) => m.kind === 'assistant'));
});

test('«Переподключить MCP» while the turn still waits for its start slot: no extra «continue» turn', async () => {
  const a = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mockone', cwd: root, prompt: '#silent 2500' })).body;
  await waitFor(async () => (await session(a.id)).pid, { what: 'first started' });
  const b = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mockone', cwd: root, prompt: 'привет' })).body;
  await waitFor(async () => (await session(b.id)).startWait === 1, { what: 'second waits' });
  assert.equal((await h.api('POST', `/api/sessions/${b.id}/restart`, { keepContext: true })).status, 200);
  await waitFor(async () => { const x = await session(b.id); return x.status === 'idle' && !x.pid && (x.queue || []).length === 0; }, { timeout: 15000, what: 'second ran' });
  await new Promise((r) => setTimeout(r, 1000));
  const ms = await messages(b.id);
  assert.ok(!ms.some((m) => m.kind === 'user' && /Предыдущий ход оборвался/.test(m.text)), JSON.stringify(ms.map((m) => m.text)));
  assert.ok(!ms.some((m) => m.kind === 'assistant' && /turn 2/.test(m.text)), 'one turn');
});

test('cancel a scheduled start without dropping input; branch explicitly with a recap and keep the original queue', async () => {
  const title = 'Investigate the import';
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: title })).body;
  const state = async (id) => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
  const waitIdle = (id) => waitFor(async () => { const s = await state(id); return s.status === 'idle' && !s.pid && !s.turnClosing && s.externalSessionId && s; });
  const old = await waitIdle(chat.id);
  const pending = `#busy transfer-${Date.now()} 1 check the parser`;
  await h.api('POST', `/api/sessions/${chat.id}/messages`, { text: pending });
  const due = await waitFor(async () => (await state(chat.id)).startRetryAt);
  await h.api('POST', `/api/sessions/${chat.id}/cancel-retry`);
  assert.equal((await state(chat.id)).queue[0].text, pending);
  assert.equal((await h.api('POST', `/api/sessions/${chat.id}/continue-in-new-chat`)).body.id, chat.id);
  const r = await h.api('POST', `/api/sessions/${chat.id}/continue-in-new-chat`, { branch: true });
  assert.equal(r.status, 200);
  const next = await state(r.body.id);
  assert.equal(next.externalSessionId, null);
  assert.equal(next.cwd, old.cwd);
  const transcript = (await h.api('GET', `/api/sessions/${next.id}/messages`)).body;
  const first = transcript.find((m) => m.kind === 'system');
  assert.ok(first.text.includes(title) && first.text.includes(pending));
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, due - Date.now()) + 250));
  const source = await state(chat.id);
  assert.equal(source.startRetryAt, null);
  assert.equal(source.turnCount, 2);
  assert.equal(source.externalSessionId, old.externalSessionId);
});

test('compression runs alone before queued work, once at high usage and once on overflow', async () => {
  const h2 = await startTestServer({ agents: { mock: { compressCommand: '/compress',
    env: { MOCK_AGENT_CONTEXT_WINDOW: '262000' } } } });
  try {
    const chat = (await h2.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', model: 'Qwen-Demo-4', cwd: root, prompt: '#usagehigh' })).body;
    const state = async () => (await h2.api('GET', '/api/state')).body.sessions.find((s) => s.id === chat.id);
    const settled = (count) => waitFor(async () => { const s = await state(); return s.turnCount === count && !s.pid && !s.turnClosing && s.status !== 'running' && s; }, { timeout: 20000 });
    const send = (text) => h2.api('POST', `/api/sessions/${chat.id}/messages`, { text });
    const log = async () => (await h2.api('GET', `/api/sessions/${chat.id}/messages`)).body.filter((m) => m.kind === 'user').map((m) => m.text);
    assert.ok((await settled(1)).context.tokens >= 230000);
    assert.equal((await h2.api('GET', `/api/sessions/${chat.id}/context?refresh=1`)).status, 200);
    await send('second task');
    assert.equal((await settled(3)).status, 'idle');
    assert.deepEqual(await log(), ['#usagehigh', '/compress', 'second task']);
    await send('#overflowalways');
    assert.equal((await settled(5)).status, 'error');
    assert.deepEqual((await log()).slice(-2), ['#overflowalways', '/compress']);
  } finally { await h2.close(); }
});

test('configured and global windows do not trigger proactive compression', async () => {
  const h2 = await startTestServer({ agents: {
    mock: { compressCommand: '/compress', models: [{ id: 'Qwen-Demo-4', context: '262000' }] },
    fallback: { launcher: 'mock', compressCommand: '/compress', contextFallbackTokens: 262000 },
  } });
  try {
    for (const [agent, source] of [['mock', 'configured'], ['fallback', 'global-fallback']]) {
      const chat = (await h2.api('POST', '/api/sessions', { kind: 'chat', agent, model: 'Qwen-Demo-4', cwd: root, prompt: '#usagehigh' })).body;
      const idle = (turnCount) => waitFor(async () => {
        const current = (await h2.api('GET', '/api/state')).body.sessions.find((s) => s.id === chat.id);
        return current.status === 'idle' && !current.pid && !current.turnClosing && current.turnCount >= turnCount && current;
      });
      const before = await idle(1);
      assert.ok(before.context.tokens >= 230000);
      assert.equal(before.contextWindow.source, source);
      await h2.api('POST', `/api/sessions/${chat.id}/messages`, { text: 'Продолжай работу' });
      assert.equal((await idle(2)).turnCount, 2);
      const transcript = (await h2.api('GET', `/api/sessions/${chat.id}/messages`)).body;
      assert.deepEqual(transcript.filter((m) => m.kind === 'user').map((m) => m.text), ['#usagehigh', 'Продолжай работу']);
    }
  } finally { await h2.close(); }
});

test('context overflow is never retried: the chat asks for a compaction and keeps its history', async () => {
  const h2 = await startTestServer({ session: { revive: { attempts: 10, delaysSec: [0.2] } } });
  try {
    const st = async (id) => (await h2.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
    const s = (await h2.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: 'привет' })).body;
    await waitFor(async () => (await st(s.id)).status === 'idle', { what: 'first turn' });
    await h2.api('POST', `/api/sessions/${s.id}/messages`, { text: 'дальше #overflow' });
    const said = await waitFor(async () => (await h2.api('GET', `/api/sessions/${s.id}/messages`)).body.find((m) => m.kind === 'error' && /Контекст сессии больше окна модели/.test(m.text)), { timeout: 15000, what: 'the compaction hint' });
    assert.match(said.text, /\/compress/);
    // a start retry would say «Повторю запуск сам через» and a mid-work one «продолжу сам через» — neither may happen
    const ms = (await h2.api('GET', `/api/sessions/${s.id}/messages`)).body;
    assert.ok(!ms.some((m) => /Повторю запуск сам через|продолжу сам через/.test(m.text)), JSON.stringify(ms.map((m) => m.text).slice(-6)));
    await new Promise((r) => setTimeout(r, 2500)); // past the shortest start retry: nothing came back on its own
    const after = await st(s.id);
    assert.equal(after.startRetryAt ?? null, null);
    assert.notEqual(after.status, 'running');
  } finally {
    await h2.close();
  }
});

test('«Стоп» drops the scheduled continue: no turn starts after the countdown it was waiting on', async () => {
  const h2 = await startTestServer({ session: { revive: { attempts: 5, delaysSec: [2] } } });
  try {
    const st = async (id) => (await h2.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
    const s = (await h2.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: 'привет' })).body;
    await waitFor(async () => (await st(s.id)).status === 'idle', { what: 'first turn' });
    await h2.api('POST', `/api/sessions/${s.id}/messages`, { text: 'сделай #crashalways' });
    await waitFor(async () => (await st(s.id)).revive?.due, { timeout: 15000, what: 'a continue scheduled' });
    await h2.api('POST', `/api/sessions/${s.id}/stop`);
    const stopped = await st(s.id);
    assert.equal(stopped.revive, null, 'the scheduled continue is gone');
    await new Promise((r) => setTimeout(r, 3000)); // past the delay it was scheduled for
    const after = await st(s.id);
    assert.equal(after.revive, null);
    assert.notEqual(after.status, 'running');
  } finally {
    await h2.close();
  }
});

test('a chat that keeps failing to start stops retrying after 4 failed starts in a row, whatever the retry kind', async () => {
  const h2 = await startTestServer({ session: { revive: { attempts: 10, delaysSec: [0.2] } } });
  try {
    const st = async (id) => (await h2.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
    const s = (await h2.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: 'привет' })).body;
    await waitFor(async () => (await st(s.id)).status === 'idle', { what: 'first turn' });
    await h2.api('POST', `/api/sessions/${s.id}/messages`, { text: 'сделай #crashalways' });
    const said = await waitFor(async () => (await h2.api('GET', `/api/sessions/${s.id}/messages`)).body.find((m) => m.kind === 'system' && /не стартует 4 раза подряд/.test(m.text)), { timeout: 30000, what: 'gave up' });
    assert.ok(said);
    await new Promise((r) => setTimeout(r, 1500)); // no more revive after that
    const x = await st(s.id);
    assert.deepEqual([x.status, x.startFailStreak], ['error', 4]);
    assert.ok((await h2.api('GET', '/api/state')).body.notifications.some((n) => n.sessionId === s.id && /не стартует 4 раза подряд/.test(n.text)));
  } finally {
    await h2.close();
  }
});

test('a read-only question outlives the provider wait and a late answer starts exactly one new turn', async () => {
  const h4 = await startTestServer({ orchestration: { askWaitMin: 0.02 } }); // ~1.2 s: the call returns, the turn ends
  try {
    const st = async (id) => (await h4.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
    const s = (await h4.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: 'привет' })).body;
    await waitFor(async () => (await st(s.id)).status === 'idle', { what: 'first turn' });
    await h4.api('POST', `/api/sessions/${s.id}/messages`, { text: 'спроси #ask что дальше? | да | нет' });
    const asked = await waitFor(async () => { const x = await st(s.id); return x.waitingFor === 'answer' && x; }, { timeout: 15000, what: 'it asks' });
    assert.equal(asked.waitingFor, 'answer');
    const messages = async () => (await h4.api('GET', `/api/sessions/${s.id}/messages`)).body;
    const after = await waitFor(async () => { const x = await st(s.id); return x.status === 'idle' && x.deferredQuestionCount === 1 && x; }, { timeout: 20000, what: 'provider released, question retained' });
    assert.equal(after.waitingFor, 'answer');
    assert.ok(!after.interrupted);
    const question = (await messages()).find(m => m.kind === 'question');
    assert.ok(question.question.awaitingLateAnswer);
    assert.deepEqual(question.question.options.map(o => o.label), ['да', 'нет']);
    const body = { answer: 'да', expectedTurn: question.turn, questionId: question.id };
    for (let i = 0; i < 2; i++) assert.equal((await h4.api('POST', `/api/sessions/${s.id}/answer`, body)).status, 200);
    const resumed = await waitFor(async () => { const x = await st(s.id); return x.status === 'idle' && x.turnCount === asked.turnCount + 1 && x; }, { what: 'resumed' });
    assert.equal(resumed.waitingFor, null);
    assert.equal(resumed.queued, 0);
    assert.equal((await messages()).filter(m => m.answerTo === question.id).length, 1);
  } finally {
    await h4.close();
  }
});

const acp = { launcher: 'mock', label: 'ACP mock', transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], approvalMode: 'auto', approvalModes: ['default', 'auto'] };

test('a completed retryable ACP error gets 5 retries and notices after the third and fifth', async () => {
  const h3 = await startTestServer({ session: { revive: { delaysSec: [0.2] } }, agents: { acpmock: acp } });
  try {
    const st = async (id) => (await h3.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
    const s = (await h3.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd: root, prompt: 'привет' })).body;
    await waitFor(async () => (await st(s.id)).status === 'idle', { what: 'first turn' });
    const sent = await h3.api('POST', `/api/sessions/${s.id}/messages`, { text: '#retryable-model-error' });
    assert.equal(sent.status, 200);
    const exhausted = await waitFor(async () => {
      const state = await st(s.id);
      return state.revive?.gaveUp && state;
    }, { timeout: 60000, what: 'gave up after the default attempts' });
    assert.equal(exhausted.turnCount, 7, 'initial turn, failed turn and five continuations');
    assert.equal(exhausted.revive.count, 5);
    assert.ok(!exhausted.acpRecovery);
    const ms = (await h3.api('GET', `/api/sessions/${s.id}/messages`)).body;
    assert.equal(ms.filter((m) => m.kind === 'error' && /Fixture model temporarily unavailable/.test(m.text)).length, 6);
    assert.ok(!ms.some((m) => m.kind === 'tool'));
    assert.ok(ms.some((m) => m.kind === 'system' && /попытка 5 из 5/.test(m.text)), 'five tries by default');
    const notes = (await h3.api('GET', '/api/state')).body.notifications.filter((n) => n.sessionId === s.id && n.kind === 'escalation');
    assert.ok(notes.some((n) => /обрывается уже 3 раза .*Продолжаю пробовать/.test(n.text)), JSON.stringify(notes.map((n) => n.text)));
    assert.ok(notes.some((n) => /после 5 повторов/.test(n.text)), 'and once more when they ran out');
  } finally {
    await h3.close();
  }
});

test('a submitted ACP disconnect holds follow-up input without scheduling a revive', async () => {
  const h3 = await startTestServer({ session: { revive: { delaysSec: [0.2] } }, agents: { acpmock: acp } });
  try {
    const { id } = (await h3.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd: root, prompt: 'привет' })).body;
    const state = async () => (await h3.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
    await waitFor(async () => (await state()).status === 'idle');
    const route = `/api/sessions/${id}`;
    const sent = await h3.api('POST', route + '/messages', { text: '#die', clientMessageId: 'revive-unknown-disconnect' });
    assert.equal(sent.status, 200);
    await waitFor(async () => (await state()).acpRecovery?.reason === 'unknown_delivery');
    assert.equal((await h3.api('POST', route + '/messages', { text: 'следующий ход' })).status, 200);
    const held = await state();
    assert.ok(!held.revive);
    assert.equal(held.turnCount, 2);
    assert.deepEqual(held.queue.map(({ text }) => text), ['следующий ход']);
    const receipt = await h3.api('GET', route + '/delivery/revive-unknown-disconnect');
    assert.equal(receipt.body.receipt.state, 'unknown_delivery');
  } finally {
    await h3.close();
  }
});
