import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const root = tmpDir();
let h;
const projects = {};
const preview = (rows, operation = 'remove') => h.api('POST', '/api/worktrees/cleanup/preview', { rows, operation });
const apply = (id) => h.api('POST', '/api/worktrees/cleanup/apply', { id });
const state = async () => (await h.api('GET', '/api/state')).body;

before(async () => {
  h = await startTestServer({ git: { defaultBase: 'develop' } });
  for (const name of ['alpha', 'beta', 'gamma']) {
    const repo = path.join(root, name);
    makeRepo(repo);
    gitIn(repo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
    const ws = (await h.api('POST', '/api/workspaces', { path: repo, name })).body;
    projects[name] = { repo, workspaceId: ws.id };
  }
});
after(async () => { await h?.close(); rmrf(root); });

async function tree(project, branch) {
  const { workspaceId } = projects[project];
  const result = await h.api('POST', `/api/workspaces/${workspaceId}/worktrees`, { name: branch, base: 'develop' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return { workspaceId, path: result.body.path };
}

test('bulk removes only confirmed rows, keeps branch and history, and repeats without deleting again', async () => {
  const safe = await tree('alpha', 'cleanup-safe');
  const dirty = await tree('beta', 'cleanup-staged');
  fs.writeFileSync(path.join(dirty.path, 'new.txt'), 'staged');
  gitIn(dirty.path, 'add', 'new.txt');
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: safe.path, prompt: 'Сохрани историю очистки' })).body;
  await waitFor(async () => (await state()).sessions.some((s) => s.id === chat.id && s.status === 'idle' && !s.turnClosing), { what: 'chat done' });
  const original = (await h.api('GET', `/api/sessions/${chat.id}/messages`)).body;
  const p = await preview([safe, dirty, { workspaceId: projects.alpha.workspaceId, path: projects.alpha.repo }]);
  assert.equal(p.status, 200);
  assert.deepEqual(p.body.rows.map((r) => r.reasons.length), [0, 1, 1]);
  assert.match(p.body.rows[1].reasons[0], /индексе/);
  assert.match(p.body.rows[2].reasons[0], /Основная/);
  const once = await apply(p.body.id);
  assert.deepEqual(once.body.rows.map((r) => r.outcome), ['removed', 'skipped', 'skipped']);
  assert.deepEqual((await apply(p.body.id)).body, once.body);
  assert.equal(fs.existsSync(safe.path), false);
  assert.match(gitIn(projects.alpha.repo, 'rev-parse', '--verify', 'refs/heads/cleanup-safe'), /^[a-f0-9]+/);
  assert.ok(fs.existsSync(path.join(dirty.path, 'new.txt')));
  assert.deepEqual((await h.api('GET', `/api/sessions/${chat.id}/messages`)).body, original);
  assert.equal((await state()).sessions.find((s) => s.id === chat.id)?.archived, true);
});

test('apply rechecks drift, reports partial failure and preserves a successful row on retry', async () => {
  const vanished = await tree('gamma', 'cleanup-unregistered-project');
  const safe = await tree('alpha', 'cleanup-partial-safe');
  const drift = await tree('beta', 'cleanup-drift');
  const p = await preview([vanished, safe, drift]);
  assert.deepEqual(p.body.rows.map((r) => r.reasons.length), [0, 0, 0]);
  await h.api('DELETE', `/api/workspaces/${vanished.workspaceId}`);
  fs.writeFileSync(path.join(drift.path, 'untracked.txt'), 'arrived after preview');
  const [a, b] = await Promise.all([apply(p.body.id), apply(p.body.id)]);
  assert.deepEqual(a.body.rows.map((r) => r.outcome), ['failed', 'removed', 'skipped']);
  assert.deepEqual(a.body, b.body);
  assert.equal(fs.existsSync(safe.path), false);
  assert.ok(fs.existsSync(vanished.path));
  assert.ok(fs.existsSync(path.join(drift.path, 'untracked.txt')));
});

test('refuses pinned trees, active work and unpushed or unintegrated commits, while sleep keeps files', async () => {
  const pinned = await tree('alpha', 'cleanup-pinned');
  const unmerged = await tree('beta', 'cleanup-diverged');
  const waiting = await tree('alpha', 'cleanup-waiting');
  const terminal = await tree('beta', 'cleanup-terminal');
  const ignored = await tree('alpha', 'cleanup-ignored');
  await h.api('PATCH', '/api/worktrees/meta', { path: pinned.path, pinned: true });
  gitIn(unmerged.path, 'commit', '--allow-empty', '-qm', 'Not integrated or pushed');
  fs.writeFileSync(path.join(ignored.path, 'ignored.txt'), 'must survive');
  fs.appendFileSync(path.join(projects.alpha.repo, '.git', 'info', 'exclude'), '\nignored.txt\n');
  const asked = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: waiting.path, prompt: '#ask Где продолжить? | здесь | позже' })).body;
  await waitFor(async () => (await state()).sessions.some((s) => s.id === asked.id && s.waitingFor === 'answer'), { what: 'open question' });
  const shell = await h.api('POST', '/api/sessions', { kind: 'terminal', cwd: terminal.path });
  assert.equal(shell.status, 200);
  const p = await preview([pinned, unmerged, waiting, terminal, ignored]);
  assert.deepEqual(p.body.rows.map((r) => !!r.reasons.length), [true, true, true, true, true]);
  assert.match(p.body.rows[0].reasons.join(' '), /закреплено/);
  assert.match(p.body.rows[1].reasons.join(' '), /вошли.*удалённых/);
  assert.match(p.body.rows[2].reasons.join(' '), /ожидание/);
  assert.match(p.body.rows[3].reasons.join(' '), /терминал/);
  assert.match(p.body.rows[4].reasons.join(' '), /игнорируемые/);
  const hidden = await preview([unmerged, ignored, waiting, terminal], 'sleep');
  const result = await apply(hidden.body.id);
  assert.deepEqual(result.body.rows.map((r) => r.outcome), ['hidden', 'hidden', 'skipped', 'skipped']);
  assert.ok(fs.existsSync(path.join(ignored.path, 'ignored.txt')));
  assert.ok(fs.existsSync(unmerged.path));
  assert.equal((await state()).sessions.find((s) => s.id === asked.id)?.waitingFor, 'answer');
  await h.api('POST', `/api/sessions/${shell.body.id}/stop`);
});

test('unmerged commit is protected, then a confirmed merge clears the warning', async () => {
  const row = await tree('alpha', 'local-work-protected');
  const repo = projects.alpha.repo;
  fs.writeFileSync(path.join(row.path, 'feature.txt'), 'new change');
  gitIn(row.path, 'add', 'feature.txt');
  gitIn(row.path, 'commit', '-qm', 'Test worktree retention');
  const pending = (await preview([row])).body;
  assert.ok(pending.rows[0].reasons.some(r => r.includes('develop')));
  assert.equal((await apply(pending.id)).body.rows[0].outcome, 'skipped');
  const metadata = async () => (await h.api('GET', '/api/workspaces/' + row.workspaceId + '/worktrees')).body
    .find(w => path.resolve(w.path) === path.resolve(row.path)).meta;
  assert.equal((await metadata()).lastError.op, 'protected');
  assert.ok(fs.existsSync(path.join(row.path, 'feature.txt')));
  gitIn(repo, 'merge', '--ff-only', 'local-work-protected');
  gitIn(repo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  const ready = (await preview([row])).body;
  assert.deepEqual(ready.rows[0].reasons, []);
  assert.equal((await metadata()).lastError, undefined);
});
