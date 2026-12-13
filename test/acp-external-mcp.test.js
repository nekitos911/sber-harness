import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createAcp } from '../server/acp.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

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

function setup(t) {
  const cwd = tmpDir();
  const acp = createAcp();
  t.after(async () => { acp.close(); await acp.waitForRetired('owner'); rmrf(cwd); });
  const session = { kind: 'chat', atRoot: true, role: 'coordinator', routingId: 'r', readOnly: true, workspaceFence: true,
    approvalMode: 'default', delegatedApprovalMode: 'auto', workRoute: { state: 'ready', executionMode: 'solo' } };
  const run = (calls, externalMcpPermission, stopReason = 'end_turn', readOnly = false) => {
    const events = [];
    const turn = acp.turn({ sid: 'owner', agent: 'fixture', launcher: { id: 'mock', acpArgs: () => [] },
      command: { file: process.execPath, args: [peer] }, cwd, roots: [cwd],
      env: { ...process.env, MOCK_PERMISSION_FRAMES: '1' }, logFile: path.join(cwd, 'log'), prompt: JSON.stringify({ calls, stopReason }), readOnly,
      ctx: { session, harnessMcp: { command: process.execPath }, externalMcpPermission, workspaceToolAllowed: tool => tool === 'whoami' },
      onEvent: e => events.push(e), idleMs: 0 });
    return { events, turn, async finish() {
      const result = await turn.done;
      assert.equal(result.error, null);
      return { result, outcomes: JSON.parse(events.find(e => e.type === 'text').text), events };
    } };
  };
  return { acp, run };
}

test('external MCP uses the current turn grant on a warm fenced connection, including revocation', { timeout: 15000 }, async t => {
  const { acp, run } = setup(t);
  const auto = await run([permission({ toolName: name })], server => server === 'fixture' ? 'auto' : null).finish();
  assert.deepEqual(auto.outcomes, [selected(allow)]);
  assert.equal(auto.events.find(e => e.type === 'permission_auto').tool, name);
  const pid = acp.pid('owner');
  let right = 'ask';
  for (const choice of [allow, reject, 'revoke']) {
    const offered = run([permission()], () => right, choice === allow ? 'end_turn' : 'cancelled');
    const card = await waitFor(() => offered.events.find(e => e.type === 'permission'));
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
