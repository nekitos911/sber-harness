import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { loadConfig } from '../server/config.js';
import { runMutation } from '../server/integrations/mutations.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';

import { tmpDir, rmrf } from './helpers.js';
import { acpHookTimedOut, acpTransportInterrupted, connectionRetry } from '../server/acp-recovery.js';
const stock = fileURLToPath(new URL('../harness.config.json', import.meta.url));
const peer = fileURLToPath(new URL('./fixtures/acp-transport-recovery.mjs', import.meta.url));
const input = 'ORIGINAL-NEVER-REPLAY-FIXTURE';
const queued = 'NEXT-QUEUED-FIXTURE';

async function until(predicate, label) {
  const deadline = Date.now() + 15000;
  do {
    const observed = predicate();
    if (observed) return observed;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + label);
}

async function fixture(t, mode, autoResume = true) {
  const root = tmpDir('acp-transport-');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  execFileSync('git', ['init', '-q', '-b', 'fixture'], { cwd });
  const writeTarget = path.join(cwd, 'evidence.txt');
  const writeResult = path.join(root, 'write-result.json');
  fs.writeFileSync(writeTarget, 'original\n');
  const log = path.join(root, 'calls.jsonl');
  const release = path.join(root, 'release');
  const configFile = path.join(root, 'harness.config.json');
  fs.copyFileSync(stock, configFile);
  const dataDir = path.join(root, 'data');
  const config = loadConfig({ root, configFile, dataDir, overrides: { defaultAgent: 'mock', mcpServersFrom: null,
    history: { adopt: false }, recovery: { autoResume }, agents: { mock: {
      transport: 'acp', modelsDiscovery: null, userHooks: false, acpClientFs: true, command: [process.execPath, peer],
      env: { PROBE_LOG: log, PROBE_RELEASE: release, PROBE_MODE: mode, PROBE_WRITE: writeTarget, PROBE_WRITE_RESULT: writeResult }
    } } } });
  let store;
  let sessions;
  function open() {
    store = createStore(dataDir);
    sessions = createSessions({ store, config, bus: { send() {} }, getUrl: () => '', issueAgentToken: () => 'fixture' });
  }
  open();
  t.after(async () => { await sessions.close(); store.close(); rmrf(root); });
  const chat = await sessions.create({ cwd });
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { chat, calls, config, writeTarget, writeResult, get sessions() { return sessions; }, get store() { return store; },
    release: () => fs.writeFileSync(release, ''),
    async restart(snapshot) {
      await sessions.close();
      store.close();
      if (snapshot) fs.writeFileSync(path.join(dataDir, 'db.json'), snapshot);
      open();
      await sessions.resumeRuns();
    },
    async start() {
      sessions.deliver(chat.id, { text: input, clientMessageId: 'original-001' });
      await until(() => calls().length === 1, 'original ACP prompt');
    },
    queue() { sessions.deliver(chat.id, { text: queued, clientMessageId: 'queued-001', deliveryMode: 'queue' }); },
    receipt() { return sessions.readDelivery(chat.id, 'original-001').receipt.state; },
  };
}

test('only transient handshakes reconnect, with five bounded attempts and no prompt replay', () => {
  const failure = { method: 'session/new', code: -32603, message: 'Internal error: Connection error.' };
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(n => connectionRetry({ rpcFailure: failure }, n)?.delayMs),
    [1000, 2000, 4000, 8000, 15000, undefined]);
  for (const patch of [{ method: 'session/prompt' }, { httpStatus: 403 }, { httpStatus: 401 },
    { httpStatus: 400 }, { retryAfter: '80' }, { httpStatus: 429 }, { message: 'Invalid configuration' }]) {
    assert.equal(connectionRetry({ rpcFailure: { ...failure, ...patch } }, 1), null);
  }
  for (const e of [{ credentials: true }, { stopped: true }, { errorCode: 'ACCESS_DENIED' }, { rpcTimedOut: true }]) {
    assert.equal(connectionRetry({ transportClosed: true, ...e }, 1), null);
  }
});

