// Session recovery after a restart: turns the harness could not continue are listed with a reason and resumed
// (or dismissed) on request, or automatically with recovery.autoResume.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../server/index.js';
import { createStore } from '../server/store.js';
import { CODE_ROOT } from '../server/config.js';
import { interruptReason } from '../server/sessions.js';
import { killTree, isAlive } from '../server/runner.js';
import { tmpDir, rmrf, waitFor } from './helpers.js';

const root = tmpDir();
const cwd = path.join(root, 'папка');
fs.mkdirSync(cwd);
process.env.MOCK_AGENT_STATE_DIR = path.join(root, 'mock-state');
const configFile = path.join(root, 'config.json');
fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
after(() => rmrf(root));

test('restart keeps the start-backoff deadline and counter and does not restore stopped or cancelled retries', async () => {
  const data = path.join(root, 'durable-backoff');
  let h = await harness(data, { recovery: { autoResume: true } });
  const lookup = (id) => h.state().then(({ sessions }) => sessions.find((session) => session.id === id));
  const control = async (action) => {
    const { instanceId } = (await h.api('GET', '/api/runtime/status')).body;
    assert.equal((await h.api('POST', '/api/runtime/' + action, { instanceId })).status, 200);
  };
  try {
    // Admit the initial sends only. Under load a three-second retry can fire before the other chats start.
    await control('pause');
    const retries = await Promise.all(['resume', 'stop', 'cancel'].map(async (operation) => {
      const { body: { id } } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd });
      const text = `#busy backoff-${operation}-${Date.now()} 1 привет`;
      const clientMessageId = 'backoff-' + operation;
      await h.api('POST', `/api/sessions/${id}/messages`, { text, clientMessageId, manualSend: true });
      const state = await waitFor(async () => { const s = await lookup(id); return s.startRetryAt && s; });
      return { id, operation, due: state.startRetryAt, count: state.startRetryCount };
    }));
    const [resume, stopped, cancelled] = retries;
    await h.api('POST', `/api/sessions/${stopped.id}/stop`, {});
    await h.api('POST', `/api/sessions/${cancelled.id}/cancel-retry`, {});
    await h.srv.close();
    h = await harness(data, { recovery: { autoResume: true } });
    const restored = await lookup(resume.id);
    assert.equal(restored.startRetryAt, resume.due);
    assert.equal(restored.startRetryCount, resume.count);
    await control('resume');
    await waitFor(async () => (await h.messages(resume.id)).some((message) =>
      message.kind === 'assistant' && message.at >= resume.due), { what: 'one retry after the original deadline' });
    assert.equal((await h.messages(resume.id)).filter((message) => message.clientMessageId === 'backoff-resume').length, 1);
    assert.equal((await lookup(stopped.id)).status, 'stopped');
    for (const id of [stopped.id, cancelled.id]) {
      assert.equal((await lookup(id)).startRetryAt, null);
      assert.equal((await h.messages(id)).some((message) => message.kind === 'assistant'), false);
    }
  } finally { await h.srv.close(); }
});

async function harness(dataDir, extra = {}) {
  const srv = await startServer({ dataDir, configFile, port: 0, configOverrides: { defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } }, ...extra } });
  const api = async (method, p, body) => {
    const res = await fetch(srv.url + p, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const state = async () => (await api('GET', '/api/state')).body;
  const messages = async (id) => (await api('GET', `/api/sessions/${id}/messages`)).body;
  return { srv, api, state, messages };
}

/** Two slow turns, then the harness stops and their processes die while it is down (a reboot would do the same). */
async function interruptedPair(dataDir, { leaveServerJson = false, count = 2 } = {}) {
  const h = await harness(dataDir);
  const ids = [];
  for (let i = 0; i < count; i++) {
    const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt: '#slow' })).body;
    await waitFor(async () => (await h.messages(s.id)).some((m) => m.kind === 'assistant' && m.text.includes('slow')), { what: 'slow output' });
    ids.push(s.id);
  }
  await h.srv.close();
  const db = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
  for (const id of ids) {
    const { pid } = db.sessions.find((s) => s.id === id);
    if (isAlive(pid)) killTree(pid);
    await waitFor(() => !isAlive(pid), { what: 'agent killed' });
  }
  if (leaveServerJson) fs.writeFileSync(path.join(dataDir, 'server.json'), JSON.stringify({ url: 'http://127.0.0.1:1', pid: 999999 }));
  return ids;
}

