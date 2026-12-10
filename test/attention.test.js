// What needs the user: waitingFor (ask, the CLI's question tool, headless permission denials), stalled turns.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseQuestion, permissionPattern } from '../server/sessions.js';
import { startServer } from '../server/index.js';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';

const root = tmpDir();
const argvFile = path.join(root, 'argv.ndjson');
let h;

before(async () => {
  process.env.MOCK_AGENT_ARGV_FILE = argvFile;
  h = await startTestServer({
    session: { stallSec: 1, stallCheckSec: 0.2 },
    agents: {
      mocksb: { launcher: 'mock', label: 'Mock (sandbox)', approvalMode: 'auto', approvalModes: ['plan', 'default', 'auto-edit', 'auto'], autoSandbox: 'workspace', approvalModeMap: { auto: 'auto-edit' }, allowedTools: ['run_shell_command(git)'] },
      acpsb: { launcher: 'mock', transport: 'acp', approvalMode: 'auto', approvalModes: ['default', 'auto'], autoSandbox: 'workspace',
        command: [process.execPath, path.resolve('scripts/mock-acp-agent.js')] },
    },
  });
});
after(async () => {
  delete process.env.MOCK_AGENT_ARGV_FILE;
  await h.close();
  rmrf(root);
});

const session = async (id) => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
const messages = async (id) => (await h.api('GET', `/api/sessions/${id}/messages`)).body;
// idle = the turn and its process are over and nothing waits in the queue (a lingering process keeps a message queued)
const idle = (id) => waitFor(async () => { const x = await session(id); return x.status === 'idle' && !x.queued && !x.pid && !x.turnClosing; }, { what: `${id} idle` });
const runs = (sid) => fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.env.HARNESS_SESSION_ID === sid);
const modes = (sid) => runs(sid).map((r) => r.argv[r.argv.indexOf('--approval-mode') + 1]);
const allowedIn = (argv) => argv.flatMap((a, i) => (a === '--allowed-tools' ? [argv[i + 1]] : []));

test('ask: only an addressed answer closes the matching question and notification', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: '#ask Какой порт? | 8080 | 9090' })).body;
  await idle(s.id);
  assert.equal((await session(s.id)).waitingFor, 'answer');
  const note = () => h.api('GET', '/api/state').then((r) => r.body.notifications.find((n) => n.kind === 'question' && n.sessionId === s.id));
  assert.deepEqual([(await note()).read, !!(await note()).answered], [false, false]);
  const q = (await messages(s.id)).find((m) => m.kind === 'question');
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'Обычное сообщение', deliveryMode: 'steer' });
  assert.equal((await session(s.id)).waitingFor, 'answer');
  const answer = { questionId: q.id, expectedTurn: q.turn, answer: '8080' };
  const path = `/api/sessions/${s.id}/answer`;
  assert.equal((await h.api('POST', path, { ...answer, expectedTurn: q.turn + 1 })).status, 409);
  assert.equal((await h.api('POST', path, answer)).status, 200);
  assert.equal((await h.api('POST', path, answer)).status, 200);
  assert.equal((await h.api('POST', path, { ...answer, answer: '9090' })).status, 409);
  assert.equal((await session(s.id)).waitingFor, null);
  assert.deepEqual([(await note()).read, (await note()).answered], [true, true], 'its Inbox entry is answered and read');
  await idle(s.id);
});

