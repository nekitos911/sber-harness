import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { authorizesInvestigationEdit, executionChoice, investigationRequest, prepareTextWorkflow, sddAddresses, writeSddDocument } from '../server/workflow-intent.js';
import { initializeOpenSpecFixtureProject, installOpenSpecFixture } from './fixtures/synthetic-openspec.js';

const URL = 'https://tracker.example.invalid/swtr/units/all/unit/DEMO-41';
test('SDD labels belong to the immediately following path or comma-separated list', () => {
  const text = 'Read SDD :  a.md, b.md and skip c.md. ' + 'other '.repeat(5000) +
    'NOTSDD other.md, ignored.txt. SDD:d.md. SDD\t"extra notes.md"';
  assert.deepEqual(sddAddresses(text).files, ['a.md', 'b.md', 'd.md', 'extra notes.md']);
});

test('comparison followed by requested edits keeps multi-project execution available', () => {
  for (const text of ['Compare alpha and beta and update both projects', 'Compare both APIs, then add coverage',
    'Сравни проекты и обнови оба', 'Сравни модели, затем добавь проверки']) {
    const investigating = investigationRequest(text);
    assert.equal(executionChoice(text, { investigating, workspaceCount: 2 }).executionMode, 'team', text);
  }
  for (const text of ['Compare the update policies', 'Compare both and do not update them',
    'Сравни проекты и не обновляй файлы', 'Compare add and update operations']) assert.ok(investigationRequest(text), text);
});
test('Авто сохраняет исследование на чтение при явном запрете правок в продолжении', () => {
  for (const text of ['Сделай 2 задачи по сервисам, только чтение', 'Сделай отчёт для QA без правок',
    'Сделай список для аналитика, не меняй файлы']) {
    assert.equal(authorizesInvestigationEdit(text), false, text);
  }
});

test('QA chat starter keeps pasted requirements read-only without restricting requested test files', () => {
  const prompt = 'Составь тест-кейсы в чате без изменения файлов. Для каждого укажи шаги. Требования: ';
  assert.ok(investigationRequest(prompt + 'Вход\nВосстановление пароля'));
  assert.equal(prepareTextWorkflow({ text: prompt + 'Вход' }), null);
  assert.equal(authorizesInvestigationEdit('Сделай тест-план без изменения файлов'), false);
  assert.equal(investigationRequest('Подготовь тест-кейсы в test/plan.md'), false);
  assert.equal(investigationRequest('Составь тест-кейсы в чате без правок кода. Затем сохрани их в docs/qa.md'), false);
});

