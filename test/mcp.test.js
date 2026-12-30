// Console MCP client (stdio + streamable HTTP, secrets, server merge), the tracker/PR seams, scripts/mcp-call.js.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import { Agent } from 'undici';
import { RPC_MAX_BYTES } from '../server/rpc-frames.js';
import { CODE_ROOT } from '../server/config.js';
import { createMcpManager, toolResultValue, loadSecrets, secretEnv, serverDefs, setSecret, deleteSecret, secretsSource, customServers, mcpChildEnv, tlsDispatcher, systemRootCertificates } from '../server/mcp-client.js';
import { createStore } from '../server/store.js';
import { createBus } from '../server/bus.js';
import { createTasks } from '../server/tasks.js';
import { importTasks, transitionTask } from '../server/integrations/tasks.js';
import { createPullRequest, findOpenPr, refreshTaskPr } from '../server/integrations/pr.js';
import { startTestServer, tmpDir, rmrf, makeRepo, gitIn } from './helpers.js';

const dir = tmpDir();
after(() => rmrf(dir));
const MOCK = { transport: 'stdio', command: 'node', args: ['scripts/mock-mcp.js'], timeoutMs: 10000 };

const baseConfig = (extra = {}) => ({
  root: CODE_ROOT,
  dataDir: dir,
  mcpServersFrom: null,
  mcpSecretsFile: path.join(dir, 'no-secrets.json'),
  mcpServers: { tracker: { ...MOCK } },
  integrations: {
    tasks: {
      enabled: true, server: 'tracker', tools: { find: 'list_issues', transition: 'update_issue_status' }, args: {}, limit: 10, itemsPath: 'issues',
      map: { externalId: 'key', title: 'summary', description: 'description', externalUrl: 'url', status: 'status', priority: 'priority' },
      statusMap: { Open: 'todo', 'In Progress': 'in_progress', Review: 'review', Done: 'done' },
      closedStatuses: ['Closed'],
      transition: { args: { key: '{key}', status: '{status}', comment: '{comment}' } },
    },
    pr: {
      enabled: true, server: 'tracker', tool: 'create_pull_request',
      args: { repo: '{repo}', source: '{branch}', target: '{base}', title: '{title}', description: '{body}' }, urlPath: 'url',
    },
  },
  git: { defaultBase: 'develop' },
  ...extra,
});

test('stdio client: list and call tools on mock-mcp', async () => {
  const mcp = createMcpManager(baseConfig());
  assert.deepEqual((await mcp.listTools('tracker')).map((t) => t.name), ['list_issues', 'update_issue_status', 'create_pull_request']);
  assert.equal(toolResultValue(await mcp.callTool('tracker', 'list_issues', {})).issues.length, 4);
  await assert.rejects(mcp.callTool('tracker', 'create_pull_request', {}), /repo is required/);
  const [row] = await mcp.status();
  assert.deepEqual([row.ok, row.tools.length], [true, 3]);
});

test('tracker and PR connections can independently use stdio, HTTP JSON or streamed HTTP', async t => {
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST') return res.end();
      const { id, method } = JSON.parse(text);
      if (id == null) return res.writeHead(202).end();
      const result = method === 'initialize'
        ? { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'local', version: '1' } }
        : { tools: [{ name: 'from_http' }] };
      const reply = JSON.stringify({ jsonrpc: '2.0', id, result });
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end('data: ' + reply + '\r\r');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(reply);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const json = { url: url + '/json' };
  const stream = { transport: 'streamable-http', url: url + '/stream' };
  for (const [tracker, hosting] of [[MOCK, stream], [json, MOCK], [stream, json], [MOCK, MOCK]]) {
    const config = baseConfig({ mcpServers: { issues: tracker, code: hosting },
      integrations: { tasks: { server: 'issues' }, pr: { server: 'code' } } });
    const mcp = createMcpManager(config);
    try {
      const names = await Promise.all(['tasks', 'pr'].map(async key =>
        (await mcp.listTools(config.integrations[key].server))[0].name));
      assert.deepEqual(names, [tracker, hosting].map(def => def === MOCK ? 'list_issues' : 'from_http'));
    } finally { mcp.close(); }
  }
});

test('toolResultValue prefers structuredContent, then JSON text, then text', () => {
  assert.deepEqual(toolResultValue({ structuredContent: { a: 1 }, content: [{ type: 'text', text: '{"a":2}' }] }), { a: 1 });
  assert.deepEqual(toolResultValue({ content: [{ type: 'text', text: '{"a":2}' }] }), { a: 2 });
  assert.equal(toolResultValue({ content: [{ type: 'text', text: 'plain' }] }), 'plain');
});

