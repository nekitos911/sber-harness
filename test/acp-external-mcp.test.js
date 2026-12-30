import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createAcp } from '../server/acp.js';
import { gigaNativeRefusal } from '../server/launchers.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

// Synthetic permission requests using the envelope of the existing reconstructed ACP fixture.
const request = fs.readFileSync(new URL('./fixtures/gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(JSON.parse).find(frame => frame.method === 'session/request_permission').params;
const name = 'mcp__fixture__validateSpec';
const meta = { toolName: name, provenance: 'mcp', serverId: 'fixture' };
const options = request.options;
const allow = options.find(o => o.kind === 'allow_once').optionId;
const reject = options.find(o => o.kind === 'reject_once').optionId;
const selected = optionId => ({ outcome: 'selected', optionId });
const cancelled = { outcome: 'cancelled' };
function permission(_meta = meta, extra = {}) {
  const toolCall = { ...request.toolCall, title: 'Untrusted title', toolCallId: 'call', _meta, rawInput: { document: 'spec' } };
  return { toolCall, options, ...extra };
}

const peer = fileURLToPath(new URL('./fixtures/acp-external-permission.mjs', import.meta.url));

function setup(t, standalone = false, pool = {}) {
  const cwd = tmpDir();
  const acp = createAcp({ idleFullAccess: () => standalone, ...pool });
  t.after(async () => { acp.close(); await acp.waitForRetired('owner'); rmrf(cwd); });
  const session = { kind: 'chat', atRoot: true, role: 'coordinator', routingId: 'r', readOnly: true, workspaceFence: true,
    approvalMode: 'default', delegatedApprovalMode: 'auto', workRoute: { state: 'ready', executionMode: 'solo' } };
  if (standalone) Object.assign(session, { readOnly: false, workspaceFence: false, approvalMode: 'auto' });
  const run = (calls, externalMcpPermission, stopReason = 'end_turn', readOnly = false, archiveAllowed) => {
    const events = [];
    const turn = acp.turn({ sid: 'owner', agent: 'fixture', fullAccess: standalone, launcher: { id: 'mock', acpArgs: () => [] },
      command: { file: process.execPath, args: [peer] }, cwd, roots: [cwd],
      env: { ...process.env, MOCK_PERMISSION_FRAMES: '1' }, logFile: path.join(cwd, 'log'), prompt: JSON.stringify({ calls, stopReason }), readOnly,
      ctx: { session, harnessMcp: { command: process.execPath }, externalMcpPermission, archiveAllowed, workspaceToolAllowed: tool => tool === 'whoami' },
      onEvent: e => events.push(e), idleMs: 0 });
    return { events, turn, async finish() {
      const result = await turn.done;
      assert.equal(result.error, null);
      return { result, outcomes: JSON.parse(events.find(e => e.type === 'text').text), events };
    } };
  };
  return { acp, run };
}

test('full access does not auto-approve OpenSpec archiving during sync', { timeout: 15000 }, async t => {
  const { run } = setup(t, true);
  const commands = [
    'openspec archive ledger-net --skip-specs --no-validate --yes --json',
    'openspec validate ledger-net --strict', 'openspec archive --help', 'echo "openspec archive ledger-net"',
    'openspec status && openspec archive ledger-net', 'npx --no-install openspec archive ledger-net',
    'pwsh -Command "openspec archive ledger-net"', 'openspec archive requested --yes',
    'openspec archive requested && openspec archive other', 'openspec.cmd archive other', 'node --test',
    'cmd /c "cd /d other && openspec archive requested --yes"', 'pwsh -Command "cd other; openspec archive requested"',
    'openspec archive ledger-net --help', 'openspec archive ledger-net -h', 'pwsh -Command "openspec archive requested --yes"',
  ];
  const calls = commands.map((command, i) => ({ toolCall: { toolCallId: 'native-' + i, title: 'run_shell_command',
    _meta: { toolName: 'run_shell_command', provenance: 'builtin' }, rawInput: { command } }, options }));
  const { outcomes, events } = await run(calls, undefined, 'end_turn', false, change => change === 'requested').finish();
  assert.deepEqual(outcomes, [reject, allow, allow, allow, reject, reject, reject, allow, reject, reject, allow,
    reject, reject, allow, allow, allow].map(selected));
  assert.equal(events.filter(e => e.type === 'tool_skipped' && e.policy === 'archive').length, 8);
  assert.ok(!events.some(e => e.type === 'permission_auto' && e.toolId === 'native-0'));
});

test('a permission cannot substitute or omit a previously announced archive command', { timeout: 10000 }, async t => {
  const { run } = setup(t, true);
  const _meta = { toolName: 'run_shell_command', provenance: 'builtin' };
  const command = 'openspec archive requested';
  const calls = [{}, { command: 'node --test' }, { command: 'openspec archive other' }, { command }].map((rawInput, i) => {
    const toolCallId = 'known-' + i;
    return { updates: [{ sessionUpdate: 'tool_call', toolCallId, status: 'pending', _meta, rawInput: { command } }],
      toolCall: { toolCallId, title: 'Shell', _meta, rawInput }, options };
  });
  const { outcomes } = await run(calls, undefined, 'end_turn', false, () => true).finish();
  assert.deepEqual(outcomes, [reject, reject, reject, allow].map(selected));
});

test('full access distinguishes a process option from a policy change', { timeout: 10000 }, async t => {
  const { run } = setup(t, true);
  // Only JSON permission frames go to the peer. No shell is started.
  const calls = ['powershell -ExecutionPolicy Bypass -File check.ps1', 'Set-ExecutionPolicy Unrestricted', 'Get-Content report.md']
    .map((command, i) => ({ toolCall: { toolCallId: 'native-' + i, title: 'run_shell_command',
      _meta: { toolName: 'run_shell_command', provenance: 'builtin' }, rawInput: { command } }, options }));
  const { outcomes, events } = await run(calls).finish();
  assert.deepEqual(outcomes, [selected(allow), selected(reject), selected(allow)]);
  assert.equal(events.filter(e => e.type === 'workspace_denied' && e.policy === 'execution').length, 1);
  assert.ok(!events.some(e => e.type === 'permission'));
});

for (const evict of [false, true]) test('external MCP uses the current turn grant including revocation, ' +
  (evict ? 'after idle eviction' : 'on a warm fenced connection'), { timeout: 15000 }, async t => {
  let pressure = false;
  const evictions = [];
  const { acp, run } = setup(t, false, {
    memoryPressure: () => pressure,
    beforeEvict: (_, record) => evictions.push(record.reason),
  });
  const auto = await run([permission({ toolName: name })], (server, tool) => server === 'fixture' && tool === name ? 'auto' : null).finish();
  assert.deepEqual(auto.outcomes, [selected(allow)]);
  assert.equal(auto.events.find(e => e.type === 'permission_auto').tool, name);
  const initialPid = acp.pid('owner');
  assert.ok(initialPid);
  if (evict) {
    pressure = true;
    acp.changed();
    await waitFor(() => evictions.length > 0);
    pressure = false;
    await acp.waitForRetired('owner');
  }
  let pid = evict ? null : initialPid;
  let right = 'ask';
  for (const choice of [allow, reject, 'revoke']) {
    const offered = run([permission()], () => right, choice === allow ? 'end_turn' : 'cancelled');
    const card = await waitFor(() => offered.events.find(e => e.type === 'permission'));
    if (!pid) {
      pid = acp.pid('owner');
      assert.ok(pid);
      assert.notEqual(pid, initialPid);
    }
    assert.equal(acp.pid('owner'), pid);
    assert.deepEqual(card.options.map(o => o.id), [allow, reject]);
    assert.equal(card.tool, name);
    if (choice === 'revoke') right = null;
    assert.equal(acp.answer('owner', card.id, choice === reject ? reject : allow), right ? true : 'workspace_denied');
    const { result, outcomes, events } = await offered.finish();
    assert.deepEqual(outcomes, [right ? selected(choice) : cancelled]);
    assert.equal(!!result.permissionRejected, choice === reject);
    assert.equal(!!result.workspaceDenied, !right);
    assert.equal(events.some(e => e.type === 'workspace_denied'), !right);
    assert.equal(!!events.find(e => e.type === 'result').workspaceDenied, !right);
  }
  assert.deepEqual(evictions, evict ? ['memory'] : []);
});

test('external identity never comes from a local call, title, raw input, another server or conflicting update', { timeout: 15000 }, async t => {
  const { run } = setup(t);
  const local = { toolName: 'run_shell_command', provenance: 'builtin' };
  const update = _meta => ({ sessionUpdate: 'tool_call', toolCallId: 'call', status: 'pending', _meta });
  const rename = _meta => ({ ...update(_meta), sessionUpdate: 'tool_call_update', status: 'in_progress' });
  const bare = { ...meta, toolName: 'validateSpec' };
  const invalid = [
    permission(bare), permission({ ...local, serverId: 'fixture' }), permission({ ...meta, toolName: 'write_file' }),
    permission({ ...meta, provenance: 'builtin' }), permission({ ...meta, serverId: 'other' }),
    permission({}, { toolCall: { toolCallId: 'call', title: name, rawInput: meta } }),
    permission(meta, { updates: [update(local)] }),
    permission(meta, { updates: [update(meta), rename(local)] }),
    permission(meta, { updates: [update(meta), rename({ serverId: 'other', provenance: 'mcp' })] }),
    permission(meta, { updates: [update(meta), { ...rename(meta), status: 'completed' }] }),
    permission(bare, { updates: [{ ...update(meta), toolCallId: 'unrelated' }] }),
    permission(meta, { options: [...options, { optionId: allow, kind: 'allow_always' }] }),
    permission(meta, { options: options.filter(o => o.kind === 'allow_always') }),
  ];
  for (const bad of invalid) {
    const { outcomes, events, result } = await run([bad], () => 'auto', 'cancelled').finish();
    assert.deepEqual(outcomes, [cancelled]);
    assert.equal(result.workspaceDenied, true);
    assert.equal(events.find(e => e.type === 'result').deliveryCompleted, false);
    assert.ok(!events.some(e => e.type === 'permission' || e.type === 'permission_auto'));
  }
  const short = await run([permission(bare, { updates: [update(meta)] })], () => 'auto').finish();
  assert.deepEqual(short.outcomes, [selected(allow)]);
  const wrapper = update({ toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' });
  const wrapped = await run([permission(meta, { updates: [wrapper, rename(meta)] })], () => 'auto').finish();
  assert.deepEqual(wrapped.outcomes, [selected(allow)]);
  const stale = await run([permission(bare)], () => 'auto').finish();
  assert.deepEqual(stale.outcomes, [cancelled]);
  const denied = await run([permission()], () => null).finish();
  assert.deepEqual(denied.outcomes, [cancelled]);
  assert.equal(denied.events.find(e => e.type === 'workspace_denied').external, true);
  assert.equal(denied.result.workspaceDenied, undefined);
  assert.equal(denied.events.find(e => e.type === 'result').deliveryCompleted, true);
  const recovery = await run([permission()], () => 'auto', 'cancelled', true).finish();
  assert.deepEqual(recovery.outcomes, [cancelled]);
});

test('Stop and explicit rejection take precedence over a previous workspace denial', { timeout: 15000 }, async t => {
  const { acp, run } = setup(t);
  for (const stop of [false, true]) {
    const local = { toolCallId: 'local', _meta: { toolName: 'run_shell_command', provenance: 'builtin' } };
    const active = run([{ toolCall: local, options }, permission()], () => 'ask', 'cancelled');
    const card = await waitFor(() => active.events.find(e => e.type === 'permission'));
    if (stop) active.turn.stop();
    else assert.equal(acp.answer('owner', card.id, reject), true);
    const result = await active.turn.done;
    assert.equal(result.stopped, true);
    assert.equal(result.workspaceDenied, undefined);
    assert.equal(!!result.permissionRejected, !stop);
    assert.deepEqual(active.events.filter(e => e.type === 'workspace_denied'), [
      { type: 'workspace_denied', id: 'local', tool: 'run_shell_command', external: false },
    ]);
  }
});

async function routedFixture(t, { approvalMode = 'auto', mcpDisabled = [], project = false, plain = false,
  prompt = 'Распредели работу между агентами. #end-turn' } = {}) {
  const temp = tmpDir();
  const root = path.join(temp, 'projects');
  fs.mkdirSync(root);
  const repo = path.join(root, 'repo');
  if (plain) fs.mkdirSync(repo);
  else makeRepo(repo);
  const shim = path.join(temp, 'provider.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const userSettingsPath = path.join(temp, 'settings.json');
  const log = path.join(temp, 'turns.log');
  const definition = { command: process.execPath, args: ['--version'] };
  fs.writeFileSync(userSettingsPath, JSON.stringify({ mcpServers: { fixture: definition, unrelated: definition } }));
  const h = await startTestServer({ workspaces: { root, repos: [] }, mcpDisabled, defaultAgent: 'synthetic', agents: {
    synthetic: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: peer, userSettingsPath,
      transport: 'acp', approvalMode: 'default', approvalModes: ['default', 'plan', 'auto-edit', 'auto'],
      env: { MOCK_PERMISSION_MODEL: 'Qwen-Demo-4', MOCK_PERMISSION_LOG: log },
      settings: { agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } } },
      modelsDiscovery: null, userHooks: false, isolatedHome: true },
  } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
  const lead = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'synthetic', cwd: project ? repo : root,
    ...(project && { workspaceId: ws.id }), approvalMode, prompt })).body;
  assert.ok(project ? lead.workspaceId === ws.id : lead.atRoot && lead.routingId);
  const call = (tool, args) => h.api('POST', '/api/agent/' + tool, args, { 'x-harness-session': lead.id });
  const state = async () => (await h.api('GET', '/api/state')).body.sessions;
  await waitFor(async () => {
    const current = (await state()).find(s => s.id === lead.id);
    if (current.status === 'error') throw new Error(JSON.stringify((await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body.map(m => m.kind === 'error' && m.text)));
    return current.status === 'idle' && current.turnCount;
  }, { what: 'ready lead' });
  return { h, ws, state, call, lead, root, temp, repo, log, userSettingsPath };
}

function assertTeamAssessment(messages, turn) {
  const source = messages.find(m => m.kind === 'user' && m.from === 'user' && m.turn === turn);
  assert.ok(source);
  const calls = messages.filter(m => m.turn === turn && m.tool?.name === 'mcp__harness__assess_work');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool.status, 'ok');
  assert.equal(calls[0].tool.input?.source_message_id, source.id);
}

test('a lead that looked up the team but ended before dispatch gets one targeted continuation', async t => {
  const { h, state, lead } = await routedFixture(t, {
    prompt: 'Проверь каждый проект и собери отчёты. #survey-only #end-turn\n#fixture-choose-team',
  });
  const leadState = async () => (await state()).find(s => s.id === lead.id);
  const completed = await waitFor(async () => {
    const s = await leadState();
    return s.turnCount >= 2 && !s.turnClosing && s.status === 'idle' && !s.queued && s;
  }, { what: 'one team continuation', timeout: 8500 });
  assert.equal(completed.turnCount, 2);
  assert.ok(!completed.orchestrationPlan);
  assert.equal(completed.incompleteReason, 'turn_incomplete');
  const msgs = (await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body;
  assertTeamAssessment(msgs, 1);
  const follow = msgs.filter(m => m.kind === 'user' && m.from === 'harness');
  assert.equal(follow.length, 1);
  assert.match(follow[0].text, /submit_plan/);
  assert.match(follow[0].text, /plan_status/);
  assert.equal(msgs.filter(m => m.kind === 'user' && m.from === 'user').length, 1);
});

test('shared folder: a shell survey does not complete an assessed team assignment', async t => {
  const { h, state, lead } = await routedFixture(t, {
    prompt: 'Check the selected sources. #local-permission #end-turn\n#fixture-choose-team',
  });
  const owner = await waitFor(async () => {
    const s = (await state()).find(s => s.id === lead.id);
    return s.status === 'idle' && !s.turnClosing && !s.queued && s;
  });
  const messages = (await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body;
  assertTeamAssessment(messages, 1);
  assert.equal(messages.filter(m => m.tool?.name === 'run_shell_command' && m.tool.status === 'ok').length, 1);
  assert.equal(owner.turnCount, 2);
  assert.equal(owner.incompleteTurn, 2);
  assert.equal(owner.incompleteReason, 'turn_incomplete');
  assert.match(messages.find(m => m.kind === 'user' && m.from === 'harness').text, /submit_plan/);
  assert.ok(messages.some(m => m.kind === 'system' && /исполнители не запущены/i.test(m.text)));
});

test('a shared team lead cannot edit a common template instead of dispatching independent work', async t => {
  const { h, lead, call, root } = await routedFixture(t, {
    prompt: 'Document each component. #local-permission #disabled-editor #end-turn\n#fixture-choose-team',
  });
  const messages = (await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body;
  assertTeamAssessment(messages, 1);
  const edit = messages.find(m => m.tool?.name === 'write_file')?.tool;
  assert.ok(edit && !edit.autoApproved);
  assert.match(edit.output, /submit_plan/);
  const write = await call('workspace_ops', { action: 'write', zone: 'workspace', path: 'template.md', text: 'wrong' });
  assert.equal(write.body.execution, 'not_executed');
  assert.match(write.body.hint, /submit_plan/);
  assert.ok(!fs.existsSync(path.join(root, 'template.md')));
});

test('a shared local edit remains a single turn after a command', async t => {
  const { lead, state } = await routedFixture(t, {
    prompt: 'Inspect one local file. #local-permission #end-turn\n#fixture-choose-local',
  });
  const owner = (await state()).find(s => s.id === lead.id);
  assert.equal(owner.workRoute.executionMode, 'solo');
  assert.equal(owner.turnCount, 1);
  assert.equal(owner.incompleteReason, undefined);
});

test('a direct full access ACP helper keeps its shell in a new worktree without a plan', async t => {
  const { h, state, call, lead, repo } = await routedFixture(t, { project: true, prompt: 'Prepare a change #end-turn' });
  const started = await call('worker_run', {
    worktree: 'new', background: true, spec: 'Check the worktree #local-permission #hold-result #end-turn',
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.sessionId;
  const result = await waitFor(async () => {
    const worker = (await state()).find(s => s.id === id);
    if (worker?.waitingFor === 'permission' || worker?.status === 'error') assert.fail('Unexpected permission wait or failed launch');
    const messages = (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
    const tool = messages.find(m => m.tool?.name === 'run_shell_command')?.tool;
    return tool && tool.status !== 'running' && { worker, tool };
  }, { what: 'direct helper shell', timeout: 10000 });
  assert.equal(result.worker.parentId, lead.id);
  assert.equal(result.worker.approvalMode, 'auto');
  assert.notEqual(result.worker.cwd, repo);
  assert.equal(result.tool.status, 'ok');
  assert.equal(result.tool.autoApproved, true);
});

test('adaptive project plan retains native commands for a writer and a review after a solo start', async t => {
  const { h, ws, state, call, lead } = await routedFixture(t, { project: true, prompt: 'Prepare a change #end-turn\n#fixture-choose-local' });
  const owner = (await state()).find(s => s.id === lead.id);
  assert.equal(owner.role, 'solo');
  assert.ok(!owner.workRoute.assessmentPending);
  assert.equal(owner.workRoute.preference, 'adaptive');
  const nodes = [
    { id: 'impl', access: 'write', teamRole: 'developer', writePaths: ['result.md'] },
    { id: 'review', access: 'read', teamRole: 'reviewer' },
  ].map(node => ({ ...node, workspaceId: ws.id, goal: 'Check #local-permission #hold-result #end-turn', acceptance: [node.id] }));
  const started = await call('submit_plan', { nodes, scopeFromNodes: true });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.ok(started.body.nodes.every(node => node.shellAvailable === undefined));
  for (const node of nodes) {
    const result = await waitFor(async () => {
      const child = (await state()).find(s => s.plan?.nodeId === node.id);
      if (!child) return;
      const log = (await h.api('GET', '/api/sessions/' + child.id + '/messages')).body;
      return log.find(m => m.tool?.name === 'run_shell_command' && m.tool.status !== 'running')?.tool;
    }, { timeout: 15000, what: node.id });
    assert.equal(result.status, 'ok', node.id);
    assert.equal(result.autoApproved, true, node.id);
  }
});

test('explicit read_only on an adaptive plan remains read only after a solo start', async t => {
  const { h, ws, state, call } = await routedFixture(t, { project: true, prompt: 'Check the project #end-turn\n#fixture-choose-local' });
  const started = await call('submit_plan', { scopeFromNodes: true, nodes: [{ id: 'check', workspaceId: ws.id,
    teamRole: 'reviewer', access: 'read', read_only: true, goal: 'Inspect #hold-result #end-turn', acceptance: ['checked'] }] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.nodes[0].read_only, true);
  assert.equal(started.body.nodes[0].shellAvailable, false);
  const child = await waitFor(async () => (await state()).find(s => s.plan?.nodeId === 'check' && s.turnCount));
  const who = await h.api('POST', '/api/agent/whoami', {}, { 'x-harness-session': child.id });
  assert.equal(who.body.shell.available, false);
  assert.equal(child.readOnly, true);
});

test('a settled adaptive project plan can be retired without widening its read scope', async t => {
  const { h, ws, state, call, lead } = await routedFixture(t, { project: true,
    prompt: 'Update README.md #end-turn\n#fixture-choose-local' });
  const url = '/api/sessions/' + lead.id;
  const actions = async () => (await h.api('GET', url + '/plan-actions')).body;
  const node = { id: 'check', workspaceId: ws.id, access: 'read', goal: 'Inspect #hold-result #end-turn', acceptance: ['checked'] };
  const start = await call('submit_plan', { nodes: [node], scopeFromNodes: true });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const reader = await waitFor(async () => (await state()).find(s => s.plan?.nodeId === node.id && s.turnCount));
  assert.equal(reader.readOnly, true);
  assert.equal((await actions()).canRetire, false);
  assert.equal((await h.api('POST', '/api/agent/worker_done', { status: 'failed', summary: 'Edit required',
    attemptId: reader.plan.attemptId, criteria: [] }, { 'x-harness-session': reader.id })).status, 200);
  const owner = await waitFor(async () => {
    const s = (await state()).find(s => s.id === lead.id);
    return s.orchestrationPlan?.settledAt && s;
  });
  assert.equal(owner.role, 'solo');
  assert.equal(owner.canManagePlan, true);
  const offer = await waitFor(async () => {
    const view = await actions();
    return view.canRetire && view;
  }, { what: 'idle adaptive plan owner' });
  assert.deepEqual(offer.retryable, []);
  const writer = { ...node, access: 'write', writePaths: ['README.md'] };
  assert.equal((await call('revise_plan', { revision: offer.revision, nodes: [writer] })).status, 403);
  assert.equal((await h.api('PATCH', url, { autonomy: 'consult' })).status, 200);
  assert.equal((await actions()).canRetire, true);
  const retire = { action: 'retire', planId: offer.planId, revision: offer.revision, turn: offer.turn };
  assert.equal((await h.api('POST', url + '/plan-actions', { ...retire, turn: offer.turn - 1 })).status, 409);
  const closed = await h.api('POST', url + '/plan-actions', retire);
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.receipt.accepted, 0);
  assert.equal((await state()).find(s => s.id === reader.id).readOnly, true);
});

test('a plain folder researcher cannot retry a shell veto unchanged, but can switch to a file read', async t => {
  const { h, ws, state, call, lead, repo, log } = await routedFixture(t, { project: true, plain: true,
    prompt: 'Распредели работу между агентами. #local-permission #end-turn\n#fixture-choose-team' });
  assert.equal(ws.isGit, false);
  fs.writeFileSync(path.join(repo, 'item.txt'), 'sample');
  const messages = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const shells = async id => (await messages(id)).filter(m => m.tool?.name === 'run_shell_command').map(m => m.tool);
  assert.deepEqual((await shells(lead.id)).map(t => t.autoApproved), [true]);
  const node = { id: 'survey', access: 'read', teamRole: 'researcher', workspaceId: ws.id,
    goal: 'Read item.txt via shell #local-permission #hold-result #end-turn', acceptance: ['verified'] };
  const start = await call('submit_plan', { nodes: [node] });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const from = (worker, tool, args) => h.api('POST', '/api/agent/' + tool, args, { 'x-harness-session': worker.id });
  const child = async revision => waitFor(async () => (await state()).find(s => s.plan?.revision === revision && s.turnCount), { timeout: 15000 });
  const reader = await child(1);
  const preview = await call('inspect_context', { assignment_node: 'survey', plan_revision: 1 });
  assert.equal(preview.body.assignmentPreview.shellAvailable, false);
  await waitFor(async () => (await shells(reader.id))[0]?.status === 'error');
  const areas = (await from(reader, 'workspace_ops', { action: 'areas' })).body;
  assert.equal(areas.shellAvailable, false);
  assert.equal(areas.checkAvailable, false);
  const choice = await from(reader, 'ask', { question: 'Как прочитать файл?', answer_authority: 'execution' });
  assert.equal(choice.body.state, 'continue');
  assert.match(choice.body.note, /shell недоступен/);
  assert.ok(!(await messages(reader.id)).some(m => m.question));
  assert.equal((await from(reader, 'worker_done', { status: 'failed', summary: 'Unable to check',
    attemptId: reader.plan.attemptId, criteria: [] })).status, 200);
  const actions = await waitFor(async () => {
    const view = (await h.api('GET', '/api/sessions/' + lead.id + '/plan-actions')).body;
    return view.canRetire && view;
  }, { timeout: 24000 });
  assert.deepEqual(actions.retryable, []);
  assert.deepEqual((await shells(reader.id)).map(t => t.workspaceDenied), [true]);
  assert.ok(!(await messages(reader.id)).some(m => m.permission));
  assert.equal(start.body.nodes[0].access, 'read');
  assert.equal(start.body.nodes[0].shellAvailable, false);
  const prompts = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line).text);
  assert.match(prompts[0], /access="read".*без shell/);
  assert.match(prompts.find(p => p.includes(node.goal)), /shell недоступен/);
  assert.equal((await h.api('POST', '/api/sessions/' + lead.id + '/messages', { text: 'Проверь результат #hold-result #end-turn' })).status, 200);
  await waitFor(async () => (await state()).some(s => s.id === lead.id && s.status === 'running'));
  const plan = (await call('plan_status', {})).body;
  assert.equal(plan.nodes[0].retryable, false);
  assert.equal(plan.retry, undefined);
  assert.match(plan.nodes[0].retryHint, /revise_plan/);
  assert.equal((await call('retry_plan_nodes', { revision: 1, node_ids: ['survey'] })).status, 409);
  const revised = await call('revise_plan', { revision: 1, nodes: [{ ...node, goal: 'Use workspace_ops read #hold-result' }] });
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  const next = await child(2);
  assert.equal(next.readOnly, true);
  assert.equal((await from(next, 'workspace_ops', { action: 'read', path: 'item.txt' })).body.content, 'sample');
  assert.equal((await from(next, 'worker_done', { status: 'done', summary: 'sample',
    attemptId: next.plan.attemptId, criteria: node.acceptance })).body.state, 'accepted');
  assert.deepEqual(await shells(next.id), []);
});

test('a full access project team retains the coordinator shell and shares enabled connections with readers and writers', async t => {
  const { h, ws, state, call, lead } = await routedFixture(t, { project: true,
    prompt: 'Распредели работу между агентами. #local-permission #end-turn\n#fixture-choose-team' });
  const messages = async sid => (await h.api('GET', '/api/sessions/' + sid + '/messages')).body;
  const leader = (await state()).find(s => s.id === lead.id);
  assert.equal(leader.workRoute?.executionMode, 'team');
  assertTeamAssessment(await messages(lead.id), 1);
  assert.ok((await messages(lead.id)).some(m => m.tool?.name === 'run_shell_command' &&
    m.tool.status === 'ok' && m.tool.autoApproved), 'lead shell');
  const agents = [
    { id: 'check', access: 'read', goal: 'Inspect #mcp-permission #hold-result #end-turn',
      acceptance: ['checked'], requiredMcp: [{ server: 'fixture', tool: 'validateSpec' }] },
    { id: 'write', access: 'write', goal: 'Implement #local-permission #hold-result #end-turn',
      acceptance: ['edited'], writePaths: ['result.md'] },
  ];
  const created = await call('submit_plan', { nodes: agents.map(n => ({ ...n, workspaceId: ws.id })), scopeFromNodes: true });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.nodes.find(n => n.id === 'check').shellAvailable, false);
  const settled = await waitFor(async () => {
    const plan = (await call('plan_status', {})).body;
    if (plan.nodes.some(n => ['failed', 'blocked'].includes(n.state) || n.waitReason === 'required_mcp')) {
      assert.fail(JSON.stringify(plan.nodes));
    }
    const replies = await Promise.all(plan.nodes.map(async n => n.sessionId &&
      (await messages(n.sessionId)).find(m => m.tool?.name === (n.id === 'write' ? 'run_shell_command' : name) &&
        m.tool.status !== 'running')?.tool));
    return replies.every(Boolean) && replies;
  }, { what: 'project team tools' });
  for (const result of settled) {
    assert.equal(result.status, 'ok');
    assert.equal(result.autoApproved, true);
  }
  for (const worker of (await state()).filter(s => s.parentId === lead.id)) {
    const history = await messages(worker.id);
    assert.equal(history.filter(m => m.tool?.autoApproved).length, 1);
    assert.ok(!history.some(m => m.permission));
  }
  assert.ok(!(await state()).some(s => s.openQuestionCount || s.waitingFor));
});

test('ordinary project plans can be closed from the owning chat and a new request can delegate again', async t => {
  const { h, ws, state, call, lead } = await routedFixture(t, { project: true, mcpDisabled: ['fixture'],
    prompt: 'Распредели работу между агентами. #end-turn\n#fixture-choose-team' });
  const plan = { nodes: [{ id: 'check', workspaceId: ws.id, access: 'write', writePaths: ['result.md'],
    goal: 'Inspect', requiredMcp: [{ server: 'fixture', tool: 'validateSpec' }], acceptance: ['report'] }], scopeFromNodes: true };
  const created = await call('submit_plan', plan);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const current = async () => (await state()).find(s => s.id === lead.id);
  const owner = await waitFor(async () => { const s = await current(); return s.orchestrationPlan?.nodes[0].waitReason === 'required_mcp' && s; });
  assert.equal(owner.canManagePlan, true);
  assert.ok(!owner.canSelectOutput);
  const url = '/api/sessions/' + lead.id;
  const offer = await waitFor(async () => {
    const actions = (await h.api('GET', url + '/plan-actions')).body;
    return actions.canRetire && actions;
  }, { what: 'the pending plan can be retired after the ACP turn settles' });
  const closed = await h.api('POST', url + '/plan-actions', {
    action: 'retire', planId: offer.planId, revision: offer.revision, turn: offer.turn,
  });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal((await current()).role, 'solo');
  const sent = await h.api('POST', url + '/messages', { text: 'Подключи агентов для независимых проверок. #end-turn\n#fixture-choose-team',
    clientMessageId: 'new-project-request' });
  assert.equal(sent.status, 200);
  await waitFor(async () => {
    const s = await current();
    return s.status === 'idle' && !s.turnClosing && s.workRoute?.executionMode === 'team' && s;
  }, { what: 'the next user request selects a team after retirement' });
  const history = (await h.api('GET', url + '/messages')).body;
  const request = history.filter(m => m.clientMessageId === 'new-project-request');
  assert.equal(request.length, 1);
  assertTeamAssessment(history, request[0].turn);
  assert.equal((await call('plan_status', {})).body.nextAction, 'submit_plan');
});

test('a live full-access shared chat can verify an exact change in an allowed child repository', async t => {
  const { h, ws, state, call, lead, root, repo, log } = await routedFixture(t, { prompt: 'Как устроен проект?' });
  const commands = path.join(root, '.gigacode', 'commands');
  fs.mkdirSync(commands, { recursive: true });
  fs.writeFileSync(path.join(commands, 'opsx-verify.md'), 'PROCEDURE {{args}}');
  const dir = path.join(repo, 'openspec', 'changes', 'trace-events');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'proposal.md'), 'Check the route');
  const message = 'Проверь требования по проекту и реализацию. #hold-result';
  const sent = await h.api('POST', '/api/sessions/' + lead.id + '/messages', {
    text: message, clientMessageId: 'inspect-change-in-repo' });
  assert.equal(sent.status, 200);
  await waitFor(() => fs.readFileSync(log, 'utf8').includes('#hold-result'), { what: 'active ACP prompt' });
  const current = (await state()).find(s => s.id === lead.id);
  assert.equal(current.cwd, root);
  const args = { stage: 'verify', kind: 'command', name: 'opsx-verify', change: 'trace-events' };
  const res = await call('workflow_procedure', args);
  assert.equal(res.status, 200, res.body.error);
  assert.equal(res.body.workspaceId, ws.id);
  assert.equal(res.body.changeDir, fs.realpathSync.native(dir));
  assert.equal(res.body.state, 'inline');
  assert.equal(res.body.execution, 'unconfirmed');
  assert.equal(fs.readFileSync(path.join(dir, 'proposal.md'), 'utf8'), 'Check the route');
});

test('a shared-folder conversation that starts with a question can delegate a subsequent assignment', async t => {
  const { h, state, call, lead } = await routedFixture(t, { prompt: 'Как устроен проект?' });
  const sent = await h.api('POST', '/api/sessions/' + lead.id + '/messages', {
    text: 'Проверь каждый сервис и собери отчёты. #end-turn\n#fixture-choose-team', clientMessageId: 'batch-after-question' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body.error));
  const next = await waitFor(async () => (await state()).find(s => s.id === lead.id && s.turnCount >= 2 && s.status === 'idle'));
  assert.equal(next.workRoute?.executionMode, 'team');
  assertTeamAssessment((await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body, 2);
  assert.equal((await call('plan_status', {})).body.nextAction, 'submit_plan');
});

test('a planned writer uses the same enabled MCP as the full-access lead even without new plan fields', { timeout: 30000 }, async t => {
  const { h, ws, state, call, lead, temp, repo, log } = await routedFixture(t);
  const followUp = async (includeDirs, id) => {
    const updated = await h.api('PATCH', '/api/sessions/' + lead.id, { includeDirs });
    assert.equal(updated.status, 200);
    const delivered = await h.api('POST', '/api/sessions/' + lead.id + '/messages', {
      text: 'Продолжай работу #end-turn', clientMessageId: 'message-' + id, manualSend: true,
    });
    assert.equal(delivered.status, 200);
    await waitFor(async () => {
      const current = (await state()).find(s => s.id === lead.id);
      if (current.status === 'error') throw new Error(JSON.stringify((await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body.map(m => m.kind === 'error' && m.text)));
      return current.status === 'idle' && current.turnCount === id;
    }, { what: 'follow-up ' + id });
    return fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).pid);
  };
  const child = await followUp([repo], 2);
  assert.equal(child[0], child[1], 'a directory already inside the lead cwd needs no new process');
  const extra = path.join(temp, 'external');
  fs.mkdirSync(extra);
  const outside = await followUp([repo, extra], 3);
  assert.notEqual(outside[1], outside[2], 'real additional read roots still reach the CLI');
  const area = { workspaceId: ws.id, access: 'write', writePaths: ['result.md'] };
  const response = await call('submit_plan', { nodes: [{ id: 'check', goal: 'Inspect #mcp-permission #end-turn',
    acceptance: ['report'], ...area }], workScope: [{ ...area, reason: 'single project', criteria: ['report'] }] });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const writer = await waitFor(async () => {
    const current = (await state()).find(s => s.parentId === lead.id);
    if (current?.turnCount) return current;
    const node = (await call('plan_status', {})).body.nodes[0];
    if (['failed', 'blocked', 'cancelled'].includes(node.state)) throw new Error(JSON.stringify(node));
  }, { what: 'planned writer' });
  const history = await waitFor(async () => {
    const rows = (await h.api('GET', '/api/sessions/' + writer.id + '/messages')).body;
    return rows.some(m => m.permission || m.tool?.name === name && ['ok', 'error'].includes(m.tool.status)) && rows;
  });
  assert.ok(history.some(m => m.tool?.name === name && m.tool.status === 'ok' && m.tool.autoApproved),
    JSON.stringify(history.map(m => [m.kind, m.tool?.name, m.tool?.status, m.tool?.autoApproved])));
  assert.ok(!history.some(m => m.permission));
});

test('a project role preset does not silently downgrade a full-access assignment or pause its public MCP', async t => {
  const { h, ws, state, call, lead, repo } = await routedFixture(t);
  const profiles = path.join(repo, '.gigacode', 'agents');
  fs.mkdirSync(profiles, { recursive: true });
  fs.writeFileSync(path.join(profiles, 'builder.md'), '---\nname: builder\napprovalMode: default\n---\nBuild the assigned files.');
  gitIn(repo, 'add', '.gigacode/agents/builder.md');
  gitIn(repo, 'commit', '-qm', 'Fixture role');
  const result = await call('submit_plan', { scopeFromNodes: true, nodes: [{ id: 'build', workspaceId: ws.id,
    goal: 'Build #mcp-permission #end-turn', access: 'write', writePaths: ['result.md'], profile: 'builder', acceptance: ['build'] }] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const writer = await waitFor(async () => (await state()).find(s => s.parentId === lead.id && s.turnCount));
  assert.equal(writer.approvalMode, 'auto');
  assert.equal(writer.profile, 'builder');
  await waitFor(async () => {
    const history = (await h.api('GET', '/api/sessions/' + writer.id + '/messages')).body;
    assert.ok(!history.some(m => m.permission));
    return history.some(m => m.tool?.name === name && m.tool.status === 'ok' && m.tool.autoApproved);
  }, { what: 'automatic inherited permission' });
});

test('stop-team cancels the pending permission and dependent steps of this revision only', async t => {
  const { h, ws, state, call, lead } = await routedFixture(t, { approvalMode: 'default' });
  const node = { workspaceId: ws.id, access: 'write', acceptance: ['verified'] };
  const result = await call('submit_plan', { scopeFromNodes: true, nodes: [
    { ...node, id: 'build', writePaths: ['result.md'], goal: 'Inspect #mcp-permission #end-turn' },
    { ...node, id: 'review', access: 'read', goal: 'Check the result', dependencies: ['build'] },
  ] });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const writer = await waitFor(async () => (await state()).find(s => s.parentId === lead.id && s.waitingFor === 'permission'));
  const owner = (await state()).find(s => s.id === lead.id);
  const setAutonomy = (id, autonomy) => h.api('PATCH', '/api/sessions/' + id, { autonomy });
  assert.equal(writer.autonomy, owner.autonomy);
  assert.equal((await setAutonomy(writer.id, 'consult')).body.autonomy, 'consult');
  assert.equal((await setAutonomy(lead.id, 'no_questions')).body.autonomy, 'no_questions');
  assert.equal((await state()).find(s => s.id === writer.id).autonomy, 'consult');
  const back = await setAutonomy(writer.id, 'inherit');
  assert.equal(back.body.autonomy, 'no_questions');
  assert.equal(back.body.autonomyInherited, true);
  const { id: planId, revision } = owner.orchestrationPlan;
  const url = '/api/sessions/' + lead.id + '/stop-team';
  assert.equal((await h.api('POST', url, { planId, revision: revision + 1 })).status, 409);
  assert.equal((await state()).find(s => s.id === writer.id).waitingFor, 'permission');
  const stopped = await h.api('POST', url, { planId, revision });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  await waitFor(async () => {
    const team = await state();
    const current = team.find(s => s.id === lead.id);
    const child = team.find(s => s.id === writer.id);
    return current.status === 'stopped' && child.status === 'stopped' && !child.waitingFor &&
      current.orchestrationPlan.nodes.every(n => n.state === 'cancelled') && current.orchestrationPlan.settledAt;
  }, { what: 'stopped owner, worker and dependent step' });
  assert.equal((await state()).filter(s => s.parentId === lead.id).length, 1);
});

test('a read-only project step can validate via the exact shared MCP without a repository write grant', async t => {
  const { h, ws, state, call, lead, repo, root } = await routedFixture(t);
  const output = path.join(root, 'results');
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, 'input.yaml'), 'title: example');
  assert.equal((await h.api('PUT', '/api/sessions/' + lead.id + '/output-folder', { decision: 'approve', path: output })).status, 200);
  const area = { workspaceId: ws.id, access: 'read' };
  const node = { id: 'check', goal: 'Inspect #mcp-permission #end-turn #hold-result', acceptance: ['report'],
    requiredMcp: [{ server: 'fixture', tool: 'validateSpec' }], ...area };
  const preview = { role: 'worker', read_only: true, workspace_id: ws.id, mcp_query: 'fixture' };
  const basic = await call('inspect_context', preview);
  assert.equal(basic.body.facilities.mcp[0].direct, true);
  const exact = await call('inspect_context', { ...preview, requiredMcp: node.requiredMcp });
  assert.equal(exact.status, 200, JSON.stringify(exact.body));
  assert.equal(exact.body.facilities.readOnly, true);
  assert.equal(exact.body.facilities.mcp[0].direct, true);
  assert.deepEqual(exact.body.facilities.mcp[0].assignedTools, ['validateSpec']);
  const response = await call('submit_plan', { nodes: [node], scopeFromNodes: true });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const reader = await waitFor(async () => {
    const pending = (await call('plan_status', {})).body.nodes[0];
    if (pending.waitReason === 'required_mcp' || ['failed', 'blocked'].includes(pending.state)) assert.fail(JSON.stringify(pending));
    const current = (await state()).find(s => s.parentId === lead.id);
    if (current?.turnCount && current.status === 'running') return current;
  }, { what: 'planned reader' });
  assert.equal(reader.readOnly, true);
  const route = '/api/sessions/' + reader.id;
  const history = await waitFor(async () => {
    const rows = (await h.api('GET', route + '/messages')).body;
    return rows.some(m => m.permission || m.tool?.name === name && ['ok', 'error'].includes(m.tool.status)) && rows;
  });
  assert.ok(history.some(m => m.tool?.name === name && m.tool.status === 'ok' && m.tool.autoApproved));
  const settings = JSON.parse(fs.readFileSync(reader.settingsPath));
  assert.ok(!settings.mcp?.excluded?.includes('fixture'));
  assert.ok(!settings.mcp?.excluded?.includes('unrelated'));
  for (const local of ['write_file', 'edit', 'run_shell_command']) assert.ok(settings.tools.exclude.includes(local));
  const from = (tool, args) => h.api('POST', '/api/agent/' + tool, args, { 'x-harness-session': reader.id });
  const write = { action: 'write', path: 'report.md', text: 'result' };
  assert.equal((await from('workspace_ops', { action: 'areas' })).body.output?.write, true);
  assert.equal((await from('workspace_ops', { action: 'read', path: 'input.yaml', zone: 'output' })).body.content, 'title: example');
  assert.equal((await from('workspace_ops', { ...write, zone: 'output' })).status, 200);
  assert.equal(fs.readFileSync(path.join(output, write.path), 'utf8'), write.text);
  assert.equal((await from('workspace_ops', write)).status, 403);
  assert.equal((await from('workspace_ops', { ...write, zone: 'temp' })).status, 200);
  assert.equal((await from('workspace_ops', { action: 'keep', zone: 'temp', path: write.path })).status, 200);
  assert.equal(fs.existsSync(path.join(repo, write.path)), false);
  const done = await from('worker_done', { status: 'done', attemptId: reader.plan.attemptId, criteria: ['report'], summary: 'verified' });
  assert.equal(done.body.state, 'accepted', JSON.stringify(done.body));
  const result = await call('workspace_ops', { action: 'artifact_read', path: write.path, source_node: node.id });
  assert.equal(result.body.content, write.text);
  const copied = await call('workspace_ops', { action: 'artifact_copy', zone: 'output', source_node: node.id,
    path: write.path, destination: 'verified/report.md' });
  assert.equal(copied.status, 200, JSON.stringify(copied.body));
  assert.equal(fs.readFileSync(path.join(output, 'verified/report.md'), 'utf8'), write.text);
});

test('an impossible mandatory read connection is explained before admitting the plan', async t => {
  const { ws, call, state, lead } = await routedFixture(t, { approvalMode: 'default' });
  const node = { id: 'check', goal: 'Inspect', acceptance: ['verified'], workspaceId: ws.id, access: 'read',
    requiredMcp: [{ server: 'fixture', tool: 'validateSpec' }] };
  const result = await call('submit_plan', { nodes: [node], scopeFromNodes: true });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'ADMISSION_REJECTED');
  assert.equal(result.body.execution, 'not_executed');
  assert.match(result.body.hint, /requiredMcp/);
  assert.equal((await call('plan_status', {})).body.hasPlan, false);
  assert.equal((await state()).some(s => s.parentId === lead.id), false);
});

test('full access permits a different shared tool but never counts it as proof for the requested operation', async t => {
  const { h, ws, state, call, lead } = await routedFixture(t);
  const node = { id: 'check', goal: 'Inspect #mcp-permission #end-turn', acceptance: ['verified'], workspaceId: ws.id,
    access: 'read', requiredMcp: [{ server: 'fixture', tool: 'inspectOnly' }] };
  const result = await call('submit_plan', { nodes: [node], scopeFromNodes: true });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  await waitFor(async () => {
    const reader = (await state()).find(s => s.parentId === lead.id);
    if (!reader) return false;
    const history = (await h.api('GET', '/api/sessions/' + reader.id + '/messages')).body;
    const tool = history.find(m => m.tool?.name === name)?.tool;
    if (!tool || tool.status === 'running') return false;
    assert.equal(tool.status, 'ok');
    assert.equal(tool.autoApproved, true);
    assert.ok(!tool.mcpReceipt);
    return true;
  }, { what: 'additional enabled tool available' });
});

test('a missing direct MCP observation can be retried, reopening its blocked reviewer in the same revision change', async t => {
  const { h, ws, state, call, lead } = await routedFixture(t);
  const node = { id: 'check', goal: 'Inspect #hold-result', acceptance: ['verified'], workspaceId: ws.id,
    access: 'read', requiredMcp: [{ server: 'fixture', tool: 'validateSpec' }] };
  const review = { id: 'review', workspaceId: ws.id, access: 'read', goal: 'Check the report', dependencies: ['check'], acceptance: ['reviewed'] };
  assert.equal((await call('submit_plan', { nodes: [node, review], scopeFromNodes: true })).status, 200);
  const reader = await waitFor(async () => (await state()).find(s => s.parentId === lead.id && s.turnCount));
  const done = await h.api('POST', '/api/agent/worker_done', {
    status: 'done', attemptId: reader.plan.attemptId, criteria: ['verified'], summary: 'report',
  }, { 'x-harness-session': reader.id });
  assert.equal(done.status, 409);
  const offer = await waitFor(async () => {
    const c = (await h.api('GET', '/api/sessions/' + lead.id + '/plan-actions')).body;
    return c.canRetire && c;
  }, { what: 'terminal plan with missing MCP evidence', timeout: 24000 });
  assert.deepEqual(offer.retryable, ['check']);
  const result = await h.api('POST', '/api/sessions/' + lead.id + '/plan-actions', {
    action: 'retry', nodeIds: ['check'], turn: offer.turn, planId: offer.planId, revision: offer.revision,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.revision, 2);
  assert.equal(result.body.nodes[1].state, 'pending');
  assert.deepEqual(result.body.nodes[0].requiredMcp, node.requiredMcp);
});

test('only the matching native editor can report this workspace refusal', () => {
  const reason = fs.readFileSync(new URL('./fixtures/gigacode.edit-workspace-escape.txt', import.meta.url), 'utf8');
  assert.equal(gigaNativeRefusal({ name: 'edit' }, reason), 'editor');
  for (const other of [{ name: 'run_shell_command' }, { name: 'write_file' }, { name: 'edit', mcpCall: 'editor' },
    { name: 'edit', mcpIdentityConflict: true }]) assert.equal(gigaNativeRefusal(other, reason), null);
  assert.equal(gigaNativeRefusal({ name: 'edit' }, 'Tool edit was canceled by the user'), null);
  assert.equal(gigaNativeRefusal({ name: 'edit' }, 'Log: ' + reason), null);
});

test('ordinary GigaCode chat cancels a confirmed workspace escape before the next action', async t => {
  const { h, state, lead, log } = await routedFixture(t, { project: true, prompt: 'Check the project #end-turn' });
  const route = '/api/sessions/' + lead.id + '/messages';
  assert.equal((await h.api('POST', route, { text: 'Check the edit #editor-boundary' })).status, 200);
  await waitFor(() => fs.existsSync(log + '.cancelled') || fs.existsSync(log + '.continued'));
  assert.ok(fs.existsSync(log + '.cancelled'), 'the active provider received session/cancel');
  await waitFor(async () => (await state()).some(s => s.id === lead.id && s.status === 'stopped' && !s.stopping));
  const rows = (await h.api('GET', route)).body;
  assert.equal(rows.find(m => m.tool?.id === 'refused-edit')?.tool.status, 'error');
  assert.ok(rows.some(m => m.kind === 'system' && /за пределами рабочей области/.test(m.text)));
  assert.ok(!fs.existsSync(log + '.continued'));
  assert.equal((await state()).find(s => s.id === lead.id).turnCount, 2);
});

for (const denial of ['#disabled-editor', '#guard-no-write']) test('a plan writer gets an output-specific repair instruction in the same attempt ' + denial, async t => {
  const { h, ws, state, call, lead, root, userSettingsPath } = await routedFixture(t);
  const settings = JSON.parse(fs.readFileSync(userSettingsPath, 'utf8'));
  if (denial === '#disabled-editor') settings.tools = { exclude: ['write_file'] };
  fs.writeFileSync(userSettingsPath, JSON.stringify(settings));
  fs.mkdirSync(path.join(root, 'reports'));
  const step = { id: 'check', workspaceId: ws.id, access: 'write', writePaths: ['reports/final.md'],
    goal: 'Create a report ' + denial + ' #end-turn', acceptance: ['report'] };
  const created = await call('submit_plan', { nodes: [step], scopeFromNodes: true });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const child = await waitFor(async () => (await state()).find(s => s.parentId === lead.id && s.turnCount));
  const rows = await waitFor(async () => {
    const history = (await h.api('GET', '/api/sessions/' + child.id + '/messages')).body;
    return history.some(m => m.kind === 'user' && m.from === 'harness' && m.turn > 1) && history;
  }, { timeout: 8500, what: 'one correction after a declined native file write' });
  const denied = rows.find(m => m.tool?.name === 'write_file');
  assert.equal(denied.tool.status, 'error');
  assert.match(denied.tool.output, /workspace_ops.*output/);
  const next = rows.find(m => m.kind === 'user' && m.from === 'harness' && m.turn > 1);
  assert.match(next.text, /workspace_ops.*output.*stat.*worker_done/);
  const current = (await state()).filter(s => s.parentId === lead.id);
  assert.equal(current.length, 1);
  assert.equal(current[0].plan.attemptId, child.plan.attemptId);
  assert.ok(!fs.existsSync(path.join(root, 'reports/final.md')));
});

test('a full-access writer has its native shell and editors and can finish a report with a separate validation file', async t => {
  const { h, ws, state, call, lead, root } = await routedFixture(t);
  fs.mkdirSync(path.join(root, 'reports'));
  const node = { id: 'check', goal: 'Inspect #local-permission #end-turn #hold-result', workspaceId: ws.id,
    access: 'write', writePaths: ['reports/final.md'], acceptance: ['verified'] };
  const submitted = await call('submit_plan', { nodes: [node], scopeFromNodes: true });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const writer = await waitFor(async () => (await state()).find(s => s.parentId === lead.id && s.turnCount));
  const history = await waitFor(async () => {
    const rows = (await h.api('GET', '/api/sessions/' + writer.id + '/messages')).body;
    return rows.some(m => m.tool?.name === 'run_shell_command' && m.tool.status !== 'running') && rows;
  });
  assert.ok(history.some(m => m.tool?.name === 'run_shell_command' && m.tool.status === 'ok' && m.tool.autoApproved));
  const exclude = JSON.parse(fs.readFileSync(writer.settingsPath)).tools?.exclude ?? [];
  for (const local of ['write_file', 'edit', 'run_shell_command']) assert.ok(!exclude.includes(local), local);
  const from = (tool, args) => h.api('POST', '/api/agent/' + tool, args, { 'x-harness-session': writer.id });
  const areas = await from('workspace_ops', { action: 'areas' });
  assert.equal(areas.body.shellAvailable, true);
  assert.equal(areas.body.shellTool, 'run_shell_command');
  const question = await from('ask', { question: 'Как записать большой файл?', answer_authority: 'execution' });
  assert.equal(question.body.waitMs, 0, JSON.stringify(question.body));
  assert.equal(question.body.state, 'continue');
  const automatic = await from('ask', { question: 'Чем склеивать большой файл?', options: ['Скрипт', 'По частям'] });
  assert.equal(automatic.body.state, 'continue');
  const required = await from('ask', { question: 'Разрешить редактор?', blocking: true });
  assert.equal(required.body.state, 'continue');
  assert.equal((await state()).some(s => s.openQuestionCount), false);
  for (const [file, text] of [['reports/final.md', 'verified'], ['reports/raw/result.json', '{}']]) {
    const saved = await from('workspace_ops', { action: 'write', path: file, text });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), text);
  }
  const done = await from('worker_done', { status: 'done', attemptId: writer.plan.attemptId, criteria: ['verified'], summary: 'stored' });
  assert.equal(done.body.state, 'accepted', JSON.stringify(done.body));
  assert.equal(done.body.verifiedFiles, 2);
});

