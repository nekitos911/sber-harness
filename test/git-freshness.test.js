import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as git from '../server/git.js';
import { listedPlanPulls } from '../server/integrations/pr.js';
import { gitIn, makeRepo, rmrf, tmpDir, startTestServer, waitFor } from './helpers.js';

function staleRepo(t) {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const origin = makeRepo(path.join(dir, 'upstream'));
  const repo = path.join(dir, 'project');
  gitIn(dir, 'clone', '-q', origin, repo);
  const initial = gitIn(repo, 'rev-parse', 'HEAD');
  const advance = () => {
    fs.appendFileSync(path.join(origin, 'README.md'), 'next\n');
    gitIn(origin, 'commit', '-qam', 'next');
    return gitIn(origin, 'rev-parse', 'HEAD');
  };
  return { origin, repo, initial, advance, latest: advance() };
}

test('auto-fetch starts a new worktree from the verified remote tip, preserving a dirty primary, local refs and FETCH_HEAD', async t => {
  const { repo, origin, latest, initial } = staleRepo(t);
  gitIn(origin, 'branch', 'irrelevant');
  const fetchHead = path.join(repo, '.git', 'FETCH_HEAD');
  fs.writeFileSync(fetchHead, 'other work');
  fs.writeFileSync(path.join(repo, 'README.md'), 'local edit');
  const opts = { projectBase: 'develop', autoFetch: 'create' };
  const fresh = await git.addWorktree(repo, { ...opts, branch: 'new/fresh' });
  assert.equal(fresh.head, latest);
  assert.deepEqual(fresh.createdFrom, { ref: 'refs/remotes/origin/develop', commit: latest });
  assert.equal(fresh.freshness.state, 'verified');
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  assert.equal(gitIn(repo, 'rev-parse', 'origin/develop'), latest);
  assert.equal(await git.startPoint(repo, 'develop', true, 'active'), 'refs/remotes/origin/develop');
  assert.equal(await git.startPoint(repo, 'develop', true, 'off'), 'refs/heads/develop');
  assert.equal((await git.branchDiff(fresh.path, 'develop', undefined, 'active')).diff, '');
  assert.equal(gitIn(fresh.path, 'for-each-ref', '--format=%(upstream)', 'refs/heads/new/fresh'), '');
  assert.equal(await git.resolveCommit(repo, 'refs/remotes/origin/irrelevant'), null);
  assert.equal(fs.readFileSync(fetchHead, 'utf8'), 'other work');
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'local edit');
  const explicit = await git.addWorktree(repo, { ...opts, branch: 'new/pinned', start: initial });
  assert.equal(explicit.head, initial);
  assert.equal(explicit.freshness, undefined);
  assert.equal((await git.addWorktree(repo, { ...opts, branch: 'new/here', start: 'HEAD' })).head, initial);
});

test('an offline origin warns and uses the cached remote, without mislabelling a deleted branch as current', async t => {
  const { repo, origin, latest } = staleRepo(t);
  gitIn(repo, 'fetch', '-q', 'origin');
  gitIn(origin, 'branch', '-m', 'renamed');
  const gone = await git.freshBase(repo, 'develop');
  assert.equal(gone.state, 'missing');
  assert.equal(gone.head, latest);
  gitIn(repo, 'remote', 'set-url', 'origin', path.join(repo, 'missing'));
  const offline = await git.addWorktree(repo, { branch: 'topic', projectBase: 'develop', autoFetch: 'active' });
  assert.equal(offline.head, latest);
  assert.equal(offline.freshness.state, 'offline');
  gitIn(repo, 'branch', '-r', '-D', 'origin/develop');
  assert.equal((await git.freshBase(repo, 'develop')).ref, 'refs/heads/develop');
  gitIn(repo, 'remote', 'remove', 'origin');
  assert.equal((await git.freshBase(repo, 'develop')).state, 'local');
  await assert.rejects(git.freshBase(repo, 'a:b'), { status: 400 });
});

test('the setting is opt-in. A fast-forward needs the same clean idle checkout and the reviewed remote SHA', async t => {
  const { repo, latest, initial, advance } = staleRepo(t);
  const { api, close } = await startTestServer();
  t.after(close);
  const ws = (await api('POST', '/api/workspaces', { path: repo })).body;
  assert.equal((await api('GET', '/api/settings')).body.git.autoFetch, 'off');
  const automatic = () => api('POST', '/api/git/compare', { cwd: repo, branch: 'develop', automatic: true });
  assert.equal((await automatic()).status, 409);
  const local = (await api('POST', '/api/workspaces/' + ws.id + '/worktrees', { name: 'local' })).body;
  assert.equal(local.head, initial);
  assert.equal(gitIn(repo, 'rev-parse', 'origin/develop'), initial);
  assert.equal((await api('PUT', '/api/settings', { git: { autoFetch: true } })).status, 400);
  const enabled = await api('PUT', '/api/settings', { git: { autoFetch: 'active' } });
  assert.equal(enabled.body.git.autoFetch, 'active');
  assert.equal((await automatic()).body.current.head, latest);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  const sync = () => api('POST', '/api/git/freshness', { cwd: repo, branch: 'develop' });
  const result = await sync();
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.current.behind, 1);
  assert.equal(result.body.current.ahead, 0);
  assert.equal(result.body.current.head, latest);
  assert.equal(result.body.head, initial);
  const update = target => api('POST', '/api/git/fast-forward', { cwd: repo, branch: 'develop', head: initial, target });
  const file = path.join(repo, 'new.txt');
  fs.writeFileSync(file, 'work');
  assert.equal((await update(latest)).status, 409);
  fs.unlinkSync(file);
  const next = advance();
  assert.equal((await update(latest)).status, 409);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  assert.equal((await sync()).body.current.behind, 2);
  assert.equal((await update(next)).status, 200);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), next);
  assert.equal((await update(next)).status, 409);
});