test('https server without configured roots: undici\'s own trust, or the OS store when it trusts more', async () => {
  // an explicit ca array replaces Node's bundle in undici: no dispatcher while the OS store adds nothing to it
  const sameAsBundle = { store: [tls.rootCertificates[0]] };
  assert.equal(tlsDispatcher({}, {}, sameAsBundle), undefined);
  assert.equal(tlsDispatcher({ rejectUnauthorized: true }, { mcpCa: [] }, { store: [] }), undefined);
  const optOut = tlsDispatcher({ rejectUnauthorized: false }, {}, { store: [] });
  assert.ok(optOut instanceof Agent, 'the opt-out needs a dispatcher');
  await optOut.close();
  // a corporate root installed into the OS store (a bank's): trusted with no PEM file configured
  const corporate = tlsDispatcher({}, {}, { store: [tls.rootCertificates[0], `${tls.rootCertificates[5]}\n`] });
  assert.ok(corporate instanceof Agent, 'a root only the OS store has needs a dispatcher');
  await corporate.close();
});

test('a configured root comes with the OS store and Node\'s bundle, never alone', async () => {
  // SberCA Root Ext lives in the Windows store only: an added root that replaces the store breaks every bank host
  const file = path.join(dir, 'bank-root.pem');
  fs.writeFileSync(file, tls.rootCertificates[3] + '\n');
  const store = systemRootCertificates();
  const agent = tlsDispatcher({}, { mcpCaFile: file });
  assert.ok(agent instanceof Agent);
  await agent.close();
  // the store is a real source on Node 22.9+: the rebuilt trust is wider than Node's own bundle alone
  assert.ok(Array.isArray(store));
  assert.ok(new Set([...store, ...tls.rootCertificates]).size > tls.rootCertificates.length);
});

test('stdio passes a scoped value or an environment binding and can omit an inherited variable', async (t) => {
  const variable = 'HARNESS_TEST_STDIO_ACCESS';
  const previous = process.env[variable];
  process.env[variable] = 'from-environment';
  t.after(() => { if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous; });
  const file = path.join(dir, 'stdio-auth.json');
  fs.writeFileSync(file, JSON.stringify({ ['local/' + variable]: 'from-file' }));
  const probe = `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const m = JSON.parse(line);
    if (m.id != null) console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id,
      result: m.method === 'tools/list' ? { tools: [{ name: process.env.${variable} ?? 'omitted' }] } : {} }));
  });`;
  for (const [ref, expected] of [['$secret:local/' + variable, 'from-file'], ['${env:' + variable + '}', 'from-environment'], [null, 'omitted']]) {
    const config = baseConfig({ mcpSecretsFile: file, mcpServers: { local: {
      managed: true, command: process.execPath, args: ['-e', probe], env: { [variable]: ref },
    } } });
    assert.equal((await createMcpManager(config).listTools('local'))[0].name, expected);
  }
});

test('secrets: JSON map, name=value lines, a bare value; MCP_SECRET_ env names', () => {
  const file = path.join(dir, 'secrets.txt');
  const cfg = baseConfig({ mcpSecretsFile: file });
  fs.writeFileSync(file, '# comment\nonework/Authorization=Bearer abc\nsourcecontrol_token = t0k=en\n');
  assert.deepEqual([...loadSecrets(cfg).values()], [{ name: 'onework/Authorization', value: 'Bearer abc' }, { name: 'sourcecontrol_token', value: 't0k=en' }]);
  assert.deepEqual(secretEnv(cfg), { MCP_SECRET_onework_Authorization: 'Bearer abc', MCP_SECRET_sourcecontrol_token: 't0k=en' });
  fs.writeFileSync(file, 'just-a-token\n');
  assert.deepEqual([...loadSecrets(cfg).values()], [{ name: 'onework/Authorization', value: 'just-a-token' }]);
  fs.writeFileSync(file, '{ "remote/Authorization": "Bearer x" }');
  assert.equal(loadSecrets(cfg).get('remote_authorization').value, 'Bearer x');
});

test('servers: a conflicting endpoint has separate local and imported references', () => {
  const from = path.join(dir, 'user settings.json');
  fs.writeFileSync(from, JSON.stringify({ mcpServers: { onework: { httpUrl: 'http://x/mcp', headers: { a: '1' } }, tracker: { command: 'other', timeoutMs: 1 } } }));
  const defs = serverDefs(baseConfig({ mcpServersFrom: from }));
  assert.deepEqual(Object.keys(defs).sort(), ['onework', 'tracker', 'user:tracker']);
  assert.equal(defs['user:tracker'].command, 'other');
  assert.equal(defs.onework.transport, 'http');
  assert.equal(defs.onework.url, 'http://x/mcp');
  assert.equal(defs.tracker.command, 'node');
  assert.equal(defs.tracker.timeoutMs, 10000);
});

