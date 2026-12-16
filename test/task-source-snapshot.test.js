import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { getExternal, importChildren, importIssue, readIssueSnapshot } from '../server/integrations/tasks.js';
import { createTasks } from '../server/tasks.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/onework.sbertrack_getIssue.json', import.meta.url), 'utf8'));
const config = { integrations: { tasks: { enabled: true, server: 'onework', format: 'onework-markdown',
  urlTemplate: 'https://tracker.example/swtr/units/all/unit/{key}', tools: { get: 'sbertrack_getIssue', links: 'sbertrack_listLinks' } } } };

test('карточка показывает только явно указанные вложения, без запроса содержимого файлов', async () => {
  const taskStore = createTasks({ store: { db: { tasks: [], seq: { task: 0 } }, save() {} }, bus: { send() {} } });
  const issue = structuredClone(fixture);
  const download = 'https://tracker.example/files/17';
  issue.content[0].text = issue.content[0].text.replace('### Attributes',
    'Справка [политика](https://wiki.example/rules.pdf).\nВложение: [Схема API.pdf](' + download + ')\n\n### Attributes') +
    '\n\n**Прикреплённые файлы** (`files`, text)\n  ' + download +
    '\n  https://tracker.example/files/test%20data.csv\n  Отчёт проверки.xlsx\n  —' +
    '\n  [Плохая](javascript:alert)\n  https://tracker.example/log.txt?token=hidden-value\n  ..\\outside.txt';
  let answer = issue;
  const calls = [];
  const mcp = { callReadTool: async (_, name) => {
    calls.push(name);
    return name === 'sbertrack_getIssue' ? answer : { content: [{ type: 'text', text: '' }] };
  } };
  const task = await importIssue({ config, mcp, tasks: taskStore, ref: 'PROJ-14904' });
  const files = [{ name: 'Схема API.pdf', url: download },
    { name: 'test data.csv', url: 'https://tracker.example/files/test%20data.csv' }, { name: 'Отчёт проверки.xlsx' }];
  assert.deepEqual(task.attachments, files);
  const read = () => getExternal({ config, mcp, tasks: taskStore, task });
  const card = await read();
  assert.deepEqual(card.attachments, files);
  assert.ok(card.externalLinks.some(link => link.url === 'https://wiki.example/rules.pdf'));
  assert.equal(card.documentSources.length, 0);
  assert.deepEqual(calls, ['sbertrack_getIssue', 'sbertrack_getIssue', 'sbertrack_listLinks']);
  taskStore.update(task.id, { attachments: [{ name: 'fake' }] }, 'user');
  assert.deepEqual(taskStore.get(task.id).attachments, files);
  answer = fixture;
  assert.deepEqual((await read()).attachments, []);
  assert.deepEqual(taskStore.get(task.id).attachments, []);
});

test('отдельный раздел вложений читается и после атрибутов, примеры кода и посторонние ссылки пропускаются', async () => {
  const issue = structuredClone(fixture);
  issue.content[0].text = issue.content[0].text.replace('### Attributes',
    '```md\nВложение: [пример](https://tracker.example/demo)\n```\n\n### Attributes') +
    '\n\n### Attachments\n- [Схема.pdf](https://tracker.example/files/17)\n- trace.txt\n\n### Links\nhttps://wiki.example/regular';
  const mcp = { callReadTool: async (_, name) => name === 'sbertrack_getIssue' ? issue : { content: [{ type: 'text', text: '' }] } };
  const card = await readIssueSnapshot({ config, mcp, ref: 'PROJ-14904' });
  assert.deepEqual(card.attachments, [{ name: 'Схема.pdf', url: 'https://tracker.example/files/17' }, { name: 'trace.txt' }]);
});

