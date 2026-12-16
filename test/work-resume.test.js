import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startServer } from '../server/index.js';

const baseline = process.env.RESUME_PROBE_BASE;
const source = baseline ?? path.resolve(import.meta.dirname, '..');
const { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } = await import(pathToFileURL(path.join(source, 'test/helpers.js')));
const continuation = 'продолжи то, что мы вчера начали с кешированием';

async function setup(t) {
  const temp = tmpDir('resume-fixture-');
  const projects = path.join(temp, 'projects');
  const repos = ['alpha', 'beta'].map((name) => makeRepo(path.join(projects, name)));
  const h = await startTestServer({ workspaces: { root: projects, repos } });
  const cleanup = { beforeClose: null };
  t.after(async () => { await cleanup.beforeClose?.(); await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const [alpha, beta] = ['alpha', 'beta'].map((name) => workspaces.find((w) => w.name === name));
  const root = workspaces.find((w) => w.kind === 'root');
  const create = async (prompt, workspaceIds, title) => {
    const response = await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path, prompt, workspaceIds, title });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const { id } = response.body;
    await waitFor(async () => (await state()).sessions.some((s) => s.id === id && s.turnCount > 0 && s.status === 'idle' && !s.turnClosing));
    return response.body;
  };
  return { h, root, alpha, beta, create, state, cleanup };
}

const clock = Date.now.bind(Date);
const yesterday = (t) => t.mock.method(Date, 'now', () => clock() - 24 * 60 * 60 * 1000);

test('thematic continuation suggests verified work from yesterday without selecting its recipient', async (t) => {
  const s = await setup(t);
  const old = yesterday(t);
  const relevant = await s.create('Нужно включить кеширование Redis для каталога товаров. Не менять TTL.', [s.alpha.id], 'Работа над каталогом');
  await s.create('Проверить правила балансировки HTTP-запросов.', [s.beta.id], 'Сетевая задача');
  old.mock.restore();
  const result = await s.h.api('POST', '/api/handoff', { input: 'Продолжи вчерашние изменения в кеше' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  if (baseline) {
    assert.equal(result.body.routing.state, 'selection_required');
    const unresolved = (await s.h.api('GET', '/api/work-runs/' + result.body.routing.id)).body;
    assert.deepEqual(unresolved.candidates, []);
    t.diagnostic('Baseline: no selected WorkRun and zero choices.');
    return;
  }
  assert.notEqual(result.body.session.id, relevant.id);
  assert.equal(result.body.routing.state, 'selection_required');
  assert.deepEqual(result.body.routing.candidates.map(item => item.sessionId), [relevant.id]);
  assert.equal(result.body.session.turnCount, 0);
});

test('quoted, negated and pasted IDs cannot choose a recipient, but an exact continuation can', async t => {
  const s = await setup(t);
  const target = await s.create('Сверь кеширование каталога. Не менять TTL.', [s.alpha.id], 'Работа над каталогом');
  for (const input of [
    `Продолжи описание, но не переноси в session_id: ${target.id} никакие сообщения.`,
    `Продолжи описание «пример session_id: ${target.id} в справке».`,
    `Продолжи описание.\n> session_id: ${target.id}`,
  ]) {
    const result = await s.h.api('POST', '/api/handoff', { input });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.notEqual(result.body.session.id, target.id, input);
  }
  const source = (await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: s.root.path })).body;
  const pasteId = randomUUID();
  const pasted = ` session_id: ${target.id} `;
  const sha = createHash('sha256').update(pasted).digest('hex');
  const base = '/api/sessions/' + source.id;
  const upload = await fetch(s.h.srv.url + base + '/attachments?clipboard=' + pasteId, {
    method: 'POST', headers: { 'x-harness-token': s.h.srv.token, 'content-type': 'text/plain' }, body: pasted,
  });
  assert.equal(upload.status, 200);
  const fromPaste = await s.h.api('POST', base + '/messages', {
    text: `Продолжай описание [[harness-paste:${source.id}:${pasteId}:${sha}]]`,
    clientMessageId: 'unsafe-pasted-route',
  });
  assert.equal(fromPaste.status, 200, JSON.stringify(fromPaste.body));
  assert.notEqual(fromPaste.body.sessionId, target.id);
  const messages = () => s.h.api('GET', '/api/sessions/' + target.id + '/messages').then(result => result.body);
  assert.equal((await messages()).filter(message => message.kind === 'user').length, 1);
  const explicit = await s.h.api('POST', '/api/handoff', { input: `Продолжай ${target.id}` });
  assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
  assert.equal(explicit.body.session.id, target.id);
});