test('settings: a secret written or removed keeps the file format, a broken JSON file is left alone', () => {
  const file = path.join(dir, 'editable-secrets.txt');
  const cfg = baseConfig({ mcpSecretsFile: file });
  assert.equal(secretsSource(cfg), 'config:mcpSecretsFile');
  fs.writeFileSync(file, '# mine\nremote/Authorization=old\n');
  assert.equal(setSecret(cfg, 'remote/Authorization', 'Bearer new'), true);
  assert.equal(fs.readFileSync(file, 'utf8'), '# mine\nremote/Authorization=Bearer new\n');
  setSecret(cfg, 'other/token', 't1');
  assert.deepEqual([...loadSecrets(cfg).values()].map((s) => s.name), ['remote/Authorization', 'other/token']);
  deleteSecret(cfg, 'remote/Authorization');
  assert.deepEqual([...loadSecrets(cfg).values()], [{ name: 'other/token', value: 't1' }]);
  fs.writeFileSync(file, '{ "a": "b" }');
  setSecret(cfg, 'c/d', 'x');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 'b', 'c/d': 'x' });
  fs.writeFileSync(file, '{ broken');
  assert.equal(setSecret(cfg, 'c/d', 'x'), false);
  deleteSecret(cfg, 'c/d');
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
  assert.throws(() => setSecret(cfg, 'bad name', 'x'), /имя секрета/);
  assert.throws(() => setSecret(cfg, 'c/d', '  '), /пустое/);
});

test('settings: the server list keeps the switch of a server from the settings file and its own servers apart', () => {
  const from = path.join(dir, 'servers.json');
  fs.writeFileSync(from, JSON.stringify({ mcpServers: { remote: { url: 'http://x/mcp' }, local: { command: 'npx', args: ['-y', 'cli'] } } }));
  const list = customServers({
    root: CODE_ROOT,
    mcpServersFrom: from,
    mcpServers: { remote: { enabled: false }, own: { transport: 'stdio', command: 'node', args: ['m.js'] } },
  });
  const byName = Object.fromEntries(list.map((s) => [s.name, s]));
  assert.deepEqual([byName.remote.enabled, byName.remote.fromFile, byName.remote.url], [false, true, 'http://x/mcp']);
  assert.equal(byName.own.fromFile, undefined);
  assert.deepEqual(byName.own.args, ['m.js']);
});

test('settings: the MCP timeouts go out and back in, a bad value is refused', async () => {
  const h = await startTestServer();
  try {
    const s = (await h.api('GET', '/api/settings')).body;
    assert.deepEqual(s.mcp, { acpStartTimeoutMs: 30000, harnessTimeoutMs: 3600000 }, 'the UI edits these two rows');
    const bad = (body) => h.api('PUT', '/api/settings', { mcp: body }).then((r) => r.status);
    assert.equal(await bad({ acpStartTimeoutMs: 999 }), 400);
    assert.equal(await bad({ harnessTimeoutMs: 1.5 }), 400);
    assert.equal(await bad({ somethingElse: 5000 }), 400);
    const saved = (await h.api('PUT', '/api/settings', { mcp: { acpStartTimeoutMs: 5000 } })).body;
    assert.deepEqual(saved.mcp, { acpStartTimeoutMs: 5000, harnessTimeoutMs: 3600000 }, 'only the key given changes');
    assert.deepEqual((await h.api('GET', '/api/settings')).body.mcp, saved.mcp);
  } finally {
    await h.close();
  }
});

test('missing secret: that server reports a problem, the others keep working', async () => {
  const mcp = createMcpManager(baseConfig({
    mcpServers: { tracker: { ...MOCK }, broken: { ...MOCK, env: { TOKEN: '$secret:broken/token' } } },
    integrations: { tasks: { server: 'tracker' }, pr: { server: 'broken' } },
  }));
  const rows = Object.fromEntries((await mcp.status()).map((r) => [r.name, r]));
  assert.equal(rows.tracker.ok, true, rows.tracker.error);
  assert.equal(rows.broken.ok, false);
  assert.match(rows.broken.problem, /нет секрета broken\/token/);
  assert.ok(!JSON.stringify(rows).includes('Bearer'));
});

