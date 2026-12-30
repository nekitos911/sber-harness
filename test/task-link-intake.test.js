import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { exactTaskIntent, taskContextKey, taskLinkReadOnly } from '../server/task-intent.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const template = 'https://tracker.example.invalid/issue/{key}';
const link = template.replace('{key}', 'DEMO-71');
const sdd = 'https://docs.example.invalid/sample/blob/main/README.md';
const external = 'https://docs.example.invalid/example';
const sa = 'https://docs.example.invalid/analysis';
const note = 'Требование: сохранить формат ответа.';

test('вопрос после адреса и короткое поручение по ссылке различаются до запуска задачи', () => {
  const parse = text => exactTaskIntent(text, template, () => false, true, true);
  for (const tail of ['\nЧто нужно сделать?', '\n\nТолько объясни без изменений', ' — почему упала проверка', ' не меняй код']) {
    assert.equal(parse(link + tail), null, tail);
  }
  assert.deepEqual(parse('Реализуй ' + link + '\n' + note), { key: 'DEMO-71', ref: link, notes: note });
  assert.equal(parse('Реализуй код для задачи ' + link)?.key, 'DEMO-71');
  assert.equal(parse('Сделай SDD по задаче ' + link), null);
  assert.equal(parse('DEMO-71').key, 'DEMO-71');
  assert.equal(exactTaskIntent(link, template), null);
});

test('проверка по ссылке читает карточку, вопросы обходятся без запроса, поручение правок остаётся рабочим', () => {
  for (const text of ['Проверь функционал по задаче ' + link, link + '\nпроверь функционал',
    'Составь чек-лист по задаче ' + link + ', результат в чате', 'Сделай чек-лист в чате по задаче ' + link,
    'Проверь реализацию по задаче ' + link + ', без правок', link + '\n— Проверь функциональность',
    'Please check the functionality for task ' + link, link + '\nVerify the implementation', 'Verify the functionality of ' + link,
    'Create a checklist for this issue ' + link]) {
    assert.equal(taskLinkReadOnly(text, template, true), true, text);
    assert.equal(taskContextKey(text, template), 'DEMO-71', text);
    assert.equal(exactTaskIntent(text, template, undefined, true, true), null, text);
  }
  for (const text of ['Почему по задаче ' + link + ' ошибка?', link + '\nЧто нужно сделать?', 'Explain ' + link]) {
    assert.equal(taskLinkReadOnly(text, template, true), true, text);
    assert.equal(taskContextKey(text, template), null, text);
  }
  for (const text of [link, link + ' и проверь кеш', 'Реализуй и проверь функционал по задаче ' + link,
    link + '\nПроверь функционал и исправь ошибки', 'Проверь функционал по задаче ' + link + '. Затем реализуй недостающее.',
    'Составь чек-лист по задаче ' + link + ' в файле tests.md', link + '\nПроверь функционал и напиши тесты в коде',
    'Check functionality and fix bugs for ' + link, 'Create a checklist for ' + link + ' and save it to a file']) {
    assert.equal(taskLinkReadOnly(text, template, true), false, text);
  }
});

async function setup(t, enabled = true) {
  const temp = tmpDir();
  const root = path.join(temp, 'projects');
  const repo = makeRepo(path.join(root, 'sample'));
  const log = path.join(temp, 'calls.ndjson');
  const shim = path.join(temp, 'fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'aa'.repeat(32) + '"\n');
  const put = (tool, text) => fs.writeFileSync(path.join(temp, 'onework.' + tool + '.json'),
    JSON.stringify({ content: [{ type: 'text', text }] }));
  put('sbertrack_getIssue', '# DEMO-71 — Проверка формата\n\n- **Status**: development\n\nВернуть дату без времени.\nSDD: ' + sdd +
    '\n\n### Attributes\n\n- **Внешние ссылки**: ' + external + ', ' + sdd + '\n- **СА**: ' + sa);
  put('sbertrack_listLinks', '');
  put('sbertrack_getIssue.DEMO-72', '# DEMO-73 — Чужая карточка\n\n- **Status**: development');
  const h = await startTestServer({
    workspaces: { root, repos: ['sample'] }, defaultAgent: 'fixture',
    integrations: { tasks: { enabled, urlTemplate: template }, pr: { enabled: false } },
    mcpServers: { onework: { transport: 'stdio', command: process.execPath,
      args: [path.resolve('scripts/mock-mcp.js'), '--fixtures', temp, '--server', 'onework'], env: { MOCK_MCP_LOG: log } } },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      transport: 'acp', cliEntry: path.resolve('scripts/mock-acp-agent.js'), approvalMode: 'default', modelsDiscovery: null,
      settings: { agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } } },
      env: { MOCK_AGENT_STATE_DIR: temp } } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const workspaceId = (await state()).workspaces.find(w => w.path === repo).id;
  const home = async (input, project, options = {}) => {
    const r = await h.api('POST', '/api/handoff', { input, manualSend: true, ...(project && { workspaceId }), ...options });
    assert.equal(r.status, 200, r.body.error);
    return r.body.session.id;
  };
  const prompt = id => waitFor(async () => {
    const sid = (await state()).sessions.find(s => s.id === id)?.externalSessionId;
    const file = sid && path.join(temp, 'acp-' + sid.replace(/[^\w-]/g, '_') + '.json');
    return file && fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).history[0];
  }, { what: 'запрос на входе ACP' });
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { h, state, home, prompt, calls, repo, root };
}