for (const mode of ['startup-reconnect', 'inspection-reconnect', 'stop-reconnect']) {
  test('ACP reconnects before prompt delivery: ' + mode, async t => {
    const inspection = mode === 'inspection-reconnect';
    const f = await fixture(t, inspection ? mode : 'startup-reconnect');
    if (inspection) {
      await f.start();
      f.queue();
      f.release();
    } else f.queue();
    const progress = await until(() => f.sessions.view(f.chat).acpConnection.reconnect ||
      (inspection ? f.chat.acpRecovery?.state === 'exhausted' : f.chat.status === 'error'),
      'reconnection scheduled');
    assert.equal(progress.attempt, 1);
    assert.equal(progress.limit, 5);
    assert.equal(f.calls().length, inspection ? 1 : 0);
    if (mode === 'stop-reconnect') f.sessions.stop(f.chat.id, { byUser: true });
    await until(() => !f.sessions.isRunning(f.chat.id), 'reconnection settled');
    assert.equal(f.sessions.view(f.chat).acpConnection.reconnect, undefined);
    if (mode === 'stop-reconnect') {
      assert.equal(f.chat.status, 'stopped');
      assert.equal(f.calls().length, 0);
    } else if (inspection) {
      assert.equal(f.receipt(), 'unknown_delivery');
      assert.equal(f.calls().length, 2);
      assert.match(f.calls()[1].prompt, /Не меняй файлы/);
      assert.equal(f.chat.startBlocked, 'reconciliation');
    } else {
      assert.equal(f.chat.turnCount, 1);
      assert.equal(f.calls().length, 1);
      assert.equal(f.sessions.readDelivery(f.chat.id, 'queued-001').receipt.state, 'completed');
    }
  });
}

test('startup retries and reconnects share a budget when a provider switches 500 to 503 and back', async t => {
  const f = await fixture(t, 'mixed-startup');
  f.queue();
  await until(() => f.chat.startRetryAt, 'provider retry');
  assert.equal(f.chat.startRetryCount, 1);
  f.sessions.revive(f.chat.id, { expectedRetryAt: f.chat.startRetryAt });
  const progress = await until(() => f.sessions.view(f.chat).acpConnection.reconnect, 'connection retry');
  assert.equal(progress.attempt, 2);
  await until(() => f.chat.startRetryAt, 'next provider retry');
  assert.equal(f.chat.startRetryCount, 3);
  assert.equal(f.chat.queue.length, 1);
  assert.equal(f.calls().length, 0);
  f.sessions.stop(f.chat.id, { byUser: true });
});

test('a transient session/load failure reconnects to the same context instead of falling back to session/new', async t => {
  const f = await fixture(t, 'reload');
  f.queue();
  await until(() => f.calls().length === 1 && !f.sessions.isRunning(f.chat.id), 'initial request');
  await f.restart();
  const id = f.chat.id;
  f.sessions.deliver(id, { text: queued + ' second', clientMessageId: 'queued-002' });
  await until(() => f.calls().length >= 2 && !f.sessions.isRunning(id), 'loaded request');
  const calls = f.calls();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].sessionId, calls[1].sessionId);
  assert.equal(f.sessions.readDelivery(id, 'queued-002').receipt.state, 'completed');
  assert.doesNotMatch(calls[1].prompt, /прежняя сессия не загрузилась/);
});

test('only an explicit timeout on this RPC qualifies for hook recovery', () => {
  const timeout = 'Request timed out waiting for hook-execution-response';
  const failure = { method: 'session/prompt', sessionId: 'live', code: -32603, details: timeout };
  const result = { sessionId: 'live', promptFailure: failure, stderrTail: timeout };
  assert.equal(acpHookTimedOut(result), true);
  assert.equal(acpHookTimedOut({ startFailure: { method: 'session/new', details: timeout } }), true);
  for (const change of [{ details: 'registered event hook-execution-response' }, { httpStatus: 500 },
    { code: 403 }, { sessionId: 'other' }]) {
    assert.equal(acpHookTimedOut({ ...result, promptFailure: { ...failure, ...change } }), false);
  }
});

