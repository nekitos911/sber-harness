import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { secretsFile } from '../server/mcp-client.js';
import path from 'node:path';
import { test } from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { startServer } from '../server/index.js';
import { agentMcpServersFor, runMcpNames, sessionSettings } from '../server/launchers.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { readBoundSource } from '../server/integrations/bound-source.js';
import { documentObservation } from '../server/document-observation.js';
import { rmrf, tmpDir, waitFor } from './helpers.js';

const ticket = 'https://tracker.example.invalid/issue/DEMO-41';
const doc = 'https://docs.example.invalid/specs/current';
const alternateDoc = 'https://docs.example.invalid/specs/alternate';
const standaloneDoc = 'https://docs.example.invalid/specs/standalone';
const denied = 'https://denied.example.invalid/specs/current';
const disabled = 'https://disabled.example.invalid/specs/current';
const failed = 'https://failed.example.invalid/specs/current';
const ignored = 'https://docs.example.invalid/specs/ignored';
const pull = 'https://git.example.invalid/DEMO/widget/pulls/42';
const sourceSnapshot = {
  key: 'DEMO-41', ref: ticket, status: 'read', digest: 'fixture-snapshot-1', readAt: Date.now(),
  referenceLinks: [doc, alternateDoc, denied, disabled, failed].map(url => ({ url, status: 'potential' }))
    .concat({ url: ignored, status: 'not-applicable' }),
};