test("the CLI's own question tool becomes a question card; its headless tool result stays hidden", async () => {
  assert.deepEqual(parseQuestion({ question: 'Да?', options: ['да', { label: 'нет', description: 'отказ' }] }),
    { text: 'Да?', options: [{ label: 'да' }, { label: 'нет', description: 'отказ' }], multiSelect: false });
  // several questions in one call: none is lost — one card with all of them
  const many = parseQuestion({ questions: [{ question: 'Где файлы?', header: 'Папка', options: [{ label: 'в tmp' }, { label: 'в проекте' }] }, { question: 'Проверять модели?', options: ['да', 'нет'] }, { question: 'Разрешить запись?', multiSelect: true, options: ['скиллы', 'запись'] }] });
  assert.equal(many.parts.length, 3);
  assert.equal(many.text, '1. Где файлы?\n2. Проверять модели?\n3. Разрешить запись?');
  assert.deepEqual([many.parts[0].header, many.parts[1].options.map((o) => o.label), many.parts[2].multiSelect], ['Папка', ['да', 'нет'], true]);
  assert.equal(parseQuestion({ questions: [{ question: 'Один?' }] }).parts, undefined, 'one question: the plain card');
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: '#question Какую БД? | Postgres | Oracle' })).body;
  await idle(s.id);
  const msgs = await messages(s.id);
  const q = msgs.find((m) => m.kind === 'question');
  assert.deepEqual(q.question, { id: 'q_1', text: 'Какую БД?', options: [{ label: 'Postgres' }, { label: 'Oracle' }], multiSelect: false });
  assert.ok(!msgs.some((m) => m.kind === 'tool' && m.tool.id === 'q_1'), 'no tool card for the question call');
  assert.equal((await session(s.id)).waitingFor, 'answer');
  const worker = await h.api('POST', '/api/agent/worker_start', { title: 'Review', spec: '#done Review complete', worktree: 'current' }, { 'x-harness-session': s.id });
  assert.equal(worker.status, 200);
  await waitFor(async () => (await session(s.id)).queue.some((item) => item.from === worker.body.id && item.text.includes('Review complete')), { what: 'child report queued behind question' });
  assert.equal((await session(s.id)).waitingFor, 'answer');
  assert.equal((await messages(s.id)).find((m) => m.id === q.id).question.answered, undefined);
  // answered in the chat: the card records the answer (and when)
  await h.api('POST', `/api/sessions/${s.id}/answer`, { questionId: q.id, expectedTurn: q.turn, answer: 'Postgres' });
  const answered = (await messages(s.id)).find((m) => m.kind === 'question').question;
  assert.deepEqual([answered.answered, answered.answer, typeof answered.answeredAt], [true, 'Postgres', 'number']);
  await idle(s.id);
  assert.ok((await messages(s.id)).some((m) => m.from === worker.body.id && m.text.includes('Review complete')));
});

test('allow-list patterns from denied calls', () => {
  assert.equal(permissionPattern('run_shell_command', { command: 'cd /d C:\\x && git status' }), 'run_shell_command(git)');
  assert.equal(permissionPattern('run_shell_command', { command: '"C:/Program Files/Git/bin/git.exe" log' }), 'run_shell_command(git)');
  assert.equal(permissionPattern('run_shell_command', { command: 'npm.cmd test' }), 'run_shell_command(npm)');
  assert.equal(permissionPattern('write_file', { path: 'a' }), 'write_file');
});

test('an ordinary tool error that mentions «permission» / «запрещён» in its arguments is not a denial: no card', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: '#toolerror' })).body;
  await idle(s.id);
  const msgs = await messages(s.id);
  assert.equal(msgs.find((m) => m.tool?.id === 'err_1').tool.status, 'error');
  assert.ok(!msgs.some((m) => m.kind === 'permission'), 'no «CLI отклонил действие» card');
  assert.ok(!(await h.api('GET', '/api/state')).body.sessions.find((x) => x.id === s.id).waitingFor);
});

