import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { accessError, isSharingViolation, settingsWriteBusy } from '../server/access-errors.js';
import { createMemoryPressure } from '../server/execution-admission.js';
import { createResourceMonitor } from '../server/resource-monitor.js';
import { createTerminals, loadPty } from '../server/session-terminals.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const denied = fields => Object.assign(new Error('private command or path'), fields);
const noHooks = { mock: { modelsDiscovery: null, userHooks: false, spawnGapMs: 0 } };

test('only a structured Windows elevation error names administrator rights', () => {
  for (const fields of [{ code: 'EACCES' }, { code: 'EPERM' }, { code: 'ERR_ACCESS_DENIED' }, { win32Code: 5 },
    { hresult: -2147024891 }, { hresult: '0x80041003' }, { cause: { win32Code: 1314 } }]) {
    const result = accessError(denied(fields));
    assert.equal(result.code, 'ACCESS_DENIED');
    assert.match(result.message, /^Нет доступа/);
    assert.doesNotMatch(result.message, /администратор|private/i);
  }
  for (const fields of [{ code: 'ERROR_ELEVATION_REQUIRED' }, { win32Code: 740 },
    { hresult: -2147024156 }, { cause: { HResult: '0x800702e4' } }]) {
    assert.equal(accessError(denied(fields)).code, 'ELEVATION_REQUIRED');
  }
  for (const item of [{ code: 'EBUSY' }, { win32Code: 32 }, { win32Code: 33 }, { hresult: '0x80070020' },
    { code: 'ERROR_LOCK_VIOLATION' }, { hresult: -2147024863 }]) {
    const error = denied({ code: 'EPERM', cause: item });
    assert.equal(isSharingViolation(error), true);
    assert.equal(accessError(error), null);
  }
  const loop = new Error('ERROR_ELEVATION_REQUIRED 740 EPERM');
  loop.cause = loop;
  for (const error of [loop, { code: 740 }, { code: 740, cmd: 'child' }, { code: 5, cmd: 'child' }, { code: 'ENOENT' },
    { status: 403 }, { message: 'Access is denied.' }]) assert.equal(accessError(error), null);
});

test('a confirmed access failure takes priority over an ambiguous Windows settings rename', () => {
  const rename = { syscall: 'rename', code: 'EPERM' };
  assert.equal(settingsWriteBusy(rename), true);
  for (const extra of [{ code: 'EACCES' }, { nativeErrorCode: 5 }, { win32Code: 740 }, { HResult: '0x80070005' }]) {
    assert.equal(settingsWriteBusy({ ...rename, ...extra }), false);
  }
});

test('denied resource table is a partial HTTP result, does not block a turn, and can recover', async t => {
  let time = 0, calls = 0;
  const cwd = tmpDir();
  const h = await startTestServer({ agents: noHooks, orchestration: { memoryBudgetMiB: 512 } }, { resourceOptions: {
    now: () => time, table: async () => {
      calls++;
      if (!time) throw denied({ code: 'EACCES' });
      return [{ pid: process.pid, parent: 0, startedAt: 1, bytes: 42, cpuMs: 1 }];
    },
  } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const read = () => h.api('GET', '/api/runtime/resources');
  const { status, body } = await read();
  assert.equal(status, 200);
  assert.equal(body.accessError.code, 'ACCESS_DENIED');
  assert.doesNotMatch(JSON.stringify(body), /private command|администратор/i);
  for (const item of [body.harness, body.agents, body.terminals]) assert.deepEqual(item, { bytes: null, cpu: null });
  assert.equal(body.memoryUsedBytes, null);
  assert.equal(body.memoryBudgetExceeded, false);
  const chat = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt: 'hello' });
  await waitFor(async () => {
    const s = (await h.api('GET', '/api/state')).body.sessions.find(row => row.id === chat.body.id);
    return s.turnCount === 1 && s.status === 'idle' && !s.turnClosing;
  });
  assert.equal(calls, 1);
  time = 4001;
  const fresh = (await read()).body;
  assert.equal(fresh.accessError, undefined);
  assert.equal(fresh.memoryUsedBytes, 42);
});

test('unreadable host metrics and a missing owned process stay unknown without erasing measured siblings', async t => {
  const fail = () => { throw denied({ code: 'EPERM' }); };
  t.mock.method(os, 'totalmem', fail);
  t.mock.method(os, 'freemem', fail);
  const pressure = createMemoryPressure(() => 512, fail);
  assert.equal(pressure(), false);
  const result = await createResourceMonitor(() => ({ processes: [{ pid: 3, sid: 'child', handle: {} }] }), {
    runtimePid: 2, cpuCount: fail, table: async onDenied => {
      onDenied(3, denied({ code: 'EPERM' }));
      return [{ pid: 2, parent: 1, startedAt: 2, bytes: 100 }];
    },
  })();
  assert.equal(result.accessError.code, 'ACCESS_DENIED');
  assert.equal(result.totalBytes, null);
  assert.equal(result.freeBytes, null);
  assert.equal(result.harness.bytes, 100);
  assert.equal(result.agents.bytes, null);
  assert.equal(result.memoryUsedBytes, null);
  assert.equal(result.memoryBudgetExceeded, false);
});