test('interrupted turns: reason, recovery notification, GET lists them, resume continues via --resume, dismiss clears', async () => {
  const dataDir = path.join(root, 'данные 1');
  const [a, b] = await interruptedPair(dataDir);
  const h = await harness(dataDir);
  try {
    const list = (await h.api('GET', '/api/recovery')).body;
    assert.deepEqual(list.sessions.map((s) => s.id).sort(), [a, b].sort());
    const item = list.sessions.find((s) => s.id === a);
    assert.deepEqual([item.reason, item.cwd, item.role], ['harness_restart', cwd, 'solo']);
    assert.match(item.lastActivity, /^read_file README\.md$|slow/);
    assert.match(list.message, /Был перезапуск/);
    const st = await h.state();
    assert.ok(st.notifications.some((n) => n.kind === 'recovery' && n.text === 'Прервано агентов: 2'));
    assert.equal(st.sessions.find((s) => s.id === a).status, 'idle');

    const second = list.sessions.find(s => s.id === b);
    for (const action of ['resume', 'dismiss']) {
      const stale = await h.api('POST', '/api/recovery/' + action, {
        sessionIds: [a, b], expectedRevisions: [item.revision, 'old'], message: 'Продолжай',
      });
      assert.equal(stale.status, 409);
      assert.deepEqual((await h.api('GET', '/api/recovery')).body.sessions, list.sessions);
    }
    assert.ok(second.revision && second.revision !== item.revision);
    const r = (await h.api('POST', '/api/recovery/resume', { sessionIds: [a], expectedRevisions: [item.revision], message: 'Продолжай' })).body;
    assert.deepEqual(r, { resumed: [a] });
    await waitFor(async () => (await h.messages(a)).some((m) => m.kind === 'assistant' && /resumed .*turn 2/.test(m.text)), { what: 'resumed turn' });
    assert.ok((await h.messages(a)).some((m) => m.kind === 'user' && m.text === 'Продолжай'));
    assert.deepEqual((await h.api('POST', '/api/recovery/dismiss', { sessionIds: [b] })).body, { dismissed: [b] });
    assert.deepEqual((await h.api('GET', '/api/recovery')).body.sessions, []);
    assert.equal((await h.api('POST', '/api/recovery/resume', { sessionIds: 'x' })).status, 400);
    await waitFor(async () => (await h.state()).sessions.find((s) => s.id === a).status === 'idle', { what: 'resumed turn done' });
  } finally {
    await h.srv.close();
  }
});

test('crash (server.json left behind) and autoResume: the configured message goes out on startup', async () => {
  const dataDir = path.join(root, 'данные 2');
  const [a] = await interruptedPair(dataDir, { leaveServerJson: true });
  const h = await harness(dataDir, { recovery: { autoResume: true } });
  try {
    await waitFor(async () => (await h.messages(a)).some((m) => m.kind === 'user' && /^Был перезапуск/.test(m.text)), { what: 'auto-resume message' });
    await waitFor(async () => (await h.state()).sessions.every((s) => s.status === 'idle' && !s.interrupted), { what: 'both resumed', timeout: 30000 });
    const last = (await h.messages(a)).filter((m) => m.kind === 'system').map((m) => m.text);
    assert.ok(last.some((t) => /Harness перезапущен/.test(t)));
    assert.equal((await h.api('GET', '/api/settings')).body.recovery.autoResume, true);
  } finally {
    await h.srv.close();
  }
  const dataDir3 = path.join(root, 'данные 3');
  const [c] = await interruptedPair(dataDir3, { leaveServerJson: true, count: 1 });
  const h3 = await harness(dataDir3);
  try {
    assert.deepEqual((await h3.api('GET', '/api/recovery')).body.sessions.map((s) => [s.id, s.reason]), [[c, 'crash']]);
  } finally {
    await h3.srv.close();
  }
  assert.equal(interruptReason({ startedAt: 1000, bootTime: 2000, crashed: true }), 'reboot');
  assert.equal(interruptReason({ startedAt: 3000, bootTime: 2000, crashed: true }), 'crash');
  assert.equal(interruptReason({ startedAt: 3000, bootTime: 2000, crashed: false }), 'harness_restart');
});

