import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CODE_ROOT } from '../server/config.js';
import { managedDelivery } from '../server/tasks.js';
import { startServer } from '../server/index.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('multi-target tasks and explicit PR requests use the delivery gate', () => {
  assert.equal(managedDelivery({ targets: ['main', 'release/1'] }), true);
  assert.equal(managedDelivery({ targets: ['main'], publishTargets: ['main'] }), true);
  assert.equal(managedDelivery({ targets: ['main'] }), false);
});

test('clean transfer waits for a configured project check and leaves origin untouched without publication intent', async (t) => {
  const dir = tmpDir();
  const repo = makeRepo(path.join(dir, 'work'));
  const origin = path.join(dir, 'PROJ', 'untouched.git');
  gitIn(repo, 'branch', 'release/2.1');
  fs.mkdirSync(path.dirname(origin));
  gitIn(repo, 'clone', '-q', '--bare', repo, origin);
  gitIn(repo, 'remote', 'add', 'origin', origin);
  const h = await startTestServer({ git: { defaultBase: 'develop' } });
  t.after(async () => { await h.close(); rmrf(dir); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: repo });
  const { body: { task, session } } = await h.api('POST', '/api/handoff', {
    input: 'Исправь в develop и перенеси в release/2.1', workspaceId: ws.id,
  });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const current = async () => (await state()).tasks.find((row) => row.id === task.id);
  await waitFor(async () => {
    const worker = (await state()).sessions.find((entry) => entry.id === session.id);
    return worker.status !== 'running' && !worker.pid && !worker.turnClosing;
  });
  fs.writeFileSync(path.join(session.cwd, 'change'), 'ready');
  assert.equal((await h.api('POST', '/api/git/commit', { cwd: session.cwd, via: 'harness', message: 'source' })).status, 200);
  assert.equal((await h.api('POST', '/api/agent/worker_done', { status: 'done', summary: 'ready' }, { 'x-harness-session': session.id })).status, 200);
  await waitFor(async () => (await current()).ports.find((row) => row.primary)?.check?.state === 'awaiting');
  assert.equal((await h.api('POST', `/api/tasks/${task.id}/move`, { status: 'done' })).status, 409);

  assert.equal((await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [ws.id]: 'node -e "0"' } } })).status, 200);
  assert.equal((await h.api('POST', `/api/tasks/${task.id}/target-checks`, {})).status, 200);
  const delivered = await waitFor(async () => {
    const updated = await current();
    return updated.agentState === 'done' && updated;
  });
  assert.deepEqual(delivered.ports.map((row) => row.check?.state), ['passed', 'passed']);
  assert.equal((await state()).sessions.filter((entry) => entry.taskId === task.id).length, 1);
  assert.equal(gitIn(origin, 'branch', '--list', 'feature/*'), '');
  assert.ok(delivered.ports.every((row) => !row.pull));
  assert.equal((await h.api('POST', `/api/tasks/${task.id}/move`, { status: 'done' })).status, 200);
});

test('ordinary completion checks exact worktrees, resolves a conflict, publishes confirmed targets and reuses PRs after restart', async (t) => {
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
  const api = async (method, endpoint, body, sessionId) => {
    const response = await fetch(srv.url + '/api' + endpoint, { method,
      headers: { 'x-harness-token': srv.token, 'content-type': 'application/json', ...(sessionId ? { 'x-harness-session': sessionId } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000) });
    const result = await response.json();
    return { status: response.status, body: result };
  };
  const ok = async (...args) => {
    const result = await api(...args);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  const ws = await ok('POST', '/workspaces', { path: repo });
  await ok('PUT', '/settings', { checks: { byWorkspace: { [ws.id]:
    'node -e "const f=require(\'node:fs\'); process.exit(Number(f.existsSync(\'blocked\') && !f.existsSync(\'fixed\')))"' } } });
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
  put(conflict.cwd, 'README.md', 'release and source text\n');
  gitIn(conflict.cwd, 'add', 'README.md');
  await report(conflict.sessionId);
  await waitFor(async () => latest(await taskState(), 'release/1.2')?.check?.state === 'passed', { what: 'conflict target checked' });
  assert.equal(fs.existsSync(path.join(conflict.cwd, 'notes.txt')), false);
  assert.equal((await state()).sessions.filter((entry) => entry.taskId === task.id && entry.id !== session.id).length, 1);
  assert.equal((await done()).status, 409);
  assert.equal(prs().length, 0);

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
});
