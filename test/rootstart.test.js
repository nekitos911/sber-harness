// «Взять в работу» without a sure repository starts in the projects folder: the agent (/full-task) picks the repos and
// creates the worktrees itself; a similarly named branch alone cannot bind a checkout.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, makeRepo, tmpDir, rmrf, gitIn, waitFor } from './helpers.js';

const root = tmpDir();
const payments = path.join(root, 'payments-service');
const ledger = path.join(root, 'ledger');
const argvFile = path.join(root, 'argv.ndjson');
let h;
let wp;
let wl;

before(async () => {
  makeRepo(payments);
  makeRepo(ledger);
  process.env.MOCK_AGENT_ARGV_FILE = argvFile;
  h = await startTestServer();
  wp = (await h.api('POST', '/api/workspaces', { path: payments })).body;
  wl = (await h.api('POST', '/api/workspaces', { path: ledger })).body;
});
after(async () => {
  delete process.env.MOCK_AGENT_ARGV_FILE;
  await h.close();
  rmrf(root);
});

const state = async () => (await h.api('GET', '/api/state')).body;
const task = async (id) => (await state()).tasks.find((t) => t.id === id);
const stopAll = async () => {
  for (const s of (await state()).sessions) if (s.pid) await h.api('POST', `/api/sessions/${s.id}/stop`);
  await waitFor(async () => (await state()).sessions.every((x) => !x.pid), { what: 'stopped' });
};

test('the repository named in the task (high confidence) gets the worktree', async () => {
  const t = (await h.api('POST', '/api/tasks', { title: 'Отчёт', description: 'Поправить выгрузку в ledger за ноябрь' })).body;
  assert.deepEqual([t.suggestedWorkspace.id, t.suggestedWorkspace.confidence], [wl.id, 'high']);
  const s = (await h.api('POST', `/api/tasks/${t.id}/start`, { agent: 'mock' })).body;
  assert.ok(s.cwd.includes('ledger-worktrees'), s.cwd);
  assert.deepEqual([(await task(t.id)).workspaceId, (await task(t.id)).branch], [wl.id, `feature/${t.id}`]);
  await stopAll();
});

test('no sure repository: the projects folder, no worktree; matching branch names do not establish ownership', async () => {
  const t = (await h.api('POST', '/api/tasks', { title: 'Общая доработка расчёта' })).body;
  assert.equal(t.suggestedWorkspace, null);
  const s = (await h.api('POST', `/api/tasks/${t.id}/start`, { agent: 'mock' })).body;
  assert.deepEqual([s.cwd, s.atRoot, s.role], [root, true, 'worker']);
  const started = await task(t.id);
  assert.deepEqual([started.status, started.branch, started.workspaceId, started.location], ['in_progress', null, null, 'root']);
  const run = await waitFor(() => {
    try {
      return fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((r) => r.env.HARNESS_SESSION_ID === s.id);
    } catch {
      return null;
    }
  }, { what: 'root turn' });
  const prompt = run.argv[run.argv.indexOf('-p') + 1];
  assert.match(prompt, new RegExp(`главный агент задачи в папке со всеми проектами \\(${root.replace(/[\\.()]/g, '\\$&')}\\)`));
  assert.match(prompt, /Код правят разработчики, не ты: для каждого репозитория вызови mcp__harness__agent/, 'the main agent hands each repository to a developer');
  assert.match(prompt, new RegExp(`<repo>-worktrees.${t.id}, ветка feature/${t.id} от develop`));
  assert.ok(!prompt.includes('Stay on your branch'), 'the agent creates branches itself here');
  await stopAll();

  // These external Git commands have no agent-owned receipt.
  const wtPath = path.join(root, 'payments-service-worktrees', t.id);
  gitIn(payments, 'worktree', 'add', '-q', '-b', `feature/${t.id}`, wtPath);
  gitIn(payments, 'worktree', 'add', '-q', '-b', `feature/${t.id}0-other`, path.join(root, 'payments-service-worktrees', 'other'));
  await h.api('GET', `/api/workspaces/${wp.id}/worktrees`);
  const linked = await task(t.id);
  assert.deepEqual(linked.worktrees ?? [], []);
  assert.deepEqual([linked.branch, linked.workspaceId], [null, null]);
  assert.ok(!linked.log.some(l => l.type === 'worktree'));
});

test('location root is honoured even with a sure repository; an explicit workspaceId wins over everything', async () => {
  const t = (await h.api('POST', '/api/tasks', { title: 'ledger: сверка' })).body;
  const s = (await h.api('POST', `/api/tasks/${t.id}/start`, { agent: 'mock', location: 'root' })).body;
  assert.equal(s.cwd, root);
  await stopAll();
  const u = (await h.api('POST', '/api/tasks', { title: 'ledger: ещё' })).body;
  const w = (await h.api('POST', `/api/tasks/${u.id}/start`, { agent: 'mock', workspaceId: wp.id })).body;
  assert.ok(w.cwd.includes('payments-service-worktrees'), w.cwd);
  assert.equal((await h.api('POST', `/api/tasks/${u.id}/start`, { location: 'elsewhere' })).status, 400);
  await stopAll();
});


