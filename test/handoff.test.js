// «Передать агенту»: one input — a tracker link/key starts that task at the projects root, free text opens a chat there.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CODE_ROOT } from '../server/config.js';
import { startTestServer, tmpDir, rmrf, waitFor, makeRepo, gitIn } from './helpers.js';

const root = tmpDir();
const projects = path.join(root, 'проекты');
// the tracker's fixtures, and PROJ-99001 that it does not have (its real «not found» answer)
const fixtures = path.join(root, 'fixtures');
fs.cpSync(path.join(CODE_ROOT, 'test', 'fixtures'), fixtures, { recursive: true });
fs.copyFileSync(path.join(fixtures, 'onework.tool-error.json'), path.join(fixtures, 'onework.sbertrack_getIssue.PROJ-99001.json'));
const trackerLog = path.join(root, 'tracker-calls.ndjson');
const stub = (server) => ({ env: { MOCK_MCP_LOG: trackerLog }, transport: 'stdio', command: process.execPath, args: [path.join(CODE_ROOT, 'scripts', 'mock-mcp.js'), '--fixtures', fixtures, '--server', server] });
let h;

before(async () => {
  fs.mkdirSync(projects);
  gitIn(makeRepo(path.join(projects, 'сервис')), 'branch', 'release/1.54.0');
  h = await startTestServer({
    workspaces: { root: projects, repos: [path.join(projects, 'сервис')] },
    git: { defaultBase: 'develop' },
    mcpServers: { onework: stub('onework') },
    integrations: { tasks: { enabled: true, space: 'PROJ', urlTemplate: 'https://tracker.example/swtr/units/all/unit/{key}' } },
    agents: { mock: { taskPromptTemplate: '/full-task {taskUrl}{notes}', freePromptTemplate: '/full-task {text}{notes}' } },
  });
});
after(async () => {
  await h.close();
  rmrf(root);
});

const firstUser = async (sid) => waitFor(async () => (await h.api('GET', `/api/sessions/${sid}/messages`)).body.find((m) => m.kind === 'user'), { what: 'first message' });
const settle = (sid) => waitFor(async () => { const s = (await h.api('GET', '/api/state')).body.sessions.find((x) => x.id === sid); return !s.pid && s.status !== 'running' && !s.turnClosing; }, { what: 'settled' });

