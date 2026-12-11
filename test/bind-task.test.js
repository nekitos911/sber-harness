// «Поправь X в сервисе» first, the tracker task later: the chat's own worktrees are linked to it, then «Привязать
// задачу» gives the task the worktree, renames the branch (not pushed yet) and the commit title carries the key.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, tmpDir, rmrf, waitFor, makeRepo, gitIn } from './helpers.js';

const root = tmpDir();
const projects = path.join(root, 'проекты');
let h;
let svc;
before(async () => {
  fs.mkdirSync(projects);
  svc = makeRepo(path.join(projects, 'svc'));
  h = await startTestServer({ workspaces: { root: projects, repos: [] }, agents: { mock: { freePromptTemplate: '{text}{notes}' } } });
});
after(async () => {
  await h.close();
  rmrf(root);
});

const state = async () => (await h.api('GET', '/api/state')).body;

test('a projects-folder chat without a task: the worktree its agent made is its own; a task bound later gets it, the branch and the key', async () => {
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: projects, role: 'coordinator' })).body;
  const ws = (await state()).workspaces.find((w) => w.name === 'svc');
  const launch = await h.api('POST', '/api/agent/worker_start', { spec: '#done checked', workspace: ws.id, worktree: 'new-top-level', name: 'fix-cache' },
    { 'x-harness-session': chat.id });
  assert.equal(launch.status, 200, JSON.stringify(launch.body));
  const wt = launch.body.cwd;
  await waitFor(async () => !(await state()).sessions.find(s => s.id === launch.body.id)?.pid && (await state()).sessions.find(s => s.id === launch.body.id)?.status === 'done');
  const listed = (await h.api('GET', `/api/workspaces/${ws.id}/worktrees`)).body.find((w) => path.resolve(w.path) === path.resolve(wt));
  assert.equal(listed.meta?.createdBySession, chat.id, 'linked to the chat that made it');

  const bound = await h.api('POST', `/api/sessions/${chat.id}/task`, { ref: 'https://tracker.example/unit/PROJ-77' });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  const { task, renamed } = bound.body;
  assert.equal(task.externalId, 'PROJ-77');
  assert.deepEqual(renamed, ['fix-cache → feature/PROJ-77']);
  assert.equal(path.resolve(task.worktrees[0].path), path.resolve(wt));
  assert.equal((await state()).sessions.find((s) => s.id === chat.id).taskId, task.id);
  const sug = (await h.api('GET', `/api/git/suggest?cwd=${encodeURIComponent(wt)}`)).body;
  assert.equal(sug.key, 'PROJ-77');
  assert.match(sug.commit.title, /^PROJ-77 /, 'the commit starts with the task key');
  await waitFor(async () => { const s = (await state()).sessions.find((x) => x.id === chat.id); return !s.pid && s.status !== 'running'; }, { what: 'settled' });
});

