import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { checkArgs } from '../server/tool-arguments.js';
import { api, askAndWait, runAndWait } from '../mcp/harness-mcp.js';

async function closeTestServer(server) {
  const closed = new Promise(resolve => server.close(resolve));
  server.closeAllConnections();
  await closed;
  // Node's forced test shutdown on Windows can race pending TCP close callbacks.
  if (process.platform === 'win32') {
    const deadline = Date.now() + 3000;
    while (process.getActiveResourcesInfo().some(n => n === 'TCPServerWrap' || n === 'TCPSocketWrap')) {
      if (Date.now() >= deadline) assert.fail('HTTP test connections are still open');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

test('empty arguments suggest only schema fields and alternatives, with bounded diagnostics', () => {
  const text = { type: 'string', pattern: '\\S' };
  const schema = { type: 'object', properties: { task_id: text, spec: text },
    anyOf: [{ required: ['task_id'] }, { required: ['spec'] }] };
  for (const args of [{}, { spec: '  ' }]) {
    assert.throws(() => checkArgs('worker_start', schema, args), e =>
      e.details.hint.includes('task_id или spec') && e.details.retry === 'after_correction');
  }
  checkArgs('worker_start', schema, { spec: 'work' });
  assert.throws(() => checkArgs('example', { type: 'string', minLength: 2 }, '😀'),
    e => e.details.invalid[0].minLength === 2);
  const required = Array.from({ length: 10 }, (_, i) => 'key' + i);
  assert.throws(() => checkArgs('example', { type: 'object', required, additionalProperties: false }, { PRIVATE: 'secret' }),
    e => e.details.missing.length + e.details.invalid.length === 8 && !JSON.stringify(e.details).includes('PRIVATE'));
});

test('stdio rejects repeated invalid calls without HTTP, preserves empty reads and distinct writes', { timeout: 10000 }, async t => {
  const routes = [];
  const schema = { type: 'object', required: ['title'], properties: { title: { type: 'string' } }, additionalProperties: false };
  const server = createServer((req, res) => {
    routes.push(req.url);
    req.resume();
    if (req.url.endsWith('/tools')) return res.end(JSON.stringify([
      { name: 'task_create', inputSchema: schema }, { name: 'task_list', inputSchema: { type: 'object' } },
    ]));
    if (routes.length === 1) {
      res.writeHead(400).end(JSON.stringify({ error: 'PRIVATE', code: 'INVALID_ARGUMENTS', tool: 'task_create',
        execution: 'not_executed', missing: ['title'], invalid: [], retry: 'after_correction', hint: 'Заполните title.' }));
      return;
    }
    res.end('{"ok":true}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../mcp/harness-mcp.js', import.meta.url))], {
    windowsHide: true, env: { ...process.env, HARNESS_TOKEN: 'test', HARNESS_SESSION_ID: '', HARNESS_SERVER_JSON: '',
      HARNESS_CREDENTIAL_EXCHANGE: '0', HARNESS_URL: 'http://127.0.0.1:' + server.address().port },
  });
  t.after(() => { child.kill(); return closeTestServer(server); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (id, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: params ? 'tools/call' : 'tools/list', params }) + '\n');
  const reply = async id => {
    const msg = JSON.parse((await lines.next()).value);
    assert.equal(msg.id, id);
    return msg.result;
  };
  const create = args => ({ name: 'task_create', arguments: args });
  send(1, create({}));
  assert.doesNotMatch((await reply(1)).content[0].text, /PRIVATE/);
  send(2, create({}));
  assert.match((await reply(2)).content[0].text, /Не повторяйте.*title/);
  send(3);
  await reply(3);
  for (const [id, args] of [['blank', '   '], ['null', null], ['array', []]]) {
    send(id, create(args));
    assert.equal(JSON.parse((await reply(id)).content[0].text).code, 'INVALID_ENVELOPE');
  }
  send(4, create({ title: '  ', PRIVATE: 'secret' }));
  const invalid = (await reply(4)).content[0].text;
  assert.doesNotMatch(invalid, /PRIVATE|secret/);
  assert.deepEqual(JSON.parse(invalid).missing, ['title']);
  send(5, { name: 'task_list' });
  assert.equal((await reply(5)).isError, false);
  send(6, create({ title: 'ok' }));
  send(6, create({ title: 'ok' }));
  assert.equal((await reply(6)).isError, false);
  send(7, create({ title: 'ok' }));
  assert.equal((await reply(7)).isError, false);
  assert.deepEqual(routes, ['task_create', 'tools', 'task_list', 'task_create', 'task_create'].map(name => '/api/agent/' + name));
});

test('closing bridge stdin releases a stalled HTTP request', { timeout: 8000 }, async t => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../mcp/harness-mcp.js', import.meta.url))], {
    windowsHide: true, env: { ...process.env, HARNESS_TOKEN: 'test', HARNESS_SESSION_ID: '', HARNESS_SERVER_JSON: '',
      HARNESS_CREDENTIAL_EXCHANGE: '0', HARNESS_URL: 'http://127.0.0.1:' + server.address().port },
  });
  t.after(() => { if (child.exitCode == null) child.kill(); return closeTestServer(server); });
  const request = once(server, 'request');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }) + '\n');
  await request;
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(3000) });
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});

