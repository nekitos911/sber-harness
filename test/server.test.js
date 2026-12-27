import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { startServer } from '../server/index.js';
import { startTestServer, makeRepo, tmpDir, rmrf, waitFor, waitPidGone } from './helpers.js';

let h;
let repo;
const root = tmpDir();
before(async () => {
  repo = makeRepo(path.join(root, 'repo'));
  h = await startTestServer();
});
after(async () => {
  await h.close();
  rmrf(root);
});

const messages = async (sid) => (await h.api('GET', `/api/sessions/${sid}/messages`)).body;
const state = async () => (await h.api('GET', '/api/state')).body;

test('security: Host guard, token, body limit', async () => {
  const port = new URL(h.srv.url).port;
  const status = (headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/state', headers }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(await status({ host: `evil.example:${port}`, 'x-harness-token': h.srv.token }), 403);
  assert.equal(await status({}), 401);
  assert.equal(await status({ 'x-harness-token': 'wrong' }), 401);
  assert.equal(await status({ 'x-harness-token': h.srv.token }), 200);
  assert.equal((await h.api('POST', '/api/tasks', { title: 'x'.repeat(1100 * 1024) })).status, 413);

  const wsStatus = (url, headers) => new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (_, res) => resolve(res.statusCode));
    ws.on('error', () => resolve('error'));
  });
  const wsUrl = h.srv.url.replace('http', 'ws');
  assert.equal(await wsStatus(`${wsUrl}/ws`), 401);
  assert.equal(await wsStatus(`${wsUrl}/ws?token=${h.srv.token}`, { origin: 'http://evil.example' }), 403);
  assert.equal(await wsStatus(`${wsUrl}/ws?token=${h.srv.token}`), 'open');
});

test('index.html gets the token meta', async () => {
  const res = await fetch(`${h.srv.url}/`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('harness-token') || html.includes('npm run build'));
});

test('task CRUD, move ordering, deps', async () => {
  const mk = async (title, extra = {}) => (await h.api('POST', '/api/tasks', { title, ...extra })).body;
  const a = await mk('A');
  const b = await mk('B');
  const c = await mk('C', { deps: [a.id] });
  assert.equal(a.status, 'todo');
  assert.deepEqual(a.targets, ['develop']);
  assert.equal((await h.api('POST', '/api/tasks', { title: '' })).status, 400);
  assert.equal((await h.api('PATCH', `/api/tasks/${a.id}`, { deps: [c.id] })).status, 400, 'cycle rejected');

  await h.api('POST', `/api/tasks/${c.id}/move`, { status: 'todo', beforeId: a.id });
  const col = (await state()).tasks.filter((t) => t.status === 'todo' && [a.id, b.id, c.id].includes(t.id)).sort((x, y) => x.order - y.order).map((t) => t.title);
  assert.deepEqual(col, ['C', 'A', 'B']);

  let ready = (await h.api('POST', '/api/agent/task_list', { ready: true })).body.map((t) => t.id);
  assert.ok(ready.includes(a.id) && !ready.includes(c.id));
  await h.api('POST', `/api/tasks/${a.id}/move`, { status: 'done' });
  ready = (await h.api('POST', '/api/agent/task_list', { ready: true })).body.map((t) => t.id);
  assert.ok(ready.includes(c.id));

  const patched = (await h.api('PATCH', `/api/tasks/${b.id}`, { title: 'B2', comment: 'note', priority: 'high' })).body;
  assert.equal(patched.title, 'B2');
  assert.equal(patched.log.at(-1).text, 'note');
  assert.equal((await h.api('DELETE', `/api/tasks/${b.id}`)).status, 200);
  assert.equal((await h.api('PATCH', '/api/tasks/nope', { title: 'x' })).status, 404);
  assert.equal((await h.api('PATCH', `/api/tasks/${b.id}`, { title: 'x' })).status, 404);
});

test('chat session: two turns resume the same CLI session; crash shows stderr', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: 'hello' })).body;
  // idle at result; the process may still be closing (turnClosing): only then does a message start a turn at once
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id && x.status === 'idle' && !x.turnClosing && x.externalSessionId), { what: 'turn 1' });
  const ext = (await state()).sessions.find((x) => x.id === s.id).externalSessionId;
  assert.deepEqual((await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'again' })).body, { queued: false });
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'assistant' && m.text.includes(`resumed ${ext}, turn 2`)), { what: 'turn 2' });

  const c = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#crash' })).body;
  const err = await waitFor(async () => (await messages(c.id)).find((m) => m.kind === 'error'), { what: 'crash error' });
  assert.match(err.text, /^Агент завершился с ошибкой \(код 1\):\nmock-agent: simulated crash/);
  assert.equal((await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'nope' })).status, 400);
});

test('coordinator spawns a worker; worker_done moves the task to review and wakes the parent', async () => {
  const unrelated = (await h.api('POST', '/api/tasks', { title: 'Unrelated board item', status: 'todo' })).body;
  const coord = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', role: 'coordinator', cwd: repo, prompt: '#spawn do X #done' })).body;
  const worker = await waitFor(async () => (await state()).sessions.find((s) => s.parentId === coord.id), { what: 'worker session' });
  assert.equal(worker.role, 'worker');
  assert.ok(worker.taskId);
  const task = await waitFor(async () => (await state()).tasks.find((t) => t.id === worker.taskId && t.agentState === 'done'), { what: 'worker done badge' });
  assert.equal(task.status, 'in_progress', 'the card stays in its column');
  assert.equal(task.assigneeSessionId, worker.id);
  assert.ok(task.log.some((l) => l.type === 'agent_done' && l.text === 'Агент закончил' && l.data.summary));
  const delivered = await waitFor(async () => (await messages(coord.id)).find((m) => m.kind === 'user' && m.from === worker.id), { what: 'delivery to parent' });
  assert.ok(delivered.text.startsWith(task.id + ' · Исполнитель завершил работу'));
  assert.match(delivered.text, /task_list\(ready: true, brief: true\)/);
  assert.doesNotMatch(delivered.text, /Unrelated board item/);
  await h.api('PATCH', '/api/tasks/' + unrelated.id, { status: 'done' });
  assert.equal(delivered.agentMessage.kind, 'report');
  assert.equal(delivered.agentMessage.priority, 'normal');
  assert.ok((await state()).notifications.some((n) => n.kind === 'done' && n.sessionId === worker.id));
  assert.equal((await state()).sessions.find((s) => s.id === worker.id).status, 'done');
  // the coordinator wakes for the report (turn 2) and goes back to idle
  await waitFor(async () => (await messages(coord.id)).some((m) => m.kind === 'assistant' && m.turn === 2), { what: 'coordinator turn 2' });
  // a second worker on the same task while the first is active is refused
  const t2 = (await h.api('POST', '/api/tasks', { title: 'locked' })).body;
  const w2 = (await h.api('POST', '/api/agent/worker_start', { task_id: t2.id, agent: 'mock' })).body;
  assert.equal((await h.api('POST', '/api/agent/worker_start', { task_id: t2.id, agent: 'mock' })).status, 409);
  assert.equal((await h.api('POST', '/api/agent/task_update', { id: t2.id, title: 'x' }, { 'x-harness-session': coord.id })).status, 409);
  await h.api('POST', `/api/sessions/${w2.id}/stop`);
});