test('headless denial: a card with the allow-list pattern; allow_once grants it for the next turn only; allow_session keeps it', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, approvalMode: 'auto', prompt: '#deny run_shell_command cd /d C:\\x && git status' })).body;
  await idle(s.id);
  const card = (await messages(s.id)).find((m) => m.kind === 'permission');
  assert.deepEqual([card.permission.tool, card.permission.pattern, card.permission.transport, card.permission.answered, card.permission.options.map((o) => o.id)],
    ['run_shell_command', 'run_shell_command(git)', 'headless', false, ['allow_once', 'allow_session', 'reject']]);
  assert.match(card.permission.reason, /requires permission to use "run_shell_command"/);
  assert.equal((await session(s.id)).waitingFor, 'permission');

  assert.equal((await h.api('POST', `/api/sessions/${s.id}/permission`, { permissionId: card.permission.id, optionId: 'maybe' })).status, 400);
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/permission`, { permissionId: card.permission.id, optionId: 'allow_once' })).status, 200);
  assert.equal((await session(s.id)).waitingFor, null);
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'user' && m.text.startsWith('Разрешено: повтори run_shell_command cd /d')), { what: 'allow message' });
  await idle(s.id);
  const resolved = (await messages(s.id)).find((m) => m.kind === 'permission');
  assert.deepEqual([resolved.permission.resolved, resolved.permission.answered], ['allow_once', true]);
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/permission`, { permissionId: card.permission.id, optionId: 'reject' })).status, 409);
  assert.deepEqual(allowedIn(runs(s.id)[1].argv), ['run_shell_command(git)'], 'the retry turn has the grant');
  assert.equal(modes(s.id)[1], modes(s.id)[0], 'no approval-mode escalation');

  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'дальше' });
  await waitFor(() => runs(s.id).length === 3, { what: 'turn 3' });
  await idle(s.id);
  assert.deepEqual(allowedIn(runs(s.id)[2].argv), [], 'a one-turn grant is gone afterwards');

  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: '#deny run_shell_command mvn -q test' });
  await idle(s.id);
  const second = (await messages(s.id)).filter((m) => m.kind === 'permission').at(-1);
  await h.api('POST', `/api/sessions/${s.id}/permission`, { permissionId: second.permission.id, optionId: 'allow_session' });
  await idle(s.id);
  assert.deepEqual((await session(s.id)).allowedTools, ['run_shell_command(mvn)']);
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'ещё' });
  await waitFor(() => runs(s.id).length === 6, { what: 'a later turn' });
  await idle(s.id);
  assert.deepEqual(allowedIn(runs(s.id)[5].argv), ['run_shell_command(mvn)'], 'a session grant stays');
  assert.deepEqual((await h.api('PATCH', `/api/sessions/${s.id}`, { allowedTools: [] })).body.allowedTools, []);

  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: '#deny edit' });
  await idle(s.id);
  const third = (await messages(s.id)).filter((m) => m.kind === 'permission').at(-1);
  await h.api('POST', `/api/sessions/${s.id}/permission`, { permissionId: third.permission.id, optionId: 'reject', note: 'лучше через git clean' });
  await waitFor(async () => (await messages(s.id)).some((m) => m.kind === 'user' && m.text === 'Не выполняй это (edit); найди другой путь или спроси.\n\nлучше через git clean'), { what: 'reject message' });
  await idle(s.id);
});

test('a sub-agent denial lands in the parent chat; a repeated stderr warning is one message with a count', async () => {
  await h.api('PUT', '/api/settings', { orchestration: { subagents: 'builtin' } });
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: '#subdeny #warn' })).body;
  await idle(s.id);
  const card = (await messages(s.id)).find((m) => m.kind === 'permission');
  const sub = (await h.api('GET', '/api/state')).body.sessions.find((x) => x.virtual && x.parentId === s.id);
  assert.deepEqual([card.permission.pattern, card.permission.fromSubSessionId, card.from], ['run_shell_command(mvn)', sub.id, sub.id]);
  assert.match(card.text, /^субагент java-reviewer: run_shell_command/);
  // The settled sub-agent stays out of the archive; its permission card is still actionable in the parent.
  assert.ok(!sub.archived);
  assert.equal(card.permission.resolved, null);
  await h.api('POST', `/api/sessions/${s.id}/permission`, { permissionId: card.permission.id, optionId: 'allow_once' });
  await waitFor(() => runs(s.id).length === 2, { what: 'granted turn' });
  assert.ok(allowedIn(runs(s.id)[1].argv).includes('run_shell_command(mvn)'));
  await idle(s.id);
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: '#warn' });
  await waitFor(async () => (await messages(s.id)).filter((m) => m.kind === 'user').length === 3, { what: 'turn 3' });
  await idle(s.id);
  const warns = (await messages(s.id)).filter((m) => m.kind === 'system' && m.text.startsWith('⚠ Warning: MCP server'));
  assert.deepEqual([warns.length, warns[0].count], [1, 2]);
});

