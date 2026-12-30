import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { autonomyDirective, autonomyProposal, createWorkspaceOperations } from '../server/workspace-operations.js';
import { plainFolderIdentity } from '../server/plain-folder-evidence.js';

test('a reader can inspect the exact absolute path supplied by its assigned plain folder', async t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const root = path.join(dir, 'папка без Git');
  const other = path.join(dir, 'other');
  fs.mkdirSync(path.join(dir, 'data'));
  fs.mkdirSync(root);
  fs.mkdirSync(other);
  const file = path.join(root, 'left.txt');
  fs.writeFileSync(file, 'ALFA');
  fs.writeFileSync(path.join(other, 'left.txt'), 'OTHER');
  fs.symlinkSync(other, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const ws = { id: 'plain', path: root, isGit: false };
  const { rootId } = await plainFolderIdentity(ws, root);
  const actor = { id: 'reader', workspaceId: ws.id, role: 'worker', readOnly: true, cwd: root,
    turnCount: 1, plan: { nodeId: 'read', attemptId: 'first', access: 'read' } };
  const run = createWorkspaceOperations({ store: { dataDir: path.join(dir, 'data'), db: { workspaces: [ws] } },
    sessions: {}, authorize: () => ({ root, turn: 1, write: false, plainWorkspace: ws, plainRootId: rootId }) });
  assert.deepEqual(await run(actor, { action: 'stat', path: file }), { size: 4, directory: false });
  assert.equal((await run(actor, { action: 'read', path: file })).content, 'ALFA');
  assert.deepEqual(await run(actor, { action: 'search', path: file, text: 'LF' }),
    await run(actor, { action: 'search', path: 'left.txt', text: 'LF' }));
  assert.deepEqual(await run(actor, { action: 'list', path: root }), await run(actor, { action: 'list', path: '.' }));
  for (const invalid of [path.join(other, 'left.txt'), path.join(root, 'link', 'left.txt'), path.join(root, '.env'),
    [root, 'link', '..', 'left.txt'].join(path.sep)]) {
    await assert.rejects(run(actor, { action: 'stat', path: invalid }), { status: 403 });
  }
  await assert.rejects(run(actor, { action: 'write', path: file, text: 'OTHER' }), { status: 403 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'ALFA');
});

test('общая папка принимает чтение по полному пути и статус только выбранного Git-проекта', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const project = makeRepo(path.join(root, 'project'));
  const other = makeRepo(path.join(root, 'other'));
  const dataDir = path.join(root, 'runtime');
  fs.mkdirSync(dataDir);
  const workspaces = [project, other].map(dir => ({ path: dir, isGit: true }));
  const actor = { id: 's_lead', atRoot: true, readOnly: true, turnCount: 1 };
  let allowed = true;
  const prepared = [];
  const run = createWorkspaceOperations({
    store: { dataDir, db: { workspaces } },
    sessions: { rootShellAllowed: () => allowed },
    prepareBase: async (who, cwd) => { prepared.push([who.id, cwd]); return { head: 'base' }; },
    authorize: () => allowed ? { root, readableProjects: [project], turn: 1 } : { root: null },
  });
  const file = path.join(project, 'README.md');
  const read = await run(actor, { action: 'read', path: file, if_read: 'new' });
  assert.match(read.content, /line 1/);
  const search = path => run(actor, { action: 'search', zone: 'workspace', path, text: 'line 1' });
  for (const dir of ['project', project]) {
    await assert.rejects(search(dir), error => {
      assert.equal(error.details.code, 'ADMISSION_REJECTED');
      assert.equal(error.details.execution, 'not_executed');
      assert.match(error.details.hint, /list/);
      return true;
    });
  }
  assert.ok((await search(file)).matches.length);
  await assert.rejects(search(other), { status: 403 });
  assert.equal((await run(actor, { action: 'read', path: 'project/README.md', if_read: read.readId })).unchanged, true);
  for (const dir of ['project', project]) {
    assert.match((await run(actor, { action: 'git_status', path: dir })).stdout, /^## develop/);
  }
  assert.equal(prepared.length, 0);
  assert.equal((await run(actor, { action: 'git_status', path: project, prepare_branch: true })).branchBase.head, 'base');
  await assert.rejects(run(actor, { action: 'git_status', path: other, prepare_branch: true }), { status: 403 });
  assert.deepEqual(prepared, [[actor.id, project]]);
  await assert.rejects(run(actor, { action: 'git_status', path: project }, () => false), { status: 409 });
  await assert.rejects(run(actor, { action: 'git_status' }), e =>
    e.status === 403 && e.details?.execution === 'not_executed' && e.details.hint.includes('workspace_list'));
  for (const dir of [other, root, 'project/missing', 'other/../project', dataDir]) {
    await assert.rejects(run(actor, { action: 'git_status', path: dir }), { status: 403 });
  }
  await assert.rejects(run(actor, { action: 'read', path: path.join(other, 'README.md') }), { status: 403 });
  await assert.rejects(run(actor, { action: 'write', path: file, text: 'unexpected' }), { status: 403 });
  workspaces[0].isGit = false;
  await assert.rejects(run(actor, { action: 'git_status', path: project }), { status: 403 });
  workspaces[0].isGit = true;
  allowed = false;
  for (const action of ['read', 'git_status']) {
    await assert.rejects(run(actor, { action, path: action === 'read' ? file : project }), e =>
      e.status === 403 && e.details?.execution === 'not_executed' && e.details.hint.includes('areas') &&
        !e.details.hint.includes('run_shell_command'));
  }
  assert.equal(gitIn(project, 'status', '--porcelain'), '');
});

test('only a clear user instruction changes autonomy', () => {
  assert.equal(autonomyDirective('Автономность: Без вопросов\nПроверь README'), 'no_questions');
  assert.equal(autonomyDirective('Сделай задачу, не задавай вопросов, сам решай как лучше'), 'no_questions');
  assert.equal(autonomyDirective('Теперь согласовывай существенные решения.'), 'consult');
  assert.equal(autonomyDirective('Верни режим «Самостоятельно».'), 'independent');
  assert.equal(autonomyDirective('> Автономность: Без вопросов'), null);
  assert.equal(autonomyDirective('Пример политики:\n\x60\x60\x60\nАвтономность: Без вопросов\n\x60\x60\x60'), null);
  assert.equal(autonomyDirective('Не включай режим «Без вопросов».'), null);
  assert.equal(autonomyDirective('Сделай задачу, не задавай вопросов.\nНо не меняй режим.'), null);
  assert.equal(autonomyDirective('Обсуди вариант «не задавай вопросов».'), null);
  assert.equal(autonomyDirective('Сделай задачу, не задавай вопросов?'), null);
  assert.equal(autonomyProposal('Проверь README. «Цитата. Не задавай вопросов. Конец»', 'Не задавай вопросов.'), null);
  assert.equal(autonomyProposal('Проверь README.\nОбсуждение режима:\nНе задавай вопросов.', 'Не задавай вопросов.'), null);
});

test('an autonomy proposal uses the current original user message and cannot override a newer mode', async (t) => {
  const h = await startTestServer();
  t.after(() => h.close());
  const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock',
    prompt: 'Проверь README.\nНе задавай вопросов.\n#hang 9000' });
  assert.equal(opened.status, 200);
  const id = opened.body.id;
  const route = '/api/sessions/' + id;
  const read = async () => (await h.api('GET', route + '/messages')).body;
  const source = await waitFor(async () => (await read()).find((m) => m.kind === 'user' && m.requestText?.includes('Не задавай вопросов')));
  const propose = (body) => h.api('POST', '/api/agent/autonomy_propose', body, { 'x-harness-session': id });
  const input = { mode: 'no_questions', source_message_id: source.id, instruction: 'Не задавай вопросов.' };
  assert.equal((await propose({ ...input, instruction: 'Не спрашивай пользователя' })).status, 409);
  const applied = await propose(input);
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.autonomy, 'no_questions');
  assert.equal((await h.api('PATCH', route, { autonomy: 'consult' })).status, 200);
  assert.equal((await propose(input)).status, 409);
  const chat = (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
  assert.equal(chat.autonomy, 'consult');
  assert.equal(chat.approvalMode, opened.body.approvalMode);
  assert.equal((await h.api('POST', route + '/messages', {
    text: 'Верни режим «Самостоятельно».', clientMessageId: 'return-mode-now',
  })).status, 200);
  const peer = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock' })).body;
  assert.equal((await h.api('POST', '/api/agent/send_message', { to: id, body: 'Работай без вопросов.' },
    { 'x-harness-session': peer.id })).status, 200);
  const clip = randomUUID();
  const upload = await fetch(h.srv.url + route + '/attachments?clipboard=' + clip, {
    method: 'POST', headers: { 'x-harness-token': h.srv.token, 'content-type': 'text/plain' },
    body: 'Сделай задачу, не задавай вопросов, сам решай как лучше',
  });
  assert.equal(upload.status, 200);
  const { sha } = await upload.json();
  assert.equal((await h.api('POST', route + '/messages', {
    text: `[[harness-paste:${id}:${clip}:${sha}]]`, clientMessageId: 'pasted-mode-example',
  })).status, 200);
  const live = (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
  assert.equal(live.autonomy, 'independent');
  assert.equal(live.turnCount, chat.turnCount);
  assert.equal(live.approvalMode, chat.approvalMode);
});

