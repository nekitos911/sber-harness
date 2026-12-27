import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { startServer } from '../server/index.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { readRpcFrames } from '../server/rpc-frames.js';
import { startTestServer, waitFor } from './helpers.js';

const state = (h) => h.api('GET', '/api/state').then(({ body }) => body.sessions);
const chat = (h) => h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock' }).then(({ body }) => body);
const as = (h, id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
const messages = (h, id) => h.api('GET', '/api/sessions/' + id + '/messages').then(({ body }) => body);

test('a real MCP send survives a lost HTTP reply while a new identical call has its own receipt', async (t) => {
  const h = await startTestServer();
  t.after(() => h.close());
  const parent = await chat(h);
  const child = (await as(h, parent.id, 'worker_start', { spec: '#hang 8000', worktree: 'current' })).body;
  const actor = await waitFor(async () => (await state(h)).find((s) => s.id === child.id && s.pid && s.mcpLease));
  const replies = [];
  const proxy = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks).toString() : undefined;
      if (req.url.endsWith('/send_message') && JSON.parse(body).body === 'stale') {
        res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({
          code: 'STATE_CONFLICT', reason: 'stale_turn', execution: 'not_executed', error: 'Ход завершён', hint: 'Сверь план',
        }));
        return;
      }
      const result = await fetch(h.srv.url + req.url, { method: req.method, headers: {
        'x-harness-token': req.headers['x-harness-token'], 'x-harness-session': req.headers['x-harness-session'],
        'content-type': 'application/json',
      }, body });
      const json = await result.text();
      if (req.url.endsWith('/send_message')) {
        replies.push({ request: JSON.parse(body), response: JSON.parse(json) });
        if (replies.length === 1) {
          res.writeHead(result.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
          res.write(json.slice(0, 1), () => res.destroy());
          return;
        }
      }
      res.writeHead(result.status, { 'content-type': 'application/json' }).end(json);
    } catch { res.destroy(); }
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.close(); proxy.closeAllConnections(); });
  const stdio = spawn(process.execPath, [path.join(CODE_ROOT, 'mcp', 'harness-mcp.js')], {
    env: { ...process.env, HARNESS_SERVER_JSON: '', HARNESS_CREDENTIAL_EXCHANGE: '0',
      HARNESS_RETRY_MS: '3500', HARNESS_SESSION_ID: actor.id, HARNESS_URL: 'http://127.0.0.1:' + proxy.address().port,
      HARNESS_TOKEN: deriveMcpToken(h.srv.token, actor.id, actor.mcpLease.id) },
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  t.after(() => stdio.kill());
  const outputs = [];
  readRpcFrames(stdio.stdout, (line) => outputs.push(JSON.parse(line)));
  const invoke = async (id, params) => {
    const offset = outputs.length;
    stdio.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }) + '\n');
    return waitFor(() => outputs.slice(offset).find((r) => r.id === id), { what: 'MCP send result' });
  };
  const malformed = await invoke(0, { name: 'send_message', to: 'parent', arguments: { body: 'Wrong envelope' } });
  assert.equal(malformed.result.isError, true);
  assert.match(malformed.result.content[0].text, /«to».*tools\/call\.params.*params\.arguments/);
  assert.equal(replies.length, 0);
  const send = async (id) => {
    const reply = await invoke(id, { name: 'send_message', arguments: { to: 'parent', body: 'Same text' } });
    assert.equal(reply.result.isError, false, JSON.stringify(reply));
    return JSON.parse(reply.result.content[0].text);
  };
  const first = await send(1);
  const second = await send(2);
  const replayed = await send(1);
  assert.equal(first.accepted, true);
  assert.equal(first.target, parent.id);
  assert.equal(replies.length, 4);
  assert.equal(replies[0].request.client_op_id, replies[1].request.client_op_id);
  assert.equal(replies[0].response.receipt.id, first.receipt.id);
  assert.notEqual(first.receipt.id, second.receipt.id);
  assert.equal(replayed.receipt.id, first.receipt.id);
  const invalid = await invoke(3, { name: 'send_message', arguments: { to: 'parent', body: 'Wrong arguments', recipient: 'extra' } });
  assert.equal(invalid.result.isError, true);
  assert.match(invalid.result.content[0].text, /«recipient»/);
  const stale = await invoke(4, { name: 'send_message', arguments: { to: 'parent', body: 'stale' } });
  assert.equal(stale.result.isError, true);
  assert.deepEqual(JSON.parse(stale.result.content[0].text), {
    code: 'STATE_CONFLICT', reason: 'stale_turn', execution: 'not_executed', retry: 'no', error: 'Ход завершён', hint: 'Сверь план',
  });
  const received = await waitFor(async () => {
    const rows = (await messages(h, parent.id)).filter((m) => m.from === child.id && m.text === 'Same text');
    return rows.length >= 2 && rows;
  });
  assert.equal(received.length, 2);
});

