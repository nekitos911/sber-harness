import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gitIn, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t, defaultAutonomy = 'independent', git = false) {
  const temp = tmpDir('launch-autonomy-');
  const root = path.join(temp, 'projects');
  const folder = path.join(root, 'plain');
  fs.mkdirSync(folder, { recursive: true });
  if (git) gitIn(folder, 'init', '-q', '-b', 'develop');
  const log = path.join(temp, 'argv.jsonl');
  const h = await startTestServer({
    workspaces: { root, repos: [folder] }, orchestration: { defaultAutonomy },
    agents: { mock: { userHooks: false, env: { MOCK_AGENT_ARGV_FILE: log } } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const post = (route, body) => h.api('POST', '/api/' + route, body);
  const state = async () => (await h.api('GET', '/api/state')).body;
  const chat = async id => (await state()).sessions.find(s => s.id === id);
  const messages = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const firstPrompt = async id => {
    await waitFor(async () => (await messages(id)).some(m => m.kind === 'assistant' && m.turn === 1), { what: 'mock first reply' });
    const row = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).find(r => r.env.HARNESS_SESSION_ID === id);
    const arg = row.argv.findIndex(a => a === '-p' || a === '--prompt');
    assert.ok(arg >= 0);
    return row.argv[arg + 1];
  };
  return { ...h, root, folder, post, state, chat, messages, firstPrompt };
}

test('launch autonomy is advertised and rejected before routing, preview or creating a task when invalid', async t => {
  const h = await setup(t);
  const before = await h.state();
  assert.ok(before.features.includes('launch-autonomy'));
  for (const autonomy of ['', null, false, 1, [], {}, 'bad', 'consult ']) {
    const bad = await h.post('handoff', { input: 'QA-101', autonomy });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /autonomy/);
    assert.equal((await h.post('sessions', { cwd: h.root, prompt: 'Проверь данные', autonomy })).status, 400);
  }
  assert.equal((await h.post('sessions', { kind: 'terminal', autonomy: 'consult' })).status, 400);
  assert.equal((await h.post('handoff', { input: 'QA-101', autonomy: 'bad', dryRun: true })).status, 400);
  assert.equal((await h.post('handoff', { input: 'QA-101', autonomy: 'consult', dryRun: true })).status, 200);
  const after = await h.state();
  assert.equal(after.sessions.length, before.sessions.length);
  assert.equal(after.tasks.length, before.tasks.length);
});

test('sessions applies no_questions before the first mock ask and keeps the configured default for other chats', async t => {
  const h = await setup(t, 'consult');
  const prompt = 'Проверь локальные данные\n#ask Какой вариант выбрать?';
  const launch = await h.post('sessions', { kind: 'chat', agent: 'mock', cwd: h.folder, approvalMode: 'default', autonomy: 'no_questions', prompt });
  assert.equal(launch.status, 200, launch.body.error);
  const { id } = launch.body;
  assert.equal(launch.body.autonomy, 'no_questions');
  const first = await h.firstPrompt(id);
  assert.match(first, /Разрешай технические вопросы по доказательствам команды/);
  assert.ok(first.includes(prompt));
  await waitFor(async () => (await h.messages(id)).some(m => m.kind === 'system' && m.text.includes('Ожидание пользователя пропущено')));
  assert.equal((await h.chat(id)).approvalMode, 'default');
  assert.equal((await h.messages(id)).some(m => m.kind === 'question'), false);
  assert.equal((await h.post('sessions', { agent: 'mock' })).body.autonomy, 'consult');
  const idle = (await h.post('sessions', { agent: 'mock', cwd: h.folder, autonomy: 'independent' })).body;
  assert.equal(idle.autonomy, 'independent');
  await h.post('sessions/' + idle.id + '/messages', { text: 'Опиши дерево файлов' });
  assert.doesNotMatch(await h.firstPrompt(idle.id), /Сверяй существенные неделегированные решения/);
});

test('handoff retries deliver once, an addressed continuation keeps the owner and its restrictions', async t => {
  const h = await setup(t);
  const body = { input: 'Проверь обработку данных', agent: 'mock', requestId: 'home-first-qa', autonomy: 'consult', approvalMode: 'default' };
  const submit = () => h.post('handoff', body);
  const [first, retry] = await Promise.all([submit(), submit()]);
  assert.equal(first.status, 200, first.body.error);
  const { session, routing } = first.body;
  assert.equal(retry.body.session.id, session.id);
  assert.equal(session.autonomy, 'consult');
  assert.match(await h.firstPrompt(session.id), /Текущая самостоятельность: consult/);
  assert.equal((await submit()).body.session.id, session.id);
  const replay = await h.post('handoff', { ...body, autonomy: 'no_questions' });
  assert.equal(replay.body.session.id, session.id);
  assert.equal(replay.body.session.autonomy, 'consult');
  assert.equal((await h.messages(session.id)).filter(m => m.kind === 'user').length, 1);
  const resume = { input: 'Продолжи проверку данных', workRunId: routing.id, autonomy: 'no_questions' };
  assert.equal((await h.post('handoff', { ...resume, approvalMode: 'plan' })).status, 409);
  const reply = await h.post('handoff', resume);
  assert.equal(reply.status, 200, reply.body.error);
  assert.equal(reply.body.session.id, session.id);
  assert.equal(reply.body.routing.strategy, 'reuse');
  const addressed = await h.post('sessions', {
    cwd: h.root, sessionId: session.id, prompt: 'Продолжи с уточнением', autonomy: 'independent',
  });
  assert.equal(addressed.status, 200, addressed.body.error);
  assert.equal(addressed.body.id, session.id);
  assert.equal((await h.chat(session.id)).autonomy, 'consult');
  assert.equal((await h.chat(session.id)).readOnly, true);
});

test('same unkeyed root prompt can launch different modes, preserving deduplication within a mode', async t => {
  const h = await setup(t, 'no_questions');
  const open = autonomy => h.post('sessions', { agent: 'mock', cwd: h.root, prompt: 'Как устроен кеш?', autonomy });
  const first = (await open('independent')).body;
  assert.match(await h.firstPrompt(first.id), /Текущая самостоятельность: independent/);
  assert.equal((await open('independent')).body.id, first.id);
  const second = (await open('consult')).body;
  assert.notEqual(second.id, first.id);
  assert.match(await h.firstPrompt(second.id), /Текущая самостоятельность: consult/);
  assert.equal((await h.chat(first.id)).autonomy, 'independent');
});

test('task launches forward the choice before delivery and jumping back does not change it', async t => {
  const h = await setup(t);
  const task = (await h.post('tasks', { title: 'Проверить итог' })).body;
  const prompt = 'Сделай задачу ' + task.id;
  const created = await h.post('sessions', { agent: 'mock', cwd: h.root, prompt, autonomy: 'no_questions' });
  assert.equal(created.status, 200, created.body.error);
  assert.equal(created.body.taskId, task.id);
  assert.match(await h.firstPrompt(created.body.id), /Текущая самостоятельность: no_questions/);
  const jump = await h.post('handoff', { input: prompt, autonomy: 'consult' });
  assert.equal(jump.body.session.jumped, true);
  assert.equal(jump.body.session.id, created.body.id);
  assert.equal(jump.body.session.autonomy, 'no_questions');
  const direct = await h.post('handoff', { input: 'QA-202', agent: 'mock', autonomy: 'consult', approvalMode: 'plan' });
  assert.equal(direct.status, 200, direct.body.error);
  assert.equal(direct.body.session.role, 'coordinator');
  assert.equal(direct.body.session.autonomy, 'consult');
  assert.equal(direct.body.session.approvalMode, 'plan');
  assert.match(await h.firstPrompt(direct.body.session.id), /Режим планирования/);
});

test('project handoff applies the launch policy to children without delegating the user decision', async t => {
  const h = await setup(t, 'consult');
  const project = (await h.state()).workspaces.find(w => w.path === h.folder);
  const start = await h.post('handoff', { workspaceId: project.id, input: 'Проверь данные',
    approvalMode: 'default', autonomy: 'no_questions' });
  assert.equal(start.status, 200, start.body.error);
  const { id } = start.body.session;
  assert.match(await h.firstPrompt(id), /Разрешай технические вопросы/);
  const tool = (sid, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': sid });
  const child = await tool(id, 'worker_run', { spec: 'Сверь требования #hang 30000', background: true });
  assert.equal(child.status, 200, child.body.error);
  const sid = child.body.sessionId;
  assert.match(await h.firstPrompt(sid), /Текущая самостоятельность: no_questions/);
  assert.equal((await h.chat(sid)).autonomy, 'no_questions');
  assert.equal((await h.api('PATCH', '/api/sessions/' + sid, { autonomy: 'consult' })).body.autonomy, 'consult');
  assert.equal((await h.chat(id)).autonomy, 'no_questions');
  assert.equal((await h.api('PATCH', '/api/sessions/' + sid, { autonomy: 'inherit' })).body.autonomy, 'no_questions');
  const asked = await tool(sid, 'ask', { question: 'Подтвердите приоритет требований', blocking: true, answer_authority: 'user' });
  assert.equal(asked.status, 200, asked.body.error);
  assert.equal(asked.body.originSessionId, sid);
  const saved = (await h.messages(sid)).find(m => m.id === asked.body.questionId);
  assert.equal(saved.question.deferredUser, true);
  assert.equal(saved.question.answer, undefined);
  const override = await tool(id, 'answer_question', { session_id: sid, question_id: saved.id, expected_turn: saved.turn, answer: 'Да' });
  assert.equal(override.status, 403);
  assert.equal((await tool(sid, 'worker_done', { status: 'done', summary: 'OK' })).status, 409);
});

test('batch handoff keeps the same target set and owner for a retry with reversed cards', async t => {
  const h = await setup(t, 'consult', true);
  const repo = (await h.state()).workspaces.find(w => w.isGit && !w.kind);
  const taskIds = [];
  for (const title of ['Проверка', 'Ревью']) {
    const task = await h.post('tasks', { title, workspaceId: repo.id });
    assert.equal(task.status, 200);
    taskIds.push(task.body.id);
  }
  const send = ids => h.post('handoff', { input: 'Обработай карточки', taskIds: ids, agent: 'mock', autonomy: 'independent' });
  const first = await send(taskIds);
  assert.equal(first.status, 200, first.body.error);
  assert.deepEqual(first.body.routing.targets.map(t => t.taskId), taskIds);
  assert.match(await h.firstPrompt(first.body.session.id), /Текущая самостоятельность: independent/);
  assert.equal((await send([...taskIds].reverse())).body.session.id, first.body.session.id);
});

test('SDD stays read-only and unresolved release targets still require an addressed decision', async t => {
  const h = await setup(t);
  const workspaceId = (await h.state()).workspaces.find(w => w.path === h.folder).id;
  const sdd = await h.post('handoff', { workspaceId, input: 'Подготовь обычный Markdown в docs/sdd.md',
    autonomy: 'no_questions', approvalMode: 'auto' });
  assert.equal(sdd.status, 200, sdd.body.error);
  const session = sdd.body.session;
  assert.equal(session.readOnly, true);
  assert.equal(session.approvalMode, 'default');
  assert.match(await h.firstPrompt(session.id), /Текущая самостоятельность: no_questions/);
  const pending = await h.post('handoff', { input: 'Проверь перенос', targets: ['release/missing'], autonomy: 'consult' });
  assert.equal(pending.status, 200, pending.body.error);
  assert.ok(pending.body.releaseWarning);
  assert.equal(pending.body.session.autonomy, 'consult');
  const questions = (await h.messages(pending.body.session.id)).filter(m => m.question);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].sessionId, pending.body.session.id);
});

