import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { createWorktreeRetention, DAY } from '../server/worktree-retention.js';
import { removeCheckedWorktree } from '../server/git.js';

const policyPath = '/api/worktrees/cleanup/policy';
const candidatesPath = '/api/worktrees/cleanup/candidates';
const applyPath = '/api/worktrees/cleanup/apply';
const defaults = { enabled: false, merged: true, unchanged: false, inactive: true, days: 5, includeAgentTrees: true };
const HOUR = 60 * 60_000;

async function harness(t, opts = {}) {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'test-repo'));
  gitIn(repo, 'branch', '-m', 'trunk');
  gitIn(repo, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  gitIn(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  const h = await startTestServer({ git: { defaultBase: 'trunk' }, ide: { command: 'fixture-ide' } }, opts);
  t.after(async () => { await h.close(); rmrf(root); });
  const workspace = await h.api('POST', '/api/workspaces', { path: repo });
  assert.equal(workspace.status, 200);
  const tree = async name => {
    const result = await h.api('POST', `/api/workspaces/${workspace.body.id}/worktrees`, { name, base: 'trunk' });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.path;
  };
  const candidates = async () => {
    const response = await h.api('POST', candidatesPath, {});
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const update = async rules => {
    const response = await h.api('PUT', policyPath, rules);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  return { h, repo, tree, candidates, update, workspaceId: workspace.body.id };
}

test('worktree retention starts disabled and exposes read-only candidates', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const policy = await h.api('GET', policyPath);
  assert.equal(policy.status, 200);
  assert.deepEqual(policy.body, { ...defaults, lastRunAt: null, nextRunAt: null, lastRemoved: 0, lastSkipped: 0, running: false });
  assert.deepEqual((await h.api('POST', candidatesPath, {})).body, { id: null, rows: [], scanned: 0, truncated: false });
  for (const body of [{ ...defaults, days: 0 }, { ...defaults, days: 3651 }, { ...defaults, days: 1.5 },
    { ...defaults, enabled: 'true' }, { ...defaults, nextRunAt: null }, { enabled: true }]) {
    assert.equal((await h.api('PUT', policyPath, body)).status, 400);
  }
  assert.equal((await h.api('POST', candidatesPath, { days: 1 })).status, 400);
});

test('policy preview protects develop and local commits, then refuses changed rules and racing work', async t => {
  const { h, repo, tree, candidates, update } = await harness(t);
  const safe = await tree('safe');
  const racing = await tree('racing');
  const develop = await tree('develop');
  const local = await tree('not-pushed');
  gitIn(local, 'commit', '--allow-empty', '-qm', 'Unpushed work');
  const row = (result, branch) => result.rows.find(item => item.branch === branch);
  assert.equal((await candidates()).id, null);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * DAY });
  await update({ ...defaults, merged: false, inactive: false, unchanged: true });
  const unchanged = await candidates();
  assert.equal(row(unchanged, 'safe').rule, 'unchanged');
  assert.equal(row(unchanged, 'not-pushed').rule, undefined);
  await update({ ...defaults, merged: false });
  assert.equal(row(await candidates(), 'safe').rule, 'inactive');
  await update(defaults);
  const preview = await candidates();
  assert.ok(preview.id);
  assert.equal(preview.scanned, 5);
  assert.equal(preview.truncated, false);
  assert.deepEqual(row(preview, 'safe').reasons, []);
  assert.equal(row(preview, 'safe').rule, 'merged');
  assert.match(row(preview, 'develop').reasons.join(' '), /ветка проекта/);
  assert.match(row(preview, 'not-pushed').reasons.join(' '), /удалённых/);
  assert.equal(fs.existsSync(safe), true);

  await update({ ...defaults, days: 7 });
  await update(defaults);
  const changed = await h.api('POST', applyPath, { id: preview.id });
  assert.equal(changed.status, 200);
  assert.match(row(changed.body, 'safe').reasons[0], /Правила/);
  assert.equal(fs.existsSync(safe), true);

  const ageCheck = await candidates();
  const matureAt = Date.now();
  t.mock.timers.setTime(matureAt - 2 * DAY);
  const tooYoung = await h.api('POST', applyPath, { id: ageCheck.id });
  assert.match(row(tooYoung.body, 'safe').reasons.join(' '), /Срок хранения/);
  assert.equal(fs.existsSync(safe), true);
  t.mock.timers.setTime(matureAt);

  const next = await candidates();
  let release;
  let entered;
  const enteredLock = new Promise(resolve => { entered = resolve; });
  const lock = removeCheckedWorktree(repo, racing, () => new Promise(resolve => { release = resolve; entered(); }));
  await enteredLock;
  const send = () => h.api('POST', applyPath, { id: next.id });
  const a = send();
  const b = send();
  try { fs.writeFileSync(path.join(racing, 'arrived.txt'), 'new work'); }
  finally { release(false); }
  assert.equal(await lock, false);
  const [first, repeat] = await Promise.all([a, b]);
  assert.deepEqual(first.body, repeat.body);
  assert.equal(row(first.body, 'safe').outcome, 'removed');
  assert.equal(row(first.body, 'racing').outcome, 'skipped');
  assert.equal(fs.existsSync(safe), false);
  assert.equal(fs.readFileSync(path.join(racing, 'arrived.txt'), 'utf8'), 'new work');
  for (const dir of [develop, local]) assert.equal(fs.existsSync(dir), true);
  assert.match(gitIn(repo, 'rev-parse', 'refs/heads/safe'), /^[a-f0-9]+$/);
});