test('worker without parent: escalation and question go to notifications', async () => {
  const t = (await h.api('POST', '/api/tasks', { title: 'lonely #ask which db? | pg | mysql' })).body;
  const w = (await h.api('POST', `/api/tasks/${t.id}/assign`, { agent: 'mock', cwd: repo })).body;
  assert.equal(w.parentId, null);
  const q = await waitFor(async () => (await state()).notifications.find((n) => n.kind === 'question' && n.sessionId === w.id), { what: 'question' });
  assert.deepEqual([q.text, q.options], ['which db?', ['pg', 'mysql']]);
  const plain = (await h.api('POST', '/api/tasks', { title: 'silent worker' })).body;
  const w2 = (await h.api('POST', `/api/tasks/${plain.id}/assign`, { agent: 'mock', cwd: repo, worktree: 'new' })).body;
  await waitFor(async () => (await state()).notifications.some((n) => n.kind === 'escalation' && n.sessionId === w2.id), { what: 'escalation' });
  const n = (await state()).notifications[0];
  assert.equal((await h.api('POST', `/api/notifications/${n.id}/read`)).body.read, true);
});

test('REST rejects malformed assignments and missing IDs before writing a task or creating a worker', async () => {
  const before = await state();
  const malformed = await h.api('POST', '/api/agent/task_create', ['PRIVATE']);
  assert.deepEqual([malformed.status, malformed.body.code, malformed.body.execution], [400, 'INVALID_ARGUMENTS', 'not_executed']);
  assert.ok(!JSON.stringify(malformed.body).includes('PRIVATE'));
  for (const [tool, args, expected] of [
    ['worker_start', { spec: 'test', task: true, requiredMcp: [{ server: 'bad name' }] }, 'requiredMcp[0].server'],
    ['worker_start', { spec: 'test', task: true, requiredMcp: [{ server: 'docs', expect: { path: [], op: 'equals', value: true } }] }, 'requiredMcp[0].expect.path'],
    ['task_update', { title: 'no guessed target' }, 'id'],
  ]) {
    const res = await h.api('POST', '/api/agent/' + tool, args);
    assert.deepEqual([res.status, res.body.code, res.body.execution], [400, 'INVALID_ARGUMENTS', 'not_executed']);
    assert.ok([...res.body.missing, ...res.body.invalid.map(e => e.field)].includes(expected));
  }
  const after = await state();
  assert.deepEqual(after.tasks.map(t => t.id), before.tasks.map(t => t.id));
  assert.deepEqual(after.sessions.map(s => s.id), before.sessions.map(s => s.id));
});

test('harness-mcp stdio server proxies tools/list and tools/call', async () => {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'mcp', 'harness-mcp.js')], {
    windowsHide: true,
    env: { ...process.env, HARNESS_URL: h.srv.url, HARNESS_TOKEN: h.srv.token, HARNESS_SESSION_ID: '' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const replies = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8').on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      replies.set(msg.id, msg);
    }
  });
  const send = (o) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/list' });
  send({ id: 3, method: 'tools/call', params: { name: 'task_list', arguments: {} } });
  send({ id: 4, method: 'tools/call', params: { name: 'task_get', arguments: { id: 'T-999' } } });
  send({ id: 5, method: 'tools/call', params: { name: 'task_list', arguments: ' { "status": "todo" } ' } });
  send({ id: 6, method: 'tools/call', params: { name: 'send_message', arguments: '{"body":"PRIVATE INPUT"}' } });
  send({ id: 7, method: 'tools/call', params: { name: 'task_create', arguments: '{"title":"first","title":"second"}' } });
  send({ id: 8, method: 'tools/call', params: { name: 'task_create', arguments: { title: 'unexpected', extra: 'sensitive' } } });
  send({ id: 9, method: 'tools/call', result: {}, params: { name: 'task_create', arguments: { title: 'mixed envelope' } } });
  try {
    await waitFor(() => replies.size >= 9, { what: 'mcp replies' });
    assert.equal(replies.get(1).result.protocolVersion, '2025-06-18');
    const names = replies.get(2).result.tools.map((t) => t.name);
    for (const name of ['submit_plan', 'revise_plan', 'worker_start']) {
      const schema = replies.get(2).result.tools.find((tool) => tool.name === name).inputSchema.properties;
      const declarations = name === 'worker_start' ? schema : schema.nodes.items.properties;
      for (const field of ['requiredMcp', 'optionalMcp']) assert.deepEqual(declarations[field].items.required, ['server']);
    }
    for (const n of ['task_list', 'worker_start', 'worker_done', 'workspace_list', 'task_port']) assert.ok(names.includes(n), n);
    assert.equal(replies.get(3).result.isError, false);
    assert.ok(Array.isArray(JSON.parse(replies.get(3).result.content[0].text)));
    assert.equal(replies.get(4).result.isError, true);
    assert.equal(replies.get(5).result.isError, false);
    const text = replies.get(6).result.content[0].text;
    const error = JSON.parse(text);
    assert.deepEqual([error.code, error.tool, error.execution, error.missing], ['INVALID_ARGUMENTS', 'send_message', 'not_executed', ['to']]);
    assert.ok(!text.includes('PRIVATE INPUT'));
    assert.equal(JSON.parse(replies.get(7).result.content[0].text).code, 'INVALID_ENVELOPE');
    assert.equal(JSON.parse(replies.get(8).result.content[0].text).code, 'INVALID_ARGUMENTS');
    assert.equal(JSON.parse(replies.get(9).result.content[0].text).code, 'INVALID_ENVELOPE');
    assert.equal((await state()).tasks.some(t => ['first', 'second', 'unexpected', 'mixed envelope'].includes(t.title)), false);
  } finally {
    child.kill();
  }
});