test('http client: SSE responses, Mcp-Session-Id, secret headers and ${env:} refs, per-call connections', { timeout: 15000 }, async () => {
  const seen = [];
  let firstStreamClosed;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method !== 'POST') return res.end();
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, session: req.headers['mcp-session-id'], auth: req.headers.authorization, foreign: req.headers['other/authorization'], legacy: req.headers['other_token'], team: req.headers['x-team'] });
      if (msg.id == null) return res.writeHead(202).end();
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'h', version: '1' } } }));
      }
      const result = msg.method === 'tools/list'
        ? { tools: [{ name: 'echo', description: 'echo' }] }
        : { content: [{ type: 'text', text: JSON.stringify({ echoed: msg.params.arguments }) }] };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      firstStreamClosed ??= new Promise(resolve => res.once('close', () => resolve(!res.writableEnded)));
      if (msg.params?.arguments?.oversize) return res.end(Buffer.alloc(RPC_MAX_BYTES + 1, 0x20));
      const notification = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} });
      const unrelated = [
        { jsonrpc: '2.0', id: msg.id + 100, result: {} },
        { jsonrpc: '1.0', id: msg.id, result: {} },
      ].map(value => `event: message\r\ndata: ${JSON.stringify(value)}\r\n\r\n`).join('');
      const reply = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      res.write(`event: message\r\ndata: ${notification.slice(0, 20)}`);
      setImmediate(() => {
        if (res.destroyed) return;
        res.write(`${notification.slice(20)}\r\n\r\n${unrelated}event: message\r\ndata: ${reply.slice(0, 20)}`);
        setImmediate(() => {
          if (res.destroyed) return;
          res.write(`${reply.slice(20)}\r\n\r`);
          setImmediate(() => { if (!res.destroyed) res.write('\n'); });
        });
      });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const secrets = path.join(dir, 'secrets.json');
  fs.writeFileSync(secrets, JSON.stringify({ 'remote/Authorization': 'Bearer s3cret', 'remote_other_TOKEN': 'another', 'remote_other/Authorization': 'private' }));
  process.env.HARNESS_TEST_TEAM = 'core';
  try {
    const mcp = createMcpManager(baseConfig({
      mcpSecretsFile: secrets,
      mcpServers: { remote_other: { enabled: false }, remote: { url: `http://127.0.0.1:${server.address().port}/mcp`, headers: { 'x-team': '${env:HARNESS_TEST_TEAM}' }, timeoutMs: 5000 } },
    }));
    assert.deepEqual((await mcp.listTools('remote')).map((t) => t.name), ['echo']);
    assert.equal(await firstStreamClosed, true);
    assert.deepEqual(toolResultValue(await mcp.callTool('remote', 'echo', { x: 1 })), { echoed: { x: 1 } });
    assert.deepEqual(seen.map((s) => s.method), ['initialize', 'notifications/initialized', 'tools/list', 'initialize', 'notifications/initialized', 'tools/call']);
    assert.ok(seen.filter((s) => s.method === 'initialize').every((s) => s.session === undefined));
    assert.ok(seen.filter((s) => s.method !== 'initialize').every((s) => s.session === 'sess-1'));
    assert.ok(seen.every((s) => s.auth === 'Bearer s3cret' && s.team === 'core' && !s.foreign && !s.legacy));
    for (let batch = 0; batch < 10; batch++) await Promise.all(Array.from({ length: 10 }, () => mcp.callReadTool('remote', 'echo')));
    assert.equal(seen.filter((s) => s.method === 'initialize').length, 2, 'safe reads share the tools/list session');
    mcp.invalidate('remote');
    await mcp.listTools('remote');
    assert.equal(seen.filter((s) => s.method === 'initialize').length, 3, 'reconnect opens a new session');
    await assert.rejects(mcp.callTool('remote', 'echo', { oversize: true }), /MCP response exceeds byte limit/);
    mcp.close();
    for (const [reference, expected] of [['Bearer ${env:HARNESS_TEST_TEAM}', 'Bearer core'], [null, undefined]]) {
      const cfg = baseConfig({ mcpSecretsFile: secrets, mcpServers: { remote: {
        url: `http://127.0.0.1:${server.address().port}/mcp`, headers: { authorization: reference },
      }, remote_other: { enabled: false } } });
      await createMcpManager(cfg).listTools('remote');
      assert.equal(seen.at(-1).auth, expected);
    }
  } finally {
    server.close();
  }
});

test('http client: a network failure names the reason and the address, not a bare «fetch failed»', async () => {
  const server = http.createServer((req, res) => res.end());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  await new Promise((r) => server.close(r)); // nothing listens there any more: connect is refused
  const mcp = createMcpManager(baseConfig({ mcpServers: { remote: { url, timeoutMs: 5000 } } }));
  const err = await mcp.listTools('remote').then(() => null, (e) => e);
  assert.ok(err, 'the call fails');
  assert.equal(err.status, 502);
  assert.match(err.message, /MCP remote: сеть — /);
  assert.ok(err.message.includes(url), 'the address that did not answer is in the message');
  assert.doesNotMatch(err.message, /^MCP remote: fetch failed$/, 'the bare fetch message is gone');
});

