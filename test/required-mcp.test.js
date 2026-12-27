import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { normalize } from '../server/launchers.js';
import { acpEvents } from '../server/acp.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { validatePlan } from '../server/orchestration-plan.js';
import { mcpResultReceipt, planMcp, requiredMcpFacts, validationArtifact } from '../server/required-mcp.js';
import { makeRepo, tmpDir, rmrf, waitFor, startTestServer } from './helpers.js';

const requirement = [{ server: 'fixture', tool: 'validate' }];
const expected = [{ ...requirement[0], expect: { path: ['valid'], op: 'equals', value: true } }];

test('plan MCP validation identifies a bad row without echoing any argument values', () => {
  const node = { id: 'peer', workspaceId: 'ws', goal: 'PRIVATE', access: 'read', acceptance: ['PRIVATE'] };
  const parse = properties => validatePlan([{ ...node, id: 'first' }, { ...node, ...properties }], () => true);
  assert.deepEqual(parse({ requiredMcp: null, optionalMcp: [] }), parse({}));
  assert.deepEqual(parse({ optionalMcp: null, requiredMcp: expected })[1].requiredMcp, expected);
  assert.throws(() => parse({ requiredMcp: null, agent: 'alternate' }), { status: 400 });
  for (const [row, suffix] of [
    [null, ''], [{}, '.server'], [{ server: 'harness', tool: 'send_message' }, '.server'],
    [{ server: 'PRIVATE__bad' }, '.server'], [{ server: 'PRIVATE', tool: 'mcp__other__foo' }, '.tool'],
    [{ server: 'PRIVATE', tool: '' }, '.tool'], [{ server: 'PRIVATE', purpose: 'report' }, '.tool'],
    [{ ...expected[0], purpose: 'report' }, '.purpose'], [{ ...requirement[0], operation: 'PRIVATE' }, '.operation'],
    [{ ...requirement[0], artifactPath: '../PRIVATE' }, '.artifactPath'],
    [{ ...requirement[0], expect: { ...expected[0].expect, path: ['PRIVATEtoken'] } }, '.expect.path'],
    [{ ...requirement[0], expect: { ...expected[0].expect, value: 'PRIVATE'.repeat(50) } }, '.expect.value'],
    [{ ...requirement[0], PRIVATE: true }, ''],
  ]) {
    assert.throws(() => parse({ optionalMcp: [...requirement, row] }), error => {
      assert.equal(error.status, 400);
      assert.ok(error.message.includes('nodes[1].optionalMcp[1]' + suffix), error.message);
      assert.equal(error.details.execution, 'not_executed');
      assert.equal(error.details.retry, 'after_correction');
      assert.ok(error.details.hint);
      assert.doesNotMatch(error.message + JSON.stringify(error.details), /PRIVATE/);
      return true;
    });
  }
});

