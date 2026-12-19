import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CODE_ROOT, loadConfig } from '../server/config.js';
import { createOrchestration } from '../server/orchestration.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { rmrf, tmpDir, waitFor } from './helpers.js';

async function fixture(t, { review = false } = {}) {
  const root = tmpDir('acp-writer-');
  const cwd = path.join(root, 'workspace');
  const tree = path.join(cwd, 'writer');
  const log = path.join(root, 'worker.jsonl');
  const configFile = path.join(root, 'harness.config.json');
  const command = path.join(root, 'fixture.cmd');
  const cliEntry = path.join(root, 'peer.mjs');
  fs.mkdirSync(tree, { recursive: true });
  fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
  fs.writeFileSync(command, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  // Both roles need the same agent profile for delegated access.
  const peer = name => JSON.stringify(new URL('./fixtures/acp-' + name + '.mjs', import.meta.url).href);
  fs.writeFileSync(cliEntry, `import path from 'node:path';
    import fs from 'node:fs';
    const owner = path.basename(process.cwd()) !== 'writer';
    if (owner) {
      delete process.env.MOCK_TEAM_GATE;
      delete process.env.MOCK_PERMISSION_LOG;
    }
    await import(owner && !fs.existsSync(process.env.PROBE_LOG) ? ${peer('transport-recovery')} : ${peer('external-permission')});`);
  const store = createStore(path.join(root, 'data'));
  const config = loadConfig({ root, configFile, dataDir: store.dataDir, overrides: {
    defaultAgent: 'fixture', mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: true },
    agents: { fixture: { launcher: 'gigacode', command, node: process.execPath, cliEntry, isolatedHome: true,
      transport: 'acp', userHooks: false, modelsDiscovery: null, approvalMode: 'auto',
      env: { MOCK_TEAM_GATE: root, MOCK_PERMISSION_MODEL: 'fixture-model', MOCK_PERMISSION_LOG: log,
        PROBE_MODE: 'settled', PROBE_LOG: path.join(root, 'owner.jsonl') } } },
  } });
  const bus = { send() {} };
  const sessions = createSessions({ store, config, bus, getUrl: () => '', issueAgentToken: () => 'fixture' });
  const api = createOrchestration({ config, store, sessions, bus, tasks: { find() {} } });
  t.after(async () => { api.closeWaits(); await sessions.close(); store.close(); rmrf(root); });
  store.db.workspaces.push({ id: 'ws', path: cwd });
  const owner = await sessions.create({ cwd, approvalMode: 'auto' });
  const worker = await sessions.create({ cwd: tree, approvalMode: 'auto', role: 'worker', parentId: owner.id,
    readOnly: review, model: 'fixture-model', userModelOverride: 'fixture-model' });
  const plan = { id: 'plan', owner: owner.id, revision: 1,
    nodes: ['one', 'two'].map((id, i) => ({ id, goal: id, workspaceId: 'ws', dependencies: [], access: 'write',
      state: i ? 'running' : 'accepted', sessionId: i ? worker.id : 'previous', attemptId: id, attemptRevision: 1 })) };
  if (review) {
    Object.assign(plan.nodes[1], { teamRole: 'reviewer', access: 'read' });
    worker.readOnly = true;
    worker.approvalMode = 'auto';
  }
  store.db.orchestrationPlans.plan = plan;
  owner.workRoute = { state: 'ready', preference: 'adaptive', executionMode: 'solo' };
  owner.orchestrationPlan = structuredClone(plan);
  worker.plan = { planId: plan.id, nodeId: 'two', attemptId: 'two', revision: 1,
    access: plan.nodes[1].access, ...(review && { reviewChecks: true }) };
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  // The peer waits on the gate after one shell command. No worker_done triggers planCheck.
  sessions.deliver(worker.id, { text: '#local-permission #end-turn' });
  await waitFor(() => sessions.messages(worker.id).some(m => m.tool?.name === 'run_shell_command' && m.tool.status === 'ok'),
    { what: 'initial shell grant' });
  return { sessions, api, owner, worker, calls, plan, release: () => fs.writeFileSync(path.join(root, worker.id), '') };
}