test('recovery lists leads only: cut sub-agents go under their orchestrator, which gets them by id and decides', async () => {
  const dataDir = path.join(root, 'данные лидеры');
  fs.mkdirSync(dataDir);
  const at = Date.now() - 60000;
  const cut = { status: 'running' }; // running when the harness went down: this startup marks them «прервана»
  const chat = (id, extra = {}) => ({
    id, kind: 'chat', title: id, agent: 'mock', launcherId: 'mock', cwd, workspaceId: null, branch: null, role: 'solo', parentId: null,
    taskId: null, status: 'idle', externalSessionId: null, settingsPath: null, model: null, approvalMode: null, autoReport: false, queued: 0,
    queue: [], preview: '', command: null, pid: null, createdAt: at, lastActivityAt: at, everStarted: true, ...extra,
  });
  const sessions = [
    chat('s_coord', { role: 'coordinator', ...cut }),
    chat('s_worker', { role: 'worker', parentId: 's_coord', ...cut }),
    chat('s_lead', {}), // not cut itself: its cut helper is still its call
    chat('s_helper', { role: 'worker', parentId: 's_lead', ephemeral: true, ...cut }),
    // a built-in background sub-agent left running by the crash: the lead's row says it was cut too
    chat('s_lead~call_bg', { virtual: true, background: true, parentId: 's_lead', status: 'running' }),
  ];
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ seq: { task: 0 }, tasks: [], workspaces: [], notifications: [], sessions }));
  const h = await harness(dataDir);
  try {
    const list = (await h.api('GET', '/api/recovery')).body.sessions;
    assert.deepEqual(list.map((x) => [x.id, x.interrupted, x.subagents.map((y) => y.id)]).sort(), [['s_coord', true, ['s_worker']], ['s_lead', false, ['s_helper', 's_lead~call_bg']]]);
    // naming the sub-agent means its lead
    const r = (await h.api('POST', '/api/recovery/resume', { sessionIds: ['s_worker', 's_helper'], message: 'продолжай' })).body;
    assert.deepEqual(r.resumed.sort(), ['s_coord', 's_lead']);
    const told = await waitFor(async () => (await h.messages('s_coord')).find((m) => m.kind === 'user'), { what: 'coordinator told' });
    assert.match(told.text, /^продолжай\n\n\[harness\] .*s_worker «s_worker».*send_message.*worker_stop/s);
    const leadNote = (await waitFor(async () => (await h.messages('s_lead')).find((m) => m.kind === 'user'))).text;
    assert.match(leadNote, /^\[harness\] .*s_helper/, 'a lead that was not cut gets only the list');
    assert.match(leadNote, /Встроенные субагенты оборвались.*«s_lead~call_bg».*запусти заново/s, 'a built-in one is not offered send_message');
    assert.equal((await h.state()).sessions.find((s) => s.id === 's_lead~call_bg').status, 'failed', 'its chat is not «running» forever');
    const st = await h.state();
    assert.ok(['s_worker', 's_helper'].every((id) => !st.sessions.find((s) => s.id === id).interrupted), 'no longer listed');
    assert.equal((await h.messages('s_worker')).filter((m) => m.kind !== 'system').length, 0, 'the sub-agent is not started by the harness (only its «ход прерван» line)');
    assert.equal((await h.api('GET', '/api/recovery')).body.sessions.length, 0);
  } finally {
    await h.srv.close();
  }
});