test('submit_plan and revise_plan distinguish external requirements from Harness peer messages', async t => {
  const root = tmpDir();
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const h = await startTestServer({ workspaces: { root, repos: [] } });
  t.after(async () => { await h.close(); rmrf(root); });
  const workspaceId = (await h.api('POST', '/api/workspaces', { path: cwd })).body.id;
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd })).body.id;
  const call = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': owner });
  const tools = (await h.api('GET', '/api/agent/tools')).body;
  const node = { id: 'peer', workspaceId, access: 'read', read_only: true, teamRole: 'researcher',
    goal: 'PRIVATE #hang 9000', acceptance: ['PRIVATE'] };
  const nodes = [{ ...node, id: 'first' }, node];
  for (const name of ['submit_plan', 'revise_plan']) {
    const planTool = tools.find(t => t.name === name);
    assert.match(planTool.description, /external.*harness.*send_message.*goal and acceptance/);
    const schema = planTool.inputSchema.properties.nodes.items.properties;
    for (const field of ['requiredMcp', 'optionalMcp']) {
      assert.deepEqual(schema[field].type, ['array', 'null']);
      const { server, tool, expect } = schema[field].items.properties;
      assert.equal(server.not.const, 'harness');
      assert.equal(expect.properties.value.maxLength, 300);
      assert.match('mcp__fixture__validate', new RegExp(tool.pattern, 'u'));
      assert.doesNotMatch('v'.repeat(129), new RegExp(tool.pattern, 'u'));
    }
    const revision = name === 'revise_plan' ? { revision: 1 } : {};
    const bad = await call(name, { ...revision, nodes: [nodes[0], { ...node,
      requiredMcp: [{ server: 'harness', tool: 'send_message' }] }] });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.execution, 'not_executed');
    assert.equal(bad.body.retry, 'after_correction');
    assert.match(bad.body.error + bad.body.hint, /nodes\[1\]\.requiredMcp\[0\]\.server/);
    assert.match(bad.body.hint, /harness/i);
    assert.doesNotMatch(JSON.stringify(bad.body), /PRIVATE/);
    const status = (await call('plan_status', {})).body;
    if (name === 'submit_plan') {
      assert.equal(status.hasPlan, false);
      const submitted = await call(name, { nodes: [{ ...nodes[0], requiredMcp: null }, { ...node, optionalMcp: null }] });
      assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
    } else assert.equal(status.revision, 1);
  }
});

test('a provider-qualified tool name must agree with the declared server and normalizes before deduplication', () => {
  const full = { ...expected[0], tool: 'mcp__fixture__validate' };
  assert.deepEqual(planMcp([full, ...expected]), expected);
  assert.deepEqual(planMcp([full], 'optionalMcp'), expected);
  for (const tool of ['mcp__other__validate', 'mcp__fixture__', 'mcp__fixture__validate__more', 'fixture__validate']) {
    assert.throws(() => planMcp([{ server: 'fixture', tool }]), { status: 400 });
  }
});

test('qualified provider identities survive headless and ACP; text, wrapper inputs and search results cannot certify a call', () => {
  const fixtures = (name) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', name), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const headless = fixtures('gigacode.slash.ndjson').flatMap((frame) => normalize(frame));
  assert.equal(headless.find((event) => event.id === 'call_get_1').mcpCall, 'mcp__onework__sbertrack_getIssue');
  const late = fixtures('gigacode.acp-late-input.ndjson')[4];
  assert.ok(!acpEvents(late)[0].mcpCall); // internal Harness service
  const meta = { ...late._meta, serverId: 'fixture', toolName: 'mcp__fixture__validate' };
  assert.equal(acpEvents({ ...late, _meta: meta })[0].mcpCall, meta.toolName);
  assert.ok(!acpEvents({ ...late, _meta: meta, rawInput: {}, title: 'Validate: {"file":"artifact.txt"}' })[0].mcpRawInput);
  assert.equal(acpEvents({ ...late, _meta: meta, rawInput: { file: 'artifact.txt' } })[0].mcpRawInput, true);
  assert.ok(!acpEvents({ ...late, _meta: { ...meta, serverId: 'other' } })[0].mcpCall);
  assert.ok(!acpEvents({ ...late, _meta: {}, title: meta.toolName })[0]?.mcpCall);
  for (const wrapper of ['tool_search', 'tool_call']) {
    assert.ok(!normalize({ type: 'tool_use', tool_name: wrapper, parameters: { toolName: meta.toolName } })[0].mcpCall);
  }
  for (const bad of [null, 'fixture', [{ server: 'harness' }], [{ server: 'fixture', proof: 'ok' }]]) {
    assert.throws(() => planMcp(bad), { status: 400 });
  }
});

