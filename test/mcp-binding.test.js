import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { agentMcpServersFor, canReadThroughMcp, cliReadsMcpFile, launchers, managedMcpDeny, runMcpNames } from '../server/launchers.js';
import { loadConfig } from '../server/config.js';
import { mcpChildEnv, serverDefs } from '../server/mcp-client.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

function local(t) {
  const root = tmpDir('mcp-binding-');
  t.after(() => rmrf(root));
  return root;
}

const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const httpDef = (url, headers) => ({ transport: 'http', url, ...(headers ? { headers } : {}) });

for (const transport of ['headless', 'acp']) {
  test(transport + ': spawned GigaCode reads the run MCP restrictions with a custom settingsEnv', async (t) => {
    const root = tmpDir('mcp-native-launch-');
    let h;
    t.after(async () => { await h?.close(); rmrf(root); });
    const cwd = makeRepo(path.join(root, 'project'));
    const userSettingsPath = path.join(root, 'user.json');
    const command = path.join(root, 'gigacode.cmd');
    const cliEntry = path.join(root, 'capture.mjs');
    const receipt = path.join(root, 'receipt.json');
    const native = httpDef('http://127.0.0.1:1/mcp');
    write(userSettingsPath, { mcpServers: { userNative: native } });
    fs.mkdirSync(path.join(cwd, '.gigacode'));
    write(path.join(cwd, '.gigacode', 'settings.json'), { mcpServers: { projectNative: native } });
    fs.writeFileSync(command, '@echo off\r\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\r\n');
    const peer = transport === 'acp' ? 'mock-acp-agent.js' : 'mock-agent.js';
    fs.writeFileSync(cliEntry, [
      'import fs from "node:fs";',
      'const { GIGACODE_SYSTEM_SETTINGS_PATH: file, FIXTURE_SETTINGS_PATH: alias } = process.env;',
      'const settings = file ? JSON.parse(fs.readFileSync(file, "utf8")) : {};',
      'fs.writeFileSync(' + JSON.stringify(receipt) + ', JSON.stringify({ file, alias, argv: process.argv.slice(2),',
      '  names: Object.keys(settings.mcpServers ?? {}), excluded: settings.mcp?.excluded }));',
      'await import(' + JSON.stringify(new URL('../scripts/' + peer, import.meta.url).href) + ');',
    ].join('\n'));
    h = await startTestServer({
      agents: { fixture: { launcher: 'gigacode', transport, command, node: process.execPath, cliEntry, userSettingsPath,
        modelsDiscovery: null, settingsEnv: 'FIXTURE_SETTINGS_PATH', approvalModes: ['default', 'plan'],
        env: { GIGACODE_SYSTEM_SETTINGS_PATH: userSettingsPath },
        settings: { mcpServers: { profileNative: native } } } },
      mcpServersFrom: userSettingsPath,
      workspaces: { repos: [cwd] },
    });
    const opened = await h.api('POST', '/api/sessions', {
      kind: 'chat', agent: 'fixture', cwd, approvalMode: 'plan', prompt: 'Check the settings loaded at launch',
    });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const { file, alias, argv, names, excluded } = JSON.parse(await waitFor(() => fs.existsSync(receipt) && fs.readFileSync(receipt, 'utf8')));
    assert.ok(argv.includes(transport === 'acp' ? '--experimental-acp' : '-p'));
    assert.equal(file, path.join(h.dataDir, 'runs', opened.body.id, 'settings.json'));
    assert.equal(alias, file);
    assert.deepEqual(names, ['harness']);
    for (const name of ['profileNative', 'projectNative', 'userNative']) {
      assert.ok(excluded.includes(name), name);
    }
  });

  test(transport + ': runtime inherits OneWork and project SourceControl with app features off', (t) => {
    const root = local(t);
    const userSettingsPath = path.join(root, 'user.json');
    const cwd = path.join(root, 'project');
    fs.mkdirSync(path.join(cwd, '.gigacode'), { recursive: true });
    write(userSettingsPath, { mcpServers: { onework: httpDef('http://127.0.0.1:9991/mcp'), old: {} }, mcp: { excluded: ['old'] } });
    write(path.join(cwd, '.gigacode', 'settings.json'), { mcpServers: { sourcecontrol: httpDef('http://127.0.0.1:9992/mcp'), blocked: {} }, excludeMCPServers: ['blocked'] });
    const settingsPath = path.join(root, 'run.json');
    const agentCfg = { launcher: 'gigacode', userSettingsPath, transport, mcpExclude: ['extra'] };
    const session = { kind: 'chat', role: 'solo', cwd };
    const config = { root, mcpServersFrom: userSettingsPath, agents: { fixture: agentCfg },
      mcpServers: { sourcecontrol: httpDef('http://127.0.0.1:9993/mcp'), blocked: httpDef('http://127.0.0.1:9994/mcp') },
      integrations: { tasks: { server: 'onework', enabled: false }, pr: { server: 'sourcecontrol', enabled: false } } };
    const ctx = { agentCfg, session, settingsPath, harnessMcp: {}, managedMcpDeny: managedMcpDeny(config),
      agentMcpServers: agentMcpServersFor(config, { agentCfg, cwd, session, cliReadsFile: cliReadsMcpFile(config, agentCfg) }) };
    launchers.gigacode.prepare(ctx);
    const serialized = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(Object.keys(serialized.mcpServers), ['harness']);
    assert.deepEqual(runMcpNames({ settingsPath, cwd, userSettingsPath }).sort(), ['harness', 'onework', 'sourcecontrol']);
    assert.equal(typeof launchers.gigacode.mcpRevision(ctx), 'string');
    const reviewer = { ...session, agent: 'fixture', role: 'reviewer', readOnly: true };
    assert.equal(canReadThroughMcp(config, reviewer, 'blocked'), false);
    assert.equal(canReadThroughMcp(config, { ...reviewer, cwd: root }, 'blocked'), true);
  });
}