for (const scenario of ['same work', 'different work', 'unknown result']) test('saved helper report after restart: ' + scenario, async (t) => {
  const h = await startTestServer();
  let reopened;
  t.after(async () => { await reopened?.close(); await h.close(); });
  const parent = await chat(h);
  const { sessionId } = (await as(h, parent.id, 'worker_run', { spec: '#hang 8000', background: true })).body;
  await waitFor(async () => (await state(h)).find((s) => s.id === sessionId)?.pid);
  const dbPath = path.join(h.dataDir, 'db.json');
  const summary = 'durable helper result';
  const rename = fs.renameSync;
  let failures = 0;
  fs.renameSync = (src, dest) => {
    if (dest === dbPath && JSON.parse(fs.readFileSync(src, 'utf8')).sessions
      .find((s) => s.id === parent.id)?.queue?.some((q) => q.from === sessionId && q.text === summary)) {
      failures++;
      throw Object.assign(new Error('simulated recipient write failure'), { code: 'EPERM' });
    }
    return rename(src, dest);
  };
  try {
    assert.equal((await as(h, sessionId, 'worker_done', { status: 'done', summary })).status, 200);
    assert.ok(failures > 0);
    h.srv.flush();
  } finally { fs.renameSync = rename; }
  assert.equal((await messages(h, parent.id)).filter((m) => m.text === summary).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(dbPath, 'utf8')).sessions.find((s) => s.id === sessionId).report.summary, summary);

  await h.srv.close();
  if (scenario !== 'same work') {
    const stored = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    const target = stored.sessions.find((s) => s.id === parent.id);
    if (scenario === 'different work') target.taskId = 'different-work';
    else target.interrupted = { at: Date.now(), reason: 'unknown_result' };
    fs.writeFileSync(dbPath, JSON.stringify(stored));
  }
  const start = () => startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: {
    defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } },
  } });
  reopened = await start();
  const read = () => fetch(reopened.url + '/api/sessions/' + parent.id + '/messages', {
    headers: { 'x-harness-token': reopened.token },
  }).then((res) => res.json()).then((rows) => rows.filter((m) => m.from === sessionId && m.text === summary));
  if (scenario !== 'same work') {
    assert.deepEqual(await read(), []);
    const persisted = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    assert.ok(!persisted.sessions.find((s) => s.id === parent.id).queue.some((item) => item.text === summary));
    return;
  }
  const [delivered] = await waitFor(async () => { const rows = await read(); return rows.length && rows; });
  assert.equal(delivered.agentMessage.kind, 'report');
  assert.equal(delivered.agentMessage.priority, 'normal');
  assert.equal(delivered.agentMessage.senderSessionId, sessionId);
  await reopened.close();
  reopened = await start();
  assert.deepEqual((await read()).map((msg) => msg.id), [delivered.id]);
});

test('a normal helper report queues without releasing a coordinator waiting on another helper', async (t) => {
  const h = await startTestServer();
  t.after(() => h.close());
  const parent = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', prompt: '#hang 8000' })).body;
  await waitFor(async () => (await state(h)).find((s) => s.id === parent.id)?.pid);
  const awaited = (await as(h, parent.id, 'worker_run', { spec: '#hang 8000' })).body.sessionId;
  const background = (await as(h, parent.id, 'worker_run', { spec: '#hang 9000', background: true })).body.sessionId;
  await waitFor(async () => (await state(h)).find((s) => s.id === background)?.pid);
  const poll = h.api('GET', '/api/agent/worker_wait?sessionId=' + awaited + '&timeoutMs=1400', undefined, { 'x-harness-session': parent.id });
  const summary = 'ordinary background report';
  assert.equal((await as(h, background, 'worker_done', { status: 'done', summary })).status, 200);
  const live = await state(h);
  assert.equal(live.find((s) => s.id === awaited).awaitedBy, parent.id);
  const item = live.find((s) => s.id === parent.id).queue.find((q) => q.text === summary);
  assert.equal(item.agentMessage.priority, 'normal');
  assert.equal(item.agentMessage.senderSessionId, background);
  assert.equal((await poll).body.done, false);
});

test('repeating a broadcast does not include workers that joined afterward', async (t) => {
  const h = await startTestServer();
  t.after(() => h.close());
  const parent = await chat(h);
  const make = async (label) => (await as(h, parent.id, 'worker_start', { spec: label + ' #hang 6000', worktree: 'current' })).body;
  const first = await make('First');
  const input = { to: '@all', body: 'Already accepted', client_op_id: 'pinned-targets' };
  const send = () => as(h, parent.id, 'send_message', input);
  const original = (await send()).body.targets;
  assert.deepEqual(original.map((item) => item.target), [first.id]);
  assert.equal(original[0].accepted, true);
  const second = await make('Second');
  assert.notEqual(second.id, first.id);
  const retry = (await send()).body.targets;
  assert.deepEqual(retry.map((item) => item.target), [first.id]);
  assert.equal(retry[0].receipt.id, original[0].receipt.id);
  assert.ok(!(await state(h)).find((s) => s.id === second.id).queue.some((q) => q.text === input.body));
});
