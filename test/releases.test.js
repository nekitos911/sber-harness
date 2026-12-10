import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, tmpDir, rmrf, makeRepo, gitIn, waitFor } from './helpers.js';
import { startServer } from '../server/index.js';

const root = tmpDir();
const projects = path.join(root, 'проекты');
let h;
let repo;
let ws;

before(async () => {
  repo = makeRepo(path.join(projects, 'сервис'));
  for (const b of ['release/1.53.0', 'release/1.54.0', 'release/1.54.1']) gitIn(repo, 'branch', b);
  gitIn(repo, 'switch', '-c', 'release/1.5');
  fs.writeFileSync(path.join(repo, 'release.txt'), 'release-only');
  gitIn(repo, 'add', 'release.txt');
  gitIn(repo, 'commit', '-m', 'Divergent release');
  gitIn(repo, 'branch', 'hotfix/payment');
  gitIn(repo, 'switch', 'develop');
  h = await startTestServer({ workspaces: { root: projects }, git: { defaultBase: 'develop' } });
  ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
});
after(async () => {
  await h.close();
  rmrf(root);
});

const resolve = async (text, wsId) => (await h.api('GET', `/api/releases/resolve?text=${encodeURIComponent(text)}${wsId ? `&workspaceId=${wsId}` : ''}`)).body;
const firstUser = (sid) => waitFor(async () => (await h.api('GET', `/api/sessions/${sid}/messages`)).body.find((m) => m.kind === 'user'), { what: 'first message' });
const settle = (sid) => waitFor(async () => { const s = (await h.api('GET', '/api/state')).body.sessions.find((x) => x.id === sid); return !s.pid && s.status !== 'running' && !s.turnClosing; }, { what: 'settled' });

test('natural handoff previews and starts on the exact release, with PR intent in branch order', async () => {
  const body = { input: 'исправь в release/1.5, перенеси в develop, сделай по PR', workspaceId: ws.id };
  const preview = await h.api('POST', '/api/handoff', { ...body, dryRun: true });
  assert.deepEqual(preview.body.targets, ['release/1.5', 'develop']);
  const r = (await h.api('POST', '/api/handoff', body)).body;
  assert.deepEqual(r.task.targets, preview.body.targets);
  assert.deepEqual(r.task.publishTargets, r.task.targets);
  assert.equal(gitIn(r.session.cwd, 'rev-parse', 'HEAD'), gitIn(repo, 'rev-parse', 'release/1.5'));
  await settle(r.session.id);
});

test('first ordinary chat starts on develop and ports to the named hotfix', async () => {
  const input = 'Fix in develop, then port to hotfix/payment and open a PR for each';
  const { body: r } = await h.api('POST', '/api/sessions', { kind: 'chat', workspaceId: ws.id, prompt: input });
  const task = (await h.api('GET', '/api/state')).body.tasks.find((t) => t.id === r.taskId);
  assert.deepEqual(task.targets, ['develop', 'hotfix/payment']);
  assert.deepEqual(task.publishTargets, task.targets);
  assert.equal(gitIn(r.cwd, 'rev-parse', 'HEAD'), gitIn(repo, 'rev-parse', 'develop'));
  await settle(r.id);
});

test('explicit primary precedes the remaining mentions and publication requires an affirmative command', async () => {
  const preview = async (input, targets) => (await h.api('POST', '/api/handoff', { input, targets, workspaceId: ws.id, dryRun: true })).body;
  const input = 'Поправь release/1.5, release/1.53.0 и develop, основная — develop';
  const yes = await preview(`${input}, создай PR в release/1.5`);
  assert.deepEqual(yes.targets, ['develop', 'release/1.5', 'release/1.53.0']);
  assert.deepEqual(yes.publishTargets, ['release/1.5']);
  assert.match(yes.prompt, /после обязательных проверок/);
  for (const suffix of [', но не создай отдельный PR', ', пример: «создай PR в develop»', ', если нужно, создай PR в develop']) {
    assert.ok(!(await preview(input + suffix)).publishTargets?.length, suffix);
  }
  assert.equal((await preview('Как создать PR в develop?', ['develop'])).publishTargets, undefined);
  assert.deepEqual((await preview('Исправь release/1.5, не переноси в develop')).targets, ['release/1.5']);
  assert.deepEqual((await preview('Primary: develop, port to release/1.5')).targets, ['develop', 'release/1.5']);
});

