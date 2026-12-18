import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { ensureRuntime, inspectRuntime } from '../scripts/background.js';
import { CODE_ROOT } from '../server/config.js';
import { startServer } from '../server/index.js';
import { runtimeProof } from '../server/runtime-control.js';
import { createStore } from '../server/store.js';
import { tmpDir, rmrf, waitFor, waitPidGone } from './helpers.js';

test('диагностика Runtime различает завершение и сбой без текста исключения или путей', () => {
  const run = script => spawnSync(process.execPath, ['--input-type=module', '-e',
    "import { monitorRuntimeExit } from './server/runtime-control.js'; const finish = monitorRuntimeExit(); " + script],
    { cwd: CODE_ROOT, encoding: 'utf8', windowsHide: true });
  const normal = run("finish('shutdown'); process.exit(0)");
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stderr, /\[runtime-exit\] shutdown code=0/);
  for (const [source, expected] of [
    ["throw new TypeError('private request text')", 'exception TypeError'],
    ["Promise.reject(new Error('private request text'))", 'rejection Error'],
    ["const e = new Error('private request text'); e.name = 'private text'; throw e", 'exception Error'],
    ["throw 'private request text'", 'exception unknown'],
  ]) {
    // Top-level ESM evaluation uses promises. Throw from a normal turn of the event loop.
    const crash = run('setImmediate(() => { ' + source + ' })');
    assert.notEqual(crash.status, 0, 'monitoring does not consume exceptions');
    const markers = crash.stderr.split(/\r?\n/).filter(line => line.startsWith('[runtime-exit]'));
    assert.equal(markers.length, 1, crash.stderr);
    assert.equal(markers[0], '[runtime-exit] ' + expected + ' code=1');
  }
});

async function assertExited(pid, timeout = 10000) {
  await waitPidGone(pid, timeout);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

async function fixture(t, seed = {}) {
  const root = tmpDir();
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ tasks: [], ...seed }));
  const config = JSON.parse(fs.readFileSync(path.join(CODE_ROOT, 'harness.config.json')));
  Object.assign(config, { port: 0, dataDir, defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: true } });
  config.agents.mock.modelsDiscovery = null;
  config.agents.acpfixture = { launcher: 'mock', transport: 'acp', env: { MOCK_AGENT_ARGV_FILE: path.join(root, 'acp.jsonl') },
    command: [process.execPath, path.join(CODE_ROOT, 'scripts/mock-acp-agent.js')] };
  config.agents.acplimit = { launcher: 'mock', transport: 'acp', env: { MOCK_PERMISSION_LOG: path.join(root, 'prompts.jsonl') },
    command: [process.execPath, path.join(CODE_ROOT, 'test/fixtures/acp-external-permission.mjs')] };
  const file = path.join(root, 'config.json');
  fs.writeFileSync(file, JSON.stringify(config));
  const options = { dataDir, argv: ['--port', '0'], env: { ...process.env, HARNESS_CONFIG: file, MOCK_AGENT_STATE_DIR: root } };
  const instances = await Promise.all([ensureRuntime(options), ensureRuntime(options)]);
  assert.equal(instances[0].instanceId, instances[1].instanceId);
  let runtime = instances[0];
  const api = async (method, route, body, token = fs.readFileSync(path.join(dataDir, 'token'), 'utf8')) => {
    const res = await fetch(runtime.url + route, { method, headers: { 'x-harness-token': token, 'content-type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000) });
    return { status: res.status, data: await res.json() };
  };
  const command = (name, body) => api('POST', '/api/runtime/' + name, { instanceId: runtime.instanceId, ...body });
  t.after(async () => {
    if (await inspectRuntime(dataDir)) {
      await command('shutdown', { stopActive: true, confirmed: true }).catch(() => {});
      await assertExited(runtime.pid);
    }
    rmrf(root);
  });
  return { dataDir, root, api, command, status: async () => (await api('GET', '/api/runtime/status')).data,
    get pid() { return runtime.pid; }, restart: async () => { runtime = await ensureRuntime(options); } };
}

test('архивное уведомление завершённой команды не мешает штатной остановке', async t => {
  const wake = { text: 'Completed shell', during: false, at: Date.now() - 60000 };
  const f = await fixture(t, { sessions: [{ id: 's_old', kind: 'chat', agent: 'mock', role: 'solo', archived: true,
    archivedAt: Date.now(), status: 'idle', turnCount: 1, queue: [], shellWakes: [wake] }] });
  assert.equal((await f.status()).active, 0);
  assert.equal((await f.command('shutdown')).status, 200);
  await assertExited(f.pid);
  const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'db.json'), 'utf8')).sessions.find(s => s.id === 's_old');
  assert.equal(saved.archived, true);
  assert.deepEqual(saved.shellWakes, [wake]);
});

