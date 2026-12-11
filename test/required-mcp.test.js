import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { normalize } from '../server/launchers.js';
import { acpEvents } from '../server/acp.js';
import { mcpResultReceipt, planMcp, requiredMcpFacts } from '../server/required-mcp.js';
import { makeRepo, tmpDir, rmrf, waitFor, startTestServer } from './helpers.js';

const requirement = [{ server: 'fixture', tool: 'validate' }];
const expected = [{ ...requirement[0], expect: { path: ['valid'], op: 'equals', value: true } }];

test('qualified provider identities survive headless and ACP; text, wrapper inputs and search results cannot certify a call', () => {
  const fixtures = (name) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const headless = fixtures('gigacode.slash.ndjson').flatMap((frame) => normalize(frame));
  assert.equal(headless.find((event) => event.id === 'call_get_1').mcpCall, 'mcp__onework__sbertrack_getIssue');
  const late = fixtures('gigacode.acp-late-input.ndjson')[4];
  assert.ok(!acpEvents(late)[0].mcpCall); // internal Harness service
  const meta = { ...late._meta, serverId: 'fixture', toolName: 'mcp__fixture__validate' };
  assert.equal(acpEvents({ ...late, _meta: meta })[0].mcpCall, meta.toolName);
  assert.ok(!acpEvents({ ...late, _meta: { ...meta, serverId: 'other' } })[0].mcpCall);
  assert.ok(!acpEvents({ ...late, _meta: {}, title: meta.toolName })[0]?.mcpCall);
  for (const wrapper of ['tool_search', 'tool_call']) {
    assert.ok(!normalize({ type: 'tool_use', tool_name: wrapper, parameters: { toolName: meta.toolName } })[0].mcpCall);
  }
  for (const bad of [null, 'fixture', [{ server: 'harness' }], [{ server: 'fixture', proof: 'ok' }]]) {
    assert.throws(() => planMcp(bad), { status: 400 });
  }
});

test('MCP JSON content and structuredContent retain negative and unknown domain outcomes on successful transports', () => {
  const name = 'mcp__fixture__validate';
  const proof = (body) => mcpResultReceipt(expected, name, { output: JSON.stringify({ status: 200, isError: false, ...body }) }, 'passed');
  assert.equal(proof({ structuredContent: { verdict: 'REJECTED' } }).state, 'failed');
  assert.equal(proof({ content: [{ type: 'text', text: '{"valid":false}' }] }).state, 'failed');
  const blocks = [{ type: 'text', text: 'Operation finished.' }, { type: 'text', text: '{"passed":false}' }];
  const headless = normalize({ type: 'tool_result', status: 'success', tool_id: 'a', content: blocks })[0];
  const acp = acpEvents({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed',
    content: blocks.map((content) => ({ type: 'content', content })) }).at(-1);
  for (const event of [headless, acp]) assert.equal(mcpResultReceipt(requirement, name, event, 'passed').state, 'failed');
  const key = JSON.stringify(expected[0].expect);
  assert.equal(proof({ structuredContent: { valid: true } }).assertions[key], 'passed');
  assert.equal(proof({ content: [{ type: 'text', text: 'Validation succeeded.' }] }).assertions[key], 'unknown');
});

test('plan evidence only counts the latest completed observation for a tool and its owning attempt', () => {
  const worker = { id: 'writer', plan: { attemptId: 'attempt', revision: 3 } };
  const msg = { id: 'm_1', kind: 'tool', turn: 1, sessionId: 'writer', tool: { evidenceLease: 'lease',
    mcpReceipt: { call: 'mcp__fixture__validate', state: 'passed', attemptId: 'attempt', revision: 3 } } };
  const fact = (messages, permissionReason = 'available') => requiredMcpFacts(requirement,
    () => ({ available: permissionReason === 'available', permissionReason }), worker, messages)[0];
  assert.equal(fact([msg]).observation, msg.id);
  for (const change of [{ kind: 'assistant' }, { sessionId: 'other' }, { tool: { ...msg.tool, evidenceLease: null } },
    { tool: { ...msg.tool, mcpReceipt: { ...msg.tool.mcpReceipt, attemptId: 'old' } } }]) {
    assert.equal(fact([{ ...msg, ...change }]).state, 'unknown');
  }
  const bad = { ...msg, id: 'm_2', tool: { ...msg.tool, mcpReceipt: { ...msg.tool.mcpReceipt, state: 'failed' } } };
  assert.equal(fact([msg, bad]).state, 'failed');
  assert.equal(fact([bad, msg]).state, 'passed');
  assert.equal(fact([msg], 'globally_disabled').state, 'denied');
});