test('compare and reconcile files already delivered outside Git without touching unrelated edits', async t => {
  const { repo, origin, initial } = staleRepo(t);
  const extra = 'часть 2.bin';
  fs.writeFileSync(path.join(origin, extra), Buffer.from([0, 128, 255]));
  gitIn(origin, 'add', extra);
  gitIn(origin, 'commit', '-qm', 'binary');
  const target = gitIn(origin, 'rev-parse', 'HEAD');
  const { api, close } = await startTestServer();
  t.after(close);
  await api('POST', '/api/workspaces', { path: repo });
  const request = { cwd: repo, branch: 'develop' };
  const compare = () => api('POST', '/api/git/compare', request);
  const sync = () => api('POST', '/api/git/fast-forward', { ...request, head: initial, target, alignOnly: true });
  const file = path.join(repo, 'README.md');
  fs.writeFileSync(file, 'local');
  fs.writeFileSync(path.join(repo, 'notes.txt'), 'preserve');
  fs.copyFileSync(path.join(origin, extra), path.join(repo, extra));
  const index = path.join(repo, '.git', 'index');
  const originalIndex = fs.readFileSync(index);
  const info = await compare();
  assert.equal(info.status, 200, JSON.stringify(info.body));
  assert.equal(info.body.current.behind, 2);
  assert.deepEqual(info.body.same, [extra]);
  assert.deepEqual(info.body.localOnly, ['notes.txt']);
  assert.deepEqual(info.body.different, ['README.md']);
  assert.equal(info.body.canAlign, false);
  assert.deepEqual(fs.readFileSync(index), originalIndex);
  assert.equal((await sync()).status, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), 'local');
  fs.copyFileSync(path.join(origin, 'README.md'), file);
  const preview = (await compare()).body;
  assert.equal(preview.canAlign, true);
  assert.equal(preview.incoming.length, 2);
  fs.writeFileSync(file, 'edit after preview');
  assert.equal((await sync()).status, 409);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  fs.copyFileSync(path.join(origin, 'README.md'), file);
  gitIn(repo, 'add', 'notes.txt');
  assert.equal((await sync()).status, 409);
  assert.equal(gitIn(repo, 'diff', '--cached', '--name-only'), 'notes.txt');
  gitIn(repo, 'restore', '--staged', 'notes.txt');
  const aligned = await sync();
  assert.equal(aligned.status, 200, JSON.stringify(aligned.body));
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), target);
  assert.equal(gitIn(repo, 'status', '--porcelain'), '?? notes.txt');
  assert.equal(fs.readFileSync(path.join(repo, 'notes.txt'), 'utf8'), 'preserve');
  assert.deepEqual(fs.readFileSync(path.join(repo, extra)), Buffer.from([0, 128, 255]));
});

test('a stale preview, different server path or hidden index flag cannot authorize alignment', async t => {
  const { repo, initial, origin, latest, advance } = staleRepo(t);
  const options = { branch: 'develop', head: initial, target: latest, alignOnly: true };
  const apply = () => git.fastForward(repo, options, () => {});
  const file = path.join(repo, 'README.md');
  fs.copyFileSync(path.join(origin, 'README.md'), file);
  assert.equal((await git.compareCheckout(repo, options)).canAlign, true);
  gitIn(repo, 'update-index', '--assume-unchanged', 'README.md');
  assert.equal((await git.compareCheckout(repo, options)).canAlign, false);
  await assert.rejects(apply, { status: 409 });
  gitIn(repo, 'update-index', '--no-assume-unchanged', 'README.md');
  await assert.rejects(git.fastForward(repo, options, () => { throw new Error('busy'); }), /busy/);
  advance();
  await assert.rejects(apply, { status: 409 });
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  assert.equal(gitIn(repo, 'diff', '--cached', '--name-only'), '');
  assert.equal(fs.existsSync(path.join(repo, '.git', 'index.lock')), false);
  gitIn(repo, 'remote', 'set-url', 'origin', path.join(repo, 'absent'));
  const offline = await git.compareCheckout(repo, options);
  assert.equal(offline.current.state, 'offline');
  assert.equal(offline.same, undefined);
});