for (const status of [403, 500]) for (const noise of ['', '-stderr']) {
  test(`HTTP ${status}${noise} is not evidence that a hook timed out`, async t => {
    const f = await fixture(t, 'refusal-' + status + noise, false);
    await f.start();
    await until(() => !f.sessions.isRunning(f.chat.id) && f.chat.finishedAt, 'final refusal');
    assert.equal(f.calls().length, 1);
    assert.equal(f.receipt(), 'unknown_delivery');
    if (status === 403) assert.equal(f.chat.startBlocked, 'permission');
  });
}

for (const order of ['ab', 'ba']) test('parallel tools report the last completion, start order ' + order, async t => {
  const f = await fixture(t, 'parallel-' + order, false);
  await f.start();
  await until(() => !f.sessions.isRunning(f.chat.id) && f.chat.finishedAt, 'parallel read results');
  assert.equal(f.calls().length, 1);
  assert.equal(f.chat.incompleteReason, 'tool_error');
  const history = f.store.messages(f.chat.id);
  const stops = history.filter(m => m.systemInfo === 'tool-stop');
  assert.equal(stops.length, 1);
  const cause = history.find(m => m.id === stops[0].stoppedToolMessageId);
  assert.equal(cause?.tool?.id, 'a');
  assert.equal(cause.tool.status, 'error');
  assert.equal(stops[0].turn, cause.turn);
  f.queue();
  await until(() => f.calls().length === 2 && !f.sessions.isRunning(f.chat.id), 'second turn');
  const after = f.store.messages(f.chat.id).filter(m => m.systemInfo === 'tool-stop');
  assert.equal(after[0].stoppedToolMessageId, cause.id);
  assert.notEqual(after[1].stoppedToolMessageId, cause.id);
});

test('resuming a lead does not clear an unconfirmed outcome in a child chat', async t => {
  const { sessions, chat, store } = await fixture(t, 'idle', false);
  sessions.pauseExecution(true);
  const child = { ...chat, id: 's_child', parentId: chat.id, role: 'worker', queue: [],
    interrupted: { at: Date.now(), reason: 'unknown_result' } };
  store.db.sessions.push(child);
  chat.interrupted = { at: Date.now(), reason: 'unknown_result' };
  sessions.recoveryResume([chat.id], 'Inspect');
  assert.equal(chat.startBlocked, 'reconciliation');
  assert.equal(child.interrupted?.reason, 'unknown_result');
  sessions.deliver(child.id, { text: 'Follow up', clientMessageId: 'pending-child' });
  assert.equal(child.interrupted?.reason, 'unknown_result');
  assert.ok(sessions.recoveryList().sessions.some(s => s.id === child.id));
  assert.deepEqual(sessions.recoveryResume([child.id], 'Inspect').resumed, [child.id]);
  assert.equal(child.startBlocked, 'reconciliation');
  assert.equal(child.queue[0].recoveryReadOnly, true);
  assert.equal(child.queue[1].text, 'Follow up');
});

test('dismissing a child inspection leaves a separate parent interruption visible', async t => {
  const { sessions, chat, store } = await fixture(t, 'idle', false);
  const child = { ...chat, id: 's_child', parentId: chat.id, role: 'worker',
    interrupted: { at: Date.now(), reason: 'unknown_result' } };
  store.db.sessions.push(child);
  chat.interrupted = { at: Date.now(), reason: 'crash' };
  assert.deepEqual(sessions.recoveryDismiss([child.id], true).dismissed, [child.id]);
  assert.equal(chat.interrupted?.reason, 'crash');
  assert.ok(child.interrupted.dismissedAt);
});

