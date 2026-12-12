import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clipboardFile, clipboardPreview, expandClipboard, storeClipboard } from '../server/clipboard-attachments.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const marker = (owner, id, sha) => `[[harness-paste:${owner}:${id}:${sha}]]`;

test('файл из сообщения читается в рабочей папке чата, копия вложения защищена от записи', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const cwd = makeRepo(path.join(h.dataDir, 'project'));
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd });
  const text = '# Сводка\nПроверить UTF-8 и переносы строк.';
  const upload = await fetch(h.srv.url + '/api/sessions/' + chat.id + '/attachments?name=' + encodeURIComponent('Сводка.md'), {
    method: 'POST', headers: { 'x-harness-token': h.srv.token }, body: text,
  });
  assert.equal(upload.status, 200);
  const { path: file } = await upload.json();
  const read = (file, root = cwd) => h.api('GET', '/api/fs/file?' + new URLSearchParams({ cwd: root, path: file }));
  const opened = await read(file);
  assert.equal(opened.status, 200);
  assert.equal(opened.body.content, text);
  assert.equal(opened.body.readOnly, true);
  assert.equal((await read(file, path.dirname(cwd))).status, 403);
  assert.equal((await read(path.join(h.dataDir, 'db.json'))).status, 400);
  assert.equal((await h.api('PUT', '/api/fs/file', { cwd, path: file, content: 'new', version: opened.body.version })).status, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal((await read('README.md')).body.readOnly, undefined);
  const lost = path.join(path.dirname(file), 'missing.txt');
  assert.equal((await read(lost)).status, 404);
  if (process.platform === 'win32') {
    assert.equal((await h.api('POST', '/api/open', { target: 'copy-file', path: path.join(h.dataDir, 'db.json') })).status, 400);
    assert.equal((await h.api('POST', '/api/open', { target: 'copy-file', path: lost })).status, 404);
  }
});

test('вставка сохраняет байты, порядок и границы исходного текста', (t) => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const owner = 'source', first = randomUUID(), second = randomUUID();
  const original = '\uFEFFНе меняй # API 🚦\r\n```md\r\n/command ??????\r\n```\r\n';
  const firstSha = storeClipboard(dir, first, Buffer.from(original)).sha;
  assert.equal(storeClipboard(dir, first, Buffer.from(original)).sha, firstSha);
  assert.throws(() => storeClipboard(dir, first, Buffer.from('другая версия')), { status: 409 });
  assert.throws(() => storeClipboard(dir, randomUUID(), Buffer.from([0xc3])), { status: 400 });
  assert.throws(() => clipboardFile(dir, first, '0'.repeat(64)), { status: 409 });
  assert.equal(clipboardFile(dir, first, firstSha).text, original);
  const literal = marker(owner, first, firstSha);
  const secondSha = storeClipboard(dir, second, Buffer.from(literal)).sha;
  const wire = `До ${literal} между ${marker(owner, second, secondSha)} после`;
  assert.deepEqual(expandClipboard(wire, owner, dir), { text: `До ${original} между ${literal} после`, displayText: wire });
  assert.throws(() => expandClipboard(wire, 'another-chat', dir), { status: 403 });
  assert.deepEqual(expandClipboard('короткий текст', owner, dir), { text: 'короткий текст' });
});