test('omitting autonomy on Home snapshots the configured default, including on an empty chat', async t => {
  const h = await setup(t, 'consult');
  const started = await h.post('handoff', { input: 'Проверь обработку лимитов', requestId: 'auto-omitted-one' });
  assert.equal(started.status, 200, started.body.error);
  assert.equal(started.body.session.autonomy, 'consult');
  assert.match(await h.firstPrompt(started.body.session.id), /Текущая самостоятельность: consult/);
  const empty = await h.post('sessions', { kind: 'chat', agent: 'mock', cwd: h.root });
  const saved = await h.api('PUT', '/api/settings', { orchestration: { defaultAutonomy: 'no_questions' } });
  assert.equal(saved.status, 200, saved.body.error);
  const sent = await h.post('sessions/' + empty.body.id + '/messages', { text: 'Как устроены лимиты?' });
  assert.equal(sent.status, 200, sent.body.error);
  assert.match(await h.firstPrompt(empty.body.id), /Текущая самостоятельность: consult/);
  const next = await h.post('handoff', { input: 'Проверь обработку лимитов', requestId: 'auto-omitted-two' });
  assert.notEqual(next.body.session.id, started.body.session.id);
  assert.equal(next.body.session.autonomy, 'no_questions');
});


test('direct task prompt and draft launch preserve the selected model and autonomy', async t => {
  const h = await setup(t);
  const model = 'GLM-5.3-Flash';
  const settings = await h.api('PUT', '/api/settings', { agents: { mock: { models: [model, 'Qwen-Demo-4'] } } });
  assert.equal(settings.status, 200, settings.body.error);
  const launch = { agent: 'mock', cwd: h.root, model, approvalMode: 'default', autonomy: 'no_questions' };
  const makeTask = async title => (await h.post('tasks', { title })).body;
  const first = await makeTask('Первая проверка');
  const second = await makeTask('Вторая проверка');
  const direct = await h.post('sessions', { ...launch, prompt: 'Сделай задачу ' + first.id });
  assert.equal(direct.status, 200, direct.body.error);
  const draft = (await h.post('sessions', launch)).body;
  const sent = await h.post('sessions/' + draft.id + '/messages', {
    text: 'Сделай задачу ' + second.id, clientMessageId: 'draft-settings-42',
  });
  assert.equal(sent.status, 200, sent.body.error);
  assert.ok(sent.body.receipt);
  for (const id of [direct.body.id, sent.body.sessionId]) {
    const owner = await h.chat(id);
    assert.deepEqual([owner.model, owner.autonomy, owner.approvalMode], [model, 'no_questions', 'default']);
    assert.match(await h.firstPrompt(id), /Текущая самостоятельность: no_questions/);
  }
});