for (const transport of ['headless', 'acp']) test(transport + ' spawn denial preserves input and disables automatic retries', async t => {
  const cwd = tmpDir();
  const command = path.join(cwd, 'forbidden.exe');
  const h = await startTestServer({ agents: { mock: { ...noHooks.mock, transport, command: [command] } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const original = childProcess.spawn;
  let launches = 0;
  const mock = t.mock.method(childProcess, 'spawn', (file, ...args) => {
    if (file !== command) return original(file, ...args);
    launches++;
    const child = Object.assign(new EventEmitter(), { unref() {}, exitCode: -1, signalCode: null,
      stdin: new PassThrough(), stdout: new PassThrough() });
    queueMicrotask(() => child.emit('error', denied({ code: 'EPERM', syscall: 'spawn' })));
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const chat = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt: 'сохранить' });
  assert.equal(chat.status, 200);
  const id = chat.body.id;
  const state = await waitFor(async () => {
    const row = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
    return row.status === 'error' && row;
  });
  assert.equal(state.startBlocked, 'manual');
  assert.ok(!state.startRetryAt && !state.revive);
  assert.deepEqual(state.queue.map(m => m.text), ['сохранить']);
  const errors = (await h.api('GET', '/api/sessions/' + id + '/messages')).body.filter(m => m.kind === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].errorCode, 'ACCESS_DENIED');
  assert.match(errors[0].text, /Нет доступа/);
  assert.doesNotMatch(errors[0].text, /private command|администратор/i);
  assert.equal(launches, 1);
});

test('terminal launch denial returns 403 and records an exited terminal that cannot respawn automatically', async t => {
  const cwd = tmpDir();
  const h = await startTestServer({ agents: noHooks });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const pty = await loadPty();
  const spawn = t.mock.method(pty, 'spawn', () => { throw denied({ win32Code: 740 }); });
  const result = await h.api('POST', '/api/sessions', { kind: 'terminal', cwd });
  assert.equal(result.status, 403);
  assert.equal(result.body.errorCode, 'ELEVATION_REQUIRED');
  assert.match(result.body.error, /Нужны права администратора/);
  assert.doesNotMatch(result.body.error, /private command/);
  const s = (await h.api('GET', '/api/state')).body.sessions.find(item => item.kind === 'terminal');
  assert.equal(s.status, 'exited');
  assert.equal(s.pid, null);
  assert.equal(spawn.mock.callCount(), 1);
});

test('a denied working folder is not reported as missing and no chat or terminal starts', async t => {
  const cwd = tmpDir();
  const h = await startTestServer({ agents: noHooks });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const stat = fs.statSync;
  const mock = t.mock.method(fs, 'statSync', (file, ...args) => {
    if (file === cwd) throw denied({ code: 'EACCES', syscall: 'stat' });
    return stat(file, ...args);
  });
  try {
    for (const kind of ['chat', 'terminal']) {
      const { status, body } = await h.api('POST', '/api/sessions', { kind, cwd });
      assert.equal(status, 403);
      assert.equal(body.errorCode, 'ACCESS_DENIED');
      assert.doesNotMatch(body.error, /private command|администратор/i);
    }
    assert.equal((await h.api('GET', '/api/state')).body.sessions.length, 0);
  } finally { mock.mock.restore(); }
});

test('an asynchronous terminal pipe denial remains local to the terminal', () => {
  const session = { id: 'terminal', agent: 'shell' }, log = [], runtime = {};
  const p = Object.assign(new EventEmitter(), { pid: 123, onData() {}, onExit() {} });
  const terminals = createTerminals({ config: { shell: {}, agents: {} }, runtime: () => runtime, openEnv: () => ({}),
    store: { db: { sessions: [session] }, appendTermLog: (_, text) => log.push(text) },
    bus: { send() {} }, emit() {}, onExit() {} });
  terminals.spawnPty(session, { spawn: () => p });
  p.emit('error', denied({ code: 'EPERM' }));
  assert.match(log[0], /Нет доступа/);
  assert.doesNotMatch(log[0], /private command|администратор/i);
  assert.equal(runtime.pty, p);
});

test('ConPTY connect error before PID differs from a running shell exiting with code 740', { skip: process.platform !== 'win32' }, () => {
  for (const pid of [0, 123]) {
    let exit;
    const s = { id: 'terminal', agent: 'shell' }, runtime = {}, log = [];
    const api = createTerminals({ config: { shell: {}, agents: {} }, runtime: () => runtime, openEnv: () => ({}),
      store: { db: { sessions: [s] }, appendTermLog: (_, line) => log.push(line) }, bus: { send() {} }, emit() {}, onExit() {} });
    api.spawnPty(s, { spawn: () => ({ pid, onData() {}, onExit(fn) { exit = fn; }, kill() {} }) });
    exit({ exitCode: 740 });
    assert.equal(log[0].includes('Нужны права администратора'), !pid);
    assert.equal(s.status, 'exited');
  }
});