test('a compatible endpoint has one reference; mismatched endpoint or auth has two', (t) => {
  const root = local(t);
  const localDef = httpDef('http://localhost:9000/mcp', { Authorization: 'test-local' });
  const config = { root, mcpServers: { onework: localDef } };
  assert.deepEqual(Object.keys(serverDefs(config, { onework: httpDef(localDef.url, { authorization: 'test-local' }) })), ['onework']);
  for (const other of [httpDef('http://localhost:9001/mcp'), httpDef(localDef.url, { Authorization: 'test-user' })]) {
    const defs = serverDefs(config, { onework: other });
    assert.equal(defs.onework.url, localDef.url);
    assert.deepEqual(defs.onework.headers, localDef.headers);
    assert.equal(defs['user:onework'].url, other.url);
    assert.deepEqual(defs['user:onework'].headers, other.headers);
    assert.equal(defs['user:onework'].agentName, 'onework');
  }
});

test('direct access is independent of backend switches and role assignment', (t) => {
  const config = { root: local(t), mcpServers: { code: { ...httpDef('http://localhost:9200/mcp'), backendEnabled: false } } };
  const names = () => Object.keys(agentMcpServersFor(config));
  assert.deepEqual(names(), ['code']);
  config.integrations = { tasks: { server: 'code', enabled: false }, pr: { server: 'code', enabled: false } };
  assert.deepEqual(names(), ['code']);
  assert.equal(serverDefs(config).code.enabled, false);
  config.mcpServers.code.backendEnabled = true;
  config.mcpServers.code.agentEnabled = false;
  assert.deepEqual(names(), []);
  assert.equal(serverDefs(config).code.enabled, true);
});