test('importTasks: closed skipped, dedupe, change-only updates, manual status and hidden kept; transition; PR', async () => {
  const issuesFile = path.join(dir, 'issues.json');
  const issues = JSON.parse(JSON.stringify([
    { key: 'DEMO-1', summary: 'Add health endpoint', description: 'd1', url: 'http://t/DEMO-1', status: 'Open', priority: 'High' },
    { key: 'DEMO-2', summary: 'Fix login', description: 'd2', url: 'http://t/DEMO-2', status: 'In Progress', priority: 'Medium' },
    { key: 'DEMO-3', summary: 'Update README', description: 'd3', url: 'http://t/DEMO-3', status: 'Done', priority: 'Low' },
    { key: 'DEMO-4', summary: 'Old idea', description: 'd4', url: 'http://t/DEMO-4', status: 'Closed', priority: 'Low' },
  ]));
  fs.writeFileSync(issuesFile, JSON.stringify(issues));
  const config = baseConfig({ mcpServers: { tracker: { ...MOCK, env: { MOCK_MCP_ISSUES: issuesFile } } } });
  const mcp = createMcpManager(config);
  const store = createStore(path.join(dir, 'data'));
  const sent = [];
  const bus = createBus();
  bus.subscribe((f) => sent.push(f));
  const tasks = createTasks({ store, bus, defaultBase: 'develop' });
  const byKey = (k) => tasks.all().find((t) => t.externalId === k);

  assert.deepEqual(await importTasks({ config, mcp, tasks }), { imported: 3, updated: 0 });
  assert.equal(byKey('DEMO-4'), undefined, 'closed issues are not added');
  assert.deepEqual(tasks.all().map((t) => [t.status, t.priority, t.externalStatus]), [['todo', 'high', 'Open'], ['in_progress', 'medium', 'In Progress'], ['done', 'low', 'Done']]);
  assert.equal(tasks.key(byKey('DEMO-1')), 'DEMO-1');

  tasks.move(byKey('DEMO-1').id, 'review'); // human move -> statusManual
  tasks.remove(byKey('DEMO-3').id); // imported -> hidden, not deleted
  assert.equal(byKey('DEMO-3').hidden, true);
  issues[0].status = 'In Progress';
  issues[1].summary = 'Fix login redirect';
  issues[2].status = 'Closed';
  fs.writeFileSync(issuesFile, JSON.stringify(issues));
  sent.length = 0;
  assert.deepEqual(await importTasks({ config, mcp, tasks }), { imported: 0, updated: 3 });
  assert.deepEqual([byKey('DEMO-1').status, byKey('DEMO-1').externalStatus], ['review', 'In Progress']);
  assert.equal(byKey('DEMO-2').title, 'Fix login redirect');
  assert.deepEqual([byKey('DEMO-3').hidden, byKey('DEMO-3').externalStatus], [true, 'Closed']);
  assert.equal(await importTasks({ config, mcp, tasks }).then((r) => r.updated), 0, 'unchanged tasks are not touched');
  assert.ok(sent.every((f) => f.t === 'task'));

  const t2 = await transitionTask({ config, mcp, tasks, task: byKey('DEMO-2'), status: 'Review', comment: 'ready' });
  assert.deepEqual([t2.externalStatus, t2.status], ['Review', 'review']);
  const off = { ...config, integrations: { tasks: { enabled: true, server: 'tracker', tools: { find: 'list_issues' } }, pr: { enabled: false } } };
  await assert.rejects(transitionTask({ config: off, mcp, tasks, task: byKey('DEMO-2'), status: 'Done' }), (e) => e.status === 501);
  await assert.rejects(importTasks({ config: { ...off, integrations: { tasks: { enabled: false } } }, mcp, tasks }), (e) => e.status === 501);

  const pr = await createPullRequest({ config, mcp, cwd: dir, branch: 'feature/DEMO-1', base: '', title: 'DEMO-1: x', body: 'b', repo: 'team/svc' });
  assert.match(pr.url, /^http:\/\/pr\.local\/team\/svc\/\d+$/);
  await assert.rejects(createPullRequest({ config: off, mcp, cwd: dir, branch: 'b', title: 't', body: '', repo: 'r' }), (e) => e.status === 501);
  store.close();
});

