import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createTasks } from '../server/tasks.js';
import { pendingMutations } from '../server/integrations/mutations.js';
import { getExternal, getTransitions, importChildren, importIssue, importTasks, settleClosedTasks, syncColumn, transitionTask } from '../server/integrations/tasks.js';
import { rmrf, startTestServer, tmpDir } from './helpers.js';

const text = value => ({ content: [{ type: 'text', text: value }] });
const meta = 'Current Status: development\n- `review` → Review (`qa`)';
const issue = key => text('# ' + key + ' — Тема\n- **Status**: development\n\nОписание');
const links = '1. PROJ-1 **decomposition** -> PROJ-3';
const assigned = 'Found 1 issue (has_next: False)\n1. **PROJ-1** — Тема [todo | low] @me';

function setup(t) {
  const dataDir = tmpDir();
  t.after(() => rmrf(dataDir));
  const tasks = createTasks({ store: { db: { tasks: [], seq: { task: 0 } }, save() {} }, bus: { send() {} } });
  const config = { dataDir, board: { columns: [{ status: 'review', trackerStatuses: ['qa'] }] },
    integrations: { tasks: { enabled: true, server: 'tracker', format: 'onework-markdown', space: 'PROJ',
      tools: { get: 'get', meta: 'meta', links: 'links', find: 'find', transition: 'write' } } } };
  const task = tasks.create({ title: 'Моя задача', externalId: 'PROJ-1', source: 'tracker', trackerMine: true, trackerSpace: 'PROJ' }, 'harness');
  const writes = [];
  const mcp = {
    callReadTool: async (_, name, { key }) => name === 'get' ? issue(key) : text({ meta, links, find: assigned }[name]),
    callTool: async (_, name, args) => { writes.push([name, args]); return text('OK'); },
  };
  return { tasks, config, mcp, task, writes };
}

test('перепривязка и отвязка сбрасывают назначение трекера, сохраняя локальную работу', t => {
  const { task, tasks } = setup(t);
  tasks.update(task.id, { labels: ['моя'], description: 'Текст', comment: 'Заметка' });
  tasks.move(task.id, 'review');
  tasks.update(task.id, { externalId: 'PROJ-2' });
  assert.deepEqual([task.trackerMine, task.trackerSpace], [undefined, undefined]);
  tasks.update(task.id, { trackerMine: true, trackerSpace: 'PROJ' }, 'harness');
  tasks.update(task.id, { source: null, externalId: null });
  assert.deepEqual([task.trackerMine, task.trackerSpace], [undefined, undefined]);
  assert.deepEqual([task.description, task.labels, task.status, task.statusManual], ['Текст', ['моя'], 'review', true]);
  assert.ok(task.log.some(row => row.text === 'Заметка'));
});

test('перенос карточки не отправляет переход другой задаче при смене ключа', async t => {
  const ctx = setup(t);
  ctx.tasks.move(ctx.task.id, 'review');
  const pending = syncColumn({ ...ctx, status: 'review' });
  ctx.tasks.update(ctx.task.id, { externalId: 'PROJ-2' });
  await assert.rejects(pending, { status: 409 });
  assert.deepEqual(ctx.writes, []);
  assert.equal(ctx.task.externalStatus, null);
});

test('старт старого профиля не скрывает локальную задачу по последнему статусу ссылки', t => {
  const { config, task } = setup(t);
  const local = { ...task, source: null, externalStatus: 'closed', description: 'Мои условия' };
  const tasks = createTasks({ store: { db: { tasks: [local], seq: { task: 1 } }, save() {} }, bus: { send() {} } });
  assert.equal(settleClosedTasks(config, tasks), 0);
  assert.deepEqual([local.hidden, local.description, local.trackerMine], [false, 'Мои условия', undefined]);
});

test('чтение переходов при запуске не отменяет выбранную колонку до отправки', async t => {
  const ctx = setup(t);
  ctx.tasks.update(ctx.task.id, { status: 'in_progress' }, 'harness');
  ctx.config.board.columns = [{ status: 'in_progress', trackerStatuses: ['development'] }];
  ctx.mcp.callReadTool = async () => text('Current Status: todo\n- `start` → Start (`development`)');
  await syncColumn({ ...ctx, status: 'in_progress' });
  assert.deepEqual(ctx.writes, [['write', { key: 'PROJ-1', transition: 'start' }]]);
});