test('one line of a composite request cannot decide the permissions of the whole turn', () => {
  assert.equal(investigationRequest('Compare the two APIs.\nThen fix the implementation.'), false);
  assert.equal(investigationRequest('Сравни контракты.\n\nВложения:\n1. example.yaml'), true);
  for (const text of ['Внеси правки в код.\nЭто пример из инструкции.', 'Внеси правки в код. Это цитата.',
    'Внеси правки в код?', '> Внеси правки в код.', 'Продолжи оставшуюся работу', 'Исправь опечатку в ответе?',
    'Исправь файл.\nЭто пример команды для справки.', 'Fix the code. This is a quote.']) {
    assert.equal(authorizesInvestigationEdit(text), false, text);
  }
  assert.equal(authorizesInvestigationEdit('Внеси правки в код.'), true);
  assert.equal(authorizesInvestigationEdit('Поправь код'), true);
  assert.equal(authorizesInvestigationEdit('Исправь обработчик в src/Example.java'), true);
  assert.equal(authorizesInvestigationEdit('Fix the missing translation'), true);
});
async function setup(t, { installed = true, template, external = false, taskFixture = false } = {}) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const a = makeRepo(path.join(projects, 'alpha'));
  makeRepo(path.join(projects, 'beta'));
  fs.mkdirSync(path.join(a, 'openspec', 'changes', 'chosen'), { recursive: true });
  const commands = path.join(temp, 'cmds');
  fs.mkdirSync(commands);
  const cli = installed ? installOpenSpecFixture(path.join(temp, 'cli')) : null;
  if (cli) {
    initializeOpenSpecFixtureProject(a);
    const key = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    const prior = process.env[key];
    process.env[key] = cli.env[key];
    t.after(() => { process.env[key] = prior; });
  }
  const storage = external ? path.join(temp, 'separate-sdd') : null;
  if (storage) {
    initializeOpenSpecFixtureProject(storage);
    fs.writeFileSync(path.join(commands, 'full-task.local.md'), 'LEGACY_PROFILE_MUST_NOT_BE_USED');
  }
  const shim = path.join(temp, 'giga.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  if (installed) {
    fs.writeFileSync(path.join(commands, 'full-task.md'), 'TEAM COMMAND\n{{args}}');
    fs.writeFileSync(path.join(commands, 'full-task-copy.md'), 'WRONG COPY');
    fs.writeFileSync(path.join(commands, 'opsx-apply.md'), 'INSTALLED APPLY');
    fs.writeFileSync(path.join(commands, 'opsx-explore.md'), 'INSTALLED EXPLORE');
    fs.writeFileSync(path.join(commands, 'opsx-continue.md'), 'INSTALLED CONTINUE');
    fs.writeFileSync(path.join(commands, 'opsx-propose.md'), 'INSTALLED PROPOSE\nUser request: {{args}}');
    fs.writeFileSync(path.join(commands, 'opsx-update.md'), 'INSTALLED UPDATE');
    fs.writeFileSync(path.join(commands, 'opsx-update-later.md'), 'WRONG UPDATE COPY');
  }
  const log = path.join(temp, 'argv.ndjson');
  const h = await startTestServer({
    workspaces: { root: projects, repos: ['alpha', 'beta'] },
    user: { setupDone: true },
    defaultAgent: 'fixture', integrations: { tasks: { enabled: taskFixture, urlTemplate: 'https://tracker.example.invalid/swtr/units/all/unit/{key}',
      ...(taskFixture ? { server: 'onework', format: 'onework-markdown', tools: { get: 'sbertrack_getIssue', links: 'sbertrack_listLinks' } } : {}) } },
    ...(taskFixture ? { mcpServers: { onework: { transport: 'stdio', command: process.execPath,
      args: [path.resolve('scripts/mock-mcp.js'), '--fixtures', path.join(import.meta.dirname, 'fixtures'), '--server', 'onework'] } } } : {}),
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: path.resolve('scripts/mock-agent.js'), commandsDir: commands, sddStorage: storage, approvalMode: 'default', approvalModes: ['default', 'plan'],
      settings: { agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } } },
      env: { MOCK_AGENT_ARGV_FILE: log }, modelsDiscovery: null, ...(template !== undefined ? { taskPromptTemplate: template } : {}) } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = () => h.api('GET', '/api/state').then((r) => r.body);
  const scope = (await state()).workspaces;
  const root = scope.find((ws) => ws.kind === 'root');
  const alpha = scope.find((ws) => ws.name === 'alpha');
  const open = (data = {}) => h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: root.path, ...data });
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const records = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const prompt = (id) => waitFor(() => {
    const row = records().find((r) => r.env.HARNESS_SESSION_ID === id);
    return row && row.argv[row.argv.indexOf('-p') + 1];
  }, { what: 'actual fixture argv' });
  const assertSingleAssignment = async (id, text) => {
    await waitFor(async () => {
      const session = (await state()).sessions.find(s => s.id === id);
      return session?.turnCount && !session.pid && !session.turnClosing && !session.queue.length &&
        ['idle', 'done'].includes(session.status);
    }, { what: 'assignment and any preparation reminder finished' });
    const prompts = records().filter(row => row.env.HARNESS_SESSION_ID === id)
      .map(row => row.argv[row.argv.indexOf('-p') + 1]);
    assert.ok(prompts[0]?.includes(text), 'the first provider prompt must contain the original assignment');
    assert.equal(prompts.filter(value => value.includes(text)).length, 1, 'original assignment dispatched once');
    const reminders = prompts.slice(1);
    assert.ok(reminders.length <= 1, 'at most one extra provider prompt');
    for (const reminder of reminders) {
      assert.match(reminder, /Принятое поручение осталось на этапе подготовки\. Сверь источники и вызови workflow_prepare/u);
    }
  };
  return { h, a, root, alpha, open, tool, prompt, assertSingleAssignment, records, state, storage, cli };
}