test('перепривязка карточки во время чтения не переносит файлы старой задачи', async () => {
  const taskStore = createTasks({ store: { db: { tasks: [], seq: { task: 0 } }, save() {} }, bus: { send() {} } });
  const issue = structuredClone(fixture);
  issue.content[0].text += '\n\n**Attachments**\n  sample.csv';
  const mcp = { callReadTool: async (_, name) => name === 'sbertrack_getIssue' ? issue : { content: [{ type: 'text', text: '' }] } };
  const task = await importIssue({ config, mcp, tasks: taskStore, ref: 'PROJ-14904' });
  assert.deepEqual(task.attachments, [{ name: 'sample.csv' }]);
  await getExternal({ config, mcp, tasks: taskStore, task });
  assert.ok(task.externalLinks.length && task.sourceSnapshot);
  const pending = getExternal({ config, mcp, tasks: taskStore, task });
  taskStore.update(task.id, { externalId: 'PROJ-14905' });
  await assert.rejects(pending, { status: 409 });
  assert.ok(!taskStore.get(task.id).attachments?.length);
  assert.ok(!task.externalLinks?.length && !task.documentSources?.length);
  assert.ok(!task.sourceSnapshot && !task.externalFields && !task.externalUrl);
  assert.equal(task.externalId, 'PROJ-14905');
});

test('снимок OneWork читает реальную форму и отличает обязательные СА и SDD от ссылок', async () => {
  const calls = [];
  const issue = structuredClone(fixture);
  issue.content[0].text = issue.content[0].text.replace('### Attributes', 'Дополнение: [SDD](https://wiki.example/sdd).\n\n### Attributes') +
    '\n\n**Материалы СА** (`specification`, text)\n  Утверждено;https://wiki.example/sa' +
    '\n\n**Справочные ссылки** (`docs`, text)\n  https://wiki.example/background' +
    '\n\n**Внешние ссылки** (`misc`, text)\n  https://wiki.example/undecided';
  issue.content[0].text = issue.content[0].text.replace('Дополнение:', 'Замечания [тут](https://wiki.example/context).\n\nДополнение:');
  const mcp = { callReadTool: async (_, name, args) => {
    calls.push({ name, args });
    return name === 'sbertrack_getIssue' ? issue : { content: [{ type: 'text', text: 'PROJ-14904 **relates** -> PROJ-20000' }] };
  } };
  const snapshot = await readIssueSnapshot({ config, mcp, ref: 'https://tracker.example/swtr/units/all/unit/PROJ-14904' });
  assert.equal(snapshot.key, 'PROJ-14904');
  assert.equal(snapshot.fields.Status, 'development');
  assert.equal(snapshot.attributes.Component, 'process-service');
  assert.match(snapshot.description, /кешировать справочник/);
  assert.deepEqual(snapshot.links.map(({ to }) => to), ['PROJ-20000']);
  assert.deepEqual(snapshot.documentSources.map(({ kind, path, status }) => [kind, path, status]), [
    ['sa', 'https://wiki.example/sa', 'discovered'],
    ['sdd', 'https://wiki.example/sdd', 'discovered'],
  ]);
  assert.equal(snapshot.referenceLinks.find(({ url }) => url === 'https://wiki.example/spec-14904')?.status, 'potential');
  assert.equal(snapshot.referenceLinks.find(({ url }) => url === 'https://wiki.example/undecided')?.status, 'unknown');
  assert.equal(snapshot.referenceLinks.find(({ url }) => url === 'https://wiki.example/context')?.status, 'potential');
  assert.equal(snapshot.referenceLinks.find(({ url }) => url === 'https://wiki.example/background')?.status, 'reference');
  assert.deepEqual(calls.map(({ name }) => name), ['sbertrack_getIssue', 'sbertrack_listLinks']);
  issue.content[0].text = issue.content[0].text.replace('development', 'qa').replace('/sdd)', '/renewed-sdd)');
  const fresh = await readIssueSnapshot({ config, mcp, ref: snapshot.key });
  assert.equal(fresh.fields.Status, 'qa');
  assert.ok(fresh.documentSources.some(({ path }) => path.endsWith('/renewed-sdd')));
});