test('nested schema validates exact integers, array bounds and scalar alternatives without echoing input', () => {
  const schema = { type: 'object', additionalProperties: false, required: ['items'], properties: {
    items: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'object', required: ['offset', 'value'], properties: {
      offset: { type: 'integer', minimum: 0 }, value: { type: ['boolean', 'null'] },
    } } },
  } };
  checkArgs('example', schema, { items: [{ offset: 0, value: null }] });
  for (const bad of [[], { items: [] }, { items: [[], []] }, { items: [{ offset: -1, value: true }] },
    { items: [{ offset: 1.5, value: 'PRIVATE' }] }, { items: [{ offset: 2 }] }, { PRIVATE: 'secret' }]) {
    assert.throws(() => checkArgs('example', schema, bad), e => e.status === 400 && e.details.code === 'INVALID_ARGUMENTS' &&
      e.details.execution === 'not_executed' && !JSON.stringify(e.details).includes('PRIVATE'));
  }
});

test('ambiguous writes never retry on connection loss, unreadable success or an ambiguous retryable response', async t => {
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    if (req.url === '/lost') return res.destroy();
    if (req.url === '/partial') return res.end('incomplete');
    if (req.url === '/write') return res.writeHead(503).end('{"retryable":true,"execution":"not_executed"}');
    if (req.url === '/api/agent/worker_run' || req.url === '/api/agent/ask') return res.end('{"waitMs":150}');
    res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ retryable: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeTestServer(server));
  const saved = { ...process.env };
  Object.assign(process.env, { HARNESS_URL: 'http://127.0.0.1:' + server.address().port, HARNESS_TOKEN: 'fixture',
    HARNESS_SERVER_JSON: '', HARNESS_CREDENTIAL_EXCHANGE: '0' });
  t.after(() => {
    for (const key of ['HARNESS_URL', 'HARNESS_TOKEN', 'HARNESS_SERVER_JSON', 'HARNESS_CREDENTIAL_EXCHANGE']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  for (const route of ['/lost', '/partial', '/api/git/push', '/api/agent/send_message']) {
    await assert.rejects(api('POST', route, {}, { idempotent: true, until: Date.now() + 1000 }), e => e.details?.code === 'UNKNOWN_OUTCOME');
  }
  await assert.rejects(runAndWait('worker_run', { spec: 'test' }), e => e.details?.code === 'UNKNOWN_OUTCOME');
  await assert.rejects(askAndWait({ question: 'test?' }), e => e.details?.code === 'UNKNOWN_OUTCOME');
  await assert.rejects(api('POST', '/write', {}, { until: Date.now() + 1000 }), e => e.details?.execution === 'not_executed');
  assert.equal(calls, 7);
});