test('запрос на исследование остаётся в обычном чате с исходным поручением и без writer до явной правки', async (t) => {
  const { h, alpha, open, tool, state, records } = await setup(t, { installed: false });
  const draft = (await open({ cwd: alpha.path, workspaceId: alpha.id })).body;
  const endpoint = '/api/sessions/' + draft.id;
  const attachment = await fetch(h.srv.url + endpoint + '/attachments?name=criteria.md', {
    method: 'POST', headers: { 'x-harness-token': h.srv.token, 'content-type': 'text/markdown' }, body: 'fixture criteria',
  });
  assert.equal(attachment.status, 200);
  const file = (await attachment.json()).path;
  const original = 'Разберись, почему оно не работает.\n\nВложения:\n1. ' + file;
  const send = async (text, id) => {
    const sent = await h.api('POST', endpoint + '/messages', { text, clientMessageId: 'investigate-' + id });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await waitFor(async () => (await state()).sessions.some((s) => s.id === draft.id && s.turnCount === id && s.status === 'idle' && !s.turnClosing));
  };
  await send(original, 1);
  const flags = (await state()).sessions.find((s) => s.id === draft.id);
  assert.ok(JSON.parse(fs.readFileSync(flags.settingsPath, 'utf8')).tools.exclude.includes('run_shell_command'));
  assert.equal((await tool(draft.id, 'worker_start', { spec: 'unrequested writer' })).status, 403);
  await send('Речь о втором сценарии.', 2);
  assert.equal((await tool(draft.id, 'worker_start', { spec: 'unrequested writer' })).status, 403);
  await send('Внеси правки в код.', 3);
  assert.ok(!JSON.parse(fs.readFileSync(flags.settingsPath, 'utf8')).tools.exclude?.includes('run_shell_command'));
  const messages = (await h.api('GET', endpoint + '/messages')).body;
  assert.ok(messages.some((item) => item.text === original));
  assert.ok(records().some((row) => row.argv.some((item) => item.includes(file))));
  assert.equal((await state()).sessions.filter((s) => s.parentId === draft.id).length, 0);
});

test('Home проверяет соответствие реализации СА без запуска плана; запрос SDD сохраняет обычный путь', async (t) => {
  const { h, alpha, tool, prompt, state } = await setup(t, { installed: false, taskFixture: true });
  const imported = await h.api('POST', '/api/tasks/import', { ref: 'PROJ-14904' });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  const saved = imported.body;
  const input = 'Проверь, соответствует ли реализация СА';
  const response = await h.api('POST', '/api/handoff', { input, taskId: saved.id });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.routing.state, 'ready');
  const { id } = response.body.session;
  assert.match(await prompt(id), /кешировать справочник/);
  assert.equal((await tool(id, 'submit_plan', { nodes: [{ id: 'writer', workspaceId: alpha.id, access: 'write', goal: 'Не запрошено', acceptance: ['tested'] }] })).status, 403);
  const direct = await h.api('POST', '/api/handoff', { input, taskId: saved.id, workspaceId: alpha.id });
  assert.equal(direct.status, 200, JSON.stringify(direct.body));
  assert.match(await prompt(direct.body.session.id), /кешировать справочник/);
  for (const [url, trusted] of [[saved.externalUrl, true], ['https://unrelated.example.invalid/PROJ-14904', false]]) {
    const linked = await h.api('POST', '/api/handoff', { input: `${input} по задаче ${url}` });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    assert.equal(/кешировать справочник/.test(await prompt(linked.body.session.id)), trusted);
  }
  const sdd = await h.api('POST', '/api/handoff', { input: 'Сгенерируй SDD по задаче' });
  assert.equal(sdd.body.session.workflow.intent, 'draft-sdd');
  assert.equal(sdd.body.session.workflow.documentAction, 'create');
  assert.equal((await state()).tasks.find((task) => task.id === saved.id).status, saved.status);
});