for (const scenario of ['healthy', 'recover', 'stop', 'automatic', 'revoked']) {
  test('ACP writer follow-up after owner turn: ' + scenario, async t => {
    const { sessions, owner, worker, calls, release } = await fixture(t);
    const automatic = scenario === 'automatic';
    sessions.deliver(owner.id, { text: scenario === 'healthy' ? 'NEXT-QUEUED-FIXTURE' : 'Check progress',
      ...(automatic && { clientMessageId: 'original-checked' }) });
    await waitFor(() => owner.finishedAt && !sessions.isRunning(owner.id), { what: 'owner result' });
    if (automatic) {
      await waitFor(() => owner.lastRecovery && !sessions.isRunning(owner.id), { what: 'recovery while the writer works' });
      assert.equal(owner.turnCount, 2, 'one inspection and no repeat of the original request');
      assert.equal(sessions.readDelivery(owner.id, 'original-checked').receipt.state, 'unknown_delivery');
    } else {
      assert.equal(owner.status, scenario === 'healthy' ? 'idle' : 'error');
      assert.equal(owner.acpRecovery?.state, scenario === 'healthy' ? undefined : 'required');
    }
    assert.equal(sessions.rootShellAllowed(worker), true, 'the active assignment outlives its owner connection');
    const revoked = scenario === 'revoked' || scenario === 'stop';
    if (revoked) {
      sessions.patch(owner.id, { approvalMode: 'default' });
      assert.equal(sessions.rootShellAllowed(worker), false);
    }
    release();
    if (scenario !== 'healthy') {
      if (revoked) await waitFor(() => !sessions.isRunning(worker.id), { what: 'writer waiting for access' });
      else await waitFor(() => calls().length === 2, { what: 'worker continues independently of the disconnected owner' });
      if (scenario === 'stop') sessions.stop(worker.id, { byUser: true });
      if (!automatic) sessions.revive(owner.id);
      await waitFor(() => owner.lastRecovery && !sessions.isRunning(owner.id), { what: 'owner reconciliation' });
      assert.ok(!owner.acpRecovery);
      if (revoked) {
        assert.equal(worker.turnCount, 1);
        assert.equal(calls().length, 1);
        sessions.patch(owner.id, { approvalMode: 'auto' });
        if (scenario === 'stop') {
          assert.equal(worker.status, 'stopped');
          assert.equal(sessions.isRunning(worker.id), false);
          return;
        }
      }
    }
    await waitFor(() => worker.turnCount >= 2 && !sessions.isRunning(worker.id), { what: 'writer follow-up' });
    const prompts = calls();
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].sessionId, prompts[0].sessionId);
    assert.doesNotMatch(prompts[1].text, /#local-permission/);
    assert.equal(worker.plan.attemptId, 'two');
    const messages = sessions.messages(worker.id);
    assert.equal(messages.filter(m => m.tool?.name === 'run_shell_command').length, 1);
    const runs = messages.filter(m => m.runInfo).map(m => m.runInfo);
    assert.deepEqual(runs.map(r => r.rootShell), [true, true]);
    assert.ok(runs[0].rootEditors.includes('edit'));
    assert.deepEqual(runs[1].rootEditors, runs[0].rootEditors);
    const excluded = JSON.parse(fs.readFileSync(worker.settingsPath, 'utf8')).tools.exclude;
    for (const name of ['run_shell_command', ...runs[0].rootEditors]) assert.ok(!excluded.includes(name), name);
  });
}

test('a permission change during preparation parks the same unsent writer follow-up until re-enabled', async t => {
  const { sessions, owner, worker, calls, release } = await fixture(t);
  const prepare = sessions.hooks.nativeBeginTurn;
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  let followUp;
  sessions.hooks.nativeBeginTurn = async (s, items) => {
    if (s === worker && !followUp) {
      followUp = items[0];
      await gate.promise;
    }
    return prepare(s, items);
  };
  release();
  try {
    await waitFor(() => followUp, { what: 'follow-up being prepared' });
    sessions.patch(owner.id, { approvalMode: 'default' });
  } finally { gate.resolve(); }
  await waitFor(() => !sessions.isRunning(worker.id), { what: 'writer waiting for access' });
  assert.equal(calls().length, 1);
  assert.deepEqual(worker.queue.map(item => item.id), [followUp.id]);
  assert.equal(worker.status, 'idle');
  sessions.patch(owner.id, { approvalMode: 'auto' });
  await waitFor(() => calls().length >= 2 && !sessions.isRunning(worker.id), { what: 'writer resumed' });
  assert.equal(calls().length, 2);
  assert.equal(sessions.messages(worker.id).filter(m => m.queueId === followUp.id).length, 1);
  assert.deepEqual(sessions.messages(worker.id).filter(m => m.runInfo).map(m => m.runInfo.rootShell), [true, true]);
});