test('terminal session runs a command in a PTY', async (t) => {
  const isWin = process.platform === 'win32';
  const res = await h.api('POST', '/api/sessions', { kind: 'terminal', cwd: os.tmpdir(), command: isWin ? "Write-Output ('при' + 'вет' + (6*7001))" : 'echo "при""вет"$((6*7001))' });
  if (res.status === 501) return t.skip(res.body.error);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const s = res.body;
  const ws = new WebSocket(`${h.srv.url.replace('http', 'ws')}/ws?token=${h.srv.token}`);
  let out = '';
  ws.on('message', (raw) => {
    const f = JSON.parse(raw.toString());
    if ((f.t === 'term' || f.t === 'term.replay') && f.id === s.id) out += f.data;
  });
  await new Promise((r) => ws.on('open', r));
  ws.send(JSON.stringify({ t: 'term.attach', id: s.id }));
  try {
    await waitFor(() => out.includes('привет42006'), { timeout: 20000, what: 'pty output (UTF-8)' });
  } finally {
    ws.close();
    await h.api('DELETE', `/api/sessions/${s.id}`);
    await waitPidGone(s.pid);
  }
});

test('restart: an interrupted chat turn becomes idle with a system message', async () => {
  const dataDir = tmpDir('harness-data-');
  const old = {
    id: 's_old', kind: 'chat', title: 'old', agent: 'mock', launcherId: 'mock', cwd: repo, workspaceId: null, branch: null, role: 'solo',
    parentId: null, taskId: null, status: 'running', externalSessionId: 'x', settingsPath: null, model: null, approvalMode: null,
    autoReport: false, queued: 2, preview: '', command: null, pid: 123, createdAt: 1, lastActivityAt: 1,
  };
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ seq: { task: 0 }, tasks: [], workspaces: [], notifications: [], sessions: [old] }));
  const srv = await startServer({ dataDir, port: 0, configOverrides: { history: { adopt: false }, agents: { mock: { modelsDiscovery: null } } } });
  try {
    const get = (p) => fetch(srv.url + p, { headers: { 'x-harness-token': srv.token } }).then((r) => r.json());
    const s = (await get('/api/state')).sessions[0];
    assert.deepEqual([s.status, s.queued, s.pid], ['idle', 0, null]);
    assert.match((await get('/api/sessions/s_old/messages'))[0].text, /Harness перезапущен/);
  } finally {
    await srv.close();
    rmrf(dataDir);
  }
});

