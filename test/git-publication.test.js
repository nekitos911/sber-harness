import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { createCommitScope } from '../server/commit-scope.js';
import { beginPublicationCheck } from '../server/project-settings.js';
import { candidateEvidence } from '../server/orchestration-evidence.js';

test('inspection returns revision and state only, without writing or authorizing publication', async t => {
  const root = tmpDir('inspect-check-');
  t.after(() => rmrf(root));
  const cwd = makeRepo(path.join(root, 'work'));
  const db = { workspaces: [{ id: 'w', path: cwd, isGit: true }], tasks: [], sessions: [] };
  let writes = 0;
  const store = { db, commitDb() { writes++; } };
  const config = { git: { excludeFromCommit: [] }, checks: { byWorkspace: { w: 'node check.cjs' } } };
  const scope = createCommitScope({ store, config });
  const delivery = { managedWorktree: async () => null };
  const status = async state => {
    const snapshot = structuredClone(db), before = writes;
    const result = await scope.publicationStatus(cwd, delivery);
    assert.equal(result.state, state, JSON.stringify(result));
    assert.equal(result.head, gitIn(cwd, 'rev-parse', 'HEAD'));
    assert.equal(result.branch, 'develop');
    assert.ok(Object.keys(result).every(k => ['head', 'branch', 'state', 'reason'].includes(k)));
    assert.deepEqual(db, snapshot);
    assert.equal(writes, before);
  };
  await status('unconfigured');
  db.sessions.push({ id: 'owner', taskId: 't', cwd });
  db.tasks.push({ id: 't', status: 'in_progress', assigneeSessionId: 'owner', branch: 'develop' });
  await status('required');
  const finish = beginPublicationCheck(store, cwd, 'node check.cjs', true);
  await status('blocked');
  finish({ state: 'cancelled', timedOut: true, ok: false });
  await status('blocked');
  beginPublicationCheck(store, cwd, 'node check.cjs', true)({ ...await candidateEvidence(cwd), ok: true, state: 'passed', code: 0 });
  await status('ready');
  beginPublicationCheck(store, cwd, 'optional', false)({ state: 'failed', ok: false, code: 1 });
  await status('confirmation_required');
  fs.appendFileSync(path.join(cwd, 'README.md'), 'new changes');
  await status('blocked');
  db.tasks[0].log = [{ type: 'rework', at: 123 }];
  await status('required');
});