test('backend headers, env and stored credential bindings never become implicit agent credentials', (t) => {
  const root = local(t);
  const config = { root, mcpServers: {
    secret: httpDef('http://localhost:9200/secret', { Authorization: '\${env:HOST_RAW}' }),
    public: httpDef('http://localhost:9200/public'),
    shell: { command: 'node', env: { KEY: 'private-test-marker' } },
  }, mcpCredentialFields: { public: { Authorization: '\${env:HOST_BOUND}' } } };
  assert.deepEqual(JSON.parse(JSON.stringify(agentMcpServersFor(config))), { public: { name: 'public', url: config.mcpServers.public.url } });
  assert.deepEqual(mcpChildEnv(config, { HOST_RAW: 'raw', HOST_BOUND: 'bound', NATIVE: 'native', MCP_SECRET_foo: 'private' }), { NATIVE: 'native' });
  config.agentMcpServers = { secret: httpDef('http://localhost:9200/agent', { Authorization: '\${env:AGENT_ONLY}' }) };
  assert.equal(agentMcpServersFor(config).secret.headers.Authorization, '\${env:AGENT_ONLY}');
  assert.deepEqual(mcpChildEnv(config, { HOST_RAW: 'raw', HOST_BOUND: 'bound', AGENT_ONLY: 'native' }, agentMcpServersFor(config)), { AGENT_ONLY: 'native' });
});

test('explicit legacy agent/backend flags and exclusions survive repeated config loads', (t) => {
  const root = local(t);
  const configFile = path.join(root, 'config.json');
  write(configFile, { mcpDisabled: ['harness', 'old'], mcpServers: {
    one: { ...httpDef('http://localhost:9200/one'), backendEnabled: false, agentEnabled: true },
    two: { ...httpDef('http://localhost:9200/two'), backendEnabled: true, agentEnabled: false },
    old: { ...httpDef('http://localhost:9200/old') },
  }, integrations: { tasks: { server: 'one' }, pr: { server: 'two' } } });
  const before = fs.readFileSync(configFile, 'utf8');
  for (let i = 0; i < 2; i++) {
    const config = loadConfig({ root, configFile });
    assert.deepEqual(Object.keys(agentMcpServersFor(config)), ['one']);
    assert.deepEqual(managedMcpDeny(config).sort(), ['old', 'two']);
    assert.equal(serverDefs(config).two.enabled, true);
    assert.equal(serverDefs(config).one.enabled, false);
  }
  assert.equal(fs.readFileSync(configFile, 'utf8'), before);
});

test('a reviewer and an independent researcher receive only the managed Harness channel', (t) => {
  const root = local(t);
  const userSettingsPath = path.join(root, 'user.json');
  write(userSettingsPath, { mcpServers: { onework: httpDef('http://localhost:9200/tasks') } });
  const agentCfg = { launcher: 'gigacode', userSettingsPath };
  const config = { root, mcpServersFrom: userSettingsPath, mcpServers: { code: httpDef('http://localhost:9200/pr') } };
  const settingsPath = path.join(root, 'run.json');
  for (const role of [{ role: 'reviewer', readOnly: true }, { role: 'solo', investigationOnly: true }]) {
    const session = { ...role, cwd: root };
    launchers.gigacode.prepare({ agentCfg, session, settingsPath, harnessMcp: {},
      agentMcpServers: agentMcpServersFor(config, { agentCfg, session, cwd: root }) });
    assert.deepEqual(runMcpNames({ settingsPath, userSettingsPath, cwd: root }), ['harness']);
  }
});