test('a shared-folder plan pins an isolated writer to the fetched project base and not the dirty unrelated checkout', async t => {
  const { repo, latest, initial } = staleRepo(t);
  gitIn(repo, 'switch', '-qc', 'feature/elsewhere');
  fs.writeFileSync(path.join(repo, 'README.md'), 'unfinished');
  const root = path.dirname(repo);
  const h = await startTestServer({ workspaces: { root, repos: [repo] }, git: { autoFetch: 'active' },
    orchestration: { smartFeatures: { context: false, advice: false, skills: false, followThrough: false } },
    agents: { mock: { userHooks: false, spawnGapMs: 0 } } });
  t.after(h.close);
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { id: workspaceId } = (await state()).workspaces.find(ws => ws.path === repo);
  const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, approvalMode: 'auto',
    prompt: 'Prepare a report. #hang 60000' });
  const tool = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': owner.id });
  const submitted = await tool('submit_plan', { scopeFromNodes: true, nodes: [{ id: 'writer', workspaceId,
    goal: 'Write a report #fail', acceptance: ['report'], access: 'write', writePaths: ['report.md'] }] });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const worker = await waitFor(async () => (await state()).sessions.find(s => s.parentId === owner.id && s.plan));
  assert.notEqual(worker.cwd, repo);
  const active = await state();
  assert.equal(active.tasks.length, 0);
  assert.equal(active.sessions.find(s => s.id === owner.id).taskId, null);
  assert.equal(worker.taskId, null);
  assert.match(worker.branch, /^feature\/project-writer/);
  assert.doesNotMatch(worker.title, /\bT-\d+|assignment_/);
  assert.equal((await h.api('POST', '/api/tasks', { title: 'First user card' })).body.id, 'T-1');
  assert.equal(gitIn(worker.cwd, 'rev-parse', 'HEAD'), latest);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'unfinished');
  const messages = (await h.api('GET', '/api/sessions/' + owner.id + '/messages')).body;
  assert.match(JSON.stringify(messages), /origin\/develop/);
  assert.match(JSON.stringify(messages), new RegExp(latest.slice(0, 8)));
  await waitFor(async () => (await state()).sessions.find(s => s.id === owner.id)?.orchestrationPlan?.settledAt);
  const saved = path.join(worker.cwd, 'report.md');
  fs.writeFileSync(saved, 'user result');
  const bound = await h.api('POST', '/api/sessions/' + owner.id + '/task', { ref: 'PROJ-960', rename: true });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.equal(bound.body.task.externalId, 'PROJ-960');
  assert.equal(bound.body.task.branch, 'feature/PROJ-960');
  assert.equal((await state()).sessions.find(s => s.id === worker.id).branch, 'feature/PROJ-960');
  assert.equal(gitIn(worker.cwd, 'rev-parse', 'HEAD'), latest);
  assert.equal(fs.readFileSync(saved, 'utf8'), 'user result');
  const suggest = await h.api('GET', '/api/git/suggest?cwd=' + encodeURIComponent(worker.cwd));
  assert.equal(suggest.body.key, 'PROJ-960');
});

test('a shared-folder PR writer starts at the verified source tip, never the default or a stale checkout', async t => {
  const { repo, origin, initial, latest } = staleRepo(t);
  const root = path.dirname(repo);
  gitIn(origin, 'switch', '-qc', 'feature/contracts');
  fs.writeFileSync(path.join(origin, 'api.yaml'), 'openapi: 3.0.3\n');
  gitIn(origin, 'add', 'api.yaml');
  gitIn(origin, 'commit', '-qm', 'API contract');
  const head = gitIn(origin, 'rev-parse', 'HEAD');
  gitIn(origin, 'update-ref', 'refs/pull/42/head', head);
  const h = await startTestServer({ workspaces: { root, repos: [repo] } });
  t.after(h.close);
  const state = async () => (await h.api('GET', '/api/state')).body;
  const workspaceId = (await state()).workspaces.find(ws => ws.path === repo).id;
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root,
    prompt: 'Document the selected pull requests. #hang 60000' });
  const submit = (index, branch, extra = {}) => h.api('POST', '/api/agent/submit_plan', { scopeFromNodes: true,
    nodes: [{ id: 'dev', workspaceId, sourcePull: { index, branch }, goal: 'Write #fail',
      acceptance: ['Done'], access: 'write', writePaths: ['GUIDE.md'], ...extra }] }, { 'x-harness-session': lead.id });
  const trees = () => gitIn(repo, 'worktree', 'list', '--porcelain');
  const before = trees();
  const fetchHead = path.join(repo, '.git', 'FETCH_HEAD');
  fs.writeFileSync(fetchHead, 'other work');
  assert.equal((await submit(42, 'feature/contracts', { baseRevision: initial })).status, 400);
  assert.equal((await submit(42, 'feature/contracts', { access: 'read' })).status, 400);
  assert.equal((await submit(42, 'bad..branch')).status, 400);
  assert.equal((await submit(42, 'develop')).status, 409);
  assert.equal((await submit(41, 'feature/contracts')).status, 409);
  assert.equal(trees(), before);
  const accepted = await submit(42, 'feature/contracts');
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.body.nodes[0].sourcePull, { index: 42, branch: 'feature/contracts' });
  assert.equal(accepted.body.nodes[0].baseRevision, head);
  const worker = await waitFor(async () => (await state()).sessions.find(s => s.parentId === lead.id && s.plan));
  assert.equal(gitIn(worker.cwd, 'rev-parse', 'HEAD'), head);
  assert.notEqual(head, latest);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  assert.equal(gitIn(repo, 'rev-parse', 'origin/develop'), initial);
  assert.equal(fs.readFileSync(fetchHead, 'utf8'), 'other work');
  assert.equal(fs.readFileSync(path.join(worker.cwd, 'api.yaml'), 'utf8').trim(), 'openapi: 3.0.3');
});