test('stop: status is stopped at once and a late exit never overwrites it; the next message resumes', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: 'hi' })).body;
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id && x.status === 'idle' && x.externalSessionId), { what: 'turn 1' });
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: '#slow' });
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'assistant' && m.text.includes('slow')), { what: 'slow output' });
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/stop`)).body.status, 'stopped');
  await waitFor(async () => (await messages(s.id)).some((m) => m.text === 'Остановлено пользователем'), { what: 'process exit' });
  const after = (await state()).sessions.find((x) => x.id === s.id);
  assert.deepEqual([after.status, after.pid], ['stopped', null]);
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'continue' });
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'assistant' && /resumed .*turn 3/.test(m.text)), { what: 'resume after stop' });
});

test('non-JSON stdout lines become one system message; a chat without a repo gets its own folder; tokens add up', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', prompt: '#raw' })).body;
  assert.equal(s.cwd, path.join(h.dataDir, 'chats', s.id));
  assert.ok(fs.statSync(s.cwd).isDirectory());
  const sys = await waitFor(async () => (await messages(s.id)).find((m) => m.kind === 'system' && m.text.includes('plain line 1')), { what: 'raw lines' });
  assert.match(sys.text, /plain line 1\nplain line 2/);
  const done = await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id && x.status === 'idle'));
  assert.deepEqual([done.tokensIn, done.tokensOut], [10, 5]);
  assert.equal(done.tokenTrackingSince, done.createdAt);
  const day = new Date(done.lastActivityAt).toLocaleDateString('sv-SE');
  assert.deepEqual(done.tokenDays, { [day]: { input: 10, output: 5, activity: done.tokenActivity } });
  assert.equal(done.tokenActivity.text.count, 1);
});

test('ask with options reaches the parent as an addressed question', async () => {
  const coord = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', role: 'coordinator', cwd: repo })).body;
  const w = (await h.api('POST', '/api/agent/worker_start', { spec: 'quiet work', agent: 'mock' }, { 'x-harness-session': coord.id })).body;
  assert.equal(w.parentId, coord.id);
  const r = await h.api('POST', '/api/agent/ask', { question: 'Which port?', options: ['8080', '9090'] }, { 'x-harness-session': w.id });
  assert.equal(r.body.delivered, coord.id);
  const m = await waitFor(async () => (await messages(coord.id)).find((x) => x.kind === 'question' && x.from === w.id && x.question?.text === 'Which port?'), { what: 'question at parent' });
  assert.deepEqual(m.question.options.map((o) => o.label), ['8080', '9090']);
  assert.equal(m.question.originQuestionId, r.body.questionId);
});

test('a sub-agent in the background: the call returns at once, its own chat works, its result comes to the caller as a message', async () => {
  const main = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: 'главный' })).body;
  await waitFor(async () => (await state()).sessions.find((s) => s.id === main.id && s.status === 'idle' && !s.pid), { what: 'main idle' });
  const r = await h.api('POST', '/api/agent/agent', { subagent_type: 'Explore', prompt: 'разведка #done нашёл 3 места', approvalMode: 'plan', run_in_background: true }, { 'x-harness-session': main.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.background, true);
  const helper = (await state()).sessions.find((s) => s.id === r.body.sessionId);
  assert.deepEqual([helper.parentId, helper.awaitedBy ?? null, helper.askedParent], [main.id, null, true], 'nobody waits inside a call');
  const result = await waitFor(async () => (await messages(main.id)).find((m) => m.kind === 'user' && m.from === helper.id && m.agentMessage?.kind === 'report'), { what: 'the result as a message' });
  assert.equal(result.agentMessage.senderSessionId, helper.id);
  assert.equal(result.agentMessage.status, 'done');
  assert.match(result.text, /нашёл 3 места/);
  await waitFor(async () => (await state()).sessions.find((s) => s.id === main.id && !s.pid && s.status !== 'running'), { what: 'main settled' });
});

test('the person writes while the agent waits for its sub-agent: the wait ends, the sub-agent goes on, nothing is lost', async () => {
  const main = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#silent' })).body; // a turn that runs
  await waitFor(async () => (await state()).sessions.find((s) => s.id === main.id && s.status === 'running' && s.pid), { what: 'main running' });
  const run = (await h.api('POST', '/api/agent/agent', { subagent_type: 'Explore', prompt: 'разведка #slow #done нашёл', approvalMode: 'plan' }, { 'x-harness-session': main.id })).body;
  assert.equal((await state()).sessions.find((s) => s.id === run.sessionId).awaitedBy, main.id, 'a call waits for it');
  const waiting = h.api('GET', `/api/agent/worker_wait?sessionId=${run.sessionId}&timeoutMs=20000`); // harness-mcp's poll
  assert.deepEqual((await h.api('POST', `/api/sessions/${main.id}/messages`, { text: 'и ещё sowa поправь' })).body, { queued: true }, 'the message itself waits in the persisted queue');
  const r = (await waiting).body;
  assert.equal(r.status, 'background');
  assert.match(r.summary, /Тебе написали, пока ты ждал.*Субагент продолжает работу в фоне.*Учти дополнение пользователя.*Иначе заверши ход/s);
  const helper = (await state()).sessions.find((s) => s.id === run.sessionId);
  assert.deepEqual([helper.awaitedBy ?? null, helper.askedParent, helper.released ?? null], [null, true, null]);
  // its result still reaches the caller, as a message
  await waitFor(async () => {
    const incoming = [...await messages(main.id), ...((await state()).sessions.find((s) => s.id === main.id).queue ?? [])];
    return incoming.some((message) => message.from === run.sessionId && message.agentMessage?.kind === 'report' &&
      message.agentMessage.senderSessionId === run.sessionId && message.agentMessage.status === 'done' && message.text === 'нашёл');
  }, { timeout: 30000, what: 'the result as a message' });
  await h.api('POST', `/api/sessions/${main.id}/stop`);
  await waitFor(async () => (await state()).sessions.find((s) => s.id === main.id && !s.pid && s.status !== 'running'), { what: 'main settled' });
});

test('the CLI cuts a call that waits for a sub-agent («Request timed out»): the sub-agent goes on, its result still comes as a message', async () => {
  const main = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#cutagent Explore разведка #slow #done нашёл 5 мест' })).body;
  const helper = await waitFor(async () => (await state()).sessions.find((s) => s.parentId === main.id && !s.virtual), { what: 'the sub-agent' });
  await waitFor(async () => { const x = (await state()).sessions.find((s) => s.id === helper.id); return x.askedParent && !x.awaitedBy; }, { what: 'released when the call was cut' });
  const result = await waitFor(async () => (await messages(main.id)).find((m) => m.kind === 'user' && m.from === helper.id && m.agentMessage?.kind === 'report'), { timeout: 30000, what: 'the result as a message' });
  assert.equal(result.agentMessage.senderSessionId, helper.id);
  assert.equal(result.agentMessage.status, 'done');
  assert.match(result.text, /нашёл 5 мест/);
  await waitFor(async () => (await state()).sessions.find((s) => s.id === main.id && !s.pid && s.status !== 'running'), { what: 'main settled' });
});

test('a queued slash command goes first in the prompt (behind a helper\'s report it was plain text)', async () => {
  const { promptOf } = await import('../server/sessions.js');
  const report = { text: '[harness] Message from s_1 (backend-engineer): Result (done): готово' };
  assert.equal(promptOf([report, { text: '  /full-task новая вводная' }]), `/full-task новая вводная\n\n${report.text}`);
  assert.equal(promptOf([{ text: 'привет' }, report]), `привет\n\n${report.text}`, 'no command: the order stays');
  assert.equal(promptOf([{ text: '/a x' }, { text: '/b y' }]), '/a x\n\n/b y', 'only the first can be the command');
});

test('the record of a chat for an agent that lost its session: the task, the latest exchanges, the edited files; only past turns', async () => {
  const { recapText } = await import('../server/sessions.js');
  const msgs = [
    { kind: 'user', turn: 1, text: '/full-task PROJ-1 поправь кеш' },
    { kind: 'tool', turn: 1, tool: { name: 'replace', status: 'ok', input: { file_path: 'C:/svc/Cache.java' } } },
    { kind: 'tool', turn: 1, tool: { name: 'write_file', status: 'error', input: { file_path: 'C:/svc/No.java' } } },
    { kind: 'assistant', turn: 1, text: 'Поправил Cache.java, жду ревью.' },
    { kind: 'user', turn: 2, text: 'Есть новости?' },
  ];
  const r = recapText(msgs, 2);
  assert.match(r, /^\[harness\] Твоя прежняя сессия не загрузилась/);
  assert.match(r, /Первое сообщение \(задача\):\n\/full-task PROJ-1 поправь кеш/);
  assert.match(r, /Файлы, которые ты уже менял: C:\/svc\/Cache\.java$/m);
  assert.match(r, /Ты: Поправил Cache\.java/);
  assert.doesNotMatch(r, /No\.java|Есть новости/, 'a refused edit and the current turn stay out');
  assert.equal(recapText(msgs, 1), '', 'nothing before the first turn');
});

test('ask waits for the answer: a reply in the chat goes into the call, the agent goes on in the same turn', async () => {
  const t = await startTestServer({ orchestration: { askWaitMin: 1 } });
  try {
    const s = (await t.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', prompt: '#ask Какой порт? | 8080 | 9090' })).body;
    await waitFor(async () => (await t.api('GET', '/api/state')).body.sessions.find((x) => x.id === s.id && x.waitingFor === 'answer' && x.status === 'running'), { what: 'asking' });
    const q = (await t.api('GET', `/api/sessions/${s.id}/messages`)).body.find((m) => m.kind === 'question');
    const answer = await t.api('POST', `/api/sessions/${s.id}/answer`, { questionId: q.id, expectedTurn: q.turn, answer: '9090' });
    assert.deepEqual(answer.body, { answered: true, questionId: q.id });
    await waitFor(async () => (await t.api('GET', '/api/state')).body.sessions.find((x) => x.id === s.id && x.status === 'idle'), { what: 'turn end' });
    const msgs = (await t.api('GET', `/api/sessions/${s.id}/messages`)).body;
    const call = msgs.find((m) => m.kind === 'tool' && /ask$/.test(m.tool.name));
    assert.match(call.tool.output, /"answer":"9090"/, 'the answer is the result of the call');
    assert.ok(msgs.some((m) => m.kind === 'user' && m.text === '9090'), 'the reply shows in the chat');
    assert.deepEqual([...new Set(msgs.map((m) => m.turn).filter(Boolean))], [1], 'no second turn: the agent went on with the answer');
    assert.equal((await t.api('GET', '/api/state')).body.sessions.find((x) => x.id === s.id).queued, 0);
    assert.equal((await t.api('POST', '/api/agent/ask', { question: ' ' }, { 'x-harness-session': s.id })).status, 400, 'a call without a question');
  } finally {
    await t.close();
  }
});

test('websocket: frames after a client vanished do not break the server', async () => {
  const ws = new WebSocket(`${h.srv.url.replace('http', 'ws')}/ws?token=${h.srv.token}`);
  await new Promise((r) => ws.on('open', r));
  ws.terminate();
  for (let i = 0; i < 5; i++) await h.api('POST', '/api/tasks', { title: `burst ${i}` });
  const ws2 = new WebSocket(`${h.srv.url.replace('http', 'ws')}/ws?token=${h.srv.token}`);
  const frame = new Promise((r) => ws2.on('message', (raw) => {
    const f = JSON.parse(raw.toString());
    if (f.t === 'task' && f.task.title === 'after') r(f);
  }));
  await new Promise((r) => ws2.on('open', r));
  await h.api('POST', '/api/tasks', { title: 'after' });
  assert.equal((await frame).task.title, 'after');
  ws2.close();
});

test('settings: read, validate, save to the local config file', async t => {
  // The illustrative model ids trigger a fallback turn if they leak into later queue tests.
  const h = await startTestServer();
  t.after(() => h.close());
  const s = (await h.api('GET', '/api/settings')).body;
  const originalGrades = { ...s.agents.mock.modelGrades };
  assert.deepEqual(Object.keys(originalGrades).sort(), ['default', 'explore', 'fast', 'review', 'strong']);
  assert.equal(s.agents.mock.approvalMode, 'auto');
  assert.equal(s.defaultAgent, 'mock');
  assert.equal((await h.api('PUT', '/api/settings', { agents: { mock: { approvalMode: 'yolo' } } })).status, 400);
  assert.equal((await h.api('PUT', '/api/settings', { agents: { mock: { taskPromptTemplate: 'do it' } } })).status, 400);
  assert.equal((await h.api('PUT', '/api/settings', { agents: { mock: { modelGrades: { turbo: 'x' } } } })).status, 400);
  const saved = (await h.api('PUT', '/api/settings', {
    agents: { mock: { approvalMode: 'plan', modelGrades: { default: 'm-big', fast: 'm-small' }, allowedGrades: ['default'], taskPromptTemplate: '/full-task-ui {taskUrl}{notes}' } },
    tasks: { refreshSec: 30 },
  })).body;
  assert.deepEqual(saved.agents.mock.modelGrades, { ...originalGrades, default: 'm-big', fast: 'm-small' });
  const local = JSON.parse(fs.readFileSync(h.configFile.replace(/\.json$/, '.local.json'), 'utf8'));
  assert.deepEqual(local.agents.mock, { approvalMode: 'plan', settings: { agents: { modelGrades: { default: 'm-big', fast: 'm-small' }, allowedGrades: ['default'] } }, taskPromptTemplate: '/full-task-ui {taskUrl}{notes}' });
  assert.equal(local.integrations.tasks.refreshSec, 30);
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
  assert.equal(fs.existsSync(chat.settingsPath), false, 'an empty chat has no CLI settings yet');
  assert.equal((await h.api('POST', '/api/sessions/' + chat.id + '/messages', { text: 'first turn' })).status, 200);
  await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === chat.id)?.finishedAt);
  // grades are the harness's own table, not the CLI's: they never reach the CLI settings file
  assert.equal(JSON.parse(fs.readFileSync(chat.settingsPath, 'utf8')).agents, undefined);
  await h.api('PUT', '/api/settings', { agents: { mock: { approvalMode: 'auto', taskPromptTemplate: null } } });
});

test('subagents registry route; board: manual status, hidden imported tasks, tracker-status 501', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
  const reg = path.join(h.dataDir, 'runs', s.id, 'registry');
  fs.mkdirSync(path.join(reg, 'sub1'), { recursive: true });
  fs.writeFileSync(path.join(reg, 'sub1', 'agent.json'), JSON.stringify({ id: 'sub1', name: 'explorer', startedAt: Date.now(), state: 'working' }));
  fs.mkdirSync(path.join(reg, 'bad'));
  const sub = (await h.api('GET', `/api/sessions/${s.id}/subagents`)).body;
  assert.deepEqual(sub.items.map((i) => [i.id, i.state, i.tokensIn]), [['sub1', 'working', 0]]);
  assert.deepEqual(sub.problems.map((p) => p.agentId), ['bad']);

  const t = (await h.api('POST', '/api/tasks', { title: 'imported one' })).body;
  await h.api('PATCH', `/api/tasks/${t.id}`, { source: 'tracker', externalId: 'EXT-9' });
  assert.equal((await h.api('PATCH', `/api/tasks/${t.id}`, { status: 'review' })).body.statusManual, true);
  await h.api('DELETE', `/api/tasks/${t.id}`);
  const hidden = (await state()).tasks.find((x) => x.id === t.id);
  assert.equal(hidden.hidden, true);
  assert.equal((await h.api('POST', `/api/tasks/${t.id}/tracker-status`, { status: 'Done' })).status, 501);
});

test('run outcomes: silent exit 0 is an error, stderr at exit 0 is a warning, phase starting -> null', async () => {
  const quiet = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#nooutput' })).body;
  const err = await waitFor(async () => (await messages(quiet.id)).find((m) => m.kind === 'error'), { what: 'silent failure' });
  assert.match(err.text, /ничего не выведя[\s\S]*identities do not match/);
  assert.equal((await state()).sessions.find((x) => x.id === quiet.id).status, 'error');

  const warn = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#warn' })).body;
  const w = await waitFor(async () => (await messages(warn.id)).find((m) => m.kind === 'system' && m.text.startsWith('⚠')), { what: 'warning' });
  assert.match(w.text, /java-lsp/);
  assert.equal((await state()).sessions.find((x) => x.id === warn.id).status, 'idle');

  const slow = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#silent' })).body;
  await waitFor(async () => (await state()).sessions.find((x) => x.id === slow.id).phase === 'starting', { what: 'phase starting' });
  await h.api('POST', `/api/sessions/${slow.id}/stop`);
  await waitFor(async () => (await state()).sessions.find((x) => x.id === slow.id).pid === null, { what: 'stopped' });
  assert.equal((await state()).sessions.find((x) => x.id === slow.id).phase, null);
});

async function nativeChat(prompt) {
  await h.api('PUT', '/api/settings', { orchestration: { subagents: 'builtin' } });
  try {
    const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt })).body;
    await waitFor(async () => (await state()).sessions.some((s) => s.virtual && s.parentId === chat.id));
    return chat;
  } finally { await h.api('PUT', '/api/settings', { orchestration: { subagents: 'harness' } }); }
}

test('built-in sub-agent activity lands on the parent tool call, not in the main chat', async () => {
  const s = await nativeChat('#subagent');
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id && x.status === 'idle'));
  const msgs = await messages(s.id);
  const agentCall = msgs.find((m) => m.kind === 'tool' && m.tool.id === 'call_agent_1');
  assert.deepEqual(agentCall.tool.progress, ['Reviewing…', '→ grep_search {"pattern":"TODO"}', '✓ grep_search no matches']);
  assert.equal(agentCall.tool.output, 'APPROVED, 0 findings');
  // Level 1: the built-in sub-agent call is also a read-only chat nested under its parent
  const vid = `${s.id}~call_agent_1`;
  assert.equal(agentCall.tool.subSessionId, vid);
  const v = (await state()).sessions.find((x) => x.id === vid);
  assert.deepEqual([v.virtual, v.role, v.parentId, v.title, v.status, v.model], [true, 'subagent', s.id, 'java-reviewer · Review the diff', 'done', 'review']);
  const vm = await messages(vid);
  assert.deepEqual(vm.map((m) => [m.kind, m.kind === 'tool' ? m.tool.name : m.text]), [['user', 'Review the diff'], ['assistant', 'Reviewing…'], ['tool', 'grep_search'], ['assistant', 'APPROVED, 0 findings']]);
  assert.equal(vm[2].tool.output, 'no matches');
  const write = await h.api('POST', `/api/sessions/${vid}/messages`, { text: 'hi' });
  assert.equal(write.status, 409);
  assert.match(write.body.error, /внутренний субагент/iu);
  assert.deepEqual(await messages(vid), vm);
  assert.ok(!msgs.some((m) => m.kind === 'assistant' && m.text.includes('Reviewing')));
  assert.ok(!msgs.some((m) => m.kind === 'tool' && m.tool.id === 'sub_grep'));
});

test('Cyrillic lost to a non-UTF-8 client («?????? ????? ??????: ??») is refused, not turned into a chat', async () => {
  const bad = '?????? ????? ??????: ??'; // «Ответь одним словом: ок» sent by Windows PowerShell 5.1 Invoke-RestMethod
  const r = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: bad });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /UTF-8/);
  assert.equal((await h.api('POST', '/api/handoff', { input: bad, dryRun: true })).status, 400);
  const ok = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '???' })).body;
  assert.ok(ok.id, 'a person typing «???» is fine');
  assert.equal((await h.api('POST', `/api/sessions/${ok.id}/messages`, { text: '?? ??' })).status, 400);
  await waitFor(async () => (await state()).sessions.find((x) => x.id === ok.id).status === 'idle', { what: 'idle' });
});

test('the queue is visible and editable: a queued message can be taken back; the rest goes after the step', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#slow' })).body;
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id).status === 'running', { what: 'running' });
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'первое в очередь' })).body.queued, true);
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'второе в очередь' });
  const queued = (await state()).sessions.find((x) => x.id === s.id).queue;
  assert.deepEqual(queued.map((q) => q.text), ['первое в очередь', 'второе в очередь'], 'the UI gets the queue itself');
  const r = await h.api('DELETE', `/api/sessions/${s.id}/queue/${queued[0].id}`);
  assert.deepEqual([r.status, r.body.queued, r.body.queue.map((q) => q.text)], [200, 1, ['второе в очередь']]);
  assert.equal((await h.api('DELETE', `/api/sessions/${s.id}/queue/${queued[0].id}`)).status, 404, 'already gone');
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'user' && m.text === 'второе в очередь'), { what: 'the rest delivered' });
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id).status === 'idle', { what: 'idle' });
  assert.ok(!(await messages(s.id)).some((m) => m.text === 'первое в очередь'), 'the taken-back one never reached the agent');
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/queue/send`)).status, 409, 'nothing to send');
});