test('resolve returns release candidates in descending order and requires an exact selection when several match', async () => {
  const r = await resolve('поправь в релиз 54', ws.id);
  assert.deepEqual(r.refs.map((x) => [x.phrase, x.version, x.branch, x.candidates]), [['релиз 54', '54', null, ['release/1.54.1', 'release/1.54.0']]]);
  assert.deepEqual(r.refs[0].repos, [ws.name]);
  assert.equal((await resolve('release 1.54.0')).refs[0].branch, 'release/1.54.0', 'exact; every repository when no workspace');
  assert.deepEqual([(await resolve('rel154')).refs[0].version, (await resolve('rel154')).refs[0].branch], ['1.54', null]);
  assert.equal((await resolve('только в релиз 54')).onlyRelease, true);
  assert.equal((await resolve('релиз 99')).refs[0].branch, null);
  assert.deepEqual((await resolve('без релиза')).refs, []);
});

test('task start uses develop for an additive release note and pauses for a missing ref', async () => {
  const t = (await h.api('POST', '/api/tasks', { title: 'Хотфикс', workspaceId: ws.id })).body;
  const s = (await h.api('POST', `/api/tasks/${t.id}/start`, { agent: 'mock', notes: 'нужно и в релиз 1.54.1' })).body;
  assert.deepEqual((await h.api('GET', '/api/state')).body.tasks.find((x) => x.id === t.id).targets, ['develop', 'release/1.54.1']);
  const first = (await firstUser(s.id)).text;
  assert.match(first, /Основная ветка: develop\. Перенос по порядку: release\/1\.54\.1\. Автоматическое слияние запрещено/);
  await settle(s.id);

  const t2 = (await h.api('POST', '/api/tasks', { title: 'Другая', workspaceId: ws.id })).body;
  const s2 = (await h.api('POST', `/api/tasks/${t2.id}/start`, { agent: 'mock', notes: 'в релиз 99' })).body;
  assert.match(s2.releaseWarning, /существующие ветки/);
  assert.deepEqual((await h.api('GET', '/api/state')).body.tasks.find((x) => x.id === t2.id).targets, ['develop']);
  const messages = (await h.api('GET', `/api/sessions/${s2.id}/messages`)).body;
  assert.equal(messages.filter((m) => m.kind === 'question').length, 1);
  assert.ok(messages.every((m) => m.kind !== 'user'));
  const q = messages.find((m) => m.kind === 'question');
  const answer = (branch) => h.api('POST', `/api/sessions/${s2.id}/answer`, { questionId: q.id, expectedTurn: q.turn, answer: branch });
  assert.equal((await answer('release/99')).status, 422);
  assert.equal((await h.api('GET', `/api/sessions/${s2.id}/messages`)).body.filter((m) => m.kind === 'question').length, 1);
  gitIn(repo, 'branch', 'release/99');
  const accepted = await answer('release/99');
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  await settle(accepted.body.sessionId);
  gitIn(repo, 'branch', '-d', 'release/99');
});

test('handoff supports only one release and explicit ordered targets override the text', async () => {
  const r = (await h.api('POST', '/api/handoff', { input: 'поправь расчёт, только в релиз 1.54.1' })).body;
  assert.deepEqual(r.task.targets, ['release/1.54.1']);
  assert.match((await firstUser(r.session.id)).text, /Основная ветка: release\/1\.54\.1\./);
  await settle(r.session.id);
  const e = (await h.api('POST', '/api/handoff', { input: 'поправь в релиз 54', targets: ['release/1.53.0', 'develop', 'develop'] })).body;
  assert.deepEqual(e.task.targets, ['release/1.53.0', 'develop']);
  assert.match((await firstUser(e.session.id)).text, /Основная ветка: release\/1\.53\.0\. Перенос по порядку: develop\./);
  await settle(e.session.id);
});

test('GET /api/releases: release branches newest first, deduped across repositories, limited', async () => {
  const other = makeRepo(path.join(projects, 'второй'));
  gitIn(other, 'branch', 'release/1.54.1');
  await h.api('POST', '/api/workspaces', { path: other });
  const all = (await h.api('GET', '/api/releases')).body;
  assert.deepEqual(all.map((r) => [r.branch, r.version]), [['release/1.54.1', '1.54.1'], ['release/1.54.0', '1.54.0'], ['release/1.53.0', '1.53.0'], ['release/1.5', '1.5']]);
  assert.deepEqual(all[0].repos.sort(), [ws.name, 'второй'].sort());
  assert.deepEqual((await h.api('GET', `/api/releases?workspaceId=${ws.id}&limit=2`)).body.map((r) => r.branch), ['release/1.54.1', 'release/1.54.0']);
  assert.equal((await h.api('GET', '/api/releases?limit=0')).status, 400);
});

