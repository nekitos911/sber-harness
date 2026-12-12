import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir } from './helpers.js';

test('one project summary probes only its Git tree, plain projects and temporary folders keep different rights', async t => {
  const root = tmpDir('project-list-');
  const repos = Array.from({ length: 30 }, (_, i) => path.join(root, 'repo-' + i));
  for (const dir of repos) {
    fs.mkdirSync(dir);
    gitIn(dir, 'init', '-q', '-b', 'develop');
  }
  const h = await startTestServer({ workspaces: { root, repos } });
  t.after(async () => { await h.close(); rmrf(root); });
  const workspaces = (await h.api('GET', '/api/state')).body.workspaces;
  const selected = workspaces.find(w => w.path === repos[22]);
  const read = id => h.api('GET', '/api/projects/settings?workspaceId=' + encodeURIComponent(id));
  const old = process.env.GIT_TRACE2_EVENT;
  const trace = path.join(root, 'git.jsonl');
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    const r = await read(selected.id);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.projects.map(p => p.id), [selected.id]);
    const visits = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
      .filter(e => e.event === 'def_repo').map(e => path.normalize(e.worktree));
    assert.deepEqual([...new Set(visits)], [selected.path]);
  } finally {
    if (old === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = old;
  }
  const dir = path.join(root, 'notes');
  fs.mkdirSync(dir);
  const folder = (await h.api('POST', '/api/workspaces', { path: dir, kind: 'folder' })).body;
  assert.equal((await read(folder.id)).status, 404);
  assert.equal((await read(workspaces.find(w => w.kind === 'root').id)).status, 404);
  assert.equal((await read('unknown')).status, 404);
  const check = () => h.api('POST', '/api/checks/run', { workspaceId: folder.id, command: 'node -e "0"' });
  assert.equal((await check()).status, 404);
  const project = (await h.api('POST', '/api/workspaces', { path: dir })).body;
  assert.equal(project.id, folder.id);
  assert.equal(project.isGit, false);
  assert.deepEqual((await read(project.id)).body.projects.map(p => p.id), [project.id]);
  const update = await h.api('PUT', '/api/settings', { orchestration: { workAreaByWorkspace: { [project.id]: 'docs' } } });
  assert.equal(update.body.orchestration.workAreaByWorkspace[project.id], 'docs');
  assert.equal((await check()).body.ok, true);
});