test('a live reviewer retains only the verification shell while the owner is offline', async t => {
  const { sessions, owner, worker, release, calls } = await fixture(t, { review: true });
  try {
    assert.ok(calls()[0].text.includes('is_background:true'));
    assert.equal(calls()[0].text.split('check_in({})').length, 2);
    assert.deepEqual(sessions.rootToolsFor(worker), ['run_shell_command']);
    sessions.deliver(owner.id, { text: 'Check progress' });
    await waitFor(() => owner.acpRecovery && !sessions.isRunning(owner.id), { what: 'owner offline' });
    assert.deepEqual(sessions.rootToolsFor(worker), ['run_shell_command']);
    assert.equal(sessions.rootShellAllowed(worker), true);
    sessions.patch(owner.id, { approvalMode: 'default' });
    assert.deepEqual(sessions.rootToolsFor(worker), []);
  } finally { release(); }
});

test('a live writer keeps its existing MCP scope during a lead disconnect, but cannot outlive revocation', async t => {
  const { sessions, owner, worker, release } = await fixture(t);
  const scope = () => sessions.hooks.planMcpPermission(worker, 'fixture', 'mcp__fixture__validate');
  try {
    assert.equal(scope(), 'inherit');
    sessions.deliver(owner.id, { text: 'Check progress' });
    await waitFor(() => owner.acpRecovery && !sessions.isRunning(owner.id), { what: 'owner offline' });
    assert.equal(scope(), 'inherit');
    sessions.patch(owner.id, { approvalMode: 'default' });
    assert.equal(scope(), null);
  } finally { release(); }
});

test('a direct project helper keeps its own tools when the lead loses its connection', async t => {
  const { sessions, owner, release } = await fixture(t);
  try {
    const lead = await sessions.create({ cwd: owner.cwd, approvalMode: 'auto' });
    const child = await sessions.create({ cwd: owner.cwd, role: 'worker', parentId: lead.id, approvalMode: 'auto' });
    child.writerRoot = child.cwd;
    const before = sessions.rootToolsFor(child);
    assert.ok(before.includes('run_shell_command'));
    lead.acpRecovery = { state: 'required', reason: 'unknown_delivery' };
    assert.deepEqual(sessions.rootToolsFor(child), before);
    assert.equal(sessions.directProjectAccess(lead), false);
    sessions.patch(lead.id, { approvalMode: 'default' });
    assert.deepEqual(sessions.rootToolsFor(child), []);
  } finally { release(); }
});

test('a fresh instruction and a live coordination question share the recovery queue without suspending a sibling', async t => {
  const { sessions, api, owner, worker, calls, plan, release } = await fixture(t);
  const asker = await sessions.create({ cwd: owner.cwd, role: 'worker', parentId: owner.id });
  Object.assign(plan.nodes[0], { sessionId: asker.id, state: 'running', access: 'read' });
  owner.orchestrationPlan = structuredClone(plan);
  asker.plan = { planId: plan.id, nodeId: 'one', attemptId: 'one', revision: 1, access: 'read' };
  const gate = Promise.withResolvers();
  const prepare = sessions.hooks.nativeBeginTurn;
  let inspecting = false;
  sessions.hooks.nativeBeginTurn = async (s, items) => {
    if (s === owner && owner.acpRecovery) {
      inspecting = true;
      await gate.promise;
    }
    return prepare(s, items);
  };
  sessions.deliver(owner.id, { text: 'Check progress', clientMessageId: 'owner-initial' });
  try {
    await waitFor(() => inspecting, { what: 'read-only inspection' });
    sessions.deliver(owner.id, { text: 'Keep the files', clientMessageId: 'fresh-queued-1', deliveryMode: 'queue' });
    const q = await api.call('ask', { question: 'Where to send the result?', answer_authority: 'coordination' }, asker.id, true);
    assert.equal(q.state, 'coordinator');
    assert.equal(asker.waitingForCoordinator, true);
    assert.equal(owner.queue.length, 2);
  } finally { gate.resolve(); }
  await waitFor(() => owner.lastRecovery || owner.acpRecovery?.state === 'exhausted', { what: 'inspection complete' });
  assert.equal(owner.startBlocked ?? null, null);
  assert.equal(sessions.rootShellAllowed(worker), true);
  release();
  await waitFor(() => calls().length >= 2 && !sessions.isRunning(owner.id), { what: 'sibling and queue' });
  assert.equal(calls().length, 2);
  assert.equal(sessions.readDelivery(owner.id, 'fresh-queued-1').receipt.state, 'completed');
  assert.equal(sessions.messages(owner.id).filter(m => m.clientMessageId === 'fresh-queued-1').length, 1);
});
