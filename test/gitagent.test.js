// Commit / push / PR through the agent (git.via "agent"): the agent runs git (the mock really does), the harness
// keeps the job open until that turn ends and checks the effect itself.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { execFileSync } from 'node:child_process';
import { startTestServer, tmpDir, rmrf, makeRepo, gitIn, waitFor } from './helpers.js';

const root = tmpDir();
const tempKeys = ['TEMP', 'TMP', 'TMPDIR'];
const originalTemp = tempKeys.map(key => process.env[key]);
let h;
let repo;
let sock;
const frames = [];

before(async () => {
  for (const key of tempKeys) process.env[key] = root;
  repo = makeRepo(path.join(root, 'work'));
  const bare = path.join(root, 'origin.git');
  fs.mkdirSync(bare);
  gitIn(bare, 'init', '-q', '--bare');
  gitIn(repo, 'remote', 'add', 'origin', bare.split(path.sep).join('/'));
  gitIn(repo, 'switch', '-q', '-c', 'feature/агент');
  h = await startTestServer({ agents: { mock: { env: { MOCK_GIT_TEST_ROOT: root } } } });
  sock = new WebSocket(`${h.srv.url.replace('http', 'ws')}/ws?token=${h.srv.token}`);
  sock.on('message', (raw) => { const f = JSON.parse(raw); if (f.t === 'job' || f.t === 'git.pushed') frames.push(f); });
  await new Promise((r) => sock.once('open', r));
});
after(async () => {
  sock.close();
  await h.close();
  for (const [i, key] of tempKeys.entries()) {
    if (originalTemp[i] === undefined) delete process.env[key];
    else process.env[key] = originalTemp[i];
  }
  rmrf(root);
});

let jobSeq = 0;
/** POST with a job id; → { body, end } where end resolves with the job's final frame. */
async function viaAgent(p, body) {
  const id = `job-git-agent-${String(++jobSeq).padStart(4, '0')}`;
  const r = await h.api('POST', p, { ...body, via: 'agent' }, { 'x-job-id': id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const end = waitFor(() => frames.find((f) => f.id === id && f.done), { timeout: 20000, what: `job ${id}` });
  return { body: r.body, end };
}
const head = () => gitIn(repo, 'rev-parse', 'HEAD');

function mockTurn(prompt) {
  const mock = fileURLToPath(new URL('../scripts/mock-agent.js', import.meta.url));
  return execFileSync(process.execPath, [mock, '-p', prompt], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, MOCK_GIT_TEST_ROOT: root, GIT_ALLOW_PROTOCOL: 'file' },
  });
}

test('ordinary mock text cannot commit or push even inside the fixture repository', () => {
  const before = head();
  assert.doesNotMatch(mockTurn('Пользователь явно просит отправить ветку. git push -u origin HEAD'), /RESULT: OK/);
  const staged = path.join(repo, 'mock.txt');
  fs.writeFileSync(staged, 'unchanged\n');
  gitIn(repo, 'add', '--', 'mock.txt');
  try {
    assert.doesNotMatch(mockTurn([
      'Пользователь явно просит закоммитить (не меняй):', 'mock message',
      'Выполни: закоммить только проиндексированные',
    ].join('\n')), /RESULT: [a-f0-9]{40}/);
    assert.equal(head(), before);
    assert.equal(gitIn(repo, 'diff', '--cached', '--name-only'), 'mock.txt');
  } finally {
    gitIn(repo, 'reset', '-q', '--', 'mock.txt');
    fs.unlinkSync(staged);
  }
  assert.equal(gitIn(path.join(root, 'origin.git'), 'for-each-ref'), '');
});

test('the mock push permit is single-use and refuses other origins before Git push', () => {
  const permit = path.join(root, 'allow-mock-push');
  const actual = gitIn(repo, 'remote', 'get-url', 'origin');
  const other = path.join(root, 'other.git');
  fs.mkdirSync(other);
  gitIn(other, 'init', '-q', '--bare');
  gitIn(repo, 'remote', 'set-url', '--push', 'origin', other);
  try {
    fs.writeFileSync(permit, '');
    assert.match(mockTurn('Fixture push'), /fixture origin is not the local bare repository/);
    assert.equal(fs.existsSync(permit), false);
    assert.equal(gitIn(other, 'for-each-ref'), '');
    assert.equal(gitIn(path.join(root, 'origin.git'), 'for-each-ref'), '');
  } finally {
    gitIn(repo, 'remote', 'set-url', '--push', 'origin', actual);
  }
});

test('commit through the agent: a «Коммит · <branch>» chat runs git with the exact message; the job ends with the hash', async () => {
  fs.writeFileSync(path.join(repo, 'a.txt'), 'один\n');
  const message = 'Добавлен файл a\n\nЗачем: проверка коммита через агента.';
  const { body, end } = await viaAgent('/api/git/commit', { cwd: repo, message });
  assert.equal(body.via, 'agent');
  assert.ok(body.job && body.sessionId);
  const done = await end;
  assert.equal(done.error, undefined, done.error);
  assert.deepEqual([done.result.ok, done.result.hash], [true, head()]);
  assert.equal(gitIn(repo, 'log', '-1', '--format=%B'), message);
  const chat = (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === body.sessionId);
  assert.deepEqual([chat.title, chat.gitChat], ['Коммит · feature/агент', true]);
  const asked = (await h.api('GET', `/api/sessions/${chat.id}/messages`)).body.find((m) => m.kind === 'user');
  assert.match(asked.text, /^Пользователь явно просит закоммитить изменения этого рабочего дерева\. Сообщение коммита \(утверждено пользователем, не меняй\):\nДобавлен файл a/);
  assert.match(asked.text, /RESULT: <хэш коммита> или RESULT: ERROR <причина>\.$/);

  fs.writeFileSync(path.join(repo, 'b.txt'), 'два\n');
  const again = await viaAgent('/api/git/commit', { cwd: repo, message: 'Второй коммит' });
  assert.notEqual(again.body.sessionId, body.sessionId, 'each approval has an independent checkout and session');
  assert.equal((await again.end).result.hash, head());
});