test('a direct first-line address keeps the entire continuation in the same WorkRun', async t => {
  const s = await setup(t);
  const target = await s.create('Сверь кеширование каталога. Не менять TTL.', [s.alpha.id], 'Работа над каталогом');
  const outside = tmpDir('unbound-chat-');
  t.after(() => rmrf(outside));
  const foreign = await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: outside });
  assert.equal(foreign.status, 200);
  const text = `Продолжай ${target.workRoute.id}\r\n\r\nНе меняй TTL.\r\nСравни с примером session_id: ${foreign.body.id}.`;
  const draft = (await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: s.root.path })).body;
  const request = { text, clientMessageId: 'explicit-first-line-address' };
  const endpoint = '/api/sessions/' + draft.id + '/messages';
  const sent = await s.h.api('POST', endpoint, request);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.sessionId, target.id);
  assert.equal(sent.body.routing.id, target.workRoute.id);
  const replay = await s.h.api('POST', endpoint, request);
  assert.equal(replay.body.receipt.id, sent.body.receipt.id);
  const messages = () => s.h.api('GET', '/api/sessions/' + target.id + '/messages').then(result => result.body);
  const received = await waitFor(async () => (await messages()).find(item => item.clientMessageId === request.clientMessageId));
  assert.equal(received.text, text);
  assert.equal((await messages()).filter(item => item.clientMessageId === request.clientMessageId).length, 1);
  assert.ok((await messages()).some(item => item.text === 'Сверь кеширование каталога. Не менять TTL.'));
});

test('a first-line address cannot resume a chat outside the workspace binding', async t => {
  const s = await setup(t);
  const outside = tmpDir('unbound-chat-');
  t.after(() => rmrf(outside));
  const foreign = await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: outside });
  assert.equal(foreign.status, 200);
  for (const suffix of ['', '\nУточни текущее состояние.']) {
    const sent = await s.h.api('POST', '/api/handoff', { input: `Продолжай ${foreign.body.id}${suffix}` });
    assert.ok(sent.status === 409 || (sent.body.routing?.state === 'selection_required' && sent.body.session?.id !== foreign.body.id),
      JSON.stringify(sent.body));
  }
  assert.equal((await s.h.api('GET', '/api/sessions/' + foreign.body.id + '/messages')).body.length, 0);
});

test('same-topic collisions provide exact session choices instead of guessing', async (t) => {
  const s = await setup(t);
  const old = yesterday(t);
  const a = await s.create('Добавить кеширование результатов каталога. Не менять TTL.', [s.alpha.id], 'Каталог alpha');
  const b = await s.create('Проверить кеширование карточки товара. TTL прежний.', [s.beta.id], 'Каталог beta');
  old.mock.restore();
  const result = await s.h.api('POST', '/api/handoff', { input: continuation });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.routing.state, 'selection_required');
  assert.equal(result.body.session.turnCount, 0);
  assert.deepEqual(new Set(result.body.routing.candidates?.map((row) => row.sessionId)), new Set([a.id, b.id]));
  const picked = await s.h.api('POST', `/api/sessions/${result.body.session.id}/messages`, {
    text: 'Продолжи выбранную работу', sessionId: b.id, clientMessageId: 'fixture-picked-workrun',
  });
  assert.equal(picked.status, 200);
  assert.equal(picked.body.sessionId, b.id);
  assert.equal(picked.body.routingStatus, 'routed');
});