test('selectors persist existing refs, board and PR reads immediately use the selected endpoints', async (t) => {
  const root = local(t);
  const repo = makeRepo(path.join(root, 'demo'));
  gitIn(repo, 'remote', 'add', 'origin', 'ssh://git@code.example:7998/PROJ/demo.git');
  const calls = [];
  const mock = http.createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(204).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const message = JSON.parse(raw);
    if (message.id == null) return res.writeHead(202).end();
    const tools = ['list_issues', 'get_issue', 'git_list_pull_requests', 'git_create_pull_request'];
    const index = req.url === '/right' ? 22 : req.url === '/provider' ? 33 : 11;
    const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18' }
      : message.method === 'tools/list' ? { tools: tools.map((name) => ({ name })) }
        : (() => {
          calls.push([req.url, message.params.name, req.headers.authorization]);
          if (message.params.name === 'list_issues') return { structuredContent: { issues: [{ key: 'PROJ-' + index, summary: 'Task ' + index, status: 'todo' }] } };
          if (message.params.name === 'git_list_pull_requests') return { structuredContent: { pulls: [{
            index, title: 'PR ' + index, state: 'open', head: { name: 'feature/demo' }, base: { name: 'develop' },
            html_url: 'https://code.example/sc/PROJ/demo/pulls/' + index,
          }] } };
          assert.fail('Unexpected tool call: ' + message.params.name);
        })();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const url = 'http://127.0.0.1:' + mock.address().port;
  const secrets = path.join(root, 'test-secrets.json');
  write(secrets, { 'right/Authorization': 'app-only-test-value' });
  const from = path.join(root, 'user-mcp.json');
  write(from, { mcpServers: { left: httpDef(url + '/provider') } });
  const h = await startTestServer({
    mcpSecretsFile: secrets, mcpServersFrom: from,
    mcpServers: { left: httpDef(url + '/left'), right: httpDef(url + '/right') },
    integrations: { tasks: { server: 'left', enabled: true, format: 'json', itemsPath: 'issues', tools: { find: 'list_issues', get: 'get_issue' } },
      pr: { server: 'left', enabled: true } },
  });
  t.after(() => h.close());
  assert.equal((await h.api('POST', '/api/workspaces', { path: repo })).status, 200);
  const prs = async () => (await h.api('GET', '/api/prs?scope=all')).body.items.map((row) => row.index);
  assert.deepEqual(await prs(), [11]);
  assert.equal((await h.api('PUT', '/api/settings', { integrations: { tasks: { server: 'absent' } } })).status, 400);
  const select = { integrations: { tasks: { server: 'right' }, pr: { server: 'right' } } };
  for (let i = 0; i < 2; i++) assert.equal((await h.api('PUT', '/api/settings', select)).status, 200);
  assert.deepEqual(agentMcpServersFor(h.srv.config).right, { name: 'right', url: url + '/right' });
  assert.equal((await h.api('PUT', '/api/mcp/servers/right', { agentEnabled: false })).status, 200);
  assert.deepEqual(await prs(), [22], 'selector invalidates earlier PR reads');
  const disabled = (await h.api('GET', '/api/mcp/config')).body.servers.find((entry) => entry.name === 'right');
  assert.equal(disabled.agentEditable, true);
  assert.equal(disabled.agentEnabled, false);
  assert.equal((await h.api('PUT', '/api/mcp/servers/right', { agentEnabled: true })).status, 200);
  assert.ok(agentMcpServersFor(h.srv.config).right);
  assert.equal((await h.api('POST', '/api/tasks/sync')).status, 200);
  assert.ok((await h.api('GET', '/api/state')).body.tasks.some((task) => task.externalId === 'PROJ-22'));
  assert.ok(calls.some(([endpoint, name, auth]) => endpoint === '/right' && name === 'list_issues' && auth === 'app-only-test-value'));
  assert.ok(calls.some(([endpoint, name]) => endpoint === '/right' && name === 'git_list_pull_requests'));
  const alias = { integrations: { tasks: { server: 'user:left' }, pr: { server: 'user:left' } } };
  assert.equal((await h.api('PUT', '/api/settings', alias)).status, 200);
  assert.deepEqual(await prs(), [33]);
  assert.equal((await h.api('POST', '/api/tasks/sync')).status, 200);
  assert.ok(calls.some(([endpoint, name, auth]) => endpoint === '/provider' && name === 'list_issues' && auth === undefined));
  assert.equal((await h.api('PUT', '/api/mcp/secrets/user%3Aleft', { key: 'Authorization', value: 'alias-only-test' })).status, 200);
  assert.match(fs.readFileSync(secrets, 'utf8'), /user\/left\/Authorization/);
  assert.equal((await h.api('POST', '/api/tasks/sync')).status, 200);
  assert.ok(calls.some(([endpoint, name, auth]) => endpoint === '/provider' && name === 'list_issues' && auth === 'alias-only-test'));
  assert.ok(!JSON.stringify(agentMcpServersFor(h.srv.config)).includes('app-only-test-value'));
});