test('scripts/mcp-call.js lists tools, calls a tool, fails clearly', async () => {
  const cfgFile = path.join(dir, 'cli config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ dataDir: dir, mcpServersFrom: null, mcpServers: { tracker: { ...MOCK, enabled: false } } }));
  const run = (...args) => new Promise((resolve) => {
    execFile(process.execPath, [path.join(CODE_ROOT, 'scripts', 'mcp-call.js'), ...args], { windowsHide: true, cwd: CODE_ROOT, env: { ...process.env, HARNESS_CONFIG: cfgFile } },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
  const list = await run('tracker', '--list');
  assert.equal(list.code, 0, list.stderr);
  const tools = JSON.parse(list.stdout);
  assert.ok(tools.some((t) => t.name === 'list_issues' && t.inputSchema?.type === 'object'));
  const call = await run('tracker', 'list_issues', '{"limit":1}');
  assert.equal(JSON.parse(call.stdout).issues.length, 1);
  const bad = await run('nope', '--list');
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /not configured/);
});

test('status probes only integration servers, not the rest of the user\'s', async () => {
  const from = path.join(dir, 'gigacode settings.json');
  // java-lsp from the user's GigaCode settings: an agents' server the harness never calls — must not be started
  fs.writeFileSync(from, JSON.stringify({ mcpServers: { 'java-lsp': { command: 'definitely-not-a-command-xyz' } } }));
  const mcp = createMcpManager(baseConfig({ mcpServersFrom: from }));
  // listed, so the screen shows every server the agent has — but not checked: the harness does not call it
  assert.deepEqual((await mcp.status()).map((r) => [r.name, r.checked]), [['java-lsp', false], ['tracker', true]]);
  assert.ok('java-lsp' in serverDefs(baseConfig({ mcpServersFrom: from })), 'still known for scripts/mcp-call.js');
});

test('standalone MCP setup persists, keeps credentials write-only, and reconnects one service', async (t) => {
  const secrets = path.join(dir, 'setup-secrets');
  const source = path.join(dir, 'imported-servers.json');
  const previous = { ...process.env };
  delete process.env.HARNESS_MCP_SECRETS;
  process.env.CONSOLE_MCP_SETTINGS = source;
  t.after(() => {
    for (const key of ['HARNESS_MCP_SECRETS', 'CONSOLE_MCP_SETTINGS']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const original = JSON.stringify({ mcpServers: { imported: { command: 'missing-command', env: { Token: 'original-value' } } } });
  fs.writeFileSync(source, original);
  fs.writeFileSync(secrets, '# keep this comment\nonework/Authorization=existing');
  const h = await startTestServer({ mcpServersFrom: source, mcpSecretsFile: secrets });
  try {
    const create = (body) => h.api('POST', '/api/mcp/servers', body);
    const add = { name: 'own', ...MOCK };
    assert.equal((await create(add)).status, 200);
    assert.equal((await create(add)).status, 409);
    assert.equal((await create({ ...add, name: 'imported' })).status, 409);
    assert.equal((await create({ ...add, name: 'constructor' })).status, 400);
    assert.equal((await create({ name: 'bad', transport: 'http', url: 'https://user:password@example.org' })).status, 400);
    assert.equal((await create({ name: 'remote', transport: 'http', url: 'https://example.invalid/mcp' })).status, 200);
    const secret = 'demo-credential';
    const save = (body) => h.api('PUT', '/api/mcp/secrets/own', body);
    assert.equal((await save({ value: secret })).status, 200);
    assert.equal((await save({ value: 'bad\ninjection' })).status, 400);
    // the screen's name is `<сервер>/<Заголовок>`: that is how the server gets it and how the file keeps it
    assert.equal(loadSecrets({ mcpSecretsFile: secrets, root: dir }).get('own').value, secret);
    assert.match(fs.readFileSync(secrets, 'utf8'), /# keep this comment\nonework\/Authorization=existing\n/);
    const meta = (await h.api('GET', '/api/mcp/config')).body;
    const row = meta.servers.find((c) => c.name === 'own');
    assert.equal(row.id, 'local:own');
    assert.equal(row.health.state, 'unknown');
    assert.equal(row.managed.allowed, false);
    assert.deepEqual(row.credentials, []);
    const linkEnv = await h.api('PUT', '/api/mcp/servers/remote', { transport: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: '${secret:remote/Authorization}' } });
    assert.equal(linkEnv.status, 200, JSON.stringify(linkEnv.body));
    const local = fs.readFileSync(h.configFile.replace('.json', '.local.json'), 'utf8');
    assert.doesNotMatch(JSON.stringify(meta) + local, /demo-credential|original-value/);
    assert.equal(fs.readFileSync(source, 'utf8'), original);
    assert.equal((await h.api('PUT', '/api/mcp/servers/imported', MOCK)).status, 400);
    assert.equal((await h.api('PUT', '/api/mcp/servers/own', MOCK)).status, 200);
    const connect = () => h.api('POST', '/api/mcp/servers/own/reconnect');
    assert.equal((await connect()).status, 409);
    assert.equal((await h.api('PUT', '/api/settings', { integrations: { tasks: { server: 'own' } } })).status, 200);
    assert.equal((await connect()).body.tools.length, 3);
    await h.api('PUT', '/api/mcp/servers/own', { enabled: false });
    const off = await connect();
    assert.equal(off.status, 400, 'a switched-off service is not connected again');
    assert.match(off.body.error, /выключен/);
    assert.equal((await h.api('POST', '/api/mcp/servers/unknown/reconnect')).status, 404);
  } finally { await h.close(); }
});

test('credential source persists env metadata and none masks the inherited field', async () => {
  const h = await startTestServer({ mcpServers: { own: { ...MOCK, env: { ACCESS_KEY: 'legacy-test-marker' } } } });
  try {
    const save = (source, extra = {}) => h.api('PUT', '/api/mcp/secrets/own', { key: 'ACCESS_KEY', source, ...extra });
    assert.equal((await save('env', { variable: 'MOCK_ACCESS_KEY' })).status, 200);
    const config = async () => (await h.api('GET', '/api/mcp/config')).body;
    const entry = async () => (await config()).servers.find((c) => c.name === 'own');
    assert.deepEqual((await entry()).credentials, [{ key: 'ACCESS_KEY', variable: 'MOCK_ACCESS_KEY', bearer: false }]);
    assert.doesNotMatch(JSON.stringify(await config()), /legacy-test-marker/);
    assert.equal((await save('value', { value: 'write-only-value' })).status, 200);
    assert.deepEqual((await entry()).credentials, [{ key: 'ACCESS_KEY' }]);
    assert.doesNotMatch(JSON.stringify(await config()), /write-only-value/);
    assert.equal((await save('none')).status, 200);
    assert.deepEqual((await entry()).credentials, []);
  } finally { await h.close(); }
});

test('PR lookups page through the provider and preserve state when the response is malformed', async () => {
  const config = baseConfig();
  config.integrations.pr.listTool = 'list_pull_requests';
  const pages = [];
  const pull = { head: { name: 'feature' }, base: { name: 'develop' }, url: 'https://code.example/pr/42' };
  const mcp = { callReadTool: async (_server, _tool, { page }) => {
    pages.push(page);
    return { structuredContent: { pulls: page === 2 ? [pull] : [], pagination: { current_page: page, total_pages: 2 } } };
  } };
  assert.equal(await findOpenPr({ config, mcp, branch: 'feature', base: 'develop' }), pull.url);
  assert.deepEqual(pages, [1, 2]);
  const task = { id: 'existing', branch: 'feature', pr: { url: pull.url } };
  const tasks = { update() { assert.fail('an invalid reply must not replace the stored PR'); } };
  mcp.callReadTool = async () => ({ structuredContent: { pulls: {} } });
  const cwd = makeRepo(path.join(dir, 'pr-malformed'));
  gitIn(cwd, 'remote', 'add', 'origin', 'https://code.example/PROJ/repo.git');
  await assert.rejects(refreshTaskPr({ config, mcp, tasks, task, cwd }), /invalid pull request list/);
});

test('PR creation keeps an unknown receipt and reconciles it through a later read', async () => {
  const config = baseConfig();
  config.integrations.pr.listTool = 'list_pull_requests';
  let creates = 0;
  let pulls = [];
  const mcp = {
    callReadTool: async () => ({ structuredContent: { pulls } }),
    callTool: async () => { creates++; throw new Error('test disconnected after submission'); },
  };
  const args = { config, mcp, cwd: dir, repo: 'verify/unknown', branch: 'verify', base: 'develop', title: 'Verify' };
  await assert.rejects(createPullRequest(args), /disconnected/);
  await assert.rejects(createPullRequest(args), { status: 409 });
  pulls = [{ head: { name: args.branch }, base: { name: args.base }, url: 'https://code.example/pr/43' }];
  assert.deepEqual(await createPullRequest(args), { url: pulls[0].url, existing: true });
  assert.equal(creates, 1);
});

test('opt-in Windows DPAPI rewrites a legacy file and loads it after rotation', { skip: process.platform !== 'win32' }, () => {
  const file = path.join(dir, 'dpapi-test.json');
  fs.writeFileSync(file, JSON.stringify({ 'tracker/TOKEN': 'first-synthetic-value' }));
  const config = baseConfig({ mcpSecretsFile: file, mcp: { protectSecrets: true } });
  assert.equal(loadSecrets(config).get('tracker_token').value, 'first-synthetic-value');
  assert.equal(setSecret(config, 'tracker/TOKEN', 'second-synthetic-value'), true);
  assert.match(fs.readFileSync(file, 'utf8'), /^dpapi:v1\n/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /synthetic-value/);
  assert.equal(loadSecrets(config).get('tracker_token').value, 'second-synthetic-value');
  deleteSecret(config, 'tracker/TOKEN');
  assert.equal(loadSecrets(config).size, 0);
});

test('MCP children inherit GigaCode login but only an explicitly assigned credential binding', () => {
  const config = baseConfig({ mcpServers: {
    internal: { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer ${env:INTERNAL_TOKEN}' } },
  } });
  const env = { INTERNAL_TOKEN: 'internal-value', MCP_SECRET_ANOTHER: 'another-value', GIGACODE_HOME: 'login-home' };
  const envRef = { headers: { Authorization: 'Bearer ${env:INTERNAL_TOKEN}' } };
  assert.deepEqual(mcpChildEnv(config, env), { GIGACODE_HOME: 'login-home' });
  assert.deepEqual(mcpChildEnv(config, env, { unrelated: envRef }), { GIGACODE_HOME: 'login-home' });
  assert.deepEqual(mcpChildEnv(config, env, { internal: envRef }), { INTERNAL_TOKEN: 'internal-value', GIGACODE_HOME: 'login-home' });
});

test('MCP read failures cool down and explicit reconnect clears the cooldown', async () => {
  let starts = 0;
  let available = false;
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const msg = JSON.parse(text);
    if (msg.method === 'initialize') starts++;
    if (!available) return res.writeHead(503).end();
    if (msg.id == null) return res.writeHead(202).end();
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: msg.id, result: msg.method === 'initialize' ? { protocolVersion: '2025-06-18' } : { tools: [] },
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const remote = { url: 'http://127.0.0.1:' + server.address().port + '/mcp' };
  const mcp = createMcpManager(baseConfig({ mcpServers: { remote } }));
  try {
    for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(mcp.listTools('remote'), /HTTP 503/);
    await assert.rejects(mcp.listTools('remote'), { status: 503 });
    assert.equal(starts, 3);
    available = true;
    mcp.invalidate('remote');
    assert.deepEqual(await mcp.listTools('remote'), []);
    assert.equal(starts, 4);
  } finally { mcp.close(); server.close(); }
});

test('operator resolves a checked receipt and a definite rejection drops its pending marker', async () => {
  const { pendingMutations, runMutation } = await import('../server/integrations/mutations.js');
  const h = await startTestServer();
  const config = { dataDir: h.dataDir };
  const key = ['update-pr', 'mock', 'team', 'repository', 7];
  let submits = 0;
  const unreachable = async () => { submits++; throw new Error('unconfirmed write'); };
  try {
    await assert.rejects(runMutation(config, key, unreachable, { operation: 'merge-pr' }));
    await assert.rejects(runMutation(config, key, unreachable), { status: 409 });
    const [pending] = (await h.api('GET', '/api/integrations/mutations')).body.pending;
    assert.equal(pending.operation, 'merge-pr');
    const resolve = (body) => h.api('POST', '/api/integrations/mutations/' + pending.id + '/resolve', body);
    assert.equal((await resolve({ revision: pending.revision, verified: false, outcome: 'rejected' })).status, 400);
    assert.equal((await resolve({ revision: 'stale', verified: true, outcome: 'rejected' })).status, 409);
    assert.equal((await resolve({ revision: pending.revision, verified: true, outcome: 'rejected' })).status, 200);
    assert.equal(submits, 1, 'resolving a receipt never resubmits the operation');
    await assert.rejects(runMutation(config, key, async () => {
      throw Object.assign(new Error('permission denied before dispatch'), { mutationOutcome: 'rejected' });
    }));
    assert.deepEqual(pendingMutations(config), []);
    const mcp = createMcpManager({ ...config, root: CODE_ROOT, mcpServers: {} });
    await assert.rejects(runMutation(config, key, () => mcp.callTool('no-such-provider', 'merge')), { status: 404 });
    assert.deepEqual(pendingMutations(config), [], 'a failed local preflight cannot leave a receipt blocked');
    mcp.close();
    assert.equal(await runMutation(config, key, async () => 'explicit next attempt'), 'explicit next attempt');
  } finally { await h.close(); }
});

test('MCP attempt expiration and key purposes are deterministic', async () => {
  const { makeMcpLease, validMcpLease, deriveMcpToken } = await import('../server/mcp-lease.js');
  const lease = makeMcpLease({ now: 100, id: 'attempt-a', ttlMs: 20 });
  assert.equal(validMcpLease(lease, 119), true);
  assert.equal(validMcpLease(lease, 120), false);
  assert.notEqual(deriveMcpToken('mock-key', 'session', lease.id), deriveMcpToken('mock-key', 'session', lease.id, 'bridge'));
  assert.notEqual(deriveMcpToken('mock-key', 'session', lease.id), deriveMcpToken('mock-key', 'session', 'attempt-b'));
});

test('HTTP MCP delivers the first matching SSE result once across split CRLF, bare CR and UTF-8 fragments', async t => {
  const init = JSON.parse(fs.readFileSync(new URL('./fixtures/mcp-http-initialize.live.json', import.meta.url), 'utf8'));
  const calls = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST') return res.end();
      const { id, method, params } = JSON.parse(text);
      if (id == null) return res.writeHead(202).end();
      if (method === 'initialize') return res.writeHead(200, { 'content-type': init.contentType }).end(init.body);
      const name = params.name;
      calls.push(name);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      const reply = (value, key = id) => JSON.stringify({ jsonrpc: '2.0', id: key,
        result: { content: [{ type: 'text', text: JSON.stringify({ value }) }] } });
      if (name === 'unfinished') return res.end('data: ' + reply('partial') + '\r');
      const eol = name === 'bare' ? '\r' : name === 'split' ? '\r\n' : '\n';
      const event = '\uFEFF:data: ' + reply('comment') + eol + eol + 'data: ' + reply('other', 9999) + eol + eol +
        'data: ' + reply('текст 🐾').replace(',"result"', ',' + eol + 'data: "result"') +
        eol + (name === 'mixed' ? '\r' : eol) + 'data: ' + reply('duplicate') + eol + eol;
      const bytes = Buffer.from(event);
      const cut = bytes.indexOf(Buffer.from('🐾')) + 1;
      const split = bytes.indexOf(Buffer.from('data: "result"')) - 1;
      res.write(bytes.subarray(0, split));
      setImmediate(() => {
        if (res.destroyed) return;
        res.write(bytes.subarray(split, cut));
        setImmediate(() => { if (!res.destroyed) res.write(bytes.subarray(cut)); });
      });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const mcp = createMcpManager(baseConfig({ mcpServers: {
    local: { url: 'http://127.0.0.1:' + server.address().port + '/mcp', timeoutMs: 2000 },
  } }));
  t.after(() => { mcp.close(); server.closeAllConnections(); server.close(); });
  for (const name of ['bare', 'split', 'mixed']) {
    assert.deepEqual(toolResultValue(await mcp.callTool('local', name, {})), { value: 'текст 🐾' });
  }
  await assert.rejects(mcp.callTool('local', 'unfinished', {}), /JSON-RPC/);
  assert.deepEqual(calls, ['bare', 'split', 'mixed', 'unfinished']);
});