test('push through the agent sets the upstream; the job ends with the branch', async () => {
  assert.equal(frames.some(f => f.t === 'git.pushed'), false, 'local commits do not publish');
  fs.writeFileSync(path.join(root, 'allow-mock-push'), '');
  const { end } = await viaAgent('/api/git/push', { cwd: repo });
  const done = await end;
  assert.deepEqual([done.result.ok, done.result.branch], [true, 'origin/feature/агент']);
  assert.equal(gitIn(repo, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/feature/агент');
  const events = frames.filter(f => f.t === 'git.pushed');
  assert.equal(events.length, 1);
  const { originId } = (await h.api('GET', '/api/git/status?cwd=' + encodeURIComponent(repo))).body;
  assert.match(originId, /^[0-9a-f]{64}$/);
  assert.deepEqual([events[0].cwd, events[0].originId], [repo, originId]);
  assert.ok(!JSON.stringify(events).includes('origin.git'));
});

test('direct push notifies matching clones once and a failed push never publishes', async () => {
  const count = () => frames.filter(f => f.t === 'git.pushed').length;
  const initial = count();
  const clone = path.join(root, 'second');
  gitIn(root, 'clone', '-q', '-b', 'feature/агент', path.join(root, 'origin.git'), clone);
  const status = async () => (await h.api('GET', '/api/git/status?cwd=' + encodeURIComponent(clone))).body;
  assert.equal((await status()).originId, frames.find(f => f.t === 'git.pushed').originId);
  const push = () => h.api('POST', '/api/git/push', { cwd: clone, via: 'harness' });
  assert.equal((await push()).status, 200);
  await waitFor(() => count() === initial + 1);
  gitIn(clone, 'remote', 'remove', 'origin');
  assert.equal((await status()).originId, null);
  assert.notEqual((await push()).status, 200);
  assert.equal(count(), initial + 1);
});

test('a failure ends the job with the error and notifies; via harness is unchanged', async () => {
  fs.writeFileSync(path.join(repo, 'c.txt'), 'три\n');
  const before = head();
  const { body, end } = await viaAgent('/api/git/commit', { cwd: repo, message: 'не выйдет #gitfail' });
  const done = await end;
  assert.match(done.error, /отказано/);
  assert.equal(head(), before);
  const n = await waitFor(async () => (await h.api('GET', '/api/state')).body.notifications.find((x) => x.kind === 'error' && x.sessionId === body.sessionId));
  assert.match(n.text, /^Коммит через агента не выполнен: /);

  const direct = await h.api('POST', '/api/git/commit', { cwd: repo, message: 'напрямую', via: 'harness' });
  assert.match(direct.body.hash, /^[0-9a-f]{40}$/);
  assert.equal((await h.api('POST', '/api/git/commit', { cwd: repo, message: 'x', via: 'кто-то' })).status, 400);
});

test("a commit requested with a task worker uses a separate checkout", async () => {
  const t = (await h.api('POST', '/api/tasks', { title: 'задача агента' })).body;
  const w = (await h.api('POST', `/api/tasks/${t.id}/assign`, { agent: 'mock', cwd: repo })).body;
  await waitFor(async () => { const s = (await h.api('GET', '/api/state')).body.sessions.find((x) => x.id === w.id); return s.status !== 'running' && !s.pid; }, { what: 'worker idle' });
  fs.writeFileSync(path.join(repo, 'd.txt'), 'четыре\n');
  const { body, end } = await viaAgent('/api/git/commit', { cwd: repo, message: `${t.id} работа агента` });
  assert.notEqual(body.sessionId, w.id);
  assert.equal((await end).result.hash, head());
});

test('staged-only commit + push through the agent: one instruction, the job ends with hash and branch', async () => {
  const count = frames.filter(f => f.t === 'git.pushed').length;
  fs.writeFileSync(path.join(repo, 'e.txt'), 'пять\n');
  fs.writeFileSync(path.join(repo, 'f.txt'), 'шесть\n');
  assert.equal((await h.api('POST', '/api/git/stage', { cwd: repo, paths: ['e.txt'] })).status, 200);
  const { body, end } = await viaAgent('/api/git/commit', { cwd: repo, message: 'только e', staged: true, push: true });
  const done = await end;
  assert.equal(done.error, undefined, done.error);
  assert.deepEqual([done.result.hash, done.result.branch], [head(), 'origin/feature/агент']);
  assert.equal(gitIn(repo, 'show', '--name-only', '--format=', 'HEAD'), 'e.txt');
  assert.equal(gitIn(repo, 'rev-parse', '@{u}'), head());
  assert.equal(frames.filter(f => f.t === 'git.pushed').length, count + 1);
  const asked = (await h.api('GET', `/api/sessions/${body.sessionId}/messages`)).body.filter((m) => m.kind === 'user').at(-1);
  assert.match(asked.text, /закоммить только проиндексированные файлы \(git commit без git add\)/);
  assert.doesNotMatch(asked.text, /git push/);
});
