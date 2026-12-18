import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOrchestration } from '../server/orchestration.js';
import { projectAccess } from '../server/project-hooks.js';
import { createWorkRouting } from '../server/work-routing.js';

// Exercise the scoped dispatcher with an in-memory WorkRun. No provider, Git or MCP connection.
function fixture(t) {
  const root = path.join(os.tmpdir(), 'inspect-' + randomUUID());
  t.mock.method(os, 'homedir', () => root);
  for (const key of ['CONSOLE_MCP_SETTINGS', 'HARNESS_MCP_SECRETS', 'CONSOLE_MCP_SECRETS']) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => { if (saved !== undefined) process.env[key] = saved; });
  }
  const cwd = path.join(root, 'projects');
  const workspaces = [
    { id: 'root', kind: 'root', path: cwd },
    { id: 'api', isGit: false, name: 'API', path: path.join(cwd, 'api') },
    { id: 'outside', isGit: true, path: path.join(root, 'elsewhere') },
  ];
  const run = { id: 'run', owner: 'lead', rootId: 'root', state: 'ready', strategy: 'inspect', executionMode: 'solo',
    preference: 'adaptive', assessmentPending: true, workspaceIds: [], revision: 1, requests: [] };
  const lead = { id: 'lead', kind: 'chat', agent: 'demo', launcherId: 'gigacode', cwd, workspaceId: 'root', atRoot: true,
    role: 'coordinator', routingId: run.id, workRoute: run, readOnly: true, status: 'running', turnCount: 1,
    approvalMode: 'default', delegatedApprovalMode: 'auto', mcpLease: { id: 'attempt' },
    mcpStatus: [{ name: 'catalog0', status: 'connected', listed: ['validateSpec'] }] };
  const config = { root, dataDir: root, orchestration: { strategy: 'adaptive' },
    agents: { demo: { launcher: 'gigacode', userSettingsPath: path.join(root, 'settings.json') } },
    agentMcpServers: Object.fromEntries(Array.from({ length: 9 }, (_, i) =>
      ['catalog' + i, { url: 'https://private.invalid/' + i, env: { KEY: 'private-test-value' } }])) };
  const db = { workspaces, workRuns: { run }, sessions: [lead], tasks: [], notifications: [], prefs: {} };
  const store = { db, dataDir: root, save() {}, commitDb() {} };
  const messages = [{ kind: 'user', from: 'user', id: 'initial', turn: 1, text: 'Собери спецификацию без правки исходников' }];
  const sessions = {
    hooks: {},
    find: id => db.sessions.find(s => s.id === id),
    chatAccess: actor => projectAccess(db, actor.workspaceId),
    children: () => [],
    messages: () => messages,
  };
  const routing = createWorkRouting({ store, sessions, config });
  const api = createOrchestration({ config, store, sessions, routing, tasks: { find() {} }, bus: { send() {} } });
  t.after(() => api.closeWaits());
  const inspect = (args, scoped = true) => api.call('inspect_context', args, lead.id, scoped);
  return { api, lead, run, messages, config, db, inspect };
}

test('a repeated heavy catalogue is compact within one MCP turn, with full expansion on demand', async t => {
  const { inspect, lead, api, run, messages } = fixture(t);
  const query = { include_facilities: true };
  const first = await inspect(query);
  assert.equal(first.facilities.mcp.length, 9);
  assert.doesNotMatch(JSON.stringify(first), /private\.invalid|private-test-value/);
  const size = value => Buffer.byteLength(JSON.stringify(value));
  let bytes = size(first);
  for (let i = 1; i < 17; i++) {
    const repeated = await inspect(query);
    bytes += size(repeated);
    assert.equal(repeated.facilities.unchanged, true);
    assert.equal(repeated.facilities.factId, first.facilities.factId);
    assert.equal(repeated.facilities.mcp, undefined);
    assert.match(repeated.facilities.expand, /full_facilities/);
    assert.deepEqual(repeated.workRun, first.workRun);
  }
  t.diagnostic(`17 calls, JSON UTF-8 bytes: ${size(first) * 17} full, ${bytes} with repeats`);
  assert.ok(bytes < size(first) * 17 / 2);
  assert.deepEqual(await inspect({ ...query, full_facilities: true, known_fact: first.facilities.factId }), first);
  assert.equal(api.sessionFacilities(lead).mcp.length, 9);
  assert.equal((await inspect(query, false)).facilities.mcp.length, 9);
  run.assessmentPending = false;
  messages.push({ kind: 'user', from: 'user', id: 'later', turn: 1, text: 'Учти второй сервис' });
  lead.report = { status: 'working', summary: 'Updated' };
  const latest = await inspect({ ...query, known_fact: first.facilities.factId });
  assert.equal(latest.workRun.assessmentPending, false);
  assert.equal(latest.sessions[0].report.summary, 'Updated');
  assert.equal(latest.briefSources.at(-1).messageId, 'later');
});