test('only an explicit report can use a complete negative finding as an observation', () => {
  const report = { ...requirement[0], purpose: 'report' };
  const declared = planMcp([report, ...requirement]);
  const worker = { id: 'writer', plan: { attemptId: 'attempt', revision: 3 } };
  const facts = (body, transport = 'passed') => {
    const event = { output: typeof body === 'string' ? body : JSON.stringify(body) };
    const receipt = mcpResultReceipt(declared, 'mcp__fixture__validate', event, transport);
    const msg = { id: 'result', kind: 'tool', turn: 1, sessionId: 'writer', tool: { evidenceLease: 'lease',
      mcpReceipt: { ...receipt, attemptId: 'attempt', revision: 3 } } };
    return requiredMcpFacts(declared, () => ({ available: true }), worker, [msg]);
  };
  const data = { summary: { errors: 70, warnings: 7 }, problems: [{ severity: 'ERROR' }] };
  const rows = facts(data);
  assert.equal(rows.find(r => !r.purpose).state, 'failed');
  const audit = rows.find(r => r.purpose === 'report');
  assert.equal(audit.state, 'reported');
  assert.equal(audit.verdict, 'failed');
  assert.equal(audit.observation, 'result');
  assert.equal(facts({ valid: true }).find(r => r.purpose).verdict, 'passed');
  for (const invalid of [{ ...report, expect: expected[0].expect }, { ...report, artifactPath: 'file.txt' },
    { server: 'fixture', purpose: 'report' }, { ...report, purpose: 'skip' }]) {
    assert.throws(() => planMcp([invalid]), { status: 400 });
  }
  for (const body of ['', '{"x":', { isError: false, status: 200, content: [] }, { isError: true, ...data }, { statusCode: 503, ...data }, { error: 'failed' },
    { truncated: true, ...data }, { valid: false, result: '{"broken":' }, { status: 'pending', ...data }]) {
    assert.notEqual(facts(body).find(r => r.purpose).state, 'reported');
  }
  for (const transport of ['failed', 'unknown']) assert.notEqual(facts(data, transport).find(r => r.purpose).state, 'reported');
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

test('complete large responses preserve late failures, while truncated JSON is never evidence', () => {
  const rows = Array.from({ length: 600 }, () => ({ details: 'value'.repeat(30) }));
  const receipt = output => mcpResultReceipt(requirement, 'mcp__fixture__validate', { output }, 'passed').state;
  const body = JSON.stringify({ valid: true, rows });
  assert.equal(receipt(body), 'passed');
  assert.equal(receipt(body.slice(0, -3)), 'unknown');
  rows.push({ severity: 'ERROR' });
  assert.equal(receipt(JSON.stringify({ valid: true, rows })), 'failed');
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
  for (const [mode, status] of [['negative', 409], ['missing', 409], ['positive', 200], ['warning', 409]]) {
    const launched = await tool(owner, 'worker_start', { spec: '#mcp-' + mode, agent: 'fixtureAcp', requiredMcp: expected });
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    const sid = launched.body.id;
    await waitFor(async () => (await h.api('GET', '/api/sessions/' + sid + '/messages')).body.some((m) =>
      m.tool?.mcpReceipt?.call === 'mcp__fixture__validate'), { what: 'bound ACP proof' });
    const report = await tool(sid, 'worker_done', { status: 'done', summary: 'Validation succeeded.' });
    assert.equal(report.status, status, JSON.stringify(report.body));
    if (mode === 'warning') {
      assert.match(report.body.error, /warningReview/);
      const reviewed = await tool(sid, 'worker_done', { status: 'done', summary: 'Checked.', warningReview: 'Deprecation does not affect the required version.' });
      assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
    } else if (status === 409) assert.match(report.body.error, mode === 'missing' ? /unknown/ : /failed/);
  }
});

const boundReq = { server: 'fixture', tool: 'validate', artifactPath: 'artifact.txt', operation: 'artifact-check' };
const bindingGrant = (url, workspaceId, profile) => ({
  enabled: true, id: boundReq.operation, mode: 'verify', server: boundReq.server, tool: boundReq.tool,
  roles: ['worker'], profiles: [profile], workspaces: [workspaceId], resultPath: 'outcome.passed',
  args: { mode: 'strict' }, artifact: { paths: [boundReq.artifactPath], pathArg: 'file', contentArg: 'content' },
  connection: { transport: 'http', url, credentialScope: boundReq.server },
});

test('an authorized verification reads all of a 187 KiB document and pins its exact last byte', t => {
  const folder = tmpDir();
  t.after(() => rmrf(folder));
  const file = path.join(folder, 'document.yaml');
  const data = 'summary: ' + 'x'.repeat(187 * 1024);
  fs.writeFileSync(file, data);
  const before = validationArtifact(folder, 'document.yaml');
  assert.equal(before?.content.length, data.length);
  assert.equal(before.content, data);
  fs.writeFileSync(file, data.slice(0, -1) + 'y');
  assert.notEqual(validationArtifact(folder, 'document.yaml')?.stamp, before.stamp);
  fs.writeFileSync(file, 'a'.repeat(2 * 1024 * 1024 + 1));
  assert.equal(validationArtifact(folder, 'document.yaml'), null);
});

test('native validation uses the actual qualified tool arguments and only the unchanged file', async (t) => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const script = path.join(root, 'validation-agent.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const prompt = process.argv.join(' ');
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
emit({ type: 'init', session_id: 'validation-agent' });
emit({ type: 'tool_use', tool_name: 'mcp__fixture__validate', tool_id: 'test-validation',
  parameters: { mode: 'strict', file: prompt.includes('#other') ? 'other.txt' : 'artifact.txt',
    content: fs.readFileSync(prompt.includes('#wrong-content') ? 'other.txt' : 'artifact.txt', 'utf8') } });
emit({ type: 'tool_result', tool_id: 'test-validation', status: 'success',
  output: JSON.stringify({ outcome: { passed: true }, private: 'synthetic-private-output' }) });
emit({ type: 'result', status: 'success' });
`);
  const artifact = path.join(repo, boundReq.artifactPath);
  fs.writeFileSync(artifact, 'expected fixture bytes');
  fs.writeFileSync(path.join(repo, 'other.txt'), 'different fixture bytes');
  const url = 'http://127.0.0.1:9/mcp';
  const h = await startTestServer({ workspaces: { repos: [repo] }, mcpServers: { fixture: { url } },
    agents: { fixtureNative: { launcher: 'mock', command: [process.execPath, script] } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const workspaceId = (await h.api('GET', '/api/state')).body.workspaces.find(ws => ws.isGit).id;
  h.srv.config.integrations.scopedOperations = [bindingGrant(url, workspaceId, 'fixtureNative')];
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  for (const mode of ['#other', '#wrong-content', '#modified-after', '#match']) {
    const launch = await call(owner, 'worker_start', { spec: mode, agent: 'fixtureNative', workspace: workspaceId,
      worktree: 'current', requiredMcp: [boundReq] });
    assert.equal(launch.status, 200, JSON.stringify(launch.body));
    const sid = launch.body.id;
    const msg = await waitFor(async () => (await h.api('GET', '/api/sessions/' + sid + '/messages')).body
      .find(row => row.tool?.mcpReceipt?.call === 'mcp__fixture__validate'), { what: 'native validation receipt' });
    assert.equal(msg.tool.input, null);
    assert.equal(msg.tool.output, null);
    if (mode === '#modified-after') fs.writeFileSync(artifact, 'updated fixture bytes');
    const report = await call(sid, 'worker_done', { status: 'done', summary: 'Validation complete.' });
    assert.equal(report.status, mode === '#match' ? 200 : 409, JSON.stringify(report.body));
    if (mode === '#modified-after') assert.match(report.body.error, /stale/);
    if (report.status !== 200) assert.equal((await call(sid, 'worker_done', { status: 'failed', summary: 'Fixture mismatch.' })).status, 200);
  }
});

test('read-only plan admits equivalent validation, rejects unsafe input, stale files and revoked grants', async (t) => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const artifact = path.join(repo, boundReq.artifactPath);
  fs.writeFileSync(artifact, 'third snapshot');
  fs.writeFileSync(path.join(repo, 'second.txt'), 'other approved snapshot');
  const seen = [];
  let release, mode = 'hold';
  const backend = http.createServer(async (req, res) => {
    if (req.method === 'DELETE') return res.writeHead(204).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (id == null) return res.writeHead(202).end();
    let result = { protocolVersion: '2025-06-18', capabilities: { tools: {} } };
    if (method === 'tools/call') {
      seen.push(params);
      if (mode === 'hold') await new Promise(resolve => { release = resolve; });
      result = { structuredContent: { outcome: { passed: true, ...(mode === 'unknown' && { verdict: 'NOT_EVALUATED' }) },
        ...(mode === 'negative' && { verdict: 'REJECTED' }), confidential: 'synthetic-private-output' } };
    }
    return res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fixture-session' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
  t.after(() => { release?.(); backend.close(); backend.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + backend.address().port + '/mcp';
  const h = await startTestServer({ workspaces: { repos: [repo] }, mcpServers: { fixture: { url, agentEnabled: false } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const workspaceId = (await h.api('GET', '/api/state')).body.workspaces.find(ws => ws.isGit).id;
  const grant = bindingGrant(url, workspaceId, 'mock');
  grant.artifact.paths.push('second.txt');
  h.srv.config.integrations.scopedOperations = [grant];
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const call = (id, name, args, token) => h.api('POST', '/api/agent/' + name, args, {
    'x-harness-session': id, ...(token && { 'x-harness-token': token }),
  });
  const { operation: _, ...implicitReq } = boundReq;
  const nodes = [{
    id: 'check', goal: '#silent 30000', acceptance: ['verified'], workspaceId, access: 'read',
    requiredMcp: [implicitReq, { ...implicitReq, artifactPath: 'second.txt' }],
  }];
  const submitted = await call(owner, 'submit_plan', { nodes });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const worker = await waitFor(() => {
    h.srv.flush();
    return JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).sessions
      .find(session => session.plan?.nodeId === 'check' && session.mcpLease && session.status === 'running');
  }, { what: 'scoped-only worker' });
  assert.equal(worker.readOnly, true);
  assert.ok(!worker.mcpInclude?.includes('fixture'));
  const token = deriveMcpToken(h.srv.token, worker.id, worker.mcpLease.id);
  await waitFor(async () => (await h.api('GET', '/api/agent/tools', undefined, {
    'x-harness-session': worker.id, 'x-harness-token': token,
  })).status === 200, { what: 'active worker lease' });
  const execute = (artifactPath = 'artifact.txt') => call(worker.id, 'mcp_call', { operation: boundReq.operation, artifactPath }, token);
  const done = () => call(worker.id, 'worker_done', { attemptId: worker.plan.attemptId, criteria: ['verified'],
    status: 'done', summary: 'checked' }, token);
  const description = (await call(worker.id, 'mcp_describe', { operation: boundReq.operation }, token)).body;
  assert.deepEqual(description.artifactPaths, ['artifact.txt', 'second.txt']);
  assert.deepEqual(description.evidence, { source: 'mediated_validation', canSatisfyArtifactRequirement: true });
  assert.equal((await call(worker.id, 'mcp_call', { operation: boundReq.operation }, token)).status, 400);
  assert.equal((await execute('unapproved.txt')).status, 403);
  fs.unlinkSync(artifact);
  const duplicate = { ...grant, id: 'alternate-artifact-check' };
  h.srv.config.integrations.scopedOperations.push(duplicate);
  assert.equal((await execute()).status, 409);
  assert.match((await done()).body.error, /denied/);
  h.srv.config.integrations.scopedOperations.pop();
  assert.equal((await done()).status, 409);
  assert.equal((await execute()).status, 409);
  fs.writeFileSync(artifact, 'token=synthetic-do-not-export');
  assert.equal((await execute()).status, 409);
  assert.equal(seen.length, 0);
  fs.writeFileSync(artifact, 'first snapshot');
  h.srv.config.mcpServers.fixture.headers = { Authorization: 'Bearer unapproved-principal' };
  assert.equal((await execute()).status, 403);
  delete h.srv.config.mcpServers.fixture.headers;
  const alias = path.join(repo, 'hardlink.txt');
  fs.linkSync(artifact, alias);
  assert.equal((await execute()).status, 409);
  fs.unlinkSync(alias);
  assert.equal((await call(worker.id, 'mcp_call', { operation: boundReq.operation, artifactPath: 'artifact.txt' })).status, 409);
  assert.equal((await call(worker.id, 'mcp_call', { operation: boundReq.operation, artifactPath: 'artifact.txt', address: 'other.txt' }, token)).status, 400);
  const pending = execute();
  await waitFor(() => release, { what: 'validator invocation' });
  fs.writeFileSync(artifact, 'second snapshot');
  release();
  assert.equal((await pending).status, 409);
  assert.deepEqual(seen[0], { name: 'validate', arguments: { mode: 'strict', file: 'artifact.txt', content: 'first snapshot' } });
  mode = 'negative';
  assert.equal((await execute()).body.passed, false);
  assert.match((await done()).body.error, /failed/);
  mode = 'unknown';
  assert.equal((await execute()).body.passed, undefined);
  assert.match((await done()).body.error, /unknown/);
  mode = 'hold';
  release = null;
  const older = execute();
  await waitFor(() => release, { what: 'older concurrent validation' });
  mode = 'negative';
  assert.equal((await execute()).body.passed, false);
  mode = 'success';
  release();
  const superseded = (await older).body;
  assert.equal(superseded.passed, true, JSON.stringify(superseded));
  assert.equal(superseded.evidence.satisfiesRequiredMcp, false);
  assert.match((await done()).body.error, /failed/);
  assert.equal((await execute()).body.evidence.satisfiesRequiredMcp, true);
  fs.writeFileSync(artifact, 'third snapshot');
  assert.equal((await call(owner, 'plan_status', {})).body.nodes[0].mcpRequirements[0].state, 'stale');
  assert.match((await done()).body.error, /stale/);
  assert.equal((await execute()).body.passed, true);
  grant.enabled = false;
  assert.match((await done()).body.error, /stale/);
  grant.enabled = true;
  assert.equal((await execute()).body.passed, true);
  fs.writeFileSync(path.join(repo, 'second.txt'), 'other approved snapshot');
  assert.equal((await done()).status, 409);
  assert.equal((await execute('second.txt')).body.evidence.satisfiesRequiredMcp, true);
  const history = (await h.api('GET', '/api/sessions/' + worker.id + '/messages')).body;
  assert.doesNotMatch(JSON.stringify(history), /first snapshot|second snapshot|third snapshot|synthetic-private-output|synthetic-do-not-export/);
  const acceptance = await done();
  assert.equal(acceptance.body.state, 'accepted', JSON.stringify(acceptance.body));
  const plan = (await call(owner, 'plan_status', {})).body;
  assert.equal(plan.nodes[0].mcpRequirements[0].source, 'mediated');
  const retry = () => call(owner, 'revise_plan', { revision: plan.revision, nodes, retryMcp: 'check' });
  assert.equal((await retry()).status, 409);
  fs.writeFileSync(path.join(repo, 'second.txt'), 'modified after acceptance');
  const finalReport = await call(owner, 'worker_done', { status: 'done', summary: 'Plan complete' });
  assert.equal(finalReport.status, 409);
  assert.match(finalReport.body.error, /retryMcp/);
  const reopened = await retry();
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.ok(reopened.body.revision > plan.revision);

  // An operator grant also works for an ordinary chat without a plan or requiredMcp.
  grant.roles.push('solo');
  const extra = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const standalone = (args) => call(extra, 'mcp_call', { operation: boundReq.operation, ...args });
  assert.equal((await standalone({})).status, 400);
  const oneFile = await standalone({ artifactPath: 'second.txt' });
  assert.equal(oneFile.body.passed, true, JSON.stringify(oneFile.body));
  assert.equal(oneFile.body.evidence.satisfiesRequiredMcp, false);
  assert.equal(oneFile.body.observation, undefined);
  grant.artifact.paths.shift();
  assert.equal((await standalone({})).body.passed, true);
});