test('an idle conversation in the projects folder or a repository can address a new task', async t => {
  const h = await setup(t, 'independent', true);
  const workspace = (await h.state()).workspaces.find(w => w.isGit && !w.kind);
  for (const cwd of [h.root, h.folder]) {
    const card = (await h.post('tasks', { title: 'Проверка правок', workspaceId: workspace.id })).body;
    const chat = (await h.post('sessions', { kind: 'chat', agent: 'mock', cwd, prompt: 'Что такое кэш?' })).body;
    await h.firstPrompt(chat.id);
    const idle = async () => {
      const current = await h.chat(chat.id);
      return ['idle', 'done'].includes(current.status) && !current.turnClosing;
    };
    await waitFor(idle);
    const route = 'sessions/' + chat.id + '/messages';
    const command = 'Возьми в работу задачу ' + card.id;
    const assistant = (await h.messages(chat.id)).find(m => m.kind === 'assistant');
    const reply = await h.post(route, { text: command, replyTo: assistant.id, clientMessageId: 'reply-' + card.id });
    assert.equal(reply.status, 200, reply.body.error);
    assert.ok(reply.body.receipt);
    await waitFor(idle);
    assert.equal((await h.state()).tasks.find(task => task.id === card.id).assigneeSessionId, null);
    const send = { text: command, clientMessageId: 'late-command-' + card.id };
    const accepted = await h.post(route, send);
    assert.equal(accepted.status, 200, accepted.body.error);
    assert.ok(accepted.body.sessionId, JSON.stringify(accepted.body));
    assert.notEqual(accepted.body.sessionId, chat.id);
    assert.equal((await h.chat(accepted.body.sessionId)).taskId, card.id);
    assert.equal((await h.post(route, send)).body.receipt.id, accepted.body.receipt.id);
  }
});