test('явные просьбы закончить работу используют назначенный чат задачи, а без ссылки ждут уточнения', async (t) => {
  const s = await setup(t);
  const task = (await s.h.api('POST', '/api/tasks', { title: 'Доработка кеша', description: 'Не менять TTL', workspaceId: s.alpha.id })).body;
  const owner = (await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: s.alpha.path, workspaceId: s.alpha.id })).body;
  assert.equal((await s.h.api('POST', '/api/tasks/' + task.id + '/assign', { sessionId: owner.id })).status, 200);
  for (const input of ['Там уже часть задачи сделали, доделай', 'Посмотри задачу и поправь оставшееся', 'Исправь замечания после ревью']) {
    const unknown = await s.h.api('POST', '/api/handoff', { input });
    assert.equal(unknown.body.routing.state, 'selection_required', input);
    const known = await s.h.api('POST', '/api/handoff', { input, taskId: task.id });
    assert.equal(known.status, 200, JSON.stringify(known.body));
    assert.equal(known.body.routing.strategy, 'reuse', input);
    assert.equal(known.body.session.id, owner.id, input);
  }
  const before = (await s.state()).sessions.length;
  const result = await s.h.api('POST', '/api/sessions/' + owner.id + '/messages', {
    text: 'Посмотри задачу и поправь оставшееся', clientMessageId: 'ordinary-resume-keeps-task',
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((await s.state()).sessions.length, before);
  const draft = (await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: s.root.path })).body;
  const endpoint = '/api/sessions/' + draft.id;
  const attachment = await fetch(s.h.srv.url + endpoint + '/attachments?name=criteria.md', {
    method: 'POST', headers: { 'x-harness-token': s.h.srv.token, 'content-type': 'text/markdown' }, body: 'Точный критерий из ревью',
  });
  assert.equal(attachment.status, 200);
  const { path: file } = await attachment.json();
  const original = 'Исправь замечания после ревью.\n\nВложения:\n1. ' + file;
  const picked = await s.h.api('POST', endpoint + '/messages', { text: original, clientMessageId: 'original-review-attachment' });
  assert.equal(picked.body.routingStatus, 'selection_required');
  const routed = await s.h.api('POST', endpoint + '/messages', { text: owner.id, clientMessageId: 'explicit-review-owner', deliveryMode: 'steer' });
  assert.equal(routed.body.sessionId, owner.id, JSON.stringify(routed.body));
  const received = await waitFor(async () => (await s.h.api('GET', '/api/sessions/' + owner.id + '/messages')).body
    .find((message) => message.clientMessageId === 'original-review-attachment'));
  assert.equal(received.text, original);
  const ownerAttachments = path.join(path.dirname(path.dirname(path.dirname(file))), owner.id, 'attachments');
  const copied = fs.readdirSync(ownerAttachments).find((name) => name.startsWith('resume-') && name.endsWith('criteria.md'));
  assert.ok(copied);
  assert.equal(fs.readFileSync(path.join(ownerAttachments, copied), 'utf8'), 'Точный критерий из ревью');
});

test('если сначала нечего выбрать, точный ID завершает прежнюю доставку с исходным текстом', async (t) => {
  const s = await setup(t);
  const draft = (await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: s.root.path })).body;
  const endpoint = '/api/sessions/' + draft.id;
  const text = 'Там уже часть задачи сделали, доделай. Не меняй TTL.';
  const initial = await s.h.api('POST', endpoint + '/messages', { text, clientMessageId: 'original-no-target' });
  assert.equal(initial.body.routingStatus, 'selection_required');
  assert.ok(initial.body.routing.questionId);
  assert.equal((await s.h.api('POST', endpoint + '/messages', { text: 'любая работа' })).status, 422);
  const task = (await s.h.api('POST', '/api/tasks', { title: 'Кеш', workspaceId: s.alpha.id })).body;
  const owner = (await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: s.alpha.path, workspaceId: s.alpha.id })).body;
  await s.h.api('POST', '/api/tasks/' + task.id + '/assign', { sessionId: owner.id });
  const answer = { text: task.id, clientMessageId: 'now-target-known', deliveryMode: 'steer' };
  const sent = await s.h.api('POST', endpoint + '/messages', answer);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.sessionId, owner.id);
  assert.equal((await s.h.api('POST', endpoint + '/messages', answer)).body.receipt.id, sent.body.receipt.id);
  const received = await waitFor(async () => (await s.h.api('GET', '/api/sessions/' + owner.id + '/messages')).body
    .find((message) => message.clientMessageId === 'original-no-target'));
  assert.equal(received.text, text);
});

test('typos give a usable candidate, and old or title-only work is never chosen automatically', async (t) => {
  const s = await setup(t);
  const old = yesterday(t);
  const scope = [s.alpha.id];
  const target = await s.create('Нужно включить кеширование Redis для каталога.', scope, 'Работа над каталогом');
  const label = await s.create('Перепроверить сценарии оформления заказов.', [s.beta.id], 'Кеширование');
  old.mock.restore();
  await s.create('Новое кеширование, только началось сегодня.', scope, 'Свежая другая работа');
  const result = await s.h.api('POST', '/api/handoff', { input: 'продолжи то, что мы вчера начали с кеширвоанием', workspaceIds: scope });
  assert.equal(result.status, 200);
  assert.equal(result.body.routing.state, 'selection_required');
  assert.deepEqual(result.body.routing.candidates?.map((row) => row.sessionId), [target.id]);
  assert.equal(result.body.session.turnCount, 0);
  const weak = await s.h.api('POST', '/api/handoff', { input: continuation, workspaceIds: [s.beta.id] });
  assert.equal(weak.body.routing.state, 'selection_required');
  assert.deepEqual(weak.body.routing.candidates?.map((row) => row.sessionId), [label.id]);
  assert.equal(weak.body.session.turnCount, 0);
});