test('after a restart nothing starts unasked: an old «прервана» is not offered again, a queued message waits in the dialog', async () => {
  const at = Date.now() - 3600000;
  const chat = (id, extra = {}) => ({
    id, kind: 'chat', title: id, agent: 'mock', launcherId: 'mock', cwd, workspaceId: null, branch: null, role: 'solo', parentId: null,
    taskId: null, status: 'idle', externalSessionId: null, settingsPath: null, model: null, approvalMode: null, autoReport: false, queued: 0,
    queue: [], preview: '', command: null, pid: null, createdAt: at, lastActivityAt: at, everStarted: true, ...extra,
  });
  const db = () => ({ seq: { task: 0 }, tasks: [], workspaces: [], notifications: [], sessions: [
    chat('s_old', { interrupted: { at, reason: 'reboot', lastActivity: 'Edit' } }), // offered by an earlier restart, ignored
    chat('s_queued', { queue: [{ id: 'q1', from: 'harness', at, text: '[harness] Предыдущий ход оборвался. Продолжи.' }], queued: 1 }),
  ] });
  const dataDir = path.join(root, 'данные очередь');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(db()));
  const h = await harness(dataDir);
  try {
    const list = (await waitFor(async () => { const b = (await h.api('GET', '/api/recovery')).body; return b.sessions.length ? b : null; }, { what: 'listed' })).sessions;
    assert.deepEqual(list.map((x) => [x.id, x.lastActivity]), [['s_queued', 'в очереди: 1']], 'the old one is not offered; the queued one is');
    assert.equal((await h.state()).sessions.find((s) => s.id === 's_old').interrupted, null);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await h.messages('s_queued')).filter((m) => m.kind !== 'system').length, 0, 'its queue did not start by itself');
    await h.api('POST', '/api/recovery/resume', { sessionIds: ['s_queued'] });
    await waitFor(async () => (await h.messages('s_queued')).some((m) => m.kind === 'user' && /Предыдущий ход оборвался/.test(m.text)), { what: 'its queue went' });
    assert.ok(!(await h.messages('s_queued')).some((m) => m.kind === 'user' && /^Был перезапуск/.test(m.text)), 'no «был перезапуск» text: it was not cut mid-turn');
    await waitFor(async () => (await h.state()).sessions.find((s) => s.id === 's_queued').status !== 'running', { what: 'its turn over' }); // a hand-made db: the turn may fail, it ran
  } finally {
    await h.srv.close();
  }
  // «Продолжать прерванные сессии сами»: the queue goes without a question
  const dataDir2 = path.join(root, 'данные очередь авто');
  fs.mkdirSync(dataDir2);
  fs.writeFileSync(path.join(dataDir2, 'db.json'), JSON.stringify(db()));
  const h2 = await harness(dataDir2, { recovery: { autoResume: true } });
  try {
    await waitFor(async () => (await h2.messages('s_queued')).some((m) => m.kind === 'user' && /Предыдущий ход оборвался/.test(m.text)), { what: 'started by itself' });
    assert.deepEqual((await h2.api('GET', '/api/recovery')).body.sessions, []);
    await waitFor(async () => (await h2.state()).sessions.find((s) => s.id === 's_queued').status !== 'running', { what: 'its turn over' }); // a hand-made db: the turn may fail, it ran
  } finally {
    await h2.srv.close();
  }
});