test('первое сообщение из общей папки маршрутизируется по оригиналу и сохраняется одним сообщением', async (t) => {
  const projects = tmpDir();
  const repo = makeRepo(path.join(projects, 'alpha'));
  const h = await startTestServer({ workspaces: { root: projects, repos: [repo] } });
  t.after(async () => { await h.close(); rmrf(projects); });
  const state = (await h.api('GET', '/api/state')).body;
  const root = state.workspaces.find((w) => w.kind === 'root');
  const a = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const b = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path })).body;
  const id = randomUUID();
  const input = '  Что такое worktree?\r\nНе меняй файлы. Ссылка на требования https://example.invalid/requirements\r\n' + 'Описание для проверки '.repeat(200) + '\r\n';
  const route = `/api/sessions/${a.id}`;
  const upload = () => fetch(h.srv.url + route + '/attachments?clipboard=' + id, {
    method: 'POST', headers: { 'x-harness-token': h.srv.token, 'content-type': 'text/plain' }, body: Buffer.from(input),
  });
  const first = await upload();
  assert.equal(first.status, 200);
  const { sha } = await first.json();
  assert.deepEqual(await (await upload()).json(), { sha });
  const wire = marker(a.id, id, sha);
  const body = { text: wire, clientMessageId: 'clipboard-route-retry-id' };
  const denied = await h.api('POST', `/api/sessions/${b.id}/messages`, body);
  assert.equal(denied.status, 403);
  const sent = await h.api('POST', route + '/messages', body);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.routingStatus, 'routed');
  const repeated = await h.api('POST', route + '/messages', body);
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.sessionId, sent.body.sessionId);
  assert.equal(repeated.body.receipt.id, sent.body.receipt.id);
  const history = await waitFor(async () => {
    const messages = (await h.api('GET', `/api/sessions/${sent.body.sessionId}/messages`)).body;
    return messages?.some((m) => m.kind === 'user') && messages;
  }, { what: 'история с исходным текстом после маршрутизации' });
  assert.equal(history.filter((m) => m.kind === 'user').length, 1);
  assert.equal(history.find((m) => m.kind === 'user').text, input);
  assert.equal(history.find((m) => m.kind === 'user').displayText, wire);
  const original = await h.api('GET', route + '/clipboard/' + id + '?sha=' + sha);
  assert.equal(original.body.text, input);
  assert.equal(path.extname(original.body.path), '.txt');
  const query = new URLSearchParams({ cwd: path.dirname(original.body.path), path: path.basename(original.body.path) });
  assert.equal((await h.api('GET', '/api/fs/file?' + query)).body.content, input);
  assert.equal((await h.api('PUT', '/api/fs/file', {
    cwd: path.dirname(original.body.path), path: path.basename(original.body.path), content: 'changed',
  })).status, 409);
});

test('просмотр поддерживает одну строку длиннее общего ограничения редактора', (t) => {
  const runs = tmpDir();
  t.after(() => rmrf(runs));
  const dir = path.join(runs, 'owner', 'attachments');
  const original = '🙂'.repeat(540_000);
  const id = randomUUID();
  const { sha } = storeClipboard(dir, id, Buffer.from(original));
  const file = clipboardFile(dir, id, sha).path;
  assert.equal(clipboardPreview(runs, path.dirname(file), path.basename(file)).content, original);
});

test('одна вставленная инструкция сохраняет исходный OpenSpec и отрицания в native workflow', async (t) => {
  const projects = tmpDir();
  const repo = makeRepo(path.join(projects, 'alpha'));
  const requiredSource = 'openspec/changes/cache/tasks.md';
  fs.mkdirSync(path.dirname(path.join(repo, requiredSource)), { recursive: true });
  fs.writeFileSync(path.join(repo, requiredSource), '- [ ] Сохранить TTL\n');
  const shim = path.join(projects, 'fixture.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const h = await startTestServer({
    defaultAgent: 'clipboard-fixture',
    workspaces: { root: projects, repos: [repo] },
    agents: { 'clipboard-fixture': { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: path.resolve('scripts/mock-agent.js'), approvalModes: ['default'], approvalMode: 'default',
      modelsDiscovery: null, transport: 'headless' } },
  });
  t.after(async () => { await h.close(); rmrf(projects); });
  const root = (await h.api('GET', '/api/state')).body.workspaces.find((w) => w.kind === 'root');
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: root.path, agent: 'clipboard-fixture' })).body;
  const base = `/api/sessions/${chat.id}`;
  const id = randomUUID();
  const source = `Исправь чтение кеша согласно SDD \`${requiredSource}\`.\r\nНе меняй TTL и не удаляй существующие тесты.\r\n`
    + 'Описание сценария. '.repeat(225) + '\r\n';
  const upload = await fetch(h.srv.url + base + '/attachments?clipboard=' + id, {
    method: 'POST', headers: { 'x-harness-token': h.srv.token, 'content-type': 'text/plain' }, body: Buffer.from(source),
  });
  assert.equal(upload.status, 200);
  const { sha } = await upload.json();
  const sent = await h.api('POST', base + '/messages', { text: marker(chat.id, id, sha), clientMessageId: 'native-source-clipboard-receipt' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.routingStatus, 'routed');
  const target = (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === sent.body.sessionId);
  assert.equal(target.workflow.intent, 'implement-sdd');
  assert.equal(target.workflow.requiredSource, requiredSource);
  await waitFor(async () => (await h.api('GET', `/api/sessions/${target.id}/messages`)).body
    .some((m) => m.kind === 'user' && m.text === source), { what: 'полный текст исходной инструкции в native workflow' });
});