test('first ordinary chat routes exact task URL with receipt, original constraints and attachments', async (t) => {
  const { h, open, prompt, assertSingleAssignment, records, state } = await setup(t);
  const draft = (await open()).body;
  const attachment = await fetch(h.srv.url + '/api/sessions/' + draft.id + '/attachments?name=notes.md', {
    method: 'POST', headers: { 'x-harness-token': h.srv.token, 'content-type': 'text/markdown' }, body: 'fixture',
  });
  assert.equal(attachment.status, 200);
  const file = (await attachment.json()).path;
  const text = `Сдлеай задачу ${URL}\nНе меняй TTL. Смотри D:\\sample\\cache.ts:42. Вложение ${file}`;
  const route = '/api/sessions/' + draft.id + '/messages';
  const body = { text, clientMessageId: 'auto-task-first-message', deliveryMode: 'steer' };
  const sent = await h.api('POST', route, body);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.receipt.clientMessageId, body.clientMessageId);
  const id = sent.body.sessionId;
  assert.notEqual(id, draft.id);
  const repeated = await h.api('POST', route, body);
  assert.equal(repeated.body.sessionId, id);
  assert.equal(repeated.body.receipt.id, sent.body.receipt.id);
  const actual = await prompt(id);
  assert.doesNotMatch(actual, /TEAM COMMAND/);
  assert.doesNotMatch(actual, /WRONG COPY|INSTALLED APPLY/);
  assert.ok(actual.includes(text));
  const command = records().find((r) => r.env.HARNESS_SESSION_ID === id).argv;
  assert.ok(command.some((arg) => arg === path.dirname(file)));
  const transcript = (await h.api('GET', `/api/sessions/${id}/messages`)).body;
  assert.equal(transcript.find((item) => item.clientMessageId === body.clientMessageId).text, text);
  const task = (await state()).tasks.find((task) => task.externalId === 'DEMO-41');
  assert.equal((await h.api('POST', `/api/tasks/${task.id}/start`, {})).body.id, id);
  await assertSingleAssignment(id, text);
  assert.equal(records().filter((row) => row.env.HARNESS_SESSION_ID === draft.id).length, 0);
  const alternative = await open({ prompt: `Сдлеай задачу ${URL} или ${URL.replace('41', '42')}?` });
  assert.equal(alternative.status, 409);
  assert.equal((await state()).tasks.length, 1);
});

test('same installed task template is used by Home, board and typed slash without double prefixes', async (t) => {
  const { h, open, prompt } = await setup(t);
  const handoff = await h.api('POST', '/api/handoff', { input: `Сделай задачу ${URL}`, agent: 'fixture' });
  const task = (await h.api('POST', '/api/tasks', { title: 'Board fixture' })).body;
  const board = await h.api('POST', `/api/tasks/${task.id}/start`, { agent: 'fixture' });
  const slash = await open({ prompt: `/full-task ${URL}` });
  for (const [res, id] of [[handoff, handoff.body.session?.id], [board, board.body.id], [slash, slash.body.id]]) {
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const actual = await prompt(id);
    assert.equal(actual.includes('TEAM COMMAND'), res === slash);
    assert.doesNotMatch(actual, /INSTALLED APPLY|WRONG COPY/);
  }
});

test('ссылка на готовый SDD не разрешает создание документа или изменение его требований', () => {
  const config = { defaultAgent: 'dev', agents: { dev: { launcher: 'gigacode' } } };
  const prepare = text => prepareTextWorkflow({ config, opts: {}, text, cwd: process.cwd(), workspaces: [] })?.workflow;
  assert.equal(prepare('Напиши SDD по существующему коду в docs/ledger.md')?.intent, 'draft-sdd');
  assert.equal(prepare('Реализуй по SDD: docs/ledger.md')?.requiredSource, 'docs/ledger.md');
  for (const text of ['Напиши код по SDD: docs/ledger.md', 'По SDD openspec/changes/ledger-net напиши код',
    'Синхронизируй код и SDD', 'Сверь реализацию с SDD: docs/ledger.md, ничего не меняй']) {
    assert.notEqual(prepare(text)?.intent, 'draft-sdd', text);
  }
  for (const text of ['Напиши код по SDD: docs/ledger.md?', 'Объясни, как написать код по SDD',
    'По SDD проверь код, не меняй файлы', 'Не пиши код по SDD', 'Синхронизируй код и SDD',
    'По SDD docs/ledger.md не пиши код', 'Напиши пример запроса «Напиши код по SDD»',
    '> Напиши код по SDD: docs/ledger.md', 'Напиши код по описанию, без SDD']) {
    assert.notEqual(prepare(text)?.intent, 'implement-sdd', text);
  }
});