test('hourly maintenance removes only mature trees after explicit enablement', async t => {
  const realInterval = globalThis.setInterval;
  let hourly;
  t.mock.method(globalThis, 'setInterval', (callback, delay, ...args) => {
    if (delay === HOUR) hourly = callback;
    return realInterval(callback, delay, ...args);
  });
  const { h, tree, candidates, update, workspaceId } = await harness(t, { openSpawner: () => ({ pid: 1, on() {}, unref() {} }) });
  assert.ok(hourly);
  const safe = await tree('unused');
  const protectedTree = await tree('protected');
  const external = await tree('external-editor');
  const openTask = await tree('open-task');
  const task = await h.api('POST', '/api/tasks', { title: 'Unfinished synthetic task', workspaceId });
  assert.equal(task.status, 200);
  const linked = await h.api('PATCH', '/api/tasks/' + task.body.id, { branch: 'open-task' });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.branch, 'open-task');
  assert.equal((await h.api('POST', '/api/open', { target: 'ide', cwd: external })).status, 200);
  const chat = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: safe });
  assert.equal(chat.status, 200);
  assert.equal((await h.api('PATCH', '/api/worktrees/meta', { path: protectedTree, pinned: true })).status, 200);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * DAY });
  await hourly();
  assert.equal(fs.existsSync(safe), true);
  const enabled = await update({ ...defaults, enabled: true });
  assert.equal(enabled.nextRunAt, Date.now() + HOUR);
  assert.equal((await candidates()).rows.find(item => item.branch === 'unused').reasons.length, 0);
  t.mock.timers.tick(HOUR - 1);
  await hourly();
  assert.equal(fs.existsSync(safe), true);
  t.mock.timers.tick(1);
  hourly();
  const summary = await waitFor(async () => {
    const { body } = await h.api('GET', policyPath);
    return body.lastRunAt && !body.running && body;
  }, { what: 'hourly cleanup completed' });
  assert.equal(summary.lastRemoved, 1);
  assert.equal(summary.lastSkipped, 3);
  assert.equal(summary.nextRunAt, Date.now() + HOUR);
  assert.equal(fs.existsSync(safe), false);
  assert.equal(fs.existsSync(protectedTree), true);
  assert.equal(fs.existsSync(external), true);
  assert.equal(fs.existsSync(openTask), true);
  const savedChat = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.body.id);
  assert.ok(savedChat && !savedChat.archived);
  assert.equal((await update(defaults)).nextRunAt, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).worktreeRetention.rules.enabled, false);
});

test('hourly retention handles save failures and fences a disabled in-flight scan', async t => {
  t.mock.method(console, 'error', () => {});
  const store = { db: {}, commitDb() {} };
  let time = Date.now();
  let calls = 0;
  let release;
  const retention = createWorktreeRetention({
    store, now: () => time,
    cleanup: { cleanDue: async ({ current }) => {
      calls++;
      await new Promise(resolve => { release = resolve; });
      assert.equal(current(), false);
      return { rows: [] };
    } },
  });
  retention.update({ ...defaults, enabled: true });
  time += HOUR;
  store.commitDb = () => { throw new Error('injected write failure'); };
  await assert.doesNotReject(retention.runDue());
  assert.equal(calls, 0);
  assert.equal(retention.view().running, false);
  assert.equal(retention.view().lastRunAt, null);

  store.commitDb = () => {};
  const due = retention.runDue();
  assert.equal(calls, 1);
  retention.update(defaults);
  store.commitDb = () => { throw new Error('injected final write failure'); };
  release();
  await assert.doesNotReject(due);
  assert.equal(retention.view().running, false);
  assert.equal(retention.view().nextRunAt, null);
  await assert.doesNotReject(retention.runDue());
  assert.equal(calls, 1);
});