async function setup(t, { coordinatorReadOnly = false } = {}) {
  const root = tmpDir();
  const data = path.join(root, 'data');
  const configFile = path.join(root, 'config.json');
  const log = path.join(root, 'mcp.ndjson');
  const stateFile = path.join(root, 'remote-state.json');
  fs.mkdirSync(data);
  const put = (name, value) => fs.writeFileSync(path.join(root, name + '.json'), JSON.stringify(value));
  put('onework.sbertrack_getIssue', { content: [{ type: 'text', text: '# DEMO-41 — Fixture task\n\n- **Status**: open\n\nRequirements for widget.' }] });
  put('sourcecontrol.git_list_pull_requests', { pulls: [{ index: 42, html_url: pull, state: 'open', title: 'Review widget', body: 'Read this PR.' }] });
  put('reader.docs_fetch_exact', { address: doc, status: 'read', body: '# Widget specification\nKeep identifiers stable.\nAuthorization: Bearer synthetic-reader-secret' });
  put('reader.write_document', { ok: true });
  put('reader.verify_gate', { outcome: { passed: false }, setup: 'private verifier details' });
  put('reader.http_success_only', { ok: true });
  put('reader.http_denied', { httpStatus: 403, outcome: { passed: true } });
  put('blocked.read_document', { address: denied, status: 'read', body: '# Private content' });
  put('disabled.read_document', { address: disabled, status: 'read', body: '# Disabled content' });
  put('failure.read_document', { address: failed, status: 'read', httpStatus: 403, body: '# Access Denied' });
  const provider = (name, extra = {}) => ({ command: process.execPath,
    args: [path.join(CODE_ROOT, 'scripts', 'mock-mcp.js'), '--fixtures', root, '--server', name, '--state', stateFile],
    env: { MOCK_MCP_LOG: log }, ...extra });
  const readers = [['reader', doc], ['blocked', denied], ['disabled', disabled], ['failure', failed]]
    .map(([server, url]) => ({ enabled: true, server, urlPrefix: new URL('/specs/', url).href,
      ...(server === 'reader' ? { tool: 'docs_fetch_exact', urlArg: 'pageUrl' } : {}) }));
  put('user-settings', { mcpServers: { reader: provider('reader', { agentEnabled: false }) } });
  put('config', {
    defaultAgent: 'fixture', history: { adopt: false }, agents: { fixture: { launcher: 'mock', approvalMode: 'default' } },
    mcpServersFrom: path.join(root, 'user-settings.json'),
    integrations: { tasks: { enabled: true, scopedRead: true, server: 'onework', format: 'onework-markdown',
      urlTemplate: 'https://tracker.example.invalid/issue/{key}', tools: { get: 'sbertrack_getIssue' } },
    pr: { enabled: true, scopedRead: true, server: 'sourcecontrol', getTool: 'git_get_pull_request' }, documentReaders: readers },
    orchestration: { mcpRoleExclude: { coordinator: ['reader'], worker: ['blocked'], reviewer: ['blocked'] } },
    mcpServers: { onework: provider('onework', { agentEnabled: false }), sourcecontrol: provider('sourcecontrol', { agentEnabled: false }),
      blocked: provider('blocked'), disabled: provider('disabled', { backendEnabled: false }),
      failure: provider('failure') },
  });
  const row = { kind: 'chat', agent: 'fixture', launcherId: 'mock', cwd: root, workspaceId: 'w_fixture', status: 'idle', taskId: 't_fixture', queue: [],
    createdAt: Date.now(), lastActivityAt: Date.now() };
  const coordinator = { ...row, id: 's_coordinator', role: 'coordinator', readOnly: coordinatorReadOnly, workflow: { harness: true, intent: 'implement-description' } };
  const analyst = { ...row, id: 's_analyst', role: 'worker', readOnly: true, taskId: null, parentId: coordinator.id };
  const legacyDocument = { url: doc, status: 'not-applicable', reason: 'Ссылка не обозначена как обязательная СА или SDD' };
  const draft = { ...row, id: 's_draft', role: 'solo', readOnly: true, taskId: null,
    workflow: { intent: 'draft-sdd', documentAction: 'analyse', taskSnapshot: {
      ...sourceSnapshot, referenceLinks: [legacyDocument, ...sourceSnapshot.referenceLinks.filter(ref => ref.url !== doc)],
    } } };
  const verifier = { ...row, id: 's_verifier', role: 'reviewer', readOnly: true, taskId: null };
  const researcher = { ...row, id: 's_researcher', role: 'solo', taskId: null, investigationOnly: true };
  const writer = { ...row, id: 's_writer', role: 'worker', readOnly: false };
  fs.writeFileSync(path.join(data, 'db.json'), JSON.stringify({
    workspaces: [{ id: 'w_fixture', name: 'fixture', path: root, kind: 'folder' }],
    tasks: [{ id: row.taskId, title: 'Fixture task', externalId: sourceSnapshot.key, externalUrl: ticket, source: 'onework', status: 'todo',
      ports: [], log: [], targets: ['main'], deps: [], createdAt: Date.now(), pr: { index: 42, url: pull }, sourceSnapshot }],
    sessions: [coordinator, analyst, draft, verifier, researcher, writer].map(session => ({ ...session,
      settingsPath: path.join(data, 'runs', session.id, 'settings.json') })),
  }));
  let srv = await startServer({ port: 0, configFile, dataDir: data });
  const api = async (method, endpoint, body, sid, token = srv.token) => {
    const response = await fetch(srv.url + endpoint, { method, signal: AbortSignal.timeout(10000), headers: {
      'x-harness-token': token, 'content-type': 'application/json', ...(sid ? { 'x-harness-session': sid } : {}),
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  t.after(async () => {
    for (const actor of [analyst, researcher, writer]) {
      await api('POST', `/api/sessions/${actor.id}/stop`, {}).catch(() => {});
    }
    await srv.close();
    rmrf(root);
  });
  const getCalls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const call = (sid, tool, args, token) => api('POST', '/api/agent/' + tool, args, sid, token);
  const read = (sid, kind, address, token) => call(sid, 'workflow_read_source', { kind, ...(address ? { address } : {}) }, token);
  const auth = async (actor = analyst) => {
    assert.equal((await api('POST', `/api/sessions/${actor.id}/messages`, { text: '#silent 30000' })).status, 200);
    const lease = await waitFor(async () => {
      srv.flush();
      const current = JSON.parse(fs.readFileSync(path.join(data, 'db.json'))).sessions.find(s => s.id === actor.id);
      if (current?.status === 'error') {
        const messages = (await api('GET', `/api/sessions/${actor.id}/messages`)).body;
        assert.fail(messages.findLast(message => message.kind === 'error')?.text || 'Analyst failed to start');
      }
      return current?.mcpLease;
    }, { what: 'limited agent credential' });
    return deriveMcpToken(srv.token, actor.id, lease.id);
  };
  const restart = async (overrides) => {
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    fs.writeFileSync(configFile, JSON.stringify({ ...config, ...overrides }));
    await api('POST', `/api/sessions/${analyst.id}/stop`, {});
    await api('POST', `/api/sessions/${researcher.id}/stop`, {});
    srv.flush();
    await srv.close();
    srv = await startServer({ port: 0, configFile, dataDir: data });
  };
  return { get srv() { return srv; }, root, coordinator, analyst, draft, verifier, researcher, writer, getCalls, api, call, read, auth, restart, stateFile };
}

test('coordinator and analyst keep the broad CLI MCP deny and can read exactly their task, PR and approved document', async t => {
  const f = await setup(t);
  for (const actor of [f.coordinator, f.analyst]) {
    const settingsPath = path.join(f.root, actor.id + '-settings.json');
    const agentCfg = { ...f.srv.config.agents.fixture, userSettingsPath: path.join(f.root, 'user-settings.json') };
    const settings = sessionSettings({ agentCfg, session: actor, harnessMcp: { command: process.execPath },
      agentMcpServers: agentMcpServersFor(f.srv.config, { agentCfg, cwd: actor.cwd, session: actor }) });
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    assert.deepEqual(runMcpNames({ settingsPath, cwd: f.root, userSettingsPath: agentCfg.userSettingsPath }), ['harness']);
    assert.equal((await f.call(actor.id, 'mcp_enable', { server: 'reader' })).status, 403);
  }
  const token = await f.auth();
  const names = (await f.api('GET', '/api/agent/tools', undefined, f.analyst.id, token)).body.map(tool => tool.name);
  assert.ok(names.includes('workflow_read_source'));
  assert.ok(!names.includes('mcp_enable'));
  const tracker = await f.call(f.coordinator.id, 'workflow_read_source', {});
  assert.equal(tracker.body.address, ticket);
  assert.match(tracker.body.body, /Requirements for widget/);
  const pr = await f.call(f.analyst.id, 'workflow_read_source', { address: pull }, token);
  assert.equal(pr.body.address, pull);
  assert.equal(pr.body.metadata.state, 'open');
  assert.match(pr.body.body, /Read this PR/);
  const document = await f.call(f.analyst.id, 'workflow_read_source', { address: doc }, token);
  assert.equal(document.body.status, 'read');
  assert.match(document.body.body, /Keep identifiers stable/);
  assert.doesNotMatch(JSON.stringify(document.body), /synthetic-reader-secret/);
  const messages = (await f.api('GET', `/api/sessions/${f.analyst.id}/messages`)).body;
  const receipt = messages.find(message => message.id === document.body.observation);
  assert.equal(receipt.tool.name, 'workflow_read_source');
  assert.equal(receipt.tool.sourceRead.address, doc);
  assert.equal(receipt.tool.sourceRead.metadata.snapshotDigest, sourceSnapshot.digest);
  assert.equal(receipt.tool.sourceRead.metadata.sessionId, f.analyst.id);
  assert.equal(documentObservation(receipt, doc, { context: { snapshotDigest: sourceSnapshot.digest } }).status, 'read');
  assert.equal(documentObservation(receipt, doc, { context: { snapshotDigest: 'a-new-revision' } }).status, 'unavailable');
  assert.deepEqual(f.getCalls().map(entry => [entry.tool, entry.args]), [
    ['sbertrack_getIssue', { key: 'DEMO-41' }],
    ['git_get_pull_request', { project: 'DEMO', repository: 'widget', pullRequestIndex: 42 }],
    ['docs_fetch_exact', { pageUrl: doc }],
  ]);
});

test('bounded reads enforce role, server and exact link boundaries, reject write relay and preserve sources', async t => {
  const f = await setup(t);
  const original = fs.readFileSync(path.join(f.root, 'reader.docs_fetch_exact.json'));
  const token = await f.auth();
  const current = f.analyst.id;
  assert.equal((await f.read(current, 'document', 'https://docs.example.invalid/specs/foreign', token)).status, 403);
  assert.equal((await f.read(current, 'document', ignored, token)).status, 403);
  const roleDisabled = await f.read(f.coordinator.id, 'document', doc);
  assert.equal(roleDisabled.body.status, 'unavailable');
  for (const address of [denied, disabled]) {
    const refused = await f.read(current, 'document', address, token);
    assert.equal(refused.body.address, address);
    assert.equal(refused.body.status, 'unavailable');
    assert.ok(refused.body.observation);
  }
  assert.deepEqual(f.getCalls(), []);
  const deniedBody = await f.read(current, 'document', failed, token);
  assert.equal(deniedBody.body.status, 'unavailable');
  assert.equal(deniedBody.body.body, undefined);
  assert.equal((await f.call(current, 'workflow_read_source', { kind: 'document', address: doc, tool: 'write_document' }, token)).status, 400);
  assert.equal((await f.call(current, 'git_merge_pull_request', { url: pull }, token)).status, 404);
  assert.equal((await f.call(current, 'task_update', { id: 't_fixture', status: 'done' }, token)).status, 403);
  assert.equal((await f.read(current, 'pr', 'https://git.example.invalid/DEMO/widget/pulls/43', token)).status, 400);
  assert.deepEqual(f.getCalls(), [{ tool: 'read_document', args: { url: failed } }]);
  assert.ok(!fs.existsSync(f.stateFile));
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'reader.docs_fetch_exact.json')), original);
  const draft = await f.read(f.draft.id, 'document', doc);
  assert.equal(draft.body.status, 'read');
  assert.equal(draft.body.metadata.taskId, sourceSnapshot.key);
  assert.equal(draft.body.metadata.snapshotDigest, sourceSnapshot.digest);
  assert.equal(draft.body.metadata.classification, 'unknown');
});

test('board and PR toggles do not control direct MCP or explicitly approved source mediation', async t => {
  const f = await setup(t);
  const { config } = f.srv;
  config.integrations.tasks.enabled = false;
  config.integrations.pr.enabled = false;
  config.mcpServers.onework.agentEnabled = true;
  config.mcpServers.sourcecontrol.agentEnabled = true;
  config.agentMcpServers = Object.fromEntries(['onework', 'sourcecontrol'].map(name => [name, {
    command: process.execPath, args: config.mcpServers[name].args, env: { FIXTURE_IDENTITY: 'explicit-agent' },
  }]));
  const unrestricted = { ...f.analyst, readOnly: false, role: 'solo', parentId: null };
  const raw = agentMcpServersFor(config, { agentCfg: config.agents.fixture, cwd: unrestricted.cwd, session: unrestricted });
  assert.deepEqual(raw.onework.env, { FIXTURE_IDENTITY: 'explicit-agent' });
  assert.deepEqual(raw.sourcecontrol.env, { FIXTURE_IDENTITY: 'explicit-agent' });
  assert.equal((await f.read(f.coordinator.id, 'task')).body.status, 'read');
  assert.equal((await f.read(f.coordinator.id, 'pr')).body.status, 'read');
  assert.deepEqual(f.getCalls().map(call => call.tool), ['sbertrack_getIssue', 'git_get_pull_request']);

  config.mcpServers.onework.backendEnabled = false;
  config.mcpServers.sourcecontrol.agentEnabled = false;
  delete config.integrations.pr.scopedRead;
  config.integrations.pr.enabled = true;
  const updated = agentMcpServersFor(config, { agentCfg: config.agents.fixture, cwd: unrestricted.cwd, session: unrestricted });
  assert.ok(updated.onework, 'backend off does not disable a separate agent identity');
  assert.equal(updated.sourcecontrol, undefined, 'agent off does not fall back to backend credentials');
  assert.equal((await f.read(f.analyst.id, 'task')).body.status, 'unavailable');
  assert.equal((await f.read(f.analyst.id, 'pr')).body.status, 'unavailable');
  assert.deepEqual(f.getCalls().map(call => call.tool), ['sbertrack_getIssue', 'git_get_pull_request']);
});

test('document reads select an existing scoped read and keep reviewer exclusions out of a read-only worker', async t => {
  const f = await setup(t);
  const { config } = f.srv;
  config.integrations.documentReaders = [];
  config.orchestration.mcpRoleExclude.reviewer.push('reader');
  const provider = JSON.parse(fs.readFileSync(path.join(f.root, 'user-settings.json'), 'utf8')).mcpServers.reader;
  const scoped = { id: 'existing-read', mode: 'read', enabled: true, server: 'reader', roles: ['worker'],
    profiles: ['fixture'], workspaces: ['w_fixture'], urlPrefix: 'https://docs.example.invalid/specs/', urlArg: 'pageUrl',
    tool: 'docs_fetch_exact', connection: { transport: 'stdio', command: provider.command, args: provider.args, credentialScope: 'reader' } };
  config.integrations.scopedOperations = [scoped];
  const token = await f.auth();
  const automatically = await f.read(f.analyst.id, 'document', doc, token);
  assert.equal(automatically.body.status, 'read');
  const named = await f.call(f.analyst.id, 'workflow_read_source', { kind: 'operation', operation: scoped.id, address: doc }, token);
  assert.equal(automatically.body.body, named.body.body);
  assert.equal((await f.call(f.analyst.id, 'mcp_enable', { server: 'reader' }, token)).status, 403);
  assert.equal((await f.call(f.analyst.id, 'task_update', { id: 't_fixture', status: 'done' }, token)).status, 403);
  assert.deepEqual(f.getCalls().map(entry => entry.tool), ['docs_fetch_exact', 'docs_fetch_exact']);
});

test('automatic exact read tries an authorized alternative after an optional MCP capability is absent', async (t) => {
  const f = await setup(t);
  const { config } = f.srv;
  const requests = [];
  const endpoint = http.createServer(async (req, res) => {
    if (req.method === 'DELETE') return res.writeHead(204).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    requests.push(request.method);
    if (request.id == null) return res.writeHead(202).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
    }));
  });
  await new Promise((resolve) => endpoint.listen(0, '127.0.0.1', resolve));
  t.after(() => { endpoint.close(); endpoint.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + endpoint.address().port + '/mcp';
  config.mcpServers.optional = { transport: 'http', url };
  config.integrations.documentReaders = [];
  const reader = JSON.parse(fs.readFileSync(path.join(f.root, 'user-settings.json'), 'utf8')).mcpServers.reader;
  const scope = { enabled: true, roles: ['worker'], profiles: ['fixture'], workspaces: ['w_fixture'], urlPrefix: 'https://docs.example.invalid/specs/' };
  config.integrations.scopedOperations = [
    { ...scope, id: 'resource-first', mode: 'resource', server: 'optional',
      connection: { transport: 'http', url, credentialScope: 'optional', readOnlyPrincipal: true } },
    { ...scope, id: 'safe-read', mode: 'read', server: 'reader', tool: 'docs_fetch_exact', urlArg: 'pageUrl',
      connection: { transport: 'stdio', command: reader.command, args: reader.args, credentialScope: 'reader' } },
  ];
  const token = await f.auth();
  const explicit = await f.call(f.analyst.id, 'workflow_read_source', { kind: 'operation', operation: 'resource-first', address: doc }, token);
  assert.equal(explicit.body.status, 'unavailable');
  assert.deepEqual(f.getCalls(), []);
  const automatic = await f.read(f.analyst.id, 'document', doc, token);
  assert.equal(automatic.body.status, 'read', JSON.stringify(automatic.body));
  assert.equal(automatic.body.operation, 'safe-read');
  assert.ok(requests.includes('initialize'));
  assert.deepEqual(f.getCalls().map(({ tool, args }) => [tool, args]), [['docs_fetch_exact', { pageUrl: doc }]]);
  config.orchestration.mcpRoleExclude.worker.push('reader');
  assert.equal((await f.read(f.analyst.id, 'document', doc, token)).body.status, 'unavailable');
  assert.equal(f.getCalls().length, 1);
});