test('процедуры по готовому SDD доступны из обычного чата без выбора действия по глаголу', async t => {
  const { h, alpha, root, open, prompt, state, tool } = await setup(t);
  fs.writeFileSync(path.join(h.srv.config.agents.fixture.commandsDir, 'opsx-verify.md'), 'VERIFY LOCAL');
  fs.writeFileSync(path.join(alpha.path, 'openspec', 'changes', 'chosen', 'proposal.md'), 'existing');
  for (const [where, request] of [[alpha, 'Напиши код по SDD openspec/changes/chosen и проверь результат.'],
      [alpha, 'Нужна реализация договора из openspec/changes/chosen с проверкой всех условий.'],
      [root, 'Выполни требования для alpha из openspec/changes/chosen.']]) {
    const result = await open({ cwd: where.path, workspaceId: where.id, prompt: request + ' #hang 30000' });
    assert.equal(result.status, 200);
    const id = result.body.id;
    const actual = await prompt(id);
    assert.ok(actual.includes(request));
    assert.notEqual((await state()).sessions.find(s => s.id === id).workflow?.intent, 'draft-sdd');
    assert.match(actual, /include_procedures:true/);
    assert.match(actual, /workflow_procedure/);
    assert.doesNotMatch(actual, /INSTALLED PROPOSE|INSTALLED UPDATE/);
    const seen = await tool(id, 'inspect_context', { include_procedures: true });
    assert.equal(seen.status, 200, JSON.stringify(seen.body));
    const { catalog } = seen.body.procedures;
    if (where === root) {
      assert.ok(!catalog.some(item => item.stage === 'apply'));
    } else {
      for (const stage of ['apply', 'verify']) {
        const choices = catalog.filter(item => item.stage === stage && item.preferred);
        assert.equal(choices.length, 1, JSON.stringify(catalog));
        const { kind, name } = choices[0];
        const selected = await tool(id, 'workflow_procedure', { stage, kind, name, change: 'chosen', delivery: 'inline' });
        assert.equal(selected.status, 200, JSON.stringify(selected.body));
        assert.equal(selected.body.execution, 'unconfirmed');
        assert.equal(selected.body.change, 'chosen');
        assert.ok(selected.body.text.includes(stage === 'apply' ? 'INSTALLED APPLY' : 'VERIFY LOCAL'));
      }
    }
    await h.api('POST', '/api/sessions/' + id + '/stop', {});
  }
  assert.equal(fs.readFileSync(path.join(alpha.path, 'openspec', 'changes', 'chosen', 'proposal.md'), 'utf8'), 'existing');
});

test('сверка и синхронизация готового SDD показывают процедуры без автоматического изменения требований', async t => {
  const { alpha, open, prompt, state } = await setup(t);
  const text = 'Синхронизируй код и SDD openspec/changes/chosen и проверь результат.';
  const { body } = await open({ cwd: alpha.path, workspaceId: alpha.id, prompt: text });
  const actual = await prompt(body.id);
  assert.equal((await state()).sessions.find(s => s.id === body.id).workflow?.intent, undefined);
  assert.match(actual, /include_procedures:true/);
  assert.match(actual, /workflow_procedure/);
  assert.doesNotMatch(actual, /INSTALLED PROPOSE|INSTALLED UPDATE/);
});

test('ordinary first description and SDD implementation share the installed full-task, with exact text and one receipt', async (t) => {
  const { h, open, prompt, assertSingleAssignment } = await setup(t);
  const description = 'Исправь чтение кеша по описанию, сохрани TTL и путь D:\\sample\\cache.ts';
  const empty = (await open()).body;
  const url = `/api/sessions/${empty.id}/messages`;
  const send = { text: description, clientMessageId: 'native-description-receipt' };
  const first = await h.api('POST', url, send);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const retry = await h.api('POST', url, send);
  assert.equal(retry.body.receipt.id, first.body.receipt.id);
  const actual = await prompt(empty.id);
  const manual = (await open({ prompt: `/full-task ${description}` })).body;
  assert.doesNotMatch(actual, /TEAM COMMAND/);
  assert.match(await prompt(manual.id), /TEAM COMMAND/);
  const sdd = 'Сделай задачу по SDD в openspec/changes/chosen/proposal.md. Не меняй TTL.';
  const existing = (await open({ prompt: sdd })).body;
  const expanded = await prompt(existing.id);
  assert.ok(expanded.includes(sdd));
  assert.doesNotMatch(expanded, /TEAM COMMAND/);
  assert.doesNotMatch(expanded, /INSTALLED APPLY|INSTALLED UPDATE|INSTALLED EXPLORE/);
  const transcript = (await h.api('GET', url)).body;
  assert.equal(transcript.find((item) => item.clientMessageId === send.clientMessageId).text, description);
  await assertSingleAssignment(empty.id, description);
});