test('required validation only holds its branch, rechecks permission, rejects plain reports, and retries with fresh proof', async (t) => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const check = path.join(root, 'check.cjs');
  fs.writeFileSync(check, 'process.exitCode = 0;');
  const h = await startTestServer({ workspaces: { repos: [repo] }, mcpDisabled: ['fixture'],
    agentMcpServers: { fixture: { command: process.execPath, args: ['--version'] } },
    orchestration: { review: { promptTemplate: '#reviewer round={round} approve-at=1' } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = (await h.api('GET', '/api/state')).body;
  const workspaceId = state.workspaces.find((ws) => ws.isGit).id;
  await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [workspaceId]: '"' + process.execPath + '" "' + check + '"' } } });
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const node = (id, options) => ({ id, workspaceId, goal: '#done ready', access: 'read', acceptance: ['tested'], ...options });
  const nodes = [node('generate', { optionalMcp: requirement }), node('verify', { access: 'write', requiredMcp: expected }),
    node('use', { dependencies: ['verify'] })];
  const submit = await tool(owner, 'submit_plan', { nodes });
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  const plan = async () => (await tool(owner, 'plan_status', {})).body;
  const first = await waitFor(async () => { const p = await plan(); return p.nodes[0].state === 'accepted' && p; });
  assert.equal(first.nodes[1].waitReason, 'required_mcp');
  assert.equal(first.nodes[1].mcpRequirements[0].state, 'denied');
  assert.ok(!first.nodes[1].sessionId);
  assert.equal(first.nodes[2].state, 'pending');
  assert.equal((await h.api('PUT', '/api/settings', { mcpDisabled: [] })).status, 200);
  const blocked = await waitFor(async () => { const p = await plan(); return p.settledAt && p; }, { timeout: 35000 });
  assert.equal(blocked.nodes[1].state, 'blocked', JSON.stringify(blocked.nodes));
  assert.equal(blocked.nodes[1].mcpRequirements[0].state, 'unknown');
  assert.ok(blocked.nodes[1].mcpCheckpoint?.head);
  const weakened = await tool(owner, 'revise_plan', { revision: blocked.revision, nodes: nodes.map((n) =>
    n.id === 'verify' ? { ...n, requiredMcp: [], optionalMcp: expected } : n) });
  assert.equal(weakened.status, 409);
  assert.match(weakened.body.error, /validator|fixture/);
  const retry = await tool(owner, 'revise_plan', { revision: blocked.revision, retryMcp: 'verify',
    nodes: nodes.map((n) => n.id === 'verify' ? { ...n, goal: '#mcp-proof\n#done ready' } : n) });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  const settled = await waitFor(async () => { const p = await plan(); return p.settledAt && p; }, { timeout: 45000 });
  if (settled.nodes[1].state !== 'accepted') {
    const history = (await h.api('GET', '/api/sessions/' + settled.nodes[1].sessionId + '/messages')).body;
    const node = settled.nodes[1];
    const task = (await h.api('GET', '/api/state')).body.tasks.find((t) => t.id === node.taskId);
    assert.fail(JSON.stringify({ state: node.state, reason: node.reason, checks: task?.checks?.state,
      review: task?.review?.state, reviewer: task?.review?.reviewerSessionId,
      lastCheck: task?.log?.findLast((entry) => entry.type === 'checks'), tools: history.filter((m) => m.kind === 'tool').map(({ turn, tool }) =>
        ({ turn, name: tool.name, status: tool.status, call: tool.mcpCall, bound: !!tool.evidenceLease,
          output: tool.name === 'harness.worker_done' ? tool.output : undefined, receipt: tool.mcpReceipt })) }));
  }
  assert.deepEqual(settled.nodes.map((n) => n.state), ['accepted', 'accepted', 'accepted'], JSON.stringify(settled.nodes));
  assert.equal(settled.nodes[0].sessionId, first.nodes[0].sessionId);
  assert.notEqual(settled.nodes[1].sessionId, blocked.nodes[1].sessionId);
  assert.equal(settled.nodes[1].mcpRequirements[0].state, 'passed');
  assert.ok(settled.nodes[1].mcpRequirements[0].observation);
});

test('direct ACP worker reports an HTTP 200 negative verdict, then accepts a positive call in a separate worker', async (t) => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer({ workspaces: { repos: [repo] },
    agentMcpServers: { fixture: { command: process.execPath, args: ['--version'] } },
    agents: { fixtureAcp: { launcher: 'mock', transport: 'acp', approvalMode: 'auto', approvalModes: ['default', 'auto'],
      command: [process.execPath, path.join(import.meta.dirname, '..', 'scripts', 'mock-acp-agent.js')] } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  for (const [mode, status] of [['negative', 409], ['missing', 409], ['positive', 200]]) {
    const launched = await tool(owner, 'worker_start', { spec: '#mcp-' + mode, agent: 'fixtureAcp', requiredMcp: expected });
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    const sid = launched.body.id;
    await waitFor(async () => (await h.api('GET', '/api/sessions/' + sid + '/messages')).body.some((m) =>
      m.tool?.mcpReceipt?.call === 'mcp__fixture__validate'), { what: 'bound ACP proof' });
    const report = await tool(sid, 'worker_done', { status: 'done', summary: 'Validation succeeded.' });
    assert.equal(report.status, status, JSON.stringify(report.body));
    if (status === 409) assert.match(report.body.error, mode === 'missing' ? /unknown/ : /failed/);
  }
});