test('«Сразу агенту» (cut): the message ends the running step and opens the next one; plain messages never cut', async t => {
  // #silent sleeps before init. The argv record proves the mock actually received this prompt.
  const argvFile = path.join(h.dataDir, 'silent-start.jsonl');
  const mock = h.srv.config.agents.mock;
  const env = mock.env;
  mock.env = { ...env, MOCK_AGENT_ARGV_FILE: argvFile };
  t.after(() => { mock.env = env; });
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#silent 60000' })).body;
  const current = async () => (await state()).sessions.find(x => x.id === s.id);
  const started = await waitFor(async () => {
    const turn = await current();
    if (turn.status !== 'running' || turn.phase !== 'starting' || turn.turnCount !== 1 || !turn.pid || !fs.existsSync(argvFile)) return;
    const launches = fs.readFileSync(argvFile, 'utf8').split('\n').slice(0, -1).map(JSON.parse);
    return launches.some(row => row.env.HARNESS_SESSION_ID === s.id && row.argv.some(arg => arg.includes('#silent 60000'))) && turn;
  }, { what: 'silent mock received the first prompt' });
  const plain = await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'в очередь, шаг идёт' });
  assert.deepEqual([plain.status, plain.body.queued, plain.body.cut], [200, true, undefined]);
  const pending = await current();
  assert.deepEqual([pending.turnCount, pending.pid, pending.queue.map(q => q.text)], [1, started.pid, ['в очередь, шаг идёт']]);
  const r = await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'сразу агенту', cut: true });
  assert.deepEqual([r.body.queued, r.body.cut], [true, true], 'the step was cut by the request itself');
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'user' && m.text === 'сразу агенту'), { timeout: 20000, what: 'the cutting message delivered' });
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'user' && m.text === 'в очередь, шаг идёт'), { timeout: 30000, what: 'the earlier queue delivered after it' });
  const msgs = await messages(s.id);
  const cut = msgs.findIndex((m) => m.kind === 'user' && m.text === 'сразу агенту');
  const queued = msgs.findIndex((m) => m.kind === 'user' && m.text === 'в очередь, шаг идёт');
  assert.ok(cut >= 0 && queued > cut, 'the cutting message opens its turn, the earlier queue follows in the next');
  assert.deepEqual([msgs[cut].turn, msgs[queued].turn], [2, 3]);
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id).status === 'idle', { timeout: 30000, what: 'idle' });
  const after = (await messages(s.id)).filter((m) => m.kind === 'user').map((m) => m.text);
  assert.deepEqual(after, ['#silent 60000', 'сразу агенту', 'в очередь, шаг идёт'], 'nothing was lost to the cut and nothing was doubled');
  assert.ok((await messages(s.id)).some((m) => m.kind === 'assistant' && m.text.includes('знаю, что был прерван')), 'its next turn was told the step was cut');
});