test('Home and chat distinguish exact task commands, task lists, alternatives and refusals', async t => {
  const h = await setup(t, 'independent', true);
  const workspace = (await h.state()).workspaces.find(w => w.isGit && !w.kind);
  const cards = [];
  for (let n = 0; n < 7; n++) cards.push((await h.post('tasks', { title: 'Карточка ' + n, workspaceId: workspace.id })).body);
  const [a, b, c, d, e, f, g] = cards.map(card => card.id);
  const direct = await h.post('handoff', { input: `Возьми в работу задачу ${a}.`, agent: 'mock' });
  assert.equal(direct.body.task?.id, a, JSON.stringify(direct.body));
  const open = async () => (await h.post('sessions', { kind: 'chat', cwd: h.root, agent: 'mock' })).body.id;
  const draft = await open();
  const body = { text: `Возьми задачу ${b} в работу`, clientMessageId: 'exact-command-02' };
  const send = () => h.post('sessions/' + draft + '/messages', body);
  const first = await send();
  assert.ok(first.body.receipt, JSON.stringify(first.body));
  assert.equal((await h.chat(first.body.sessionId)).taskId, b);
  assert.equal((await send()).body.receipt.id, first.body.receipt.id);
  for (const input of [`Сделай задачу ${c} или ${d}?`, `Возьми в работу задачу ${e} не выполняй.`,
    `Сделай задачу ${c}?`, `Например, «возьми в работу задачу ${d}»`, `Возьми в работу задачу ${d}. Это пример.`,
    `Проверь, зависит ли ${c} от ${d}.`]) {
    await h.post('handoff', { input, agent: 'mock' });
    await h.post('sessions/' + await open() + '/messages', { text: input, clientMessageId: 'no-task-command' });
  }
  const batch = await h.post('handoff', { input: `Возьми задачи: ${f}, ${g}.`, agent: 'mock' });
  assert.deepEqual(batch.body.routing?.targets?.map(item => item.taskId), [f, g]);
  const list = await h.post('sessions/' + await open() + '/messages', {
    text: `Возьми задачи: ${g}, ${f}.`, clientMessageId: 'exact-batch-42',
  });
  assert.deepEqual(list.body.routing?.targets?.map(item => item.taskId), [g, f]);
  assert.ok((await h.state()).tasks.filter(card => [c, d, e].includes(card.id)).every(card => card.assigneeSessionId === null));

  const linked = (await h.post('tasks', { title: 'Проверка ссылки', workspaceId: workspace.id })).body;
  const url = 'https://tracker.example.invalid/issue/X-7';
  const saveLink = await h.api('PATCH', '/api/tasks/' + linked.id, { externalUrl: url });
  assert.equal(saveLink.status, 200, saveLink.body.error);
  const linkInput = 'Возьми в работу задачу по ссылке [карточка](' + url + ').';
  const byLink = await h.post('sessions/' + await open() + '/messages', { text: linkInput, clientMessageId: 'known-link-42' });
  assert.equal(byLink.status, 200, byLink.body.error);
  assert.equal((await h.chat(byLink.body.sessionId)).taskId, linked.id);
  const same = await h.post('handoff', { input: linkInput, agent: 'mock' });
  assert.equal(same.body.session?.id, byLink.body.sessionId);
  assert.equal(same.body.session.jumped, true);
});
