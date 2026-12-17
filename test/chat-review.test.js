import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startServer } from '../server/index.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

function assertChangeReview(session, turn, state, reviewerId) {
  const review = session.changeReview;
  assert.ok(Number.isSafeInteger(review?.at) && review.at > 0, JSON.stringify(review));
  assert.deepEqual(review, { turn, state, at: review.at, ...(reviewerId && { reviewerId }) });
}

test('обычный чат оценивает действительную правку до запуска независимого ревьюера', async t => {
  const cwd = makeRepo(tmpDir());
  const yaml = path.join(cwd, 'app.yml');
  fs.writeFileSync(yaml, 'cache:\n  ttl: 30\n');
  gitIn(cwd, 'add', 'app.yml');
  gitIn(cwd, 'commit', '-qm', 'config');
  const h = await startTestServer({ agents: { mock: { modelsDiscovery: null,
    settings: { agents: { allowedGrades: ['default', 'review', 'strong'], modelGrades: {
      default: 'DeepSeek-V4.1-Flash-1017', review: 'DeepSeek-V4.1-Flash-1017', strong: 'GLM-5.3-Flash',
    } } } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const ws = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  const author = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', workspaceId: ws.id, model: 'DeepSeek-V4.1-Flash-1017' })).body;
  assert.ok(author.id, JSON.stringify(author));
  const headers = { 'x-harness-session': author.id };
  const args = { review_changes: true, spec: 'Проверь сохранение срока хранения. #done Проверено' };
  const inspect = async () => (await h.api('GET', '/api/state')).body.sessions;
  const current = async () => (await inspect()).find(s => s.id === author.id);
  const env = { ...process.env, HARNESS_TOKEN: h.srv.token, HARNESS_URL: h.srv.url, HARNESS_SESSION_ID: author.id, HARNESS_RETRY_MS: '2000' };
  delete env.HARNESS_SERVER_JSON;
  delete env.HARNESS_CREDENTIAL_EXCHANGE;
  const run = async () => JSON.parse((await promisify(execFile)(process.execPath,
    ['mcp/harness-mcp.js', 'call', 'worker_run', JSON.stringify(args)], { env, windowsHide: true, timeout: 30000 })).stdout);
  const tools = (await h.api('GET', '/api/agent/tools', undefined, headers)).body;
  assert.equal(tools.find(tool => tool.name === 'worker_run').inputSchema.properties.review_changes.type, 'boolean');
  fs.writeFileSync(yaml, 'cache:\n  ttl: 45\n');
  assert.equal((await h.api('POST', `/api/sessions/${author.id}/messages`, {
    text: '#say Запускаю worker_run(review_changes:true).\n#slow',
  })).status, 200);
  const { turnCount: turn, mcpLease } = await waitFor(async () => {
    const s = await current();
    const messages = (await h.api('GET', `/api/sessions/${author.id}/messages`)).body;
    return s.mcpLease && messages.some(m => m.kind === 'assistant' && m.text.includes('Запускаю worker_run')) && s;
  });
  const scoped = { ...headers, 'x-harness-token': deriveMcpToken(h.srv.token, author.id, mcpLease.id) };
  assert.equal((await h.api('POST', '/api/agent/check_in', {}, scoped)).status, 200);
  assert.match(gitIn(cwd, 'diff'), /\+  ttl: 45/);
  assert.equal((await current()).changeReview, undefined);
  assert.equal((await inspect()).length, 1);
  const scopedTools = (await h.api('GET', '/api/agent/tools', undefined, scoped)).body;
  assert.equal(scopedTools.find(tool => tool.name === 'worker_run').inputSchema.properties.title.type, 'string');
  const assessed = await h.api('POST', '/api/agent/worker_run', { ...args, title: 'Проверка' }, scoped);
  assert.equal(assessed.status, 200, JSON.stringify(assessed.body));
  assert.equal(assessed.body.status, 'not_needed');
  assertChangeReview(await current(), turn, 'not_needed');
  await waitFor(async () => (await current()).status === 'idle');

  fs.writeFileSync(yaml, 'cache:\n  ttl: 30\n');
  assert.equal((await run()).status, 'not_needed');
  assertChangeReview(await current(), turn, 'not_needed');
  fs.writeFileSync(yaml, 'cache:\n  ttl: 45\n');
  assert.equal((await run()).status, 'not_needed');
  assert.equal((await inspect()).length, 1);
  const unsafe = await h.api('POST', '/api/agent/worker_run', { ...args, approvalMode: 'yolo' }, headers);
  assert.equal(unsafe.status, 400);
  assert.match(unsafe.body.error, /строковый title/);
  assertChangeReview(await current(), turn, 'failed');
  fs.writeFileSync(path.join(cwd, 'server.js'), 'export const ttl = 45;\n');
  const slow = { ...args, spec: args.spec + '\n#slow' };
  const start = (title) => h.api('POST', '/api/agent/worker_run', { ...slow, title }, headers);
  const [first, duplicate] = await Promise.all([start('Произвольный заголовок #fail'), start('Другой заголовок')]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
  assert.ok(first.body.sessionId);
  assert.equal(duplicate.body.sessionId, first.body.sessionId);
  assertChangeReview(await current(), turn, 'running', first.body.sessionId);
  assert.equal((await inspect()).length, 2);
  const wait = (id) => h.api('GET', `/api/agent/worker_wait?sessionId=${id}&timeoutMs=15000`, undefined, headers);
  const result = (await wait(first.body.sessionId)).body;
  assert.equal(result.status, 'done', JSON.stringify(result));
  assertChangeReview(await current(), turn, 'reported', first.body.sessionId);
  const reviewer = (await inspect()).find(s => s.id === result.sessionId);
  assert.equal(reviewer.parentId, author.id);
  assert.equal(reviewer.model, 'GLM-5.3-Flash');
  assert.equal(reviewer.readOnly, true);
  assert.equal(reviewer.approvalMode, 'default');
  assert.equal(reviewer.approvalPolicy.scope, 'restricted');
  assert.equal((await h.api('POST', '/api/agent/worktree_claim', {}, { 'x-harness-session': reviewer.id })).status, 403);
  assert.equal(reviewer.title, 'Независимое ревью');
  assert.equal(reviewer.cwd, cwd);
  assert.equal(fs.readFileSync(yaml, 'utf8'), 'cache:\n  ttl: 45\n');
});

test('поздний отчёт старого ревью не меняет исход новой попытки в том же чате', async t => {
  const root = tmpDir();
  const cwd = makeRepo(path.join(root, 'repo'));
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(root); });
  const ws = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  const create = async input => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', ...input })).body;
  const author = await create({ workspaceId: ws.id });
  const otherTree = (await h.api('POST', `/api/workspaces/${ws.id}/worktrees`, { name: 'review-other-tree' })).body;
  assert.ok(otherTree.path);
  const other = await create({ cwd: otherTree.path });
  assert.ok(other.id);
  const sessions = async () => (await h.api('GET', '/api/state')).body.sessions;
  const current = async id => (await sessions()).find(s => s.id === id);
  const headers = { 'x-harness-session': author.id };
  const start = (spec, extra = {}, actor = headers) =>
    h.api('POST', '/api/agent/worker_run', { review_changes: true, spec, ...extra }, actor);
  const wait = async id => (await h.api('GET', `/api/agent/worker_wait?sessionId=${id}&timeoutMs=15000`, undefined, headers)).body;

  fs.writeFileSync(path.join(cwd, 'server.js'), 'export const value = 45;\n');
  const denied = await start('Попытка сменить дерево', { worktree: 'new', title: 'Проверка' });
  assert.equal(denied.status, 400);
  assertChangeReview(await current(author.id), 0, 'failed');
  assert.equal((await sessions()).length, 2);
  const old = await start('Проверь изменения. #slow\n#done Первый отчёт');
  assert.equal(old.status, 200, JSON.stringify(old.body));
  assertChangeReview(await current(author.id), 0, 'running', old.body.sessionId);
  const blockedReuse = await start('Проверь изменения. #slow\n#done Первый отчёт', { description: 'Лишнее поле', title: 'Проверка' });
  assert.equal(blockedReuse.status, 400);
  assertChangeReview(await current(author.id), 0, 'failed');
  assert.equal((await current(other.id)).changeReview, undefined);
  assert.equal((await start('Проверь второе дерево', {}, { 'x-harness-session': other.id })).body.status, 'not_needed');
  assertChangeReview(await current(other.id), 0, 'not_needed');

  const next = await start('Ревьюер завершит ход без отчёта');
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.notEqual(next.body.sessionId, old.body.sessionId);
  assert.equal((await wait(next.body.sessionId)).status, 'no_report');
  assertChangeReview(await current(author.id), 0, 'failed', next.body.sessionId);
  const latest = (await current(author.id)).changeReview;
  assert.equal((await wait(old.body.sessionId)).status, 'done');
  assert.deepEqual((await current(author.id)).changeReview, latest);
  assertChangeReview(await current(other.id), 0, 'not_needed');

  const stopped = await start('Остановленный ревьюер #slow');
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.equal((await h.api('POST', `/api/sessions/${stopped.body.sessionId}/stop`)).status, 200);
  assert.equal((await wait(stopped.body.sessionId)).status, 'stopped');
  assertChangeReview(await current(author.id), 0, 'failed', stopped.body.sessionId);

  const failedTurn = (await current(author.id)).turnCount;
  const rejected = await start('Ревьюер зафиксирует сбой. #fail');
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal((await wait(rejected.body.sessionId)).status, 'failed');
  assertChangeReview(await current(author.id), failedTurn, 'failed', rejected.body.sessionId);
});

test('перезапуск завершает прерванную оценку и запуск без живого ревьюера', async t => {
  const cwd = makeRepo(tmpDir());
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(cwd); });
  const ws = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  const create = async () => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', workspaceId: ws.id })).body;
  const assessing = await create();
  const running = await create();
  await h.srv.close();
  const dbFile = path.join(h.dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const at = Date.now();
  const reviewerId = 's_missing';
  db.sessions.find(s => s.id === assessing.id).changeReview = { turn: 0, state: 'assessing', at };
  db.sessions.find(s => s.id === running.id).changeReview = { turn: 0, state: 'running', at, reviewerId };
  fs.writeFileSync(dbFile, JSON.stringify(db));

  const restarted = await startServer({
    dataDir: h.dataDir, configFile: h.configFile, port: 0,
    configOverrides: { defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false },
      integrations: { tasks: { enabled: false } }, agents: { mock: { modelsDiscovery: null } } },
  });
  try {
    const response = await fetch(restarted.url + '/api/state', { headers: { 'x-harness-token': restarted.token } });
    assert.equal(response.status, 200);
    const { sessions } = await response.json();
    assertChangeReview(sessions.find(s => s.id === assessing.id), 0, 'failed');
    assertChangeReview(sessions.find(s => s.id === running.id), 0, 'failed', reviewerId);
  } finally { await restarted.close(); }
});
