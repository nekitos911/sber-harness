import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { startTestServer, tmpDir, rmrf, waitFor, waitPidGone } from './helpers.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { startServer } from '../server/index.js';
import { proveShellChild } from '../server/background-stop.js';

const supported = process.platform === 'win32' || (process.platform === 'linux' &&
  spawnSync('/usr/bin/python3', ['-I', '-S', '-c', 'import os, signal; signal.pidfd_send_signal(os.pidfd_open(os.getpid()), 0)']).status === 0);

async function fixture(t) {
  const cwd = tmpDir();
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(cwd); });
  const create = async prompt => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt })).body.id;
  const messages = async sid => (await h.api('GET', '/api/sessions/' + sid + '/messages')).body;
  const card = async sid => (await messages(sid)).find(m => m.tool?.bgShell);
  const stop = (sid, mid, body = {}, headers) => h.api('POST', '/api/sessions/' + sid + '/background/' + mid + '/stop', body, headers);
  const session = async sid => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === sid);
  const agentHeaders = actor => ({ 'x-harness-session': actor.id, 'x-harness-token': deriveMcpToken(h.srv.token, actor.id, actor.mcpLease.id) });
  return { cwd, create, messages, card, stop, session, agentHeaders };
}

test('a running status and a PID belonging to the runtime cannot grant authority', async t => {
  const { cwd, create, card, stop } = await fixture(t);
  const id = await create('#bgshell');
  const m = await waitFor(() => card(id));
  assert.equal(m.tool.bgShell.pid, process.pid);
  assert.equal(m.tool.bgShell.canStop, false);
  assert.equal((await stop(id, m.id)).status, 409);
  assert.equal((await stop(id, m.tool.bgShell.id)).status, 404);
  assert.equal((await stop(id, m.id, { pid: process.pid })).status, 400);
  assert.equal((await stop(id, m.id, {}, { 'x-harness-session': id })).status, 403);
  assert.equal((await stop(id, m.id, {}, { 'x-harness-token': 'wrong', 'x-harness-session': id })).status, 401);
  fs.writeFileSync(path.join(cwd, 'shell-mock.status'), 'status: completed\nexit_code: 0\n');
});

