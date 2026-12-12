import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { runMcpNames } from '../server/launchers.js';
import { gitIn, makeRepo, rmrf, tmpDir, waitFor, waitPidGone } from './helpers.js';

async function setup(t, transport, { defaultMode = 'default', afterMs = 0, teamAccess = false } = {}) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const repo = makeRepo(path.join(projects, 'repo'));
  makeRepo(path.join(projects, 'consumer'));
  const configFile = path.join(temp, 'harness.config.json');
  fs.copyFileSync(new URL('../harness.config.json', import.meta.url), configFile);
  const dataDir = path.join(temp, 'data');
  const log = path.join(temp, 'argv.jsonl');
  const shim = path.join(temp, 'fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const profiles = path.join(temp, 'profiles');
  fs.mkdirSync(profiles);
  fs.writeFileSync(path.join(profiles, 'Explore.md'), '---\napprovalMode: plan\ntools:\n  - read_file\n---\nRead only.');
  fs.writeFileSync(path.join(profiles, 'Research.md'), '---\nrole: researcher\n---\nResearch the assigned question.');
  const userSettingsPath = path.join(temp, 'user.json');
  if (teamAccess) {
    const connections = (names) => Object.fromEntries(names.map(name => [name, { url: 'http://127.0.0.1:1/' + name }]));
    fs.writeFileSync(userSettingsPath, JSON.stringify({ mcpServers: connections(['shared', 'role-denied', 'profile-denied', 'team-denied']) }));
    fs.mkdirSync(path.join(repo, '.gigacode'));
    fs.writeFileSync(path.join(repo, '.gigacode/settings.json'), JSON.stringify({
      mcpServers: connections(['project-mcp', 'project-denied']), mcp: { excluded: ['project-denied'] },
    }));
    gitIn(repo, 'add', '.gigacode/settings.json');
    gitIn(repo, 'commit', '-qm', 'Project MCP settings');
  }
  const configOverrides = {
    defaultAgent: 'fixture', workspaces: { root: projects, repos: ['repo', 'consumer'] },
    mcpServersFrom: null, history: { adopt: false }, integrations: { tasks: { enabled: false } },
    chat: { steerAfterMs: afterMs },
    orchestration: { maxSubagentDepth: 2, subagentRetention: 'keep',
      ...(teamAccess ? { subagentMcpExclude: ['team-denied'], mcpRoleExclude: { solo: ['role-denied'], worker: ['role-denied'] } } : {}) },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: path.resolve(transport === 'acp' ? 'scripts/mock-acp-agent.js' : 'scripts/mock-agent.js'),
      transport, approvalMode: defaultMode, approvalModes: ['plan', 'default', 'auto-edit', 'auto'], modelsDiscovery: null,
      agentsDir: profiles, autoSandbox: null, settings: {
        hooks: { SessionStart: [] }, agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } },
      },
      ...(teamAccess ? { userSettingsPath, allowedTools: ['profile-tool'], mcpExclude: ['profile-denied'], acpClientFs: true } : {}),
      env: { MOCK_AGENT_ARGV_FILE: log, MOCK_AGENT_STATE_DIR: path.join(temp, 'provider') } } },
  };
  const start = () => startServer({ port: 0, dataDir, configFile, configOverrides });
  let srv = await start();
  const api = async (method, endpoint, body, sessionId) => {
    const response = await fetch(srv.url + endpoint, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json',
      ...(sessionId ? { 'x-harness-session': sessionId } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const state = async () => (await api('GET', '/api/state')).body;
  const session = async id => (await state()).sessions.find(s => s.id === id);
  const settle = (id, turn = 1) => waitFor(async () => {
    const s = await session(id);
    return s.turnCount >= turn && s.status !== 'running' && !s.turnClosing && s;
  }, { what: `settled ${id} turn ${turn}` });
  const messages = async id => (await api('GET', `/api/sessions/${id}/messages`)).body;
  const tool = (id, name, args) => api('POST', '/api/agent/' + name, args, id);
  const post = (id, text, clientMessageId, deliveryMode = 'steer') => api('POST', `/api/sessions/${id}/messages`, { text, clientMessageId, deliveryMode });
  const receipt = async (id, key) => (await api('GET', `/api/sessions/${id}/delivery/${key}`)).body.receipt;
  const open = async ({ cwd = repo, prompt, ...fields } = {}) => {
    const r = await api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, ...fields, ...(prompt ? { prompt } : {}) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const { workspaces } = await state();
  const ws = workspaces.find(w => w.name === 'repo');
  const consumer = workspaces.find(w => w.name === 'consumer');
  const routed = async (mode, workspaceIds = [ws.id]) => {
    const s = await open({ cwd: projects, prompt: 'Исправь чтение кеша по описанию, сохрани TTL.', workspaceIds, ...(mode ? { approvalMode: mode } : {}) });
    const done = await settle(s.id);
    assert.ok(done.readOnly && done.routingId, JSON.stringify(done));
    const original = workspaceIds.length > 1 && (await messages(s.id)).find((message) => message.kind === 'user');
    const coverage = original && { requirements: [{ id: 'keep-ttl', criterion: 'Keep TTL', sourceRefs: [{ messageId: original.id, fromLine: 1, toLine: 1 }] }],
      compatibility: { mode: 'independent', reason: 'The reader inspects a separate repository without changing it' } };
    const p = await tool(s.id, 'workflow_prepare', { sources: [], criteria: ['Keep TTL'], workspaceIds, ...(coverage ? { coverage } : {}) });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    return s.id;
  };
  const launch = async (owner, extra = {}) => {
    const r = await tool(owner, 'worker_start', { workspace: ws.id, worktree: 'new-top-level', spec: 'Keep TTL', ...extra });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.id;
  };
  const records = id => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter(row => row.env.HARNESS_SESSION_ID === id) : [];
  const cliMode = row => row.argv[row.argv.indexOf('--approval-mode') + 1];
  const settings = id => JSON.parse(fs.readFileSync(path.join(dataDir, 'runs', id, 'settings.json'), 'utf8'));
  const stop = id => api('POST', `/api/sessions/${id}/stop`);
  async function close() {
    for (const s of (await state()).sessions) if (s.pid && s.status === 'running') {
      await stop(s.id);
      await waitPidGone(s.pid, 4000);
    }
    await srv.close();
  }
  t.after(async () => { await close(); rmrf(temp); });
  const restart = async () => { await close(); srv = await start(); };
  const reopen = async () => { await srv.close(); srv = await start(); };
  const markTechnicalRoute = async (id) => {
    srv.flush();
    await close();
    const file = path.join(dataDir, 'db.json');
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    const saved = db.sessions.find(s => s.id === id);
    saved.routingId = 'technical-route-id';
    saved.grantsOnce = ['one-shot-tool'];
    fs.writeFileSync(file, JSON.stringify(db));
    srv = await start();
  };
  const effectiveMcp = (s) => runMcpNames({ settingsPath: path.join(dataDir, 'runs', s.id, 'settings.json'), cwd: s.cwd, userSettingsPath }).sort();
  const providerPrompts = async id => {
    if (transport === 'headless') return records(id).map(row => row.argv[row.argv.indexOf('-p') + 1]);
    const external = (await session(id)).externalSessionId;
    return JSON.parse(fs.readFileSync(path.join(temp, 'provider', 'acp-' + external + '.json'), 'utf8')).history;
  };
  return { ws, consumer, api, session, state, settle, messages, tool, post, stop, receipt, open, routed, launch, records, cliMode, settings, restart, reopen, providerPrompts, markTechnicalRoute, effectiveMcp };
}

const cliAllowed = (row) => row.argv.flatMap((arg, index) => arg === '--allowed-tools' ? [row.argv[index + 1]] : []);

test('ordinary workers inherit shared permissions while a technical route ID preserves that access', async t => {
  const h = await setup(t, 'headless', { defaultMode: 'auto-edit', teamAccess: true });
  assert.equal((await h.api('PUT', '/api/settings', { permissions: { allowedToolsByWorkspace: { [h.ws.id]: ['project-tool'] } } })).status, 200);
  const owner = await h.open({ approvalMode: 'auto-edit' });
  assert.equal((await h.api('PATCH', '/api/sessions/' + owner.id, { allowedTools: ['parent-only'] })).status, 200);
  await h.markTechnicalRoute(owner.id);
  assert.equal((await h.session(owner.id)).approvalPolicy.scope, 'session');
  assert.equal((await h.post(owner.id, 'Check shared access', 'shared-parent')).status, 200);
  const readyOwner = await h.settle(owner.id);
  assert.equal(readyOwner.status, 'idle', JSON.stringify((await h.messages(owner.id)).filter(m => m.kind === 'error')));
  assert.deepEqual(h.effectiveMcp(readyOwner), ['harness', 'project-mcp', 'shared', 'team-denied']);
  assert.deepEqual(cliAllowed(h.records(owner.id)[0]), ['profile-tool', 'parent-only', 'project-tool', 'one-shot-tool']);

  const task = await h.tool(owner.id, 'task_create', { title: 'Planned board task' });
  assert.equal(task.status, 200, JSON.stringify(task.body));
  const requests = [
    ['worker_start', { task_id: task.body.id, worktree: 'new-child' }, false],
    ['worker_start', { spec: 'Independent check', worktree: 'new-child' }, false],
    ['worker_run', { spec: 'Ordinary research', profile: 'Research', worktree: 'new', background: true }, false],
    ['worker_run', { spec: 'Research for the linked task', profile: 'Research', worktree: 'new', background: true }, true],
  ];
  for (const [tool, args, bindTask] of requests) {
    if (bindTask) assert.equal((await h.api('POST', '/api/sessions/' + owner.id + '/task', { ref: 'FIXTURE-1', rename: false })).status, 200);
    const reply = await h.tool(owner.id, tool, args);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const child = await h.settle(reply.body.id ?? reply.body.sessionId);
    assert.equal(child.parentId, owner.id);
    assert.equal(child.approvalMode, 'auto-edit');
    assert.ok(!child.readOnly);
    assert.deepEqual(h.effectiveMcp(child), ['harness', 'project-mcp', 'shared']);
    if (tool === 'worker_start') {
      assert.deepEqual(cliAllowed(h.records(child.id)[0]), []);
      assert.ok(h.settings(child.id).tools.exclude.includes('run_shell_command'));
    } else assert.deepEqual(cliAllowed(h.records(child.id)[0]), ['profile-tool', 'project-tool']);
  }
});

test('a technical route ID preserves ordinary ACP write confirmation', async t => {
  const h = await setup(t, 'acp', { teamAccess: true });
  const chat = await h.open({ approvalMode: 'default' });
  await h.markTechnicalRoute(chat.id);
  assert.equal((await h.post(chat.id, 'Write the fixture #perm', 'technical-route-write')).status, 200);
  const pending = await waitFor(async () => (await h.messages(chat.id)).find(m => m.kind === 'permission' && !m.permission.resolved),
    { what: 'ordinary ACP write confirmation' });
  assert.equal((await h.api('POST', '/api/sessions/' + chat.id + '/permission', { permissionId: pending.permission.id, optionId: 'allow' })).status, 200);
  await h.settle(chat.id);
  assert.equal(fs.readFileSync(path.join(chat.cwd, 'out.txt'), 'utf8'), 'ok\n');
});

test('headless: server restart preserves the tracked running tool and its queued correction', async t => {
  const h = await setup(t, 'headless');
  const chat = await h.open();
  await h.post(chat.id, '#effecttool', 'reattach-before-cut');
  await waitFor(async () => (await h.messages(chat.id)).some(m => m.tool?.id === 'effect_1' && m.tool.status === 'running'));
  await h.post(chat.id, 'Уточнение сохранено на диске', 'reattach-correction', 'queue');
  await h.reopen();
  await waitFor(async () => (await h.receipt(chat.id, 'reattach-correction'))?.state === 'completed');
  assert.equal((await h.receipt(chat.id, 'reattach-before-cut')).state, 'completed');
  assert.equal(fs.readFileSync(path.join(chat.cwd, 'effect-tool.log'), 'utf8'), 'once\n');
  assert.equal((await h.messages(chat.id)).filter(m => m.clientMessageId === 'reattach-correction').length, 1);
});

for (const transport of ['headless', 'acp']) {
  for (const mode of ['default steer', 'explicit cut', 'queue/send interrupt']) test(`${transport}: ${mode} preserves a mutating tool and delivers the exact input once`, async t => {
    const interrupt = mode !== 'default steer';
    const h = await setup(t, transport);
    const chat = await h.open();
    const url = `/api/sessions/${chat.id}/messages`;
    const initial = { text: '#effecttool', clientMessageId: 'effect-initial' };
    assert.equal((await h.api('POST', url, initial)).status, 200);
    await waitFor(async () => (await h.messages(chat.id)).some(m => m.tool?.id === 'effect_1' && m.tool.status === 'running'));
    await h.post(chat.id, 'Обычная очередь', 'effect-queued', 'queue');
    const text = 'Уточнение  с точным текстом\nи переносом строки.';
    const command = { text, clientMessageId: 'effect-change', ...(mode === 'explicit cut' ? { cut: true } : {}) };
    const accepted = await h.api('POST', url, command);
    assert.equal(accepted.body.receipt?.state, 'queued', JSON.stringify(accepted.body));
    assert.equal((await h.api('POST', url, command)).body.receipt.id, accepted.body.receipt.id);
    assert.equal((await h.session(chat.id)).queue[0].clientMessageId, command.clientMessageId);
    if (mode === 'queue/send interrupt') {
      assert.equal((await h.api('POST', `/api/sessions/${chat.id}/queue/send`, { interrupt: true })).status, 200);
    }
    await waitFor(async () => (await h.receipt(chat.id, command.clientMessageId))?.state === 'completed');
    const messages = await h.messages(chat.id);
    assert.equal(fs.readFileSync(path.join(chat.cwd, 'effect-tool.log'), 'utf8'), 'once\n');
    assert.equal(messages.filter(m => m.clientMessageId === command.clientMessageId).length, 1);
    const effect = messages.find(m => m.tool?.id === 'effect_1')?.tool;
    assert.equal(effect?.status, 'ok');
    assert.ok(effect.durationMs > 0);
    assert.equal(effect.exitCode, undefined, 'this fixture reports completion without a process exit code');
    assert.equal((await h.receipt(chat.id, initial.clientMessageId)).state, interrupt ? 'unknown_delivery' : 'completed');
    const prompts = await h.providerPrompts(chat.id);
    const delivered = prompts.filter(input => input?.includes(text));
    assert.equal(delivered.length, 1, JSON.stringify(prompts));
    if (interrupt) assert.match(delivered[0], /сверь[\s\S]*не повторяй/i);
    assert.ok(messages.find(m => m.clientMessageId === command.clientMessageId).turn > 1);
  });
}

for (const transport of ['headless', 'acp']) test(`${transport}: sendQueue targets one pending correction and fences retries`, async t => {
  const h = await setup(t, transport);
  const chat = await h.open();
  const route = `/api/sessions/${chat.id}`;
  await h.post(chat.id, '#effecttool', 'target-run');
  await waitFor(async () => (await h.messages(chat.id)).some(m => m.tool?.id === 'effect_1' && m.tool.status === 'running'));
  const first = (await h.post(chat.id, 'Первое уточнение', 'target-first')).body.receipt;
  const removed = (await h.post(chat.id, 'Снятое уточнение', 'target-removed')).body.receipt;
  const chosen = (await h.post(chat.id, 'Выбранное уточнение', 'target-chosen')).body.receipt;
  const request = targetId => h.api('POST', route + '/queue/send', { interrupt: true, targetId, expectedTurn: 1 });
  assert.equal((await request(removed.id)).status, 200);
  assert.equal((await h.api('DELETE', route + '/queue/' + removed.id)).status, 200);
  assert.equal((await request(removed.id)).status, 409);
  assert.equal((await request(chosen.id)).status, 200);
  assert.equal((await request(chosen.id)).status, 200);
  assert.equal((await request(first.id)).status, 409);
  assert.equal((await h.session(chat.id)).queue[0].id, chosen.id);
  assert.equal((await h.receipt(chat.id, 'target-chosen')).state, 'queued');
  assert.equal((await h.providerPrompts(chat.id)).length, 1);
  await waitFor(async () => (await h.receipt(chat.id, 'target-first'))?.state === 'completed');
  const inputs = (await h.messages(chat.id)).filter(m => m.kind === 'user');
  assert.deepEqual(inputs.map(m => m.clientMessageId), ['target-run', 'target-chosen', 'target-first']);
  assert.equal(inputs[1].turn, 2);
  assert.equal(inputs[2].turn, 3);
  assert.equal((await request(chosen.id)).status, 409);
  assert.equal(fs.readFileSync(path.join(chat.cwd, 'effect-tool.log'), 'utf8'), 'once\n');
  const prompts = await h.providerPrompts(chat.id);
  assert.equal(prompts.length, 3);
  assert.match(prompts[1], /Выбранное уточнение/);
  assert.match(prompts[1], /сверь[\s\S]*не повторяй/i);
});

for (const transport of ['headless', 'acp']) test(`${transport}: routed coordinator stays restricted and its writer inherits the trusted mode across turns and restart`, async t => {
  const h = await setup(t, transport, { defaultMode: 'auto' });
  const owner = await h.routed(transport === 'headless' ? 'auto' : undefined);
  assert.equal(h.cliMode(h.records(owner)[0]), 'default');
  assert.ok(h.settings(owner).tools.exclude.includes('run_shell_command'));
  const writer = await h.launch(owner, { task: true });
  const first = await h.settle(writer);
  assert.equal(first.approvalMode, 'auto');
  assert.equal(h.cliMode(h.records(writer)[0]), 'default');
  assert.ok(h.settings(writer).tools.exclude.includes('run_shell_command'));
  const area = await h.tool(writer, 'workspace_ops', { action: 'areas' });
  assert.equal(area.body.access, 'writer', JSON.stringify(area.body));
  assert.equal((await h.tool(writer, 'workspace_ops', { action: 'write', path: 'fixed.txt', text: 'scoped' })).status, 200);
  assert.equal(fs.readFileSync(path.join(first.cwd, 'fixed.txt'), 'utf8'), 'scoped');
  assert.equal(fs.existsSync(path.join(h.ws.path, 'fixed.txt')), false);
  assert.ok(!h.settings(writer).disableAllHooks);
  assert.deepEqual(h.settings(writer).hooks, { SessionStart: [] });
  assert.equal((await h.post(writer, 'Extra check', 'writer-warm')).status, 200);
  await h.settle(writer, 2);
  assert.equal(h.records(writer).length, transport === 'acp' ? 1 : 2);
  if (transport === 'acp') assert.equal((await h.session(writer)).pid, first.pid);
  await h.restart();
  assert.equal((await h.post(writer, 'Check after restart', 'writer-restart')).status, 200);
  await h.settle(writer, 3);
  assert.equal(h.cliMode(h.records(writer).at(-1)), 'default');
  assert.equal((await h.session(writer)).approvalMode, 'auto');
  assert.equal((await h.tool(writer, 'workspace_ops', { action: 'areas' })).body.access, 'writer');
  assert.equal((await h.receipt(writer, 'writer-restart')).state, 'completed');
});

for (const transport of ['headless', 'acp']) test(`${transport}: ordinary steer releases a late Harness wait without killing the provider turn`, async t => {
  const h = await setup(t, transport, { afterMs: 1800 });
  const owner = (await h.open({ prompt: transport === 'acp' ? '#slow' : '#hang 4500' })).id;
  await waitFor(async () => (await h.messages(owner)).some(m => m.kind === 'assistant' && m.turn === 1), { what: 'the active provider emitted output' }).catch(async error => {
    const s = await h.session(owner);
    throw new Error(`${error.message}: status=${s.status}, phase=${s.phase}, preview=${s.preview}`);
  });
  assert.equal((await h.post(owner, 'Ordinary correction', 'safe-steer')).body.receipt.state, 'queued');
  const kid = await h.tool(owner, 'worker_run', { spec: transport === 'acp' ? '#slow' : '#hang 7000', profile: 'Explore' });
  assert.equal(kid.status, 200, JSON.stringify(kid.body));
  assert.equal((await h.session(kid.body.sessionId)).awaitedBy, owner);
  // A wall-clock correction must not swallow the one-shot wait release.
  const now = Date.now;
  const clock = transport === 'acp' && t.mock.method(Date, 'now', () => now() - 500);
  try { await waitFor(async () => !(await h.session(kid.body.sessionId)).awaitedBy, { timeout: 3500 }); }
  finally { if (clock) clock.mock.restore(); }
  await h.settle(owner, 2);
  const messages = await h.messages(owner);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.turn === 1 && (transport === 'acp' ? (m.text.match(/ slow/g) || []).length === 20 : /Done\./.test(m.text))),
    JSON.stringify(messages.filter(m => m.turn === 1).map(m => [m.kind, m.text])));
  assert.equal((await h.receipt(owner, 'safe-steer')).state, 'completed');
  assert.equal((await h.post(owner, 'Ordinary correction', 'safe-steer')).body.receipt.state, 'completed');
  assert.equal((await h.messages(owner)).filter(m => m.clientMessageId === 'safe-steer').length, 1);
});


test('approved writer and read-only node keep separate policies in an admitted plan', async t => {
  const h = await setup(t, 'headless', { teamAccess: true });
  assert.equal((await h.api('PUT', '/api/settings', { permissions: { allowedToolsByWorkspace: {
    [h.ws.id]: ['project-tool'], [h.consumer.id]: ['unavailable-to-reader'],
  } } })).status, 200);
  const owner = await h.routed('auto', [h.ws.id, h.consumer.id]);
  await h.restart();
  const result = await h.tool(owner, 'submit_plan', { nodes: [
    { id: 'writer', workspaceId: h.ws.id, access: 'write', goal: 'Implement fallback\n#hang 15000', acceptance: ['Keep TTL'], requirementIds: ['keep-ttl'] },
    { id: 'reader', workspaceId: h.consumer.id, access: 'read', goal: 'Inspect the consumer\n#hang 15000', acceptance: ['Evidence'], profile: 'Explore' },
  ] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const launched = await waitFor(async () => {
    const nodes = (await h.tool(owner, 'plan_status', {})).body.nodes;
    return nodes.every(n => n.sessionId && h.records(n.sessionId).length) && nodes;
  });
  const [writer, reader] = await Promise.all(['writer', 'reader'].map(id => h.session(launched.find(n => n.id === id).sessionId)));
  assert.equal(writer.approvalMode, 'auto');
  assert.equal(h.cliMode(h.records(writer.id)[0]), 'default');
  assert.deepEqual(h.effectiveMcp(writer), ['harness', 'project-mcp', 'shared']);
  assert.deepEqual(cliAllowed(h.records(writer.id)[0]), []);
  assert.ok(h.settings(writer.id).tools.exclude.includes('run_shell_command'));
  assert.equal(reader.readOnly, true);
  assert.equal(h.cliMode(h.records(reader.id)[0]), 'default');
  assert.deepEqual(h.effectiveMcp(reader), ['harness']);
  assert.ok(!cliAllowed(h.records(reader.id)[0]).includes('unavailable-to-reader'));
  const writerArea = await h.tool(writer.id, 'workspace_ops', { action: 'areas' });
  const readerArea = await h.tool(reader.id, 'workspace_ops', { action: 'areas' });
  assert.equal(writerArea.body.access, 'writer', JSON.stringify(writerArea.body));
  assert.equal(readerArea.body.access, 'read-only', JSON.stringify(readerArea.body));
  assert.equal((await h.tool(reader.id, 'workspace_ops', { action: 'write', path: 'blocked.txt', text: 'must not write' })).status, 403);
});

test('a user lowering the routed grant survives restart, and worker arguments cannot widen it or move its cwd', async t => {
  const h = await setup(t, 'headless', { defaultMode: 'auto' });
  const owner = await h.routed('auto');
  const policy = (await h.session(owner)).approvalPolicy;
  assert.equal(policy.scope, 'delegated');
  assert.equal(policy.requested, 'auto');
  assert.equal(policy.mode, 'default');
  assert.equal((await h.api('PATCH', `/api/sessions/${owner}`, { approvalMode: 'auto-edit' })).status, 200);
  assert.equal((await h.session(owner)).approvalPolicy.requested, 'auto-edit');
  assert.equal((await h.api('PATCH', `/api/sessions/${owner}`, { approvalMode: 'default' })).status, 200);
  await h.restart();
  const invalid = await h.tool(owner, 'worker_start', { workspace: h.ws.id, worktree: 'new-top-level',
    spec: 'Keep TTL', approvalMode: 'auto', cwd: h.consumer.path, delegatedMode: 'auto' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.execution, 'not_executed');
  const workerId = await h.launch(owner, { approvalMode: 'auto' });
  const worker = await h.settle(workerId);
  assert.equal(worker.approvalMode, 'default');
  assert.equal(worker.workspaceId, h.ws.id);
  assert.notEqual(worker.cwd, h.consumer.path);
  assert.equal(h.cliMode(h.records(workerId)[0]), 'default');
});

test('a read-only profile cannot widen a nested MCP worker even when the owner chose full access', async t => {
  const h = await setup(t, 'headless');
  const owner = (await h.open({ approvalMode: 'auto', prompt: 'Check the environment.' })).id;
  await h.settle(owner);
  const reader = await h.tool(owner, 'worker_run', { spec: 'Look only', profile: 'Explore', approvalMode: 'auto', background: true });
  assert.equal(reader.status, 200, JSON.stringify(reader.body));
  const parent = await h.settle(reader.body.sessionId);
  assert.equal(parent.readOnly, true);
  assert.equal(h.cliMode(h.records(parent.id)[0]), 'default');
  const edit = await h.api('PATCH', `/api/sessions/${parent.id}`, { approvalMode: 'auto' });
  assert.equal(edit.status, 409);
  assert.equal((await h.session(parent.id)).approvalMode, 'default');
  const worker = await h.tool(parent.id, 'worker_run', { spec: 'Search', approvalMode: 'auto', background: true });
  assert.equal(worker.status, 200, JSON.stringify(worker.body));
  const child = await h.settle(worker.body.sessionId);
  assert.equal(child.readOnly, true);
  assert.equal(h.cliMode(h.records(child.id)[0]), 'default');
  const beyondQuota = await h.tool(child.id, 'worker_run', { spec: 'Another level', background: true });
  assert.equal(beyondQuota.status, 409);
});

for (const transport of ['headless', 'acp']) test(`${transport}: unknown steer receipt is fenced across a restart`, async t => {
  const h = await setup(t, transport);
  const { id } = await h.open({ prompt: 'Check the environment.' });
  await h.settle(id);
  const key = 'unknown-steer';
  const text = transport === 'acp' ? '#die' : '#crash';
  assert.equal((await h.post(id, text, key)).status, 200);
  await waitFor(async () => (await h.receipt(id, key))?.state === 'unknown_delivery');
  const launched = h.records(id).length;
  await h.restart();
  assert.equal((await h.post(id, text, key)).body.receipt.state, 'unknown_delivery');
  assert.equal((await h.api('DELETE', `/api/sessions/${id}/delivery/${key}`)).status, 409);
  assert.equal((await h.messages(id)).filter(m => m.clientMessageId === key).length, 1);
  assert.equal(h.records(id).length, launched);
});
