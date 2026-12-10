import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const URL = 'https://tracker.example.invalid/swtr/units/all/unit/DEMO-41';
async function setup(t, { installed = true, template, external = false } = {}) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const a = makeRepo(path.join(projects, 'alpha'));
  makeRepo(path.join(projects, 'beta'));
  fs.mkdirSync(path.join(a, 'openspec', 'changes', 'chosen'), { recursive: true });
  const commands = path.join(temp, 'cmds');
  fs.mkdirSync(commands);
  const storage = external ? path.join(temp, 'separate-sdd') : null;
  if (storage) {
    fs.mkdirSync(storage);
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
    fs.writeFileSync(path.join(commands, 'opsx-propose.md'), 'INSTALLED PROPOSE');
    fs.writeFileSync(path.join(commands, 'opsx-update.md'), 'INSTALLED UPDATE');
    fs.writeFileSync(path.join(commands, 'opsx-update-later.md'), 'WRONG UPDATE COPY');
  }
  const log = path.join(temp, 'argv.ndjson');
  const h = await startTestServer({
    workspaces: { root: projects, repos: ['alpha', 'beta'] },
    user: { setupDone: true },
    defaultAgent: 'fixture', integrations: { tasks: { enabled: false, urlTemplate: 'https://tracker.example.invalid/swtr/units/all/unit/{key}' } },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: path.resolve('scripts/mock-agent.js'), commandsDir: commands, sddStorage: storage, approvalMode: 'default', approvalModes: ['default', 'plan'],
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
  return { h, a, root, alpha, open, tool, prompt, records, state, storage };
}

test('first ordinary chat routes exact task URL with receipt, original constraints and attachments', async (t) => {
  const { h, open, prompt, records, state } = await setup(t);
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
  assert.equal(records().filter((row) => row.env.HARNESS_SESSION_ID === id).length, 1);
  assert.equal(records().filter((row) => row.env.HARNESS_SESSION_ID === draft.id).length, 0);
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

test('ordinary first description and SDD implementation share the installed full-task, with exact text and one receipt', async (t) => {
  const { h, open, prompt, records } = await setup(t);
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
  assert.equal(records().filter((row) => row.env.HARNESS_SESSION_ID === empty.id).length, 1);
});

test('questions, negation, code URLs, follow-up and steer preserve ordinary delivery', async (t) => {
  const { h, open, prompt, records, state } = await setup(t);
  for (const text of [`Не выполняй ${URL}`, `Посмотри ${URL}`, 'Исправь чтение кеша?', 'Что такое кэш?',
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

test('natural code-only SDD uses explore, configured profile storage and restricted writes', async (t) => {
  const { h, a, alpha, open, tool, prompt, storage } = await setup(t, { external: true });
  const original = 'По существующему коду сгенерируй SDD. Не меняй код.';
  const draft = await open({ prompt: original });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  const doc = await prompt(draft.body.id);
  assert.match(doc, /INSTALLED EXPLORE/);
  assert.doesNotMatch(doc, /full-task\.local\.md|LEGACY_PROFILE_MUST_NOT_BE_USED/);
  assert.ok(doc.includes(storage) && doc.includes(original));
  assert.doesNotMatch(doc, /TEAM COMMAND|INSTALLED APPLY|INSTALLED UPDATE/);
  assert.equal((await tool(draft.body.id, 'worker_start', { spec: 'forbidden' })).status, 403);
  assert.equal((await tool(draft.body.id, 'task_port', { task_id: 'T-1', target: 'develop' })).status, 403);
  assert.equal((await tool(draft.body.id, 'write_sdd_document', { workspaceId: alpha.id, path: 'src/illegal.js', content: 'code' })).status, 400);
  const filename = path.join(storage, 'Описание кэша.md');
  const save = { path: filename, content: '# SDD' };
  assert.equal((await tool(draft.body.id, 'write_sdd_document', save)).status, 200);
  assert.equal((await tool(draft.body.id, 'write_sdd_document', save)).body.duplicate, true);
  assert.equal((await tool(draft.body.id, 'write_sdd_document', { ...save, path: path.join(a, 'escape.md') })).status, 403);
  assert.equal(fs.readFileSync(filename, 'utf8'), '# SDD');
  assert.equal((await h.api('POST', `/api/sessions/${draft.body.id}/messages`, { text: '/full-task unrelated' })).status, 409);
});

test('explicit existing change keeps its exact address and uses update, not apply', async (t) => {
  const { a, alpha, open, tool, prompt } = await setup(t);
  const original = 'Обнови SDD для change chosen.';
  const existing = path.join(a, 'openspec', 'changes', 'chosen', 'proposal.md');
  fs.writeFileSync(existing, '# Original');
  const draft = await open({ prompt: original });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  const sent = await prompt(draft.body.id);
  assert.match(sent, /INSTALLED UPDATE/);
  assert.match(sent, /change ID: chosen/);
  assert.ok(sent.includes(original));
  assert.doesNotMatch(sent, /INSTALLED APPLY|WRONG UPDATE COPY|TEAM COMMAND/);
  const patch = { workspaceId: alpha.id, path: 'openspec/changes/chosen/proposal.md', previous: '# Original', content: '# Updated' };
  assert.equal((await tool(draft.body.id, 'write_sdd_document', patch)).body.updated, true);
  assert.equal(fs.readFileSync(existing, 'utf8'), '# Updated');
  assert.match(gitIn(a, 'status', '--porcelain'), /openspec/);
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
  const write = (file, content) => tool(next.body.id, 'write_sdd_document', { workspaceId: alpha.id, path: file, content });
  assert.equal((await write(change + '/proposal.md', '# Next')).status, 409);
  assert.equal((await write('openspec/changes/other/design.md', '# Next')).status, 403);
  assert.equal((await write(change + '/design.md', '# Next')).status, 200);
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