test('pause is durable, drain finishes its existing queue and rejects new work', async t => {
  const f = await fixture(t);
  assert.equal((await f.command('pause', { instanceId: 'stale' })).status, 409);
  assert.equal((await f.command('pause')).data.mode, 'paused');
  const chat = (await f.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: f.root, prompt: 'queued work' })).data;
  await sleep(350);
  assert.equal((await f.status()).active, 0);
  assert.equal((await f.status()).queued, 1);
  assert.equal((await f.command('shutdown')).status, 200);
  await assertExited(f.pid);
  await f.restart();
  assert.equal((await f.status()).mode, 'paused');
  assert.equal((await f.status()).queued, 1);
  assert.equal((await f.command('drain')).data.mode, 'draining');
  assert.equal((await f.api('POST', '/api/sessions', { kind: 'chat', cwd: f.root })).status, 409);
  await assertExited(f.pid, 20000);
  const disk = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'db.json')));
  assert.equal(disk.sessions.find(s => s.id === chat.id).queue.length, 0);
  const messages = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'transcripts', chat.id + '.json')));
  assert.equal(messages.filter(m => m.kind === 'user' && m.text === 'queued work').length, 1);
});

for (const paused of [true, false]) test('drain completes ACP continuation with initial pause=' + paused, async t => {
  const f = await fixture(t);
  if (paused) assert.equal((await f.command('pause')).data.mode, 'paused');
  const prompt = 'Original drain task #after-progress #actual-turn-limit';
  const chat = (await f.api('POST', '/api/sessions', { kind: 'chat', agent: 'acplimit', cwd: f.root, prompt })).data;
  assert.ok(chat.id);
  assert.equal((await f.command('drain')).data.mode, 'draining');
  await assertExited(f.pid, 20000);
  const prompts = fs.readFileSync(path.join(f.root, 'prompts.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.match(prompts[0].text, /Original drain task/);
  assert.doesNotMatch(prompts[1].text, /Original drain task/);
  const messages = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'transcripts', chat.id + '.json')));
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Mock response'));
  const disk = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'db.json')));
  assert.equal(!!disk.runtimePaused, paused);
  assert.equal(disk.sessions.find(s => s.id === chat.id).queue.length, 0);
});

test('an accepted blocked plan and unresolved external receipt keep drain cancellable; explicit shutdown preserves both', async t => {
  const plan = { id: 'p', owner: 'manual-review', revision: 1, nodes: [{ id: 'review', state: 'pending', clarification: { question: 'confirm' }, dependencies: [] }] };
  const f = await fixture(t, { runtimePaused: true, orchestrationPlans: { p: plan } });
  // A real pending receipt is an operator reconciliation item, including with no live worker.
  const dir = path.join(f.dataDir, 'integration-receipts');
  fs.mkdirSync(dir, { recursive: true });
  const receipt = path.join(dir, 'a'.repeat(64) + '.pending');
  fs.writeFileSync(receipt, '{"operation":"push"}');
  assert.equal((await f.command('drain')).data.unknown, 1);
  await sleep(1100);
  assert.match((await f.status()).blockedReason, /сверка/);
  assert.equal((await f.command('cancel-drain')).data.mode, 'paused');
  fs.renameSync(receipt, receipt + '.resolved');
  assert.match((await f.command('drain')).data.blockedReason, /плана/);
  await sleep(700);
  assert.equal((await f.status()).mode, 'draining');
  fs.renameSync(receipt + '.resolved', receipt);
  assert.equal((await f.command('shutdown')).status, 200);
  await assertExited(f.pid);
  assert.equal(fs.readFileSync(receipt, 'utf8'), '{"operation":"push"}');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, 'db.json'))).orchestrationPlans.p.nodes[0].state, 'pending');
});

test('drain accepts the answer to an existing question and waits for the follow-up turn', async t => {
  const f = await fixture(t);
  const chat = (await f.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpfixture', cwd: f.root, prompt: '#ask' })).data;
  const messages = () => f.api('GET', '/api/sessions/' + chat.id + '/messages');
  const question = await waitFor(async () => (await messages()).data.find(m => m.kind === 'question' && !m.question.answered));
  assert.equal((await f.command('drain')).data.mode, 'draining');
  await sleep(600);
  assert.match((await f.status()).blockedReason, /ответ/);
  const answer = await f.api('POST', '/api/sessions/' + chat.id + '/answer', { questionId: question.id, expectedTurn: question.turn, answer: 'yes' });
  assert.equal(answer.status, 200);
  await waitFor(async () => !await inspectRuntime(f.dataDir), { timeout: 20000 });
  const transcript = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'transcripts', chat.id + '.json')));
  assert.ok(transcript.find(m => m.id === question.id).question.answered);
});