test('ручной ввод на Главной с зоной работы добавляет снимок только в ACP и не создаёт ветку', async t => {
  const { h, state, home, prompt, calls, repo } = await setup(t);
  assert.equal((await h.api('PUT', '/api/settings', { orchestration: { workAreaDefault: 'Работаю с контрактами API.' } })).status, 200);
  for (const [project, input] of [[false, link], [true, link + '\n' + note]]) {
    const requestId = 'manual-link-' + project;
    const id = await home(input, project, { requestId });
    const text = await prompt(id);
    assert.equal(await home(input, project, { requestId }), id);
    const rows = (await h.api('GET', '/api/sessions/' + id + '/messages')).body.filter(m => m.from === 'user');
    assert.deepEqual(rows.map(m => [m.text, m.requestText]), [[input, input]]);
    for (const token of [input, link, 'Проверка формата', 'Вернуть дату без времени.', sdd, external, sa, ...(project ? [note] : [])]) {
      assert.equal(text.split(token).length - 1, 1, token);
    }
    assert.match(text, /обязательный источник SDD/);
    assert.ok(text.includes(path.join(repo, 'README.md')));
    assert.equal((await state()).tasks.length, 0);
    const current = (await state()).sessions.find(s => s.id === id);
    if (input === link) {
      assert.equal(current.workflow?.taskSnapshot?.key, 'DEMO-71');
      assert.equal(current.workflow.intent, 'implement-sdd');
    } else assert.equal(current.workflow, undefined);
    assert.ok(!current.investigationOnly);
  }
  assert.equal(calls().filter(c => c.tool === 'sbertrack_getIssue').length, 2);
  assert.ok(calls().every(c => c.args.key === 'DEMO-71' && ['sbertrack_getIssue', 'sbertrack_listLinks'].includes(c.tool)));
  assert.equal(gitIn(repo, 'branch', '--list'), '* develop');
});

test('проверка из общей папки и проекта передаёт в ACP карточку без назначения работы', async t => {
  const { home, state, prompt, calls, repo } = await setup(t);
  for (const [project, text, manualSend] of [[false, 'Проверь функционал по задаче ' + link, true],
    [true, link + '\nпроверь функционал', false], [false, 'Create a checklist for task ' + link, false]]) {
    const id = await home(text, project, { manualSend });
    const actual = await prompt(id);
    const current = (await state()).sessions.find(s => s.id === id);
    assert.equal(current.investigationOnly, true, text);
    assert.equal(current.workflow, undefined);
    assert.match(actual, /Исследование на чтение/);
    assert.doesNotMatch(actual, /вызови check_in|workspace_ops\(action="write"|\bkeep\(/);
    assert.match(actual, /Ответ дай в чате/);
    assert.doesNotMatch(actual, /Оценка поручения|Реализуй задачу|учти индивидуальную зону работы/);
    for (const token of [text, 'Проверка формата', 'Вернуть дату без времени.', sdd, external, sa]) {
      assert.equal(actual.split(token).length - 1, 1, token);
    }
  }
  assert.equal(calls().filter(c => c.tool === 'sbertrack_getIssue').length, 3);
  assert.equal((await state()).tasks.length, 0);
  assert.equal(gitIn(repo, 'branch', '--list'), '* develop');
});

test('первое сообщение остаётся у владельца, явная подготовка SDD имеет приоритет', async t => {
  const { h, state, home, prompt, calls, repo, root } = await setup(t);
  for (const [cwd, text, check] of [[repo, 'Реализуй ' + link + '\n' + note, false],
    [root, 'Составь чек-лист по задаче ' + link, true], [repo, 'Проверь функционал по задаче ' + link, true]]) {
    const id = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd })).body.id;
    const send = () => h.api('POST', '/api/sessions/' + id + '/messages',
      { text, clientMessageId: 'message-' + id, manualSend: true, deliveryMode: 'queue' });
    const sent = await send();
    assert.equal(sent.status, 200, sent.body.error);
    assert.equal(sent.body.sessionId ?? id, id);
    const actual = await prompt(id);
    assert.equal(!!(await state()).sessions.find(s => s.id === id).investigationOnly, check, text);
    for (const token of [text, sdd, external, sa]) assert.equal(actual.split(token).length - 1, 1, token);
    assert.equal((await send()).body.receipt.id, sent.body.receipt.id);
  }
  assert.equal(calls().filter(c => c.tool === 'sbertrack_getIssue').length, 3);
  const id = await home('Сделай SDD по задаче ' + link + ', не меняй код', true);
  const { workflow } = (await state()).sessions.find(s => s.id === id);
  assert.equal(workflow.intent, 'draft-sdd');
  assert.equal(workflow.taskSnapshot.key, 'DEMO-71');
  assert.equal((await state()).tasks.length, 0);
  assert.equal(gitIn(repo, 'branch', '--list'), '* develop');
});