function priorPlan(f, shape) {
  const { chat, store } = f;
  const plan = { id: 'old-plan', owner: chat.id, settledAt: 1, nodes: [{ state: 'accepted' }, { state: 'accepted' }] };
  chat.orchestrationPlan = plan;
  if (shape === 'stale-summary') chat.orchestrationPlan = { ...plan, settledAt: null };
  if (shape === 'stale-canonical') plan.settledAt = null;
  if (shape === 'unknown') plan.nodes[1].integrationOutcome = { kind: 'unknown' };
  (store.db.orchestrationPlans ||= {})[plan.id] = plan;
}

test('a provider message alone is not proof of a pipe failure or a matching RPC', () => {
  const request = { promptFailed: true, promptSent: true, sessionId: 'original', sideEffectPossible: true };
  const rpc = { requestId: 7, method: 'session/prompt', sessionId: 'original', code: -32603,
    message: 'Internal error', details: 'Connection error.' };
  const closed = 'Процесс ACP-агента завершился: канал вывода закрыт';
  assert.equal(acpTransportInterrupted({ ...request, error: closed }), false);
  assert.equal(acpTransportInterrupted({ ...request, transportClosed: true, error: 'closed' }), true);
  assert.equal(acpTransportInterrupted({ ...request, promptFailure: rpc }), true);
  for (const bad of [{ method: 'session/load' }, { requestId: null }, { sessionId: 'other' },
    { details: 'Connection error. Retry the command' }, { httpStatus: 429 }, { httpStatus: 401 },
    { httpStatus: 403 }, { code: 400 }, { retryAfter: '100' }]) {
    assert.equal(acpTransportInterrupted({ ...request, promptFailure: { ...rpc, ...bad } }), false);
  }
  for (const bad of ['sawResult', 'workspaceDenied', 'permissionRejected', 'compressionFailure', 'cancelUnsettled', 'stopped']) {
    assert.equal(acpTransportInterrupted({ ...request, promptFailure: rpc, [bad]: true }), false);
  }
});

test('connection failure after a user answer starts just one inspection and keeps the answer unconfirmed', async t => {
  const f = await fixture(t, 'connection');
  const q = f.sessions.openQuestion(f.chat.id, 'Какой вариант?', ['Сохранить', 'Остановить']);
  f.sessions.answerQuestion(f.chat.id, { questionId: q.id, answer: 'Сохранить', expectedTurn: q.turn });
  await until(() => f.calls().length === 1, 'question answer');
  f.release();
  await until(() => f.chat.startBlocked || f.chat.acpRecovery?.state === 'required', 'decision on answer');
  assert.equal(f.chat.startBlocked, 'reconciliation');
  assert.equal(f.calls().length, 2);
  assert.doesNotMatch(f.calls()[1].prompt, /Сохранить|Какой вариант/);
  const context = JSON.stringify(f.calls()[1].references);
  assert.match(context, /Какой вариант/);
  assert.match(context, /Сохранить/);
  const history = f.store.messages(f.chat.id);
  assert.equal(history.find(m => m.id === q.id).question.answerDelivery, 'unknown_delivery');
  assert.equal(history.filter(m => m.answerTo === q.id).length, 1);
});