test('a chat folder cannot redirect a task pinned to another repository', async () => {
  const t = (await h.api('POST', '/api/tasks', { title: 'Проверка расчёта', workspaceId: wp.id })).body;
  const draft = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', workspaceId: wl.id, cwd: ledger })).body;
  assert.ok(draft.id, draft.error);
  const text = 'Возьми в работу задачу ' + t.id;
  const sent = await h.api('POST', `/api/sessions/${draft.id}/messages`, { text, clientMessageId: 'different-repo-1' });
  assert.equal(sent.status, 409, sent.body.error);
  const saved = await task(t.id);
  assert.equal(saved.workspaceId, wp.id);
  assert.equal(saved.assigneeSessionId, null);
  assert.equal(saved.status, t.status);
  assert.doesNotMatch(gitIn(ledger, 'worktree', 'list', '--porcelain'), new RegExp(`feature/${t.id}`));
  const selected = await h.api('POST', '/api/handoff', { agent: 'mock', workspaceId: wp.id, input: text });
  assert.equal(selected.status, 200, selected.body.error);
  const commonDir = cwd => gitIn(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  assert.equal(commonDir(selected.body.session.cwd), commonDir(payments));
  assert.equal((await task(t.id)).assigneeSessionId, selected.body.session.id);
  await stopAll();
});

test('returning to an assigned task sends a clarification once and a bare jump sends nothing', async () => {
  const t = (await h.api('POST', '/api/tasks', { title: 'Проверка выгрузки', workspaceId: wl.id })).body;
  const owner = (await h.api('POST', `/api/tasks/${t.id}/start`, { agent: 'mock' })).body;
  const draft = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', workspaceId: wl.id, cwd: ledger })).body;
  assert.ok(owner.id && draft.id, owner.error || draft.error);
  const route = `/api/sessions/${draft.id}/messages`;
  const command = 'Возьми в работу задачу ' + t.id;
  const jump = await h.api('POST', route, { text: command, clientMessageId: 'assigned-jump-1' });
  assert.equal(jump.body.sessionId, owner.id);
  assert.equal(jump.body.receipt, undefined);
  const upload = await fetch(h.srv.url + `/api/sessions/${draft.id}/attachments?name=criteria.txt`, {
    method: 'POST', headers: { 'x-harness-token': h.srv.token }, body: 'Synthetic acceptance criteria',
  });
  assert.equal(upload.status, 200);
  const { path: file } = await upload.json();
  const clarification = { text: command + '\nПроверь требования.\n\nВложения:\n1. ' + file, clientMessageId: 'assigned-note-1' };
  const sent = await h.api('POST', route, clarification);
  assert.equal(sent.status, 200, sent.body.error);
  assert.equal(sent.body.sessionId, owner.id);
  assert.equal(sent.body.receipt?.clientMessageId, clarification.clientMessageId);
  const retry = await h.api('POST', route, clarification);
  assert.equal(retry.body.receipt.id, sent.body.receipt.id);
  const messages = () => h.api('GET', `/api/sessions/${owner.id}/messages`).then(r => r.body);
  await waitFor(async () => (await messages()).some(m => m.clientMessageId === clarification.clientMessageId));
  const userMessages = (await messages()).filter(m => m.kind === 'user');
  assert.deepEqual(userMessages.filter(m => m.clientMessageId === clarification.clientMessageId).map(m => m.requestText), [clarification.text]);
  assert.ok(!userMessages.some(m => m.clientMessageId === 'assigned-jump-1'));
  const ownerAttachments = path.join(h.dataDir, 'runs', owner.id, 'attachments');
  const copies = fs.readdirSync(ownerAttachments);
  assert.equal(copies.length, 1);
  assert.equal(fs.readFileSync(path.join(ownerAttachments, copies[0]), 'utf8'), 'Synthetic acceptance criteria');

  const homeBody = { input: command + '\nДобавь проверку границы.', requestId: 'same-home-note-42', agent: 'mock' };
  const submit = () => h.api('POST', '/api/handoff', homeBody);
  const home = await submit();
  assert.equal(home.body.session.id, owner.id);
  assert.equal(home.body.receipt?.clientMessageId, homeBody.requestId);
  assert.equal((await submit()).body.receipt.id, home.body.receipt.id);

  await waitFor(async () => !(await state()).sessions.find(s => s.id === owner.id).pid);
  const stopped = await h.api('POST', `/api/sessions/${owner.id}/stop`);
  assert.equal(stopped.status, 200);
  await waitFor(async () => (await state()).sessions.find(s => s.id === owner.id).status === 'stopped');
  const blocked = await h.api('POST', route, { text: command + '\nУточни границу ещё раз.', clientMessageId: 'stopped-note-1' });
  assert.equal(blocked.status, 409);
  assert.equal((await state()).sessions.find(s => s.id === owner.id).status, 'stopped');
});