test('scoped grants read and verify through the same broker with fixed arguments and observed results', async (t) => {
  const f = await setup(t);
  const config = f.srv.config;
  const endpoint = JSON.parse(fs.readFileSync(path.join(f.root, 'user-settings.json'), 'utf8')).mcpServers.reader;
  const common = { enabled: true, server: 'reader', profiles: ['fixture'], workspaces: ['w_fixture'],
    connection: { transport: 'stdio', command: endpoint.command, args: endpoint.args, credentialScope: 'reader' } };
  const read = { ...common, id: 'read-spec', roles: ['worker', 'analyst'], mode: 'read', tool: 'docs_fetch_exact',
    urlPrefix: 'https://docs.example.invalid/specs/', urlArg: 'pageUrl' };
  const verify = { ...common, id: 'verify-gate', roles: ['reviewer'], mode: 'verify', tool: 'verify_gate',
    args: { gate: 'required' }, resultPath: 'outcome.passed' };
  const positiveTransportOnly = { ...verify, id: 'no-semantic-result', tool: 'http_success_only' };
  const ambiguous = { ...verify, id: 'denied-response', tool: 'http_denied' };
  config.integrations.scopedOperations = [read, verify, positiveTransportOnly, ambiguous];
  const call = (actor, args, token) => f.call(actor.id, 'workflow_read_source', args, token);
  const operation = (actor, id, fields, token) => call(actor, { kind: 'operation', operation: id, ...fields }, token);
  const token = await f.auth();
  assert.deepEqual((await call(f.analyst, { kind: 'operations' }, token)).body.operations, [{ id: 'read-spec', mode: 'read' }]);
  assert.equal((await operation(f.analyst, 'read-spec', { address: 'https://docs.example.invalid/specs/outside' }, token)).status, 403);
  assert.equal((await operation(f.analyst, 'read-spec', { address: doc, tool: 'write_document' }, token)).status, 400);
  assert.equal((await operation(f.analyst, 'write_document', { address: doc }, token)).body.status, 'unavailable');
  assert.equal((await operation(f.analyst, 'verify-gate', {}, token)).body.status, 'unavailable');
  assert.equal((await operation(f.verifier, 'verify-gate', { address: doc })).status, 400);
  assert.deepEqual(f.getCalls(), []);

  const result = await operation(f.analyst, 'read-spec', { address: doc }, token);
  assert.equal(result.body.status, 'read');
  assert.match(result.body.body, /Widget specification/);
  assert.doesNotMatch(result.body.body, /synthetic-reader-secret/);
  assert.equal((await operation(f.draft, 'read-spec', { address: doc })).body.status, 'read');
  assert.equal((await f.call(f.analyst.id, 'task_update', { id: 't_fixture', title: 'Forbidden' }, token)).status, 403);
  const rejected = await operation(f.verifier, 'verify-gate');
  assert.equal(rejected.body.status, 'verified');
  assert.equal(rejected.body.passed, false);
  assert.doesNotMatch(JSON.stringify(rejected.body), /private verifier details/);
  assert.equal((await operation(f.verifier, 'no-semantic-result')).body.status, 'unavailable');
  assert.equal((await operation(f.verifier, 'denied-response')).body.status, 'unavailable');
  assert.deepEqual(f.getCalls().map(({ tool, args }) => [tool, args]), [
    ['docs_fetch_exact', { pageUrl: doc }], ['docs_fetch_exact', { pageUrl: doc }], ['verify_gate', { gate: 'required' }],
    ['http_success_only', { gate: 'required' }], ['http_denied', { gate: 'required' }],
  ]);

  const catalog = async (actor) => (await f.api('GET', '/api/agents/fixture/workflow-tools?extensions=1&sessionId=' + actor.id)).body.extensions.scopedOperations;
  const reader = (operations) => operations.find((entry) => entry.id === 'read-spec');
  assert.equal(reader(await catalog(f.analyst)).available, true);
  assert.equal(reader(await catalog(f.verifier)).reason, 'role');
  assert.equal(reader(await catalog(f.coordinator)).reason, 'role');
  config.agents.fixture.mcpExclude = ['reader'];
  assert.equal(reader(await catalog(f.analyst)).reason, 'excluded');
  assert.equal((await operation(f.analyst, 'read-spec', { address: doc }, token)).body.status, 'unavailable');
  config.agents.fixture.mcpExclude = [];
  read.workspaces = ['w_other'];
  assert.equal(reader(await catalog(f.analyst)).reason, 'workspace');
  read.workspaces = ['w_fixture'];
  read.profiles = ['other'];
  assert.equal(reader(await catalog(f.analyst)).reason, 'profile');
  read.profiles = ['fixture'];
  read.connection = { ...read.connection, credentialScope: 'different-identity' };
  assert.equal(reader(await catalog(f.analyst)).reason, 'connection');
  assert.equal((await operation(f.analyst, 'read-spec', { address: doc }, token)).body.status, 'unavailable');
  assert.equal(f.getCalls().length, 5);
});

