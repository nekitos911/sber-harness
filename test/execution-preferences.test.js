import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t, overrides = {}) {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const agentsDir = path.join(root, 'agents');
  fs.mkdirSync(agentsDir);
  fs.writeFileSync(path.join(agentsDir, 'Explore.md'), '---\napprovalMode: plan\ntools:\n  - read_file\n---\nRead only.');
  const commandsDir = path.join(root, 'commands');
  fs.mkdirSync(commandsDir);
  const shim = path.join(root, 'fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const h = await startTestServer({ orchestration: { subagentRetention: 'keep', maxSubagentDepth: 2, ...overrides },
    agents: { mock: { agentsDir },
      quotaAcp: { launcher: 'mock', transport: 'acp', command: [process.execPath, path.resolve('scripts/mock-acp-agent.js')], approvalMode: 'default', agentsDir },
      quotaNative: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: path.resolve('scripts/mock-agent.js'),
        transport: 'headless', approvalMode: 'default', approvalModes: ['default'], commandsDir, modelsDiscovery: null,
        settings: { agents: { allowedGrades: ['default', 'review'], modelGrades: { default: 'Qwen-Demo-4', review: 'GLM-5.3-Flash' } } } },
    }, workspaces: { repos: [repo] } });
  t.after(async () => { await h.close(); rmrf(root); });
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const session = async (id) => (await state()).sessions.find((s) => s.id === id);
  const open = async (agent = 'mock', prompt, cwd = repo) => (await h.api('POST', '/api/sessions', { kind: 'chat', agent, cwd, ...(prompt ? { prompt } : {}) })).body.id;
  const ping = (id) => waitFor(async () => (await session(id))?.pid, { what: `provider started ${id}` });
  const run = async (owner, spec, background = true) => {
    const result = await tool(owner, 'worker_run', { spec, profile: 'Explore', background });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.sessionId;
  };
  const start = async (owner, name) => {
    const result = await tool(owner, 'worker_start', { spec: '#hang 15000', worktree: 'new-child', name });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.id;
  };
  const stop = (id) => h.api('POST', `/api/sessions/${id}/stop`);
  return { h, repo, commandsDir, tool, state, session, open, ping, run, start, stop };
}

test('orchestration settings round-trip without rewriting legacy settings and reject invalid limits', async t => {
  t.mock.method(os, 'availableParallelism', () => 8);
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3);
  t.mock.method(process, 'constrainedMemory', () => 0);
  const { h } = await setup(t, { customPolicy: 'preserve-me' });
  const read = async () => (await h.api('GET', '/api/settings')).body.orchestration;
  const write = (orchestration) => h.api('PUT', '/api/settings', { orchestration });
  const defaults = await read();
  assert.deepEqual([defaults.strategy, defaults.depthPreference, defaults.reviewPreference, defaults.maxActiveWorkers, defaults.maxWorkersPerTask],
    ['adaptive', 'auto', 'auto', 4, 3]);
  assert.deepEqual([defaults.maxConcurrentChecks, defaults.minFreeMemoryMiB], [1, 0]);
  for (const bad of [{ maxConcurrentChecks: 0 }, { maxConcurrentChecks: 51 }, { minFreeMemoryMiB: -1 }]) {
    assert.equal((await write(bad)).status, 400);
  }
  for (const bad of [{ strategy: 'always' }, { depthPreference: 'urgent' }, { reviewPreference: 'never' }, { maxWorkersPerTask: 0 }, { maxActiveWorkers: 2.5 }]) {
    assert.equal((await write(bad)).status, 400);
  }
  fs.writeFileSync(h.srv.config.localConfigFile, JSON.stringify({ orchestration: { privateOnlyPreference: true } }));
  assert.equal((await write({ strategy: 'solo', depthPreference: 'thorough', reviewPreference: 'requested',
    maxActiveWorkers: 7, maxWorkersPerTask: 2, maxConcurrentChecks: 2, minFreeMemoryMiB: 512 })).status, 200);
  const current = await read();
  assert.deepEqual([current.strategy, current.depthPreference, current.reviewPreference, current.maxActiveWorkers, current.maxWorkersPerTask],
    ['solo', 'thorough', 'requested', 7, 2]);
  assert.deepEqual(current.review, defaults.review);
  assert.equal(h.srv.config.orchestration.customPolicy, 'preserve-me');
  const stored = JSON.parse(fs.readFileSync(h.srv.config.localConfigFile, 'utf8'));
  assert.equal(stored.orchestration.maxActiveWorkers, 7);
  assert.equal(stored.orchestration.maxConcurrentChecks, 2);
  assert.equal(stored.orchestration.minFreeMemoryMiB, 512);
  assert.equal(stored.orchestration.privateOnlyPreference, true);
});