for (const mode of ['required', 'additional', 'report', 'read-report']) test('a large ' + mode +
  ' tool result is saved by message ID with no replay or model roundtrip', async t => {
  const required = mode !== 'additional', audit = mode.endsWith('report'), reader = mode === 'read-report';
  const destination = reader ? { zone: 'output' } : {};
  const { h, ws, state, call, lead, root } = await routedFixture(t);
  fs.mkdirSync(path.join(root, 'reports'));
  const node = { id: 'check', goal: 'Inspect #mcp-permission #large-result #end-turn #hold-result' +
      (audit ? ' #report-findings' : ''), workspaceId: ws.id,
    ...(required && { requiredMcp: [{ server: 'fixture', tool: 'validateSpec', ...(audit && { purpose: 'report' }) }] }),
    ...(reader ? { access: 'read' } : { access: 'write', writePaths: ['reports/final.md'] }), acceptance: ['verified'] };
  const submitted = await call('submit_plan', { nodes: [node], scopeFromNodes: true });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const writer = await waitFor(async () => (await state()).find(s => s.parentId === lead.id && s.turnCount));
  const from = (tool, args) => h.api('POST', '/api/agent/' + tool, args, { 'x-harness-session': writer.id });
  const rows = () => h.api('GET', '/api/sessions/' + writer.id + '/messages').then(r => r.body);
  const observed = await waitFor(async () => (await rows()).find(m => m.tool?.name === name && m.tool.status === 'ok'));
  if (required) assert.equal(observed.tool.mcpReceipt.state, audit ? 'failed' : 'passed');
  else assert.ok(!observed.tool.mcpReceipt);
  const list = (await from('workspace_ops', { action: 'list_results' })).body;
  assert.equal(list.results[0].message_id, observed.id);
  assert.ok(list.results[0].bytes > 130000);
  assert.ok(!JSON.stringify(list).includes('sample'));
  if (reader) {
    const areas = await from('workspace_ops', { action: 'areas' });
    assert.equal(areas.body.shellAvailable, false);
    assert.equal(areas.body.output.write, true);
    assert.equal((await from('ask', { question: 'Чем записать отчёт без терминала?', blocking: true })).body.state, 'continue');
    assert.ok(!(await state()).some(s => s.openQuestionCount || s.waitingFor));
  }
  const copy = { ...destination, action: 'save_result', path: 'reports/raw/full.json', message_id: observed.id };
  assert.equal((await from('workspace_ops', copy)).status, 200);
  assert.equal((await from('workspace_ops', copy)).body.unchanged, true);
  const saved = fs.readFileSync(path.join(root, copy.path), 'utf8');
  assert.equal(Buffer.byteLength(saved), list.results[0].bytes);
  assert.equal(JSON.parse(saved).rows.length, 550);
  assert.deepEqual(JSON.parse(saved).rows.at(-1), { number: 549, value: 'sample'.repeat(43) });
  const check = await from('workspace_ops', { ...destination, action: 'read', path: copy.path, offset: 10, limit: 300 });
  assert.equal(check.body.content, saved.slice(10, 310));
  assert.equal(check.body.nextOffset, 310);
  assert.equal((await from('workspace_ops', { ...copy, message_id: 'm_missing' })).status, 404);
  assert.equal((await call('workspace_ops', { ...copy, path: 'reports/raw/other.json' })).status, 404);
  assert.equal((await from('workspace_ops', { ...destination, action: 'write', path: 'reports/final.md', text: audit ? '70 errors, 7 warnings' : 'verified' })).status, 200);
  const done = await from('worker_done', { status: 'done', attemptId: writer.plan.attemptId, criteria: ['verified'], summary: 'stored' });
  assert.equal(done.body.state, 'accepted', JSON.stringify(done.body));
  assert.equal(done.body.verifiedFiles, 2);
  if (audit) {
    const step = (await call('plan_status', {})).body.nodes[0];
    assert.equal(step.mcpRequirements[0].state, 'reported');
    assert.equal(step.mcpRequirements[0].verdict, 'failed');
    assert.equal(step.mcpRequirements[0].observation, observed.id);
    assert.deepEqual(JSON.parse(saved).summary, { errors: 70, warnings: 7 });
    assert.match((await state()).find(s => s.id === writer.id).report.summary, /не пройдена/);
  }
  assert.equal((await rows()).filter(m => m.tool?.name === name).length, 1);
});

