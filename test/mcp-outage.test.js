import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createMcpManager } from '../server/mcp-client.js';
import { runMutation } from '../server/integrations/mutations.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const stdio = { command: process.execPath, timeoutMs: 3000, args: ['-e', `
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (id == null) return;
    if (params?.name === 'drop') {
      if (params.arguments.log) require('node:fs').appendFileSync(params.arguments.log, 'write');
      process.exit(1);
    }
    const result = method === 'tools/list' ? { tools: [{ name: 'read' }] } : { pid: process.pid };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n', () => {
      if (params?.name === 'last') setTimeout(() => process.exit(0), 50);
    });
  });
`] };

function client(t, servers) {
  const dataDir = tmpDir();
  const config = { root: process.cwd(), dataDir, mcpSecretsFile: path.join(dataDir, 'none.json'),
    mcpServersFrom: null, mcpServers: servers };
  const mcp = createMcpManager(config);
  t.after(() => { mcp.close(); rmrf(dataDir); });
  return { mcp, config };
}

async function backend(t, respond) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(204).end();
    let text = '';
    for await (const chunk of req) text += chunk;
    const msg = JSON.parse(text);
    if (respond(msg, req, res)) return;
    if (msg.id == null) return res.writeHead(202).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'read' }] },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { url: 'http://127.0.0.1:' + server.address().port, timeoutMs: 2000 };
}

test('a missing MCP executable leaves startup, health and independent reads available', async t => {
  const h = await startTestServer({ mcpServers: { missing: { command: 'nonexistent-mcp-fixture-239' }, good: stdio },
    integrations: { tasks: { server: 'missing' }, pr: { server: 'good' } } });
  t.after(() => h.close());
  const rows = (await h.api('GET', '/api/mcp/servers')).body;
  assert.equal(rows.find(r => r.name === 'missing').ok, false);
  assert.equal(rows.find(r => r.name === 'good').ok, true);
  assert.equal((await h.api('GET', '/api/health')).status, 200);
});

test('a large tools page below the RPC byte limit does not exceed the JS argument limit', async t => {
  const remote = await backend(t, ({ method, id }, req, res) => {
    if (method !== 'tools/list') return;
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: Array.from({ length: 150000 }, (_, i) => ({ name: 't' + i })) } }));
    return true;
  });
  const { mcp } = client(t, { remote: { ...remote, timeoutMs: 10000 } });
  const tools = await mcp.listTools('remote');
  assert.equal(tools.length, 150000);
  assert.equal(tools.at(-1).name, 't149999');
});

test('an idle stdio exit discards cached tools before the next read', async t => {
  const { mcp } = client(t, { local: stdio });
  await mcp.listTools('local');
  await mcp.callReadTool('local', 'last');
  await waitFor(() => !mcp.toolsSeen('local'), { timeout: 2000, what: 'retired stdio' });
  assert.ok((await mcp.callReadTool('local', 'read')).pid);
});

test('a stdio crash during a read rejects that call and the next call opens a new process', async t => {
  const { mcp } = client(t, { local: stdio });
  const first = await mcp.callReadTool('local', 'read');
  await assert.rejects(mcp.callReadTool('local', 'drop'));
  assert.notEqual((await mcp.callReadTool('local', 'read')).pid, first.pid);
});

test('a stdio crash after processing a write leaves the mutation pending', async t => {
  const { mcp, config } = client(t, { local: stdio });
  const log = path.join(config.dataDir, 'writes');
  const write = () => runMutation(config, ['fixture', 'write'], () => mcp.callTool('local', 'drop', { log }));
  await assert.rejects(write());
  await mcp.callReadTool('local', 'read');
  await assert.rejects(write(), { status: 409 });
  assert.equal(fs.readFileSync(log, 'utf8'), 'write');
});

test('failed HTTP initialization notification blocks a write before submission', async t => {
  let writes = 0;
  const remote = await backend(t, ({ method }, req, res) => {
    if (method === 'notifications/initialized') return res.writeHead(503).end();
    if (method === 'tools/call') writes++;
  });
  const { mcp } = client(t, { remote });
  await assert.rejects(mcp.callTool('remote', 'write'), { mutationOutcome: 'rejected' });
  assert.equal(writes, 0);
});

test('a stalled HTTP handshake obeys the configured deadline without blocking another server', { timeout: 5000 }, async t => {
  let waiting = false;
  const remote = await backend(t, ({ method }) => {
    if (method === 'notifications/initialized') { waiting = true; return true; }
  });
  const { mcp } = client(t, { remote: { ...remote, timeoutMs: 1000 }, local: stdio });
  const pending = assert.rejects(mcp.listTools('remote'), { kind: 'timeout' });
  await waitFor(() => waiting);
  const first = await Promise.race([pending, mcp.listTools('local')]);
  assert.equal(first?.[0].name, 'read');
  await pending;
});

test('a stalled HTTP response body times out and releases the session for a fresh read', async t => {
  let starts = 0;
  const remote = await backend(t, ({ method }, req, res) => {
    if (method === 'initialize') res.setHeader('mcp-session-id', 'id-' + ++starts);
    if (method === 'tools/call' && starts === 1) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"jsonrpc":');
      return true;
    }
  });
  const { mcp } = client(t, { remote: { ...remote, timeoutMs: 700 } });
  await assert.rejects(mcp.callReadTool('remote', 'read'), { status: 504, kind: 'timeout' });
  await mcp.callReadTool('remote', 'read');
  assert.equal(starts, 2);
});

test('a late disconnect on the old HTTP session cannot retire the replacement', async t => {
  let starts = 0, held;
  const sessions = [];
  const remote = await backend(t, ({ method, params }, req, res) => {
    if (method === 'initialize') res.setHeader('mcp-session-id', 'id-' + ++starts);
    if (method !== 'tools/call') return;
    sessions.push(req.headers['mcp-session-id']);
    if (params.name === 'hold') { held = res; return true; }
    if (params.name === 'drop') { res.destroy(); return true; }
  });
  const { mcp } = client(t, { remote });
  const read = tool => mcp.callReadTool('remote', tool);
  const pending = assert.rejects(read('hold'), { kind: 'transport' });
  await waitFor(() => held);
  await assert.rejects(read('drop'), { kind: 'transport' });
  await read('fresh');
  held.destroy();
  await pending;
  await read('again');
  assert.deepEqual(sessions, ['id-1', 'id-1', 'id-2', 'id-2']);
});

test('expired HTTP session reconnects on the next read and lost write response is never replayed', async t => {
  let starts = 0, writes = 0;
  const remote = await backend(t, ({ method, params }, req, res) => {
    if (method === 'initialize') res.setHeader('mcp-session-id', 'session-' + ++starts);
    if (method !== 'tools/call') return;
    if (params.name === 'write') { writes++; res.destroy(); return true; }
    if (req.headers['mcp-session-id'] === 'session-1') return res.writeHead(404).end();
  });
  const { mcp, config } = client(t, { remote });
  await mcp.listTools('remote');
  await assert.rejects(mcp.callReadTool('remote', 'read'), /404/);
  assert.equal(starts, 1);
  await mcp.callReadTool('remote', 'read');
  assert.equal(starts, 2);
  const write = () => runMutation(config, ['fixture', 'write'], () => mcp.callTool('remote', 'write'));
  await assert.rejects(write(), { kind: 'transport' });
  await assert.rejects(write(), { status: 409 });
  assert.equal(writes, 1);
});
