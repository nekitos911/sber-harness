import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createScheduler } from '../server/orchestration-plan.js';
import { startServer } from '../server/index.js';
import { makeRepo, gitIn, tmpDir, rmrf, waitFor, startTestServer } from './helpers.js';

async function setup(t, mode, { allowCommits = false, commit = false } = {}) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const repo = makeRepo(path.join(projects, 'repo'));
  const checkLog = path.join(temp, 'checks.ndjson');
  const check = path.join(temp, 'check.cjs');
  fs.writeFileSync(path.join(repo, 'old.txt'), 'rename me');
  fs.writeFileSync(path.join(repo, 'remove.txt'), 'delete me');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-qm', 'integration base');
  fs.writeFileSync(check, `
    const fs = require('node:fs');
    const path = require('node:path');
    const cwd = process.cwd();
    const combined = path.basename(cwd).startsWith('integration-');
    fs.appendFileSync(${JSON.stringify(checkLog)}, JSON.stringify({ cwd, combined }) + '\\n');
    if (combined && ${JSON.stringify(mode)} === 'check-fails') process.exit(3);
    if (combined) {
      const assert = require('node:assert/strict');
      assert.equal(fs.readFileSync('new-name.txt', 'utf8'), 'rename me');
      assert.equal(fs.readFileSync('new-file.txt', 'utf8'), 'second output');
      for (const dropped of ['old.txt', 'remove.txt', 'ignored.txt', '.env.local', 'service.log']) assert.ok(!fs.existsSync(dropped));
    }
  `);
  const configOverrides = {
    workspaces: { root: projects, repos: [repo] },
    orchestration: { workerMayCommit: allowCommits, review: { promptTemplate: '#reviewer round={round} approve-at=1' } },
  };
  const h = await startTestServer(configOverrides);
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const ws = (await state()).workspaces.find((w) => w.isGit);
  assert.equal((await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [ws.id]: `node "${check}"` } } })).status, 200);
  const head = gitIn(repo, 'rev-parse', 'HEAD').trim();
  const root = await h.api('POST', '/api/handoff', { input: 'Собери две части изменения', workspaceIds: [ws.id] });
  assert.equal(root.status, 200, JSON.stringify(root.body));
  const owner = root.body.session.id;
  const agent = { 'x-harness-session': owner };
  const mk = (id, opts = {}) => ({ id, access: 'write', workspaceId: ws.id, goal: 'Apply the change\n#hang 2000\n#done ready', acceptance: ['tested'], ...opts });
  const nodes = [mk('first'), mk('second'), mk('integrated', { kind: 'integration', goal: 'Объедини и проверь', dependencies: ['first', 'second'] })];
  const submit = () => h.api('POST', '/api/agent/submit_plan', { nodes }, agent);
  const plan = await submit();
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const view = async () => (await h.api('POST', '/api/agent/plan_status', {}, agent)).body;
  const runStatus = async () => (await h.api('GET', '/api/work-runs/' + root.body.routing.id)).body.plan;
  const writer = (index) => waitFor(async () => {
    const node = (await view()).nodes[index];
    const session = node.sessionId && (await state()).sessions.find((s) => s.id === node.sessionId);
    return session?.cwd && session;
  }, { timeout: 24000, what: 'writer checkout' });

  const first = (await writer(0)).cwd;
  if (mode === 'overlap') fs.writeFileSync(path.join(first, 'old.txt'), 'first output');
  else {
    fs.renameSync(path.join(first, 'old.txt'), path.join(first, 'new-name.txt'));
    fs.unlinkSync(path.join(first, 'remove.txt'));
    if (commit) {
      gitIn(first, 'add', '-A');
      gitIn(first, 'commit', '-qm', 'writer committed with explicit policy');
    } else gitIn(first, 'add', 'new-name.txt');
  }
  fs.writeFileSync(path.join(first, 'ignored.txt'), 'ignored');
  fs.writeFileSync(path.join(first, '.env.local'), 'SYNTHETIC_SECRET=demo');
  const second = (await writer(1)).cwd;
  fs.writeFileSync(path.join(second, mode === 'overlap' ? 'old.txt' : 'new-file.txt'), 'second output');
  fs.writeFileSync(path.join(second, 'service.log'), 'service');
  if (mode === 'stale') fs.writeFileSync(path.join(first, 'changed-after-approval.txt'), 'new edits');

  const sourceState = (cwd) => ({
    head: gitIn(cwd, 'rev-parse', 'HEAD'),
    status: gitIn(cwd, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'),
    index: fs.readFileSync(gitIn(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim()).toString('base64'),
  });
  const before = [first, second].map(sourceState);
  const result = await waitFor(async () => {
    const p = await view();
    return p.settledAt && p;
  }, { timeout: 26000, what: 'settled integration' });
  assert.deepEqual(result.nodes.slice(0, 2).map((n) => n.state), ['accepted', 'accepted']);
  assert.deepEqual([first, second].map(sourceState), before);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD').trim(), head);
  assert.equal(gitIn(repo, 'status', '--porcelain').trim(), '');
  const runs = fs.readFileSync(checkLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { h, repo, head, first, second, result, runs, owner, root, nodes, submit, runStatus, configOverrides };
}

test('scheduler collects two verified writers, checks the detached result and reuses it on duplicate and restart', async (t) => {
  const { h, repo, head, result, runs, owner, nodes, submit, runStatus, configOverrides } = await setup(t, 'normal');
  const integration = result.nodes[2];
  assert.equal(integration.state, 'accepted', integration.reason);
  const cwd = integration.integrationPath;
  assert.ok(cwd);
  assert.equal(gitIn(cwd, 'rev-parse', 'HEAD').trim(), head);
  assert.equal(gitIn(cwd, 'branch', '--show-current').trim(), '');
  assert.equal(gitIn(cwd, 'diff', '--cached', '--name-only').trim(), '');
  assert.ok(!gitIn(repo, 'for-each-ref', '--format=%(refname)').includes('integration-'));
  assert.ok(fs.existsSync(path.join(cwd, 'new-name.txt')) && fs.existsSync(path.join(cwd, 'new-file.txt')));
  assert.deepEqual(runs.filter((check) => check.combined), [{ cwd, combined: true }]);
  assert.equal((await runStatus()).nodes[2].checkpoints[0].cwd, cwd);
  assert.equal((await submit()).body.nodes[2].integrationPath, cwd);

  await h.srv.close();
  const reopened = await startServer({
    port: 0, dataDir: h.dataDir, configFile: h.configFile,
    configOverrides: { ...configOverrides, defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, integrations: { tasks: { enabled: false } }, agents: { mock: { modelsDiscovery: null } } },
  });
  try {
    const response = await fetch(reopened.url + '/api/agent/submit_plan', {
      method: 'POST', headers: { 'x-harness-token': reopened.token, 'x-harness-session': owner, 'content-type': 'application/json' },
      body: JSON.stringify({ nodes }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).nodes[2], integration);
    assert.equal(gitIn(repo, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ') && line.includes('integration-')).length, 1);
  } finally { await reopened.close(); }
});

for (const [mode, reason] of [['overlap', /Пересечение путей/], ['stale', /устарел/]]) {
  test(`scheduler blocks ${mode} before creating an integration tree and preserves both writers`, async (t) => {
    const { result, first, second, runs } = await setup(t, mode);
    const integration = result.nodes[2];
    assert.equal(integration.state, 'blocked');
    assert.match(integration.reason, reason);
    assert.ok(integration.reason.includes(first) && integration.reason.includes(second));
    assert.equal(integration.integrationPath, undefined);
    assert.equal(runs.some((entry) => entry.combined), false);
  });
}

test('integration checks must pass on the combined tree even when both writers passed', async (t) => {
  const { result, runs } = await setup(t, 'check-fails');
  const integration = result.nodes[2];
  assert.equal(integration.state, 'blocked');
  assert.match(integration.reason, /не прошла \(код 3\)/);
  assert.equal(runs.filter((entry) => entry.combined).length, 1);
  assert.ok(fs.existsSync(integration.integrationPath));
});

test('verified committed writer output is used only with commit policy and is not committed in the result', async (t) => {
  const denied = await setup(t, 'normal', { commit: true });
  assert.match(denied.result.nodes[2].reason, /workerMayCommit/);
  const allowed = await setup(t, 'normal', { allowCommits: true, commit: true });
  const integration = allowed.result.nodes[2];
  assert.equal(integration.state, 'accepted', integration.reason);
  assert.equal(gitIn(integration.integrationPath, 'rev-parse', 'HEAD').trim(), allowed.head);
});

test('restart during integration verification leaves its candidate path and never dispatches it again', async () => {
  const node = { id: 'combine', kind: 'integration', state: 'dispatching',
    access: 'write', workspaceId: 'ws', attemptId: 'interrupted', attemptRevision: 1,
    integration: { cwd: 'integration-candidate', created: true }, dependencies: [] };
  const plan = { id: 'run', owner: 'owner', revision: 1, nodes: [node] };
  let launches = 0;
  const scheduler = createScheduler({
    records: { run: plan }, save() {}, allowedWorkspace: () => true,
    launch: () => { launches++; },
  });
  scheduler.recover();
  await scheduler.drain();
  assert.equal(launches, 0);
  assert.equal(node.state, 'blocked');
  assert.equal(node.unknown, true);
  assert.match(node.reason, /integration-candidate/);
});