test('одна ссылка без заданной роли предлагает выбор один раз и сохраняет владельца, ответ и адрес', async t => {
  const { h, home, state, prompt, repo, root } = await setup(t);
  for (const [index, choice] of ['check', 'implement', 'document'].entries()) {
    const cwd = index === 1 ? repo : root;
    const id = index ? (await h.api('POST', '/api/sessions', { kind: 'chat', cwd })).body.id : await home(link, false);
    const base = '/api/sessions/' + id;
    const session = async () => (await state()).sessions.find(s => s.id === id);
    const messages = async () => (await h.api('GET', base + '/messages')).body;
    const request = { text: link, clientMessageId: 'original-' + id, manualSend: true, deliveryMode: 'queue' };
    if (index) {
      const sent = await h.api('POST', base + '/messages', request);
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      assert.equal(sent.body.receipt.state, 'queued');
      assert.equal((await h.api('POST', base + '/messages', request)).body.receipt.id, sent.body.receipt.id);
    }
    const questions = (await messages()).filter(m => m.kind === 'question' && !m.question.answered);
    assert.equal(questions.length, 1, JSON.stringify(await session()));
    assert.equal((await session()).turnCount || 0, 0);
    const [q] = questions;
    assert.deepEqual(q.question.options.map(o => o.value), ['implement', 'check', 'document']);
    const respond = (answer, expectedTurn = q.turn) => h.api('POST', base + '/answer', { questionId: q.id, expectedTurn, answer });
    assert.equal((await respond('implement', q.turn + 1)).status, 409);
    assert.equal((await respond('  ')).status, 409);
    const result = await respond(choice);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.sessionId, id);
    assert.deepEqual((await respond(choice)).body, result.body, 'повтор после потери подтверждения');
    assert.equal((await respond(choice === 'check' ? 'implement' : 'check')).status, 409);
    const body = await prompt(id);
    assert.ok(body.includes('Проверка формата'));
    const s = await session();
    assert.equal(!!s.investigationOnly, choice === 'check');
    assert.equal(s.workflow?.intent, choice === 'document' ? 'draft-sdd' : choice === 'implement' ? 'implement-sdd' : undefined);
    assert.deepEqual((await messages()).filter(m => m.from === 'user').map(m => m.text), [link]);
    assert.equal((await state()).tasks.length, 0);
  }
  assert.equal(gitIn(repo, 'branch', '--list'), '* develop');
});

test('свободный ответ уточняет исходный запрос без записи и повторной отправки ссылки', async t => {
  const { h, state, prompt, repo } = await setup(t);
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: repo })).body;
  const base = '/api/sessions/' + id;
  const message = { text: link, clientMessageId: 'clarify-' + id, manualSend: true };
  assert.equal((await h.api('POST', base + '/messages', message)).status, 200);
  const q = (await h.api('GET', base + '/messages')).body.find(m => m.kind === 'question');
  const answer = 'Укажи расхождения в формате даты.';
  const reply = await h.api('POST', base + '/answer', { questionId: q.id, expectedTurn: q.turn, answer });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const actual = await prompt(id);
  for (const token of [answer, link]) assert.equal(actual.split(token).length - 1, 1, token);
  const session = (await state()).sessions.find(s => s.id === id);
  assert.equal(session.investigationOnly, true);
  assert.match(session.title, /^DEMO-71 · Проверка формата/);
});