test('поздняя выдача переходов не откатывает более свежий статус', async t => {
  const ctx = setup(t);
  const pending = getTransitions(ctx);
  ctx.tasks.update(ctx.task.id, { externalStatus: 'qa', status: 'review' }, 'harness');
  await assert.rejects(pending, { status: 409 });
  assert.deepEqual([ctx.task.externalStatus, ctx.task.status], ['qa', 'review']);
});

test('чужой источник исключает чтение и запись, локальная ссылка остаётся доступной', async t => {
  const ctx = setup(t);
  ctx.tasks.update(ctx.task.id, { source: 'other' });
  let reads = 0;
  ctx.mcp.callReadTool = async () => { reads++; return text(meta); };
  await assert.rejects(getTransitions(ctx), { status: 409 });
  await assert.rejects(transitionTask({ ...ctx, transition: 'review' }), { status: 409 });
  assert.equal(reads, 0);
  assert.equal(ctx.writes.length, 0);
  ctx.tasks.update(ctx.task.id, { source: null });
  await getTransitions(ctx);
  assert.equal(reads, 1);
});

test('повторный перенос до ответа метаданных отменяет отправку старого перехода', async t => {
  const ctx = setup(t);
  ctx.tasks.move(ctx.task.id, 'review');
  const pending = syncColumn({ ...ctx, status: 'review' });
  ctx.tasks.move(ctx.task.id, 'todo');
  await assert.rejects(pending, { status: 409 });
  assert.deepEqual(ctx.writes, []);
});

test('после отправки перехода смена источника не обновляет новую карточку', async t => {
  const ctx = setup(t);
  const pending = transitionTask({ ...ctx, transition: 'review' });
  ctx.tasks.update(ctx.task.id, { source: null });
  await assert.rejects(pending, { status: 409, message: /PROJ-1/ });
  assert.equal(ctx.writes.length, 1);
  assert.equal(ctx.task.externalStatus, null);
  assert.ok(!ctx.task.log.some(row => row.type === 'tracker_transition'));
});

test('запоздавшая запись JSON-трекера не меняет статус после смены ключа', async t => {
  const ctx = setup(t);
  Object.assign(ctx.config.integrations.tasks, { format: 'json', transition: {} });
  const pending = transitionTask({ ...ctx, status: 'qa' });
  ctx.tasks.update(ctx.task.id, { externalId: 'PROJ-9' });
  await assert.rejects(pending, { status: 409, message: /PROJ-1/ });
  assert.deepEqual(ctx.writes, [['write', { key: 'PROJ-1', status: 'qa' }]]);
  assert.deepEqual([ctx.task.status, ctx.task.externalStatus], ['todo', null]);
});

test('снятая привязка останавливает текстовый переход до первой записи', async t => {
  const ctx = setup(t);
  const pending = transitionTask({ ...ctx, status: 'qa' });
  ctx.tasks.update(ctx.task.id, { source: null, externalId: null });
  await assert.rejects(pending, { status: 409 });
  assert.deepEqual(ctx.writes, []);
});

test('перепривязка и возврат старого ключа не принимают устаревшие ответы', async t => {
  const ctx = setup(t);
  const pending = [getTransitions(ctx), getExternal(ctx), importChildren(ctx)];
  ctx.tasks.update(ctx.task.id, { externalId: 'PROJ-2' });
  ctx.tasks.update(ctx.task.id, { externalId: 'PROJ-1' });
  const before = structuredClone(ctx.tasks.all());
  await Promise.all(pending.map(request => assert.rejects(request, { status: 409 })));
  assert.deepEqual(ctx.tasks.all(), before);
});

test('подзадача не теряет родителя и ключ ветки при конфликте связей', async t => {
  const ctx = setup(t);
  const parent = ctx.tasks.create({ title: 'План' });
  const sub = ctx.tasks.create({ title: 'Работа', externalId: 'PROJ-3', source: 'tracker', parentId: parent.id });
  const before = structuredClone(sub);
  const result = await importChildren(ctx);
  assert.deepEqual(result.failed?.map(row => row.key), ['PROJ-3']);
  assert.deepEqual(sub, before);
  assert.equal(ctx.tasks.key(sub), parent.id);
});

test('частично прочитанный список не снимает назначение и не вносит частичных изменений', async t => {
  const ctx = setup(t);
  ctx.mcp.callReadTool = async () => text('Found 2 issues on this page (has_next: False)\n1. **PROJ-2** — Вторая [qa | mid] @me\n2. **PROJ-1** — Обрыв');
  const before = structuredClone(ctx.tasks.all());
  await assert.rejects(importTasks(ctx), { status: 502 });
  assert.deepEqual(ctx.tasks.all(), before);
});