test('owner check waits for the configured memory reserve; replacing its registration cancels it before spawn', async t => {
  const { h, repo } = await setup(t);
  const ws = (await h.api('GET', '/api/state')).body.workspaces.find(w => w.isGit);
  const marker = path.join(path.dirname(repo), 'check.log');
  const script = path.join(path.dirname(repo), 'check.cjs');
  fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(marker)}, process.argv[2])`);
  const command = 'node "' + script + '" ';
  const change = (suffix, mib) => h.api('PUT', '/api/settings', {
    checks: { byWorkspace: { [ws.id]: command + suffix } }, orchestration: { minFreeMemoryMiB: mib },
  });
  assert.equal((await change('old', Math.ceil(os.totalmem() / 1024 ** 2) + 1)).status, 200);
  const run = () => h.api('POST', '/api/checks/run', { workspaceId: ws.id });
  const pending = run();
  await waitFor(async () => (await h.api('GET', '/api/runtime/status')).body.waitingForMemory === 1);
  assert.equal((await h.api('GET', '/api/state')).body.executionBudget.activeBuilds, 0);
  assert.equal(fs.existsSync(marker), false);
  assert.equal((await change('new', 0)).status, 200);
  assert.equal((await pending).status, 409);
  assert.equal((await run()).body.ok, true);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'new');
});

test('explicit worker_start and ephemeral share global admission, and a saturated task does not block another one', async t => {
  const h = await setup(t, { maxActiveWorkers: 2, maxWorkersPerTask: 1 });
  const [a, b] = await Promise.all([h.open(), h.open()]);
  const first = await h.start(a, 'quota-first');
  await h.ping(first);
  const queued = await h.run(a, '#hang 15000\n#done Queued');
  const other = await h.run(b, '#hang 15000\n#done Other');
  await h.ping(other);
  assert.equal((await h.session(queued)).pid, null);
  assert.equal((await h.tool(queued, 'worker_done', { status: 'done', summary: 'Too early' })).status, 409);
  await h.stop(first);
  await h.ping(queued);
  assert.ok((await h.session(other)).pid);
});

test('per-task slot is released on a synchronous worker wait and the parent resumes on a permit', async t => {
  t.mock.method(os, 'availableParallelism', () => 1);
  const h = await setup(t);
  assert.equal(h.h.srv.config.orchestration.maxActiveWorkers, 1);
  const owner = await h.open();
  const parent = await h.run(owner, '#agentmcp Explore #done Grandchild\n#done Parent');
  await waitFor(async () => (await h.state()).sessions.some((s) => s.parentId === parent && s.report?.summary === 'Grandchild'), { what: 'grandchild reports within one slot' });
  await waitFor(async () => (await h.session(parent))?.report?.summary === 'Parent', { what: 'parent resumes' });
});

test('a blocking addressed question frees the sole execution slot and keeps the writer lease', async t => {
  const h = await setup(t, { maxActiveWorkers: 1, maxWorkersPerTask: 1, askWaitMin: 1 });
  const owner = await h.open();
  const started = await h.tool(owner, 'worker_start', { spec: '#ask Which branch?', worktree: 'new-child', name: 'question-writer' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const writer = started.body.id;
  const question = await waitFor(async () => (await h.h.api('GET', '/api/sessions/' + writer + '/messages')).body.find(m => m.kind === 'question'));
  const sibling = await h.run(owner, '#done Ran while writer waited');
  await waitFor(async () => (await h.session(sibling))?.report?.summary === 'Ran while writer waited', { timeout: 5000 });
  const competingOwner = await h.open('mock', undefined, (await h.session(writer)).cwd);
  const duplicate = await h.tool(competingOwner, 'worker_start', { spec: 'Second writer', worktree: 'current' });
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
  assert.equal((await h.tool(owner, 'answer_question', { session_id: writer, question_id: question.id, expected_turn: question.turn, answer: 'develop' })).status, 200);
});

test('a configured project check queues behind a worker and holds admission until the command exits', async t => {
  const h = await setup(t, { maxActiveWorkers: 1 });
  const { id: workspaceId } = (await h.state()).workspaces.find(w => w.isGit);
  const started = path.join(path.dirname(h.repo), 'check-started');
  const release = path.join(path.dirname(h.repo), 'check-release');
  const script = path.join(path.dirname(h.repo), 'check.cjs');
  fs.writeFileSync(script, `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(started)}, '');
    const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) clearInterval(timer); }, 40);`);
  const config = await h.h.api('PUT', '/api/settings', { checks: { byWorkspace: { [workspaceId]: `node "${script}"` } } });
  assert.equal(config.status, 200);
  const task = (await h.h.api('POST', '/api/tasks', { title: 'Run required check', workspaceId })).body;
  const writer = (await h.h.api('POST', '/api/tasks/' + task.id + '/start', { agent: 'mock' })).body.id;
  await waitFor(async () => (await h.session(writer))?.status === 'idle');
  const owner = await h.open();
  const blocker = await h.run(owner, '#hang 15000');
  await h.ping(blocker);
  const reported = await h.tool(writer, 'worker_done', { status: 'done', summary: 'Ready to check' });
  assert.equal(reported.body.checks, 'started', JSON.stringify(reported.body));
  assert.equal(fs.existsSync(started), false);
  assert.equal((await h.stop(blocker)).status, 200);
  let sibling;
  try {
    await waitFor(() => fs.existsSync(started), { what: 'the configured command starts' });
    sibling = await h.run(owner, '#done Ran after the check');
    assert.equal((await h.session(sibling)).turnCount, 0);
  } finally { fs.writeFileSync(release, ''); }
  await waitFor(async () => (await h.session(sibling))?.report?.summary === 'Ran after the check');
  await waitFor(async () => (await h.state()).tasks.find(x => x.id === task.id)?.checks?.state === 'passed');
});

test('DAG reader and explicit child use the same permit, and Stop cancels a queued managed turn', async t => {
  const h = await setup(t, { maxActiveWorkers: 1 });
  const [a, b] = await Promise.all([h.open(), h.open()]);
  const first = await h.run(a, '#hang 15000\n#done Busy');
  await h.ping(first);
  const { id: workspaceId } = (await h.state()).workspaces.find((w) => w.isGit);
  const created = await h.tool(b, 'submit_plan', { nodes: [{ id: 'check', goal: '#hang 15000\n#done Checked', access: 'read', workspaceId, acceptance: ['checked'] }] });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const candidate = await waitFor(async () => (await h.state()).sessions.find((s) => s.parentId === b && s.plan));
  assert.equal(candidate.pid, null);
  assert.equal((await h.stop(candidate.id)).status, 200);
  await h.stop(first);
  await waitFor(async () => !(await h.session(first)).pid);
  const after = await h.session(candidate.id);
  assert.equal(after.status, 'stopped');
  assert.equal(after.pid, null);
  assert.equal((await h.tool(candidate.id, 'worker_done', { status: 'done', summary: 'Never started' })).status, 409);
});


test('warm ACP idles outside the quota and a resumed warm turn waits for an active executor', async t => {
  const h = await setup(t, { maxActiveWorkers: 1 });
  const owner = await h.open('quotaAcp');
  const first = await h.run(owner, 'Describe a cache.');
  const warm = await waitFor(async () => {
    const s = await h.session(first);
    return s.turnCount === 1 && s.warm && s.status !== 'running' && s;
  });
  const second = await h.run(owner, '#slow');
  await waitFor(async () => (await h.h.api('GET', `/api/sessions/${second}/messages`)).body
    .some((message) => message.kind === 'assistant' && message.text.includes(' slow')), { what: 'the second warm-capable turn is streaming' });
  assert.equal((await h.h.api('POST', `/api/sessions/${first}/messages`, { text: 'Follow up about the cache.' })).status, 200);
  assert.equal((await h.session(first)).turnCount, 1);
  await h.stop(second);
  await waitFor(async () => (await h.session(first)).turnCount === 2);
  assert.equal((await h.session(first)).externalSessionId, warm.externalSessionId);
});

test('normal native preparation applies depth while requested-only review respects mandatory review', async t => {
  const h = await setup(t);
  const config = (orchestration) => h.h.api('PUT', '/api/settings', { orchestration });
  const prepare = async (prompt, extra = {}) => {
    const id = await h.open('quotaNative', prompt);
    await waitFor(async () => (await h.session(id)).nativeWorkflow?.revision);
    const args = { sources: [], criteria: ['Keep TTL'], paths: ['README.md'], estimatedLines: 5, ...extra };
    const result = await h.tool(id, 'workflow_prepare', args);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return { id, profile: result.body.profile, active: (await h.session(id)).nativeWorkflow };
  };
  assert.equal((await config({ depthPreference: 'fast', reviewPreference: 'requested' })).status, 200);
  const fast = await prepare('Исправь чтение кеша и сохрани TTL.');
  assert.equal(fast.profile, 'FAST');
  assert.equal(fast.active.reviewRequired, false);
  const strict = await prepare('Исправь гонку чтения и сохрани TTL.', { risks: ['concurrency'] });
  assert.equal(strict.profile, 'STRICT');
  assert.ok(strict.active.reviewRequired);
  assert.equal((await config({ depthPreference: 'standard', reviewPreference: 'requested' })).status, 200);
  const optional = await prepare('Исправь подпись счётчика кеша.');
  assert.equal(optional.profile, 'STANDARD');
  assert.equal(optional.active.reviewRequired, false);
  const explicit = await prepare('Переименуй подпись настройки и сохрани TTL.', { reviewRequired: true });
  assert.equal(explicit.profile, 'STANDARD');
  assert.ok(explicit.active.reviewRequired);
  assert.equal((await config({ depthPreference: 'thorough', reviewPreference: 'requested', reviewMode: 'harness' })).status, 200);
  const legacyOnly = await prepare('Исправь отображение TTL в настройке.');
  assert.equal(legacyOnly.profile, 'STRICT');
  assert.equal(legacyOnly.active.reviewRequired, false);
  const project = await prepare('Исправь оформление подписи TTL.', { reviewRequired: true });
  assert.equal(project.profile, 'STRICT');
  assert.ok(project.active.reviewRequired);
  assert.equal((await h.tool(project.id, 'worker_done', { status: 'done', summary: 'Without review' })).status, 409);
});


test('an assigned OpenSpec verifier waits for a slot and its writer cannot report DONE meanwhile', async t => {
  const h = await setup(t, { maxActiveWorkers: 1, review: { promptTemplate: '#hang 15000' } });
  const change = path.join(h.repo, 'openspec', 'changes', 'chosen');
  fs.mkdirSync(change, { recursive: true });
  fs.writeFileSync(path.join(change, 'tasks.md'), '- [ ] Keep TTL\n');
  fs.writeFileSync(path.join(h.commandsDir, 'opsx-verify.md'), '# Verify chosen\nopenspec validate chosen\n');
  gitIn(h.repo, 'add', '-A');
  gitIn(h.repo, 'commit', '-qm', 'Add narrow test specification');
  const owner = await h.open('quotaNative', 'Реализуй по SDD openspec/changes/chosen/tasks.md.');
  await waitFor(async () => (await h.session(owner)).nativeWorkflow?.revision);
  const prepared = await h.tool(owner, 'workflow_prepare', { sources: [{ kind: 'sdd', path: 'openspec/changes/chosen/tasks.md' }], criteria: ['Keep TTL'] });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal((await h.tool(owner, 'workflow_begin_verify', {})).body.phase, 'reviewing');
  const task = await waitFor(async () => (await h.state()).tasks.find((task) => task.review?.reviewerSessionId));
  const { reviewerSessionId, attempt } = task.review;
  await waitFor(async () => { const reviewer = await h.session(reviewerSessionId); return reviewer?.cliModel && reviewer.externalSessionId; });
  const review = await h.tool(reviewerSessionId, 'worker_done', { status: 'done', verdict: 'APPROVED', findings: [],
    summary: 'Reviewed', criteria: prepared.body.requirements.map(({ id }) => id), reviewAttempt: attempt });
  assert.equal(review.body.verificationPending, true, JSON.stringify(review.body));
  await h.stop(reviewerSessionId);
  const blockerOwner = await h.open();
  const blocker = await h.run(blockerOwner, '#hang 15000\n#done Busy');
  await h.ping(blocker);
  const verifying = await h.tool(owner, 'workflow_begin_verify', {});
  assert.ok(verifying.body.verifierSessionId, JSON.stringify(verifying.body));
  const verifier = verifying.body.verifierSessionId;
  assert.equal((await h.session(verifier)).pid, null);
  assert.equal((await h.tool(owner, 'worker_done', { status: 'done', summary: 'Before verification' })).status, 409);
  await h.stop(blocker);
  await waitFor(async () => (await h.session(verifier)).turnCount === 1, { what: 'the verifier receives its slot' });
});

test('a persisted queued executor can be deliberately resumed after restart without repeating its payload', async t => {
  const h = await setup(t, { maxActiveWorkers: 1 });
  const [a, b] = await Promise.all([h.open(), h.open()]);
  const active = await h.run(a, '#hang 15000\n#done Busy');
  await h.ping(active);
  const queued = await h.run(b, '#done Exactly once');
  assert.equal((await h.session(queued)).pid, null);
  await h.h.srv.close();
  const next = await startServer({ port: 0, dataDir: h.h.dataDir, configFile: h.h.configFile,
    configOverrides: { defaultAgent: 'mock', agents: { mock: { modelsDiscovery: null } }, mcpServersFrom: null,
      history: { adopt: false }, orchestration: { maxActiveWorkers: 1, subagentRetention: 'keep' }, recovery: { autoResume: false } } });
  try {
    const api = async (method, tail) => {
      const response = await fetch(next.url + tail, { method, headers: { 'x-harness-token': next.token, 'content-type': 'application/json' } });
      return { status: response.status, body: await response.json() };
    };
    const session = async (id) => (await api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
    assert.equal((await session(queued)).queue.length, 1);
    assert.equal((await session(queued)).turnCount ?? 0, 0);
    await api('POST', `/api/sessions/${active}/stop`);
    assert.equal((await api('POST', `/api/sessions/${queued}/queue/send`)).status, 200);
    await waitFor(async () => (await session(queued)).report?.summary === 'Exactly once');
    assert.equal((await session(queued)).turnCount, 1);
  } finally { await next.close(); }
});


test('native manual retry and reviewOnly reuse a certified round with legacy review disabled', async t => {
  const h = await setup(t, { reviewMode: 'builtin', reviewPreference: 'requested', maxSubagentDepth: 0,
    review: { promptTemplate: '#hang 15000' } });
  const owner = await h.open('quotaNative', 'Исправь чтение кеша и сохрани TTL.');
  await waitFor(async () => (await h.session(owner)).nativeWorkflow?.revision);
  const prepared = await h.tool(owner, 'workflow_prepare', { sources: [], criteria: ['Keep TTL'], paths: ['README.md'], obvious: true });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal((await h.session(owner)).nativeWorkflow.reviewRequired, false);
  const first = await h.tool(owner, 'workflow_begin_verify', { reviewOnly: true });
  assert.equal(first.body.phase, 'reviewing', JSON.stringify(first.body));
  const readTask = async () => (await h.state()).tasks.find((task) => task.assigneeSessionId === owner);
  const task = await waitFor(async () => { const t = await readTask(); return t?.review?.reviewerSessionId && t; });
  const { reviewerSessionId } = task.review;
  await h.ping(reviewerSessionId);
  await h.stop(reviewerSessionId);
  await waitFor(async () => (await readTask())?.review?.state === 'review_stopped');
  const retry = await h.h.api('POST', `/api/tasks/${task.id}/review`);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.notEqual(retry.body.review.attempt, task.review.attempt);
  const next = retry.body.review.reviewerSessionId;
  await waitFor(async () => { const x = await h.session(next); return x?.cliModel && x.externalSessionId && x.status === 'running'; });
  const report = { status: 'done', verdict: 'APPROVED', findings: [], summary: 'Reviewed', criteria: ['task:1'] };
  assert.equal((await h.tool(next, 'worker_done', { ...report, reviewAttempt: task.review.attempt })).status, 409);
  const approved = await h.tool(next, 'worker_done', { ...report, reviewAttempt: retry.body.review.attempt });
  assert.equal(approved.body.verificationPending, true, JSON.stringify({ result: approved.body, review: (await readTask()).review }));
  const repeated = await h.tool(owner, 'workflow_begin_verify', { reviewOnly: true });
  assert.equal(repeated.body.reviewReused, true, JSON.stringify(repeated.body));
  assert.equal((await readTask()).review.attempt, retry.body.review.attempt);
  const verify = await h.tool(owner, 'workflow_begin_verify', {});
  assert.ok(verify.body.id, JSON.stringify(verify.body));
  assert.equal((await readTask()).review.attempt, retry.body.review.attempt);
});

test('legacy manual review still follows only its legacy switch', async t => {
  const h = await setup(t, { reviewMode: 'builtin', review: { promptTemplate: '#hang 15000' } });
  const workspaceId = (await h.state()).workspaces.find((w) => w.isGit).id;
  const task = (await h.h.api('POST', '/api/tasks', { title: 'Legacy change', workspaceId })).body;
  const owner = await h.open();
  assert.equal((await h.h.api('POST', `/api/tasks/${task.id}/assign`, { sessionId: owner })).status, 200);
  assert.equal((await h.h.api('POST', `/api/tasks/${task.id}/review`)).status, 409);
  assert.equal((await h.h.api('PUT', '/api/settings', { orchestration: { reviewMode: 'harness', reviewPreference: 'requested' } })).status, 200);
  const started = await h.h.api('POST', `/api/tasks/${task.id}/review`);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.review.state, 'reviewing');
});

test('depth one allows sibling turns in parallel and rejects optional grandchildren of persistent workers', async t => {
  const h = await setup(t, { maxSubagentDepth: 1, maxActiveWorkers: 2, maxWorkersPerTask: 2 });
  const owner = await h.open();
  const [first, second] = await Promise.all([h.start(owner, 'depth-first'), h.start(owner, 'depth-second')]);
  await Promise.all([h.ping(first), h.ping(second)]);
  for (const [tool, args] of [['worker_run', { spec: 'Read only', profile: 'Explore' }], ['worker_start', { spec: 'Independent assignment', worktree: 'new-child' }]]) {
    assert.equal((await h.tool(first, tool, args)).status, 409);
  }
  assert.ok(!(await h.state()).sessions.some((s) => s.parentId === first));
});

test('at depth two Stop fences a grandchild waiting for the common limit', async t => {
  const h = await setup(t, { maxSubagentDepth: 2, maxActiveWorkers: 1, maxWorkersPerTask: 1 });
  const owner = await h.open();
  const parent = await h.start(owner, 'depth-parent');
  await h.ping(parent);
  const grandchild = await h.run(parent, '#done Grandchild');
  assert.equal((await h.session(grandchild)).pid, null);
  await h.stop(grandchild);
  await h.stop(parent);
  await waitFor(async () => !(await h.session(parent)).pid);
  const stopped = await h.session(grandchild);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.turnCount ?? 0, 0);
});