test('ordinary chats and workers can expand the unchanged catalogue without losing tools', async t => {
  const { inspect, lead, db } = fixture(t);
  const query = { include_facilities: true };
  for (const role of ['solo', 'worker']) {
    Object.assign(lead, { atRoot: false, routingId: null, workRoute: null, role, workspaceId: 'api',
      cwd: db.workspaces[1].path, readOnly: false, mcpLease: { id: 'attempt-' + role } });
    const first = (await inspect(query)).facilities;
    const second = (await inspect({ ...query, known_fact: first.factId })).facilities;
    assert.equal(first.mcp.length, 9);
    assert.equal(second.unchanged, true);
    assert.equal(second.factId, first.factId);
    assert.match(second.expand, /full_facilities/);
    const full = (await inspect({ ...query, full_facilities: true })).facilities;
    assert.deepEqual(full, first);
    assert.equal((await inspect(query, false)).facilities.mcp.length, 9);
    assert.equal((await inspect({ mcp_query: 'validateSpec' })).facilities.mcp[0].name, 'catalog0');
    lead.turnCount++;
    assert.deepEqual((await inspect(query)).facilities.mcp, first.mcp);
  }
});

test('catalogue changes, scopes, attempts and turns invalidate compact replies', async t => {
  const { inspect, lead, config, db } = fixture(t);
  const query = { include_facilities: true };
  const full = async (args = query) => {
    const { facilities } = await inspect(args);
    assert.ok(facilities.mcp?.length);
    assert.equal(facilities.unchanged, undefined);
    return facilities;
  };
  const initial = await full();
  const preview = await full({ workspace_id: 'api', read_only: true });
  assert.equal(preview.preview, true);
  assert.equal(preview.mcp[0].direct, false);
  assert.notEqual(initial.factId, preview.factId);
  assert.equal((await inspect(query)).facilities.unchanged, true);
  assert.equal((await inspect({ workspace_id: 'api', read_only: true })).facilities.unchanged, true);
  const observed = (await inspect({ mcp_query: 'validateSpec' })).facilities;
  assert.deepEqual(observed.mcp[0].observedTools, ['mcp__catalog0__validateSpec']);
  lead.mcpStatus[0].listed = ['validateOther'];
  assert.equal((await inspect({ mcp_query: 'validateSpec' })).facilities.catalogMatch, false);
  config.mcpDisabled = ['catalog0'];
  const denied = await full();
  assert.equal(denied.mcp[0].direct, false);
  assert.notEqual(denied.factId, initial.factId);
  config.mcpDisabled = [];
  assert.equal((await full()).mcp[0].direct, true);
  await full({ known_fact: denied.factId }); // explicit mismatch cannot be suppressed by automatic repeats
  lead.mcpStatus[0].status = 'failed';
  assert.equal((await full()).mcp[0].connectionState, 'failed');
  lead.turnCount++;
  const nextTurn = await full();
  lead.mcpLease = { id: 'another-attempt' };
  const resumed = await full({ known_fact: nextTurn.factId });
  assert.notEqual(resumed.factId, nextTurn.factId);
  db.prefs.workAreaByWorkspace = { api: 'Contracts' };
  const area = await full({ workspace_id: 'api', read_only: true });
  db.prefs.workAreaByWorkspace.api = 'Documentation';
  const changed = await full({ workspace_id: 'api', read_only: true, known_fact: area.factId });
  assert.equal(changed.workArea, 'Documentation');
  assert.notEqual(changed.factId, area.factId);
});

test('root denials communicate only safe reasons and a usable next step without granting access', async t => {
  const { inspect, lead, run } = fixture(t);
  const rejects = (args, status, match) => assert.rejects(inspect(args), err => {
    assert.equal(err.status, status);
    assert.equal(err.details?.code, status === 403 ? 'ACCESS_DENIED' : 'ADMISSION_REJECTED');
    assert.equal(err.details.tool, 'inspect_context');
    assert.equal(err.details.execution, 'not_executed');
    assert.match(err.details.hint, match);
    assert.doesNotMatch(JSON.stringify(err.details) + err.message, /outside|not-a-project|private\.invalid|private-test-value/);
    return true;
  });
  await rejects({ include_git: true }, 403, /проекта/);
  await rejects({ include_checks: true }, 403, /проекта/);
  await rejects({ include_checks: true, workspace_id: 'api' }, 400, /отдельно/);
  await rejects({ workspace_id: 'root' }, 404, /workspace_list/);
  await rejects({ workspace_id: 'not-a-project' }, 404, /workspace_list/);
  await rejects({ workspace_id: 'api', role: 'reviewer', read_only: false }, 409, /read_only:true/);
  await rejects({ workspace_id: 'api', agent: 'not-an-agent' }, 404, /agent/);
  await rejects({ assignment_node: 'not-a-node' }, 403, /план/);
  await rejects({ workspace_id: 'outside', full_facilities: true }, 403, /workspaceIds/);
  const query = { workspace_id: 'api', read_only: true };
  const previous = (await inspect(query)).facilities;
  run.workspaceIds = ['outside'];
  await rejects({ ...query, known_fact: previous.factId }, 403, /workspaceIds/);
  run.workspaceIds = [];
  assert.equal((await inspect(query)).facilities.mcp.length, 9);
  lead.workAssessment = { turn: lead.turnCount, result: { state: 'selection_required' } };
  await rejects({ ...query, full_facilities: true }, 403, /include_facilities/);
  await assert.rejects(inspect(query), /Выбор работы/);
  delete lead.workAssessment;
  run.strategy = 'direct';
  await rejects({ workspace_id: 'api', read_only: false }, 409, /read_only:true/);
  assert.equal((await inspect({ include_facilities: true })).facilities.preview, false);
  assert.equal(lead.readOnly, true);
});