test('PR coverage stops a partial shared plan before dispatch and allows reasoned exclusions', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const origins = path.join(root, 'team');
  fs.mkdirSync(origins);
  const repos = ['first', 'second', 'empty', 'missed', 'partial'].map(name => {
    const source = makeRepo(path.join(origins, name));
    gitIn(source, 'update-ref', 'refs/pull/42/head', 'HEAD');
    const repo = path.join(root, name);
    gitIn(root, 'clone', '-q', source, repo);
    return repo;
  });
  const events = ['first', 'second', 'empty', 'partial'].flatMap(repository => [
    { type: 'tool_use', tool_name: 'mcp__sourcecontrol__git_list_pull_requests', tool_id: repository,
      parameters: { project: 'Team', repository } },
    { type: 'tool_result', tool_id: repository, status: 'success', output: JSON.stringify({
      pulls: repository === 'empty' ? [] : [{ index: 42, state: 'open', head: { name: 'develop' } }],
      pagination: { current_page: 1, total_pages: repository === 'partial' ? 2 : 1 },
    }) },
  ]);
  const command = [process.execPath, '--input-type=module', '-e',
    `for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e));
     await import(${JSON.stringify(new URL('../scripts/mock-agent.js', import.meta.url).href)})`, '--', 'mock-agent'];
  const h = await startTestServer({ agents: { mock: { command } }, workspaces: { root, repos } });
  t.after(h.close);
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const [first, second, empty, missed, partial] = repos.map(repo => workspaces.find(ws => ws.path === repo).id);
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root,
    approvalMode: 'auto', prompt: 'Prepare documentation #hang 60000' });
  await waitFor(async () => (await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body
    .filter(m => m.tool?.name?.endsWith('git_list_pull_requests') && m.tool.status === 'ok').length === 4);
  const writer = workspaceId => ({ id: workspaceId, workspaceId, sourcePull: { index: 42, branch: 'develop' },
    goal: 'Write #fail', access: 'write', writePaths: ['GUIDE.md'], acceptance: ['Done'] });
  const submit = (nodes, pullExclusions) => h.api('POST', '/api/agent/submit_plan', { nodes, scopeFromNodes: true,
    pullExclusions }, { 'x-harness-session': lead.id });
  const rejected = await submit([writer(first)]);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.execution, 'not_executed');
  const { unchecked, omitted } = rejected.body.planAdmission;
  assert.deepEqual(new Set(unchecked.map(r => r.workspaceId)), new Set([missed, partial]));
  assert.ok(!unchecked.some(r => r.workspaceId === empty));
  assert.deepEqual(omitted, [{ workspaceId: second, index: 42, branch: 'develop' }]);
  assert.equal((await state()).sessions.filter(s => s.parentId === lead.id).length, 0);
  const skip = [missed, partial].map(workspaceId => ({ workspaceId, reason: 'Unrelated projects' }));
  assert.equal((await submit([writer(first)], skip)).status, 409);
  const ok = await submit([writer(first), writer(second)], skip);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.nodes.map(n => n.workspaceId), [first, second]);
});

test('PR choices keep repositories separate and ignore incomplete, conflicting or failed observations', () => {
  const tool = { name: 'mcp__sourcecontrol__git_list_pull_requests', input: { project: 'Team', repository: 'one' },
    status: 'ok', output: { pulls: [{ index: 42, state: 'open', head: { name: 'feature/a' } }] } };
  const listed = listedPlanPulls([{}, { tool }, { tool }, ...[
    { status: 'error' }, { mcpIdentityConflict: true }, { unconfirmed: true }, { output: '{' },
    { output: { pulls: [{ ...tool.output.pulls[0], repository: 'one' }] } },
  ].map(change => ({ tool: { ...tool, input: { project: 'Team', repository: 'two' }, ...change } }))]);
  assert.deepEqual([...listed.keys()], ['team/one']);
  assert.deepEqual([...listed.get('team/one').values()], [{ index: 42, branch: 'feature/a' }]);
});

for (const projectBase of [true, false]) test('a shared plan cannot silently choose the project base after listing open PRs, projectBase=' + projectBase, async t => {
  const { repo, origin, latest, initial } = staleRepo(t);
  const root = path.dirname(repo);
  gitIn(origin, 'update-ref', 'refs/pull/42/head', latest);
  const input = { project: path.basename(root), repository: path.basename(origin) };
  const output = JSON.stringify({ pulls: [
    { index: 42, state: 'open', head: { name: 'develop', commit: { hash: latest } } },
    { index: 43, state: 'closed', head: { name: 'stale' } },
  ] });
  const events = [
    { type: 'tool_use', tool_name: 'mcp__sourcecontrol__git_list_pull_requests', tool_id: 'listed', parameters: input },
    { type: 'tool_result', tool_id: 'listed', status: 'success', output },
  ];
  const command = [process.execPath, '--input-type=module', '-e',
    `for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e));
     await import(${JSON.stringify(new URL('../scripts/mock-agent.js', import.meta.url).href)})`, '--', 'mock-agent'];
  const h = await startTestServer({ agents: { mock: { command } }, workspaces: { root, repos: [repo] } });
  t.after(h.close);
  const state = async () => (await h.api('GET', '/api/state')).body;
  const workspaceId = (await state()).workspaces.find(ws => ws.path === repo).id;
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root,
    approvalMode: 'auto', prompt: 'Document these changes #hang 60000' });
  await waitFor(async () => (await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body
    .some(m => m.tool?.name?.endsWith('git_list_pull_requests') && m.tool.status === 'ok'));
  const submit = extra => h.api('POST', '/api/agent/submit_plan', { scopeFromNodes: true,
    nodes: [{ id: 'dev', workspaceId, goal: 'Document this change #fail', access: 'write',
      writePaths: ['GUIDE.md'], acceptance: ['Done'], ...extra }] }, { 'x-harness-session': lead.id });
  const missing = await submit({});
  assert.equal(missing.status, 409);
  assert.equal(missing.body.code, 'ADMISSION_REJECTED');
  assert.equal(missing.body.execution, 'not_executed');
  const sourcePull = { index: 42, branch: 'develop' };
  assert.deepEqual(missing.body.planAdmission.sources, [{ workspaceId, nodeIds: ['dev'], pulls: [sourcePull] }]);
  assert.ok(!(await state()).sessions.some(s => s.parentId === lead.id));
  assert.equal((await submit({ sourcePull, useProjectBase: true })).status, 400);
  const accepted = await submit(projectBase ? { useProjectBase: true } : { sourcePull });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  if (projectBase) assert.equal(accepted.body.nodes[0].sourcePull, undefined);
  else assert.equal(accepted.body.nodes[0].baseRevision, latest);
  const worker = await waitFor(async () => (await state()).sessions.find(s => s.parentId === lead.id && s.plan));
  assert.equal(gitIn(worker.cwd, 'rev-parse', 'HEAD'), projectBase ? initial : latest);
});