test('theme receipt replay and cancellation do not send twice or keep obsolete choices', async (t) => {
  const s = await setup(t);
  const old = yesterday(t);
  const a = await s.create('Поддержать кеширование каталога. Не менять TTL.', [s.alpha.id], 'Каталог alpha');
  const b = await s.create('Поддержать кеширование выдачи. Не менять TTL.', [s.beta.id], 'Каталог beta');
  old.mock.restore();
  const draft = (await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: s.root.path })).body;
  const endpoint = `/api/sessions/${draft.id}`;
  const message = { text: continuation, clientMessageId: 'resume-selection-cancelled' };
  const proposal = await s.h.api('POST', endpoint + '/messages', message);
  assert.equal(proposal.body.routingStatus, 'selection_required');
  assert.equal(proposal.body.routing.candidates.length, 2);
  assert.deepEqual((await s.h.api('GET', endpoint + '/delivery/' + message.clientMessageId)).body, proposal.body);
  const oldQuestion = (await s.h.api('GET', endpoint + '/messages')).body.find((entry) => entry.id === proposal.body.routing.questionId);
  assert.ok(oldQuestion);
  const stopped = await s.h.api('DELETE', endpoint + '/delivery/' + message.clientMessageId);
  assert.equal(stopped.body.routingStatus, 'cancelled');
  assert.equal(stopped.body.routing.candidates, undefined);
  assert.equal((await s.h.api('POST', endpoint + '/answer', { questionId: oldQuestion.id, expectedTurn: oldQuestion.turn, answer: '1' })).status, 409);
  assert.equal((await s.h.api('POST', endpoint + '/messages', message)).body.routingStatus, 'cancelled');
  const scoped = { ...message, clientMessageId: 'resume-scoped-retry', workspaceIds: [s.alpha.id] };
  const first = await s.h.api('POST', endpoint + '/messages', scoped);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.sessionId, a.id);
  assert.equal(first.body.routingStatus, 'routed');
  const replay = await s.h.api('POST', endpoint + '/messages', scoped);
  assert.equal(replay.body.receipt.id, first.body.receipt.id);
  assert.equal((await s.h.api('POST', endpoint + '/messages', { ...scoped, workspaceIds: [s.beta.id] })).status, 409);
  const target = await waitFor(async () => {
    const { body } = await s.h.api('GET', '/api/sessions/' + a.id + '/messages');
    return body.find((m) => m.clientMessageId === scoped.clientMessageId) && body;
  });
  assert.equal(target.filter((m) => m.clientMessageId === scoped.clientMessageId).length, 1);
  assert.equal((await s.h.api('GET', '/api/sessions/' + b.id + '/messages')).body.some((m) => m.clientMessageId === scoped.clientMessageId), false);
});

