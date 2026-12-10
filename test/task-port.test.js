import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../server/index.js';
import { portTarget } from '../server/git.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir } from './helpers.js';

test('ports a reviewed list exactly, reuses its branch and appends a verified fix', async (t) => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(root); });
  const workspace = (await h.api('POST', '/api/workspaces', { path: repo })).body;
  const task = (await h.api('POST', '/api/tasks', { title: 'Port', workspaceId: workspace.id,
    targets: ['develop', 'release/1.54.0', 'release/1.54.1'] })).body;
  const anchor = gitIn(repo, 'rev-parse', 'HEAD');
  const commit = (cwd, name) => {
    fs.writeFileSync(path.join(cwd, name), name);
    gitIn(cwd, 'add', '--', name);
    gitIn(cwd, 'commit', '-qm', name);
    return gitIn(cwd, 'rev-parse', 'HEAD');
  };
  gitIn(repo, 'switch', '-qc', 'release/1.54.0');
  commit(repo, 'release-only');
  gitIn(repo, 'branch', 'release/1.54.1');
  gitIn(repo, 'switch', '-q', 'develop');
  const worker = (await h.api('POST', `/api/tasks/${task.id}/start`, { agent: 'mock' })).body;
  await h.api('POST', `/api/sessions/${worker.id}/stop`);
  commit(repo, 'develop-only');
  const a = commit(worker.cwd, 'A');
  const foreign = commit(worker.cwd, 'foreign');
  const b = commit(worker.cwd, 'B');
  const port = (target, source) => h.api('POST', `/api/tasks/${task.id}/port`, { target, source });
  const unverified = await port('release/1.54.0');
  assert.equal(unverified.status, 409);
  assert.match(unverified.body.error, new RegExp(a));
  assert.equal((await port('release/1.54.0', { anchor, head: b, commits: [b, a] })).status, 409);
  const [first, duplicate, other] = await Promise.all([
    port('release/1.54.0', { anchor, head: b, commits: [a, b] }),
    port('release/1.54.0', { anchor, head: b, commits: [a, b] }),
    port('release/1.54.1', { anchor, head: b, commits: [a, b] }),
  ]);
  for (const result of [first, duplicate, other]) assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(first.body.branch, duplicate.body.branch);
  assert.equal(first.body.head, duplicate.body.head);
  assert.notEqual(first.body.branch, other.body.branch);
  assert.deepEqual(first.body.mapping.map((entry) => entry.source), [a, b]);
  assert.equal(gitIn(first.body.cwd, 'log', '--format=%s', 'release/1.54.0..HEAD'), 'B\nA');
  assert.equal(fs.existsSync(path.join(first.body.cwd, 'foreign')), false, foreign);
  assert.equal(fs.existsSync(path.join(first.body.cwd, 'develop-only')), false);
  assert.equal(fs.existsSync(path.join(first.body.cwd, 'release-only')), true);
  fs.writeFileSync(path.join(worker.cwd, 'C'), 'C');
  const recorded = await h.api('POST', '/api/git/commit', { cwd: worker.cwd, message: 'C', via: 'harness' });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  const fix = await port('release/1.54.0');
  assert.equal(fix.status, 200, JSON.stringify(fix.body));
  assert.equal(fix.body.branch, first.body.branch);
  assert.deepEqual(fix.body.mapping.map((entry) => entry.source), [a, b, recorded.body.hash]);
  assert.equal(gitIn(fix.body.cwd, 'log', '--format=%s', 'release/1.54.0..HEAD'), 'C\nB\nA');
  gitIn(worker.cwd, 'switch', '-q', '--detach', anchor);
  gitIn(worker.cwd, 'update-ref', `refs/heads/${worker.branch}`, anchor, recorded.body.hash);
  const rewritten = await port('release/1.54.0');
  assert.equal(rewritten.status, 409);
  assert.match(rewritten.body.error, new RegExp(recorded.body.hash));
  const stale = (await h.api('GET', '/api/state')).body.tasks.find((entry) => entry.id === task.id)
    .ports.find((entry) => entry.fingerprint === fix.body.fingerprint);
  assert.equal(stale.sourceStale, true);
  assert.equal(stale.head, fix.body.head);
  const recovery = `${worker.branch}-recovery`;
  gitIn(worker.cwd, 'switch', '-qc', recovery, recorded.body.hash);
  const d = commit(worker.cwd, 'D');
  const recoveredSource = await port('release/1.54.0', { branch: recovery, anchor, head: d, commits: [a, b, recorded.body.hash, d] });
  assert.equal(recoveredSource.status, 200, JSON.stringify(recoveredSource.body));
  assert.equal(recoveredSource.body.branch, fix.body.branch);
  assert.equal(gitIn(fix.body.cwd, 'log', '--format=%s', 'release/1.54.0..HEAD'), 'D\nC\nB\nA');
  assert.equal(gitIn(repo, 'rev-parse', worker.branch), anchor);
  gitIn(repo, 'switch', '-q', 'release/1.54.0');
  commit(repo, 'release-moved');
  const drift = await port('release/1.54.0');
  assert.equal(drift.status, 409);
  assert.match(drift.body.error, /Цель release\/1\.54\.0 сместилась/);
  assert.equal(gitIn(fix.body.cwd, 'rev-parse', 'HEAD'), recoveredSource.body.head);
  const foreignTarget = commit(other.body.cwd, 'foreign-target-commit');
  const changed = await port('release/1.54.1');
  assert.equal(changed.status, 409);
  assert.match(changed.body.error, /Изменён предыдущий результат переноса/);
  assert.equal(gitIn(other.body.cwd, 'rev-parse', 'HEAD'), foreignTarget);
});