test('questions, negation, code URLs, follow-up and steer preserve ordinary delivery', async (t) => {
  const { h, open, prompt, records, state } = await setup(t);
  for (const text of [`Не выполняй ${URL}`, `Сдлеай задачу ${URL} не выполняй.`, `Посмотри ${URL}`, 'Исправь чтение кеша?', 'Что такое кэш?',
    'Сделай задачу https://code.example.invalid/repo/blob/main/a.ts']) {
    const normal = await open({ prompt: text });
    assert.equal(normal.status, 200, JSON.stringify(normal.body));
    assert.doesNotMatch(await prompt(normal.body.id), /TEAM COMMAND|INSTALLED EXPLORE/);
  }
  const first = (await open({ prompt: 'Что такое кэш?' })).body;
  await prompt(first.id);
  await h.api('POST', `/api/sessions/${first.id}/messages`, { text: 'Исправь чтение кеша.', deliveryMode: 'steer' });
  const next = await waitFor(() => {
    const rows = records().filter((r) => r.env.HARNESS_SESSION_ID === first.id);
    return rows.length >= 2 && rows[1].argv.join(' ');
  });
  assert.doesNotMatch(next, /TEAM COMMAND/);
  assert.equal((await state()).tasks.length, 0);
});

test('without full-task use ordinary execution; a configured personal board template remains untouched', async (t) => {
  const { h, open, prompt, state } = await setup(t, { installed: false });
  const started = await open({ prompt: `Сделай задачу ${URL}` });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.match(await prompt(started.body.id), /DEMO-41/);
  const description = await open({ prompt: 'Исправь кэш по описанию, сохрани TTL' });
  assert.equal(description.status, 200, JSON.stringify(description.body));
  assert.match(await prompt(description.body.id), /Исправь кэш по описанию, сохрани TTL/);
  assert.equal((await state()).tasks.length, 1);
  const docs = (await open({ prompt: 'По коду сгенерируй SDD. Код не менять.' })).body;
  assert.match(await prompt(docs.id), /только документация/);
  assert.equal(docs.workflow.command, undefined);
  assert.equal((await h.api('PUT', '/api/settings', { agents: { fixture: { taskPromptTemplate: 'PERSONAL {taskUrl}{notes}' } } })).status, 200);
  const personal = await open({ prompt: `Сделай задачу ${URL.replace('41', '42')}` });
  assert.match(await prompt(personal.body.id), /PERSONAL /);
});

test('natural code-only SDD uses the installed procedure, configured storage and restricted writes', async (t) => {
  const { h, a, alpha, open, tool, prompt, storage, cli } = await setup(t, { external: true });
  const original = 'По существующему коду сгенерируй SDD. Проект alpha. Не меняй код.';
  const draft = await open({ prompt: original });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  const doc = await prompt(draft.body.id);
  assert.ok(doc.includes('INSTALLED PROPOSE\nUser request: ' + original));
  assert.doesNotMatch(doc, /\{\{args\}\}/);
  assert.equal(draft.body.workflow.documentAction, 'create');
  assert.doesNotMatch(doc, /full-task\.local\.md|LEGACY_PROFILE_MUST_NOT_BE_USED/);
  assert.ok(doc.includes(storage) && doc.includes(original));
  assert.doesNotMatch(doc, /TEAM COMMAND|INSTALLED APPLY|INSTALLED UPDATE/);
  assert.equal((await tool(draft.body.id, 'worker_start', { spec: 'forbidden' })).status, 403);
  assert.equal((await tool(draft.body.id, 'task_port', { task_id: 'T-1', target: 'develop' })).status, 403);
  const scope = await tool(draft.body.id, 'sdd_scope', { changeId: 'cache-description' });
  assert.equal(scope.status, 200, JSON.stringify(scope.body));
  assert.equal(scope.body.root, storage);
  assert.ok(fs.existsSync(path.join(scope.body.changeDir, '.openspec.yaml')));
  assert.ok(fs.readFileSync(cli.calls, 'utf8').includes('"new","change","cache-description"'));
  assert.equal(scope.body.artifacts.find((item) => item.id === 'proposal').template, '# Fixture proposal');
  assert.equal((await tool(draft.body.id, 'write_sdd_document', { workspaceId: alpha.id, path: 'src/illegal.js', content: 'code' })).status, 403);
  const filename = path.join(scope.body.changeDir, 'proposal.md');
  const save = { path: filename, content: '# SDD' };
  assert.equal((await tool(draft.body.id, 'write_sdd_document', save)).status, 200);
  assert.equal((await tool(draft.body.id, 'write_sdd_document', save)).body.duplicate, true);
  assert.equal((await tool(draft.body.id, 'write_sdd_document', { ...save, path: path.join(a, 'escape.md') })).status, 403);
  assert.equal(fs.readFileSync(filename, 'utf8'), '# SDD');
  let progress;
  for (const file of ['specs/cache/spec.md', 'design.md', 'tasks.md']) {
    const saved = await tool(draft.body.id, 'write_sdd_document', { path: path.join(scope.body.changeDir, file), content: '# ' + file });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    progress = saved.body.progress;
  }
  assert.equal(progress.complete, true);
  assert.equal((await tool(draft.body.id, 'sdd_finish', {})).body.phase, 'review');
  assert.equal((await h.api('POST', `/api/sessions/${draft.body.id}/messages`, { text: '/full-task unrelated' })).status, 409);
});