test('короткий заголовок с пропущенной строкой не снимает назначение и не меняет доску', async t => {
  const ctx = setup(t);
  ctx.mcp.callReadTool = async () => text('Found 2 issues (has_next: False)\n1. **PROJ-2** — Вторая [qa | mid] @me');
  const before = structuredClone(ctx.tasks.all());
  await assert.rejects(importTasks(ctx), { status: 502 });
  assert.deepEqual(ctx.tasks.all(), before);
  assert.equal(ctx.task.trackerMine, true);
});

test('запоздавшая синхронизация не скрывает и не меняет впервые импортированную за это время карточку', async t => {
  const ctx = setup(t);
  const page = Promise.withResolvers();
  ctx.mcp.callReadTool = async (_, tool, { key }) => tool === 'find' ? page.promise : issue(key);
  const sync = importTasks(ctx);
  const added = await importIssue({ ...ctx, ref: 'PROJ-3' });
  ctx.tasks.update(added.id, { title: 'NEWLY IMPORTED', priority: 'high' });
  const before = structuredClone(added);
  page.resolve(text('Found 2 issues (has_next: False)\n1. **PROJ-1** — Тема [todo | low] @me\n2. **PROJ-3** — Старая [closed | low] @me'));
  await sync;
  assert.deepEqual(added, before);
  assert.equal(ctx.task.externalStatus, 'todo');
  await importTasks(ctx);
  assert.equal(added.hidden, true, 'следующая синхронизация уже знает карточку');
});

test('последующие импорт и синхронизация без шаблона сохраняют ручную ссылку', async t => {
  const ctx = setup(t);
  const ref = 'https://tracker.example/unit/PROJ-1';
  await importIssue({ ...ctx, ref });
  assert.equal(ctx.task.externalUrl, ref);
  await importIssue({ ...ctx, ref: 'PROJ-1' });
  assert.equal(ctx.task.externalUrl, ref);
  await importTasks(ctx);
  assert.equal(ctx.task.externalUrl, ref);
  ctx.tasks.update(ctx.task.id, { externalId: 'PROJ-2' });
  assert.equal(ctx.task.externalUrl, null);
});

test('ошибка обновления после отправки не сообщает об отказе самого перехода', async t => {
  const ctx = setup(t);
  ctx.mcp.callReadTool = async () => { throw Object.assign(new Error('timeout'), { status: 502 }); };
  await assert.rejects(transitionTask({ ...ctx, transition: 'review' }), { status: 502, message: /PROJ-1 отправлен.*timeout/ });
  assert.equal(ctx.writes.length, 1);
  assert.equal(ctx.task.externalStatus, null);
  assert.match(ctx.task.log.at(-1).text, /отправлен переход/);
  assert.deepEqual(pendingMutations(ctx.config), []);
});

test('старое чтение списка не закрывает задачу после свежего изменения её статуса', async t => {
  const ctx = setup(t);
  ctx.mcp.callReadTool = async () => text(assigned.replace('[todo', '[closed'));
  const pending = importTasks(ctx);
  ctx.tasks.update(ctx.task.id, { externalStatus: 'qa', status: 'review' }, 'harness');
  await pending;
  assert.deepEqual([ctx.task.externalStatus, ctx.task.status, ctx.task.hidden], ['qa', 'review', false]);
});

test('ручные изменения переживают выполняющееся чтение, следующий импорт обновляет поля из трекера', async t => {
  const ctx = setup(t);
  const pending = importTasks(ctx);
  ctx.tasks.update(ctx.task.id, { priority: 'high', title: 'Временная правка' });
  await pending;
  assert.deepEqual([ctx.task.title, ctx.task.priority], ['Временная правка', 'high']);
  await importTasks(ctx);
  assert.deepEqual([ctx.task.title, ctx.task.priority], ['Тема', 'low']);
});

test('задержавшиеся подробности задачи не затирают уже сохранённые поля', async t => {
  const ctx = setup(t);
  const pending = getExternal(ctx);
  const edit = { title: 'KEEP EDIT', description: 'Мои условия', priority: 'high', externalStatus: 'qa' };
  ctx.tasks.update(ctx.task.id, edit);
  const fresh = await pending;
  assert.equal(fresh.title, 'Тема');
  for (const [field, value] of Object.entries(edit)) assert.equal(ctx.task[field], value);
  assert.equal(ctx.task.sourceSnapshot.digest, fresh.digest);
  await getExternal(ctx);
  assert.deepEqual([ctx.task.title, ctx.task.description], ['Тема', 'Описание']);
});

