import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { registerHandoffRoutes } from '../server/handoff-routes.js';
import { createTaskTemplates } from '../server/orchestration-templates.js';
import { appendOriginalRequest } from '../server/sessions.js';
import { exactTaskIntent } from '../server/task-intent.js';
import { createWorkRouting } from '../server/work-routing.js';

const originalLabel = 'Исходное поручение пользователя:\n';
const defaultTemplate = '{key}: {title}\n\n{description}\n\nСсылка: {taskUrl}{notes}';
const link = 'https://example.invalid/tasks/CASE-1';
const description = 'Сверь сохранённый результат. Докажи итог чтением артефакта.';
const conditions = Array.from({ length: 10 }, (_, index) =>
  `Условие ${index + 1}. Сохрани значение поля, сверь порядок событий и запиши отдельный результат проверки. ` +
  'Запрещено менять исходные данные, публиковать результат и повторять операции с неизвестным исходом.').join('\r\n');
const last = 'Последняя поправка. Используй поле B вместо поля A.';
const occurrenceCount = (text, fragment) => text.split(fragment).length - 1;

function fixture({ taskDescription = description, template, existing = false } = {}) {
  const root = { id: 'root', kind: 'root', path: path.resolve('synthetic-root') };
  const project = { id: 'project', path: path.join(root.path, 'project') };
  const card = { id: 'T-1', title: 'Проверка', description: taskDescription, targets: ['main'], targetsAuto: true, externalUrl: link };
  const config = {
    defaultAgent: 'mock', agents: { mock: { launcher: 'mock', taskPromptTemplate: template } },
    tasks: { promptTemplate: defaultTemplate }, integrations: { tasks: { enabled: false } },
  };
  const routes = new Map(), sent = [], starts = [], owners = new Map(), receipts = new Map();
  const store = { db: { workspaces: [root, project], tasks: [card] }, commitDb() {} };
  const getWs = id => store.db.workspaces.find(ws => ws.id === id);
  const tasks = { key: task => task.id, get: id => store.db.tasks.find(task => task.id === id) };
  const source = { id: 'draft', agent: 'mock' };
  owners.set(source.id, source);
  const sessions = {
    get: id => owners.get(id), find: id => owners.get(id),
    continuityId: id => id, registryDir: () => '',
    attachmentsDir: () => path.join(root.path, 'unused-attachments'),
    readDelivery: (sid, id) => receipts.get(sid + '/' + id),
    deliver(sid, input) {
      sent.push({ sid, ...input });
      const result = { receipt: { id: 'receipt', clientMessageId: input.clientMessageId, state: 'completed' } };
      receipts.set(sid + '/' + input.clientMessageId, result);
      return result;
    },
  };
  const projectSettings = { baseFor: () => 'main' };
  const routing = createWorkRouting({ store, sessions, config, projectSettings });
  const templates = createTaskTemplates({ config, tasks, sessions, findWs: getWs });
  const orch = {
    async start(taskId, options) {
      starts.push(options);
      const owner = { id: 'owner', taskId, cwd: root.path, agent: 'mock' };
      owners.set(owner.id, owner);
      if (existing) {
        const session = { ...owner, jumped: true };
        if (options.initial?.existingClarification) options.initial.send(session);
        return session;
      }
      const text = templates.taskPrompt(card, owner, { notes: options.notes, exactRef: options.initial?.exactRef });
      if (options.initial) options.initial.send(owner, text);
      else sessions.deliver(owner.id, { text, requestText: options.notes });
      return owner;
    },
  };
  const intake = registerHandoffRoutes({
    route: (method, route, handler) => routes.set(method + ' ' + route, handler),
    config, store, tasks, sessions, routing, orch, projectSettings, getWs, tracker: { trackerOnStart() {} },
  });
  const submit = body => routes.get('POST /api/handoff')({ body });
  const startCard = body => routes.get('POST /api/tasks/:id/start')({ params: { id: card.id }, body });
  const open = (where, text, { attachment, ...delivery } = {}) => {
    const target = exactTaskIntent(attachment ? text.slice(0, -attachment.length) : text, null, intake.existingTask);
    assert.equal(target?.ref, 'T-1');
    return intake.openTaskInput(where, text, source, target, source, delivery);
  };
  const replay = (text, clientMessageId) => routing.replayMessage(text, {}, { sourceId: 'draft', clientMessageId });
  return { root, project, submit, startCard, open, replay, starts, sent };
}