test('project settings inspect real repositories without running checks, and persist and clear overrides', async (t) => {
  const root = tmpDir();
  const alpha = makeRepo(path.join(root, 'alpha'));
  const beta = makeRepo(path.join(root, 'beta'));
  gitIn(alpha, 'branch', '-m', 'trunk');
  gitIn(beta, 'branch', '-m', 'release');
  gitIn(alpha, 'switch', '-c', 'other');
  gitIn(alpha, 'commit', '--allow-empty', '-m', 'Different base');
  gitIn(alpha, 'switch', 'trunk');
  gitIn(alpha, 'update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  gitIn(alpha, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  const marker = path.join(root, 'check-ran');
  fs.writeFileSync(path.join(alpha, 'check.cjs'), `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'checked');\n`);
  fs.writeFileSync(path.join(alpha, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }));
  const h = await startTestServer({ workspaces: { root, repos: ['alpha', 'beta'] }, git: { defaultBase: 'global' } });
  t.after(async () => { await h.close(); rmrf(root); });
  const read = async () => {
    const res = await h.api('GET', '/api/projects/settings');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.projects;
  };
  const [a, b] = await read();
  assert.equal(a.base.effective, 'trunk');
  assert.equal(a.base.source, 'remote');
  assert.equal(b.base.effective, 'release');
  assert.equal(a.check.discovered, 'npm test');
  assert.equal(a.check.lastRun, null);
  assert.equal(fs.existsSync(marker), false);
  assert.equal((await h.api('POST', '/api/tasks', { title: 'Alpha', workspaceId: a.id })).body.targets[0], 'trunk');
  assert.equal((await h.api('POST', '/api/tasks', { title: 'Beta', workspaceId: b.id })).body.targets[0], 'release');
  const unassigned = (await h.api('POST', '/api/tasks', { title: 'No repo' })).body;
  assert.equal(unassigned.targets[0], 'global');
  const patch = await h.api('PUT', '/api/settings', { git: { baseByWorkspace: { [a.id]: 'other' } }, checks: { byWorkspace: { [a.id]: 'node check.cjs' } } });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));
  assert.equal((await read())[0].base.effective, 'other');
  assert.equal((await h.api('POST', '/api/tasks', { title: 'Alpha override', workspaceId: a.id })).body.targets[0], 'other');
  const started = await h.api('POST', `/api/tasks/${unassigned.id}/start`, { workspaceId: a.id, agent: 'mock' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(gitIn(started.body.cwd, 'rev-parse', 'HEAD'), gitIn(alpha, 'rev-parse', 'other'));
  assert.deepEqual((await h.api('GET', '/api/state')).body.tasks.find((task) => task.id === unassigned.id).targets, ['other']);
  h.srv.flush();
  const savedPrefs = () => JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).prefs;
  assert.equal(savedPrefs().baseByWorkspace[a.id], 'other');
  assert.equal(savedPrefs().checksByWorkspace[a.id], 'node check.cjs');
  assert.equal((await h.api('POST', '/api/checks/run', { workspaceId: a.id })).body.ok, true);
  assert.equal((await read())[0].check.lastRun.command, 'node check.cjs');
  assert.equal((await read())[0].check.lastRun.head, gitIn(alpha, 'rev-parse', 'HEAD'));
  assert.equal((await h.api('PUT', '/api/settings', { git: { baseByWorkspace: { [a.id]: null } }, checks: { byWorkspace: { [a.id]: null } } })).status, 200);
  const cleared = (await read())[0];
  assert.equal(cleared.base.effective, 'trunk');
  assert.equal(cleared.check.effective, 'npm test');
  assert.equal(cleared.check.lastRun.command, 'node check.cjs');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'checked');
  h.srv.flush();
  assert.equal(savedPrefs().baseByWorkspace[a.id], undefined);
  assert.equal(savedPrefs().checksByWorkspace[a.id], undefined);
  const discovered = await h.api('POST', '/api/checks/run', { workspaceId: a.id });
  assert.equal(discovered.body.command, 'npm test');
  assert.equal((await read())[0].check.lastRun.command, 'npm test');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'checkedchecked');
});

test('direct Git commits honor a project pre-commit hook', async (t) => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'hook-project'));
  const hook = path.join(repo, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\necho project-hook-rejected >&2\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(repo, 'README.md'), 'updated\n');
  const head = gitIn(repo, 'rev-parse', 'HEAD');
  const h = await startTestServer({ workspaces: { root, repos: ['hook-project'] }, git: { via: 'harness' } });
  t.after(async () => { await h.close(); rmrf(root); });
  const result = await h.api('POST', '/api/git/commit', { cwd: repo, message: 'Test hook', paths: ['README.md'] });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /project-hook-rejected/);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), head);
});

test('board saves existing ambiguous rules without admitting new ambiguous assignments', async (t) => {
  const columns = [
    { status: 'todo', label: 'К работе', trackerStatuses: ['Existing'], customRule: 'keep' },
    { status: 'review', label: 'Проверка', trackerStatuses: ['Existing', 'Review'] },
  ];
  const h = await startTestServer({ board: { columns }, integrations: { tasks: { statusMap: { Existing: 'done' } } } });
  t.after(() => h.close());
  const renamed = [{ ...columns[0], label: 'Новые' }, columns[1]];
  assert.equal((await h.api('PUT', '/api/settings', { board: { columns: renamed } })).status, 200);
  const conflicting = [{ ...renamed[0], trackerStatuses: ['Existing', 'Review'] }, renamed[1]];
  assert.equal((await h.api('PUT', '/api/settings', { board: { columns: conflicting } })).status, 400);
  const moved = [{ ...renamed[0], trackerStatuses: ['Review'] }, { ...renamed[1], trackerStatuses: ['Existing'] }];
  assert.equal((await h.api('PUT', '/api/settings', { board: { columns: moved } })).status, 200);
  const view = (await h.api('GET', '/api/settings')).body;
  assert.equal(view.board.columns[0].customRule, 'keep');
  assert.equal(view.integrations.tasks.statusMap.Existing, 'done');
});
