import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CODE_ROOT } from '../server/config.js';
import { managedDelivery } from '../server/tasks.js';
import { startServer } from '../server/index.js';
import { createTaskDelivery } from '../server/task-delivery.js';
import { candidateEvidence } from '../server/orchestration-evidence.js';
import { publicationScope } from '../server/project-settings.js';
import { gitIdentity } from '../server/work-routing.js';
import { mutationReceipt, runMutation } from '../server/integrations/mutations.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

function localApi(server) {
  return async (method, endpoint, body, sessionId) => {
    const srv = server();
    const response = await fetch(srv.url + '/api' + endpoint, { method,
      headers: { 'x-harness-token': srv.token, 'content-type': 'application/json', ...(sessionId ? { 'x-harness-session': sessionId } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    return { status: response.status, body: await response.json() };
  };
}

test('multi-target tasks and explicit PR requests use the delivery gate', () => {
  assert.equal(managedDelivery({ targets: ['main', 'release/1'] }), true);
  assert.equal(managedDelivery({ targets: ['main'], publishTargets: ['main'] }), true);
  assert.equal(managedDelivery({ targets: ['main'] }), false);
});

test('observational fallback requires fresh evidence from the assigned target verifier', async (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const cwd = makeRepo(path.join(dir, 'work'));
  gitIn(cwd, 'branch', 'release/3.1');
  gitIn(cwd, 'switch', '-qc', 'feature/proof');
  fs.writeFileSync(path.join(cwd, 'README.md'), 'required behavior\n');
  gitIn(cwd, 'add', '--', 'README.md');
  gitIn(cwd, 'commit', '-qm', 'source change');
  const tree = path.join(dir, 'target');
  gitIn(cwd, 'worktree', 'add', '-qb', 'feature/proof-release', tree, 'release/3.1');
  const evidence = { cwd, ...await candidateEvidence(cwd) };
  const { repo: repoId } = await gitIdentity(cwd);
  const task = { id: 'proof', title: 'proof', description: 'provide required behavior', assigneeSessionId: 'owner',
    workspaceId: 'workspace', branch: 'feature/proof', targets: ['develop', 'release/3.1'], ports: [],
    worktrees: [{ path: tree, branch: 'feature/proof-release' }] };
  const owner = { id: 'owner', taskId: task.id, cwd };
  const actors = new Map([[owner.id, owner]]);
  const messages = new Map();
  const db = { workspaces: [{ id: task.workspaceId, path: cwd, isGit: true }], tasks: [task],
    sessions: [owner], publicationChecks: {} };
  let verifier, verifyCount = 0, portCount = 0, completions = 0;
  const delivery = createTaskDelivery({
    config: {}, store: { db }, tasks: { find: () => task, update: (_, patch) => Object.assign(task, patch) },
    sessions: { find: (id) => actors.get(id), messages: (id) => messages.get(id), integrationExecution: (_, __, valid, run) => {
      assert.equal(valid(), true);
      return run();
    } },
    checkFor: () => null, approved: () => true,
    verificationPolicy: (_, __, row) => ({ key: row.head, sourceProof: row.primary,
      requirements: [{ id: 'behavior', key: 'observed-behavior', text: 'required behavior' }] }),
    capture: () => ({ repoId, fingerprint: evidence.fingerprint }),
    savePort: (_, row) => {
      task.ports = [...task.ports.filter(({ target }) => target !== row.target), row];
      return row;
    },
    port: async (_, target) => {
      portCount++;
      gitIn(tree, 'cherry-pick', evidence.head);
      const row = { target, cwd: tree, head: gitIn(tree, 'rev-parse', 'HEAD'), branch: 'feature/proof-release',
        base: gitIn(tree, 'rev-parse', 'release/3.1'), repoId, fingerprint: evidence.fingerprint, workspaceId: task.workspaceId, status: 'clean' };
      task.ports.push(row);
      return row;
    },
    dispatchVerifier: (_, __, ___, attempt, ____, bind) => {
      if (attempt.worker) return;
      verifier = { id: 'verifier-' + ++verifyCount, taskId: task.id, cwd: tree, turnCount: 1, mcpLease: { id: attempt.id } };
      actors.set(verifier.id, verifier);
      messages.set(verifier.id, []);
      bind(verifier.id);
    },
    complete: () => { completions++; },
  });
  const row = () => task.ports.find(({ target }) => target === 'release/3.1');
  await delivery.start(task, owner, [evidence], {});
  await waitFor(() => row()?.verifier?.worker);
  await assert.rejects(delivery.canMarkDone(task), { status: 409 });
  await assert.rejects(delivery.canPush(task, tree, row().branch, row().head), { status: 409 });
  const first = row().verifier.id;
  await assert.rejects(delivery.verify({ ...verifier, id: 'foreign' }, { id: first, outcome: 'passed', items: [] }), { status: 409 });
  assert.equal((await delivery.verify(verifier, { id: first, outcome: 'passed', items: [{ id: 'behavior', evidence: ['invented'] }] })).outcome, 'failed');
  await assert.rejects(delivery.canMarkDone(task), { status: 409 });
  await waitFor(() => {
    delivery.retry(task);
    return row().verifier.id !== first && row().verifier.worker;
  });
  const second = row().verifier.id;
  const input = { path: 'README.md' };
  delivery.expect(verifier, { id: second, requirementId: 'behavior', tool: 'read_file', input,
    expect: { path: ['$text'], op: 'contains', value: 'required behavior' } });
  messages.get(verifier.id).push({ id: 'real-read', kind: 'tool', sessionId: verifier.id, turn: 1, at: Date.now(),
    tool: { name: 'read_file', input, output: fs.readFileSync(path.join(tree, 'README.md'), 'utf8'), status: 'ok', evidenceLease: second } });
  const scope = publicationScope(db, tree);
  assert.ok(scope?.assignment);
  const recent = { assignment: scope.assignment, head: row().head, fingerprint: row().verifier.fingerprint,
    at: Date.now() + 1000, state: 'failed', ok: false, code: 1 };
  db.publicationChecks[scope.key] = { required: recent };
  assert.equal((await delivery.verify(verifier, { id: second, outcome: 'passed', items: [{ id: 'behavior', evidence: ['real-read'] }] })).outcome, 'passed');
  await assert.rejects(delivery.canPush(task, tree, row().branch, row().head), { status: 409 });
  await assert.rejects(delivery.canMarkDone(task), { status: 409 });
  await waitFor(() => task.agentState === 'waiting');
  assert.equal(completions, 0);
  await assert.rejects(delivery.updateExisting(task, ['release/3.1']), { status: 409 });
  const passed = { ...recent, at: recent.at + 1, state: 'passed', ok: true, code: 0 };
  db.publicationChecks[scope.key].required = { ...passed, fingerprint: 'older snapshot' };
  await assert.rejects(delivery.canMarkDone(task), { status: 409 });
  db.publicationChecks[scope.key].required = passed;
  await waitFor(() => {
    delivery.retry(task);
    return completions === 1;
  });
  await delivery.canMarkDone(task);
  await delivery.canPush(task, tree, row().branch, row().head);
  await assert.rejects(delivery.canPush(task, tree, row().branch, evidence.head), { status: 409 });
  const saved = structuredClone(task);
  fs.appendFileSync(path.join(cwd, 'README.md'), 'new changes');
  await assert.rejects(delivery.canPush(task, tree, row().branch, row().head, true), { status: 409 });
  assert.deepEqual(task, saved, 'inspection must not invalidate the accepted task or mutate a check');
  assert.equal(portCount, 1);
});

test('clean transfer waits for a configured project check and leaves origin untouched without publication intent', async (t) => {
  const dir = tmpDir();
  const repo = makeRepo(path.join(dir, 'work'));
  const origin = path.join(dir, 'PROJ', 'untouched.git');
  gitIn(repo, 'switch', '-qc', 'release/2.1');
  fs.writeFileSync(path.join(repo, 'target-only'), 'release');
  gitIn(repo, 'add', '--', 'target-only');
  gitIn(repo, 'commit', '-qm', 'target difference');
  gitIn(repo, 'switch', '-q', 'develop');
  gitIn(repo, 'switch', '-qc', 'release/2.2');
  fs.writeFileSync(path.join(repo, 'infra-target'), 'needs infrastructure');
  gitIn(repo, 'add', '--', 'infra-target');
  gitIn(repo, 'commit', '-qm', 'infrastructure check');
  gitIn(repo, 'switch', '-q', 'develop');
  fs.mkdirSync(path.dirname(origin));
  gitIn(repo, 'clone', '-q', '--bare', repo, origin);
  gitIn(repo, 'remote', 'add', 'origin', origin);
  const overrides = { defaultAgent: 'mock', git: { via: 'harness', defaultBase: 'develop' }, history: { adopt: false },
    integrations: { tasks: { enabled: false } }, mcpServersFrom: null, agents: { mock: { modelsDiscovery: null } } };
  const h = await startTestServer(overrides);
  let srv = h.srv;
  t.after(async () => { await srv.close(); await h.close(); rmrf(dir); });
  const api = localApi(() => srv);
  const { body: ws } = await api('POST', '/workspaces', { path: repo });
  const { body: { task, session } } = await api('POST', '/handoff', {
    input: 'Исправь в develop и перенеси в release/2.1 и release/2.2', workspaceId: ws.id,
  });
  const state = async () => (await api('GET', '/state')).body;
  const current = async () => (await state()).tasks.find((row) => row.id === task.id);
  await waitFor(async () => {
    const worker = (await state()).sessions.find((entry) => entry.id === session.id);
    return worker.status !== 'running' && !worker.pid && !worker.turnClosing;
  });
  fs.writeFileSync(path.join(session.cwd, 'change'), 'ready');
  assert.equal((await api('POST', '/git/commit', { cwd: session.cwd, via: 'harness', message: 'source' })).status, 200);
  assert.equal((await api('POST', '/agent/worker_done', { status: 'done', summary: 'ready' }, session.id)).status, 200);
  await waitFor(async () => (await current()).ports.find((row) => row.primary)?.check?.state === 'awaiting');
  assert.equal((await api('POST', `/tasks/${task.id}/move`, { status: 'done' })).status, 409);

  assert.equal((await api('PUT', '/settings', { checks: { byWorkspace: { [ws.id]:
    'node -e "const f=require(\'node:fs\');if(f.existsSync(\'infra-target\')&&!f.existsSync(\'.superpowers/available\'))process.exit(127);if(f.existsSync(\'target-only\')&&!f.existsSync(\'adapted\')){console.error(\'target needs adaptation\');process.exit(1)}"' } } })).status, 200);
  assert.equal((await api('POST', `/tasks/${task.id}/target-checks`, {})).status, 200);
  const failed = await waitFor(async () => {
    const row = (await current()).ports.find((item) => item.target === 'release/2.1');
    return row?.repair?.worker && row;
  }, { what: 'the failed target is assigned a scoped repair', timeout: 30000 });
  assert.match(failed.check.output, /target needs adaptation/);
  const unavailable = await waitFor(async () => (await current()).ports.find((item) =>
    item.target === 'release/2.2' && item.check?.failure === 'infrastructure'));
  assert.equal(unavailable.repair, undefined);
  fs.mkdirSync(path.join(unavailable.cwd, '.superpowers'));
  fs.writeFileSync(path.join(unavailable.cwd, '.superpowers', 'available'), 'ready');
  await waitFor(async () => {
    await api('POST', `/tasks/${task.id}/target-checks`, {});
    return (await current()).ports.find((item) => item.target === 'release/2.2' && item.check?.state === 'passed');
  });
  const independent = await waitFor(async () => (await current()).ports.find((item) => item.target === 'release/2.2' && item.check?.state === 'passed'));
  assert.equal((await api('POST', `/tasks/${task.id}/move`, { status: 'done' })).status, 409);
  const sourceHead = gitIn(session.cwd, 'rev-parse', 'HEAD');
  await waitFor(async () => {
    const worker = (await state()).sessions.find((entry) => entry.id === failed.repair.worker);
    return worker && worker.turnCount > 0 && !worker.pid && !worker.turnClosing;
  });
  await srv.close();
  srv = await startServer({ dataDir: h.dataDir, configFile: h.configFile, port: 0, configOverrides: overrides });
  assert.equal((await current()).ports.find((item) => item.target === 'release/2.1').repair.worker, failed.repair.worker);
  assert.equal((await api('POST', `/tasks/${task.id}/move`, { status: 'done' })).status, 409);
  fs.writeFileSync(path.join(failed.cwd, 'adapted'), 'release fix');
  const report = () => api('POST', '/agent/worker_done', {
    status: 'done', summary: 'release-only adaptation', repairId: failed.repair.id, repairScope: 'target',
  }, failed.repair.worker);
  const repair = await report();
  assert.equal(repair.status, 200, JSON.stringify(repair.body));
  assert.equal((await report()).body.duplicate, true);
  const delivered = await waitFor(async () => {
    const updated = await current();
    return updated.agentState === 'done' && updated;
  });
  assert.deepEqual(delivered.ports.map((row) => row.check?.state), ['passed', 'passed', 'passed']);
  assert.equal((await state()).sessions.filter((entry) => entry.taskId === task.id).length, 2);
  assert.equal(delivered.ports.find((item) => item.target === 'release/2.1').cwd, failed.cwd);
  assert.equal(gitIn(session.cwd, 'rev-parse', 'HEAD'), sourceHead);
  assert.equal(fs.existsSync(path.join(session.cwd, 'adapted')), false);
  assert.deepEqual(delivered.ports.find((item) => item.target === 'release/2.2').check, independent.check);
  assert.equal(gitIn(origin, 'branch', '--list', 'feature/*'), '');
  assert.ok(delivered.ports.every((row) => !row.pull));
  assert.equal((await api('POST', `/tasks/${task.id}/move`, { status: 'done' })).status, 200);
});

test('ordinary completion checks exact worktrees, resolves a conflict, publishes confirmed targets and reuses PRs after restart', { timeout: 300000 }, async (t) => {
  const dir = tmpDir();
  const repo = makeRepo(path.join(dir, 'work'));
  const origin = path.join(dir, 'PROJ', 'delivery.git');
  const pulls = path.join(dir, 'pulls.json');
  const toolLog = path.join(dir, 'sourcecontrol.jsonl');
  const hideHead = path.join(dir, 'hide-head');
  const fixtures = path.join(dir, 'fixtures');
  fs.mkdirSync(fixtures);
  fs.writeFileSync(path.join(fixtures, 'sourcecontrol.git_create_pull_request.json'), JSON.stringify({
    index: 700, state: 'open', html_url: 'https://code.local/PROJ/delivery/pulls/700',
  }));
  fs.writeFileSync(path.join(fixtures, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({ pulls: [] }));
  const put = (cwd, file, text = file) => fs.writeFileSync(path.join(cwd, file), text);
  const localCommit = (cwd, message) => {
    gitIn(cwd, 'add', '-A');
    gitIn(cwd, 'commit', '-qm', message);
  };
  gitIn(repo, 'switch', '-qc', 'release/1.1');
  put(repo, 'blocked');
  localCommit(repo, 'release requires fix');
  gitIn(repo, 'switch', 'develop');
  gitIn(repo, 'switch', '-qc', 'release/1.2');
  put(repo, 'README.md', 'release text\n');
  put(repo, 'target-adapter-required');
  localCommit(repo, 'release text');
  gitIn(repo, 'switch', 'develop');
  fs.mkdirSync(path.dirname(origin));
  gitIn(repo, 'clone', '-q', '--bare', repo, origin);
  gitIn(repo, 'remote', 'add', 'origin', origin);
  const overrides = {
    defaultAgent: 'mock', git: { via: 'harness', defaultBase: 'develop' },
    integrations: { tasks: { enabled: false }, pr: { enabled: true } },
    history: { adopt: false }, mcpServersFrom: null, agents: { mock: { modelsDiscovery: null } },
    mcpServers: { sourcecontrol: { transport: 'stdio', command: process.execPath,
      env: { MOCK_MCP_LOG: toolLog },
      args: [path.join(CODE_ROOT, 'scripts', 'mock-mcp.js'), '--fixtures', fixtures, '--server', 'sourcecontrol',
        '--state', pulls, '--git-dir', origin, '--hide-head-file', hideHead] } },
  };
  const h = await startTestServer(overrides);
  let srv = h.srv;
  t.after(async () => { await srv.close(); await h.close(); rmrf(dir); });
  const api = localApi(() => srv);
  const ok = async (...args) => {
    const result = await api(...args);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const ws = await ok('POST', '/workspaces', { path: repo });
  await ok('PUT', '/settings', { checks: { byWorkspace: { [ws.id]:
    'node -e "const f=require(\'node:fs\'); process.exit(Number((f.existsSync(\'blocked\') && !f.existsSync(\'fixed\')) || (f.existsSync(\'target-adapter-required\') && !f.existsSync(\'target-adapted\'))))"' } } });
  const { task, session } = await ok('POST', '/handoff', {
    input: 'Исправь в develop, перенеси в release/1.1 и release/1.2, создай отдельный PR для каждой цели', workspaceId: ws.id,
  });
  assert.deepEqual(task.targets, ['develop', 'release/1.1', 'release/1.2']);
  assert.deepEqual(task.publishTargets, task.targets);
  const state = () => ok('GET', '/state');
  const taskState = async () => (await state()).tasks.find((row) => row.id === task.id);
  const waitForTargets = (what, probe) => waitFor(probe, { what, interval: 200, timeout: 60000 }).catch(async (error) => {
    const current = await taskState();
    const rows = current.ports.map(({ target, sourceHead, status, check, pull, reason }) =>
      ({ target, sourceHead, status, check: check?.state, pull: pull?.state, reason }));
    throw new Error(what + ': ' + JSON.stringify({ agent: current.agentState, rows }), { cause: error });
  });
  const latest = (row, target) => row.ports.findLast((entry) => entry.target === target);
  const idle = (id) => waitFor(async () => {
    const s = (await state()).sessions.find((entry) => entry.id === id);
    return s && s.status !== 'running' && !s.pid && !s.turnClosing;
  });
  const commit = (title) => ok('POST', '/git/commit', { cwd: session.cwd, via: 'harness', message: title });
  const report = (id) => ok('POST', '/agent/worker_done', { status: 'done', summary: 'fixture implementation' }, id);
  const done = () => api('POST', `/tasks/${task.id}/move`, { status: 'done' });
  const prs = () => fs.existsSync(pulls) ? JSON.parse(fs.readFileSync(pulls)).pulls : [];
  const mutations = () => fs.readFileSync(toolLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line).tool)
    .filter((name) => /git_(create|merge|decline)_pull_request/.test(name));
  await idle(session.id);
  const original = gitIn(session.cwd, 'rev-parse', 'HEAD');
  put(session.cwd, 'README.md', 'source text\n');
  const notes = 'independent staged notes\n';
  put(session.cwd, 'notes.txt', notes);
  gitIn(session.cwd, 'add', '--', 'notes.txt');
  assert.deepEqual(gitIn(session.cwd, 'diff', '--name-only', 'HEAD').split('\n').sort(), ['README.md', 'notes.txt']);
  await report(session.id);
  await waitFor(async () => (await taskState()).agentState === 'failed' || gitIn(session.cwd, 'rev-parse', 'HEAD') !== original,
    { what: 'the completion decision for a mixed index' });
  assert.equal(gitIn(session.cwd, 'rev-parse', 'HEAD'), original, 'unscoped staged content blocks the automatic commit');
  assert.equal(gitIn(session.cwd, 'diff', '--cached', '--name-only'), 'notes.txt');
  assert.equal(gitIn(session.cwd, 'show', ':notes.txt'), notes.trim());
  assert.equal(fs.readFileSync(path.join(session.cwd, 'notes.txt'), 'utf8'), notes);
  assert.equal(fs.readFileSync(path.join(session.cwd, 'README.md'), 'utf8'), 'source text\n');
  assert.deepEqual((await taskState()).ports, []);
  const messages = await ok('GET', `/sessions/${session.id}/messages`);
  assert.ok(messages.some((message) => message.kind === 'system' && message.text.includes('Нет точного допуска к файлам: notes.txt')));

  gitIn(session.cwd, 'stash', 'push', '--staged', '-m', 'Keep independent staged notes', '--', 'notes.txt');
  assert.equal(gitIn(session.cwd, 'show', 'stash@{0}:notes.txt'), notes.trim());
  fs.mkdirSync(path.join(session.cwd, '.superpowers'));
  put(session.cwd, '.superpowers/note', 'foreign staged service note');
  gitIn(session.cwd, 'add', '-f', '.superpowers/note');
  await report(session.id);
  const conflict = await waitFor(async () => {
    const current = await taskState();
    const pick = latest(current, 'release/1.2');
    return latest(current, 'release/1.1')?.check?.state === 'failed' && pick?.sessionId && pick;
  }, { what: 'one conflict helper and one failed target check', timeout: 30000 });
  assert.notEqual(gitIn(session.cwd, 'rev-parse', 'HEAD'), original, 'ordinary completion stores the checked change as a commit');
  assert.equal(gitIn(session.cwd, 'diff', '--name-only', 'HEAD^', 'HEAD'), 'README.md');
  assert.equal(gitIn(session.cwd, 'diff', '--cached', '--name-only'), '.superpowers/note');
  const clean = latest(await taskState(), 'release/1.1');
  assert.equal(fs.readFileSync(path.join(clean.cwd, 'README.md'), 'utf8'), 'source text\n');
  assert.equal(fs.existsSync(path.join(clean.cwd, 'notes.txt')), false);
  await idle(conflict.sessionId);
  const conflictTurn = (await state()).sessions.find((entry) => entry.id === conflict.sessionId).turnCount;
  put(conflict.cwd, 'README.md', 'release and source text\n');
  gitIn(conflict.cwd, 'add', 'README.md');
  await report(conflict.sessionId);
  const adaptation = await waitFor(async () => {
    const row = latest(await taskState(), 'release/1.2');
    return row?.repair?.worker && row.repair;
  });
  assert.equal(adaptation.worker, conflict.sessionId);
  await waitFor(async () => (await state()).sessions.find((entry) => entry.id === adaptation.worker).turnCount > conflictTurn);
  await idle(adaptation.worker);
  put(conflict.cwd, 'target-adapted');
  await ok('POST', '/agent/worker_done', { status: 'done', summary: 'адаптация только релиза',
    repairId: adaptation.id, repairScope: 'target' }, adaptation.worker);
  await waitFor(async () => latest(await taskState(), 'release/1.2')?.check?.state === 'passed', { what: 'conflict target checked' });
  assert.equal(fs.existsSync(path.join(conflict.cwd, 'notes.txt')), false);
  const repair = await waitFor(async () => {
    const current = latest(await taskState(), 'release/1.1');
    return current?.repair?.worker && current.repair;
  });
  await idle(repair.worker);
  assert.equal((await state()).sessions.filter((entry) => entry.taskId === task.id && entry.id !== session.id).length, 2);
  assert.equal((await done()).status, 409);
  assert.equal(prs().length, 0);

  const common = await ok('POST', '/agent/worker_done', { status: 'failed', summary: 'общий дефект реализации',
    repairId: repair.id, repairScope: 'source' }, repair.worker);
  assert.equal(common.state, 'source');
  assert.equal(latest(await taskState(), 'release/1.2').check.state, 'stale');
  await idle(session.id);
  put(session.cwd, 'fixed');
  const late = await commit('fix the missing release file');
  assert.equal(latest(await taskState(), 'develop').check.state, 'stale');
  put(dir, 'hide-head');
  await report(session.id);
  await waitForTargets('three acknowledged but unverified SourceControl PRs', async () => prs().length === 3 &&
    (await taskState()).ports.filter((row) => row.sourceHead === late.hash && row.pull?.state === 'unknown').length === 3);
  assert.equal((await done()).status, 409);
  assert.equal(latest(await taskState(), 'release/1.2').branch, conflict.branch);

  await srv.close();
  srv = await startServer({ dataDir: h.dataDir, configFile: h.configFile, port: 0, configOverrides: overrides });
  assert.equal((await done()).status, 409);
  assert.equal(prs().length, 3);
  assert.deepEqual(mutations(), Array(3).fill('git_create_pull_request'));
  fs.unlinkSync(hideHead);
  await ok('POST', `/tasks/${task.id}/target-checks`, {});
  const accepted = await waitForTargets('positive PR reconciliation after restart', async () => {
    const current = await taskState();
    return current.agentState === 'done' && current;
  });
  assert.equal(prs().length, 3);
  assert.deepEqual(mutations(), Array(3).fill('git_create_pull_request'));
  for (const target of task.targets) {
    const row = latest(accepted, target);
    assert.equal(row.pull.head, row.head);
    assert.equal(row.pull.base, target);
    assert.equal(row.check.head, row.head);
    assert.equal(gitIn(row.cwd, 'rev-parse', 'HEAD'), row.head);
  }
  const primary = latest(accepted, task.targets[0]);
  const pushKey = ['checked-target-push', gitIn(primary.cwd, 'remote', 'get-url', 'origin'), primary.branch];
  const branchRef = 'refs/heads/' + primary.branch;
  gitIn(origin, 'update-ref', branchRef, gitIn(origin, 'rev-parse', 'refs/heads/' + primary.target));
  await assert.rejects(runMutation(srv.config, pushKey, async () => { throw new Error('transport disconnected'); }), /transport disconnected/);
  assert.equal((await api('POST', `/tasks/${task.id}/target-pr-status`, { cwd: primary.cwd, base: primary.target })).status, 409);
  assert.ok(mutationReceipt(srv.config, pushKey));
  gitIn(origin, 'update-ref', branchRef, primary.head);
  await ok('POST', `/tasks/${task.id}/target-pr-status`, { cwd: primary.cwd, base: primary.target });
  assert.equal(mutationReceipt(srv.config, pushKey), null);
  assert.deepEqual(mutations(), Array(3).fill('git_create_pull_request'));
  assert.equal((await done()).status, 200);

  put(session.cwd, 'follow-up');
  const followUp = await commit('follow-up after PRs were confirmed');
  assert.equal((await done()).status, 409);
  await report(session.id);
  const updated = await waitForTargets('the same PRs with the newly checked revision', async () => {
    const current = await taskState();
    return current.agentState === 'done' && latest(current, 'develop')?.head === followUp.hash && current;
  });
  for (const target of task.targets) {
    const row = latest(updated, target);
    assert.equal(row.pull.index, latest(accepted, target).pull.index);
    assert.equal(row.pull.head, row.head);
    assert.equal(gitIn(origin, 'rev-parse', 'refs/heads/' + row.branch), row.head);
  }
  assert.deepEqual(mutations(), Array(3).fill('git_create_pull_request'));
  assert.equal((await done()).status, 200);
  const paused = await ok('POST', '/handoff', { input: 'Пока без PR', taskId: task.id, workspaceId: ws.id });
  assert.deepEqual(paused.task.publishTargets, []);
  await waitForTargets('publication revocation applied to the accepted revision', async () => (await taskState()).agentState === 'done');
  put(session.cwd, 'update-existing-only');
  const updateOnlyCommit = await commit('a revision prepared without publication');
  assert.equal((await done()).status, 409);
  const previousTurn = (await state()).sessions.find((entry) => entry.id === session.id).turnCount;
  await ok('POST', `/sessions/${session.id}/messages`, { text: 'Проверь новую локальную правку перед доставкой' });
  await waitFor(async () => (await state()).sessions.find((entry) => entry.id === session.id).turnCount > previousTurn);
  await idle(session.id);
  await report(session.id);
  const prepared = await waitForTargets('local proof ready before updating an existing PR', async () => {
    const current = await taskState();
    return current.agentState === 'done' && latest(current, 'release/1.1')?.sourceHead === updateOnlyCommit.hash && current;
  });
  const local = latest(prepared, 'release/1.1');
  assert.notEqual(gitIn(origin, 'rev-parse', 'refs/heads/' + local.branch), local.head);
  const sessionCount = (await state()).sessions.length;
  const existingOnly = await ok('POST', '/handoff', { input: 'Обнови существующий PR в release/1.1', taskId: task.id, workspaceId: ws.id });
  assert.equal(existingOnly.delivery, 'existing_updated');
  assert.equal(existingOnly.session.id, session.id);
  assert.equal((await state()).sessions.length, sessionCount);
  assert.equal(gitIn(origin, 'rev-parse', 'refs/heads/' + local.branch), local.head);
  assert.equal(latest(await taskState(), 'release/1.1').pull.index, latest(updated, 'release/1.1').pull.index);
  assert.equal(gitIn(origin, 'rev-parse', 'refs/heads/' + latest(prepared, 'develop').branch), latest(updated, 'develop').head);
  assert.deepEqual(mutations(), Array(3).fill('git_create_pull_request'));

  const providerState = JSON.parse(fs.readFileSync(pulls, 'utf8'));
  providerState.pulls = providerState.pulls.filter((pull) => pull.index !== latest(updated, 'release/1.1').pull.index);
  put(dir, 'pulls.json', JSON.stringify(providerState));
  const missing = await ok('POST', '/handoff', { input: 'Обнови существующий PR в release/1.1', taskId: task.id, workspaceId: ws.id });
  assert.equal(missing.delivery, 'awaiting_evidence');
  assert.deepEqual(mutations(), Array(3).fill('git_create_pull_request'));
});