test('stalled: a running turn without events past session.stallSec flips stalled, and back when it ends', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root, prompt: '#silent' })).body;
  await waitFor(async () => (await session(s.id)).stalled === true, { what: 'stalled' });
  const st = await session(s.id);
  assert.deepEqual([st.status, st.lastEventAt], ['running', null]);
  await h.api('POST', `/api/sessions/${s.id}/stop`);
  await waitFor(async () => (await session(s.id)).pid === null, { what: 'stopped' });
  assert.equal((await session(s.id)).stalled, false);
});

test('a sandbox startup failure keeps the receipt queued until an explicit retry, with the selected sandbox intact', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mocksb', cwd: root, approvalMode: 'auto' })).body;
  const endpoint = `/api/sessions/${s.id}`;
  const send = () => h.api('POST', endpoint + '/queue/send', {});
  const failed = async count => waitFor(async () => {
    const current = await session(s.id);
    return current.status === 'error' && !current.pid && runs(s.id).length === count ? current : null;
  }, { what: 'sandbox refusal', timeout: 10000 });
  const posted = await h.api('POST', endpoint + '/messages', { text: '#sandboxfail привет', clientMessageId: 'sandbox-start-receipt' });
  assert.equal(posted.status, 200);
  const receipt = posted.body.receipt.id;
  const held = await failed(1);
  assert.equal(held.sandboxBlocked, true);
  assert.equal(held.queue[0].id, receipt);
  assert.equal(held.startRetryAt, null);
  const firstUser = (await messages(s.id)).find(m => m.kind === 'user');
  assert.equal(firstUser.deliveryState, 'queued');
  assert.deepEqual(modes(s.id), ['auto']);
  assert.deepEqual(runs(s.id).map(run => run.actionSandbox), ['workspace']);
  const info = (await h.api('GET', '/api/agents/mocksb/info')).body;
  assert.equal(info.sandboxBroken.phase, 'startup');
  assert.match(info.sandboxBroken.error, /Failed to start the action sandbox/);
  const configured = (await h.api('GET', '/api/settings')).body.agents.mocksb;
  assert.equal(configured.autoSandbox, 'workspace');
  assert.deepEqual(configured.sandboxBroken, info.sandboxBroken);
  assert.ok((await h.api('GET', '/api/state')).body.notifications.some(n => n.sessionId === s.id && /Песочница GigaCode не запустилась/.test(n.text)));

  assert.deepEqual((await h.api('POST', '/api/agents/mocksb/sandbox/recheck')).body, { sandboxBroken: null });
  assert.equal((await h.api('GET', '/api/agents/mocksb/info')).body.sandboxBroken, null);
  assert.equal((await session(s.id)).queue[0].id, receipt);
  assert.equal(runs(s.id).length, 1, 'recheck does not send the queue');

  await send();
  assert.equal((await failed(2)).queue[0].id, receipt);
  assert.deepEqual(modes(s.id), ['auto', 'auto']);

  await h.api('PATCH', endpoint, { approvalMode: 'auto-edit' });
  await send();
  assert.equal((await failed(3)).queue[0].id, receipt);
  assert.deepEqual(modes(s.id), ['auto', 'auto', 'auto-edit']);
  assert.deepEqual(runs(s.id).map(run => run.actionSandbox), ['workspace', 'workspace', 'workspace']);
  assert.deepEqual(allowedIn(runs(s.id)[2].argv), ['run_shell_command(git)']);

  try {
    assert.equal((await h.api('PUT', '/api/settings', { agents: { mocksb: { autoSandbox: null } } })).status, 200);
    await send();
    await idle(s.id);
    assert.deepEqual(runs(s.id).map(run => run.actionSandbox), ['workspace', 'workspace', 'workspace', null]);
    const inputs = (await messages(s.id)).filter(m => m.kind === 'user');
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].queueId, receipt);
    assert.equal(inputs[0].deliveryState, 'completed');
  } finally {
    await h.api('PUT', '/api/settings', { agents: { mocksb: { autoSandbox: 'workspace' } } });
    await h.api('POST', '/api/agents/mocksb/sandbox/recheck');
  }
});