test('дочерний импорт учитывает правки с начала чтения связей и не оживляет отвязанный ключ', async t => {
  const ctx = setup(t);
  const sub = ctx.tasks.create({ source: 'tracker', externalId: 'PROJ-3', title: 'Child', priority: 'low' });
  const pending = importChildren(ctx);
  ctx.tasks.update(sub.id, { title: 'Вторая вкладка', priority: 'high', description: 'Текст' });
  assert.deepEqual(await pending, { imported: 0, updated: 1 });
  assert.deepEqual([sub.title, sub.priority, sub.description, sub.parentId], ['Вторая вкладка', 'high', 'Текст', ctx.task.id]);
  const next = importChildren(ctx);
  ctx.tasks.update(sub.id, { externalId: 'PROJ-4' });
  assert.deepEqual((await next).failed?.map(item => item.key), ['PROJ-3']);
  assert.deepEqual(ctx.tasks.all().map(row => row.externalId), ['PROJ-1', 'PROJ-4']);
});

test('смена статуса подзадачи во время чтения сохраняет карточку и не блокирует соседнюю', async t => {
  const ctx = setup(t);
  const sub = ctx.tasks.create({ source: 'tracker', externalId: 'PROJ-3', title: 'Child', externalStatus: 'todo' });
  ctx.mcp.callReadTool = async (_, name, { key }) => {
    if (name === 'links') return text(links + '\n2. PROJ-1 **decomposition** -> PROJ-5');
    if (key === 'PROJ-3') ctx.tasks.update(sub.id, { externalStatus: 'qa', title: 'Правка', priority: 'high' });
    return issue(key);
  };
  const result = await importChildren(ctx);
  assert.deepEqual([sub.title, sub.priority, sub.externalStatus, sub.parentId], ['Правка', 'high', 'qa', null]);
  assert.deepEqual([result.imported, result.updated, result.failed?.map(row => row.key)], [1, 0, ['PROJ-3']]);
});

test('переход занят до окончания сверки, включая повтор с текстовым статусом', async t => {
  const ctx = setup(t);
  const reached = Promise.withResolvers();
  const finish = Promise.withResolvers();
  ctx.mcp.callReadTool = async () => {
    reached.resolve();
    return finish.promise;
  };
  const input = { ...ctx, transition: 'review', comment: 'Один раз' };
  const first = transitionTask(input);
  await reached.promise;
  const [receipt] = pendingMutations(ctx.config);
  const direct = transitionTask(input);
  const typed = transitionTask({ ...ctx, status: 'qa', comment: input.comment });
  const settled = Promise.allSettled([first, direct, typed]);
  finish.resolve(text(meta));
  const results = await settled;
  assert.deepEqual(results.map(r => r.status === 'fulfilled' ? 200 : r.reason.status), [200, 409, 409]);
  assert.equal(receipt.active, true);
  assert.equal(results[1].reason.details.receipt.id, receipt.id);
  assert.equal(ctx.writes.length, 1);
  assert.equal(ctx.task.log.filter(row => row.type === 'tracker_transition').length, 1);
  assert.deepEqual(pendingMutations(ctx.config), []);
  await transitionTask({ ...ctx, transition: 'another' });
  assert.equal(ctx.writes.length, 2);
});

test('ошибка до отправки освобождает ключ, потеря ответа записи сохраняет квитанцию', async t => {
  const ctx = setup(t);
  await assert.rejects(transitionTask({ ...ctx, status: 'нет перехода' }), { status: 400 });
  assert.deepEqual(pendingMutations(ctx.config), []);
  let writes = 0;
  ctx.mcp.callTool = async () => { writes++; throw new Error('lost response'); };
  await assert.rejects(transitionTask({ ...ctx, transition: 'review' }), /lost response/);
  assert.equal(pendingMutations(ctx.config)[0].active, false);
  await assert.rejects(transitionTask({ ...ctx, transition: 'review' }), { status: 409 });
  assert.equal(writes, 1);
});

test('смена ключа во время повторного импорта не создаёт вторую карточку старого ключа', async t => {
  const ctx = setup(t);
  const pending = importIssue({ ...ctx, ref: 'PROJ-1' });
  ctx.tasks.update(ctx.task.id, { externalId: 'PROJ-2' });
  await assert.rejects(pending, { status: 409 });
  assert.deepEqual(ctx.tasks.all().map(task => task.externalId), ['PROJ-2']);
});

