import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { readRpcFrames } from '../server/rpc-frames.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('a mixed-plan refusal reaches MCP with the rejected graph branches and permits an explicit independent resubmission', async t => {
  const root = tmpDir();
  const cwd = path.join(root, 'project');
  const marker = path.join(root, 'mcp-launched');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'item.txt'), 'original');
  const h = await startTestServer({
    workspaces: { root, repos: [] }, agents: { mock: { userHooks: false, spawnGapMs: 0 } },
    agentMcpServers: { fixture: { command: process.execPath, args: ['-e',
      'require("node:fs").writeFileSync(process.argv[1], "started")', marker] } },
  });
  t.after(async () => { await h.close(); rmrf(root); });
  const workspace = await h.api('POST', '/api/workspaces', { path: cwd });
  assert.equal(workspace.status, 200);
  const workspaceId = workspace.body.id;
  const opened = await h.api('POST', '/api/handoff', {
    input: 'Check the fixture and read item.txt.\n#hang 9000', agent: 'mock', approvalMode: 'default',
    autonomy: 'independent', manualSend: true,
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const ownerId = opened.body.session.id;
  const state = async () => (await h.api('GET', '/api/state')).body;
  const history = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const active = (id, what) => waitFor(async () => (await state()).sessions.find(s =>
    s.id === id && s.pid && s.mcpLease), { what });
  const call = (actor, name, args) => h.api('POST', '/api/agent/' + name, args, {
    'x-harness-token': deriveMcpToken(h.srv.token, actor.id, actor.mcpLease.id), 'x-harness-session': actor.id,
  });
  const owner = await active(ownerId, 'lead attempt');
  const source = (await history(ownerId)).find(m => m.kind === 'user');
  const assessed = await call(owner, 'assess_work', { finding: 'independent_parts', action: 'new', source_message_id: source.id });
  assert.equal(assessed.status, 200, JSON.stringify(assessed.body));
  assert.equal(assessed.body.executionMode, 'team');

  const requiredMcp = [{ server: 'fixture', tool: 'validate' }];
  const preview = await call(owner, 'inspect_context', {
    workspace_id: workspaceId, role: 'worker', read_only: true, mcp_query: 'fixture', requiredMcp,
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const facilities = preview.body.facilities;
  assert.equal(facilities.readOnly, true);
  assert.equal(facilities.mcp.find(s => s.name === 'fixture')?.permissionReason, 'session_restricted');

  const validate = { id: 'validate', goal: 'Validate using the assigned operation', workspaceId,
    access: 'read', acceptance: ['Validation observation'], requiredMcp };
  const read = { id: 'read', goal: 'Read item.txt\n#hang 9000', workspaceId,
    access: 'read', acceptance: ['File content observed'] };
  const single = await call(owner, 'submit_plan', { nodes: [validate] });
  assert.equal(single.status, 409);
  assert.equal(single.body.code, 'ADMISSION_REJECTED');
  assert.equal(single.body.execution, 'not_executed');
  assert.match(single.body.error, /validate/);
  assert.match(single.body.hint, /requiredMcp/);
  assert.equal(single.body.planAdmission, undefined);

  const nodes = [
    { ...read, id: 'consume-final', dependencies: ['consume'] },
    validate,
    { ...validate, id: 'validate-again' },
    { ...read, id: 'consume', dependencies: ['validate', 'read'] },
    read,
    { ...read, id: 'read-follow-up', dependencies: ['read'] },
  ];
  const bridge = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'mcp', 'harness-mcp.js')], {
    env: { ...process.env, HARNESS_SERVER_JSON: '', HARNESS_CREDENTIAL_EXCHANGE: '0',
      HARNESS_RETRY_MS: '1000', HARNESS_URL: h.srv.url, HARNESS_SESSION_ID: owner.id,
      HARNESS_TOKEN: deriveMcpToken(h.srv.token, owner.id, owner.mcpLease.id) },
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  t.after(() => bridge.kill());
  let reply;
  readRpcFrames(bridge.stdout, line => { reply = JSON.parse(line); });
  bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'submit_plan', arguments: { nodes } } }) + '\n');
  await waitFor(() => reply, { what: 'MCP preflight refusal' });
  assert.equal(reply.result.isError, true);
  const rejected = JSON.parse(reply.result.content[0].text);
  assert.equal(rejected.code, 'ADMISSION_REJECTED');
  assert.equal(rejected.execution, 'not_executed');
  assert.match(rejected.hint, /submit_plan/);
  assert.deepEqual(rejected.planAdmission, {
    rejectedNodeIds: ['validate', 'validate-again'],
    dependentNodeIds: ['consume-final', 'consume'],
    recheckCandidateNodeIds: ['read', 'read-follow-up'],
  });
  assert.doesNotMatch(JSON.stringify(rejected), /item\.txt|Validation observation|Validate using/);
  assert.equal((await call(owner, 'plan_status', {})).body.hasPlan, false);
  assert.ok(!(await state()).sessions.some(s => s.parentId === ownerId));

  // Explicit agent decision to run the independent read only. The rejected validation is not credited.
  const admitted = await call(owner, 'submit_plan', { nodes: [read] });
  assert.equal(admitted.status, 200, JSON.stringify(admitted.body));
  const worker = await waitFor(async () => (await state()).sessions.find(s =>
    s.parentId === ownerId && s.plan?.nodeId === 'read' && s.pid && s.mcpLease), { what: 'independent reader' });
  assert.equal(worker.readOnly, true);
  const denied = await call(worker, 'workspace_ops', { action: 'write', zone: 'workspace', path: 'item.txt', text: 'wrong' });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  const content = await call(worker, 'workspace_ops', { action: 'read', zone: 'workspace', path: 'item.txt' });
  assert.equal(content.status, 200, JSON.stringify(content.body));
  assert.match(JSON.stringify(content.body), /original/);
  const done = await call(worker, 'worker_done', { status: 'done', summary: 'File content observed', criteria: read.acceptance, attemptId: worker.plan.attemptId });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const accepted = await waitFor(async () => (await state()).sessions.find(s => s.id === ownerId)
    ?.orchestrationPlan?.nodes.find(n => n.id === 'read' && n.state === 'accepted'), { what: 'accepted independent read' });
  assert.equal(accepted.sessionId, worker.id);
  const { sessions: current, notifications } = await state();
  const children = current.filter(s => s.parentId === ownerId);
  assert.deepEqual(children.map(s => [s.plan?.nodeId, s.turnCount]), [['read', 1]]);
  assert.ok(!notifications.some(n => n.kind === 'question' && [ownerId, worker.id].includes(n.sessionId)));
  assert.ok(!current.some(s => (s.id === ownerId || s.id === worker.id) && (s.openQuestionCount || s.waitingFor)));
  assert.equal(fs.readFileSync(path.join(cwd, 'item.txt'), 'utf8'), 'original');
  assert.equal(fs.existsSync(marker), false);
});