for (const mode of ['root', 'project', 'handoff']) test(`synthetic first card sends the whole request once in ${mode}`, async t => {
  const f = fixture();
  const input = `  Возьми в работу задачу T-1\r\n${conditions}`;
  const notes = `  ${last}  `;
  const original = mode === 'handoff' ? input + '\n\n' + notes : input + '\r\n' + notes;
  const requestId = 'synthetic-request-id';
  const send = () => mode === 'handoff' ? f.submit({ input, notes, requestId, approvalMode: 'plan' }) :
    f.open(f[mode], original, { sourceId: 'draft', clientMessageId: requestId });
  const pending = send();
  if (mode === 'handoff') {
    await assert.rejects(() => f.submit({ input, notes: 'Другие условия.', requestId, approvalMode: 'plan' }), { status: 409 });
  }
  const first = await pending;
  // Message intake looks up its bound delivery before opening the card again.
  const repeated = mode === 'handoff' ? await send() : f.replay(original, requestId);
  assert.equal(first.session.id, repeated.session?.id ?? repeated.sessionId);
  assert.deepEqual(first.delivery?.receipt, repeated.delivery?.receipt ?? repeated.receipt);
  assert.equal(f.starts.length, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].requestText, original);
  assert.equal(f.sent[0].text, original);
  const prompt = appendOriginalRequest(f.sent[0].executionText, f.sent[0]);
  const expected = `T-1: Проверка\n\n${description}\n\nСсылка: ${link}\n\n${originalLabel}${original}`;
  t.diagnostic(`synthetic card/request bytes=${Buffer.byteLength(prompt)}; conditions bytes=${Buffer.byteLength(conditions)}; conditions copies=${occurrenceCount(prompt, conditions)}; dispatches=${f.sent.length}`);
  assert.equal(occurrenceCount(prompt, conditions), 1);
  assert.equal(prompt, expected);
  if (mode === 'handoff') {
    assert.equal(f.starts[0].approvalMode, 'plan');
  } else {
    assert.throws(() => f.replay(original + '\nДругие условия.', requestId), { status: 409 });
  }
  assert.equal(f.sent.length, 1);
});

test('synthetic independent card description and human request can contain identical text', async () => {
  const original = 'Возьми в работу задачу T-1\n' + last;
  const f = fixture({ taskDescription: original });
  await f.submit({ input: original });
  assert.equal(occurrenceCount(f.sent[0].executionText, original), 2);
  assert.ok(f.sent[0].executionText.endsWith(originalLabel + original));
});

test('synthetic custom template retains its notes placement and source request', async () => {
  const f = fixture({ template: '{key}\nУсловия:{notes}\nКарточка: {description}\nРесурс: {taskUrl}' });
  const input = 'Возьми в работу задачу T-1\n' + last;
  const notes = 'Проверь отдельный журнал.';
  await f.submit({ input, notes });
  assert.equal(f.sent[0].executionText, `T-1\nУсловия: ${last} ${notes}\nКарточка: ${description}\nРесурс: ${link}`);
  assert.equal(f.sent[0].requestText, input + '\n\n' + notes);
});

test('synthetic board launch retains notes when there is no bound original', async () => {
  const f = fixture();
  await f.startCard({ notes: last });
  assert.equal(f.sent[0].requestText, last);
  assert.ok(f.sent[0].text.endsWith(link + ' ' + last));
});

test('synthetic attachment survives routing and user restrictions survive prompt formation', async () => {
  const f = fixture();
  const attachment = '\n\nВложения:\n1. synthetic-criteria.md';
  const original = 'Возьми в работу задачу T-1\n' + last;
  await f.open(f.project, original + attachment, { attachment, sourceId: 'draft', clientMessageId: 'synthetic-attachment' });
  const [delivery] = f.sent;
  assert.equal(delivery.requestText, original + attachment);
  assert.ok(delivery.executionText.endsWith(attachment));
  const prompt = appendOriginalRequest(delivery.executionText, delivery);
  assert.equal(occurrenceCount(prompt, last), 1);
  assert.ok(prompt.endsWith(originalLabel + original + attachment));
});

test('synthetic owner clarification keeps the original and the existing owner path', async () => {
  const f = fixture({ existing: true });
  const input = 'Возьми в работу задачу T-1\n' + last;
  const result = await f.submit({ input, notes: 'Дополнение к проверке.' });
  assert.equal(result.session.jumped, true);
  assert.equal(f.sent[0].requestText, input + '\n\nДополнение к проверке.');
  assert.equal(f.sent[0].executionText, undefined);
});