test('перенос следующей записи и старый ответ не обходят выбор, при отмене обрабатывается только оставшаяся запись', async t => {
  const { h, state, prompt, root } = await setup(t);
  for (const stop of [false, true]) {
    const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root })).body;
    const base = '/api/sessions/' + id;
    const post = (route, body) => h.api('POST', base + route, body);
    const send = async (text, clientMessageId) => (await post('/messages', { text, clientMessageId, deliveryMode: 'queue', manualSend: true })).body.receipt.id;
    const first = await send(link, 'first-link');
    const extra = await send('Объясни формат даты', 'independent-input');
    const q = (await h.api('GET', base + '/messages')).body.find(m => m.kind === 'question');
    assert.equal((await post('/queue/reorder', { id: extra, targetId: first, expectedIds: [first, extra], expectedTurn: 0 })).status, 409);
    assert.equal((await post('/queue/send', { targetId: extra, manualSend: true, expectedTurn: 0 })).status, 409);
    const address = { questionId: q.id, expectedTurn: q.turn };
    if (stop) {
      assert.equal((await post('/stop', {})).status, 200);
      assert.equal((await post('/answer', { ...address, answer: 'implement' })).status, 409);
      assert.equal((await h.api('PATCH', base, { model: 'Qwen-Demo-4' })).status, 200);
      const session = (await state()).sessions.find(s => s.id === id);
      assert.equal(session.status, 'stopped');
      assert.equal(session.turnCount || 0, 0);
      assert.equal(session.openQuestionCount || 0, 0);
      assert.deepEqual(session.queue.map(it => it.id), [first, extra]);
    } else {
      assert.equal((await post('/answer', { ...address, skip: true })).status, 200);
      const text = await prompt(id);
      assert.match(text, /Объясни формат даты/);
      assert.ok(!text.includes(link) && !text.includes('Проверка формата'));
    }
  }
});

test('отзыв ссылки и отмена выбора не оставляют вопрос или скрытое поручение', async t => {
  const { h, state, repo } = await setup(t);
  for (const skip of [true, false]) {
    const id = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: repo })).body.id;
    const base = '/api/sessions/' + id;
    const input = { text: link, clientMessageId: 'cancel-' + id, manualSend: true, deliveryMode: 'queue' };
    const sent = await h.api('POST', base + '/messages', input);
    assert.equal(sent.status, 200);
    const q = (await h.api('GET', base + '/messages')).body.find(m => m.kind === 'question');
    assert.ok(q);
    const response = { questionId: q.id, expectedTurn: q.turn };
    const cancelled = skip ? await h.api('POST', base + '/answer', { ...response, skip })
      : await h.api('DELETE', base + '/queue/' + sent.body.receipt.id);
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal((await h.api('POST', base + '/answer', { ...response, answer: 'implement' })).status, 409);
    assert.equal((await h.api('POST', base + '/messages', input)).body.receipt.state, 'cancelled');
    const session = (await state()).sessions.find(s => s.id === id);
    assert.equal(session.turnCount || 0, 0);
    assert.equal(session.openQuestionCount || 0, 0);
    assert.equal(session.queued, 0);
  }
});

test('чужой адрес, неоднозначность и неверный ключ ответа не дают контекст другой задачи', async t => {
  const { home, prompt, calls, state } = await setup(t);
  const other = link.replace('71', '72');
  for (const input of [link.replace('tracker.', 'foreign.'), link + ' и ' + other, other]) {
    const actual = await prompt(await home(input, true));
    assert.ok(actual.includes(input));
    assert.doesNotMatch(actual, /Чужая карточка|Проверка формата/);
  }
  assert.deepEqual(calls().map(c => c.args.key), ['DEMO-72']);
  assert.equal((await state()).tasks.length, 0);
});

test('вопрос на новой строке и ссылка без интеграции не открывают задачу для записи', async t => {
  for (const enabled of [true, false]) {
    const { h, state, home, prompt, calls, repo } = await setup(t, enabled);
    const input = enabled ? link + '\nЧто нужно сделать?' : link;
    const id = await home(input, true);
    const text = await prompt(id);
    assert.ok(text.includes(input));
    const current = async () => (await state()).sessions.find(s => s.id === id);
    assert.equal((await current()).investigationOnly, true);
    assert.equal((await state()).tasks.length, 0);
    assert.deepEqual(calls(), []);
    assert.equal(gitIn(repo, 'branch', '--list'), '* develop');
    if (!enabled) {
      await waitFor(async () => (await current()).status === 'idle');
      const next = await h.api('POST', '/api/sessions/' + id + '/messages', { text: 'Исправь формат даты.', manualSend: true });
      assert.equal(next.status, 200, next.body.error);
      await waitFor(async () => (await current()).investigationOnly === false, { what: 'явная правка после чтения' });
    }
  }
});