for (const missingRef of [false, true]) test('one project with two PRs isolates the same path per writer, retry=' + missingRef, async t => {
  const { repo, origin, latest, initial } = staleRepo(t);
  gitIn(origin, 'branch', 'transition', initial);
  gitIn(origin, 'update-ref', 'refs/pull/42/head', latest);
  if (!missingRef) gitIn(origin, 'update-ref', 'refs/pull/43/head', initial);
  const root = path.dirname(repo);
  const h = await startTestServer({ workspaces: { root, repos: [repo] } });
  t.after(h.close);
  const state = async () => (await h.api('GET', '/api/state')).body;
  const workspaceId = (await state()).workspaces.find(ws => ws.path === repo).id;
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root,
    approvalMode: 'auto', prompt: 'Check the two PRs #hang 60000' });
  const call = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': lead.id });
  const nodes = ['develop', 'transition'].map((branch, i) => ({ id: 'dev' + i, access: 'write', writePaths: ['GUIDE.md'],
    workspaceId, sourcePull: { index: 42 + i, branch }, goal: 'Write #fail', acceptance: ['Done'] }));
  const submit = second => call('submit_plan', { scopeFromNodes: true, nodes: [nodes[0], second] });
  const missing = await submit({ ...nodes[1], sourcePull: undefined, dependencies: ['dev0'] });
  assert.equal(missing.status, 409);
  assert.match(missing.body.error, /sourcePull/);
  assert.equal((await submit({ ...nodes[1], dependencies: ['dev0'] })).status, 409);
  const response = await submit(nodes[1]);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.nodes.map(n => n.sourcePull), nodes.map(n => n.sourcePull));
  assert.deepEqual(response.body.nodes.map(n => n.baseRevision), [latest, missingRef ? undefined : initial]);
  if (missingRef) {
    assert.equal(response.body.nodes[1].state, 'blocked');
    gitIn(origin, 'update-ref', 'refs/pull/43/head', initial);
    const retry = await call('retry_plan_nodes', { revision: 1, node_ids: ['dev1'] });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
  }
  const workers = await waitFor(async () => {
    const list = (await state()).sessions.filter(s => s.parentId === lead.id && s.plan);
    return list.length === 2 && list.sort((a, b) => a.plan.nodeId.localeCompare(b.plan.nodeId));
  }, { timeout: 20000 });
  assert.notEqual(workers[0].cwd, workers[1].cwd);
  assert.deepEqual(workers.map(s => gitIn(s.cwd, 'rev-parse', 'HEAD')), [latest, initial]);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  const status = (await call('plan_status', {})).body;
  assert.deepEqual(status.nodes.map(n => n.sourcePull), nodes.map(n => n.sourcePull));
  assert.deepEqual(status.nodes.map(n => n.baseRevision), [latest, initial]);
  assert.ok(status.nodes.every(n => n.isolated));
});