test('manual confirmation of legacy inspection with no queued input keeps its read-only mode and starts no turn', async () => {
  const data = path.join(root, 'legacy-confirm');
  let h = await harness(data);
  const { body: { id } } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd });
  await h.srv.close();
  const file = path.join(data, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(db.sessions.find(s => s.id === id), { startBlocked: 'reconciliation', investigationOnly: true, turnCount: 2 });
  fs.writeFileSync(file, JSON.stringify(db));
  h = await harness(data);
  try {
    const row = (await h.state()).sessions.find(s => s.id === id);
    const input = { sessionId: id, revision: row.reconciliationRevision, confirmed: true };
    const accepted = await h.api('POST', '/api/recovery/confirm', input);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.investigationOnly, true);
    assert.equal(accepted.body.startBlocked, null);
    assert.equal(accepted.body.turnCount, 2);
    assert.equal(accepted.body.queue.length, 0);
    assert.equal((await h.api('POST', '/api/recovery/confirm', input)).status, 409);
  } finally { await h.srv.close(); }
});

test('a failed inspection leaves the next message queued for manual verification, including after a restart', async () => {
  const data = path.join(root, 'failed-inspection');
  let h = await harness(data);
  const { body: { id } } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd });
  await h.srv.close();
  const file = path.join(data, 'db.json'), db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.sessions.find(s => s.id === id).interrupted = { at: Date.now(), reason: 'unknown_result', lastActivity: 'git push' };
  fs.writeFileSync(file, JSON.stringify(db));
  h = await harness(data, { agents: { mock: { modelsDiscovery: null, command: [process.execPath, path.join(root, 'missing-agent.cjs')] } } });
  const session = () => h.state().then(state => state.sessions.find(s => s.id === id));
  try {
    assert.equal((await h.api('POST', '/api/recovery/resume', { sessionIds: [id] })).status, 200);
    await waitFor(async () => { const s = await session(); return s.status === 'error' && !s.pid && !s.turnClosing; });
    const text = 'Read the report';
    const sent = await h.api('POST', '/api/sessions/' + id + '/messages', { text, clientMessageId: 'after-failed-check' });
    assert.equal(sent.body.wait, 'review');
    assert.deepEqual((await session()).queue.map(q => q.text), [text]);
    await h.srv.close();
    h = await harness(data, { recovery: { autoResume: true } });
    const pending = await session();
    assert.equal(pending.startBlocked, 'reconciliation');
    assert.equal(pending.turnCount, 1);
    assert.deepEqual(pending.queue.map(q => q.text), [text]);
    assert.equal((await h.api('POST', '/api/recovery/confirm', { sessionId: id, revision: pending.reconciliationRevision, confirmed: true })).status, 200);
    await waitFor(async () => { const s = await session(); return s.status === 'idle' && !s.turnClosing && s.turnCount === 2; });
    assert.equal((await h.messages(id)).filter(m => m.clientMessageId === 'after-failed-check').length, 1);
  } finally { await h.srv.close(); }
});

test('manual early retry consumes one scheduled attempt and cannot replay its timer', async () => {
  const h = await harness(path.join(root, 'retry-now'));
  try {
    const { body: { id } } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd });
    const status = async () => (await h.state()).sessions.find(s => s.id === id);
    const clientMessageId = 'manual-retry-now';
    await h.api('POST', '/api/sessions/' + id + '/messages', { text: '#busy immediate 2 работа', clientMessageId });
    const due = await waitFor(async () => (await status()).startRetryAt);
    const retry = expectedRetryAt => h.api('POST', '/api/sessions/' + id + '/revive', { expectedRetryAt });
    assert.equal((await retry(due + 1)).status, 409);
    assert.equal((await retry(due)).status, 200);
    assert.equal((await retry(due)).status, 409);
    const next = await waitFor(async () => { const s = await status(); return s.startRetryCount === 2 && s.startRetryAt; });
    assert.equal((await retry(next)).status, 200);
    await waitFor(async () => (await h.messages(id)).some(m => m.kind === 'assistant'));
    assert.equal((await h.messages(id)).filter(m => m.clientMessageId === clientMessageId).length, 1);
  } finally { await h.srv.close(); }
});