test('a settled local read recovers once with its plan and continues without replaying the initial command', async t => {
  const f = await fixture(t, 'settled');
  f.sessions.deliver(f.chat.id, { text: 'Сверить библиотеку, без отправки. token=redact-this', clientMessageId: 'original-001' });
  await until(() => f.chat.startBlocked || f.chat.lastRecovery && f.chat.turnCount === 3 && f.chat.status === 'idle',
    'automatic continuation after verification');
  assert.equal(f.chat.startBlocked ?? null, null);
  assert.equal(f.chat.turnCount, 3);
  const calls = f.calls();
  assert.equal(calls.length, 3);
  assert.notEqual(calls[0].sessionId, calls[1].sessionId);
  assert.match(calls[1].prompt, /Не меняй файлы/);
  assert.match(calls[2].prompt, /Продолжение после сверки/);
  assert.match(JSON.stringify(calls[2].references), /Исход операции не подтверждён/);
  for (const call of calls.slice(1)) {
    const data = JSON.stringify(call.references);
    assert.match(data, /Сверить библиотеку, без отправки/);
    assert.match(data, /Проверить сборку/);
    assert.match(data, /docs\/plans\/feature.md/);
    assert.doesNotMatch(data, /redact-this|SENSITIVE_FILE_CONTENT/);
  }
  const notes = f.store.messages(f.chat.id).filter(m => m.recoveryInfo);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].recoveryInfo.status, 'completed');
  assert.equal(notes[0].recoveryInfo.continued, true);
  assert.equal(notes[0].recoveryInfo.confirmationRequired, false);
  assert.equal(f.receipt(), 'unknown_delivery');
  assert.equal(f.store.messages(f.chat.id).filter(m => m.clientMessageId === 'original-001').length, 1);
  await f.restart();
  assert.equal(f.calls().length, 3);
});

test('a fresh queued user instruction follows a settled read inspection once, without an extra continuation', async t => {
  const f = await fixture(t, 'settled-queued');
  await f.start();
  f.queue();
  f.release();
  await until(() => f.chat.startBlocked || f.chat.lastRecovery && f.chat.turnCount >= 3 && f.chat.status === 'idle',
    'queued input after read inspection');
  assert.equal(f.chat.startBlocked ?? null, null);
  assert.equal(f.receipt(), 'unknown_delivery');
  assert.equal(f.sessions.readDelivery(f.chat.id, 'queued-001').receipt.state, 'completed');
  assert.equal(f.chat.queue.length, 0);
  const calls = f.calls();
  assert.equal(calls.length, 3);
  assert.match(calls[1].prompt, /Не меняй файлы/);
  assert.ok(calls[2].prompt.endsWith(queued));
  assert.doesNotMatch(calls[2].prompt, /Продолжение после сверки|ORIGINAL-NEVER-REPLAY-FIXTURE/);
  assert.match(JSON.stringify(calls[2].references), /Исход операции не подтверждён/);
  await f.restart();
  assert.equal(f.calls().length, 3);
});

test('a generic successful write response and a successful read do not prove the final state of a write', async t => {
  const f = await fixture(t, 'closed-write');
  f.sessions.deliver(f.chat.id, { text: input, clientMessageId: 'original-001' });
  await until(() => f.chat.startBlocked || f.calls().length > 2, 'closed write decision');
  assert.equal(f.chat.startBlocked, 'reconciliation');
  assert.equal(f.calls().length, 2);
  assert.equal(f.receipt(), 'unknown_delivery');
});

for (const mode of ['eof', 'limit', 'malformed']) {
  test('a completed read cannot clear a lost shell frame at ' + mode, async t => {
    const f = await fixture(t, 'lost-frame-' + mode);
    f.sessions.deliver(f.chat.id, { text: input, clientMessageId: 'original-001' });
    await until(() => f.chat.startBlocked || f.calls().length > 2, 'lost frame decision');
    assert.equal(f.chat.startBlocked, 'reconciliation');
    assert.equal(f.receipt(), 'unknown_delivery');
    assert.equal(f.calls().length, 2);
    assert.match(f.calls()[1].prompt, /Не меняй файлы/);
  });
}

test('exceeding the ACP frame limit starts one read-only inspection without replaying the unknown call', async t => {
  const f = await fixture(t, 'frame-limit');
  await f.start();
  f.release();
  await until(() => f.chat.startBlocked || f.chat.acpRecovery?.state === 'required' && !f.chat.acpRecovery.attemptId,
    'frame overflow inspection');
  assert.equal(f.chat.startBlocked, 'reconciliation');
  assert.equal(f.calls().length, 2);
  assert.match(f.calls()[1].prompt, /Не меняй файлы/);
  assert.equal(f.receipt(), 'unknown_delivery');
});