test('a planned reader uses owned scratch and cannot mutate or follow a real junction', async (t) => {
  const dir = tmpDir();
  const repo = makeRepo(path.join(dir, 'repo'));
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'foreign.txt'), 'foreign');
  fs.symlinkSync(outside, path.join(repo, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(dir); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: repo });
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const plan = await call(lead.id, 'submit_plan', { nodes: [{ id: 'read', goal: 'Inspect README #hang 60000', workspaceId: ws.id, access: 'read', acceptance: ['read'] }] });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const reader = await waitFor(async () => {
    const rows = (await h.api('GET', '/api/state')).body.sessions;
    return rows.find((row) => row.parentId === lead.id && row.turnCount > 0);
  }).catch(async (error) => {
    const plan = await call(lead.id, 'plan_status', {});
    throw new Error(error.message + ': ' + JSON.stringify(plan.body.nodes));
  });
  const run = (args) => call(reader.id, 'workspace_ops', args);
  const digest = await call(reader.id, 'file_sha256', { path: 'README.md' });
  assert.equal(digest.status, 200);
  assert.deepEqual(digest.body, { sha256: createHash('sha256').update(fs.readFileSync(path.join(repo, 'README.md'))).digest('hex') });
  assert.equal((await call(reader.id, 'file_sha256', { path: 'link/foreign.txt' })).status, 403);
  assert.equal((await call(reader.id, 'file_sha256', { path: '../outside/foreign.txt' })).status, 403);
  const catalog = (await h.api('GET', '/api/agent/tools', undefined, { 'x-harness-session': reader.id })).body;
  assert.equal(catalog.find(tool => tool.name === 'file_sha256')?.annotations?.readOnlyHint, true);
  assert.equal((await h.api('POST', `/api/sessions/${lead.id}/messages`, {
    text: 'Сделай задачу, не задавай вопросов, сам решай как лучше', clientMessageId: 'natural-no-questions',
  })).status, 200);
  assert.equal((await h.api('PATCH', `/api/sessions/${reader.id}`, { autonomy: 'consult' })).status, 200);
  assert.equal((await h.api('PATCH', `/api/sessions/${reader.id}`, { autonomy: 'inherit' })).body.autonomy, 'no_questions');
  assert.equal((await call(reader.id, 'ask', { question: 'Which temporary file name?' })).body.state, 'blocked');
  assert.ok(!(await h.api('GET', `/api/sessions/${reader.id}/messages`)).body.some((item) => item.kind === 'question'));
  assert.equal((await h.api('POST', `/api/sessions/${lead.id}/messages`, {
    text: 'Теперь согласовывай существенные решения.', clientMessageId: 'natural-restore-consult',
  })).status, 200);
  assert.equal((await h.api('GET', '/api/state')).body.sessions.find((row) => row.id === reader.id).autonomy, 'consult');
  assert.match((await run({ action: 'read', path: 'README.md' })).body.content, /line 1/);
  assert.equal((await run({ action: 'write', path: 'README.md', text: 'wrong' })).status, 403);
  assert.equal((await run({ action: 'read', path: 'link/foreign.txt' })).status, 403);
  assert.equal((await run({ action: 'read', path: '../outside/foreign.txt' })).status, 403);
  assert.equal((await run({ action: 'shell', text: 'dir && echo extra' })).status, 400);
  const area = (await run({ action: 'areas' })).body.temporary;
  const nested = { zone: 'temp', path: 'reports/part/summary.md' };
  assert.equal((await run({ ...nested, action: 'write', text: 'report' })).status, 200);
  assert.equal((await run({ ...nested, action: 'keep' })).status, 200);
  assert.equal((await run({ action: 'write', zone: 'temp', path: 'no-create/.git/file', text: 'report' })).status, 403);
  assert.equal(fs.existsSync(path.join(area, 'no-create')), false);
  assert.equal((await run({ action: 'mkdir', zone: 'temp', path: 'run' })).status, 200);
  assert.equal((await run({ action: 'write', zone: 'temp', path: 'run/report.yaml', text: 'openapi: 3.0.0' })).status, 200);
  assert.equal((await run({ action: 'keep', zone: 'temp', path: 'run/report.yaml' })).status, 200);
  assert.equal((await run({ action: 'remove', zone: 'temp', path: 'run/report.yaml' })).status, 409);
  fs.writeFileSync(path.join(area, 'foreign.txt'), 'preexisting');
  assert.equal((await run({ action: 'remove', zone: 'temp', path: 'foreign.txt' })).status, 403);
  fs.symlinkSync(outside, path.join(area, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await run({ action: 'remove', zone: 'temp', path: 'link/foreign.txt' })).status, 403);
  assert.equal((await run({ action: 'write', zone: 'temp', path: 'scratch.txt', text: 'owned' })).status, 200);
  assert.equal((await run({ action: 'remove', zone: 'temp', path: 'scratch.txt' })).status, 200);
  assert.equal(fs.readFileSync(path.join(outside, 'foreign.txt'), 'utf8'), 'foreign');
  assert.equal(gitIn(repo, 'diff', 'HEAD', '--', 'README.md'), '');
  const collect = () => call(lead.id, 'workspace_ops', { action: 'artifact_read', source_node: 'read', path: 'run/report.yaml' });
  const copy = () => call(lead.id, 'workspace_ops', { action: 'artifact_copy', source_node: 'read',
    path: 'reports/part/summary.md', destination: 'collected/report.md' });
  assert.equal((await copy()).status, 403);
  assert.equal((await collect()).status, 403);
  const finished = await call(reader.id, 'worker_done', { status: 'done', summary: 'README read', attemptId: reader.plan.attemptId, criteria: ['read'] });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.equal((await collect()).body.content, 'openapi: 3.0.0');
  const copied = await copy();
  assert.equal(copied.status, 200, JSON.stringify(copied.body));
  assert.equal((await call(lead.id, 'workspace_ops', { action: 'read', zone: 'temp', path: 'collected/report.md' })).body.content, 'report');
  assert.equal((await copy()).status, 409);
  const available = await call(lead.id, 'workspace_ops', { action: 'artifact_list', source_node: 'read' });
  assert.equal(available.status, 200);
  assert.deepEqual(available.body.files.map(file => file.path).sort(), ['reports/part/summary.md', 'run/report.yaml']);
  fs.writeFileSync(path.join(area, 'run/report.yaml'), 'unverified replacement');
  assert.equal((await collect()).status, 409);
  assert.equal((await call(lead.id, 'workspace_ops', { action: 'artifact_copy', source_node: 'read',
    path: 'run/report.yaml', destination: 'collected/stale.yaml' })).status, 409);
});