test('latest user clarification is part of the evidence, unlike the assistant summary', async (t) => {
  const s = await setup(t);
  const old = yesterday(t);
  const chat = await s.create('Проверить работоспособность каталога.', [s.alpha.id], 'Обслуживание сервиса');
  const path = '/api/sessions/' + chat.id;
  const question = await s.h.api('POST', '/api/agent/ask', { question: 'Какая проверка нужна?' }, { 'x-harness-session': chat.id });
  assert.equal(question.status, 200);
  const q = (await s.h.api('GET', path + '/messages')).body.find((m) => m.id === question.body.questionId);
  const answer = await s.h.api('POST', path + '/answer', { questionId: q.id, expectedTurn: q.turn, answer: 'Проверить кеширование Redis с прежним TTL.' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await waitFor(async () => (await s.state()).sessions.some((x) => x.id === chat.id && x.turnCount >= 2 && x.status === 'idle' && !x.turnClosing));
  old.mock.restore();
  const result = await s.h.api('POST', '/api/handoff', { input: continuation });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.routing.state, 'selection_required');
  assert.deepEqual(result.body.routing.candidates.map(item => item.sessionId), [chat.id]);
});


test('tracked file context removes a thematic collision without an extra question', async (t) => {
  const s = await setup(t);
  fs.mkdirSync(path.join(s.alpha.path, 'src'));
  fs.writeFileSync(path.join(s.alpha.path, 'src/cache.ts'), 'export const limit = 1;');
  gitIn(s.alpha.path, 'add', '--', 'src/cache.ts');
  gitIn(s.alpha.path, 'commit', '-qm', 'cache fixture');
  const old = yesterday(t);
  const a = await s.create('Нужно продолжить кеширование каталога. TTL не менять.', [s.alpha.id], 'Работа над каталогом');
  await s.create('Нужно продолжить кеширование выдачи. TTL не менять.', [s.beta.id], 'Работа над выдачей');
  old.mock.restore();
  const quoted = await s.h.api('POST', '/api/handoff', { input: continuation + ' в «src/cache.ts»' });
  assert.equal(quoted.body.routing.state, 'selection_required');
  const result = await s.h.api('POST', '/api/handoff', { input: continuation + ' в src/cache.ts' });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.session.id, a.id);
  assert.equal(result.body.routing.strategy, 'reuse');
  assert.equal(result.body.routing.questionId, undefined);
});

test('one live question accepts plain text or buttons and forwards the original with attachment once', async (t) => {
  const s = await setup(t);
  const old = yesterday(t);
  const a = await s.create('Поддержать кеширование каталога. Без смены TTL.', [s.alpha.id], 'Кеш каталога');
  const b = await s.create('Поддержать кеширование выдачи. Без смены TTL.', [s.beta.id], 'Кеш выдачи');
  old.mock.restore();
  const source = (await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: s.root.path })).body;
  const route = '/api/sessions/' + source.id;
  const uploaded = await fetch(s.h.srv.url + route + '/attachments?name=policy.txt', {
    method: 'POST', headers: { 'x-harness-token': s.h.srv.token }, body: 'Keep TTL 123',
  });
  assert.equal(uploaded.status, 200);
  const attached = (await uploaded.json()).path;
  const asked = { text: continuation + '\n\nВложения:\n1. ' + attached, clientMessageId: 'original-ambiguous-with-file' };
  const proposal = await s.h.api('POST', route + '/messages', asked);
  assert.equal(proposal.body.routingStatus, 'selection_required');
  const waiting = (await s.h.api('GET', route + '/messages')).body.filter((message) => message.kind === 'question');
  assert.equal(waiting.length, 1);
  const q = waiting[0];
  const index = q.question.options.findIndex((item) => item.label.includes('Кеш выдачи'));
  const selection = q.question.options[index].label;
  const quoted = await s.h.api('POST', route + '/messages', { text: '«кеш выдачи»', clientMessageId: 'unsafe-word-choice' });
  assert.equal(quoted.status, 422);
  const text = { text: String(index + 1), clientMessageId: 'typed-resume-choice' };
  const card = { questionId: q.id, expectedTurn: q.turn, answer: selection };
  const [replay, picked] = await Promise.all([s.h.api('POST', route + '/answer', card), s.h.api('POST', route + '/messages', text)]);
  assert.deepEqual([picked.status, replay.status], [200, 200], JSON.stringify([picked.body, replay.body]));
  assert.equal(picked.body.sessionId, b.id);
  assert.equal(replay.body.receipt.id, picked.body.receipt.id);
  assert.equal((await s.h.api('GET', route + '/delivery/' + asked.clientMessageId)).body.receipt.id, picked.body.receipt.id);
  assert.equal((await s.h.api('GET', route + '/delivery/' + text.clientMessageId)).body.receipt.id, picked.body.receipt.id);
  const after = await waitFor(async () => {
    const msgs = (await s.h.api('GET', '/api/sessions/' + b.id + '/messages')).body;
    return msgs.some((m) => m.clientMessageId === asked.clientMessageId) && msgs;
  });
  assert.deepEqual(after.filter((m) => m.clientMessageId === asked.clientMessageId).map((m) => m.text), [asked.text]);
  assert.ok(!(await s.h.api('GET', '/api/sessions/' + a.id + '/messages')).body.some((m) => m.clientMessageId === asked.clientMessageId));
  assert.equal((await s.h.api('POST', route + '/answer', { ...card, answer: a.id })).status, 409);
  const deliveredDir = path.join(s.h.dataDir, 'runs', b.id, 'attachments');
  const copies = fs.readdirSync(deliveredDir);
  assert.equal(copies.length, 1);
  assert.equal(fs.readFileSync(path.join(deliveredDir, copies[0]), 'utf8'), 'Keep TTL 123');
});