test('a project authoring skill supplies the actual GigaCode request before a configured fallback command', async t => {
  const { h, a, open, prompt } = await setup(t);
  const folder = path.join(a, '.agents', 'skills', 'openspec-propose');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'SKILL.md');
  fs.writeFileSync(file, 'Use the project glossary when defining acceptance criteria.');
  const original = 'Сгенерируй SDD для каталога платежей.';
  const draft = await open({ cwd: a, prompt: original });
  assert.equal(draft.status, 200);
  const text = await prompt(draft.body.id);
  assert.match(text, /"skill":"openspec-propose"/);
  assert.match(text, /project glossary/);
  assert.ok(text.includes(original));
  assert.doesNotMatch(text, /INSTALLED PROPOSE|INSTALLED APPLY/);
  const log = (await h.api('GET', '/api/sessions/' + draft.body.id + '/messages')).body;
  assert.ok(log.some(m => m.command?.method === 'skill-context' && m.command.file === file));
});

test('persisted draft-sdd without documentAction retains its original storage write contract', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const storage = path.join(dir, 'storage');
  fs.mkdirSync(storage);
  const legacy = { cwd: dir, workflow: { intent: 'draft-sdd', sddStage: 'explore', storage } };
  const file = path.join(storage, 'Описание кэша.md');
  assert.equal(writeSddDocument(legacy, file, '# Legacy').path, 'Описание кэша.md');
  assert.equal(writeSddDocument(legacy, file, '# Legacy').duplicate, true);
  assert.throws(() => writeSddDocument(legacy, path.join(dir, 'escape.md'), '# Escape'), { status: 403 });
  assert.throws(() => writeSddDocument(legacy, 'src/cache.js', 'code'), { status: 400 });
});

test('explicit existing change keeps its exact address and uses update, not apply', async (t) => {
  const { h, a, alpha, open, tool, prompt, records, state } = await setup(t);
  const original = 'Обнови SDD для change chosen. #hang 3000';
  const existing = path.join(a, 'openspec', 'changes', 'chosen', 'proposal.md');
  fs.writeFileSync(existing, '# Original');
  const draft = await open({ prompt: original });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  const sent = await prompt(draft.body.id);
  assert.match(sent, /INSTALLED UPDATE/);
  assert.match(sent, /change ID: chosen/);
  assert.ok(sent.includes(original));
  assert.doesNotMatch(sent, /INSTALLED APPLY|WRONG UPDATE COPY|TEAM COMMAND/);
  const scope = await tool(draft.body.id, 'sdd_scope', {});
  assert.equal(scope.body.changeDir, path.dirname(existing));
  const patch = { workspaceId: alpha.id, path: 'openspec/changes/chosen/proposal.md', previous: '# Original', content: '# Updated' };
  assert.equal((await tool(draft.body.id, 'write_sdd_document', { ...patch, previous: '# Stale' })).status, 409);
  assert.equal((await tool(draft.body.id, 'write_sdd_document', patch)).body.updated, true);
  const finish = await tool(draft.body.id, 'sdd_finish', {});
  assert.equal(finish.body.phase, 'review');
  assert.equal(fs.readFileSync(existing, 'utf8'), '# Updated');
  assert.match(gitIn(a, 'status', '--porcelain'), /openspec/);
  const reviewer = await waitFor(async () => (await state()).sessions.find((s) => s.sddParticipant?.attempt === finish.body.attempt));
  const attempt = reviewer.sddParticipant.attempt;
  assert.equal((await tool(reviewer.id, 'sdd_read', { attempt, path: 'proposal.md' })).status, 200);
  assert.equal((await tool(reviewer.id, 'sdd_report', { attempt, summary: 'Proposal under review', verdict: 'APPROVED', findings: [] })).status, 200);
  const continuation = await h.api('POST', `/api/sessions/${draft.body.id}/messages`, {
    text: 'Продолжи подготовку SDD для change chosen', clientMessageId: 'sdd-existing-continuation',
  });
  assert.equal(continuation.status, 200, JSON.stringify(continuation.body));
  await waitFor(() => records().find((row) => row.env.HARNESS_SESSION_ID === draft.body.id && row.argv.some((arg) => arg.includes('INSTALLED CONTINUE'))));
  assert.equal((await state()).sessions.find((s) => s.id === draft.body.id).workflow.sddStage, 'continue');
});