for (const agent of ['mock', 'acpfixture']) {
  test(agent + ' active work requires confirmation to stop; shutdown keeps the independently queued input', async t => {
    const f = await fixture(t);
    const chat = (await f.api('POST', '/api/sessions', { agent, kind: 'chat', cwd: f.root, prompt: agent === 'mock' ? '#silent 120000' : '#effecttool' })).data;
    const live = await waitFor(async () => (await f.api('GET', '/api/state')).data.sessions.find(s =>
      s.id === chat.id && s.status === 'running' && (agent === 'mock' ? s.pid : s.externalSessionId)));
    const settings = JSON.parse(fs.readFileSync(live.settingsPath));
    if (agent === 'acpfixture') await waitFor(async () => (await f.api('GET', '/api/sessions/' + chat.id + '/messages')).data
      .some(m => m.tool?.id === 'effect_1' && m.tool.status === 'running'));
    const actorToken = settings.mcpServers.harness.env.HARNESS_TOKEN;
    const forbidden = await fetch((await f.status()).url + '/api/runtime/shutdown', { method: 'POST',
      headers: { 'x-harness-token': actorToken, 'x-harness-session': chat.id, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(forbidden.status, 401);
    const sent = await f.api('POST', '/api/sessions/' + chat.id + '/messages', { text: 'keep queue', clientMessageId: 'operator-queued-1' });
    assert.equal(sent.status, 200);
    assert.equal((await f.command('shutdown')).status, 409);
    assert.equal((await f.command('shutdown', { stopActive: true })).status, 400);
    assert.equal((await f.command('shutdown', { stopActive: true, confirmed: true })).status, 200);
    await assertExited(f.pid, 20000);
    const agentPid = live.pid || JSON.parse(fs.readFileSync(path.join(f.root, 'acp.jsonl'), 'utf8').trim().split('\n')[0]).pid;
    await assertExited(agentPid);
    const disk = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'db.json')));
    assert.ok(disk.sessions.find(s => s.id === chat.id).queue.some(item => item.clientMessageId === 'operator-queued-1'));
    if (agent === 'acpfixture') assert.equal(disk.sessions.find(s => s.id === chat.id).interrupted?.reason, 'unknown_result');
    assert.equal(disk.runtimePaused, true);
    await f.restart();
    const restarted = await f.status();
    assert.equal(restarted.active, 0);
    assert.equal(restarted.queued, 1);
    if (agent === 'acpfixture') assert.equal(restarted.unknown, 1);
  });
}