test('a similarly named branch and directory remain external when a root chat binds a task', async () => {
  const chat = (await h.api('POST', '/api/handoff', { input: 'просто чат' })).body.session;
  await waitFor(async () => { const s = (await state()).sessions.find((x) => x.id === chat.id); return !s.pid && s.status !== 'running'; }, { what: 'settled' });
  const a = path.join(projects, 'svc-worktrees', 'PROJ-88');
  const b = path.join(projects, 'svc-worktrees', 'PROJ-88-rel154');
  gitIn(svc, 'worktree', 'add', '-q', '-b', 'feature/PROJ-88', a);
  gitIn(svc, 'worktree', 'add', '-q', '-b', 'release-fix', b); // the key only in the folder name
  gitIn(svc, 'worktree', 'add', '-q', '-b', 'feature/PROJ-880', path.join(projects, 'svc-worktrees', 'PROJ-880')); // another task
  const detached = path.join(projects, 'svc-worktrees', 'detached');
  gitIn(svc, 'worktree', 'add', '--detach', detached);
  const other = makeRepo(path.join(projects, 'other'));
  const otherTree = path.join(projects, 'other-worktrees', 'PROJ-88');
  gitIn(other, 'worktree', 'add', '-qb', 'feature/PROJ-88', otherTree);
  const otherWs = (await h.api('POST', '/api/workspaces', { path: other })).body;
  const otherList = (await h.api('GET', `/api/workspaces/${otherWs.id}/worktrees`)).body;
  assert.equal(otherList.find(w => w.path === otherTree).createdBy, 'external');
  const ws = (await state()).workspaces.find(w => w.name === 'svc');
  const list = (await h.api('GET', `/api/workspaces/${ws.id}/worktrees`)).body;
  assert.ok([a, b, detached].every(p => list.some(w => w.path === p && w.createdBy === 'external' && !w.meta.createdBySession)));
  const preview = (await h.api('POST', '/api/worktrees/cleanup/preview', { operation: 'remove', rows: [{ workspaceId: ws.id, path: b }] })).body;
  assert.match(preview.rows[0].reasons.join(' '), /не подтверждён/);
  const applied = (await h.api('POST', '/api/worktrees/cleanup/apply', { id: preview.id })).body;
  assert.equal(applied.rows[0].outcome, 'skipped');
  const { task, renamed } = (await h.api('POST', `/api/sessions/${chat.id}/task`, { ref: 'PROJ-88' })).body;
  assert.deepEqual(task.worktrees, []);
  assert.deepEqual(renamed, []);
  assert.equal(gitIn(b, 'branch', '--show-current'), 'release-fix');
  assert.equal(gitIn(otherTree, 'branch', '--show-current'), 'feature/PROJ-88');
  const local = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: b })).body;
  const manual = (await h.api('POST', `/api/sessions/${local.id}/task`, { ref: 'PROJ-89' })).body;
  assert.deepEqual(manual.worktrees.map(w => w.path), [b]);
  assert.deepEqual(manual.renamed, []);
  assert.equal(gitIn(b, 'branch', '--show-current'), 'release-fix');

});

test('binding needs a key; a pushed branch keeps its name', async () => {
  const chat = (await h.api('POST', '/api/handoff', { input: 'ещё одна правка' })).body.session;
  assert.equal((await h.api('POST', `/api/sessions/${chat.id}/task`, { ref: 'без ключа' })).status, 400);
  await waitFor(async () => { const s = (await state()).sessions.find((x) => x.id === chat.id); return !s.pid && s.status !== 'running'; }, { what: 'settled' });
});

test('a task naming an API path: the harness finds it in the code and tells the projects-folder agent where to start', async () => {
  const { needlesOf, codeHints } = await import('../server/hints.js');
  assert.deepEqual(needlesOf('Ручка post /api/task/api/v1/templates/employee и GET /orders/{id}'), ['templates/employee', 'orders']);
  const repo = makeRepo(path.join(projects, 'task-service'));
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'TemplateController.java'), 'class C {\n  @PostMapping("/api/v1/templates/employee")\n  void x() {}\n}\n');
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-q', '-m', 'controller');
  const hints = await codeHints('Ручка для получения шаблонов post /api/task/api/v1/templates/employee', [{ name: 'svc', path: svc }, { name: 'task-service', path: repo }]);
  assert.deepEqual(hints, [{ repo: 'task-service', needle: 'templates/employee', hits: ['src/TemplateController.java:2'] }]);

  await h.api('POST', '/api/workspaces', { path: repo });
  const chat = (await h.api('POST', '/api/handoff', { input: 'добавь поле valueDisplayOnTile в ручку post /api/task/api/v1/templates/employee' })).body.session;
  const s = (await state()).sessions.find((x) => x.id === chat.id);
  assert.deepEqual(s.repoHints?.map((x) => x.repo), ['task-service']);
  await waitFor(async () => { const x = (await state()).sessions.find((y) => y.id === chat.id); return !x.pid && x.status !== 'running'; }, { what: 'settled' });
});