test('one unverified PR blocks its dependents but not a verified sibling, and can be retried alone', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const repos = [1, 2].map(n => makeRepo(path.join(root, 'project' + n)));
  const origins = repos.map((repo, i) => {
    const origin = path.join(root, 'remote' + i + '.git');
    gitIn(root, 'clone', '-q', '--bare', repo, origin);
    gitIn(repo, 'remote', 'add', 'origin', origin);
    return origin;
  });
  gitIn(origins[0], 'update-ref', 'refs/pull/1/head', 'HEAD');
  const h = await startTestServer({ workspaces: { root, repos } });
  t.after(h.close);
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root,
    approvalMode: 'auto', prompt: 'Check the two projects #hang 60000' });
  const call = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': lead.id });
  const nodes = repos.map((repo, i) => ({ id: 'dev' + i, access: 'write', writePaths: ['GUIDE.md'],
    workspaceId: workspaces.find(ws => ws.path === repo).id, sourcePull: { index: i + 1, branch: 'develop' },
    goal: 'Write #fail', acceptance: ['Done'] }));
  nodes.push({ id: 'review', workspaceId: nodes[1].workspaceId, access: 'read', goal: 'Review', acceptance: ['Reviewed'], dependencies: ['dev1'] });
  const before = gitIn(repos[1], 'worktree', 'list', '--porcelain');
  const resp = await call('submit_plan', { scopeFromNodes: true, nodes });
  assert.equal(resp.status, 200, JSON.stringify(resp.body));
  const plan = async () => (await call('plan_status', {})).body;
  const first = await waitFor(async () => {
    const p = await plan();
    return p.nodes?.[0].sessionId && p.nodes[2].state === 'blocked' && p;
  }, { timeout: 15000 });
  assert.equal(first.nodes[1].state, 'blocked');
  assert.match(first.nodes[1].reason, /PR #2/);
  assert.ok(!first.nodes[1].sessionId && !first.nodes[1].baseRevision);
  assert.equal(gitIn(repos[1], 'worktree', 'list', '--porcelain'), before);
  const stillMissing = await call('retry_plan_nodes', { revision: first.revision, node_ids: ['dev1'] });
  assert.equal(stillMissing.status, 409);
  assert.equal((await plan()).revision, first.revision);
  gitIn(origins[1], 'update-ref', 'refs/pull/2/head', 'HEAD');
  const retry = await call('retry_plan_nodes', { revision: first.revision, node_ids: ['dev1'] });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  const second = await waitFor(async () => {
    const p = await plan();
    return p.nodes?.[1].sessionId && p;
  }, { timeout: 15000 });
  assert.equal(second.nodes[0].sessionId, first.nodes[0].sessionId);
  assert.equal(second.nodes[1].baseRevision, gitIn(origins[1], 'rev-parse', 'HEAD'));
});

test('a plan can use a separate user-selected implementation commit without refreshing it to the newer remote', async t => {
  const { repo, initial } = staleRepo(t);
  const root = path.dirname(repo);
  const h = await startTestServer({ workspaces: { root, repos: [repo] }, git: { autoFetch: 'active' } });
  t.after(h.close);
  const state = async () => (await h.api('GET', '/api/state')).body;
  const workspaceId = (await state()).workspaces.find(ws => ws.path === repo).id;
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root,
    prompt: 'Develop from ' + initial.slice(0, 9) + ' and ignore the later implementation. #hang 60000' });
  const submit = baseRevision => h.api('POST', '/api/agent/submit_plan', { scopeFromNodes: true,
    nodes: [{ id: 'dev', workspaceId, baseRevision, goal: 'Write #fail', acceptance: ['Done'], access: 'write', writePaths: ['result.md'] }] },
    { 'x-harness-session': lead.id });
  assert.equal((await submit('HEAD~1')).status, 400);
  assert.equal((await submit('f'.repeat(40))).status, 409);
  const plan = await submit(initial.slice(0, 9));
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const worker = await waitFor(async () => (await state()).sessions.find(s => s.parentId === lead.id && s.plan));
  assert.equal(gitIn(worker.cwd, 'rev-parse', 'HEAD'), initial);
  const history = (await h.api('GET', '/api/sessions/' + lead.id + '/messages')).body;
  assert.match(JSON.stringify(history), /[Зз]адан.*коммит/);
});