async function delayedHealth(t, beforeReply, pid = process.pid) {
  const dataDir = tmpDir();
  const file = path.join(dataDir, 'server.json');
  const token = 'slow-health-fixture';
  const server = http.createServer(async (req, res) => {
    const challenge = new URL(req.url, runtime.url).searchParams.get('challenge');
    await beforeReply(file, res);
    if (!res.destroyed) res.end(JSON.stringify({ ok: true, ...runtime, proof: runtimeProof(token, challenge, runtime) }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmrf(dataDir);
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const runtime = { url, dataDir, pid, instanceId: 'original', ready: true };
  fs.writeFileSync(file, JSON.stringify({ url, pid: runtime.pid }));
  fs.writeFileSync(path.join(dataDir, 'token'), token);
  return runtime;
}

test('фоновая проверка узнаёт занятый Runtime при ответе дольше секунды', async t => {
  const runtime = await delayedHealth(t, () => sleep(1300));
  assert.deepEqual(await inspectRuntime(runtime.dataDir), runtime);
});

test('прямой запуск не занимает каталог другого процесса при медленном ответе', async t => {
  const { dataDir } = await delayedHealth(t, () => sleep(1300), process.ppid);
  const start = startServer({ dataDir, port: 0, configOverrides: { mcpServersFrom: null, history: { adopt: false } } });
  await assert.rejects(start.then(server => server.close()), { code: 'ELOCKED' });
});

test('таймаут проверки живого Runtime не означает, что каталог свободен', async t => {
  const runtime = await delayedHealth(t, () => sleep(300));
  await assert.rejects(inspectRuntime(runtime.dataDir, { timeoutMs: 70 }), { name: 'TimeoutError' });
});

for (const outcome of ['ответ', 'обрыв', 'таймаут']) {
  test('после смены Runtime результат проверки прежнего процесса устарел — ' + outcome, async t => {
    const runtime = await delayedHealth(t, (file, res) => {
      fs.writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:1', pid: process.pid }));
      if (outcome === 'обрыв') res.destroy();
      if (outcome === 'таймаут') return sleep(800);
    });
    await assert.rejects(inspectRuntime(runtime.dataDir, { timeoutMs: 400 }), /изменился/);
  });
}

test('прямой запуск не блокируется ответом процесса, уже освободившего каталог', async t => {
  const { dataDir } = await delayedHealth(t, file => fs.unlinkSync(file), process.ppid);
  const server = await startServer({ dataDir, port: 0, configOverrides: { mcpServersFrom: null, history: { adopt: false } } });
  try {
    assert.equal((await inspectRuntime(dataDir)).pid, process.pid);
  } finally { await server.close(); }
});

test('a stale record naming a live unrelated listener never receives the owner token', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const headers = [];
  const server = http.createServer((req, res) => {
    headers.push(req.headers);
    res.end(JSON.stringify({ ok: true, pid: process.pid, url, dataDir: dir, instanceId: 'wrong', proof: 'wrong' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(path.join(dir, 'token'), 'owner-secret');
  fs.writeFileSync(path.join(dir, 'server.json'), JSON.stringify({ pid: process.pid, url }));
  await assert.rejects(inspectRuntime(dir), /идентичность/);
  assert.equal(headers.length, 1);
  assert.equal(headers[0]['x-harness-token'], undefined);
});

test('ordinary shutdown and drain preserve a background shell observer after the model turn exits', async t => {
  const f = await fixture(t);
  const chat = (await f.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: f.root, prompt: '#bgshell' })).data;
  const statusFile = path.join(f.root, 'shell-mock.status');
  try {
    await waitFor(async () => (await f.api('GET', '/api/state')).data.sessions.some(s =>
      s.id === chat.id && s.status === 'idle' && !s.pid && s.bgShells?.length));
    const observed = await f.status();
    assert.ok(observed.active > 0);
    assert.equal(observed.activeAgents, 0);
    assert.equal((await f.command('shutdown')).status, 409);
    assert.match((await f.command('drain')).data.blockedReason, /фоновой команды/);
    await sleep(900);
    assert.equal((await f.status()).mode, 'draining');
  } finally {
    fs.writeFileSync(statusFile, 'status: completed\nexit_code: 0\n');
  }
  await assertExited(f.pid, 30000);
  const log = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'transcripts', chat.id + '.json')));
  assert.ok(log.some(m => m.tool?.bgShell?.state === 'completed'));
});

test('a live terminal keeps drain open; confirmed shutdown closes its owned process', async t => {
  const f = await fixture(t);
  const term = (await f.api('POST', '/api/sessions', { kind: 'terminal', cwd: f.root })).data;
  assert.equal(term.status, 'idle');
  assert.deepEqual((await f.status()).activeTerminals, [{ id: term.id, pid: term.pid }]);
  const blocked = await f.command('shutdown', { forUpdate: true });
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /Ресурсы → Терминалы/);
  assert.equal((await f.command('shutdown')).status, 409);
  assert.match((await f.command('drain')).data.blockedReason, /терминал/);
  assert.equal((await f.command('shutdown', { stopActive: true, confirmed: true })).status, 200);
  await assertExited(f.pid);
  if (term.pid) await assertExited(term.pid);
  assert.match(fs.readFileSync(path.join(f.dataDir, 'terms', term.id + '.log'), 'utf8'), /process exited with code/);
});

test('a startup error while restoring a legacy chat releases its claim without flushing partially recovered state', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const snapshot = JSON.stringify({ tasks: [], sessions: [{ id: 'legacy', kind: 'chat', agent: 'mock',
    externalSessionId: 'old', queue: [{ id: 'queued', text: 'keep' }] }] });
  fs.mkdirSync(path.join(dir, 'transcripts'));
  fs.writeFileSync(path.join(dir, 'db.json'), snapshot);
  fs.writeFileSync(path.join(dir, 'transcripts', 'legacy.json'), '{');
  await assert.rejects(startServer({ dataDir: dir, port: 0 }), /legacy.json/);
  assert.equal(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'), snapshot);
  const store = createStore(dir);
  store.close();
});