test('a scoped writer edits its claim and removes only a temporary artifact created by that attempt', async (t) => {
  const dir = tmpDir();
  const repo = makeRepo(path.join(dir, 'repo'));
  fs.mkdirSync(path.join(repo, 'src/test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/test/Existing.java'), 'original\n');
  gitIn(repo, 'add', '--', 'src/test/Existing.java');
  gitIn(repo, 'commit', '-qm', 'existing test');
  const h = await startTestServer({ worktreeRoot: path.join(dir, 'worktrees') });
  t.after(async () => { await h.close(); rmrf(dir); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: repo });
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const plan = await call(lead.id, 'submit_plan', { nodes: [{ id: 'writer', goal: 'Create a temporary test #hang 60000',
    workspaceId: ws.id, access: 'write', acceptance: ['temporary test'], writePaths: ['src/test/Existing.java', 'src/test/Owned.java', 'src/test/Foreign.java', 'reports/new/summary.md', 'linked/Existing.java'] },
    { id: 'independent', goal: '#done Independent check', workspaceId: ws.id, access: 'read', acceptance: ['checked'] }] });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const writer = await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((row) =>
    row.parentId === lead.id && row.plan?.nodeId === 'writer' && row.turnCount > 0 && row.inWorktree && row.mcpLease));
  const run = args => h.api('POST', '/api/agent/workspace_ops', args, {
    'x-harness-token': deriveMcpToken(h.srv.token, writer.id, writer.mcpLease.id), 'x-harness-session': writer.id,
  });
  const { body: areas } = await run({ action: 'areas' });
  assert.equal(areas.access, 'writer');
  assert.equal(areas.shellAvailable, false);
  assert.deepEqual([areas.workspaceWrite.zone, areas.workspaceWrite.action, areas.workspaceWrite.pathFormat,
    areas.workspaceWrite.existingFileVersionFrom], ['workspace', 'write', 'relative', 'stat']);
  const existing = 'src/test/Existing.java';
  const file = path.join(writer.cwd, existing);
  const write = args => run({ action: 'write', zone: 'workspace', path: existing, text: 'edited\n', ...args });
  const absolute = await write({ path: file });
  assert.equal(absolute.status, 403);
  assert.equal(absolute.body.execution, 'not_executed');
  assert.match(absolute.body.hint, /writePaths/);
  const missing = await write();
  assert.equal(missing.status, 409);
  assert.equal(missing.body.execution, 'not_executed');
  assert.match(missing.body.hint, /stat/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\n');

  const stat = await run({ action: 'stat', zone: 'workspace', path: existing });
  assert.equal(stat.status, 200);
  assert.match(stat.body.version, /^[a-f0-9]{64}$/);
  fs.writeFileSync(file, 'concurrent edit\n');
  const stale = await write({ version: stat.body.version });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.execution, 'not_executed');
  assert.equal(fs.readFileSync(file, 'utf8'), 'concurrent edit\n');
  const current = await run({ action: 'read', zone: 'workspace', path: existing });
  assert.equal(current.body.content, 'concurrent edit\n');
  const saved = await write({ version: current.body.version });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await run({ action: 'stat', zone: 'workspace', path: existing })).body.version, saved.body.version);

  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'Existing.java'), 'outside');
  fs.symlinkSync(outside, path.join(writer.cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await run({ action: 'stat', zone: 'workspace', path: 'linked/Existing.java' })).status, 403);
  assert.equal((await write({ path: 'linked/Existing.java', version: saved.body.version })).status, 403);
  assert.equal(fs.readFileSync(path.join(outside, 'Existing.java'), 'utf8'), 'outside');
  fs.unlinkSync(path.join(writer.cwd, 'linked'));

  await waitFor(async () => (await call(lead.id, 'plan_status', {})).body.nodes
    ?.some(node => node.id === 'independent' && node.state === 'accepted'), { what: 'independent read accepted' });
  assert.equal((await run({ action: 'write', path: 'other/blocked.txt', text: 'no' })).status, 403);
  assert.equal(fs.existsSync(path.join(writer.cwd, 'other')), false);
  assert.equal((await run({ action: 'write', path: 'reports/new/summary.md', text: 'report' })).status, 200);
  assert.equal(fs.readFileSync(path.join(writer.cwd, 'reports/new/summary.md'), 'utf8'), 'report');
  assert.equal((await run({ action: 'check_start' })).status, 403);
  assert.equal((await run({ action: 'write', path: 'README.md', text: 'out of scope' })).status, 403);
  assert.equal((await run({ action: 'remove', path: 'src/test/Existing.java' })).status, 403);
  fs.writeFileSync(path.join(writer.cwd, 'src/test/Foreign.java'), 'preexisting untracked');
  assert.equal((await run({ action: 'write', temporary: true, path: 'src/test/Foreign.java', text: 'wrong' })).status, 403);
  assert.equal((await run({ action: 'remove', path: 'src/test/Foreign.java' })).status, 403);
  const created = await run({ action: 'write', temporary: true, path: 'src/test/Owned.java', text: 'temporary\n' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await run({ action: 'remove', path: 'src/test/Owned.java' })).status, 409);
  assert.equal((await run({ action: 'write', zone: 'temp', path: 'openapi.yaml', text: 'openapi: 3.0.0' })).status, 200);
  assert.equal((await run({ action: 'keep', zone: 'temp', path: 'openapi.yaml' })).status, 200);
  const removed = await run({ action: 'remove', path: 'src/test/Owned.java' });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.match(removed.body.status, /\?\? src\/test\/Foreign.java/);
  assert.equal(fs.readFileSync(path.join(writer.cwd, 'src/test/Foreign.java'), 'utf8'), 'preexisting untracked');
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
  assert.equal(fs.readFileSync(path.join(repo, existing), 'utf8'), 'original\n');
  assert.equal(fs.existsSync(path.join(writer.cwd, 'src/test/Owned.java')), false);
  assert.equal(fs.existsSync(path.join(repo, 'src/test/Owned.java')), false);
  assert.equal((await h.api('POST', '/api/sessions/' + writer.id + '/stop')).status, 200);
  const revoked = await write({ version: saved.body.version, text: 'revoked' });
  assert.equal(revoked.status, 401);
  assert.equal(fs.readFileSync(file, 'utf8'), 'edited\n');
});

