// POST /api/mcp/servers/:name/reconnect: a fresh connect by the server's own config (the CLI's /mcp), row or error back.
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import http from 'node:http';
import { agentMcpServersFor, sessionSettings } from '../server/launchers.js';
import { createMcpManager } from '../server/mcp-client.js';
import { startTestServer } from './helpers.js';

const h = await startTestServer({
  integrations: { tasks: { server: 'tracker', enabled: false }, pr: { server: 'broken', enabled: false } },
  mcpServers: {
    tracker: { enabled: true, transport: 'stdio', command: process.execPath, args: ['scripts/mock-mcp.js'], timeoutMs: 15000 },
  },
});

after(() => h.close());

test('reconnect lists the tools the server answers with', async () => {
  const r = await h.api('POST', '/api/mcp/servers/tracker/reconnect');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.enabled, true);
  assert.ok(r.body.tools.length > 0, 'tools listed');
  assert.ok(r.body.tools.some((t) => t.name === 'list_issues'));
});

test('a server that cannot start: the row comes back with the error, not with a failure status', async () => {
  await h.api('PUT', '/api/settings', { mcpServers: [{ name: 'broken', transport: 'stdio', command: 'definitely-not-a-command-xyz' }] });
  const r = await h.api('POST', '/api/mcp/servers/broken/reconnect');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, false);
  assert.ok(String(r.body.error), 'the reason is shown');
});

test('an unknown server is a 404, a switched-off one asks to be switched on', async () => {
  assert.equal((await h.api('POST', '/api/mcp/servers/nope/reconnect')).status, 404);
  await h.api('PUT', '/api/settings', { mcpServers: [{ name: 'off', transport: 'http', url: 'https://example.invalid/mcp', enabled: false }] });
  await h.api('PUT', '/api/settings', { integrations: { pr: { server: 'off' } } });
  const r = await h.api('POST', '/api/mcp/servers/off/reconnect');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /выключен/);
});

test('chat enrolment and backend access change independently and role exclusions still apply', async () => {
  const local = await startTestServer({
    mcpServers: { synthetic: { enabled: true, transport: 'stdio', command: process.execPath, args: ['scripts/mock-mcp.js'] } },
    integrations: { tasks: { server: 'synthetic', enabled: false } },
    orchestration: { mcpRoleExclude: { reviewer: ['synthetic'] } },
  });
  const row = async () => (await local.api('GET', '/api/mcp/config')).body.servers.find(({ name }) => name === 'synthetic');
  const write = async (delta) => assert.equal((await local.api('PUT', '/api/mcp/servers/synthetic', delta)).status, 200);
  try {
    assert.equal((await row()).agentEnabled, false);
    await write({ agentEnabled: true });
    assert.equal((await row()).managed.allowed, true);
    assert.deepEqual((await row()).roleExclusions, ['reviewer']);
    await write({ backendEnabled: false });
    assert.equal((await row()).enabled, false);
    assert.equal((await row()).managed.allowed, true);
    await write({ agentEnabled: false });
    assert.equal((await row()).managed.allowed, false);
    assert.equal((await row()).enabled, false);
  } finally {
    await local.close();
  }
});

test('startup and health preserve agent-only MCP laziness while integrations and agent runs can connect', async (t) => {
  const starts = { tracker: 0, code: 0, developer: 0, probe: 0 };
  const mock = http.createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(204).end();
    const name = req.url.slice(1);
    let text = '';
    for await (const chunk of req) text += chunk;
    const message = JSON.parse(text);
    if (message.method === 'initialize') starts[name]++;
    if (message.id == null) return res.writeHead(202).end();
    const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18' }
      : { tools: ['list_issues', 'get_issue', 'create_pull_request'].map((name) => ({ name })) };
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': name }).end(JSON.stringify({
      jsonrpc: '2.0', id: message.id, result,
    }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const url = (name) => 'http://127.0.0.1:' + mock.address().port + '/' + name;
  const local = await startTestServer({
    mcpServers: Object.fromEntries(['tracker', 'code', 'developer'].map((name) => [name, { transport: 'http', url: url(name) }])),
    integrations: {
      tasks: { server: 'tracker', enabled: false, tools: { find: 'list_issues', get: 'get_issue' } },
      pr: { server: 'code', enabled: false, tool: 'create_pull_request' },
    },
  });
  t.after(() => local.close());
  assert.deepEqual(starts, { tracker: 0, code: 0, developer: 0, probe: 0 });
  for (const route of ['/api/health', '/api/state', '/api/mcp/config']) {
    assert.equal((await local.api('GET', route)).status, 200);
  }
  assert.deepEqual(starts, { tracker: 0, code: 0, developer: 0, probe: 0 });
  const status = (await local.api('GET', '/api/mcp/servers')).body;
  const dev = status.find((row) => row.name === 'developer');
  assert.equal(dev.checked, false);
  assert.equal(dev.ok, null);
  const check = (await local.api('GET', '/api/integrations/check')).body;
  assert.equal(check.tasks.ok, true);
  assert.equal(check.pr.ok, true);
  assert.equal((await local.api('POST', '/api/mcp/servers/developer/reconnect')).status, 409);
  assert.deepEqual(starts, { tracker: 1, code: 1, developer: 0, probe: 0 });
  assert.equal((await local.api('PUT', '/api/settings', { agents: { mock: { mcpExclude: ['developer'] } } })).status, 200);
  assert.equal((await local.api('PUT', '/api/settings', { agents: { mock: { mcpExclude: [] } } })).status, 200);
  await local.api('GET', '/api/mcp/servers');
  assert.deepEqual(starts, { tracker: 1, code: 1, developer: 0, probe: 0 }, 'chat edits keep integration connections open');
  const definition = { name: 'probe', transport: 'http', url: url('probe') };
  assert.equal((await local.api('POST', '/api/mcp/check', definition)).body.ok, true);
  assert.deepEqual(starts, { tracker: 1, code: 1, developer: 0, probe: 1 });
  const run = sessionSettings({ agentCfg: { settings: {} }, harnessMcp: {}, agentMcpServers: agentMcpServersFor(local.srv.config) });
  const { harness, ...agentMcp } = run.mcpServers;
  assert.deepEqual(Object.keys(agentMcp).sort(), ['code', 'developer', 'tracker']);
  const agentClient = createMcpManager({ ...local.srv.config, mcpServers: agentMcp });
  t.after(() => agentClient.close());
  assert.equal((await agentClient.listTools('developer')).length, 3);
  assert.deepEqual(starts, { tracker: 1, code: 1, developer: 1, probe: 1 });
});