test('ambiguous repositories share a single question, and an exact choice binds the selected repository', async () => {
  const input = 'Fix in release/1.54.1, then port to develop and create a PR for each';
  const before = (await h.api('GET', '/api/state')).body.tasks.length;
  const { body: r } = await h.api('POST', '/api/handoff', { input });
  const messages = (await h.api('GET', `/api/sessions/${r.session.id}/messages`)).body;
  const [q] = messages.filter((m) => m.kind === 'question');
  assert.equal(messages.filter((m) => m.kind === 'question').length, 1);
  assert.equal(q.question.options.length, 2);
  assert.equal((await h.api('GET', '/api/state')).body.tasks.length, before);
  const selected = q.question.options.find((item) => item.label.startsWith('второй ·'));
  const answer = await h.api('POST', `/api/sessions/${r.session.id}/answer`, { questionId: q.id, expectedTurn: q.turn, answer: selected.label });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const state = (await h.api('GET', '/api/state')).body;
  const started = state.sessions.find((s) => s.id === answer.body.sessionId);
  assert.equal(started.workspaceId, state.workspaces.find((w) => w.name === 'второй').id);
  assert.deepEqual(state.tasks.find((t) => t.id === started.taskId).publishTargets, ['release/1.54.1', 'develop']);
  await settle(started.id);
});

test('a branch question and a slash directive do not start a port task', async () => {
  const before = (await h.api('GET', '/api/state')).body.tasks.length;
  for (const prompt of ['Какая разница между release/1.5 и develop?', '/status release/1.5 develop']) {
    const r = (await h.api('POST', '/api/sessions', { kind: 'chat', workspaceId: ws.id, prompt })).body;
    assert.ok(!r.taskId);
    await settle(r.id);
  }
  assert.equal((await h.api('GET', '/api/state')).body.tasks.length, before);
});

test('bound task survives restart and resolves a new transfer with the agreed hotfix primary', async (t) => {
  const fixture = tmpDir();
  let srv;
  const tempRepo = makeRepo(path.join(fixture, 'repo'));
  gitIn(tempRepo, 'switch', '-c', 'hotfix/agreed');
  gitIn(tempRepo, 'commit', '--allow-empty', '-m', 'Hotfix baseline');
  gitIn(tempRepo, 'switch', 'develop');
  gitIn(tempRepo, 'branch', 'release/1.5');
  const options = { dataDir: path.join(fixture, 'data'), configFile: path.join(fixture, 'harness.config.json'), port: 0,
    configOverrides: { defaultAgent: 'mock', worktreeRoot: null, mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } } } };
  fs.copyFileSync(h.configFile, options.configFile);
  t.after(async () => { await srv?.close(); rmrf(fixture); });
  const api = async (method, p, body) => {
    const res = await fetch(srv.url + p, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify(data));
    return data;
  };
  const idle = (id) => waitFor(async () => {
    const s = (await api('GET', '/api/state')).sessions.find((s) => s.id === id);
    return s.turnCount > 0 && !s.pid && s.status !== 'running' && !s.turnClosing;
  });
  srv = await startServer(options);
  const { id } = await api('POST', '/api/workspaces', { path: tempRepo });
  const started = await api('POST', '/api/sessions', { workspaceId: id });
  const delivery = await api('POST', `/api/sessions/${started.id}/messages`, {
    text: 'Сделай хотфикс от `hotfix/agreed`, перенеси в develop', clientMessageId: 'hotfix-start' });
  await idle(delivery.sessionId);
  assert.equal((await api('GET', `/api/sessions/${started.id}/delivery/hotfix-start`)).sessionId, delivery.sessionId);
  await srv.close();
  srv = await startServer(options);
  const state = await api('GET', '/api/state');
  const original = state.sessions.find((s) => s.id === delivery.sessionId);
  assert.equal(gitIn(original.cwd, 'rev-parse', 'HEAD'), gitIn(tempRepo, 'rev-parse', 'hotfix/agreed'));
  await api('POST', `/api/sessions/${original.id}/messages`, { text: 'Теперь перенеси в release/1.5, открой PR в release/1.5', clientMessageId: 'hotfix-port' });
  await idle(original.id);
  const saved = (await api('GET', '/api/state')).tasks.find((task) => task.id === original.taskId);
  assert.deepEqual(saved.targets, ['hotfix/agreed', 'develop', 'release/1.5']);
  assert.deepEqual(saved.publishTargets, ['release/1.5']);
  const messages = await api('GET', `/api/sessions/${original.id}/messages`);
  assert.ok(messages.some((m) => m.kind === 'user' && m.clientMessageId === 'hotfix-port'));
});