test('ACP inherits automatic reads without approving compound commands or a junction', async (t) => {
  const dir = tmpDir();
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(projects);
  const repo = makeRepo(path.join(projects, 'repo'));
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'outside.txt'), 'outside');
  fs.symlinkSync(outside, path.join(repo, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const fixture = path.join(dir, 'provider.mjs');
  const result = path.join(dir, 'permission-result.json');
  fs.writeFileSync(fixture, String.raw`
    import fs from 'node:fs';
    import { createInterface } from 'node:readline';
    const pending = new Map();
    const emit = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    let serial = 10;
    const request = (method, params) => new Promise((resolve) => {
      const id = 'provider-' + ++serial;
      pending.set(id, resolve);
      emit({ id, method, params });
    });
    createInterface({ input: process.stdin }).on('line', async (line) => {
      const { id, method, params, result, error } = JSON.parse(line);
      if (!method) { pending.get(id)?.(result ?? error); return; }
      const reply = (result) => emit({ id, result });
      if (method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
      if (method === 'session/new') return reply({ sessionId: 'fixture' });
      if (method === 'session/prompt') {
        const sessionId = params.sessionId;
        const perm = (toolName, rawInput, meta, kind) => request('session/request_permission', { sessionId,
          toolCall: { toolCallId: 'p-' + serial, _meta: { toolName, ...meta }, rawInput, kind },
          options: [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }] });
        const read = await perm('read_file', { path: 'README.md' });
        const conflict = await perm('read_file', { path: 'README.md' }, { provenance: 'builtin' }, 'execute');
        const junction = await perm('read_file', { path: 'link/outside.txt' });
        const extraFile = process.env.TEST_READ_EXTRA;
        const extra = await perm('read_file', { path: extraFile });
        const content = await request('fs/read_text_file', { sessionId, path: extraFile });
        const outsideWrite = await request('fs/write_text_file', { sessionId, path: extraFile, content: 'changed' });
        const compound = await perm('run_shell_command', { command: 'dir && echo skipped' }, { serverId: 'harness' });
        const write = await request('fs/write_text_file', { sessionId, path: 'README.md', content: 'changed' });
        fs.writeFileSync(process.env.TEST_PERMISSION_RESULT, JSON.stringify({ cwd: process.cwd(), read, conflict, junction, compound, write, extra, content, outsideWrite, temp: process.env.TEMP, tmp: process.env.TMP }));
        return reply({ stopReason: 'end_turn' });
      }
      if (id !== undefined) reply({});
    });
  `);
  const h = await startTestServer({ workspaces: { root: projects, repos: [] }, agents: { fixture: { launcher: 'mock', transport: 'acp', acpClientFs: true,
    command: [process.execPath, fixture], approvalMode: 'auto', approvalModes: ['default', 'auto'],
    env: { TEST_PERMISSION_RESULT: result, TEST_READ_EXTRA: path.join(outside, 'outside.txt') } } } });
  t.after(async () => { await h.close(); rmrf(dir); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: repo });
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', approvalMode: 'auto', cwd: repo });
  const plan = await h.api('POST', '/api/agent/submit_plan', { nodes: [
    { id: 'read', goal: 'Inspect README', workspaceId: ws.id, access: 'read', acceptance: ['read'] },
  ] }, { 'x-harness-session': lead.id });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const observed = await waitFor(() => fs.existsSync(result) && JSON.parse(fs.readFileSync(result, 'utf8')));
  assert.equal(observed.read.outcome.optionId, 'once');
  assert.equal(observed.conflict.outcome.outcome, 'cancelled');
  assert.equal(observed.junction.outcome.outcome, 'cancelled');
  assert.equal(observed.extra.outcome.outcome, 'cancelled');
  assert.ok(observed.content.code);
  assert.equal(observed.compound.outcome.outcome, 'cancelled');
  assert.equal(observed.write.code, -32602);
  assert.equal(observed.temp, observed.tmp);
  assert.ok(path.relative(h.dataDir, observed.temp).startsWith('runs' + path.sep));
  assert.equal(gitIn(repo, 'diff', 'HEAD', '--', 'README.md'), '');
  fs.symlinkSync(outside, path.join(projects, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.unlinkSync(result);
  const added = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', approvalMode: 'auto',
    cwd: projects, includeDirs: [outside], prompt: 'Read the attached folder' });
  assert.equal(added.status, 200, JSON.stringify(added.body.error));
  assert.ok(added.body.readOnly && added.body.atRoot);
  assert.deepEqual(added.body.includeDirs, [outside]);
  const permitted = await waitFor(() => {
    const item = fs.existsSync(result) && JSON.parse(fs.readFileSync(result, 'utf8'));
    return item.cwd === projects && item;
  }, { what: 'response in the shared folder' });
  assert.equal(permitted.extra.outcome.optionId, 'once', JSON.stringify([added.body.includeDirs, added.body.delegatedApprovalMode, permitted.extra, permitted.content]));
  assert.equal(permitted.content.content, 'outside');
  assert.equal(permitted.outsideWrite.code, -32602);
  assert.equal(fs.readFileSync(path.join(outside, 'outside.txt'), 'utf8'), 'outside');
  assert.equal(permitted.junction.outcome.outcome, 'cancelled');
});