test('«Сразу агенту» while the agent writes: it finishes its words first, nothing is cut mid-sentence', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#slow' })).body;
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'assistant' && /slow/.test(m.text)), { what: 'it writes' });
  const r = await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'дополнение', cut: true });
  assert.deepEqual([r.body.queued, r.body.cut], [true, true]);
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'user' && m.text === 'дополнение'), { timeout: 30000, what: 'the message delivered' });
  const first = (await messages(s.id)).find((m) => m.kind === 'assistant' && /slow/.test(m.text));
  assert.equal(first.text.match(/slow/g).length, 20, 'the answer it was writing is whole');
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id).status === 'idle', { timeout: 30000, what: 'idle' });
});

test('the CLI reports the harness MCP server failed: a plain warning in the chat, once', async () => {
  const finished = id => waitFor(async () => (await state()).sessions.some(x =>
    x.id === id && x.turnCount === 1 && x.finishedAt && x.status === 'idle' &&
    !x.turnClosing && !x.pid && !x.executionQueued), { what: 'first mock turn finished' });
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: '#noharness привет' })).body;
  await finished(s.id);
  const warn = (await messages(s.id)).filter((m) => m.kind === 'system' && m.text.startsWith('⚠ MCP-сервер harness'));
  assert.equal(warn.length, 1);
  assert.match(warn[0].text, /не подключился \(failed\)/);
  const ok = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo, prompt: 'привет' })).body;
  await finished(ok.id);
  assert.ok(!(await messages(ok.id)).some((m) => m.text.startsWith('⚠ MCP-сервер harness')), 'no warning when it is connected');
});