test('a dedicated shell must match the launch command and time, and cannot be stopped twice', {
  skip: !supported, timeout: 30000,
}, async () => {
  const [file, args] = process.platform === 'win32'
    ? [path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds 16']]
    : ['/bin/bash', ['-c', 'read -t 16 value']];
  // A local, self-expiring shell under a separate Node process. Never use a PID supplied by the host.
  const at = Date.now();
  const parent = spawn(process.execPath, ['-e', `
    const [file, args] = JSON.parse(process.argv[1]);
    const child = require('node:child_process').spawn(file, args, { windowsHide: true });
    console.log(child.pid);
    child.once('exit', () => process.exit(0));
  `, JSON.stringify([file, args])], { windowsHide: true });
  const exited = once(parent, 'exit');
  const [line] = await once(parent.stdout, 'data');
  const shell = { pid: Number(line), id: 'bg_test', command: args.at(-1), startedAt: Date.now() };
  assert.equal(await proveShellChild({ parent, at, shell: { ...shell, command: 'another command' } }), null);
  assert.equal(await proveShellChild({ parent, at: at - 60000, shell: { ...shell, startedAt: at - 50000 } }), null);
  const proof = await proveShellChild({ parent, at, shell });
  assert.ok(proof?.pidStartedAt > 0);
  assert.equal(await proof.stop(), true);
  await exited;
  assert.equal(await proof.stop(), false);
});

test('owner stops exactly one #bgcmd 30 by message id, with one honest wake', {
  skip: !supported, timeout: 45000,
}, async t => {
  const { create, messages, card, stop, session, agentHeaders } = await fixture(t);
  const id = await create('#bgcmd 30');
  const other = await create('#hang 4000');
  const actor = await waitFor(async () => {
    const s = await session(other);
    return s?.pid && s.mcpLease && s;
  });
  const token = agentHeaders(actor);
  const m = await waitFor(async () => {
    const row = await card(id);
    return row?.tool.bgShell.canStop && row;
  }, { timeout: 12000, what: 'live child ownership' });
  assert.equal((await stop(other, m.id)).status, 404);
  assert.equal((await stop(id, m.tool.bgShell.id)).status, 404);
  assert.equal((await stop(id, m.id, {}, token)).status, 401);
  assert.ok(m.tool.bgShell.pidStartedAt > 0);
  await waitFor(async () => {
    const sh = (await card(id)).tool.bgShell;
    return sh.canStop && sh.verifiedAt > m.tool.bgShell.verifiedAt && (await session(id)).status === 'idle';
  }, { timeout: 13000, what: 'watcher confirms same command after parent exit' });
  const shell = m.tool.bgShell;
  const status = { status: 'running', id: shell.id, pid: shell.pid };
  for (const mismatch of [{ pid: process.pid }, { id: 'bg_other' }]) {
    fs.writeFileSync(shell.statusFile, JSON.stringify({ ...status, ...mismatch }));
    assert.equal((await stop(id, m.id)).status, 409);
    process.kill(shell.pid, 0);
  }
  fs.writeFileSync(shell.statusFile, JSON.stringify(status));
  await waitFor(async () => (await card(id)).tool.bgShell.canStop);
  const attempts = await Promise.all([stop(id, m.id), stop(id, m.id)]);
  assert.deepEqual(attempts.map(a => a.status).sort(), [200, 409], JSON.stringify(attempts));
  assert.deepEqual(attempts.find(a => a.status === 200).body, { ok: true, sessionId: id, messageId: m.id, state: 'cancelled' });
  await waitPidGone(m.tool.bgShell.pid);
  assert.throws(() => process.kill(m.tool.bgShell.pid, 0), { code: 'ESRCH' });
  const sh = (await card(id)).tool.bgShell;
  assert.equal(sh.state, 'cancelled');
  assert.equal(sh.exitCode, null);
  assert.equal(sh.canStop, false);
  assert.equal((await stop(id, m.id)).status, 409);
  assert.deepEqual((await session(id)).bgShells, []);
  const wakes = async () => (await messages(id)).filter(x => x.kind === 'user' && x.text.includes('остановлена пользователем'));
  await waitFor(async () => (await wakes()).length, { what: 'parent wake' });
  assert.equal((await wakes()).length, 1);
  assert.equal((await messages(other)).some(x => x.text.includes('остановлена пользователем')), false);
});

test('a surviving demo command remains observable after restart, but its saved card grants no stop authority',
  { skip: !supported, timeout: 35000 }, async t => {
    const first = await startTestServer();
    const cwd = tmpDir();
    let second;
    t.after(async () => { await second?.close(); await first.close(); rmrf(cwd); });
    const sid = (await first.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt: '#bgcmd 16' })).body.id;
    const base = '/api/sessions/' + sid;
    const card = async () => {
      const srv = second ?? first.srv;
      const res = await fetch(srv.url + base + '/messages', { headers: { 'x-harness-token': srv.token } });
      assert.equal(res.status, 200);
      return (await res.json()).find(m => m.tool?.bgShell);
    };
    const original = await waitFor(async () => {
      const m = await card();
      return m?.tool.bgShell.canStop && (await first.api('GET', '/api/state')).body.sessions.find(s => s.id === sid)?.status === 'idle' && m;
    });
    await first.srv.close();
    second = await startServer({ dataDir: first.dataDir, configFile: first.configFile, port: 0,
      configOverrides: { defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } } } });
    const restored = await card();
    assert.equal(restored.id, original.id);
    assert.equal(restored.tool.bgShell.canStop, false);
    assert.equal(restored.tool.bgShell.verifiedAt, null);
    const response = await fetch(second.url + base + '/background/' + original.id + '/stop', {
      method: 'POST', headers: { 'x-harness-token': second.token, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(response.status, 409);
    // A persisted observation cannot stop the child or declare success while it still runs.
    fs.appendFileSync(original.tool.bgShell.outputFile, 'after restart\n');
    fs.writeFileSync(original.tool.bgShell.statusFile, 'status: completed\nexit_code: 0\n');
    const observed = await waitFor(async () => {
      const sh = (await card()).tool.bgShell;
      return sh.tail.includes('after restart') && sh;
    }, { timeout: 10000, what: 'first observation after restart' });
    process.kill(original.tool.bgShell.pid, 0);
    assert.equal(observed.state, 'running');
    assert.equal(observed.verifiedAt, null);
    assert.equal(observed.canStop, false);
    assert.match(observed.stopReason, /только наблюдение/);
    fs.writeFileSync(original.tool.bgShell.statusFile, 'status: running\n');
    await waitFor(async () => (await card()).tool.bgShell.state === 'completed' &&
      (await (await fetch(second.url + '/api/state', { headers: { 'x-harness-token': second.token } })).json())
        .sessions.find(s => s.id === sid)?.status === 'idle', { timeout: 20000 });
    assert.equal((await card()).tool.bgShell.exitCode, 0);
  });