test('ACP team uses a pinned external SDD, creates an isolated developer and hands its result to a different reviewer', { timeout: 90000 }, async t => {
  const { repo, origin, initial, advance } = staleRepo(t);
  fs.writeFileSync(path.join(origin, 'order.test.mjs'), [
    "import assert from 'node:assert/strict'; import fs from 'node:fs';",
    "assert.deepEqual(fs.readFileSync('README.md', 'utf8').trim().split(' '), ['first', 'second']);",
  ].join('\n'));
  gitIn(origin, 'add', 'order.test.mjs');
  const latest = advance();
  const root = path.dirname(repo);
  const source = makeRepo(path.join(root, 'sample-sdd'));
  const change = 'openspec/changes/cache-order';
  fs.mkdirSync(path.join(source, change, 'specs/cache'), { recursive: true });
  for (const [file, text] of [
    ['openspec/config.yaml', 'schema: spec-driven\nrules:\n  tasks:\n    - Check tests\nextra: local\n'],
    [change + '/proposal.md', '# Cache\nThe order matters.\n'],
    [change + '/tasks.md', '- [ ] Keep order\n'],
    [change + '/design.md', '# Design\nStable ordering\n'],
    [change + '/specs/cache/spec.md', '## ADDED Requirements\n### Requirement: Order\nThe result MUST preserve order.\n'],
  ]) fs.writeFileSync(path.join(source, file), text);
  gitIn(source, 'add', '-A');
  gitIn(source, 'commit', '-qm', 'specification');
  const revision = gitIn(source, 'rev-parse', 'HEAD');
  gitIn(source, 'switch', '-qc', 'feature/later');
  fs.writeFileSync(path.join(source, change, 'tasks.md'), 'Do not use the uncommitted copy.');
  gitIn(repo, 'switch', '-qc', 'feature/other');
  fs.writeFileSync(path.join(repo, 'README.md'), 'keep local work');
  const shim = path.join(root, 'fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'aa'.repeat(32) + '"\n');
  const log = path.join(root, 'log.ndjson');
  const skillsDir = path.join(root, 'methods');
  for (const [name, fields] of [['team-method', 'role: coordinator\nstage: requirements'],
    ['code-method', 'role: implementer\nstage: implementation'], ['private-method', 'disable-model-invocation: true']]) {
    fs.mkdirSync(path.join(skillsDir, name), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Check order\n' +
      fields + '\n---\nPRIVATE_BODY_' + name);
  }
  const cliEntry = fileURLToPath(new URL('./fixtures/acp-external-permission.mjs', import.meta.url));
  const h = await startTestServer({ workspaces: { root, repos: [repo, source] },
    git: { autoFetch: 'active' }, orchestration: { strategy: 'team' }, defaultAgent: 'fixture',
    agents: { fixture: { launcher: 'gigacode', command: shim, cliEntry, node: process.execPath, skillsDir,
      transport: 'acp', approvalMode: 'auto', approvalModes: ['default', 'plan', 'auto'],
      modelsDiscovery: null, isolatedHome: true, userSettingsPath: path.join(root, 'profile.json'),
      env: { MOCK_TEAM_GATE: root, MOCK_PERMISSION_MODEL: 'Qwen-Demo-4', MOCK_PERMISSION_LOG: log },
      settings: { agents: { allowedGrades: ['default', 'review'], modelGrades: { default: 'Qwen-Demo-4', review: 'GLM-5.3-Flash' } } } } } });
  t.after(h.close);
  const state = async () => (await h.api('GET', '/api/state')).body;
  const ws = (await state()).workspaces;
  const app = ws.find(w => w.path === repo);
  const spec = ws.find(w => w.path === source);
  const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: root, approvalMode: 'auto',
    prompt: 'Check project according to SDD cache-order from sample-sdd at ' + revision.slice(0, 7) +
      '. Fix the code from scratch in a new isolated tree. Use a Harness team and submit a plan before editing. Run tests and obtain independent review. No push.' });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const owner = opened.body.id;
  const messages = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const tool = (id, name, args = {}) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const ok = async (id, name, args) => {
    const result = await tool(id, name, args);
    assert.equal(result.status, 200, name + ' ' + JSON.stringify(result.body).slice(0, 1200));
    return result.body;
  };
  const ready = id => waitFor(async () => (await state()).sessions.find(s => s.id === id && s.externalSessionId));
  const lead = await ready(owner);
  assert.equal(lead.workRoute.executionMode, 'team');
  const prompt = await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
    .find(row => row.sessionId === lead.externalSessionId)?.text);
  assert.ok(prompt.includes('team-method'), 'the model should see the current list of available methods');
  assert.match(prompt, /team-method.{1,24}Check order/);
  assert.doesNotMatch(prompt, /code-method|private-method|PRIVATE_BODY_/);
  assert.equal((await ok(owner, 'whoami')).shell.available, true);
  const preflight = await ok(owner, 'inspect_context', { include_work: true, include_procedures: true, skill_query: '*' });
  assert.ok(preflight.procedures && preflight.workAssessment && preflight.matchingSkills);
  assert.equal(preflight.skillPhase, 'requirements');
  const chosen = await ok(owner, 'workflow_skill', { name: 'team-method', phase: preflight.skillPhase, delivery: 'inline', reason: 'Prepare the acceptance plan' });
  assert.match(JSON.stringify(chosen), /PRIVATE_BODY_team-method/);
  const selected = { kind: 'sdd', workspaceId: spec.id, path: change, revision };
  const prepare = args => ok(owner, 'workflow_prepare', { workspaceIds: [app.id], criteria: ['Keep order'], reviewRequired: true, sources: [selected], ...args });
  const sourceRefs = [{ messageId: preflight.workAssessment.sourceMessageId, fromLine: 1, toLine: 1 }];
  const coverage = { requirements: [{ id: 'keep-order', criterion: 'Keep order', sourceRefs }] };
  const prepared = await prepare({ coverage });
  assert.equal(prepared.externalSdd.commit, revision);
  assert.equal(prepared.externalSddArtifacts.length, 4);
  assert.doesNotMatch(JSON.stringify(prepared.externalSddArtifacts), /uncommitted copy/);
  assert.equal((await ok(owner, 'plan_status')).nextAction, 'submit_plan');
  const plan = await ok(owner, 'submit_plan', { nodes: [
    { id: 'dev', workspaceId: app.id, access: 'write', suggestedSkills: ['code-method'], goal: 'Implement stable ordering #local-permission',
      acceptance: ['Keep order'], requirementIds: ['keep-order'], writePaths: ['README.md'] },
    { id: 'review', workspaceId: app.id, access: 'read', teamRole: 'reviewer', goal: 'Review independently', dependencies: ['dev'],
      acceptance: ['Keep order'], requirementIds: ['keep-order'] },
  ] });
  assert.equal((await ok(owner, 'plan_status')).hasPlan, true, JSON.stringify(plan));
  const member = nodeId => waitFor(async () => {
    const snapshot = await state();
    const node = snapshot.sessions.find(s => s.id === owner)?.orchestrationPlan?.nodes.find(n => n.id === nodeId);
    if (node && ['blocked', 'failed'].includes(node.state)) assert.fail(JSON.stringify(node));
    return snapshot.sessions.find(s => s.parentId === owner && s.plan?.nodeId === nodeId);
  }, { what: 'member ' + nodeId });
  const developer = await member('dev');
  const runningDev = await ready(developer.id);
  assert.equal(runningDev.approvalMode, 'auto');
  const devPrompt = await waitFor(() => fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
    .find(row => row.sessionId === runningDev.externalSessionId)?.text);
  assert.match(devPrompt, /Координатор рекомендует.*code-method/);
  assert.equal((await ok(developer.id, 'whoami')).shell.available, true);
  assert.notEqual(developer.cwd, repo);
  assert.equal(gitIn(developer.cwd, 'rev-parse', 'HEAD'), latest);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'keep local work');
  await waitFor(async () => (await messages(developer.id)).some(m => m.tool?.name === 'run_shell_command' && m.tool.status === 'ok'));
  const dev = (name, args) => ok(developer.id, name, args);
  const setup = await dev('workflow_prepare', { criteria: ['Keep order'], sources: [], paths: ['README.md'] });
  assert.ok(setup.skillSelection.items.some(item => item.name === 'code-method' && item.description === 'Check order'));
  assert.doesNotMatch(JSON.stringify(setup.skillSelection), /team-method|private-method|PRIVATE_BODY_/);
  const method = await dev('workflow_skill', { name: 'code-method', phase: setup.skillSelection.phase, delivery: 'inline', reason: 'Check the implementation' });
  assert.match(JSON.stringify(method), /PRIVATE_BODY_code-method/);
  const read = await dev('workspace_ops', { action: 'read', path: 'README.md' });
  await dev('worktree_claim', { paths: ['README.md'] });
  await dev('workspace_ops', { action: 'write', path: 'README.md', text: 'first second\n', version: read.version });
  const check = await tool(developer.id, 'workspace_ops', { action: 'check_start' });
  assert.notEqual(check.status, 403, 'An assigned full-access writer can request the project check even with writePaths');
  const ids = setup.requirements.map(item => item.id);
  assert.ok(ids.length > 0);
  let attempt = await dev('workflow_begin_verify', {});
  if (attempt.phase === 'reviewing') {
    const round = await waitFor(async () => (await state()).sessions.find(s => s.id === developer.id)?.assignmentReview);
    const assigned = await ready(round.reviewerSessionId);
    assert.equal(assigned.approvalMode, 'auto');
    assert.equal((await ok(assigned.id, 'whoami')).shell.available, true);
    assert.notEqual((await tool(assigned.id, 'workspace_ops', { action: 'check_start' })).status, 403);
    assert.notEqual(round.reviewerSessionId, developer.id);
    await ok(round.reviewerSessionId, 'worker_done', { status: 'done', verdict: 'APPROVED', findings: [], criteria: ids,
      summary: 'Review complete', reviewAttempt: round.attempt });
    fs.writeFileSync(path.join(root, round.reviewerSessionId), '');
    attempt = await dev('workflow_begin_verify', {});
  }
  assert.ok(attempt.id, JSON.stringify(attempt));
  assert.equal(attempt.ownerSessionId, developer.id);
  const probes = [];
  for (const requirementId of ids) probes.push(await dev('workflow_expect', { id: attempt.id, requirementId,
    tool: 'test_behavior', input: { target: 'order' }, expect: { path: ['ordered'], op: 'equals', value: true } }));
  const claims = ids.map((id, i) => ({ id, evidence: [probes[i].id] }));
  assert.equal((await tool(developer.id, 'workflow_verify', { id: attempt.id, outcome: 'passed', items: claims })).status, 409);
  fs.writeFileSync(path.join(root, developer.id + '.check'), '');
  const evidence = await waitFor(async () => (await messages(developer.id)).find(m => m.tool?.name === 'test_behavior' && m.tool.status === 'ok'));
  const verdict = await dev('workflow_verify', { id: attempt.id, outcome: 'passed',
    items: claims });
  assert.ok(evidence.id);
  assert.equal(verdict.trust, 'observed-tools');
  await dev('worker_done', { status: 'done', criteria: ['Keep order'], attemptId: developer.plan.attemptId, summary: 'Test passed' });
  fs.writeFileSync(path.join(root, developer.id), '');
  const reviewer = await member('review');
  await ready(reviewer.id);
  assert.notEqual(developer.id, reviewer.id);
  assert.equal(reviewer.readOnly, true);
  assert.equal(reviewer.approvalMode, 'auto');
  assert.equal((await ok(reviewer.id, 'whoami')).shell.available, true);
  assert.notEqual((await tool(reviewer.id, 'workspace_ops', { action: 'check_start' })).status, 403);
  const reviewed = await ok(reviewer.id, 'workspace_ops', { action: 'read', path: 'README.md' });
  assert.equal(reviewed.content.trim(), 'first second');
  assert.equal((await tool(reviewer.id, 'workspace_ops', { action: 'write', path: 'README.md', text: 'no', version: reviewed.version })).status, 403);
  await ok(reviewer.id, 'worker_done', { status: 'done', criteria: ['Keep order'], attemptId: reviewer.plan.attemptId, summary: 'Order checked independently' });
  const complete = await ok(owner, 'plan_status');
  assert.deepEqual(complete.nodes.map(n => [n.teamRole, n.state]), [['developer', 'accepted'], ['reviewer', 'accepted']]);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), initial);
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'keep local work');
  t.diagnostic('ACP · developer ' + developer.id + ' · reviewer ' + reviewer.id + ' · ' + latest.slice(0, 8) + ' · ' + verdict.trust);
});