test('a call left without a result when the turn ends stops «running» (its card and its sub-agent chat)', async () => {
  const s = await nativeChat('#notoolresult');
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id).status === 'idle', { what: 'idle' });
  const call = (await messages(s.id)).find((m) => m.tool?.id === 'lost_1');
  assert.deepEqual([call.tool.status, call.tool.output], ['error', 'Ход закончился без результата этого вызова.']);
  const sub = (await state()).sessions.find((x) => x.id === call.tool.subSessionId);
  assert.ok(sub?.virtual && sub.parentId === s.id, 'the card still links to its nested chat');
  assert.equal(sub.status, 'failed');
  assert.ok(!sub.archived, 'settling does not archive the nested chat');
  assert.ok((await messages(sub.id)).some((m) => m.kind === 'user'), 'the nested chat history remains readable');
});

test('a finished built-in sub-agent keeps its nested chat and report after the parent turn ends', async () => {
  const s = await nativeChat('#subagent #slow');
  const vid = `${s.id}~call_agent_1`;
  const v = await waitFor(async () => (await state()).sessions.find((x) => x.id === vid && x.status === 'done'), { what: 'sub-agent done' });
  assert.equal((await state()).sessions.find((x) => x.id === s.id).status, 'running', 'the parent still works');
  assert.ok(!v.archived, 'not archived while the parent works');
  await waitFor(async () => (await state()).sessions.find((x) => x.id === s.id).status === 'idle', { what: 'parent idle' });
  const settled = (await state()).sessions.find((x) => x.id === vid);
  assert.ok(settled?.virtual && settled.parentId === s.id && !settled.archived);
  assert.equal(settled.status, 'done');
  assert.ok((await messages(vid)).some((m) => m.kind === 'assistant' && m.text === 'APPROVED, 0 findings'));
});