test('a completed manual inspection never triggers a plan reminder or an unchecked continuation', async t => {
  const f = await fixture(t, 'death', false);
  await f.start();
  f.chat.planOpen = ['Finish work after review', 'Compile', 'Confirm result'];
  f.release();
  await until(() => f.chat.acpRecovery?.state === 'required', 'manual gate');
  f.sessions.revive(f.chat.id);
  await until(() => f.chat.lastRecovery, 'manual report');
  await delay(200);
  assert.equal(f.calls().length, 2);
  assert.equal(f.chat.queue.length, 0);
  assert.doesNotMatch(f.store.messages(f.chat.id).map(m => m.text).join('\n'), /Автопродолжение остановлено/);
});

for (const mode of ['death', 'terminated-effect', 'death-clean', 'death-write', 'connection', 'connection-single']) {
  test('live automatic inspection holds the queue after ' + mode, async t => {
    const f = await fixture(t, mode);
    priorPlan(f, 'stale-summary');
    for (let index = 0; index < 2; index++) {
      const child = await f.sessions.create({ cwd: f.chat.cwd, parentId: f.chat.id, role: 'reviewer' });
      child.status = 'done';
    }
    await f.start();
    f.queue();
    f.release();
    await until(() => f.chat.startBlocked === 'reconciliation', 'automatic inspection hold');
    assert.equal(f.chat.queue.length, 1);
    assert.equal(f.receipt(), 'unknown_delivery');
    assert.equal(f.calls().length, 2);
    const notes = f.store.messages(f.chat.id).filter(m => m.recoveryInfo);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].recoveryInfo.confirmationRequired, true);
    const [original, inspection] = f.calls();
    assert.notEqual(inspection.sessionId, original.sessionId);
    assert.match(inspection.prompt, /отдельным блоком истории/);
    assert.doesNotMatch(inspection.prompt, /read_chat_history|question_list|exit_plan_mode/);
    assert.match(inspection.prompt, /Не меняй файлы/);
    assert.match(inspection.prompt, /Наблюдение Git: ветка fixture/);
    assert.doesNotMatch(inspection.prompt, /ORIGINAL-NEVER-REPLAY-FIXTURE|NEXT-QUEUED-FIXTURE/);
    if (mode === 'death-write') {
      assert.equal(JSON.parse(fs.readFileSync(f.writeResult, 'utf8')).code, -32600);
      assert.equal(fs.readFileSync(f.writeTarget, 'utf8'), 'original\n');
    }
    await f.restart();
    assert.equal(f.calls().length, 2);
    assert.equal(f.receipt(), 'unknown_delivery');
    const restored = f.sessions.get(f.chat.id);
    const revision = f.sessions.view(restored).reconciliationRevision;
    assert.throws(() => f.sessions.confirmReconciliation(restored.id, 'stale'), { status: 409 });
    f.sessions.confirmReconciliation(restored.id, revision);
    await until(() => f.calls().length === 3, 'confirmed queued delivery');
    assert.ok(f.calls()[2].prompt.endsWith(queued));
  });
}

for (const blocker of ['stale-canonical', 'unknown', 'active-child', 'quota']) {
  test('live auto inspection is suppressed for ' + blocker, async t => {
    const f = await fixture(t, blocker === 'quota' ? 'quota' : 'death');
    priorPlan(f, blocker);
    if (blocker === 'active-child') {
      const child = await f.sessions.create({ cwd: f.chat.cwd, parentId: f.chat.id, role: 'reviewer' });
      child.status = 'running';
    }
    await f.start();
    f.release();
    await until(() => f.chat.acpRecovery?.state === 'required', 'manual gate');
    await delay(120);
    assert.equal(f.calls().length, 1);
    assert.equal(f.receipt(), 'unknown_delivery');
  });
}