test('выбор продолжения после большой вставки доставляет исходную просьбу и файл один раз', async (t) => {
  const projects = tmpDir();
  const catalog = makeRepo(path.join(projects, 'catalog'));
  const search = makeRepo(path.join(projects, 'search'));
  const h = await startTestServer({ workspaces: { root: projects, repos: [catalog, search] } });
  t.after(async () => { await h.close(); rmrf(projects); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const projectsState = (await state()).workspaces;
  const create = async (repo, title, prompt) => {
    const result = await h.api('POST', '/api/sessions', {
      kind: 'chat', cwd: projects, title, prompt, workspaceIds: [projectsState.find((w) => w.name === repo).id],
    });
    assert.equal(result.status, 200);
    await waitFor(async () => (await state()).sessions.some((s) => s.id === result.body.id && s.turnCount && !s.pid && !s.turnClosing));
    return result.body;
  };
  const a = await create('catalog', 'Кеш каталога', 'Проверить кеширование каталога. Сохрани TTL.');
  const b = await create('search', 'Кеш выдачи', 'Проверить кеширование выдачи. Не меняй TTL.');
  const draft = (await h.api('POST', '/api/sessions', { kind: 'chat', cwd: projects })).body;
  const base = '/api/sessions/' + draft.id;
  const postFile = (query, text) => fetch(h.srv.url + base + '/attachments?' + query, {
    method: 'POST', headers: { 'x-harness-token': h.srv.token, 'content-type': 'text/plain' }, body: Buffer.from(text),
  });
  const id = randomUUID();
  const pasted = '\uFEFFНе менять TTL 🚦. Пример ссылки OLD-934 и старого session_id=s_deadbeef.\r\n'
    + 'Дословные требования. '.repeat(1800) + '\r\n  ';
  const upload = await postFile('clipboard=' + id, pasted);
  assert.equal(upload.status, 200);
  const { sha } = await upload.json();
  const attachment = await postFile('name=constraint.txt', 'allow only synthetic cache reads');
  assert.equal(attachment.status, 200);
  const attached = (await attachment.json()).path;
  const lead = '  Продолжи то, что мы начали с кешированием\n\n';
  const suffix = '\n\nВложения:\n1. ' + attached;
  const wire = lead + marker(draft.id, id, sha) + suffix;
  const request = { text: wire, clientMessageId: 'original-ambiguous-paste' };
  const proposed = await h.api('POST', base + '/messages', request);
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.equal(proposed.body.routingStatus, 'selection_required');
  const history = (await h.api('GET', base + '/messages')).body;
  const questions = history.filter((m) => m.kind === 'question');
  assert.equal(questions.length, 1);
  assert.equal((await h.api('POST', '/api/sessions/' + b.id + '/messages', { text: 'Уточни текущее состояние кеша.' })).status, 200);
  await waitFor(async () => (await state()).sessions.some((s) => s.id === b.id && s.turnCount >= 2 && !s.pid && !s.turnClosing));
  const q = questions[0];
  const reply = { questionId: q.id, expectedTurn: q.turn, answer: 'про кеш выдачи' };
  const selected = await h.api('POST', base + '/answer', reply);
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  assert.equal(selected.body.sessionId, b.id);
  const received = await waitFor(async () => {
    const msgs = (await h.api('GET', '/api/sessions/' + b.id + '/messages')).body;
    const matched = msgs.filter((m) => m.clientMessageId === request.clientMessageId);
    return matched.length && matched;
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].text, lead + pasted + suffix);
  assert.equal(received[0].displayText, wire);
  assert.equal((await h.api('POST', base + '/answer', reply)).body.receipt.id, selected.body.receipt.id);
  assert.equal((await h.api('POST', base + '/messages', request)).body.receipt.id, selected.body.receipt.id);
  assert.ok(!(await h.api('GET', '/api/sessions/' + a.id + '/messages')).body.some((m) => m.clientMessageId === request.clientMessageId));
  const deliveredDir = path.join(h.dataDir, 'runs', b.id, 'attachments');
  const copies = fs.readdirSync(deliveredDir);
  assert.equal(copies.length, 1);
  const copy = path.join(deliveredDir, copies[0]);
  assert.equal(fs.readFileSync(copy, 'utf8'), 'allow only synthetic cache reads');
  const promptFile = path.join(h.dataDir, 'runs', b.id, 'prompts', `prompt-${received[0].turn}.md`);
  const prompt = await waitFor(() => fs.existsSync(promptFile) && fs.readFileSync(promptFile, 'utf8'));
  assert.equal(prompt.split(lead + pasted + suffix).length, 2, 'the provider prompt contains the verbatim request once');
  assert.ok(prompt.includes(copy), 'the provider receives the path to the readable copy');
  assert.equal((await h.api('GET', base + '/clipboard/' + id + '?sha=' + sha)).body.text, pasted);
  assert.equal((await state()).sessions.length, 3);
});