test('ops: one harness per data dir, a clear message for a busy port; models in state', async () => {
  const busy = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-lock-'));
  try {
    // a live harness answers /api/health as the pid in server.json: the data dir is taken
    const other = spawn(process.execPath, ['-e', "require('http').createServer((q, r) => r.end(JSON.stringify({ ok: true, pid: process.pid }))).listen(0, '127.0.0.1', function () { console.log(this.address().port) })"], { windowsHide: true });
    try {
      const port = await new Promise((resolve) => other.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
      fs.writeFileSync(path.join(busy, 'server.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, pid: other.pid }));
      await assert.rejects(startServer({ dataDir: busy, port: 0, configOverrides: { mcpServersFrom: null, history: { adopt: false } } }), /уже работает с/);
    } finally {
      other.kill();
    }
    // a live pid that is no harness (reused pid, crashed harness): the stale lock is taken over
    fs.writeFileSync(path.join(busy, 'server.json'), JSON.stringify({ url: 'http://127.0.0.1:1', pid: process.ppid }));
    const taken = await startServer({ dataDir: busy, port: 0, configOverrides: { mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } } } });
    assert.equal(JSON.parse(fs.readFileSync(path.join(busy, 'server.json'), 'utf8')).pid, process.pid);
    await taken.close();
    fs.writeFileSync(path.join(busy, 'server.json'), JSON.stringify({ url: 'http://127.0.0.1:1', pid: 999999 }));
    await assert.rejects(startServer({ dataDir: busy, port: h.srv.port, configOverrides: { mcpServersFrom: null } }), (e) => e.code === 'EADDRINUSE' && new RegExp(`${h.srv.port}[\\s\\S]*(netstat|lsof)`).test(e.message));
  } finally {
    rmrf(busy);
  }
  const mock = (await state()).agents.find((a) => a.id === 'mock');
  assert.ok(mock.models.every((m) => typeof m.id === 'string' && 'available' in m), 'merged catalogue entries');
  const models = [{ id: 'm-1' }, { id: 'm-2', label: 'Model 2', context: '128k' }];
  assert.deepEqual((await h.api('PUT', '/api/settings', { agents: { mock: { models: [' m-1 ', { id: 'm-2', label: 'Model 2', context: '128k' }] } } })).body.agents.mock.models, models);
  const load = { level: 'unknown', source: null, at: null, expiresAt: null };
  assert.deepEqual((await state()).agents.find((a) => a.id === 'mock').models.slice(0, 2),
    [
      { ...models[0], available: null, load },
      { ...models[1], contextSource: 'configured', contextWindow: { limit: 128000, nominal: 128000, precision: 'approximate', source: 'configured' }, available: null, load },
    ], 'config entries first, availability unknown without discovery');
  assert.equal((await h.api('PUT', '/api/settings', { agents: { mock: { models: [{ label: 'no id' }] } } })).status, 400);
});

test('settings: model catalogue objects, labels, presets, timeouts, flags and tracker/PR integration fields', async () => {
  const s = (await h.api('GET', '/api/settings')).body;
  const giga = s.agents.gigacode;
  assert.ok(giga.models.every((m) => typeof m.id === 'string'), 'catalogue entries are objects');
  assert.equal(typeof giga.approvalModeLabels.auto, 'string');
  assert.deepEqual(giga.taskPromptPresets, [], "no one's own commands in the shared defaults");
  assert.deepEqual([giga.firstEventTimeoutMs, giga.enabled], [120000, true]);
  assert.deepEqual(Object.keys(s.integrations.tasks).sort(), ['closedStatuses', 'enabled', 'onStartTransition', 'space', 'statusMap', 'urlTemplate']);
  // default "auto": off here (no console MCP server named sourcecontrol)
  assert.deepEqual(s.integrations.pr, { enabled: 'auto', active: false, me: null, limits: { titleBytes: 100, bodyBytes: 512 } });
  assert.equal(s.chat.steerAfterMs, 30000, 'a message reaches a working agent without waiting for its sub-agents');
  // the names are a list of what the secrets file holds; the values never leave it
  const publicConfig = JSON.stringify(s, (key, value) => key === 'contextFallbackTokens' && (value === null || Number.isSafeInteger(value)) ? undefined : value);
  assert.ok(!/"(?:mcp)?secrets?":|"\w*[tT]oken\w*":/i.test(publicConfig));
  assert.ok(!publicConfig.includes(h.srv.token));

  const bad = (body) => h.api('PUT', '/api/settings', body).then((r) => r.status);
  assert.equal(await bad({ agents: { mock: { model: 42 } } }), 400);
  assert.equal(await bad({ agents: { mock: { modelGrades: { fast: 7 } } } }), 400);
  assert.equal(await bad({ agents: { mock: { firstEventTimeoutMs: 10 } } }), 400);
  assert.equal(await bad({ agents: { mock: { enabled: 'yes' } } }), 400);
  assert.equal(await bad({ agents: { mock: { maxStarting: -1 } } }), 400);
  assert.equal(await bad({ agents: { mock: { userHooks: 'no' } } }), 400);
  assert.equal(await bad({ agents: { mock: { taskPromptPresets: ['no task vars'] } } }), 400);
  assert.equal(await bad({ integrations: { tasks: { statusMap: { qa: 'testing' } } } }), 400);
  assert.equal(await bad({ integrations: { pr: { enabled: 1 } } }), 400);

  const saved = (await h.api('PUT', '/api/settings', {
    agents: { mock: { model: 'not-in-the-catalogue', modelGrades: { fast: 'm-x' }, approvalModeLabels: { auto: 'Всё сам' }, taskPromptPresets: ['/full-task {taskUrl}{notes}'], firstEventTimeoutMs: 60000, maxStarting: 0, userHooks: false } },
    integrations: { tasks: { space: 'ABC', urlTemplate: 'https://t.example/{key}', statusMap: { qa: 'review' }, closedStatuses: ['done', 'won_t_do'] }, pr: { enabled: true } },
  })).body;
  assert.deepEqual([saved.agents.mock.model, saved.agents.mock.modelGrades.fast, saved.agents.mock.approvalModeLabels.auto], ['not-in-the-catalogue', 'm-x', 'Всё сам']);
  assert.deepEqual([saved.agents.mock.firstEventTimeoutMs, saved.agents.mock.maxStarting, saved.agents.mock.userHooks], [60000, 0, false]);
  assert.deepEqual([saved.integrations.tasks.space, saved.integrations.tasks.statusMap.qa, saved.integrations.pr.enabled], ['ABC', 'review', true]);
  assert.equal((await state()).integrations.pr, true);
  const local = JSON.parse(fs.readFileSync(h.configFile.replace(/\.json$/, '.local.json'), 'utf8'));
  assert.deepEqual(local.integrations.tasks.closedStatuses, ['done', 'won_t_do']);
  assert.equal(local.agents.mock.firstEventTimeoutMs, 60000);
  await h.api('PUT', '/api/settings', { agents: { mock: { model: null, maxStarting: 4, userHooks: true } }, integrations: { pr: { enabled: false } } });
});

test('settings round trip: PUT with exactly what GET returned is accepted (read-only fields ignored)', async () => {
  const s = (await h.api('GET', '/api/settings')).body;
  const r = await h.api('PUT', '/api/settings', s);
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('deleting a dependency requires unlinking it first', async () => {
  const first = (await h.api('POST', '/api/tasks', { title: 'first' })).body;
  const next = (await h.api('POST', '/api/tasks', { title: 'next', deps: [first.id] })).body;
  assert.equal((await h.api('DELETE', `/api/tasks/${first.id}`)).status, 409);
  const state = (await h.api('GET', '/api/state')).body;
  assert.deepEqual(state.tasks.find((t) => t.id === next.id).deps, [first.id]);
  await h.api('PATCH', `/api/tasks/${next.id}`, { deps: [] });
  assert.equal((await h.api('DELETE', `/api/tasks/${first.id}`)).status, 200);
});