test('confirmation of an empty queue can resume exactly once without replaying the interrupted message', async () => {
  const data = path.join(root, 'confirm-and-resume');
  let h = await harness(data);
  const { body: { id } } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd });
  await h.srv.close();
  const file = path.join(data, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(db.sessions.find(s => s.id === id), { startBlocked: 'reconciliation', investigationOnly: true,
    reconciliation: { id: 'checked', investigationOnly: false }, status: 'idle' });
  fs.writeFileSync(file, JSON.stringify(db));
  h = await harness(data);
  try {
    const { reconciliationRevision: revision } = (await h.state()).sessions.find(s => s.id === id);
    const confirm = () => h.api('POST', '/api/recovery/confirm', { sessionId: id, revision, confirmed: true, continueWork: true });
    assert.deepEqual((await Promise.all([confirm(), confirm()])).map(r => r.status).sort(), [200, 409]);
    await waitFor(async () => (await h.messages(id)).some(m => m.kind === 'assistant'));
    assert.equal((await h.messages(id)).filter(m => m.kind === 'user' && m.text.includes('результат проверен пользователем')).length, 1);
  } finally { await h.srv.close(); }
});

test('legacy restart on a local question resumes directly, but a write in the same turn stays fenced', async () => {
  const data = path.join(root, 'ask-only-legacy');
  let h = await harness(data);
  const create = async () => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd })).body.id;
  const ids = [await create(), await create(), await create()];
  await h.srv.close();
  const store = createStore(data);
  try {
    for (const id of ids) {
      const session = store.db.sessions.find(s => s.id === id);
      Object.assign(session, { turnCount: 1, status: 'error', interrupted: {
        at: Date.now() - 15000, reason: 'unknown_result', lastActivity: 'harness.ask {"question":"Какой сервис?"}',
      } });
      const add = (kind, fields) => store.putMessage(id, { id: id + '-' + store.messages(id).length, kind,
        sessionId: id, turn: 1, at: Date.now() - 16000, text: '', ...fields });
      add('user', { from: 'user', text: 'Уточни название сервиса', deliveryState: 'unknown_delivery' });
      add('question', { text: 'Какой сервис?', question: { text: 'Какой сервис?', source: 'harness', options: [], answered: true, ...(id === ids[2] && { resolved: 'expired' }) } });
      if (id === ids[1]) add('tool', { tool: { name: 'write_file', status: 'ok' } });
      add('tool', { tool: { name: 'harness.ask', status: 'error' } });
      store.commitTranscript(id);
    }
    store.commitDb();
  } finally { store.close(); }
  h = await harness(data);
  try {
    const list = (await h.api('GET', '/api/recovery')).body.sessions;
    assert.equal(list.find(x => x.id === ids[0]).reason, 'harness_restart');
    assert.equal(list.find(x => x.id === ids[1]).reason, 'unknown_result');
    assert.ok(!list.some(x => x.id === ids[2]));
    const recovered = (await h.state()).sessions.find(x => x.id === ids[2]);
    assert.equal(recovered.waitingFor, 'answer');
    assert.equal(recovered.status, 'idle');
    const question = (await h.messages(ids[2])).find(m => m.kind === 'question');
    const body = { answer: 'ledger', expectedTurn: 1, questionId: question.id };
    assert.equal((await h.api('POST', '/api/sessions/' + ids[2] + '/answer', body)).status, 200);
    await waitFor(async () => (await h.state()).sessions.some(x => x.id === ids[2] && x.turnCount === 2 && x.status === 'idle'));
    assert.equal((await h.messages(ids[2])).filter(m => m.answerTo === question.id).length, 1);
    assert.deepEqual((await h.api('POST', '/api/recovery/resume', { sessionIds: [ids[0]] })).body.resumed, [ids[0]]);
    await waitFor(async () => (await h.state()).sessions.some(x => x.id === ids[0] && x.turnCount === 2 && x.status === 'idle'));
    assert.equal((await h.state()).sessions.find(x => x.id === ids[0]).startBlocked ?? null, null);
  } finally { await h.srv.close(); }
});