test('refreshes an origin target from a local bare remote and rejects a divergent checkout', async (t) => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const repo = makeRepo(path.join(root, 'repo'));
  const origin = path.join(root, 'origin.git');
  gitIn(root, 'init', '-q', '--bare', origin);
  gitIn(repo, 'remote', 'add', 'origin', origin);
  gitIn(repo, 'branch', 'release/one');
  gitIn(repo, 'push', '-q', 'origin', 'release/one');
  gitIn(repo, 'commit', '-qm', 'next origin commit', '--allow-empty');
  gitIn(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/release/one');
  gitIn(repo, 'update-ref', '-d', 'refs/remotes/origin/release/one');
  assert.deepEqual(await portTarget(repo, 'release/one', 5), {
    ref: 'refs/remotes/origin/release/one', head: gitIn(repo, 'rev-parse', 'HEAD'),
  });
  gitIn(repo, 'switch', '-q', 'release/one');
  gitIn(repo, 'commit', '-qm', 'divergent local commit', '--allow-empty');
  await assert.rejects(portTarget(repo, 'release/one', 5), /коммиты вне origin/);
});

test('audits a partial legacy worktree and recovers a pick recorded before a restart', async (t) => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer();
  let server = h.srv;
  t.after(async () => { await server.close(); await h.close(); rmrf(root); });
  const api = async (method, endpoint, body) => {
    const response = await fetch(server.url + endpoint, { method,
      headers: { 'x-harness-token': server.token, 'content-type': 'application/json' },
      body: body == null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60000) });
    return { status: response.status, body: await response.json() };
  };
  const workspace = (await api('POST', '/api/workspaces', { path: repo })).body;
  const task = (await api('POST', '/api/tasks', { title: 'Resume', workspaceId: workspace.id, targets: ['develop', 'release/one'] })).body;
  gitIn(repo, 'branch', 'release/one');
  const worker = (await api('POST', `/api/tasks/${task.id}/start`, { agent: 'mock' })).body;
  await api('POST', `/api/sessions/${worker.id}/stop`);
  const commits = [];
  for (const name of ['A', 'B']) {
    fs.writeFileSync(path.join(worker.cwd, name), name);
    const committed = await api('POST', '/api/git/commit', { cwd: worker.cwd, message: name });
    assert.equal(committed.status, 200, JSON.stringify(committed.body));
    commits.push(committed.body.hash);
  }
  const branch = `feature/${task.id}-release-one`;
  const cwd = path.join(root, 'legacy');
  gitIn(repo, 'worktree', 'add', '-q', '-b', branch, cwd, 'release/one');
  gitIn(cwd, 'cherry-pick', '-x', commits[0]);
  const first = gitIn(cwd, 'rev-parse', 'HEAD');
  const restart = async (transform, autoResume = false) => {
    await server.close();
    const file = path.join(h.dataDir, 'db.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    transform(data.tasks.find((entry) => entry.id === task.id));
    fs.writeFileSync(file, JSON.stringify(data));
    server = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile,
      configOverrides: { defaultAgent: 'mock', recovery: { autoResume }, git: { via: 'harness' }, mcpServersFrom: null,
        integrations: { tasks: { enabled: false } }, agents: { mock: { modelsDiscovery: null } }, history: { adopt: false } } });
  };
  await restart((entry) => {
    entry.ports = [{ target: 'release/one', branch, cwd, status: 'failed', sessionId: null }];
  });
  const transfer = () => api('POST', `/api/tasks/${task.id}/port`, { target: 'release/one' });
  const completed = await transfer();
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  assert.equal(completed.body.cwd, cwd);
  assert.deepEqual(completed.body.mapping, [{ source: commits[0], picked: first }, { source: commits[1], picked: completed.body.head }]);
  const tree = gitIn(cwd, 'rev-parse', 'HEAD^{tree}');
  await restart((entry) => {
    const row = entry.ports.find((item) => item.fingerprint);
    row.head = first;
    row.mapping.pop();
    row.status = 'applying';
    row.pending = { source: commits[1], expectedTree: 'a'.repeat(40) };
  }, true);
  const held = (await api('GET', '/api/state')).body.tasks.find((item) => item.id === task.id).ports.find((item) => item.fingerprint);
  assert.equal(held.mapping.length, 1);
  assert.equal(gitIn(cwd, 'rev-parse', 'HEAD'), completed.body.head);
  await restart((entry) => {
    entry.ports.find((item) => item.fingerprint).pending.expectedTree = tree;
  }, true);
  const state = (await api('GET', '/api/state')).body;
  const automatic = state.tasks.find((item) => item.id === task.id).ports.find((item) => item.fingerprint);
  assert.equal(automatic.status, 'clean');
  assert.deepEqual(automatic.mapping, completed.body.mapping);
  const recovered = await transfer();
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assert.equal(recovered.body.head, completed.body.head);
  assert.deepEqual(recovered.body.mapping, completed.body.mapping);
  assert.equal(gitIn(cwd, 'log', '--format=%s', 'release/one..HEAD'), 'B\nA');
});