test('a configured writer check uses its existing admission and exact receipt', async (t) => {
  const dir = tmpDir();
  const repo = makeRepo(path.join(dir, 'repo'));
  const h = await startTestServer({ orchestration: { maxActiveWorkers: 1 } });
  t.after(async () => { await h.close(); rmrf(dir); });
  const { body: ws } = await h.api('POST', '/api/workspaces', { path: repo });
  // Model a test helper that keeps its lock until the last child exits. A retry
  // owns a fresh directory, even when it runs in the very same writer attempt.
  const command = 'node -e "const fs=require(\'node:fs\'),path=require(\'node:path\'); const p=process.env.TEMP;' +
    'if(p!==process.env.TMP||p!==process.env.TMPDIR)process.exit(3);' +
    'fs.writeFileSync(path.join(p,\'child.lock\'),\'owned\',{flag:\'wx\'});console.log(42)"';
  assert.equal((await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [ws.id]: command } } })).status, 200);
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const plan = await call(lead.id, 'submit_plan', { nodes: [
    { id: 'check', goal: 'Run the configured check #hang 60000', workspaceId: ws.id, access: 'write', acceptance: ['check'] },
  ] });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const writer = await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((row) =>
    row.parentId === lead.id && row.turnCount > 0 && row.inWorktree));
  const run = (args) => call(writer.id, 'workspace_ops', args);
  const started = await run({ action: 'check_start' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.ok(['queued', 'running'].includes(started.body.state));
  assert.equal((await run({ action: 'check_start' })).body.id, started.body.id);
  assert.equal((await run({ action: 'check_status', id: 'unknown' })).status, 404);
  const checked = await run({ action: 'check_wait', id: started.body.id });
  assert.equal(checked.body.state, 'passed', JSON.stringify(checked.body));
  assert.equal(checked.body.output.trim(), '42');
  assert.equal((await run({ action: 'check_start' })).body.id, started.body.id);
  fs.appendFileSync(path.join(writer.cwd, 'README.md'), 'changed after the check');
  assert.equal((await run({ action: 'check_status', id: started.body.id })).body.state, 'stale');
  const retry = await run({ action: 'check_start', retry: true });
  assert.notEqual(retry.body.id, started.body.id);
  const retried = await run({ action: 'check_wait', id: retry.body.id });
  assert.equal(retried.body.state, 'passed', JSON.stringify(retried.body));
  assert.notEqual(retried.body.fingerprint, checked.body.fingerprint);
});

