import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { planCommandEvidence } from '../server/plan-command-evidence.js';
import { candidateEvidence } from '../server/orchestration-evidence.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

test('local check evidence belongs to the exact command, attempt and unchanged worktree', async t => {
  const cwd = makeRepo(tmpDir());
  t.after(() => rmrf(cwd));
  const actor = { cwd, plan: { attemptId: 'live' }, mcpLease: { id: 'mcp' }, turnCount: 1 };
  fs.writeFileSync(path.join(cwd, 'example.test.cjs'), 'require("node:test")("math", () => require("node:assert").equal(1+2,3))');
  const observer = planCommandEvidence(s => candidateEvidence(s.cwd));
  const tool = { id: 'call', name: 'run_shell_command', input: { command: 'node --test example.test.cjs' } };
  observer.before(actor, tool);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, ['--test', '--test-reporter=tap', 'example.test.cjs'], { cwd, env, windowsHide: true, encoding: 'utf8' });
  assert.match(output, /pass 1/);
  observer.after(actor, { ...tool, status: 'ok', exitCode: 0 });
  const snapshot = { cwd, ...await candidateEvidence(cwd) };
  assert.equal((await observer.current(actor, snapshot))?.code, 0);
  actor.plan.attemptId = 'later';
  assert.equal(await observer.current(actor, snapshot), null);
  actor.plan.attemptId = 'live';
  fs.writeFileSync(path.join(cwd, 'README.md'), 'changed');
  const changed = { cwd, ...await candidateEvidence(cwd) };
  assert.equal(await observer.current(actor, changed), null);
  for (const patch of [{ exitCode: 1 }, { unconfirmed: true }, { input: { command: 'node --test && echo ok' } },
    { input: { command: 'node --test', cwd: '..' } }, { status: 'error' }, { mcpCall: 'fixture' }]) {
    const current = { ...tool, id: randomUUID(), status: 'ok', exitCode: 0, ...patch };
    observer.before(actor, current);
    observer.after(actor, current);
    assert.equal(await observer.current(actor, changed), null);
  }
});

async function setup(t, check, localCommand = false) {
  const root = tmpDir();
  const cwd = makeRepo(path.join(root, 'ledger'));
  const worktreeRoot = path.join(root, 'wts');
  const fixture = localCommand ? { command: [process.execPath, path.resolve('test/fixtures/mock-project-command.mjs')],
    env: { MOCK_CHECK_WORKTREES: worktreeRoot, MOCK_FINAL_EDIT: localCommand === 'late-edit' ? '1' : '0',
      MOCK_RECOVER_CRITERIA: localCommand === 'missing-criteria' ? '1' : '0' } } : {};
  const h = await startTestServer({ worktreeRoot, agents: { mock: { spawnGapMs: 0, ...fixture } },
    checks: { maxRounds: 1 }, orchestration: { review: { promptTemplate: '#reviewer round={round} approve-at=1' } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: cwd });
  if (check) assert.equal((await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [ws.id]: check } } })).status, 200);
  const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, approvalMode: 'auto' });
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const sessions = async () => (await h.api('GET', '/api/state')).body.sessions;
  const status = async () => (await tool(owner.id, 'plan_status', {})).body;
  const nodes = [
    { id: 'dev', workspaceId: ws.id, access: 'write', goal: localCommand ? 'local check fixture' : 'Implement net\n#hang 3000',
      writePaths: ['ledger.cjs', 'ledger.test.cjs'], acceptance: ['payments', 'immutable'] },
    { id: 'verify', workspaceId: ws.id, access: 'read', teamRole: 'reviewer', dependencies: ['dev'],
      goal: 'Read the accepted code\n#done reviewed', acceptance: ['verified'] },
  ];
  const started = await tool(owner.id, 'submit_plan', { nodes, scopeFromNodes: true });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const child = await waitFor(async () => (await sessions()).find(s => s.plan?.nodeId === 'dev' && (localCommand || s.pid)), { what: 'initial writer' });
  const report = () => tool(child.id, 'worker_done', { status: 'done', attemptId: child.plan.attemptId, criteria: nodes[0].acceptance, summary: 'ready' });
  return { h, ws, owner, child, report, sessions, status };
}