test('a live inspection without a report becomes exhausted and never wakes the queue', async t => {
  const f = await fixture(t, 'unverified');
  await f.start();
  f.queue();
  f.release();
  await until(() => f.chat.acpRecovery?.state === 'exhausted', 'failed reconciliation');
  assert.equal(f.calls().length, 2);
  assert.equal(f.chat.queue.length, 1);
  assert.equal(f.receipt(), 'unknown_delivery');
  assert.equal(f.sessions.revive(f.chat.id).attemptId, f.chat.acpRecovery.attemptId);
  await f.restart();
  assert.equal(f.calls().length, 2);
});

test('startup from a dispatch checkpoint never starts an uncertain original or inspection', async t => {
  const f = await fixture(t, 'idle');
  await f.start();
  f.queue();
  assert.equal(f.store.db.acpInFlight[f.chat.id].stage, 'dispatching');
  await f.restart(JSON.stringify(f.store.db));
  const restored = f.store.db.sessions.find(s => s.id === f.chat.id);
  assert.equal(restored.acpRecovery.reason, 'unknown_delivery');
  assert.equal(restored.acpRecovery.state, 'required');
  assert.equal(restored.queue.length, 1);
  assert.equal(f.receipt(), 'unknown_delivery');
  await delay(120);
  assert.equal(f.calls().length, 1);
});

test('memory blocks an admitted inspection and Stop cancels it before provider dispatch', async t => {
  let free = 4 * 1024 ** 3;
  t.mock.method(process, 'availableMemory', () => free);
  const f = await fixture(t, 'death');
  await f.start();
  free = 0;
  f.release();
  await until(() => f.chat.acpRecovery?.state === 'running', 'durable attempt');
  assert.equal(f.chat.acpRecovery.stage, 'preparing');
  assert.equal(f.calls().length, 1);
  assert.equal(f.sessions.revive(f.chat.id).attemptId, f.chat.acpRecovery.attemptId);
  f.sessions.stop(f.chat.id);
  assert.equal(f.chat.acpRecovery.state, 'exhausted');
  free = 4 * 1024 ** 3;
  await f.restart();
  await delay(120);
  assert.equal(f.calls().length, 1);
});

test('a live inspection waiting for memory is not recreated after a crash', async t => {
  let free = 4 * 1024 ** 3;
  t.mock.method(process, 'availableMemory', () => free);
  const f = await fixture(t, 'death');
  await f.start();
  free = 0;
  f.release();
  await until(() => f.chat.acpRecovery?.state === 'running', 'memory wait');
  const { attemptId, stage } = f.chat.acpRecovery;
  assert.equal(stage, 'preparing');
  f.sessions.revive(f.chat.id);
  assert.equal(f.chat.acpRecovery.attemptId, attemptId);
  free = 4 * 1024 ** 3;
  await f.restart(JSON.stringify(f.store.db));
  const restored = f.sessions.get(f.chat.id);
  assert.equal(restored.acpRecovery.attemptId, attemptId);
  assert.equal(restored.acpRecovery.state, 'exhausted');
  await delay(120);
  assert.equal(f.calls().length, 1);
});

test('an active synthetic mutation prevents automatic inspection', async t => {
  const f = await fixture(t, 'death');
  await f.start();
  let complete;
  const waiting = new Promise(resolve => { complete = resolve; });
  const mutation = runMutation(f.config, ['fixture-operation'], () => waiting);
  try {
    f.release();
    await until(() => f.chat.acpRecovery?.state === 'required', 'active operation gate');
    await delay(120);
    assert.equal(f.calls().length, 1);
    assert.equal(f.receipt(), 'unknown_delivery');
  } finally {
    complete();
    await mutation;
  }
});