test('подзадачи от старой связи не записываются при перепривязке во время чтения дочерней задачи', async t => {
  const ctx = setup(t);
  const child = Promise.withResolvers();
  const started = Promise.withResolvers();
  ctx.mcp.callReadTool = async (_, name) => {
    if (name === 'links') return text(links);
    started.resolve();
    return child.promise;
  };
  const pending = importChildren(ctx);
  await started.promise;
  ctx.tasks.update(ctx.task.id, { source: null, externalId: null });
  child.resolve(issue('PROJ-3'));
  await assert.rejects(pending, { status: 409 });
  assert.equal(ctx.tasks.all().length, 1);
});

test('импорт по ключу не угадывает задачу по фрагменту строки', async t => {
  const ctx = setup(t);
  const reads = [];
  ctx.mcp.callReadTool = async (_, name, { key }) => { reads.push(key); return issue(key); };
  for (const ref of ['PROJ-1 или PROJ-2', 'PROJ-1draft', 'https://tracker.example/?next=PROJ-1']) {
    await assert.rejects(importIssue({ ...ctx, ref }), { status: 400 });
  }
  assert.deepEqual(reads, []);
});

test('Runtime: ожидания клиента проверяются до записи, старый клиент работает без них', async t => {
  const fixtures = tmpDir();
  t.after(() => rmrf(fixtures));
  const log = path.join(fixtures, 'calls.jsonl');
  const answer = (tool, value) => fs.writeFileSync(path.join(fixtures, 'onework.sbertrack_' + tool + '.json'), JSON.stringify(text(value)));
  answer('findIssues', assigned);
  answer('getIssueMeta', meta);
  answer('updateIssueStatus', 'OK');
  answer('listLinks', '');
  const h = await startTestServer({
    mcpServers: { onework: { transport: 'stdio', command: process.execPath,
      args: ['scripts/mock-mcp.js', '--fixtures', fixtures, '--server', 'onework'], env: { MOCK_MCP_LOG: log } } },
    integrations: { tasks: { enabled: true, refreshSec: 0 } },
  });
  t.after(() => h.close());
  const { api } = h;
  const rows = async () => (await api('GET', '/api/state')).body.tasks;
  assert.deepEqual(await rows(), []);
  assert.equal((await api('POST', '/api/tasks/sync')).body.imported, 1);
  const [task] = await rows();
  const url = '/api/tasks/' + task.id;
  const expected = { expectedSource: task.source, expectedExternalId: task.externalId };
  const stale = { ...expected, expectedExternalId: 'PROJ-2' };
  const before = fs.readFileSync(log, 'utf8');
  assert.equal((await api('PATCH', url, { ...stale, title: 'Чужое название' })).status, 409);
  assert.equal((await api('DELETE', url, { ...expected, expectedSource: null })).status, 409);
  assert.equal((await api('DELETE', url, { expectedExternalId: false })).status, 400);
  for (const [action, fields] of [['tracker-status', { transition: 'review' }], ['move', { status: 'review' }], ['import-children', {}]]) {
    assert.equal((await api('POST', url + '/' + action, { ...stale, ...fields })).status, 409, action);
  }
  assert.equal(fs.readFileSync(log, 'utf8'), before);
  assert.deepEqual(await rows(), [task]);
  assert.equal((await api('POST', url + '/tracker-status', { ...expected, transition: 'review' })).status, 200);
  assert.equal((await api('POST', url + '/tracker-status', { transition: 'review' })).status, 200);
  assert.equal((await api('POST', url + '/move', { ...expected, status: 'review' })).body.statusManual, true);
  assert.equal((await api('POST', url + '/import-children')).status, 200);
  assert.equal((await api('DELETE', url, expected)).status, 200);
  await api('POST', '/api/tasks/sync');
  const [hidden] = await rows();
  assert.deepEqual([hidden.hidden, hidden.status, hidden.externalStatus], [true, 'review', 'todo']);
  assert.equal((await api('PATCH', url, { hidden: false, source: null })).status, 200);
  assert.equal((await api('DELETE', url, expected)).status, 409);
  assert.equal((await rows()).length, 1);
  const dependent = (await api('POST', '/api/tasks', { title: 'Проверка', deps: [task.id] })).body;
  assert.equal((await api('DELETE', url, { ...expected, expectedSource: null })).status, 409);
  assert.equal((await api('DELETE', '/api/tasks/' + dependent.id, { expectedExternalId: null, expectedSource: null })).status, 200);
  assert.equal((await api('DELETE', url)).status, 200);
  assert.deepEqual(await rows(), []);
});