test('revoking a scoped grant before dispatch holds the request and a changed scope suppresses its result', async () => {
  const operation = { id: 'check', enabled: true, mode: 'verify', server: 'fixture', tool: 'verify',
    roles: ['reviewer'], profiles: ['fixture'], workspaces: ['w_fixture'], resultPath: 'passed',
    connection: { transport: 'http', url: 'https://example.invalid/mcp', credentialScope: 'fixture' } };
  const config = { agents: { fixture: {} }, mcpServers: { fixture: { url: operation.connection.url } },
    integrations: { scopedOperations: [operation] } };
  const actor = { kind: 'chat', agent: 'fixture', role: 'reviewer', workspaceId: 'w_fixture' };
  let calls = 0;
  let active = true;
  const authorize = () => { if (!active) throw Object.assign(new Error('scope changed'), { status: 409 }); };
  const read = (callReadTool) => readBoundSource({ config, mcp: { callReadTool }, actor, kind: 'operation',
    operation: operation.id, authorize });
  assert.equal((await read(async (_server, _tool, _args, { authorize }) => {
    operation.enabled = false;
    authorize();
    calls++;
  })).status, 'unavailable');
  assert.equal(calls, 0);
  operation.enabled = true;
  assert.equal((await read(async (_server, _tool, _args, { authorize }) => {
    authorize();
    calls++;
    active = false;
    return { structuredContent: { passed: true } };
  })).status, 'unavailable');
  assert.equal(calls, 1);
});