test('OneWork, штатное чтение одной ссылки, задача только с СА и блокировка неразрешённого противоречия', async (t) => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'service'));
  const sa = 'https://wiki.example/team/573';
  const optional = 'https://wiki.example/reference/auth';
  const untouched = 'https://wiki.example/team/other';
  const excluded = 'https://wiki.example/team/unrelated';
  const issueURL = 'https://tracker.example/swtr/units/all/unit/PROJ-14904';
  const issue = structuredClone(fixture);
  issue.content[0].text = issue.content[0].text.replace('https://wiki.example/spec-14904', sa)
    .replace('### Attributes', `Контекст: [ещё одна ссылка](${untouched}).\n\n### Attributes`) +
    `\n\n**Справочные ссылки** (\u0060docs\u0060, text)\n  ${optional}` +
    `\n\n**Ссылки вне области** (\u0060unrelated\u0060, text)\n  ${excluded}`;
  const put = (file, value) => fs.writeFileSync(path.join(temp, file), JSON.stringify(value));
  put('onework.sbertrack_getIssue.PROJ-14904.json', issue);
  put('onework.sbertrack_listLinks.json', { content: [{ type: 'text', text: '' }] });
  put('docs.read_document.json', { address: sa, status: 'read', contentType: 'text/markdown', body: '## Критерии приёмки\n1. TTL кэша должен быть 30 секунд' });
  put('reference.read_document.json', { address: optional, status: 'read', body: '# Access Denied\nThis page requires a project account.' });
  const shim = path.join(temp, 'giga.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'aa'.repeat(32) + '"\n');
  fs.chmodSync(shim, 0o755);
  const log = path.join(temp, 'calls.ndjson');
  const mcpServers = Object.fromEntries(['onework', 'docs', 'reference'].map((name) => [name, { transport: 'stdio', command: process.execPath,
    args: [path.resolve('scripts/mock-mcp.js'), '--fixtures', temp, '--server', name], env: { MOCK_MCP_LOG: log } }]));
  const h = await startTestServer({ workspaces: { root: temp, repos: ['service'] }, defaultAgent: 'fixture', mcpServers,
    integrations: { ...config.integrations, documentReaders: [
      { enabled: true, server: 'docs', urlPrefix: 'https://wiki.example/team' },
      { enabled: true, server: 'reference', urlPrefix: 'https://wiki.example/reference' },
    ] }, agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: path.resolve('scripts/mock-agent.js'), approvalMode: 'default',
      settings: { agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } } } } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = () => h.api('GET', '/api/state').then((r) => r.body);
  const workspaceId = (await state()).workspaces.find((item) => item.path === repo).id;
  const started = await h.api('POST', '/api/handoff', { input: 'Сделай задачу ' + issueURL, workspaceId, agent: 'fixture' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const id = started.body.session.id;
  const tool = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const info = () => h.api('GET', `/api/sessions/${id}/workflow`).then((out) => out.body);
  const idle = (sid) => waitFor(async () => {
    const item = (await state()).sessions.find((s) => s.id === sid);
    return item?.nativeWorkflow?.revision && item.turnCount && item.status !== 'running' && !item.turnClosing;
  }, { what: 'initial provider turn to release its read scope' });
  await idle(id);
  assert.equal((await info()).sources.find(({ path }) => path === sa).classification, 'potential');
  assert.equal((await tool('workflow_read_source', { kind: 'document', address: 'https://wiki.example/team/outside' })).status, 403);
  assert.equal((await info()).sources.find(({ path }) => path === excluded).classification, 'not-applicable');
  assert.equal((await tool('workflow_read_source', { kind: 'document', address: excluded })).status, 403);
  const loaded = await tool('workflow_read_source', { kind: 'document', address: sa });
  assert.equal(loaded.status, 200, JSON.stringify(loaded.body));
  assert.equal(loaded.body.status, 'read');
  assert.equal(loaded.body.address, sa);
  const missing = await tool('workflow_read_source', { kind: 'document', address: optional });
  assert.equal(missing.body.status, 'unavailable', JSON.stringify(missing.body));
  const args = { sources: [{ kind: 'sa', path: sa }, { kind: 'sdd', path: optional }], criteria: ['Сохранить поведение кэша'] };
  const prepared = await tool('workflow_prepare', args);
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.ok(prepared.body.requirements.some(({ text }) => text === 'TTL кэша должен быть 30 секунд'));
  assert.equal(prepared.body.needsChange, undefined);
  assert.equal(prepared.body.auditRequired, undefined);
  const details = await info();
  assert.equal(details.sources.find(({ path }) => path === sa).classification, 'required');
  assert.equal(details.sources.find(({ path }) => path === sa).observedAt, loaded.body.readAt);
  assert.match(details.sources.find(({ path }) => path === sa).digest, /^[a-f0-9]{64}$/);
  assert.equal(details.sources.find(({ path }) => path === optional).status, 'unavailable');
  assert.equal(details.sources.find(({ path }) => path === optional).required, false);

  const sent = await h.api('POST', `/api/sessions/${id}/messages`, { text: 'Уточни расхождение: в постановке TTL 60 секунд, а в СА 30.' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  await waitFor(async () => (await info()).revision > details.revision);
  const stale = await tool('workflow_prepare', args);
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.match(stale.body.error, /свежий успешный|другому адресу, задаче или ревизии/);
  const conflict = await tool('workflow_prepare', { ...args, conflict: 'В постановке TTL 60 секунд, а в СА 30' });
  assert.equal(conflict.status, 200, JSON.stringify(conflict.body));
  assert.equal((await tool('workflow_prepare', args)).status, 409);

  const analysis = await h.api('POST', '/api/handoff', { input: 'Исследуй задачу ' + issueURL, workspaceId, agent: 'fixture' });
  assert.equal(analysis.status, 200, JSON.stringify(analysis.body));
  const analyst = analysis.body.session;
  assert.equal(analyst.workflow.documentAction, 'analyse');
  assert.equal(analyst.taskId, null);
  const analyze = (name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': analyst.id });
  await idle(analyst.id);
  const analysisRead = await analyze('workflow_read_source', { kind: 'document', address: sa });
  assert.equal(analysisRead.body.status, 'read', JSON.stringify(analysisRead.body));
  assert.equal((await analyze('write_sdd_document', { path: 'docs/analysis.md', content: '# Findings' })).status, 403);
  const analystSources = (await h.api('GET', `/api/sessions/${analyst.id}/workflow`)).body.sources;
  assert.equal(analystSources.find((item) => item.path === sa).status, 'read', JSON.stringify(analystSources));
  const reads = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter(({ tool }) => tool === 'read_document');
  assert.deepEqual(reads.map(({ args }) => args.url), [sa, optional, sa]);
  assert.equal(gitIn(repo, 'status', '--porcelain'), '');
});

test('OneWork с заголовком второго уровня и двоеточием обновляет только эту карточку', async () => {
  const tasks = createTasks({ store: { db: { tasks: [], seq: { task: 0 } }, save() {} }, bus: { send() {} } });
  const issue = JSON.parse(fs.readFileSync(new URL('./fixtures/onework.getIssue.heading2.json', import.meta.url), 'utf8'));
  const mcp = { callReadTool: async (_, name) => name === 'sbertrack_getIssue' ? issue : { content: [{ type: 'text', text: '' }] } };
  const task = tasks.create({ title: 'Импорт', source: 'onework', externalId: 'PROJ-123' });
  const read = () => getExternal({ config, mcp, tasks, task });
  const snapshot = await read();
  assert.equal(snapshot.key, 'PROJ-123');
  assert.equal(tasks.get(task.id).title, 'Summary');
  assert.equal(tasks.get(task.id).description, 'Описание задачи.');
  assert.equal(snapshot.fields.Status, 'qa');
  assert.equal(snapshot.externalLinks[0].url, 'https://wiki.example/demo');
  const before = structuredClone(tasks.get(task.id));
  for (const header of ['## PROJ-1234: Другая задача', '# PROJ-7 — Другая задача', '## Нет ключа', '## PROJ-123: ']) {
    issue.content[0].text = header + '\n- **Status**: other\n\n## PROJ-123: Подзаголовок в описании';
    await assert.rejects(read(), { status: 502 });
    assert.deepEqual(tasks.get(task.id), before);
  }
});

test('чужая карточка в ответе MCP не подтверждает источник задачи', async () => {
  const mcp = { callReadTool: async () => fixture };
  await assert.rejects(readIssueSnapshot({ config, mcp, ref: 'PROJ-90001' }), { status: 502 });
});

test('черновик SDD получает read-only снимок OneWork на трёх HTTP-входах', async (t) => {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  const repo = makeRepo(path.join(projects, 'service'));
  const fixtures = new URL('./fixtures', import.meta.url);
  const log = path.join(temp, 'calls.ndjson');
  const h = await startTestServer({
    ...config, workspaces: { root: projects, repos: [repo] },
    mcpServers: { onework: { transport: 'stdio', command: process.execPath,
      args: [path.resolve('scripts/mock-mcp.js'), '--fixtures', decodeURIComponent(fixtures.pathname).replace(/^\/(?=[A-Za-z]:)/, ''), '--server', 'onework'],
      env: { MOCK_MCP_LOG: log } } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const url = 'https://tracker.example/swtr/units/all/unit/PROJ-14904';
  const prompt = 'Сгенерируй SDD по задаче ' + url;
  const api = (route, body) => h.api('POST', '/api' + route, body);
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const found = () => calls().filter((call) => call.tool === 'sbertrack_getIssue').length;
  const preview = await api('/handoff', { input: prompt, dryRun: true });
  assert.equal(preview.status, 200);
  assert.equal(found(), 0);

  const first = await api('/handoff', { input: prompt });
  const second = await api('/sessions', { kind: 'chat', cwd: projects, prompt });
  const empty = await api('/sessions', { kind: 'chat', cwd: projects });
  const ws = (await h.api('GET', '/api/state')).body.workspaces.find((item) => item.isGit);
  const route = '/sessions/' + empty.body.id + '/messages';
  const body = { text: prompt, clientMessageId: 'draft-source-intake', force: true, cut: true, workspaceIds: [ws.id] };
  const last = await api(route, body);
  assert.ok([first, second, empty, last].every((response) => response.status === 200), JSON.stringify([first, second, empty, last].map((r) => r.status)));
  const state = (await h.api('GET', '/api/state')).body;
  for (const id of [first.body.session.id, second.body.id, empty.body.id]) {
    const session = state.sessions.find((item) => item.id === id);
    assert.equal(session.workflow.intent, 'draft-sdd');
    assert.equal(session.workflow.taskSnapshot.key, 'PROJ-14904');
    assert.equal(session.workflow.taskSnapshot.fields.Status, 'development');
    assert.equal(session.workflow.taskSnapshot.status, 'read');
    assert.equal(session.routingId ?? null, null);
  }
  assert.equal(found(), 3);
  assert.ok(calls().every((call) => ['sbertrack_getIssue', 'sbertrack_listLinks', 'sbertrack_findIssues'].includes(call.tool)));
  const unauthorized = await api('/sessions', { kind: 'chat', cwd: projects, prompt: prompt.replace('tracker.example', 'foreign.example') });
  assert.equal(unauthorized.status, 200);
  assert.equal(unauthorized.body.workflow?.taskSnapshot, undefined);
  assert.equal(found(), 3);
});

const trackerText = (text) => ({ content: [{ type: 'text', text }] });
const demoIssue = (key, description = 'Описание', title = 'Задача') =>
  trackerText('# ' + key + ' — ' + title + '\n- **Status**: development\n\n' + description);
const demoTasks = () => createTasks({ store: { db: { tasks: [], seq: { task: 0 } }, save() {} }, bus: { send() {} } });

test('D1: явные строки СА и SDD определяют только безопасные адреса', async () => {
  const issue = demoIssue('DEMO-11', [
    'SDD: https://wiki.example.invalid/design',
    'СА: https://wiki.example.invalid/analysis',
    'SDD: https://wiki.example.invalid/private?token=hidden-value',
    'Справка: https://wiki.example.invalid/reference',
    'Дополнение: https://wiki.example.invalid/optional',
  ].join('\n'));
  const mcp = { callReadTool: async (_, name) => name === 'sbertrack_getIssue' ? issue : trackerText('') };
  const snapshot = await readIssueSnapshot({ config, mcp, ref: 'DEMO-11' });
  assert.deepEqual(snapshot.documentSources.map(({ kind, path }) => [kind, path]), [
    ['sa', 'https://wiki.example.invalid/analysis'], ['sdd', 'https://wiki.example.invalid/design'],
  ]);
  assert.deepEqual(snapshot.referenceLinks.map(({ url }) => url), [
    'https://wiki.example.invalid/reference', 'https://wiki.example.invalid/optional',
  ]);
});

test('D2: связи сохраняют полноту чтения, повтор и независимость типов', async () => {
  const tasks = demoTasks();
  const task = tasks.create({ title: 'Локальная копия', source: 'onework', externalId: 'DEMO-11' });
  const calls = [];
  let links = [new Error('timeout'), new Error('timeout')];
  const mcp = { callReadTool: async (_, name, { key }) => {
    calls.push([name, key]);
    if (name === 'sbertrack_getIssue') return demoIssue(key, 'SDD: https://wiki.example.invalid/' + key);
    const answer = links.shift();
    if (answer instanceof Error) throw answer;
    assert.notEqual(answer, undefined, 'неожиданный повтор');
    return trackerText(answer);
  } };
  const read = () => getExternal({ config, mcp, tasks, task });
  assert.equal((await read()).linksStatus, 'unavailable');
  assert.equal(task.sourceSnapshot.linksStatus, 'unavailable');
  assert.deepEqual(task.sourceSnapshot.related, []);
  assert.equal(calls.filter(([name]) => name === 'sbertrack_listLinks').length, 2);
  const incompleteDigest = task.sourceSnapshot.digest;
  links = [new Error('timeout'), ''];
  const empty = await read();
  assert.equal(empty.linksStatus, 'read');
  assert.notEqual(empty.digest, incompleteDigest);
  assert.deepEqual(empty.links, []);
  links = ['1. DEMO-11 **decomposition** -> DEMO-12\n2. DEMO-12 **SDD** -> DEMO-11\n3. DEMO-12 **СА** -> DEMO-11'];
  const both = await read();
  assert.deepEqual(both.links, [{ from: 'DEMO-11', to: 'DEMO-12', type: 'decomposition' }]);
  assert.deepEqual(both.related.map(({ kind }) => kind).sort(), ['sa', 'sdd']);
  assert.equal(calls.filter(([name, key]) => name === 'sbertrack_getIssue' && key === 'DEMO-12').length, 1);
  links = [new Error('timeout'), new Error('timeout')];
  assert.deepEqual((await read()).related.map(({ status }) => status), ['unavailable', 'unavailable']);
  assert.equal(task.sourceSnapshot.related.length, 2);
  const disabled = structuredClone(config);
  disabled.integrations.tasks.tools.links = false;
  assert.equal((await getExternal({ config: disabled, mcp, tasks, task })).linksStatus, 'disabled');
  assert.deepEqual(task.sourceSnapshot.related, []);
});

test('D4: чужой заголовок не меняет карточку и попадает в ошибки дочернего импорта', async () => {
  const tasks = demoTasks();
  const parent = tasks.create({ title: 'Исходная', source: 'onework', externalId: 'DEMO-11' });
  const before = structuredClone(parent);
  const mcp = { callReadTool: async (_, name) => name === 'sbertrack_getIssue'
    ? demoIssue('DEMO-99', 'Чужое описание')
    : trackerText('1. DEMO-11 **decomposition** -> DEMO-12') };
  for (const ref of ['DEMO-11', 'DEMO-12']) {
    await assert.rejects(importIssue({ config, mcp, tasks, ref }), { status: 502 });
  }
  const result = await importChildren({ config, mcp, tasks, task: parent });
  assert.deepEqual([result.imported, result.updated, result.failed.map(({ key }) => key)], [0, 0, ['DEMO-12']]);
  assert.deepEqual(tasks.all(), [before]);
});

test('D3: первый prompt после sync и доработка получают свежую карточку', async (t) => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'service'));
  const mcpLog = path.join(temp, 'mcp.ndjson');
  const agentLog = path.join(temp, 'agent.ndjson');
  const readLog = (file) => fs.existsSync(file)
    ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const issueReads = () => readLog(mcpLog).filter(({ tool }) => tool === 'sbertrack_getIssue');
  const put = (tool, answer) => fs.writeFileSync(path.join(temp, 'onework.' + tool + '.json'), JSON.stringify(answer));
  const address = (version) => 'https://wiki.example.invalid/design-' + version;
  const setIssue = (version) => put('sbertrack_getIssue.DEMO-11', demoIssue('DEMO-11', 'SDD: ' + address(version)));
  put('sbertrack_findIssues', trackerText('Found 1 issues (page 0, has_next: False)\n\n1. **DEMO-11** — Задача [development | low] @me'));
  put('sbertrack_listLinks', trackerText(''));
  setIssue('old');
  const h = await startTestServer({
    workspaces: { root: temp, repos: ['service'] },
    integrations: { tasks: { ...config.integrations.tasks, space: 'DEMO', refreshSec: 0,
      tools: { ...config.integrations.tasks.tools, find: 'sbertrack_findIssues' } } },
    mcpServers: { onework: { transport: 'stdio', command: process.execPath,
      args: [path.resolve('scripts/mock-mcp.js'), '--fixtures', temp, '--server', 'onework'], env: { MOCK_MCP_LOG: mcpLog } } },
    agents: { mock: { env: { MOCK_AGENT_ARGV_FILE: agentLog } } },
  });
  t.after(async () => { await h.close(); rmrf(temp); });
  const api = async (method, url, body) => {
    const response = await h.api(method, url, body);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const state = () => api('GET', '/api/state');
  const task = await api('POST', '/api/tasks/import', { ref: 'DEMO-11' });
  assert.ok(task.description.includes(address('old')));
  const workspaceId = (await state()).workspaces.find(item => item.path === repo).id;
  setIssue('fresh');
  await api('POST', '/api/tasks/sync', {});
  assert.equal(issueReads().length, 1, 'sync читает только список');
  const prompts = () => readLog(agentLog).map(({ argv }) => argv[argv.indexOf('-p') + 1]);
  const first = await api('POST', '/api/tasks/' + task.id + '/start', { workspaceId, agent: 'mock' });
  const prompt = await waitFor(() => prompts()[0]);
  assert.ok(prompt.includes(address('fresh')), prompt);
  assert.ok(!prompt.includes(address('old')));
  assert.equal(issueReads().length, 2);
  const startedCard = (await state()).tasks.find(({ id }) => id === task.id);
  assert.deepEqual(startedCard.documentSources.map(({ path }) => path), [address('fresh')]);
  await waitFor(async () => (await state()).sessions.find(({ id }) => id === first.id)?.status === 'idle');
  setIssue('rework');
  const reworked = await api('POST', '/api/tasks/' + task.id + '/rework', { notes: 'Уточни критерий', agent: 'mock' });
  assert.equal(reworked.id, first.id);
  const next = await waitFor(() => prompts()[1]);
  assert.ok(next.includes(address('rework')), next);
  assert.ok(!next.includes(address('fresh')));
  assert.equal(issueReads().length, 3);
  const reworkedCard = (await state()).tasks.find(({ id }) => id === task.id);
  assert.notEqual(reworkedCard.sourceSnapshot.digest, startedCard.sourceSnapshot.digest);
  assert.deepEqual(reworkedCard.documentSources.map(({ path }) => path), [address('rework')]);

  put('sbertrack_getIssue.DEMO-11', demoIssue('DEMO-99'));
  const refused = await h.api('POST', '/api/tasks/' + task.id + '/rework', { notes: 'Без подтверждения' });
  assert.equal(refused.status, 502, JSON.stringify(refused.body));
  assert.equal(prompts().length, 2);

  put('sbertrack_getIssue.DEMO-12', demoIssue('DEMO-12'));
  const other = await api('POST', '/api/tasks/import', { ref: 'DEMO-12' });
  put('sbertrack_getIssue.DEMO-12', demoIssue('DEMO-99'));
  const blocked = await h.api('POST', '/api/tasks/' + other.id + '/start', { workspaceId, agent: 'mock' });
  assert.equal(blocked.status, 502, JSON.stringify(blocked.body));
  assert.ok(!(await state()).tasks.find(({ id }) => id === other.id).assigneeSessionId);

  const reads = readLog(mcpLog).length;
  const chat = await api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  await api('POST', '/api/sessions/' + chat.id + '/messages', { text: 'Обычный чат' });
  await waitFor(() => prompts()[2]);
  assert.equal(readLog(mcpLog).length, reads);
});
