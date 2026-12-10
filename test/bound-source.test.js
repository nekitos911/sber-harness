import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { startServer } from '../server/index.js';
import { agentMcpServersFor, runMcpNames, sessionSettings } from '../server/launchers.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { documentObservation } from '../server/document-observation.js';
import { rmrf, tmpDir, waitFor } from './helpers.js';

const ticket = 'https://tracker.example.invalid/issue/DEMO-41';
const doc = 'https://docs.example.invalid/specs/current';
const denied = 'https://denied.example.invalid/specs/current';
const disabled = 'https://disabled.example.invalid/specs/current';
const failed = 'https://failed.example.invalid/specs/current';
const ignored = 'https://docs.example.invalid/specs/ignored';
const pull = 'https://git.example.invalid/DEMO/widget/pulls/42';
const sourceSnapshot = {
  key: 'DEMO-41', ref: ticket, status: 'read', digest: 'fixture-snapshot-1', readAt: Date.now(),
  referenceLinks: [doc, denied, disabled, failed].map(url => ({ url, status: 'potential' }))
    .concat({ url: ignored, status: 'not-applicable' }),
};

async function setup(t) {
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
    orchestration: { mcpRoleExclude: { coordinator: ['reader'], reviewer: ['blocked'] } },
    mcpServers: { onework: provider('onework', { agentEnabled: false }), sourcecontrol: provider('sourcecontrol', { agentEnabled: false }),
      blocked: provider('blocked'), disabled: provider('disabled', { backendEnabled: false }),
      failure: provider('failure') },
  });
  const row = { kind: 'chat', agent: 'fixture', launcherId: 'mock', cwd: root, status: 'idle', taskId: 't_fixture', queue: [],
    createdAt: Date.now(), lastActivityAt: Date.now() };
  const coordinator = { ...row, id: 's_coordinator', role: 'coordinator', workflow: { harness: true, intent: 'implement-description' } };
  const analyst = { ...row, id: 's_analyst', role: 'worker', readOnly: true, taskId: null, parentId: coordinator.id };
  const legacyDocument = { url: doc, status: 'not-applicable', reason: 'Ссылка не обозначена как обязательная СА или SDD' };
  const draft = { ...row, id: 's_draft', role: 'solo', readOnly: true, taskId: null,
    workflow: { intent: 'draft-sdd', documentAction: 'analyse', taskSnapshot: {
      ...sourceSnapshot, referenceLinks: [legacyDocument, ...sourceSnapshot.referenceLinks.filter(ref => ref.url !== doc)],
    } } };
  fs.writeFileSync(path.join(data, 'db.json'), JSON.stringify({
    tasks: [{ id: row.taskId, title: 'Fixture task', externalId: sourceSnapshot.key, externalUrl: ticket, source: 'onework', status: 'todo',
      ports: [], log: [], targets: ['main'], deps: [], createdAt: Date.now(), pr: { index: 42, url: pull }, sourceSnapshot }],
    sessions: [coordinator, analyst, draft].map(session => ({ ...session,
      settingsPath: path.join(data, 'runs', session.id, 'settings.json') })),
  }));
  const srv = await startServer({ port: 0, configFile, dataDir: data });
  const api = async (method, endpoint, body, sid, token = srv.token) => {
    const response = await fetch(srv.url + endpoint, { method, signal: AbortSignal.timeout(10000), headers: {
      'x-harness-token': token, 'content-type': 'application/json', ...(sid ? { 'x-harness-session': sid } : {}),
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  t.after(async () => {
    await api('POST', `/api/sessions/${analyst.id}/stop`, {}).catch(() => {});
    await srv.close();
    rmrf(root);
  });
  const getCalls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const call = (sid, tool, args, token) => api('POST', '/api/agent/' + tool, args, sid, token);
  const read = (sid, kind, address, token) => call(sid, 'workflow_read_source', { kind, ...(address ? { address } : {}) }, token);
  const auth = async () => {
    assert.equal((await api('POST', `/api/sessions/${analyst.id}/messages`, { text: '#silent 30000' })).status, 200);
    const lease = await waitFor(async () => {
      srv.flush();
      const current = JSON.parse(fs.readFileSync(path.join(data, 'db.json'))).sessions.find(s => s.id === analyst.id);
      if (current?.status === 'error') {
        const messages = (await api('GET', `/api/sessions/${analyst.id}/messages`)).body;
        assert.fail(messages.findLast(message => message.kind === 'error')?.text || 'Analyst failed to start');
      }
      return current?.mcpLease;
    }, { what: 'limited agent credential' });
    return deriveMcpToken(srv.token, analyst.id, lease.id);
  };
  return { srv, root, coordinator, analyst, draft, getCalls, api, call, read, auth, stateFile };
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
  const tracker = await f.read(f.coordinator.id, 'task');
  assert.equal(tracker.body.address, ticket);
  assert.match(tracker.body.body, /Requirements for widget/);
  const pr = await f.read(f.analyst.id, 'pr', undefined, token);
  assert.equal(pr.body.address, pull);
  assert.equal(pr.body.metadata.state, 'open');
  assert.match(pr.body.body, /Read this PR/);
  const document = await f.read(f.analyst.id, 'document', doc, token);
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