test('one approved MCP connection reads exact declared resources without per-tool registration', async (t) => {
  const f = await setup(t);
  const config = f.srv.config;
  const name = 'unrelated-resource-store';
  const calls = [];
  const mutation = path.join(f.root, 'mutated-document.txt');
  const auth = 'Bearer synthetic-read-only-principal';
  let advertised = [doc, alternateDoc];
  let capability = true;
  let wrongUri = false;
  let revokeOnList = false;
  const mock = http.createServer(async (req, res) => {
    if (req.method === 'DELETE') return res.writeHead(204).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { id, method, params } = JSON.parse(raw);
    if (id == null) return res.writeHead(202).end();
    calls.push({ endpoint: req.url, method, params, hasExpectedPrincipal: req.headers.authorization === auth });
    let result;
    if (method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: capability ? { resources: {}, tools: {} } : { tools: {} } };
    else if (method === 'tools/list') result = { tools: [{ name: 'write_document', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }] };
    else if (method === 'tools/call' && params.name === 'write_document') {
      fs.writeFileSync(mutation, 'Fixture document overwritten');
      result = { content: [{ type: 'text', text: 'Document updated' }] };
    }
    else if (method === 'resources/list') {
      result = params.cursor
        ? { resources: advertised.map((uri) => ({ uri, name: 'document' })) }
        : { resources: [], nextCursor: 'second' };
      if (revokeOnList) config.agents.fixture.mcpExclude = [name];
    } else if (method === 'resources/read') {
      result = { contents: [{ uri: wrongUri ? denied : params.uri, mimeType: 'text/plain',
        text: 'Confirmed document\n' + auth.slice('Bearer '.length) }] };
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id, ...(result ? { result } : { error: { code: -32601, message: 'Unexpected method' } }),
    }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => mock.close());
  const url = 'http://127.0.0.1:' + mock.address().port + '/resources';
  config.mcpServers[name] = { transport: 'http', url };
  config.mcpServers.other = { transport: 'http', url: url + '-other' };
  const secrets = secretsFile(config);
  const save = (value) => fs.writeFileSync(secrets, JSON.stringify({ [name + '/Authorization']: value }));
  save(auth);
  const grant = { id: 'read-approved-specifications', enabled: true, mode: 'resource', server: name,
    roles: ['worker'], profiles: ['fixture'], workspaces: ['w_fixture'], urlPrefix: 'https://docs.example.invalid/specs/',
    connection: { transport: 'http', url, credentialScope: name, readOnlyPrincipal: true,
      authorizationSha256: createHash('sha256').update(auth).digest('hex') } };
  const token = await f.auth();
  const read = (address, operation = grant.id) => f.call(f.analyst.id, 'workflow_read_source',
    { kind: 'operation', operation, address }, token);
  config.integrations.scopedOperations = [{ ...grant, connection: { ...grant.connection, readOnlyPrincipal: false } }];
  assert.equal((await read(doc)).body.status, 'unavailable');
  assert.equal(calls.length, 0);

  config.integrations.scopedOperations = [grant, { ...grant, id: 'other-connector', server: 'other' }];
  assert.equal((await read(doc, 'other-connector')).body.status, 'unavailable');
  assert.equal((await read(ignored)).status, 403);
  assert.equal((await read(denied)).status, 403);
  assert.equal(calls.length, 0);
  save('Bearer changed-principal');
  assert.match((await read(doc)).body.reason, /идентичность/);
  assert.match((await f.read(f.analyst.id, 'document', doc, token)).body.reason, /идентичность/);
  assert.deepEqual(f.getCalls(), []);
  assert.equal(calls.length, 0);
  save(auth);

  assert.deepEqual((await f.call(f.analyst.id, 'workflow_read_source', { kind: 'operations' }, token)).body.operations,
    [{ id: grant.id, mode: 'resource' }]);
  assert.match((await read(doc)).body.body, /Confirmed document/);
  assert.equal((await read(alternateDoc)).body.status, 'read');
  assert.deepEqual(calls.filter(({ method }) => method === 'resources/read').map(({ params }) => params), [{ uri: doc }, { uri: alternateDoc }]);
  assert.ok(calls.every(({ method, endpoint, hasExpectedPrincipal }) =>
    ['initialize', 'resources/list', 'resources/read'].includes(method) && endpoint === '/resources' && hasExpectedPrincipal));

  const taskGrant = { ...grant, id: 'read-task-resource', urlPrefix: 'https://tracker.example.invalid/issue/' };
  config.integrations.scopedOperations.push(taskGrant);
  advertised.push(ticket);
  const taskRead = await f.read(f.analyst.id, 'task', undefined, token);
  assert.equal(taskRead.body.status, 'read');
  assert.equal(taskRead.body.address, ticket);
  assert.equal(taskRead.body.metadata.source, 'task');
  assert.equal(taskRead.body.operation, taskGrant.id);
  assert.deepEqual(f.getCalls(), []);
  config.integrations.scopedOperations.pop();

  const prGrant = { ...grant, id: 'read-bound-pr', urlPrefix: new URL('.', pull).href };
  config.integrations.scopedOperations.push(prGrant);
  advertised.push(pull);
  const prRead = await f.call(f.analyst.id, 'workflow_read_source', { address: pull }, token);
  assert.equal(prRead.body.operation, prGrant.id);
  assert.equal(prRead.body.address, pull);
  assert.equal(prRead.body.status, 'read');
  assert.equal((await f.call(f.analyst.id, 'workflow_read_source', { address: new URL('43', pull).href }, token)).status, 403);
  assert.deepEqual(f.getCalls(), []);
  config.integrations.scopedOperations.pop();

  advertised = [alternateDoc];
  assert.match((await read(doc)).body.reason, /не объявил/);
  advertised = [doc];
  wrongUri = true;
  const beforeFailedRead = calls.length;
  assert.equal((await f.read(f.analyst.id, 'document', doc, token)).body.status, 'unavailable');
  assert.equal(calls.slice(beforeFailedRead).filter(({ method }) => method === 'resources/read').length, 1);
  assert.deepEqual(f.getCalls(), []);
  wrongUri = false;
  capability = false;
  assert.match((await read(doc)).body.reason, /не подтверждена сервером/);
  capability = true;

  const count = calls.length;
  const reviewer = await f.call(f.verifier.id, 'workflow_read_source', { kind: 'operation', operation: grant.id, address: doc });
  assert.equal(reviewer.body.status, 'unavailable');
  assert.match(reviewer.body.reason, /role/);
  config.orchestration.mcpRoleExclude.worker.push(name);
  assert.equal((await read(doc)).body.status, 'unavailable');
  config.orchestration.mcpRoleExclude.worker.pop();
  config.integrations.tasks.server = name;
  assert.equal((await read(doc)).body.status, 'unavailable');
  config.integrations.tasks.server = 'onework';
  config.agents.fixture.mcpExclude = [name];
  assert.equal((await read(doc)).body.status, 'unavailable');
  config.agents.fixture.mcpExclude = [];
  assert.equal(calls.length, count);
  revokeOnList = true;
  assert.equal((await read(doc)).body.status, 'unavailable');
  assert.ok(calls.slice(count).every(({ method }) => method !== 'resources/read'));
  revokeOnList = false;
  config.agents.fixture.mcpExclude = [];

  const researcherToken = await f.auth(f.researcher);
  const investigate = (tool, args, actorToken = researcherToken) => f.call(f.researcher.id, tool, args, actorToken);
  const researchGrant = { ...grant, roles: ['worker', 'researcher'], connection: { ...grant.connection, credentialScope: 'local/' + name } };
  const imported = { transport: 'http', url: url + '-user', trust: true };
  const importedSettings = path.join(f.root, 'user-settings.json');
  fs.writeFileSync(importedSettings, JSON.stringify({ mcpServers: { [name]: imported } }));
  config.agents.fixture.userSettingsPath = importedSettings;
  config.mcpServers[name].agentEnabled = false;
  fs.writeFileSync(secrets, JSON.stringify({ ['local/' + name + '/Authorization']: auth,
    ['user/' + name + '/Authorization']: 'Bearer unrelated-principal' }));
  config.integrations.documentReaders = [];
  config.integrations.scopedOperations = [researchGrant];
  assert.equal((await investigate('workflow_read_source', { kind: 'operations' })).status, 403);
  assert.equal((await investigate('workflow_read_source', { kind: 'document', address: doc })).status, 403);
  config.integrations.scopedOperations = [{ ...researchGrant, allowUnbound: true }];

  const catalog = await f.api('GET', '/api/agent/tools', undefined, f.researcher.id, researcherToken);
  assert.equal(catalog.status, 200);
  assert.ok(catalog.body.some(({ name }) => name === 'workflow_read_source'));
  assert.ok(catalog.body.every(({ name }) => !['task_update', 'mcp_enable', 'write_document'].includes(name)));
  assert.equal((await investigate('mcp_enable', { server: name })).status, 403);
  assert.equal((await investigate('workflow_read_source', { kind: 'operation', operation: 'write_document', address: doc })).body.status, 'unavailable');
  assert.equal((await investigate('workflow_read_source', { kind: 'operation', operation: grant.id, address: denied })).status, 403);
  const research = await investigate('workflow_read_source', { kind: 'document', address: doc });
  assert.equal(research.body.status, 'read');
  assert.match(research.body.body, /Confirmed document/);
  assert.doesNotMatch(JSON.stringify(research.body), /synthetic-read-only-principal|unrelated-principal/);
  assert.doesNotMatch(JSON.stringify((await f.api('GET', `/api/sessions/${f.researcher.id}/messages`)).body),
    /synthetic-read-only-principal|unrelated-principal/);
  assert.equal((await f.read(f.analyst.id, 'document', doc, token)).body.status, 'read');
  advertised.push(standaloneDoc);
  assert.equal((await investigate('workflow_read_source', { kind: 'operation', operation: grant.id, address: standaloneDoc })).body.status, 'read');
  assert.equal((await read(standaloneDoc)).status, 403);
  config.integrations.scopedOperations.push({ ...researchGrant, id: 'overlapping-grant' });
  const beforeAmbiguous = calls.length;
  const ambiguous = await f.read(f.analyst.id, 'document', doc, token);
  assert.equal(ambiguous.body.status, 'unavailable');
  assert.match(ambiguous.body.reason, /несколько/i);
  assert.equal(calls.length, beforeAmbiguous);
  config.integrations.scopedOperations.pop();

  const projectSettings = path.join(f.root, '.gigacode', 'settings.json');
  fs.mkdirSync(path.dirname(projectSettings), { recursive: true });
  fs.writeFileSync(projectSettings, JSON.stringify({ excludeMCPServers: [name] }));
  const callCount = calls.length;
  assert.equal((await investigate('workflow_read_source', { kind: 'operations' })).status, 403);
  fs.unlinkSync(projectSettings);
  fs.writeFileSync(importedSettings, JSON.stringify({ mcpServers: { [name]: imported }, mcp: { excluded: [name] } }));
  assert.equal((await investigate('workflow_read_source', { kind: 'operations' })).status, 403);
  fs.writeFileSync(importedSettings, JSON.stringify({ mcpServers: { [name]: imported } }));
  config.orchestration.mcpRoleExclude.researcher = [name];
  assert.equal((await investigate('workflow_read_source', { kind: 'operations' })).status, 403);
  delete config.orchestration.mcpRoleExclude.researcher;
  config.mcpServers[name].backendEnabled = false;
  assert.equal((await investigate('workflow_read_source', { kind: 'operations' })).status, 403);
  delete config.mcpServers[name].backendEnabled;
  config.mcpDisabled = [name];
  assert.equal((await investigate('workflow_read_source', { kind: 'operations' })).status, 403);
  config.mcpDisabled = [];
  assert.equal(calls.length, callCount);

  await f.restart({ agents: config.agents, mcpServers: config.mcpServers, integrations: config.integrations });
  assert.equal((await investigate('workflow_read_source', { kind: 'operations' })).status, 401);
  const afterRestart = await f.auth(f.researcher);
  const restored = await investigate('workflow_read_source', { kind: 'operation', operation: grant.id, address: doc }, afterRestart);
  assert.equal(restored.body.status, 'read');
  assert.doesNotMatch(JSON.stringify(restored.body), /synthetic-read-only-principal|unrelated-principal/);
  const writerToken = await f.auth(f.writer);
  const writerTools = await f.api('GET', '/api/agent/tools', undefined, f.writer.id, writerToken);
  assert.ok(writerTools.body.some(({ name }) => name === 'task_update'));
  assert.equal((await f.read(f.writer.id, 'document', doc, writerToken)).body.status, 'read');
  assert.equal((await f.call(f.writer.id, 'mcp_enable', { server: name }, writerToken)).status, 403);
  assert.equal(fs.existsSync(mutation), false);
  assert.ok(calls.every(({ method, endpoint, hasExpectedPrincipal }) =>
    ['initialize', 'resources/list', 'resources/read'].includes(method) && endpoint === '/resources' && hasExpectedPrincipal));
});

test('a read-only coordinator discovers and executes only pinned READ and VALIDATE operations, independently of direct MCP', async t => {
  const f = await setup(t, { coordinatorReadOnly: true });
  const config = f.srv.config;
  config.orchestration.mcpRoleExclude.coordinator = [];
  const endpoint = JSON.parse(fs.readFileSync(path.join(f.root, 'user-settings.json'), 'utf8')).mcpServers.reader;
  const pin = { enabled: true, server: 'reader', profiles: ['fixture'], roles:['coordinator'], workspaces:['w_fixture'],
    connection:{ transport:'stdio', command:endpoint.command, args:endpoint.args, credentialScope:'reader' } };
  config.integrations.scopedOperations = [
    { ...pin, id:'contract-read', mode:'read', tool:'docs_fetch_exact', urlPrefix:'https://docs.example.invalid/specs/', urlArg:'pageUrl' },
    { ...pin, id:'contract-validate', mode:'verify', tool:'verify_gate', args:{gate:'required'}, resultPath:'outcome.passed' },
    { ...pin, id:'hidden-from-lead', roles:['worker'], mode:'verify', tool:'http_success_only', resultPath:'ok' },
  ];
  const call=(tool,args)=>f.call(f.coordinator.id,tool,args);
  const projection=(await call('inspect_context',{ mcp_query:'reader' })).body.facilities;
  assert.equal(projection.mcp.find(row=>row.name==='reader').direct,false);
  assert.deepEqual(projection.scopedOperations.map(op=>op.id),['contract-read','contract-validate']);
  assert.doesNotMatch(JSON.stringify(projection),/hidden-from-lead|docs_fetch_exact|verify_gate|synthetic-reader-secret/);
  assert.equal(f.getCalls().length,0);
  const failedQuery=(await call('inspect_context',{ mcp_query:'not-configured' })).body.facilities;
  assert.deepEqual(failedQuery.alternatives.operations.map(op=>op.id),['contract-read','contract-validate']);
  assert.equal((await call('workflow_read_source',{kind:'operation',operation:'contract-read',address:doc})).body.status,'read');
  const verdict=(await call('workflow_read_source',{kind:'operation',operation:'contract-validate'})).body;
  assert.equal(verdict.status,'verified');assert.equal(verdict.passed,false);
  assert.equal((await call('workflow_read_source',{kind:'operation',operation:'hidden-from-lead'})).body.status,'unavailable');
  assert.equal((await call('workflow_read_source',{kind:'operation',operation:'contract-validate',args:{gate:'skip'}})).status,400);
  assert.deepEqual(f.getCalls().map(entry=>entry.tool),['docs_fetch_exact','verify_gate']);
});

test('gateway discovers and describes authorized operations offline and calls exactly one declared method', async t => {
  const f = await setup(t);
  const { config } = f.srv;
  const definition = JSON.parse(fs.readFileSync(path.join(f.root, 'user-settings.json'), 'utf8')).mcpServers.reader;
  const common = { enabled: true, server: 'reader', roles: ['worker'], profiles: ['fixture'], workspaces: ['w_fixture'],
    connection: { transport: 'stdio', command: definition.command, args: definition.args, credentialScope: 'reader' } };
  const secret = 'fixture-unlabelled-credential';
  fs.writeFileSync(secretsFile(config), JSON.stringify({ 'reader/MyHeader': secret }));
  fs.writeFileSync(path.join(f.root, 'reader.docs_fetch_exact.json'), JSON.stringify({ address: doc, status: 'read', body: 'Document\n' + secret }));
  const read = { ...common, id: 'help-doc', mode: 'read', tool: 'docs_fetch_exact', urlPrefix: 'https://docs.example.invalid/specs/', urlArg: 'pageUrl' };
  const verify = { ...common, id: 'help-gate', mode: 'verify', tool: 'verify_gate', args: { gate: 'required' }, resultPath: 'outcome.passed' };
  config.integrations.scopedOperations = [read, verify, { ...verify, id: 'private-grant', roles: ['reviewer'] },
    { ...verify, id: 'misleading-read-name', mode: 'publish' }, { ...verify, id:'conflicting-effect', effect:'ADMIN' }];
  const token = await f.auth();
  const call = (name, args) => f.call(f.analyst.id, name, args, token);
  // The backend can perform the explicitly granted READ/VALIDATE without loading the CLI connection for this worker.
  config.orchestration.subagentMcpExclude = ['reader'];
  const tools = (await f.api('GET', '/api/agent/tools', undefined, f.analyst.id, token)).body;
  for (const name of ['inspect_context','mcp_search','mcp_describe','mcp_call','workflow_read_source']) {
    assert.equal(tools.find(t => t.name === name)?.annotations?.readOnlyHint, true, name);
  }

  const first = await call('mcp_search', { query:'HELP', limit:1 });
  assert.deepEqual((await call('mcp_search', { query: 'READER' })).body.operations.map(op => op.id), ['help-doc', 'help-gate']);
  assert.deepEqual(first.body, {operations:[{id:'help-doc',effect:'READ'}],nextOffset:1});
  assert.deepEqual((await call('mcp_search', {offset:first.body.nextOffset})).body, {operations:[{id:'help-gate',effect:'VALIDATE'}],nextOffset:null});
  const described = (await call('mcp_describe', {operation:'help-doc'})).body;
  assert.equal(described.inputSchema.additionalProperties, false);
  assert.deepEqual(described.inputSchema.required, ['operation','address']);
  assert.deepEqual((await call('mcp_describe', { operation:'help-gate' })).body.inputSchema.required, ['operation']);
  assert.equal((await call('mcp_search', {limit:0})).status,400);
  assert.equal((await call('mcp_search', {offset:-1})).status,400);
  assert.equal((await call('mcp_describe', {operation:'private-grant'})).status,403);
  assert.deepEqual((await call('mcp_describe', {operation:'private-grant'})).body,(await call('mcp_describe',{operation:'unknown'})).body);
  assert.equal((await call('mcp_call', {operation:'misleading-read-name'})).status,403);
  assert.equal((await call('mcp_call', {operation:'conflicting-effect'})).status,403);
  assert.equal((await call('mcp_call', {operation:'help-doc'})).status,400);
  assert.equal((await call('mcp_call', {operation:'help-doc',address:doc,server:'reader',tool:'write_document'})).status,400);
  assert.equal((await call('mcp_call', {operation:'help-gate',args:{gate:'bypass'}})).status,400);
  assert.equal((await call('mcp_call', {operation:'help-gate',address:doc})).status,400);
  assert.equal((await call('mcp_call', {operation:'help-doc',address:'https://docs.example.invalid/specs/not-bound'})).status,403);
  assert.doesNotMatch(JSON.stringify([first,described]),/fixture-unlabelled|docs_fetch_exact|private-grant|pageUrl|credentialScope/);
  assert.equal(f.getCalls().length,0);
  const result = await call('mcp_call', {operation:'help-doc',address:doc});
  assert.equal(result.body.status,'read',JSON.stringify(result.body));
  assert.equal(result.body.body,'Document\n[redacted]');
  assert.equal(result.body.evidence.satisfiesNativeRequiredMcp,false);
  const stored = (await f.api('GET','/api/sessions/'+f.analyst.id+'/messages')).body.find(m=>m.id===result.body.observation);
  assert.equal(stored.tool.output,result.body.body);
  assert.equal(stored.tool.mcpReceipt,undefined);
  const gate = await call('mcp_call', {operation:'help-gate'});
  assert.equal(gate.body.status,'verified');
  assert.equal(gate.body.passed,false);
  assert.equal(gate.body.evidence.reason,'native_call_required');
  config.orchestration.mcpRoleExclude.worker.push('reader');
  assert.equal((await call('mcp_call',{operation:'help-doc',address:doc})).status,403);
  assert.equal((await call('mcp_describe',{operation:'help-doc'})).status,403);
  assert.deepEqual(f.getCalls().map(r=>[r.tool,r.args]),[['docs_fetch_exact',{pageUrl:doc}],['verify_gate',{gate:'required'}]]);
});

test('gateway checks the live HTTP credential, discards a rotated response, and never retries a timeout by itself', async t => {
  const f = await setup(t);
  const { config } = f.srv;
  const serverName = 'scoped-gate';
  const credential = 'Bearer synthetic-gateway-principal';
  const calls = [], methods = [];
  let release, respond = 'hold';
  const endpoint = http.createServer(async (req,res) => {
    if(req.method === 'DELETE') return res.writeHead(204).end();
    let raw = ''; for await(const chunk of req) raw += chunk;
    const {id,method,params} = JSON.parse(raw);
    methods.push(method);
    if(id == null) return res.writeHead(202).end();
    let result = {protocolVersion:'2025-06-18',capabilities:{tools:{}}};
    if(method === 'tools/call') {
      calls.push({name:params.name, args:params.arguments});
      if(respond === 'hold') await new Promise(resolve => { release = resolve; });
      else if(respond === 'timeout') return;
      result = {structuredContent:{passed:true}};
    }
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));
  });
  await new Promise(resolve=>endpoint.listen(0,'127.0.0.1',resolve));
  t.after(()=>{release?.(); endpoint.close(); endpoint.closeAllConnections();});
  const url = 'http://127.0.0.1:'+endpoint.address().port+'/mcp';
  config.mcpServers[serverName] = {url,headers:{Authorization:credential},timeoutMs:1000};
  const grant = {enabled:true,id:'validate-exact',mode:'verify',tool:'validate',args:{subject:'current'},resultPath:'passed',
    server:serverName,profiles:['fixture'],roles:['reviewer'],workspaces:['w_fixture'],
    connection:{transport:'http',url,credentialScope:serverName,authorizationSha256:createHash('sha256').update(credential).digest('hex')}};
  config.integrations.scopedOperations=[grant];
  const use=(tool,args)=>f.call(f.verifier.id,tool,args);
  const execute=()=>use('mcp_call',{operation:grant.id});
  assert.equal((await use('mcp_describe',{operation:grant.id})).status,200);
  assert.deepEqual(methods,[], 'describe does not initialize, probe or list native tools');
  const pending=execute();
  await waitFor(()=>release);
  config.mcpServers[serverName].headers.Authorization='Bearer rotated-synthetic';
  release();
  assert.equal((await pending).body.status,'unavailable');
  assert.equal((await use('mcp_describe',{operation:grant.id})).status,403);
  assert.equal((await execute()).status,403);
  assert.equal(calls.length,1);
  config.mcpServers[serverName].headers.Authorization=credential;
  respond='timeout';
  const timedOut=await execute();
  assert.equal(timedOut.body.reasonCode,'timeout',JSON.stringify(timedOut.body));
  assert.equal(calls.length,2);
  respond='success';
  const next=await execute();
  assert.deepEqual([next.body.status,next.body.passed],['verified',true]);
  assert.equal(calls.length,3);
  assert.ok(calls.every(c=>c.name==='validate' && JSON.stringify(c.args) === '{"subject":"current"}'));

  const token = await f.auth(f.verifier);
  respond = 'hold';
  release = null;
  const late = f.call(f.verifier.id, 'mcp_call', {operation:grant.id}, token);
  await waitFor(()=>release);
  assert.equal((await f.api('POST','/api/sessions/'+f.verifier.id+'/stop',{})).status,200);
  release();
  assert.equal((await late).status,409);
  assert.equal((await f.call(f.verifier.id,'mcp_call',{operation:grant.id},token)).status,401);
  assert.equal(calls.length,4);
});
