import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { addWorktree } from '../server/git.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('worktree creation records the selected start and does not infer a ref for a pinned commit', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const repo = makeRepo(path.join(root, 'repo'));
  const initial = gitIn(repo, 'rev-parse', 'HEAD');
  const fromHead = await addWorktree(repo, { branch: 'from-head' });
  assert.deepEqual(fromHead.createdFrom, { ref: 'refs/heads/develop', commit: initial });
  gitIn(repo, 'commit', '--allow-empty', '-qm', 'Advance develop');
  const pinned = await addWorktree(repo, { branch: 'pinned', start: initial });
  assert.equal(pinned.head, initial);
  assert.deepEqual(pinned.createdFrom, { ref: '', commit: initial });

  const selected = await addWorktree(repo, { branch: 'selected', start: initial, startRef: 'refs/heads/develop' });
  assert.deepEqual(selected.createdFrom, fromHead.createdFrom);
  const reused = await addWorktree(repo, { branch: 'pinned', start: 'HEAD' });
  assert.equal(reused.path, pinned.path);
  assert.equal(reused.createdFrom, undefined);
  await assert.rejects(addWorktree(repo, { branch: 'pinned', start: initial, requireNew: true }), { status: 409 });

  gitIn(repo, 'branch', 'existing', initial);
  const existing = await addWorktree(repo, { branch: 'existing', start: gitIn(repo, 'rev-parse', 'HEAD') });
  assert.deepEqual(existing.createdFrom, { ref: '', commit: initial });
  gitIn(repo, 'switch', '-q', '--detach', initial);
  const detached = await addWorktree(repo, { branch: 'from-detached' });
  assert.deepEqual(detached.createdFrom, { ref: '', commit: initial });
});

test('a plan retry preserves both checkout origins without authorizing unchanged-tree cleanup', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const initial = gitIn(repo, 'rev-parse', 'HEAD');
  const h = await startTestServer({ workspaces: { root, repos: [repo] },
    orchestration: { smartFeatures: { context: false, advice: false, skills: false, followThrough: false } },
    agents: { mock: { userHooks: false, spawnGapMs: 0 } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { id: workspaceId } = (await state()).workspaces.find(ws => ws.isGit);
  const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, approvalMode: 'auto',
    prompt: 'Prepare a report. #hang 60000' });
  const tool = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': owner.id });
  const planNode = async () => (await tool('plan_status', {})).body.nodes[0];
  const tree = async cwd => (await h.api('GET', '/api/worktrees/info?' + new URLSearchParams({ path: cwd }))).body;
  const submitted = await tool('submit_plan', { scopeFromNodes: true, nodes: [{ id: 'writer', workspaceId,
    goal: 'Write a report #fail', acceptance: ['report'], access: 'write', writePaths: ['report.md'] }] });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const first = await waitFor(async () => { const node = await planNode(); return node.retryable && node; });
  const worker = async node => (await state()).sessions.find(s => s.id === node.sessionId);
  const previous = await worker(first);
  assert.match(path.basename(previous.cwd), /^plan-/);
  assert.deepEqual((await tree(previous.cwd)).meta.createdFrom, { ref: '', commit: initial });
  gitIn(previous.cwd, 'commit', '--allow-empty', '-qm', 'Advance first attempt');
  const changed = await tree(previous.cwd);
  assert.notEqual(changed.head, initial);
  assert.equal(changed.meta.createdFrom.commit, initial);

  const retried = await tool('retry_plan_nodes', { revision: 1, node_ids: ['writer'] });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  const next = await waitFor(async () => {
    const node = await planNode();
    return node.state === 'failed' && node.sessionId !== first.sessionId && node;
  });
  const replacement = await worker(next);
  assert.match(replacement.branch, /-r2$/);
  assert.equal(next.taskId, first.taskId);
  const current = await tree(replacement.cwd);
  assert.equal(current.head, initial);
  assert.deepEqual(current.meta.createdFrom, { ref: 'refs/heads/develop', commit: initial });
  assert.equal(current.taskId, first.taskId);
  assert.equal((await tree(previous.cwd)).head, changed.head);
  assert.equal((await tree(previous.cwd)).meta.createdFrom.commit, initial);
  h.srv.flush();
  const db = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8'));
  assert.equal(Object.values(db.worktreeMeta).filter(meta => meta.checkoutOrigin?.commit === initial).length, 2);
  assert.ok(Object.values(db.worktreeMeta).every(meta => !meta.createdFrom));

  const saved = await h.api('PUT', '/api/worktrees/cleanup/policy',
    { enabled: false, days: 5, merged: false, inactive: false, unchanged: true, includeAgentTrees: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const candidates = await h.api('POST', '/api/worktrees/cleanup/candidates', {});
  assert.equal(candidates.status, 200, JSON.stringify(candidates.body));
  const row = candidates.body.rows.find(row => row.path === replacement.cwd);
  assert.ok(row);
  assert.equal(row.rule, undefined);
  assert.ok(row.reasons.includes('Нет подходящего правила очистки'));

  gitIn(repo, 'worktree', 'move', replacement.cwd, path.join(root, 'retained'));
  gitIn(repo, 'worktree', 'add', '-qb', 'external', replacement.cwd);
  const external = await tree(replacement.cwd);
  assert.equal(external.createdBy, 'external');
  assert.equal(external.meta.createdFrom, undefined);
});
