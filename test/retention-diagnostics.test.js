import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CODE_ROOT, loadConfig } from '../server/config.js';
import { startServer } from '../server/index.js';
import { retainedWorkSessions } from '../server/session-retention.js';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';

test('retention defaults to seven days of inactivity and preserves explicit ageing on upgrade', async (t) => {
  const h = await startTestServer();
  t.after(() => h.close());
  const settings = () => h.api('GET', '/api/settings');
  assert.deepEqual((await settings()).body.sessions, { autoArchiveDays: 7, purgeArchivedDays: 0 });
  assert.equal((await h.api('PUT', '/api/settings', { sessions: { purgeArchivedDays: 42 } })).status, 200);
  assert.equal((await h.api('PUT', '/api/settings', { sessions: { autoArchiveDays: 3 } })).status, 200);
  const loaded = loadConfig({ configFile: h.configFile, dataDir: h.dataDir });
  assert.deepEqual(loaded.sessions, { autoArchiveDays: 3, purgeArchivedDays: 42 });
  assert.equal((await h.api('PUT', '/api/settings', { sessions: { purgeArchivedDays: null } })).body.sessions.purgeArchivedDays, 0);
});

test('one protection set covers a WorkRun tree, checks, SDD handoff, questions and queues', () => {
  const sessions = [
    { id: 'lead' },
    { id: 'writer', parentId: 'lead', archived: true },
    { id: 'sub', parentId: 'writer', archived: true },
    { id: 'checked', archived: true },
    { id: 'sdd-owner' },
    { id: 'sdd-child', sddParticipant: { owner: 'sdd-owner' }, archived: true },
    { id: 'handoff' },
    { id: 'implementation', queue: [{ id: 'q' }] },
    { id: 'question', pendingQuestion: { id: 'p' } },
    { id: 'queued', queue: [{ id: 'q2' }] },
    { id: 'done' },
  ];
  const held = retainedWorkSessions({
    sessions, tasks: [{ status: 'done', checks: { state: 'interrupted', workerSessionId: 'checked' } }],
    workRuns: { active: { state: 'ready', strategy: 'delegate', owner: 'lead' }, completed: { state: 'cancelled', owner: 'done' } },
    sddCycles: { 'sdd-owner': { phase: 'launching', childId: 'sdd-child' }, handoff: { phase: 'done', implementationId: 'implementation' } },
  });
  assert.deepEqual([...held].sort(), sessions.filter((s) => s.id !== 'done').map((s) => s.id).sort());
});

test('diagnostics is authenticated, leaves providers idle, and reports only allowed facts', async (t) => {
  const secretDir = tmpDir('synthetic-private-diagnostics-');
  t.after(() => rmrf(secretDir));
  const privatePath = path.join(secretDir, 'private-project-folder');
  fs.mkdirSync(privatePath);
  const syntheticText = 'private-content-sentinel-that-must-not-be-exported';
  const h = await startTestServer({
    mcpServers: { 'private-provider-sentinel': { command: 'invalid-private-command' } },
    mcpSecretsFile: path.join(secretDir, 'private-secrets-file'),
    agents: { 'private-profile-sentinel': { launcher: 'gigacode', enabled: false } },
  });
  t.after(() => h.close());
  assert.equal((await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: privatePath, title: syntheticText })).status, 200);
  const receipts = path.join(h.dataDir, 'integration-receipts');
  fs.mkdirSync(receipts);
  fs.writeFileSync(path.join(receipts, '1'.repeat(64) + '.pending'), JSON.stringify({ operation: syntheticText, target: privatePath }));
  const r = await h.api('GET', '/api/diagnostics');
  assert.equal(r.status, 200);
  assert.equal(r.body.gigacode.auth, 'unknown');
  assert.equal(r.body.gigacode.transport, 'unknown');
  assert.equal(r.body.mcp.agentOnly >= 1, true);
  assert.equal(r.body.errors.unknownExternalResults, 1);
  assert.equal(r.body.sources.configuration, 'explicit-file');
  assert.equal(r.body.sources.credentials, 'configured-file');
  assert.equal((await h.api('GET', '/api/diagnostics', undefined, { 'x-harness-token': 'invalid' })).status, 401);
  const serialized = JSON.stringify(r.body);
  for (const forbidden of [secretDir, privatePath, syntheticText, 'private-provider-sentinel', 'private-secrets-file', 'private-profile-sentinel']) {
    assert.ok(!serialized.includes(forbidden));
  }
});