test('choosing a fully accepted plan opens its result without a new turn', async (t) => {
  const s = await setup(t);
  const old = yesterday(t);
  const a = await s.create('Сверить кеширование каталога. TTL неизменен.', [s.alpha.id], 'Кеш каталога');
  const b = await s.create('Сверить кеширование выдачи. TTL неизменен.', [s.beta.id], 'Кеш выдачи');
  const headers = { 'x-harness-session': a.id };
  const submit = await s.h.api('POST', '/api/agent/submit_plan', { nodes: [
    { id: 'check', goal: 'Read contract #done accepted catalog result', access: 'read', workspaceId: s.alpha.id, acceptance: ['read verified'] },
  ] }, headers);
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  await waitFor(async () => (await s.h.api('POST', '/api/agent/plan_status', {}, headers)).body?.settledAt);
  await waitFor(async () => (await s.state()).sessions.some((chat) => chat.id === a.id && chat.turnCount >= 2 && chat.status === 'idle' && !chat.turnClosing && !chat.queued && !chat.pid));
  const before = (await s.state()).sessions.find((chat) => chat.id === a.id).turnCount;
  old.mock.restore();
  const proposal = await s.h.api('POST', '/api/handoff', { input: continuation });
  assert.equal(proposal.body.routing.state, 'selection_required');
  const source = '/api/sessions/' + proposal.body.session.id;
  const question = (await s.h.api('GET', source + '/messages')).body.find((entry) => entry.id === proposal.body.routing.questionId);
  const option = question.question.options.find((item) => item.label.includes('Кеш каталога'));
  const selected = await s.h.api('POST', source + '/answer', { questionId: question.id, expectedTurn: question.turn, answer: option.label });
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  assert.equal(selected.body.sessionId, a.id);
  assert.equal(selected.body.routing.completed, true);
  assert.equal(selected.body.receipt, undefined);
  const sessions = (await s.state()).sessions;
  assert.equal(sessions.find((chat) => chat.id === a.id).turnCount, before);
  assert.equal(sessions.find((chat) => chat.id === b.id).turnCount, 1);
});


test('reload keeps the original routing question and restart does not duplicate its answered command', async (t) => {
  const s = await setup(t);
  const old = yesterday(t);
  const a = await s.create('Сверить кеширование каталога. TTL неизменен.', [s.alpha.id], 'Кеш каталога');
  await s.create('Сверить кеширование выдачи. TTL неизменен.', [s.beta.id], 'Кеш выдачи');
  old.mock.restore();
  const draft = (await s.h.api('POST', '/api/sessions', { kind: 'chat', cwd: s.root.path })).body;
  const endpoint = '/api/sessions/' + draft.id;
  const request = { text: continuation, clientMessageId: 'original-ambiguous-reload' };
  const proposal = await s.h.api('POST', endpoint + '/messages', request);
  assert.equal(proposal.body.routingStatus, 'selection_required');
  await s.h.srv.close();
  const srv = await startServer({ port: 0, dataDir: s.h.dataDir, configFile: s.h.configFile, configOverrides: {
    defaultAgent: 'mock', workspaces: { root: s.root.path, repos: [s.alpha.path, s.beta.path] },
    mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } },
  } });
  s.cleanup.beforeClose = () => srv.close();
  const call = async (method, target, body) => {
    const res = await fetch(srv.url + target, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json' },
      body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const questionId = proposal.body.routing.questionId;
  const original = (await call('GET', endpoint + '/messages')).body.filter((message) => message.id === questionId);
  assert.equal(original.length, 1);
  assert.ok(!original[0].question.answered);
  const input = { questionId, expectedTurn: original[0].turn, answer: 'Кеш каталога' };
  const chosen = await call('POST', endpoint + '/answer', input);
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  assert.equal(chosen.body.sessionId, a.id);
  assert.equal((await call('POST', endpoint + '/messages', request)).body.receipt.id, chosen.body.receipt.id);
  assert.equal((await call('POST', endpoint + '/answer', input)).body.receipt.id, chosen.body.receipt.id);
  await waitFor(async () => {
    const messages = (await call('GET', '/api/sessions/' + a.id + '/messages')).body;
    return messages.filter((m) => m.clientMessageId === request.clientMessageId).length === 1;
  });
});