test('a command failing inside the sandbox leaves later turns protected', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mocksb', cwd: root, approvalMode: 'auto', prompt: '#sandboxtool привет' })).body;
  await idle(s.id);
  assert.ok((await messages(s.id)).some(m => m.kind === 'system' && /acl-object-hardlink.*песочница сохранены/.test(m.text)));
  const diagnostic = (await h.api('GET', '/api/agents/mocksb/info')).body.sandboxBroken;
  assert.equal(diagnostic.phase, 'operation');
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'снова' });
  await idle(s.id);
  assert.deepEqual(modes(s.id), ['auto', 'auto']);
  assert.deepEqual(runs(s.id).map(run => run.actionSandbox), ['workspace', 'workspace']);
  await h.api('POST', '/api/agents/mocksb/sandbox/recheck');
});

for (const [agent, text] of [['mocksb', '#sandboxinfra'], ['acpsb', '#sandboxinfra'], ['acpsb', '#sandboxinfra-frame']]) test(`${agent} ${text}: a confirmed sandbox shell refusal aborts the turn without draining or replaying`, async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent, cwd: root })).body;
  const endpoint = `/api/sessions/${s.id}`;
  const posted = await h.api('POST', endpoint + '/messages', { text, clientMessageId: 'sandbox-abort' });
  await waitFor(async () => (await session(s.id)).status === 'error', { what: 'sandbox abort' });
  const items = await messages(s.id);
  assert.equal(items.find(m => m.tool?.id === 'sandbox125').tool.status, 'error');
  assert.equal(items.find(m => m.queueId === posted.body.receipt.id).deliveryState, 'unknown_delivery');
  assert.ok(items.some(m => m.kind === 'error' && /песочницы GigaCode/.test(m.text)));
  assert.ok(!items.some(m => /continued after shell result|Остановлено пользователем/.test(m.text)));
  assert.equal((await session(s.id)).sandboxBlocked, true);
  assert.equal((await session(s.id)).queue.length, 0);
  assert.equal(runs(s.id).length, 1);
  const later = await h.api('POST', endpoint + '/messages', { text: 'Новое поручение', clientMessageId: 'sandbox-after' });
  assert.deepEqual((await session(s.id)).queue.map(item => item.id), [later.body.receipt.id]);
  assert.equal(runs(s.id).length, 1);
});

test('ordinary exit 125, a quoted diagnostic and explicitly disabled sandbox do not abort the turn', async () => {
  const check = async text => {
    const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mocksb', cwd: root, prompt: text })).body;
    await idle(s.id);
    assert.ok((await messages(s.id)).some(m => m.kind === 'assistant' && m.text.includes('continued after shell result')));
    assert.ok(!(await session(s.id)).sandboxBlocked);
  };
  await check('#ordinary125');
  await check('#sandboxquote');
  try {
    assert.equal((await h.api('PUT', '/api/settings', { agents: { mocksb: { autoSandbox: null } } })).status, 200);
    await check('#sandboxinfra');
  } finally {
    await h.api('PUT', '/api/settings', { agents: { mocksb: { autoSandbox: 'workspace' } } });
  }
});

test('a crash after a sandbox operation does not replay the unknown delivery or drain later input', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mocksb', cwd: root, approvalMode: 'auto' })).body;
  const endpoint = `/api/sessions/${s.id}`;
  const posted = await h.api('POST', endpoint + '/messages', {
    text: '#sandboxtool #sandboxexit', clientMessageId: 'sandbox-unknown-receipt',
  });
  assert.equal(posted.status, 200);
  await waitFor(async () => (await session(s.id)).status === 'error', { what: 'sandbox operation crash' });
  const unknown = (await messages(s.id)).find(m => m.kind === 'user');
  assert.equal(unknown.queueId, posted.body.receipt.id);
  assert.equal(unknown.deliveryState, 'unknown_delivery');
  assert.deepEqual((await session(s.id)).queue, []);

  const later = await h.api('POST', endpoint + '/messages', { text: 'Новое поручение после сверки', clientMessageId: 'sandbox-later-receipt' });
  assert.equal(later.status, 200);
  assert.deepEqual((await session(s.id)).queue.map(item => item.id), [later.body.receipt.id]);
  assert.equal(runs(s.id).length, 1);
  await h.api('POST', '/api/agents/mocksb/sandbox/recheck');
  assert.equal(runs(s.id).length, 1);
  await h.api('POST', endpoint + '/queue/send', {});
  await idle(s.id);
  assert.deepEqual(modes(s.id), ['auto', 'auto']);
  assert.deepEqual(runs(s.id).map(run => run.actionSandbox), ['workspace', 'workspace']);
  const secondPrompt = runs(s.id)[1].argv[runs(s.id)[1].argv.indexOf('-p') + 1];
  assert.match(secondPrompt, /Новое поручение после сверки/);
  assert.doesNotMatch(secondPrompt, /#sandboxexit/);
  assert.equal((await messages(s.id)).find(m => m.queueId === unknown.queueId).deliveryState, 'unknown_delivery');
});