async function setup(t, required = true, mockGit = false) {
  const root = tmpDir('publication-');
  if (mockGit) {
    const temp = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map(key => [key, process.env[key]]));
    for (const key of Object.keys(temp)) process.env[key] = root;
    t.after(() => {
      for (const [key, value] of Object.entries(temp)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
  }
  const cwd = makeRepo(path.join(root, 'work'));
  const origin = path.join(root, 'origin.git');
  fs.mkdirSync(origin);
  gitIn(origin, 'init', '--bare', '-q');
  gitIn(cwd, 'remote', 'add', 'origin', origin.replaceAll('\\', '/'));
  const h = await startTestServer({
    checks: { byWorkspace: {}, timeoutMin: 0.02 },
    agents: { gigacode: { enabled: false, history: { dirs: [] } }, mock: { history: { dirs: [] }, ...(mockGit && { env: { MOCK_GIT_TEST_ROOT: root } }) } },
    integrations: { pr: { enabled: false } },
  });
  t.after(async () => { await h.close(); rmrf(root); });
  const post = (url, body) => h.api('POST', '/api/' + url, body);
  const ws = (await post('workspaces', { path: cwd })).body;
  const command = 'node ../check.cjs';
  const configure = command => { h.srv.config.checks.byWorkspace[ws.id] = command; };
  if (required) configure(command);
  const script = text => fs.writeFileSync(path.join(root, 'check.cjs'), text);
  const run = (text, override = command) => {
    script(text);
    return post('checks/run', { workspaceId: ws.id, command: override });
  };
  const git = (...args) => gitIn(cwd, ...args);
  const push = (body = {}) => post('git/push', { cwd, via: 'harness', ...body });
  const commit = (body = {}) => post('git/commit', { cwd, message: 'verified', via: 'harness', push: true, ...body });
  const remote = (branch = 'develop') => gitIn(origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/' + branch);
  return { h, post, cwd, ws, command, configure, run, git, push, commit, remote, root };
}

test('timeout stops both push paths and commit+push, fresh success allows the exact HEAD with hooks', async t => {
  const { h, cwd, git, run, push, commit, remote, post } = await setup(t);
  const head = git('rev-parse', 'HEAD');
  const timed = await run('setTimeout(() => {}, 20000)');
  assert.equal(timed.body.timedOut, true);
  assert.equal(timed.body.ok, false);
  h.srv.config.integrations.pr.enabled = true;
  for (const via of ['harness', 'agent']) {
    const blocked = await push({ via, skipTests: true });
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /таймаут/);
    const pr = await post('git/pr', { cwd, via, title: 'PR', base: 'main', skipTests: true });
    assert.equal(pr.status, 409);
    assert.match(pr.body.error, /таймаут/);
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'a');
    assert.equal((await commit({ via, paths: ['a.txt'], skipTests: true })).status, 409);
  }
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal((await h.api('GET', '/api/state')).body.sessions.length, 0);
  h.srv.config.integrations.pr.enabled = false;
  assert.equal(remote(), '');
  assert.equal((await run('', 'node -e "0"')).body.ok, true);
  assert.equal((await push()).status, 409, 'an unrelated successful command cannot clear the timeout');
  fs.unlinkSync(path.join(cwd, 'a.txt'));
  assert.equal((await run('')).body.ok, true);
  const direct = await push({ via: 'agent' });
  assert.equal(direct.status, 409);
  assert.equal(direct.body.direct, true);
  assert.equal(remote(), '');
  const hook = path.join(cwd, '.git', 'hooks', 'pre-push');
  fs.writeFileSync(hook, '#!/bin/sh\necho ran > .git/hook-ran\n', { mode: 0o755 });
  const pushed = await push({ publicationApproval: direct.body.publicationApproval });
  assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
  assert.equal(remote(), head);
  assert.equal(fs.readFileSync(path.join(cwd, '.git', 'hook-ran'), 'utf8').trim(), 'ran');
  assert.equal((await push({ publicationApproval: direct.body.publicationApproval })).status, 409);
});

test('same command and same HEAD are insufficient after edits, command or revision changes', async t => {
  const { cwd, command, configure, run, git, push, remote, commit } = await setup(t);
  const file = path.join(cwd, 'README.md');
  fs.appendFileSync(file, 'checked\n');
  assert.equal((await run('')).body.ok, true);
  fs.appendFileSync(file, 'changed\n');
  assert.equal((await commit()).status, 409);
  assert.equal((await run('')).body.ok, true);
  configure('node different.cjs');
  assert.equal((await commit()).status, 409);
  configure(command);
  const result = await commit();
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(remote(), result.body.hash);
  assert.equal((await run('')).body.ok, true);
  git('commit', '--allow-empty', '-qm', 'next revision');
  assert.equal((await push()).status, 409);
  assert.equal(remote(), result.body.hash);
});

test('failed voluntary run requires a single confirmation for the same operation and snapshot only', async t => {
  const { run, cwd, push, commit, remote, git } = await setup(t, false);
  assert.equal((await run('process.exit(3)')).body.ok, false);
  const ask = async () => {
    const r = await push({ skipTests: true });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'CONFIRM_PUBLICATION');
    assert.equal(r.body.execution, 'not_executed');
    return { skipTests: true, publicationApproval: r.body.publicationApproval };
  };
  const first = await ask();
  assert.equal((await run('', 'node -e "0"')).body.ok, true);
  assert.equal((await push()).status, 409, 'a different optional command does not erase the failure');
  fs.appendFileSync(path.join(cwd, 'README.md'), 'new');
  assert.equal((await push(first)).status, 409);
  const next = await ask();
  assert.equal((await commit(next)).status, 409, 'push authorization cannot create a commit');
  assert.equal(remote(), '');
  const ticket = await ask();
  const results = await Promise.all([push(ticket), push(ticket)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(remote(), git('rev-parse', 'HEAD'));
  assert.equal((await push(ticket)).status, 409);
  assert.equal((await push()).status, 409, 'the failure did not become a pass');
  assert.equal((await run('')).body.ok, true);
  assert.equal((await push()).status, 200);
});

test('manual work in another branch is unaffected and a newer pending run invalidates an old pass', async t => {
  const { run, git, root, push, remote } = await setup(t);
  assert.equal((await run('')).body.ok, true);
  const pending = run("require('fs').writeFileSync('../started', '');setTimeout(()=>process.exit(1),650)");
  await waitFor(() => fs.existsSync(path.join(root, 'started')));
  assert.equal((await push()).status, 409);
  assert.equal((await pending).body.ok, false);
  git('switch', '-qc', 'manual');
  assert.equal((await push()).status, 200);
  assert.equal(remote('manual'), git('rev-parse', 'HEAD'));
  git('switch', '-q', 'develop');
  assert.equal((await push()).status, 409);
  assert.equal(remote(), '');
});

test('assigned checks cannot be satisfied by an earlier unrelated run, a forged status or a different command', async t => {
  const { h, ws, cwd, git, post, run, push, remote, root } = await setup(t);
  assert.equal((await run('')).body.ok, true);
  h.srv.config.checks.maxRounds = 1;
  fs.writeFileSync(path.join(root, 'check.cjs'), 'process.exit(2)');
  const task = (await post('tasks', { workspaceId: ws.id, title: 'Worker #done ready' })).body;
  const assignment = await post('tasks/' + task.id + '/assign', { cwd, agent: 'mock' });
  assert.equal(assignment.status, 200, JSON.stringify(assignment.body));
  await waitFor(async () => (await h.api('GET', '/api/state')).body.tasks.find(x => x.id === task.id)?.checks?.state === 'failed',
    { timeout: 20000, what: 'the assigned project check fails' });
  const inspect = async () => {
    const r = await h.api('POST', '/api/agent/inspect_context', { include_git: true }, { 'x-harness-session': assignment.body.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.git.publication.publicationApproval, undefined);
    return r.body.git.publication;
  };
  assert.equal((await inspect()).state, 'blocked');
  assert.equal((await push({ skipTests: true, checks: { state: 'passed' } })).status, 409);
  assert.equal(remote(), '');
  assert.equal((await run('')).body.ok, true);
  assert.equal((await inspect()).state, 'ready');
  const retry = await push();
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(remote(), git('rev-parse', 'HEAD'));
});

test('a configured run cannot authorize a subset of files or a snapshot modified during the check', async t => {
  const { cwd, run, commit, git, remote } = await setup(t);
  const head = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'a');
  fs.writeFileSync(path.join(cwd, 'b.txt'), 'b');
  assert.equal((await run("require('fs').appendFileSync('a.txt','changed')")).body.state, 'stale');
  assert.equal((await commit({ paths: ['a.txt', 'b.txt'] })).status, 409);
  assert.equal((await run('')).body.ok, true);
  assert.equal((await commit({ paths: ['a.txt'] })).status, 409);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(remote(), '');
});

test('agent prepares the checked commit, Harness publishes only its verified hash', async t => {
  const { h, cwd, run, git, commit, remote } = await setup(t, true, true);
  fs.appendFileSync(path.join(cwd, 'README.md'), 'new change\n');
  assert.equal((await run('')).body.ok, true);
  const started = await commit({ via: 'agent', paths: ['README.md'] });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.via, 'agent');
  await waitFor(() => remote(), { timeout: 30000, what: 'the reviewed commit reaches the local bare repo' });
  assert.equal(remote(), git('rev-parse', 'HEAD'));
  const sent = (await h.api('GET', '/api/sessions/' + started.body.sessionId + '/messages')).body.find(m => m.kind === 'user');
  assert.doesNotMatch(sent.text, /git push/);
});