test('a tracker link: the task is imported and its worker starts at the projects root without loading the legacy command; again = jumped', async () => {
  const link = 'https://tracker.example/swtr/units/all/unit/PROJ-14904';
  const r = await h.api('POST', '/api/handoff', { input: `${link} и проверь кеш` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { session, task } = r.body;
  assert.deepEqual([task.externalId, task.location, session.taskId, path.resolve(session.cwd)], ['PROJ-14904', 'root', task.id, path.resolve(projects)]);
  assert.equal((await firstUser(session.id)).text, `${link} и проверь кеш`);
  const again = (await h.api('POST', '/api/handoff', { input: 'PROJ-14904' })).body;
  assert.deepEqual([again.session.id, again.session.jumped], [session.id, true]);
  await settle(session.id);
});

test('the task\'s main agent hands a repository to a developer: the task\'s worktree there, the reviewer in the same one, linked to the task', async () => {
  const { session, task } = (await h.api('POST', '/api/handoff', { input: 'PROJ-14904' })).body; // the worker of the first test
  const call = (args) => h.api('POST', '/api/agent/agent', args, { 'x-harness-session': session.id });
  const dev = await call({ subagent_type: 'backend-engineer', workspace: 'сервис', prompt: 'сделай правку #done ок' });
  assert.equal(dev.status, 200, JSON.stringify(dev.body));
  const state = async () => (await h.api('GET', '/api/state')).body;
  const devS = (await state()).sessions.find((s) => s.id === dev.body.sessionId);
  assert.equal(path.resolve(devS.cwd), path.resolve(projects, 'сервис-worktrees', 'PROJ-14904'), 'the task\'s worktree, named by its key');
  assert.match(devS.branch, /PROJ-14904/);
  // The HTTP dispatch acknowledgement precedes the report. Wait like the MCP bridge and
  // allow the writer to release the checkout before giving it to the next agent.
  const report = await h.api('GET', `/api/agent/worker_wait?sessionId=${devS.id}&timeoutMs=25000&release=1`,
    undefined, { 'x-harness-session': session.id });
  assert.equal(report.body.status, 'done', JSON.stringify(report.body));
  await settle(devS.id);
  const reviewed = await call({ subagent_type: 'java-reviewer', workspace: 'сервис', prompt: 'проверь #done ок' });
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  const rev = reviewed.body;
  assert.equal(path.resolve((await state()).sessions.find((s) => s.id === rev.sessionId).cwd), path.resolve(devS.cwd), 'the reviewer reads the same worktree');
  const linked = (await state()).tasks.find((t) => t.id === task.id).worktrees;
  assert.deepEqual(linked.map((w) => path.resolve(w.path)), [path.resolve(devS.cwd)], 'the task knows its worktree once');
  for (const id of [rev.sessionId, session.id]) await settle(id);
});

test('the tracker does not give the task: still a task (by its key) and its worker — never a chat titled with the link', async () => {
  const link = 'https://tracker.example/swtr/units/all/unit/PROJ-99001'; // not in the tracker fixture: the import fails
  const r = await h.api('POST', '/api/handoff', { input: link });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { session, task, trackerError } = r.body;
  assert.ok(trackerError, 'the person hears that the tracker failed');
  assert.deepEqual([task.externalId, task.externalUrl, session.taskId, session.role], ['PROJ-99001', link, task.id, 'worker']);
  assert.match(session.title, /PROJ-99001/);
  assert.doesNotMatch(session.title, /https?:/);
  await settle(session.id);
  // again (the board's «Передать агенту» sends the link): the same task, its chat
  const again = (await h.api('POST', '/api/handoff', { input: link })).body;
  assert.deepEqual([again.task.id, again.session.id], [task.id, session.id]);
});

test('free text: a chat at the projects root named after the text, its prompt from freePromptTemplate', async () => {
  const r = await h.api('POST', '/api/handoff', { input: 'сделай X', notes: 'быстро' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const { session, task } = r.body;
  assert.equal(task, null);
  assert.deepEqual([session.title, session.role, session.atRoot, path.resolve(session.cwd)], ['сделай X', 'coordinator', true, path.resolve(projects)]);
  assert.equal(session.workRoute.strategy, 'inspect');
  assert.equal((await firstUser(session.id)).text, 'сделай X быстро');
  await settle(session.id);
});

test('no projects folder: nothing open → 400; one project → the agent starts in it', async () => {
  const bare = await startTestServer();
  try {
    const r = await bare.api('POST', '/api/handoff', { input: 'сделай X' });
    assert.deepEqual([r.status, r.body.error], [400, 'Откройте проект или укажите папку с проектами']);
  } finally {
    await bare.close();
  }
  const one = await startTestServer({ workspaces: { repos: [path.join(projects, 'сервис')] } });
  try {
    assert.equal((await one.api('POST', '/api/handoff', { input: 'X', dryRun: true })).body.location, 'repo');
    const r = await one.api('POST', '/api/handoff', { input: 'сделай Y' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([!!r.body.session.atRoot, path.resolve(r.body.session.cwd)], [false, path.resolve(projects, 'сервис')]);
    await waitFor(async () => { const s = (await one.api('GET', '/api/state')).body.sessions.find((x) => x.id === r.body.session.id); return !s.pid && s.status !== 'running' && !s.turnClosing; }, { what: 'settled' });
  } finally {
    await one.close();
  }
});

test('integrations check: the tracker\'s server answers with the tools the harness calls; a code host that is not there says so; servers are editable', async () => {
  const r = (await h.api('GET', '/api/integrations/check')).body;
  assert.deepEqual([r.tasks.server, r.tasks.found, r.tasks.ok, r.tasks.missing], ['onework', true, true, []]);
  assert.deepEqual([r.pr.server, r.pr.found, r.pr.ok], ['sourcecontrol', false, false]);
  assert.ok(r.servers.includes('onework'));
  assert.equal((await h.api('PUT', '/api/settings', { integrations: { pr: { server: 'onework' } } })).status, 200);
  const again = (await h.api('GET', '/api/integrations/check')).body.pr;
  assert.deepEqual([again.server, again.found, again.ok, again.missing], ['onework', true, false, ['git_create_pull_request']], 'answers, but it is not a code host');
  assert.equal((await h.api('PUT', '/api/settings', { integrations: { pr: { server: ' ' } } })).status, 400);
  await h.api('PUT', '/api/settings', { integrations: { pr: { server: 'sourcecontrol' } } });
});

test('checking an alternative MCP reads its catalogue without changing either binding or invoking a business operation', async t => {
  const app = await startTestServer({ mcpServers: { 'tasks-copy': stub('onework'), repo: stub('sourcecontrol') } });
  t.after(() => app.close());
  const operations = () => fs.existsSync(trackerLog) ? fs.readFileSync(trackerLog, 'utf8') : '';
  const before = operations();
  const probe = q => app.api('GET', '/api/integrations/check?' + q);
  const tasks = await probe('kind=tasks&candidate=tasks-copy');
  assert.equal(tasks.body.candidate.server, 'tasks-copy');
  assert.equal(tasks.body.candidate.ok, true);
  const pr = await probe('kind=pr&candidate=tasks-copy');
  assert.equal(pr.body.candidate.ok, false);
  assert.deepEqual(pr.body.candidate.missing, ['git_create_pull_request', 'git_list_pull_requests']);
  assert.equal((await probe('kind=pr&candidate=repo')).body.candidate.ok, true);
  const snapshot = (await probe('passive=1')).body;
  assert.deepEqual([snapshot.tasks.server, snapshot.pr.server], ['onework', 'sourcecontrol']);
  for (const q of ['kind=tasks&candidate=missing', 'kind=pr&candidate=harness', 'candidate=tasks-copy', 'kind=tasks&candidate=tasks-copy&passive=1']) {
    assert.equal((await probe(q)).status, 400);
  }
  assert.equal(operations(), before);
});

test('dryRun previews tracked task targets and the agent prompt without importing or creating work', async () => {
  const before = (await h.api('GET', '/api/state')).body;
  const link = 'https://tracker.example/swtr/units/all/unit/PROJ-15430';
  const input = `${link} поправь кеш и в релиз 54`;
  const r = await h.api('POST', '/api/handoff', { input, notes: 'срочно', dryRun: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.taskKey, r.body.targets, r.body.releaseWarning, r.body.location, r.body.agent], ['PROJ-15430', ['develop', 'release/1.54.0'], null, 'repo', 'mock']);
  const [first, second] = r.body.prompt.split('\n').filter(Boolean);
  assert.equal(first, `${input} срочно`);
  assert.match(second, /^Основная ветка: develop\. Перенос по порядку: release\/1\.54\.0\. Автоматическое слияние запрещено\.$/);
  const calls = fs.existsSync(trackerLog) ? fs.readFileSync(trackerLog, 'utf8') : '';
  const declined = await h.api('POST', '/api/handoff', { input: link, notes: 'Не выполняй.', dryRun: true });
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal(declined.body.taskKey, null);
  assert.equal(fs.existsSync(trackerLog) ? fs.readFileSync(trackerLog, 'utf8') : '', calls);
  const after = (await h.api('GET', '/api/state')).body;
  assert.deepEqual([after.sessions.length, after.tasks.length], [before.sessions.length, before.tasks.length]);
  const real = (await h.api('POST', '/api/handoff', { input, notes: 'срочно' })).body;
  assert.equal((await firstUser(real.session.id)).text, r.body.prompt, 'preview == the sent text');
  await settle(real.session.id);
  const free = (await h.api('POST', '/api/handoff', { input: 'сделай Y', dryRun: true })).body;
  assert.deepEqual([free.prompt, free.taskKey, free.targets], ['сделай Y', null, null]);
});

test('Home free text with a tracker URL does not import it, even with a full-task free template', async () => {
  const count = () => fs.existsSync(trackerLog) ? fs.readFileSync(trackerLog, 'utf8').trim().split('\n').length : 0;
  const before = await h.api('GET', '/api/state');
  const calls = count();
  const link = 'https://tracker.example/swtr/units/all/unit/PROJ-80901';
  const input = `Объясни ${link}, ничего не делай`;
  const preview = await h.api('POST', '/api/handoff', { input, dryRun: true });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.prompt, input);
  assert.equal(preview.body.taskKey, null);
  const started = await h.api('POST', '/api/handoff', { input });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.task, null);
  assert.equal((await firstUser(started.body.session.id)).text, input);
  await settle(started.body.session.id);
  assert.equal(count(), calls);
  assert.equal((await h.api('GET', '/api/state')).body.tasks.length, before.body.tasks.length);
});

test('Home recognizes an explicit polite implementation request but not examples or negation', async () => {
  const link = 'https://tracker.example/swtr/units/all/unit/PROJ-80071';
  const preview = input => h.api('POST', '/api/handoff', { input, dryRun: true });
  assert.equal((await preview('Прошу реализовать задачу ' + link)).body.taskKey, 'PROJ-80071');
  for (const prefix of ['Прошу не реализовывать задачу ', 'Пример: прошу реализовать задачу ', 'Прошу описать задачу ']) {
    assert.equal((await preview(prefix + link)).body.taskKey, null);
  }
});

test('Home explicit Markdown URL and task key resolve to the already assigned chat', async () => {
  const link = 'https://tracker.example/swtr/units/all/unit/PROJ-14904';
  const input = `Сделай задачу по ссылке [задача](${link}) и проверь кеш`;
  const preview = await h.api('POST', '/api/handoff', { input, dryRun: true });
  assert.equal(preview.status, 200);
  assert.match(preview.body.prompt, /^https:/);
  const task = (await h.api('GET', '/api/state')).body.tasks.find((t) => t.externalId === 'PROJ-14904');
  for (const text of [input, 'Возьми в работу PROJ-14904', 'Прошу реализовать задачу ' + link]) {
    const started = await h.api('POST', '/api/handoff', { input: text });
    assert.equal(started.status, 200);
    assert.equal(started.body.session.id, task.assigneeSessionId);
    assert.equal(started.body.session.jumped, true);
  }
});

test('привязка в общей папке отклоняет неоднозначный ввод до обращения в трекер', async () => {
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: projects })).body;
  const state = async () => (await h.api('GET', '/api/state')).body;
  const log = () => fs.existsSync(trackerLog) ? fs.readFileSync(trackerLog, 'utf8') : '';
  const bind = ref => h.api('POST', `/api/sessions/${chat.id}/task`, { ref });
  for (const title of ['Первая', 'Вторая']) {
    const card = (await h.api('POST', '/api/tasks', { title })).body;
    assert.equal((await h.api('PATCH', '/api/tasks/' + card.id, { externalId: 'PROJ-80003' })).status, 200);
  }
  const before = await state();
  const calls = log();
  const link = 'https://tracker.example/swtr/units/all/unit/PROJ-80001';
  for (const ref of ['PROJ-80001 или PROJ-80002', link + ' PROJ-80002', link.replace('tracker.', 'other.'),
    link.replace('tracker.', 'user@tracker.'), 'https://tracker.example/search?q=PROJ-80001']) {
    assert.equal((await bind(ref)).status, 400, ref);
  }
  assert.equal((await bind('PROJ-80003')).status, 409);
  const after = await state();
  assert.deepEqual(after.tasks, before.tasks);
  assert.ok(!after.sessions.find(s => s.id === chat.id).taskId);
  assert.equal(log(), calls);
});

test('передача и привязка в новом чате используют ключ из шаблона, даже если в пути есть другой номер', async t => {
  const urlTemplate = 'https://tracker.example/TEAM-17/issue?key={key}';
  const ref = urlTemplate.replace('{key}', 'PROJ-14904');
  const app = await startTestServer({
    workspaces: { root: projects, repos: [] }, mcpServers: { onework: stub('onework') },
    integrations: { tasks: { enabled: true, space: 'PROJ', urlTemplate } },
  });
  t.after(() => app.close());
  const conflict = await app.api('POST', '/api/sessions', { kind: 'chat', cwd: projects,
    prompt: `Сделай задачу ${ref} или ${ref.replace('14904', '14905')}` });
  assert.equal(conflict.status, 409);
  assert.equal((await app.api('GET', '/api/state')).body.tasks.length, 0);
  const preview = await app.api('POST', '/api/handoff', { input: 'Сделай задачу ' + ref, dryRun: true });
  assert.equal(preview.body.taskKey, 'PROJ-14904');
  const chat = (await app.api('POST', '/api/sessions', { kind: 'chat', cwd: projects })).body;
  const bound = await app.api('POST', `/api/sessions/${chat.id}/task`, { ref });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  const { task, session } = bound.body;
  assert.equal(task.externalId, 'PROJ-14904');
  assert.equal(task.externalUrl, ref);
  assert.equal(session.taskId, task.id);
  assert.match(task.description, /кешировать справочник/);
});