test('propose creates a new set of documents; continue preserves existing artifacts in the selected change', async (t) => {
  const { open, prompt, a, alpha, tool } = await setup(t);
  const proposal = await open({ prompt: 'Подготовь предложение OpenSpec для новой идеи' });
  assert.equal(proposal.status, 200);
  assert.match(await prompt(proposal.body.id), /INSTALLED PROPOSE/);
  const change = 'openspec/changes/chosen';
  fs.writeFileSync(path.join(a, change, 'proposal.md'), '# Accepted');
  const next = await open({ prompt: 'Создай следующий артефакт для change chosen' });
  assert.equal(next.status, 200);
  const message = await prompt(next.body.id);
  assert.match(message, /INSTALLED CONTINUE/);
  assert.match(message, /OpenSpec change ID: chosen/);
  assert.doesNotMatch(message, /INSTALLED APPLY|TEAM COMMAND/);
  const scope = await tool(next.body.id, 'sdd_scope', {});
  assert.equal(scope.body.progress.nextArtifactId, 'specs');
  const write = (file, content) => tool(next.body.id, 'write_sdd_document', { workspaceId: alpha.id, path: file, content });
  assert.equal((await write(change + '/proposal.md', '# Next')).status, 403);
  assert.equal((await write('openspec/changes/other/design.md', '# Next')).status, 403);
  assert.equal((await write(change + '/design.md', '# Next')).status, 403);
  assert.equal((await write(change + '/specs/cache/spec.md', '# Next')).status, 200);
  assert.equal((await tool(next.body.id, 'sdd_finish', {})).body.phase, 'review');
  assert.equal(fs.readFileSync(path.join(a, change, 'proposal.md'), 'utf8'), '# Accepted');

  const remaining = await open({ prompt: 'Продолжи подготовку SDD для change chosen' });
  assert.equal(remaining.status, 200, JSON.stringify(remaining.body));
  const resumed = await tool(remaining.body.id, 'sdd_scope', {});
  assert.equal(resumed.body.progress.nextArtifactId, 'design');
  const design = await tool(remaining.body.id, 'write_sdd_document', { workspaceId: alpha.id, path: change + '/design.md', content: '# Design' });
  assert.equal(design.body.progress.nextArtifactId, 'tasks');
  const tasks = await tool(remaining.body.id, 'write_sdd_document', { workspaceId: alpha.id, path: change + '/tasks.md', content: '# Tasks' });
  assert.equal(tasks.body.progress.complete, true);
  assert.equal((await tool(remaining.body.id, 'sdd_finish', {})).body.phase, 'review');
  assert.equal(fs.readFileSync(path.join(a, change, 'proposal.md'), 'utf8'), '# Accepted');
});

test('Home preview and submit use the same text workflow, and ambiguous input stays with one coordinator', async (t) => {
  const { h, open, prompt, records, state } = await setup(t);
  const input = 'Исправь чтение кеша по описанию, сохрани TTL.';
  const preview = await h.api('POST', '/api/handoff', { input, agent: 'fixture', dryRun: true });
  assert.equal(preview.body.prompt, input);
  const started = await h.api('POST', '/api/handoff', { input, agent: 'fixture' });
  assert.equal(started.status, 200);
  assert.doesNotMatch(await prompt(started.body.session.id), /TEAM COMMAND/);
  const ambiguous = await open({ prompt: 'Чтение кеша ведёт себя странно, нужны результаты по соседним сервисам.' });
  assert.equal(ambiguous.status, 200);
  const sent = await prompt(ambiguous.body.id);
  assert.doesNotMatch(sent, /изучи установленный порядок \/full-task/);
  assert.doesNotMatch(sent, /TEAM COMMAND|INSTALLED APPLY|INSTALLED UPDATE/);
  assert.equal((await state()).sessions.filter((s) => s.parentId === ambiguous.body.id).length, 0);
  assert.equal(records().filter((r) => r.env.HARNESS_SESSION_ID === ambiguous.body.id).length, 1);
});