test('question defaults apply only to new chats, children follow the owner and access stays independent', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const open = async () => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', approvalMode: 'default' })).body;
  const settings = defaultAutonomy => h.api('PUT', '/api/settings', { orchestration: { defaultAutonomy } });
  const first = await open();
  assert.equal(first.autonomy, 'independent');
  assert.equal((await settings('ask-all')).status, 400);
  const updated = await settings('no_questions');
  assert.equal(updated.status, 200);
  assert.equal(updated.body.orchestration.defaultAutonomy, 'no_questions');
  const second = await open();
  assert.equal(second.autonomy, 'no_questions');
  assert.equal(second.approvalMode, 'default');
  const child = await h.api('POST', '/api/agent/worker_run', { spec: '#silent 3000', background: true }, { 'x-harness-session': second.id });
  assert.equal(child.status, 200, JSON.stringify(child.body));
  assert.equal((await settings('consult')).status, 200);
  const state = (await h.api('GET', '/api/state')).body;
  const get = id => state.sessions.find(s => s.id === id);
  assert.equal(get(first.id).autonomy, 'independent');
  assert.equal(get(second.id).autonomy, 'no_questions');
  assert.equal(get(child.body.sessionId).autonomy, 'no_questions');
  assert.equal((await open()).autonomy, 'consult');
});