test('links in the tracker task\'s fields («Внешние ссылки»): collected, and a link into a repository cloned here points at its local copy', async () => {
  const { parseIssue, fieldLinks, urlsIn, getExternal } = await import('../server/integrations/tasks.js');
  // the «Внешние ссылки» tab comes from its own tool in whatever shape: every address in the answer counts
  assert.deepEqual(urlsIn('{"links":[{"url":"https://git.example/repos/specs/browse/a.md","title":"Спека"}]} и (https://wiki.example/x).'), ['https://git.example/repos/specs/browse/a.md', 'https://wiki.example/x']);
  const { localCopyOf } = await import('../server/hints.js');
  // the shape the tracker's getIssue really answers with: a link attribute, and a text attribute «Статус;адрес»
  const real = parseIssue('# PROJ-2 — Задача\n\n- **Status**: qa\n\nописание\n\n### Attributes\n\n'
    + '**БТ Сбертрек** (`br_st`, text)\n  Утвержден;https://tracker.example/swtr/units/current/unit/PROJ-129\n\n'
    + '**Внешние ссылки** (`external_link`, external_link)\n  https://git.example/projects/P/repos/specs/browse/api/templates.md\n\n'
    + '**Архитектура Сбертрек** (`arch_st`, text)\n  —');
  assert.deepEqual(fieldLinks(real), [
    { name: 'БТ Сбертрек', url: 'https://tracker.example/swtr/units/current/unit/PROJ-129' },
    { name: 'Внешние ссылки', url: 'https://git.example/projects/P/repos/specs/browse/api/templates.md' },
  ]);
  const issue = parseIssue('# PROJ-1 — Поле в шаблон\n\n- **Status**: todo\n- **Внешние ссылки**: https://git.example/projects/P/repos/specs/browse/api/templates.md, https://wiki.example/x\n\nописание\n\n### Attributes\n\n- **Component**: task-service');
  assert.deepEqual(fieldLinks(issue), [
    { name: 'Внешние ссылки', url: 'https://git.example/projects/P/repos/specs/browse/api/templates.md' },
    { name: 'Внешние ссылки', url: 'https://wiki.example/x' },
  ]);
  assert.deepEqual(fieldLinks({ attributes: { 'Материалы СА': 'Согласовано;https://wiki.example/one;https://wiki.example/two' } }), [
    { name: 'Материалы СА', url: 'https://wiki.example/one' },
    { name: 'Материалы СА', url: 'https://wiki.example/two' },
  ]);
  const specs = makeRepo(path.join(projects, 'specs'));
  fs.mkdirSync(path.join(specs, 'api'), { recursive: true });
  fs.writeFileSync(path.join(specs, 'api', 'templates.md'), '# templates');
  const repos = [{ name: 'specs', path: specs }];
  assert.equal(localCopyOf('https://git.example/projects/P/repos/specs/browse/api/templates.md', repos), path.join(specs, 'api', 'templates.md'));
  assert.equal(localCopyOf('https://gitlab.example/team/specs/-/blob/main/api/templates.md', repos), path.join(specs, 'api', 'templates.md'));
  assert.equal(localCopyOf('https://git.example/team/specs.git', repos), specs, 'the repository itself');
  assert.equal(localCopyOf('https://wiki.example/x', repos), null);
  assert.equal(localCopyOf('https://git.example/team/specs/blob/main/api/missing.md', repos), null);
  assert.equal(localCopyOf('https://git.example/team/specs/blob/main/api/templates.md', [...repos, { name: 'specs', path: projects }]), null);

  // the details reach the task: links from the issue itself, and the tracker is not asked for a tool it does not have
  const task = { id: 't1', externalId: 'PROJ-2', description: '' };
  const patch = {};
  const store = { get: () => task, update: (_id, p) => Object.assign(patch, p), addLog() {} };
  const calls = [];
  const fakeMcp = {
    listTools: () => { throw new Error('no tool guessing'); },
    callTool: async (_server, tool, args) => { calls.push(tool); return fakeMcp.answers[tool](args); },
    answers: {
      getIssue: () => ({ content: [{ type: 'text', text: '# PROJ-2 — Задача\n\n- **Status**: qa\n\nописание\n\n### Attributes\n\n**Внешние ссылки** (`external_link`, external_link)\n  https://git.example/projects/P/repos/specs/browse/api/templates.md' }] }),
      listLinks: () => ({ content: [{ type: 'text', text: 'no links\n' }] }),
    },
  };
  const cfg = { integrations: { tasks: { enabled: true, format: 'onework-markdown', server: 'onework', tools: { get: 'getIssue', links: 'listLinks' } } } };
  const details = await getExternal({ config: cfg, mcp: fakeMcp, tasks: store, task });
  assert.deepEqual(calls, ['getIssue', 'listLinks']);
  assert.deepEqual(patch.externalLinks, [{ name: 'Внешние ссылки', url: 'https://git.example/projects/P/repos/specs/browse/api/templates.md' }]);
  assert.deepEqual(details.links, []);
});