test('one verified plan reaches two accepted steps after the writer and the independent reviewer run five real node tests', async t => {
  const { h, owner, child, status } = await setup(t, null, true);
  await waitFor(async () => {
    const plan = await status();
    assert.ok(!plan.nodes.some(n => ['failed', 'blocked'].includes(n.state)), JSON.stringify(plan.nodes));
    return plan.nodes.every(n => n.state === 'accepted');
  }, { timeout: 25000, what: 'review and final verification' });
  h.srv.flush();
  const db = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8'));
  const plan = Object.values(db.orchestrationPlans).find(item => item.owner === owner.id);
  const dev = plan.nodes[0];
  assert.equal(plan.revision, 1);
  assert.equal(dev.evidence.verification, 'observed');
  assert.equal(dev.evidence.observedCheck.fingerprint, dev.evidence.candidates[0].fingerprint);
  assert.equal(dev.evidence.observedCheck.attemptId, dev.attemptId);
  const reviewer = db.sessions.find(s => s.role === 'reviewer' && s.parentId === child.id);
  assert.equal(reviewer.cwd, child.cwd);
  for (const id of [child.id, reviewer.id]) {
    const transcript = (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
    const shell = transcript.find(m => m.tool?.name === 'run_shell_command');
    assert.equal(shell.tool.exitCode, 0);
    assert.match(shell.tool.output, /pass 5/);
  }
  assert.equal((await status()).snapshotStatus.dev, 'current');
  fs.appendFileSync(path.join(child.cwd, 'ledger.cjs'), '\n// changed after review\n');
  const updated = await status();
  assert.equal(updated.snapshotStatus.dev, 'changed');
  assert.deepEqual(updated.needsReview, ['dev']);
  assert.equal(updated.nodes[0].state, 'accepted', 'historical acceptance stays attached to the original snapshot');
  assert.equal(updated.revision, 1);
});

test('a fresh user request reopens one accepted writer in its verified tree and requires fresh review', async t => {
  const { h, owner, child, report, sessions, status } = await setup(t);
  const file = path.join(child.cwd, 'ledger.cjs');
  fs.writeFileSync(file, 'exports.net = () => 1\n');
  assert.equal((await report()).body.review, 'started');
  const first = await waitFor(async () => {
    const plan = await status();
    return plan.settledAt && plan.nodes.every(n => n.state === 'accepted') && plan;
  }, { timeout: 25000 });
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const rework = { attempts: [{ nodeId: 'dev', attemptId: child.plan.attemptId }], instructions: 'Correct the rounding rule\n#hang 3000' };
  const retry = (extra = {}) => tool(owner.id, 'retry_plan_nodes', { revision: first.revision, node_ids: ['dev'], rework, ...extra });
  assert.ok((await retry()).status >= 400);
  const message = await h.api('POST', '/api/sessions/' + owner.id + '/messages', {
    text: 'Correct the rounding rule\n#hang 30000', clientMessageId: 'follow-up', manualSend: true,
  });
  assert.equal(message.status, 200);
  await waitFor(async () => (await sessions()).find(s => s.id === owner.id && s.pid && !s.queued));
  assert.equal((await retry({ revision: 2 })).status, 409);
  assert.equal((await retry({ rework: undefined })).status, 409);
  assert.equal((await retry({ rework: { ...rework, attempts: [{ nodeId: 'dev', attemptId: 'old' }] } })).status, 409);
  gitIn(child.cwd, 'switch', '-qc', 'other');
  assert.equal((await retry()).status, 409);
  gitIn(child.cwd, 'switch', '-q', child.branch);
  fs.appendFileSync(file, '// external edit\n');
  assert.equal((await retry()).status, 409);
  assert.equal((await status()).revision, first.revision);
  fs.writeFileSync(file, 'exports.net = () => 1\n');
  const next = await retry();
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal(next.body.revision, first.revision + 1);
  assert.ok(next.body.nodes.every(n => n.state !== 'accepted'));
  assert.equal((await retry()).status, 409);
  const writer = await waitFor(async () => (await sessions()).find(s => s.plan?.nodeId === 'dev' && s.id !== child.id && s.pid));
  assert.equal(writer.cwd, child.cwd);
  assert.equal(writer.branch, child.branch);
  assert.equal(writer.assignmentId, child.assignmentId);
  assert.ok(writer.assignmentId);
  assert.ok(!writer.assignmentReview);
  assert.notEqual(writer.plan.attemptId, child.plan.attemptId);
  assert.equal(fs.readFileSync(file, 'utf8'), 'exports.net = () => 1\n');
  const messages = (await h.api('GET', '/api/sessions/' + writer.id + '/messages')).body;
  assert.ok(messages.some(m => m.text?.includes(rework.instructions)));
  assert.equal((await tool(writer.id, 'worker_done', { status: 'done', attemptId: child.plan.attemptId,
    criteria: ['payments', 'immutable'], summary: 'old' })).status, 409);
  fs.appendFileSync(file, '// rounding corrected\n');
  const done = await tool(writer.id, 'worker_done', { status: 'done', attemptId: writer.plan.attemptId,
    criteria: ['payments', 'immutable'], summary: 'corrected' });
  assert.equal(done.body.review, 'started', JSON.stringify(done.body));
  const final = await waitFor(async () => {
    const plan = await status();
    return plan.settledAt && plan.nodes.every(n => n.state === 'accepted') && plan;
  }, { timeout: 25000 });
  assert.notEqual(final.nodes[1].sessionId, first.nodes[1].sessionId);
});

test('shared PR rework atomically reopens two selected documents and retains the third acceptance', async t => {
  const tmp = tmpDir();
  const root = path.join(tmp, 'projects');
  fs.mkdirSync(root);
  const origins = [1, 2, 3].map(i => makeRepo(path.join(tmp, 'origin' + i)));
  const repos = origins.map((origin, i) => {
    const repo = path.join(root, 'project' + i);
    gitIn(root, 'clone', '-q', origin, repo);
    gitIn(origin, 'switch', '-qc', 'feature');
    gitIn(origin, 'commit', '--allow-empty', '-qm', 'change');
    gitIn(origin, 'update-ref', 'refs/pull/42/head', 'HEAD');
    return repo;
  });
  const h = await startTestServer({ worktreeRoot: path.join(tmp, 'trees'), workspaces: { root, repos },
    agents: { mock: { spawnGapMs: 0 } }, orchestration: { maxActiveWorkers: 6, maxWorkersPerTask: 4,
      review: { promptTemplate: '#reviewer round={round} approve-at=1' } } });
  t.after(async () => { await h.close(); rmrf(tmp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root,
    approvalMode: 'auto', prompt: 'Document three pull requests\n#hang 1500' });
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const nodes = repos.map((repo, i) => ({ id: 'dev' + i, access: 'write', writePaths: ['GUIDE.md'],
    workspaceId: workspaces.find(ws => ws.path === repo).id, sourcePull: { index: 42, branch: 'feature' },
    goal: 'Write a guide\n#hang 5500', acceptance: ['Guide written'] }));
  nodes.push({ id: 'audit', access: 'read', teamRole: 'auditor', workspaceId: nodes[0].workspaceId,
    goal: 'Check documents\n#done checked', acceptance: ['Reviewed'], dependencies: ['dev0', 'dev1', 'dev2'] });
  const submitted = await tool(lead.id, 'submit_plan', { nodes, scopeFromNodes: true });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const writers = await Promise.all(nodes.slice(0, 3).map(async node => {
    const worker = await waitFor(async () => (await state()).sessions.find(s => s.plan?.nodeId === node.id && s.pid));
    fs.writeFileSync(path.join(worker.cwd, 'GUIDE.md'), node.id);
    const result = await tool(worker.id, 'worker_done', { status: 'done', attemptId: worker.plan.attemptId,
      criteria: node.acceptance, summary: 'Written' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return worker;
  }));
  const status = async () => (await tool(lead.id, 'plan_status', {})).body;
  const first = await waitFor(async () => {
    const plan = await status();
    assert.ok(!plan.nodes.some(n => ['failed', 'blocked'].includes(n.state)), JSON.stringify(plan.nodes));
    return plan.settledAt && plan;
  }, { timeout: 30000 });
  await waitFor(async () => (await state()).sessions.find(s => s.id === lead.id && !s.pid && !s.queued && s.status === 'idle'));
  const sent = await h.api('POST', '/api/sessions/' + lead.id + '/messages', {
    text: 'Correct the first two guides\n#hang 45000', clientMessageId: 'amend-guides', manualSend: true,
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  await waitFor(async () => (await state()).sessions.find(s => s.id === lead.id && s.pid && !s.queued &&
    s.turnCount > 1 && s.status === 'running'));
  const attempts = writers.slice(0, 2).map(s => ({ nodeId: s.plan.nodeId, attemptId: s.plan.attemptId }));
  const run = (selected = attempts) => tool(lead.id, 'retry_plan_nodes', { revision: first.revision,
    node_ids: ['dev0', 'dev1'], rework: { attempts: selected, instructions: 'Correct the two guides\n#hang 5000' } });
  assert.equal((await run([attempts[0], attempts[0]])).status, 400);
  const tip = gitIn(origins[1], 'rev-parse', 'HEAD');
  gitIn(origins[1], 'commit', '--allow-empty', '-qm', 'updated source');
  gitIn(origins[1], 'update-ref', 'refs/pull/42/head', 'HEAD');
  const stale = await run();
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal((await status()).revision, first.revision);
  gitIn(origins[1], 'update-ref', 'refs/pull/42/head', tip);
  gitIn(origins[1], 'update-ref', 'refs/heads/feature', tip);
  const updated = await run();
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.revision, first.revision + 1);
  assert.deepEqual(updated.body.nodes.filter(n => n.state === 'accepted').map(n => n.id), ['dev2']);
  assert.equal(updated.body.nodes[2].attemptId, writers[2].plan.attemptId);
  await Promise.all(writers.slice(0, 2).map(async prior => {
    const current = await waitFor(async () => {
      const n = (await status()).nodes.find(n => n.id === prior.plan.nodeId);
      assert.notEqual(n.state, 'blocked', n.reason);
      return n.sessionId && (await state()).sessions.find(s => s.id === n.sessionId && s.pid);
    });
    assert.equal(current.cwd, prior.cwd);
    assert.equal(current.branch, prior.branch);
    assert.equal(fs.readFileSync(path.join(current.cwd, 'GUIDE.md'), 'utf8'), prior.plan.nodeId);
    fs.appendFileSync(path.join(current.cwd, 'GUIDE.md'), ' corrected');
    const result = await tool(current.id, 'worker_done', { status: 'done', attemptId: current.plan.attemptId,
      criteria: ['Guide written'], summary: 'Revised' });
    assert.equal(result.body.review, 'started', JSON.stringify(result.body));
  }));
  const final = await waitFor(async () => {
    const plan = await status();
    assert.ok(!plan.nodes.some(n => ['failed', 'blocked'].includes(n.state)), JSON.stringify(plan.nodes));
    return plan.settledAt && plan;
  }, { timeout: 30000 });
  assert.equal(final.nodes[2].sessionId, writers[2].id);
  assert.notEqual(final.nodes[3].attemptId, first.nodes[3].attemptId);
  assert.ok(final.nodes.every(n => n.state === 'accepted'));
});

test('without a configured command a concrete Git change goes to review on the same attempt, without trusting the report as a test', async t => {
  const { h, ws, owner, child, report, sessions, status } = await setup(t);
  fs.writeFileSync(path.join(child.cwd, 'ledger.cjs'), 'exports.net = rows => rows.reduce((sum,row) => sum + row.cents,0)\n');
  fs.writeFileSync(path.join(child.cwd, 'ledger.test.cjs'), 'require("node:assert").equal(require("./ledger.cjs").net([{cents:1}]),1)\n');
  const first = await report();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.review, 'started', JSON.stringify(first.body));
  assert.equal(first.body.verification, 'review_only');
  const plan = await waitFor(async () => {
    const plan = await status();
    const writer = plan.nodes[0];
    assert.ok(!['blocked', 'failed'].includes(writer.state), writer.reason);
    return plan.nodes.every(n => n.state === 'accepted') && plan;
  }, { timeout: 25000, what: 'both steps accepted in order' });
  assert.equal(plan.revision, 1);
  h.srv.flush();
  const db = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8'));
  const stored = Object.values(db.orchestrationPlans).find(item => item.owner === owner.id);
  assert.equal(stored.nodes[0].evidence.review, 'APPROVED');
  assert.equal(stored.nodes[0].evidence.verification, 'review_only');
  assert.deepEqual(stored.nodes[0].evidence.checks, []);
  assert.equal((await sessions()).filter(s => s.plan?.nodeId === 'dev').length, 1);
  assert.equal(fs.existsSync(path.join(ws.path, 'ledger.cjs')), false);
  assert.equal((await h.api('GET', '/api/state')).body.tasks.some(task => task.id.startsWith('assignment_')), false);
});

test('assigned workers see task checks without a release proposal or a user message from another chat', async t => {
  const { h, child, owner, ws } = await setup(t);
  const headers = { 'x-harness-session': child.id };
  const catalog = async id => (await h.api('GET', '/api/agent/tools', undefined, { 'x-harness-session': id })).body;
  const tools = await catalog(child.id);
  const props = tools.find(t => t.name === 'inspect_context').inputSchema.properties;
  assert.ok(props.include_checks);
  assert.ok(!props.include_targets && !props.target_query && !props.include_work);
  assert.ok(!tools.some(t => t.name === 'task_propose_targets'));
  assert.ok(!tools.some(t => t.name === 'worker_inspect'));
  assert.ok(!tools.find(t => t.name === 'workspace_ops').inputSchema.properties.action.enum.includes('check_start'));
  const stale = await h.api('POST', '/api/agent/inspect_context', { include_targets: true, workspace_id: ws.id }, headers);
  assert.equal(stale.status, 200);
  assert.deepEqual(stale.body.unavailable, ['delivery']);
  assert.equal(stale.body.delivery, undefined);
  const parent = (await catalog(owner.id)).find(t => t.name === 'inspect_context');
  assert.ok(parent.inputSchema.properties.include_targets);
});

test('a late coordinator edit gets one fresh independent review in the same tree without repeating implementation', async t => {
  const { h, owner, child, status, sessions } = await setup(t, null, 'late-edit');
  await waitFor(() => fs.existsSync(path.join(child.cwd, '..', 'edited')), { what: 'coordinator final edit', timeout: 20000 });
  const final = await waitFor(async () => {
    const plan = await status();
    return plan.revision === 2 && plan.settledAt && plan;
  }, { what: 'fresh review of the coordinator edit', timeout: 12500 });
  assert.deepEqual(final.nodes.map(n => n.state), ['accepted', 'accepted']);
  assert.equal(final.snapshotStatus.dev, 'reviewed');
  assert.equal(final.needsReview, undefined);
  const children = (await sessions()).filter(s => s.parentId === owner.id);
  assert.equal(children.filter(s => s.plan?.nodeId === 'dev').length, 1);
  const reviews = children.filter(s => s.plan?.nodeId === 'verify');
  assert.equal(reviews.length, 2);
  assert.ok(reviews.every(s => s.readOnly && s.cwd === child.cwd));
  assert.match(fs.readFileSync(path.join(child.cwd, 'ledger.cjs'), 'utf8'), /last correction/);
});

test('M70: the assigned worker repairs its report through plan_status without restarting the task', async t => {
  const { h, status, child, sessions } = await setup(t, null, 'missing-criteria');
  const plan = await waitFor(async () => {
    const result = await status();
    assert.ok(!result.nodes.some(n => ['failed', 'blocked'].includes(n.state)), JSON.stringify(result.nodes));
    return result.settledAt && result;
  }, { timeout: 24000, what: 'corrected report and independent review' });
  assert.equal(plan.revision, 1);
  assert.deepEqual(plan.nodes.map(n => n.state), ['accepted', 'accepted']);
  const actors = await sessions();
  assert.equal(actors.filter(a => a.plan?.nodeId === 'dev').length, 1);
  const reviewer = actors.find(a => a.role === 'reviewer' && a.parentId === child.id);
  assert.equal(reviewer.cwd, child.cwd);
  for (const actor of [child, reviewer]) {
    const log = (await h.api('GET', '/api/sessions/' + actor.id + '/messages')).body;
    const tests = log.filter(m => m.tool?.name === 'run_shell_command');
    assert.equal(tests.length, 1);
    assert.match(tests[0].tool.output, /pass 5/);
    assert.equal(tests[0].tool.exitCode, 0);
  }
});

test('a report alone cannot be accepted, and the block explains what is missing', async t => {
  const { report, status } = await setup(t);
  const attempt = await report();
  assert.equal(attempt.body.state, 'blocked');
  assert.match(attempt.body.reason, /изменени/iu);
  assert.equal((await status()).nodes[0].state, 'blocked');
});

test('verified review fallback never replaces a configured failed project check', async t => {
  const { child, report, status } = await setup(t, 'node -e "process.exit(1)"');
  fs.writeFileSync(path.join(child.cwd, 'ledger.cjs'), 'exports.net=()=>1');
  assert.equal((await report()).body.checks, 'started');
  await waitFor(async () => (await status()).nodes[0].state === 'failed', { what: 'configured check fails' });
  assert.notEqual((await status()).nodes[1].state, 'accepted');
});