test('startup keeps existing transcripts and workspace registration and holds unknown work despite autoResume', async (t) => {
  const dir = tmpDir('retention-restart-');
  t.after(() => rmrf(dir));
  const dataDir = path.join(dir, 'data');
  const workspace = path.join(dir, 'project');
  const configFile = path.join(dir, 'config.json');
  fs.mkdirSync(path.join(dataDir, 'transcripts'), { recursive: true });
  fs.mkdirSync(workspace);
  fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
  const old = Date.now() - 60 * 86400000;
  const chat = (id, patch) => ({ id, kind: 'chat', title: id, agent: 'mock', launcherId: 'mock', cwd: workspace,
    workspaceId: 'w_keep', status: 'idle', role: 'solo', queue: [], createdAt: old, lastActivityAt: old, ...patch });
  const queued = { id: 'q_keep', text: 'synthetic queued input', from: 'user', at: old };
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({
    seq: { task: 1 }, workspaces: [{ id: 'w_keep', name: 'project', path: workspace }], notifications: [],
    sessions: [chat('s_archive', { archived: true, archivedAt: old }),
      chat('s_tool', { status: 'running', turnCount: 1, queue: [queued], lastEventKind: 'tool_running' }),
      chat('s_stopped', { status: 'running', stopping: true, queue: [queued] }),
      chat('s_checked', { archived: true, archivedAt: old })],
    tasks: [{ id: 'T-1', title: 'check', status: 'done', assigneeSessionId: 's_checked', deps: [], labels: [],
      targets: ['main'], ports: [], log: [], order: 1, checks: { state: 'running', round: 1, workerSessionId: 's_checked' } }],
  }));
  const archived = path.join(dataDir, 'transcripts', 's_archive.json');
  fs.writeFileSync(archived, JSON.stringify([{ id: 'm_keep', kind: 'user', text: 'synthetic archived history', turn: 1, at: old }]));
  const srv = await startServer({ dataDir, configFile, port: 0, configOverrides: {
    mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: true }, agents: { mock: { modelsDiscovery: null } },
  } });
  try {
    const get = async (endpoint) => (await fetch(srv.url + endpoint, { headers: { 'x-harness-token': srv.token } })).json();
    const snapshot = await get('/api/state');
    assert.ok(snapshot.workspaces.some((entry) => entry.id === 'w_keep'));
    assert.equal((await get('/api/sessions/s_archive/messages'))[0].text, 'synthetic archived history');
    assert.equal(snapshot.sessions.find((s) => s.id === 's_tool').queue.length, 1);
    assert.deepEqual(snapshot.sessions.find((s) => s.id === 's_stopped').status, 'stopped');
    assert.equal(snapshot.sessions.find((s) => s.id === 's_stopped').queue.length, 1);
    assert.equal(snapshot.tasks.find((task) => task.id === 'T-1').checks.state, 'interrupted');
    assert.equal((await get('/api/recovery')).sessions.find((s) => s.id === 's_tool').reason, 'unknown_result');
    assert.equal((await get('/api/diagnostics')).errors.interruptedChecks, 1);
  } finally { await srv.close(); }
});

test('a live tool prevents silence recovery, and a crash keeps its result unknown', async (t) => {
  const dir = tmpDir('unfinished-tool-');
  const script = path.join(dir, 'mock.mjs');
  fs.writeFileSync(script, [
    "console.log(JSON.stringify({ type: 'init', session_id: 'synthetic' }))",
    "console.log(JSON.stringify({ type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'active', parameters: { command: 'synthetic, never executed' } }))",
    "setTimeout(() => { process.exitCode = 1 }, 3200)",
  ].join('\n'));
  const h = await startTestServer({
    agents: { fixture: { launcher: 'mock', command: [process.execPath, script], modelsDiscovery: null, approvalMode: 'auto' } },
    session: { stallSec: 1, stallCheckSec: 0.15, revive: { attempts: 2, delaysSec: [0.1], stallWakeMin: 0.02 } },
  });
  t.after(async () => { await h.close(); rmrf(dir); });
  const result = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: dir, prompt: 'synthetic task' });
  assert.equal(result.status, 200);
  const id = result.body.id;
  const read = async () => (await h.api('GET', '/api/state')).body.sessions.find((session) => session.id === id);
  const live = await waitFor(async () => { const s = await read(); return s.lastEventKind === 'tool_running' && s; }, { what: 'live tool' });
  assert.equal(live.status, 'running');
  await h.api('POST', '/api/sessions/' + id + '/messages', { text: 'synthetic queued input' });
  const stopped = await waitFor(async () => { const s = await read(); return s.interrupted?.reason === 'unknown_result' && s; }, { what: 'unknown tool result' });
  assert.equal(stopped.turnCount, 1);
  assert.equal(stopped.queue.length, 1);
  assert.equal(stopped.revive?.due, undefined);
  const alerts = (await h.api('GET', '/api/state')).body.notifications.filter((notice) => notice.sessionId === id);
  assert.deepEqual(alerts.filter((notice) => notice.kind === 'escalation'), []);
  assert.equal((await h.api('POST', '/api/sessions/' + id + '/revive')).status, 409);
});