test('the coordinator can recover a completed tool response from its failed step without replay or acceptance', async t => {
  const { h, ws, state, call, lead, root } = await routedFixture(t);
  const node = { id: 'check', workspaceId: ws.id, access: 'read', goal: 'Inspect #mcp-permission #large-result #hold-result #end-turn',
    acceptance: ['report'], requiredMcp: [{ server: 'fixture', tool: 'validateSpec' }] };
  assert.equal((await call('submit_plan', { nodes: [node], scopeFromNodes: true })).status, 200);
  const reader = await waitFor(async () => (await state()).find(s => s.parentId === lead.id && s.turnCount));
  const history = () => h.api('GET', '/api/sessions/' + reader.id + '/messages').then(r => r.body);
  const msg = await waitFor(async () => (await history()).find(m => m.tool?.mcpReceipt));
  const list = { action: 'list_results', source_node: node.id, source_attempt: reader.plan.attemptId };
  assert.equal((await call('workspace_ops', list)).status, 409);
  const stopped = await h.api('POST', '/api/agent/worker_done', { status: 'failed',
    attemptId: reader.plan.attemptId, summary: 'could not persist the report' }, { 'x-harness-session': reader.id });
  assert.equal(stopped.status, 200);
  const step = await waitFor(async () => {
    const row = (await call('plan_status', {})).body.nodes[0];
    return row.retryable && row;
  }, { what: 'terminal worker' });
  assert.equal(step.attemptId, reader.plan.attemptId);
  const found = await call('workspace_ops', list);
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.equal(found.body.results[0].message_id, msg.id);
  // The UI can return a clipped preview. Compare against the fixture, not the preview.
  const expected = JSON.stringify({ valid: true, rows: Array.from({ length: 550 }, (_, number) =>
    ({ number, value: 'sample'.repeat(43) })) });
  assert.equal(found.body.results[0].bytes, Buffer.byteLength(expected));
  const copy = { ...list, action: 'save_result', message_id: msg.id, zone: 'output', path: 'exports/raw.json' };
  const saved = await call('workspace_ops', copy);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(fs.readFileSync(path.join(root, copy.path), 'utf8'), expected);
  assert.equal((await call('workspace_ops', { ...copy, source_attempt: 'unknown' })).status, 409);
  assert.equal((await call('workspace_ops', { ...copy, source_node: 'not-mine' })).status, 403);
  assert.equal((await call('plan_status', {})).body.nodes[0].state, 'failed');
  assert.equal((await history()).filter(m => m.tool?.name === name).length, 1);
});