test('sandbox-blocked startup input stays queued across a server restart with autoResume enabled', async t => {
  const dir = path.join(root, 'sandbox-restart');
  fs.mkdirSync(dir);
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    defaultAgent: 'fixture',
    recovery: { autoResume: true },
    agents: { fixture: { launcher: 'mock', approvalMode: 'auto', approvalModes: ['auto'], autoSandbox: 'workspace-offline' } },
  }));
  const openServer = () => startServer({ port: 0, configFile, dataDir: path.join(dir, 'data') });
  let srv = await openServer();
  t.after(() => srv.close());
  const api = async (method, endpoint, body) => {
    const res = await fetch(srv.url + endpoint, {
      method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    assert.ok(res.ok, `${method} ${endpoint} returned ${res.status}`);
    return res.json();
  };
  const s = await api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: dir });
  const endpoint = `/api/sessions/${s.id}`;
  const posted = await api('POST', endpoint + '/messages', { text: '#sandboxfail', clientMessageId: 'sandbox-restart-receipt' });
  const stateOf = async () => (await api('GET', '/api/state')).sessions.find(row => row.id === s.id);
  const blocked = () => waitFor(async () => {
    const current = await stateOf();
    return current.sandboxBlocked && current.status === 'error' && !current.pid ? current : null;
  });
  await blocked();
  await srv.close();
  srv = await openServer();
  const reopened = await stateOf();
  assert.equal(reopened.sandboxBlocked, true);
  assert.equal(reopened.status, 'error');
  assert.equal(reopened.queue[0].id, posted.receipt.id);
  assert.equal(runs(s.id).length, 1);
  await api('POST', endpoint + '/queue/send', {});
  assert.equal((await blocked()).queue[0].id, posted.receipt.id);
  assert.deepEqual(modes(s.id), ['auto', 'auto']);
  assert.deepEqual(runs(s.id).map(run => run.actionSandbox), ['workspace-offline', 'workspace-offline']);
});

test('two pending questions keep distinct answers and do not consume an ordinary delivery', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root })).body;
  const headers = { 'x-harness-session': s.id };
  const ask = (question) => h.api('POST', '/api/agent/ask', { question }, headers);
  const a = (await ask('Первый вопрос')).body;
  const b = (await ask('Второй вопрос')).body;
  assert.notEqual(a.questionId, b.questionId);
  await h.api('POST', `/api/sessions/${s.id}/messages`, { text: 'Уточнение задачи' });
  const reply = (questionId, answer) => h.api('POST', `/api/sessions/${s.id}/answer`, { questionId, expectedTurn: 0, answer });
  assert.equal((await reply(b.questionId, 'Ответ 2')).status, 200);
  assert.equal((await session(s.id)).waitingFor, 'answer');
  assert.equal((await reply(a.questionId, 'Ответ 1')).status, 200);
  await idle(s.id);
  const list = await messages(s.id);
  assert.equal(list.find((m) => m.id === a.questionId).question.answer, 'Ответ 1');
  assert.equal(list.find((m) => m.id === b.questionId).question.answer, 'Ответ 2');
  assert.ok(list.some((m) => m.text === 'Уточнение задачи'));
});