test('root catalogue queries retain current MCP and skill results without opening a project', async t => {
  const { inspect, lead, api } = fixture(t);
  lead.providerCommands = { turn: 1, names: Array.from({ length: 40 }, (_, i) => 'example:long-catalogue-command-' + i) };
  const query = { mcp_query: 'validateSpec', skill_query: '*', skill_offset: 0, include_git: true, include_checks: true };
  for (const extra of [{ workspace_id: 'api' }, { role: 'worker' }, { agent: 'demo' }, { check_paths: ['outside'] }]) {
    await assert.rejects(inspect({ ...query, ...extra }), e => [400, 403].includes(e.status));
  }
  await assert.rejects(api.call('inspect_context', query, lead.id, true, () => false), { status: 403 });
  const first = await inspect(query);
  assert.deepEqual(first.unavailable, ['git', 'checks']);
  assert.deepEqual(first.matchingSkills, []);
  assert.deepEqual(first.facilities.mcp[0].observedTools, ['mcp__catalog0__validateSpec']);
  assert.equal(first.facilities.unchanged, undefined);
  assert.equal(first.checks, undefined);
  assert.equal(first.git, undefined);
  assert.equal(first.sessions, undefined);
  assert.equal((await inspect(query)).facilities.unchanged, true);
});

test('a focused search preserves the observed tool and next action even with a large catalogue', async t => {
  const { inspect, lead } = fixture(t);
  lead.providerCommands = { turn: 1, names: Array.from({ length: 40 }, (_, i) => 'example:long-catalogue-command-' + i) };
  const query = { mcp_query: 'validateSpec' };
  const first = (await inspect(query)).facilities;
  const repeat = (await inspect(query)).facilities;
  assert.equal(repeat.unchanged, true);
  assert.equal(repeat.commands, undefined);
  assert.deepEqual(repeat.mcp, first.mcp);
  assert.equal(repeat.next, first.next);
  assert.deepEqual(repeat.mcp[0].observedTools, ['mcp__catalog0__validateSpec']);
  const negative = { mcp_query: 'not-listed' };
  await inspect(negative);
  const missing = (await inspect(negative)).facilities;
  assert.equal(missing.catalogMatch, false);
  assert.equal(missing.blocked, false);
  assert.match(missing.next, /без mcp_query/);
});

test('blocked discovery stays compact but expandable; failed requests do not count as a delivered fact', async t => {
  const { inspect, lead, config, api } = fixture(t);
  const query = { include_facilities: true };
  let active = true;
  const revoked = api.call('inspect_context', query, lead.id, true, () => active);
  active = false;
  await assert.rejects(revoked, { status: 403 });
  await assert.rejects(inspect({ ...query, task_id: 'stranger' }), { status: 403 });
  assert.equal((await inspect(query)).facilities.mcp.length, 9);
  config.mcpDisabled = ['catalog0'];
  const blocked = { mcp_query: 'catalog0' };
  const initial = (await inspect(blocked)).facilities;
  assert.equal(initial.blocked, true);
  const again = (await inspect(blocked)).facilities;
  assert.equal(again.unchanged, true);
  assert.equal(again.reason, initial.reason);
  assert.deepEqual((await inspect({ ...blocked, full_facilities: true })).facilities, initial);
  lead.mcpLease = null;
  assert.equal((await inspect(query)).facilities.mcp.length, 9);
  assert.equal((await inspect(query)).facilities.mcp.length, 9);
});

test('ordinary project chats and passive discovery retain their existing full catalogue', async t => {
  const { api, lead, db } = fixture(t);
  const project = { ...lead, id: 'local', cwd: db.workspaces[1].path, workspaceId: 'api', atRoot: false, role: 'solo',
    routingId: null, workRoute: null, readOnly: false };
  db.sessions.push(project);
  const query = { include_facilities: true };
  const call = (args = query) => api.call('inspect_context', args, project.id, true);
  const first = await call();
  assert.deepEqual(await call(), first);
  assert.equal((await call({ known_fact: first.facilities.factId })).facilities.unchanged, true);
  assert.deepEqual(await call({ full_facilities: true }), first);
  assert.equal(api.sessionFacilities(lead).mcp.length, 9);
  const root = await api.call('inspect_context', query, lead.id, true);
  assert.equal(root.facilities.mcp.length, 9);
  assert.notEqual(root.facilities.factId, first.facilities.factId);
  await assert.rejects(call({ full_facilities: 'true' }), { status: 400 });
});
