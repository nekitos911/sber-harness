import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createScheduler, validatePlan } from '../server/orchestration-plan.js';
import { collectIntegration, reconcileIntegration, sealIntegration } from '../server/work-integration.js';
import { candidateEvidence } from '../server/orchestration-evidence.js';
import { gitIdentity } from '../server/work-routing.js';
import { startServer } from '../server/index.js';
import { makeRepo, gitIn, tmpDir, rmrf, waitFor, startTestServer } from './helpers.js';

async function setup(t, mode, { allowCommits = false, commit = false, scoped = false, dependent = false, rejectCheckpoint = false, legacyDependent = false } = {}) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const repo = makeRepo(path.join(projects, 'repo'));
  const checkLog = path.join(temp, 'checks.ndjson');
  const check = path.join(temp, 'check.cjs');
  const conflict = mode === 'shared-conflict';
  const modifyDelete = mode === 'modify-delete';
  const shared = conflict || mode === 'shared-fails';
  const java = 'class Service {\n  int x = 0;\n\n  int total() {\n    return x;\n  }\n}\n';
  if (shared) fs.writeFileSync(path.join(repo, 'Service.java'), java);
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
      if (${modifyDelete}) {
        assert.equal(fs.readFileSync('old.txt', 'utf8'), 'keep this version');
        process.exit(0);
      }
      if (${conflict}) assert.ok(fs.readFileSync('Service.java', 'utf8').includes('return 1 + 2'));
      if (${shared && !conflict}) {
        const code = fs.readFileSync('Service.java', 'utf8');
        assert.ok(!(code.includes('x = 1') && code.includes('return x + 1')));
      }
      assert.equal(fs.readFileSync('new-name.txt', 'utf8'), 'rename me');
      assert.equal(fs.readFileSync('new-file.txt', 'utf8'), 'second output');
      for (const dropped of ['old.txt', 'remove.txt', 'ignored.txt', '.env.local', 'service.log']) assert.ok(!fs.existsSync(dropped));
    }
  `);
  const configOverrides = {
    workspaces: { root: projects, repos: [repo] },
    orchestration: { workerMayCommit: allowCommits, review: { promptTemplate: '#reviewer round={round} approve-at=1' } },
    ...(mode === 'shared-fails' && { checks: { maxRounds: 1 } }),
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
  const mk = (id, opts = {}) => ({ id, access: 'write', workspaceId: ws.id, goal: 'Apply the change\n#hang ' + (scoped ? '7000' : '2000') + '\n#done ready', acceptance: ['tested'], ...opts });
  const firstPaths = ['old.txt', 'new-name.txt', 'remove.txt'];
  const secondPaths = ['new-file.txt'];
  if (shared) { firstPaths.push('Service.java'); secondPaths.push('Service.java'); }
  const nodes = [mk('first', scoped ? { writePaths: firstPaths } : {}), mk('second', scoped ? { writePaths: secondPaths } : {}), mk('integrated', { kind: 'integration', goal: 'Объедини и проверь', dependencies: ['first', 'second'] })];
  if (shared) nodes[2].goal += '\n#hang 7000\n#done combined';
  if (modifyDelete) nodes[2].goal += '\n#hang 7000';
  if (mode === 'overlap') nodes[2].goal += '\n#done unresolved';
  if (dependent) nodes.push(mk('dependent', { dependencies: ['integrated'], ...(legacyDependent ? {} : {
    writePaths: ['child.txt'], checkpointPaths: rejectCheckpoint ? firstPaths : [...new Set([...firstPaths, ...secondPaths])],
  }) }));
  const submit = () => h.api('POST', '/api/agent/submit_plan', { nodes }, agent);
  const plan = await submit();
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const view = async () => (await h.api('POST', '/api/agent/plan_status', {}, agent)).body;
  const runStatus = async () => (await h.api('GET', '/api/work-runs/' + root.body.routing.id)).body.plan;
  const writer = (index) => waitFor(async () => {
    const node = (await view()).nodes[index];
    if (node.state === 'blocked' || node.state === 'failed') assert.fail(`${node.id}: ${node.reason}`);
    const session = node.sessionId && (await state()).sessions.find((s) => s.id === node.sessionId);
    return session?.cwd && session;
  }, { timeout: scoped ? 50000 : 24000, what: 'writer checkout' });

  const firstWriter = await writer(0);
  const first = firstWriter.cwd;
  if (scoped) {
    const secondWriter = await writer(1);
    await waitFor(async () => {
      const current = (await state()).sessions;
      return [firstWriter.id, secondWriter.id].every((id) => current.some((child) => child.id === id && child.pid && child.status === 'running'));
    }, { timeout: 7500, what: 'both independent writer processes running together' });
  }
  if (modifyDelete) fs.writeFileSync(path.join(first, 'old.txt'), 'keep this version');
  else if (mode === 'overlap') fs.writeFileSync(path.join(first, 'old.txt'), 'first output');
  else {
    fs.renameSync(path.join(first, 'old.txt'), path.join(first, 'new-name.txt'));
    fs.unlinkSync(path.join(first, 'remove.txt'));
    if (commit) {
      gitIn(first, 'add', '-A');
      gitIn(first, 'commit', '-qm', 'writer committed with explicit policy');
    } else gitIn(first, 'add', 'new-name.txt');
  }
  fs.writeFileSync(path.join(first, 'ignored.txt'), 'ignored');
  if (!scoped) fs.writeFileSync(path.join(first, '.env.local'), 'SYNTHETIC_SECRET=demo');
  const second = (await writer(1)).cwd;
  if (shared) {
    fs.writeFileSync(path.join(first, 'Service.java'), conflict ? java.replace('return x', 'return 1') : java.replace('x = 0', 'x = 1'));
    fs.writeFileSync(path.join(second, 'Service.java'), conflict ? java.replace('return x', 'return 2') : java.replace('return x', 'return x + 1'));
  }
  if (modifyDelete) fs.unlinkSync(path.join(second, 'old.txt'));
  else fs.writeFileSync(path.join(second, mode === 'overlap' ? 'old.txt' : 'new-file.txt'), 'second output');
  if (!scoped) fs.writeFileSync(path.join(second, 'service.log'), 'service');
  if (mode === 'stale') fs.writeFileSync(path.join(first, 'changed-after-approval.txt'), 'new edits');

  const sourceState = (cwd) => ({
    head: gitIn(cwd, 'rev-parse', 'HEAD'),
    status: gitIn(cwd, '--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'),
    index: fs.readFileSync(gitIn(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index').trim()).toString('base64'),
  });
  const before = [first, second].map(sourceState);
  if (shared) {
    const worker = await writer(2);
    const integration = (await view()).nodes[2];
    assert.equal(integration.integrationOutcome.kind, conflict ? 'text_conflict' : 'checks_failed');
    assert.equal(integration.integrationOutcome.repairSessionId, worker.id);
    assert.equal(integration.integrationOutcome.contributors.length, 2);
    if (conflict) {
      assert.match(fs.readFileSync(path.join(worker.cwd, 'Service.java'), 'utf8'), /<<<<<<< /);
      fs.writeFileSync(path.join(worker.cwd, 'Service.java'), java.replace('return x', 'return 1 + 2'));
    }
  }
  if (modifyDelete) {
    const worker = await writer(2);
    const node = (await view()).nodes[2];
    assert.deepEqual(node.integrationOutcome.conflicts, ['old.txt']);
    await waitFor(async () => (await state()).sessions.some((session) => session.id === worker.id && session.pid));
    const history = (await h.api('GET', '/api/sessions/' + worker.id + '/messages')).body;
    assert.match(history.find(m => m.kind === 'user')?.text, /Объедини и проверь/);
    const reply = await h.api('POST', '/api/agent/worker_done', {
      attemptId: node.attemptId, criteria: ['tested'], status: 'done', summary: 'Preserve the modified file',
      integrationChoice: { head: node.integrationOutcome.head, paths: ['old.txt'] },
    }, { 'x-harness-session': worker.id });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.checks, 'started', JSON.stringify(reply.body));
  }
  let child;
  if (dependent && !rejectCheckpoint && !legacyDependent) {
    child = (await writer(3)).cwd;
    assert.equal(fs.readFileSync(path.join(child, 'new-name.txt'), 'utf8'), 'rename me');
    assert.equal(fs.readFileSync(path.join(child, 'new-file.txt'), 'utf8'), 'second output');
    assert.equal(fs.existsSync(path.join(child, 'old.txt')), false);
    assert.equal(gitIn(child, 'diff', '--cached', '--name-only'), '');
    fs.writeFileSync(path.join(child, 'child.txt'), 'dependent output');
  }
  const result = await waitFor(async () => {
    const p = await view();
    return p.settledAt && p;
  }, { timeout: scoped ? 60000 : 26000, what: 'settled integration' });
  assert.deepEqual(result.nodes.slice(0, 2).map((n) => n.state), ['accepted', 'accepted']);
  assert.deepEqual([first, second].map(sourceState), before);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD').trim(), head);
  assert.equal(gitIn(repo, 'status', '--porcelain').trim(), '');
  const runs = fs.readFileSync(checkLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { h, repo, head, first, second, child, result, runs, owner, root, nodes, submit, view, writer, runStatus, configOverrides };
}

async function conflictingSnapshots(t, { markerSize = 11, remove = false, merge } = {}) {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const repo = makeRepo(path.join(temp, 'repo'));
  fs.writeFileSync(path.join(repo, '.gitattributes'),
    'README.md conflict-marker-size=' + markerSize + (merge ? ' merge=' + merge : '') + '\n');
  gitIn(repo, 'add', '.gitattributes');
  gitIn(repo, 'commit', '-qm', 'conflict attributes');
  const base = gitIn(repo, 'rev-parse', 'HEAD');
  const [first, second, target] = ['first', 'second', 'target'].map((name) => {
    const cwd = path.join(temp, name);
    gitIn(repo, 'worktree', 'add', '-q', '--detach', cwd, base);
    return cwd;
  });
  const firstText = 'first version\nline 2\nline 3\n';
  const secondText = 'second version\nline 2\nline 3\n';
  fs.writeFileSync(path.join(first, 'README.md'), firstText);
  if (remove) fs.unlinkSync(path.join(second, 'README.md'));
  else fs.writeFileSync(path.join(second, 'README.md'), secondText);
  const sources = await Promise.all([first, second].map(async (cwd, id) => ({
    id: String(id), cwd, base, ...await candidateEvidence(cwd), tree: (await gitIdentity(cwd)).tree,
    writePaths: ['README.md'],
  })));
  const capture = () => collectIntegration({ repo, base, sources, reconcile: true });
  const result = async () => collectIntegration({ repo, base, allowCommits: true, sources: [
    { id: 'target', cwd: target, base, ...await candidateEvidence(target), tree: (await gitIdentity(target)).tree, writePaths: ['README.md'] },
  ] });
  return { repo, base, first, second, target, firstText, secondText, capture, result };
}

test('reconciliation rejects locally configured text and binary drivers before merging', async (t) => {
  for (const merge of ['text', 'binary']) {
    const { repo, base, first, second, target, firstText, secondText, capture } = await conflictingSnapshots(t, { merge });
    gitIn(repo, 'config', 'merge.' + merge + '.driver', 'unused-external-driver');
    const captured = await capture();
    await assert.rejects(reconcileIntegration(target, base, captured), { status: 409, message: /merge-драйвер/ });
    assert.equal(gitIn(target, 'rev-parse', 'HEAD'), base);
    assert.equal(fs.readFileSync(path.join(first, 'README.md'), 'utf8'), firstText);
    assert.equal(fs.readFileSync(path.join(second, 'README.md'), 'utf8'), secondText);
    await captured.verifySources();
  }
});

test('edits alongside custom-width conflict markers cannot seal the integration', async (t) => {
  const { base, target, capture, result, firstText, secondText } = await conflictingSnapshots(t);
  const outcome = await reconcileIntegration(target, base, await capture());
  assert.equal(outcome.kind, 'text_conflict');
  const file = path.join(target, 'README.md');
  const marked = fs.readFileSync(file, 'utf8');
  assert.match(marked, /^<{11} /m);
  assert.ok(marked.includes(firstText.split('\n')[0]) && marked.includes(secondText.split('\n')[0]));
  for (const marker of ['<', '|', '=', '>']) {
    fs.writeFileSync(file, 'unrelated edit\n' + marker.repeat(11) + (marker === '=' ? '' : ' remaining') + '\n');
    const candidate = await candidateEvidence(target);
    await assert.rejects(sealIntegration(target, outcome, candidate, (await result()).changes), { status: 409 });
  }
  fs.writeFileSync(file, 'first and second versions\nline 2\nline 3\n');
  const candidate = await candidateEvidence(target);
  assert.notEqual(await sealIntegration(target, outcome, candidate, (await result()).changes), candidate.head);
});

test('modify/delete requires an explicit current choice to keep the materialized version', async (t) => {
  const { base, target, capture, result, firstText } = await conflictingSnapshots(t, { remove: true });
  const outcome = await reconcileIntegration(target, base, await capture());
  assert.deepEqual(outcome.conflicts, ['README.md']);
  assert.equal(fs.readFileSync(path.join(target, 'README.md'), 'utf8'), firstText);
  assert.equal(gitIn(target, 'status', '--porcelain'), '');
  const candidate = await candidateEvidence(target);
  const changes = (await result()).changes;
  const choice = { head: candidate.head, paths: ['README.md'] };
  await assert.rejects(sealIntegration(target, outcome, candidate, changes), { status: 409 });
  await assert.rejects(sealIntegration(target, outcome, candidate, changes, [], 2, undefined, { ...choice, head: base }), { status: 409 });
  await assert.rejects(sealIntegration(target, outcome, { ...candidate, fingerprint: 'old' }, changes, [], 2, undefined, choice), { status: 409 });
  assert.equal(await sealIntegration(target, outcome, candidate, changes, [], 2, undefined, choice), candidate.head);
});

test('the mock worker can choose a modify/delete version in its report and run checks on that HEAD', async (t) => {
  const { result, runs } = await setup(t, 'modify-delete');
  const node = result.nodes[2];
  assert.equal(node.state, 'accepted', node.reason);
  assert.equal(node.integrationOutcome.kind, 'verified');
  assert.equal(node.integrationOutcome.mergeKind, 'text_conflict');
  assert.deepEqual(runs.filter((check) => check.combined), [{ cwd: node.integrationPath, combined: true }]);
});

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
  h.srv.flush();
  const persisted = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8'));
  const receipt = Object.values(persisted.orchestrationPlans).find((plan) => plan.owner === owner).nodes[2].evidence.checks[0];
  const snapshot = await candidateEvidence(cwd);
  assert.deepEqual([receipt.cwd, receipt.head, receipt.fingerprint, receipt.code], [cwd, snapshot.head, snapshot.fingerprint, 0]);
  assert.match(receipt.commandDigest, /^[a-f0-9]{64}$/);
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

test('new unscoped plan reconciles an observed same-file conflict and blocks a repair report with unresolved markers', async (t) => {
  const { result, runs } = await setup(t, 'overlap');
  const node = result.nodes[2];
  assert.equal(node.state, 'blocked', node.reason);
  assert.equal(node.integrationOutcome.kind, 'text_conflict');
  assert.deepEqual(node.integrationOutcome.conflicts, ['old.txt']);
  assert.ok(node.integrationOutcome.repairSessionId);
  assert.match(node.reason, /неразрешённые конфликты/);
  assert.equal(runs.some((entry) => entry.combined), false);
  assert.equal(fs.existsSync(path.join(node.integrationPath, '.env.local')), false);
});

test('scheduler blocks stale input before creating an integration tree and preserves both writers', async (t) => {
  const { result, first, second, runs } = await setup(t, 'stale');
  const integration = result.nodes[2];
  assert.equal(integration.state, 'blocked');
  assert.match(integration.reason, /устарел/);
  assert.ok(integration.reason.includes(first) && integration.reason.includes(second));
  assert.equal(integration.integrationPath, undefined);
  assert.equal(runs.some((entry) => entry.combined), false);
});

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
  await scheduler.recover();
  await scheduler.drain();
  assert.equal(launches, 0);
  assert.equal(node.state, 'blocked');
  assert.equal(node.unknown, true);
  assert.match(node.reason, /integration-candidate/);
});

test('scoped independent writer processes overlap and a dependent writer uses a verified dirty checkpoint', async (t) => {
  const { h, owner, nodes, configOverrides, repo, head, first, second, child, result } = await setup(t, 'normal', { scoped: true, dependent: true });
  assert.equal(new Set([first, second, child, result.nodes[2].integrationPath]).size, 4);
  assert.deepEqual(result.nodes.map((node) => node.state), Array(4).fill('accepted'), JSON.stringify(result.nodes));
  assert.equal(gitIn(child, 'rev-parse', 'HEAD'), head);
  assert.equal(gitIn(repo, 'branch', '--show-current'), 'develop');
  assert.equal(fs.existsSync(path.join(result.nodes[2].integrationPath, 'child.txt')), false);
  assert.equal(result.nodes[3].checkpointPath, child);
  assert.notEqual(result.nodes[3].checkpoint.before, result.nodes[3].checkpoint.after);
  assert.match(result.nodes[3].checkpoint.sourceDigest, /^[a-f0-9]{64}$/);
  const trees = gitIn(repo, 'worktree', 'list', '--porcelain');
  await h.srv.close();
  const next = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile,
    configOverrides: { ...configOverrides, defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } } } });
  try {
    const response = await fetch(next.url + '/api/agent/submit_plan', { method: 'POST',
      headers: { 'x-harness-token': next.token, 'x-harness-session': owner, 'content-type': 'application/json' },
      body: JSON.stringify({ nodes }) });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).nodes[3], result.nodes[3]);
    assert.equal(gitIn(repo, 'worktree', 'list', '--porcelain'), trees);
  } finally { await next.close(); }
});

test('isolated writers may declare overlapping paths for integration; dependent writers still need a checkpoint', () => {
  const write = (id, writePaths, dependencies = []) => ({ id, writePaths, dependencies, workspaceId: 'ws', access: 'write', goal: id, acceptance: ['tested'] });
  const merge = { id: 'merge', dependencies: ['a', 'b'], workspaceId: 'ws', kind: 'integration', access: 'write', goal: 'merge', acceptance: ['tested'] };
  assert.equal(validatePlan([write('a', ['Foo']), write('b', ['foo/bar']), merge], () => true).length, 3);
  assert.throws(() => validatePlan([write('a', ['x']), write('b', ['y'], ['a']), merge], () => true), { status: 409 });
  assert.throws(() => validatePlan([write('a', ['../outside']), write('b', ['y']), merge], () => true), { status: 400 });
});

test('scoped collection refuses partial stage, hidden index entries and undeclared untracked files without writing to source', async (t) => {
  const temp = tmpDir();
  t.after(() => rmrf(temp));
  const repo = makeRepo(path.join(temp, 'repo'));
  const base = gitIn(repo, 'rev-parse', 'HEAD');
  const cwd = path.join(temp, 'source');
  gitIn(repo, 'worktree', 'add', '--detach', cwd, base);
  const { tree } = await gitIdentity(cwd);
  const file = path.join(cwd, 'README.md');
  const index = gitIn(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  const collect = async () => collectIntegration({ repo, base, exclude: [], allowCommits: false, sources: [
    { id: 'source', cwd, ...await candidateEvidence(cwd), base, tree, writePaths: ['README.md'] },
  ] });
  fs.writeFileSync(file, 'staged');
  gitIn(cwd, 'add', 'README.md');
  fs.writeFileSync(file, 'different working version');
  const stage = fs.readFileSync(index);
  await assert.rejects(collect, /Частично staged/);
  assert.deepEqual(fs.readFileSync(index), stage);
  assert.equal(fs.readFileSync(file, 'utf8'), 'different working version');
  fs.writeFileSync(file, 'staged');
  fs.writeFileSync(path.join(cwd, 'unapproved.txt'), 'outside declared scope');
  await assert.rejects(collect, /вне заявленных путей/);
  gitIn(cwd, 'update-index', '--assume-unchanged', 'README.md');
  await assert.rejects(collect, /скрытые или непроверяемые/);
  assert.equal(gitIn(repo, 'status', '--porcelain'), '');
});

test('failed checkpoint authorization preserves sources and an explicit revision retries only the dependent writer', async (t) => {
  const { h, nodes, owner, result, view, writer } = await setup(t, 'normal', { scoped: true, dependent: true, rejectCheckpoint: true });
  assert.equal(result.nodes[3].state, 'blocked');
  assert.match(result.nodes[3].reason, /new-file\.txt/);
  assert.equal(result.nodes[3].checkpointPath, undefined);
  const revise = await h.api('POST', '/api/agent/revise_plan', {
    revision: result.revision, nodes: nodes.map((node) => node.id === 'dependent' ?
      { ...node, checkpointPaths: [...node.checkpointPaths, 'new-file.txt'] } : node),
  }, { 'x-harness-session': owner });
  assert.equal(revise.status, 200, JSON.stringify(revise.body));
  assert.deepEqual(revise.body.nodes.slice(0, 3), result.nodes.slice(0, 3));
  const child = await writer(3);
  assert.equal(fs.readFileSync(path.join(child.cwd, 'new-file.txt'), 'utf8'), 'second output');
  fs.writeFileSync(path.join(child.cwd, 'child.txt'), 'dependent output');
  const settled = await waitFor(async () => { const p = await view(); return p.settledAt && p; }, { timeout: 50000 });
  assert.equal(settled.nodes[3].state, 'accepted', settled.nodes[3].reason);
});

test('shared Java conflict uses an isolated repair worker, checks its new HEAD and passes it to a dependent', async (t) => {
  const { result, repo, head, child, runs, h, owner } = await setup(t, 'shared-conflict', { scoped: true, dependent: true });
  const combined = result.nodes[2];
  assert.equal(combined.state, 'accepted', combined.reason);
  assert.equal(combined.integrationOutcome.kind, 'verified');
  assert.notEqual(combined.integrationOutcome.head, head);
  assert.equal(gitIn(combined.integrationPath, 'rev-parse', 'HEAD'), combined.integrationOutcome.head);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(runs.filter((check) => check.combined).length, 1);
  h.srv.flush();
  const plan = Object.values(JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).orchestrationPlans).find((p) => p.owner === owner);
  const proof = plan.nodes[2].evidence;
  assert.equal(proof.review, 'APPROVED');
  assert.equal(proof.checks[0].head, combined.integrationOutcome.head);
  assert.equal(proof.checks[0].fingerprint, proof.candidates[0].fingerprint);
  assert.match(fs.readFileSync(path.join(child, 'Service.java'), 'utf8'), /return 1 \+ 2/);
});

test('a failed combined contract on clean Git output starts one repair worker and exhausts the configured check budget', async (t) => {
  const { result, runs } = await setup(t, 'shared-fails', { scoped: true });
  const node = result.nodes[2];
  assert.equal(node.state, 'failed', node.reason);
  assert.equal(node.integrationOutcome.kind, 'checks_failed');
  assert.equal(node.integrationOutcome.failedCheck.head, node.integrationOutcome.head);
  assert.equal(node.integrationOutcome.failedCheck.code, 1);
  assert.equal(runs.filter((check) => check.combined).length, 2);
});

test('restart fences a checkpoint whose dispatch did not settle', async () => {
  const node = { id: 'writer', access: 'write', workspaceId: 'ws', state: 'dispatching',
    checkpoint: { cwd: 'checkpoint-candidate', sourceDigest: 'source', before: 'clean' } };
  const sibling = { id: 'other', access: 'write', workspaceId: 'ws', state: 'pending', dependencies: [], writePaths: ['other.txt'] };
  const records = { plan: { id: 'plan', owner: 'owner', revision: 1, nodes: [node, sibling] } };
  let launches = 0;
  const scheduler = createScheduler({ records, allowedWorkspace: () => true, save() {}, launch() { launches++; } });
  await scheduler.recover();
  await scheduler.drain();
  assert.equal(launches, 0);
  assert.equal(node.state, 'blocked');
  assert.equal(node.unknown, true);
  assert.match(node.reason, /checkpoint-candidate/);
  assert.equal(sibling.state, 'pending');
});

test('legacy dependent writer still stops at a dirty accepted source without explicit checkpoint authorization', async (t) => {
  const { result, repo } = await setup(t, 'normal', { dependent: true, legacyDependent: true });
  assert.equal(result.nodes[2].state, 'accepted', result.nodes[2].reason);
  assert.equal(result.nodes[3].state, 'blocked');
  assert.match(result.nodes[3].reason, /незакоммичённые изменения/);
  assert.equal(result.nodes[3].sessionId, undefined);
  assert.equal(gitIn(repo, 'status', '--porcelain'), '');
});