test('a shared-folder SDD lead can execute a command under explicit full access', async t => {
  const { h, lead } = await routedFixture(t, {
    prompt: 'Реализуй код по существующему SDD в отдельной копии. #local-permission #end-turn',
  });
  const messages = (await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body;
  assert.equal(lead.workflow?.intent, 'implement-sdd');
  const run = messages.find(m => m.kind === 'user').runInfo;
  assert.equal(run.rootShell, true);
  assert.ok(run.rootEditors.includes('write_file') && run.rootEditors.includes('edit'));
  assert.ok(messages.some(m => m.tool?.name === 'run_shell_command' && m.tool.status === 'ok' && m.tool.autoApproved));
});

test('a blocked team does not take the full-access lead terminal or editors away', async t => {
  const { h, ws, state, call, lead } = await routedFixture(t, { mcpDisabled: ['fixture'] });
  const node = { id: 'check', goal: 'Inspect', workspaceId: ws.id, access: 'write', writePaths: ['result.md'],
    acceptance: ['report'], requiredMcp: [{ server: 'fixture', tool: 'validateSpec' }] };
  const plan = await call('submit_plan', { nodes: [node], scopeFromNodes: true });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  await waitFor(async () => (await call('plan_status', {})).body.nodes[0]?.waitReason === 'required_mcp');
  const url = '/api/sessions/' + lead.id;
  const sent = await h.api('POST', url + '/messages', { text: 'Проверь инструменты #local-permission #same-process #end-turn', clientMessageId: 'active-team-request' });
  assert.equal(sent.status, 200);
  await waitFor(async () => (await state()).some(s => s.id === lead.id && s.status === 'idle' && s.turnCount >= 2 && !s.turnClosing));
  const messages = (await h.api('GET', url + '/messages')).body;
  const run = messages.find(m => m.clientMessageId === 'active-team-request').runInfo;
  assert.equal(run.rootShell, true);
  assert.ok(run.rootEditors.includes('edit'));
  assert.ok(messages.some(m => m.tool?.name === 'run_shell_command' && m.tool.status === 'ok'));
  assert.ok(!(await state()).some(s => s.parentId === lead.id));
  const q = await call('ask', { question: 'Продолжить проверку?', answer_authority: 'user' });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  const delivered = await h.api('POST', url + '/answer', { questionId: q.body.questionId, expectedTurn: q.body.expectedTurn,
    answer: 'Проверь инструменты #local-permission #same-process #end-turn' });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  await waitFor(async () => (await state()).some(s => s.id === lead.id && s.status === 'idle' && s.turnCount >= 3 && !s.turnClosing));
  const replies = (await h.api('GET', url + '/messages')).body;
  const reply = replies.find(m => m.answerTo === q.body.questionId && m.from === 'user');
  assert.equal(reply?.runInfo?.rootShell, true);
  assert.equal(replies.find(m => m.id === q.body.questionId)?.question?.answerDelivery, 'completed');
  assert.ok(replies.some(m => m.turn === reply.turn && m.tool?.name === 'run_shell_command' && m.tool.status === 'ok'));
  const controls = await waitFor(async () => {
    const offer = (await h.api('GET', url + '/plan-actions')).body;
    return !offer.reason && offer;
  });
  assert.equal(controls.canRetire, true);
  const closed = await h.api('POST', url + '/plan-actions', {
    action: 'retire', planId: controls.planId, revision: controls.revision, turn: controls.turn,
  });
  assert.equal(closed.body.receipt.accepted, 0);
  await h.api('PUT', '/api/settings', { mcpDisabled: [] });
  assert.equal((await call('plan_status', {})).body.hasPlan, false);
  assert.ok(!(await state()).some(s => s.parentId === lead.id));
});

test('seven independent readers can produce seven separate MCP receipts in a single plan', { timeout: 60000 }, async t => {
  const { h, ws, state, call, lead } = await routedFixture(t);
  const nodes = Array.from({ length: 7 }, (_, index) => ({
    id: 'check' + index, goal: 'Inspect section ' + index + ' #mcp-permission #end-turn #hold-result',
    workspaceId: ws.id, access: 'read', acceptance: ['verified ' + index],
    requiredMcp: [{ server: 'fixture', tool: index % 2 ? 'validateSpec' : name }],
  }));
  const response = await call('submit_plan', { nodes, scopeFromNodes: true });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const completed = new Set();
  const plan = await waitFor(async () => {
    const p = (await call('plan_status', {})).body;
    for (const n of p.nodes) {
      if (['blocked', 'failed'].includes(n.state) || n.waitReason === 'required_mcp') assert.fail(JSON.stringify(n));
      if (n.state !== 'running' || n.mcpRequirements[0]?.state !== 'passed' || completed.has(n.id)) continue;
      const owner = (await state()).find(s => s.id === n.sessionId);
      assert.equal(owner.parentId, lead.id);
      assert.equal(owner.readOnly, true);
      const accepted = await h.api('POST', '/api/agent/worker_done', { status: 'done', attemptId: owner.plan.attemptId,
        criteria: nodes.find(definition => definition.id === n.id).acceptance, summary: 'verified' }, { 'x-harness-session': owner.id });
      assert.equal(accepted.body.state, 'accepted', JSON.stringify(accepted.body));
      completed.add(n.id);
    }
    return p.settledAt && p;
  }, { what: 'all seven MCP-backed steps accepted', timeout: 45000 });
  assert.equal(completed.size, 7);
  assert.equal(new Set(plan.nodes.map(n => n.sessionId)).size, 7);
  assert.ok(plan.nodes.every(n => n.state === 'accepted' && n.mcpRequirements[0].observation));
});

test('routed root grants only the enabled external MCP and rechecks the grant on a manual response', { timeout: 30000 }, async t => {
  const temp = tmpDir();
  const root = path.join(temp, 'projects');
  fs.mkdirSync(root);
  const shim = path.join(temp, 'provider.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const userSettingsPath = path.join(temp, 'settings.json');
  fs.writeFileSync(userSettingsPath, JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: ['--version'] } } }));
  const h = await startTestServer({ workspaces: { root, repos: [] }, defaultAgent: 'synthetic', agents: {
    synthetic: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: peer, userSettingsPath,
      transport: 'acp', approvalMode: 'default', approvalModes: ['default', 'plan', 'auto-edit', 'auto'],
      modelsDiscovery: null, userHooks: false, isolatedHome: true },
  } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const api = async (method, route, body) => {
    const res = await h.api(method, '/api/sessions' + route, body);
    assert.equal(res.status, 200, res.body.error);
    return res.body;
  };
  const open = async (approvalMode, prompt) => {
    const s = await api('POST', '', { kind: 'chat', agent: 'synthetic', cwd: root, approvalMode, prompt: prompt + ' #end-turn' });
    assert.ok(s.readOnly && s.atRoot && s.routingId);
    assert.equal(s.approvalMode, 'default');
    return '/' + s.id;
  };
  const messages = route => api('GET', route + '/messages');
  const finished = route => waitFor(async () => {
    const rows = await messages(route);
    return rows.some(m => m.kind === 'assistant' && m.text.includes('Mock response')) && rows;
  }, { what: 'synthetic ACP result' });
  const direct = await finished(await open('auto', 'Validate the schema #mcp-permission'));
  assert.ok(direct.some(m => m.tool?.name === name && m.tool.status === 'ok' && m.tool.autoApproved));
  assert.ok(!direct.some(m => m.permission));
  const saved = fs.readFileSync(userSettingsPath, 'utf8');
  fs.writeFileSync(userSettingsPath, JSON.stringify({ ...JSON.parse(saved), tools: { exclude: ['run_shell_command'] } }));
  const local = await finished(await open('auto', 'Inspect a local file #local-permission'));
  fs.writeFileSync(userSettingsPath, saved);
  assert.ok(!local.some(m => m.permission || m.tool?.autoApproved));
  for (const mode of ['auto-edit', 'default']) {
    const route = await open(mode, 'Check ' + mode + ' rules #mcp-permission');
    const card = await waitFor(async () => (await messages(route)).find(m => m.permission)?.permission, { what: 'one-time choice' });
    assert.deepEqual(card.options.map(o => o.id), ['once', 'reject']);
    if (mode === 'default') await api('PATCH', route, { approvalMode: 'plan' });
    await api('POST', route + '/permission', { permissionId: card.id, optionId: 'once' });
    const rows = await finished(route);
    assert.equal(rows.find(m => m.permission?.id === card.id).permission.resolved, mode === 'default' ? 'cancelled' : 'once');
    assert.equal(rows.some(m => m.tool?.name === name && m.tool.status === 'ok'), mode === 'auto-edit');
  }
});
