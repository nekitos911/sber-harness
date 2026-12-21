import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gitIn, makeRepo, reportGate, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t, holdLead = true, approvalMode = 'auto', followThrough = false, command) {
  const temp = tmpDir();
  const root = path.join(temp, 'projects');
  const reports = path.join(root, 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const repo = makeRepo(path.join(root, 'source'));
  const server = await startTestServer({ workspaces: { root, repos: [repo] },
    orchestration: { smartFeatures: { context: false, advice: false, skills: false, followThrough } },
    agents: { mock: { userHooks: false, spawnGapMs: 0, ...(command && { command }) } } });
  t.after(async () => { await server.close(); rmrf(temp); });
  const api = server.api;
  const state = async () => (await api('GET', '/api/state')).body;
  const ws = (await state()).workspaces.find(w => w.isGit);
  const started = await api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root,
    approvalMode, prompt: 'Распредели отчёты между агентами.' + (holdLead ? ' #hang 60000' : '') });
  assert.equal(started.status, 200, JSON.stringify(started.body.error));
  const owner = started.body.id;
  const session = async id => (await state()).sessions.find(s => s.id === id);
  const lead = await waitFor(async () => { const s = await session(owner); return (holdLead ? s?.pid : s?.turnCount && s.status === 'idle') && s; });
  assert.equal(lead.readOnly, true);
  assert.equal(lead.canSelectOutput, true);
  const tool = (id, name, args) => api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const op = (args, id = owner) => tool(id, 'workspace_ops', args);
  const choose = (body, id = owner) => api('PUT', '/api/sessions/' + id + '/output-folder', body);
  const submit = goal => tool(owner, 'submit_plan', { nodes: [{ id: 'writer', workspaceId: ws.id,
    access: 'write', writePaths: ['reports/a/report.md'], goal, acceptance: ['report'] }], scopeFromNodes: true });
  return { temp, root, reports, repo, owner, tool, op, choose, submit, session, state, api };
}

test('full access writes directly in ordinary folders without a selection or approval card', async t => {
  const x = await setup(t);
  const file = path.join(x.temp, 'other', 'nested', 'example.py');
  const input = { action: 'write', path: file, text: 'print(1)\n' };
  const saved = await x.op(input);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(fs.readFileSync(file, 'utf8'), input.text);
  assert.equal((await x.op({ action: 'read', path: file })).body.content, input.text);
  const update = await x.op({ ...input, version: saved.body.version, text: 'print(2)\n' });
  assert.equal(update.status, 200, JSON.stringify(update.body));
  assert.equal(fs.readFileSync(update.body.backup, 'utf8'), input.text);
  assert.equal((await x.op({ ...input, version: saved.body.version })).status, 409);
  assert.equal((await x.op({ ...input, path: 'scratch/notes.md' })).status, 200);
  assert.equal(fs.readFileSync(path.join(x.root, 'scratch/notes.md'), 'utf8'), input.text);
  const ready = await x.op({ action: 'request_output', path: x.reports });
  assert.equal(ready.body.state, 'ready');
  assert.ok(!(await x.session(x.owner)).outputProposal);
  assert.equal((await x.op({ ...input, path: path.join(x.temp, 'third', 'out.yaml') })).status, 200);
  assert.equal((await x.op({ ...input, path: path.join(x.temp, 'other', '.git', 'config') })).status, 403);
});

test('a quiet writer without worker_done releases its slot for an independent sibling in the same project', async t => {
  const x = await setup(t);
  const workspaceId = (await x.state()).workspaces.find(w => w.isGit).id;
  const nodes = ['first', 'second'].map((id, i) => ({ id, workspaceId, access: 'write',
    writePaths: ['reports/' + id + '/report.md'], goal: i ? 'Write second result #hang 30000' : 'Read the first request',
    acceptance: ['report ' + id] }));
  const r = await x.tool(x.owner, 'submit_plan', { nodes, scopeFromNodes: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const view = async () => (await x.tool(x.owner, 'plan_status', {})).body;
  const first = await waitFor(async () => {
    const n = (await view()).nodes[0];
    return n.state === 'blocked' && n;
  }, { what: 'missing worker report' });
  assert.equal((await x.session(first.sessionId)).status, 'idle');
  assert.equal(first.canMessage, false);
  const lead = await x.session(x.owner);
  const log = (await x.api('GET', '/api/sessions/' + x.owner + '/messages')).body;
  const blocker = [...lead.queue, ...log].find(m => m.agentMessage?.subtype === 'blocking_finding');
  assert.ok(blocker, 'missing failure notice');
  assert.match(blocker.text, /plan_status.*retry_plan_nodes/s);
  assert.doesNotMatch(blocker.text, /worker_retry|worker_stop|send_message\(to:/);
  const second = await waitFor(async () => {
    const [, n] = (await view()).nodes;
    if (n.state === 'blocked') assert.fail(n.reason);
    return n.state === 'running' && n;
  }, { timeout: 8500, what: 'the next writer slot after an idle worker with a closed step' });
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal((await view()).nodes[0].state, 'blocked');
});

test('a settled idle attempt cannot indefinitely hold a separate plan in a fresh Git worktree', async t => {
  const x = await setup(t);
  const workspaceId = (await x.state()).workspaces.find(w => w.isGit).id;
  const nodes = [{ id: 'doc', workspaceId, access: 'write', writePaths: ['GUIDE.md'], goal: 'Inspect the file', acceptance: ['Document it'] }];
  const submit = id => x.tool(id, 'submit_plan', { nodes, scopeFromNodes: true });
  assert.equal((await submit(x.owner)).status, 200);
  const old = await waitFor(async () => {
    const plan = (await x.session(x.owner)).orchestrationPlan;
    return plan?.settledAt && plan.nodes[0];
  }, { what: 'the first plan settles' });
  const first = await x.session(old.sessionId);
  assert.equal(old.state, 'blocked');
  assert.equal(first.status, 'idle');
  assert.ok(first.inWorktree);
  const second = (await x.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: x.root,
    approvalMode: 'auto', prompt: 'Prepare independent documentation #hang 60000' })).body;
  await waitFor(async () => (await x.session(second.id)).pid);
  assert.equal((await submit(second.id)).status, 200);
  const node = await waitFor(async () => {
    const n = (await x.session(second.id)).orchestrationPlan.nodes[0];
    return (n.sessionId || n.waitReason === 'writer') && n;
  });
  assert.ok(node.sessionId, JSON.stringify(node));
  assert.notEqual((await x.session(node.sessionId)).cwd, first.cwd);
  assert.equal((await x.session(x.owner)).orchestrationPlan.nodes[0].state, 'blocked');
});

test('archiving a settled legacy writer wakes an independent plan without another user message', async t => {
  const x = await setup(t);
  const workspaceId = (await x.state()).workspaces.find(w => w.isGit).id;
  const node = { id: 'legacy', workspaceId, access: 'write', goal: 'Inspect the file', acceptance: ['Document it'] };
  const admitted = await x.tool(x.owner, 'submit_plan', { nodes: [node] });
  assert.equal(admitted.status, 200, JSON.stringify(admitted.body));
  const old = await waitFor(async () => {
    const plan = (await x.session(x.owner)).orchestrationPlan;
    return plan?.settledAt && plan.nodes[0];
  });
  assert.equal(old.state, 'blocked');
  const second = (await x.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: x.root,
    approvalMode: 'auto', prompt: 'Prepare independent documentation #hang 60000' })).body;
  await waitFor(async () => (await x.session(second.id)).pid);
  const submitted = await x.tool(second.id, 'submit_plan', { nodes: [{ ...node, id: 'new', writePaths: ['GUIDE.md'] }], scopeFromNodes: true });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const next = async () => (await x.session(second.id)).orchestrationPlan.nodes[0];
  await waitFor(async () => (await next()).waitReason === 'writer', { what: 'legacy writer lease' });
  assert.equal((await x.api('PATCH', '/api/sessions/' + old.sessionId, { archived: true })).status, 200);
  await waitFor(async () => (await next()).sessionId, { what: 'archive wakes queued writer', timeout: 8000 });
  assert.equal((await x.session(x.owner)).orchestrationPlan.nodes[0].state, 'blocked');
});

test('a warm coordinator sees the retry tool before its plan exists but cannot run a premature retry', async t => {
  const x = await setup(t);
  const names = async id => (await x.api('GET', '/api/agent/tools', undefined, { 'x-harness-session': id })).body.map(t => t.name);
  const first = await names(x.owner);
  assert.ok(first.includes('submit_plan'));
  assert.ok(first.includes('retry_plan_nodes'), 'the initial tool catalogue must outlive submit_plan');
  const args = { revision: 1, node_ids: ['writer'] };
  assert.ok((await x.tool(x.owner, 'retry_plan_nodes', args)).status >= 400);
  assert.equal((await x.submit('Collect the report #fail')).status, 200);
  const before = await waitFor(async () => {
    const p = (await x.tool(x.owner, 'plan_status', {})).body;
    return p.retry?.node_ids.includes('writer') && p;
  });
  assert.equal((await names(before.nodes[0].sessionId)).includes('retry_plan_nodes'), false);
  assert.equal((await x.tool(x.owner, 'retry_plan_nodes', args)).body.revision, 2);
});

test('plan admission points to the exact dirty projects and keeps pre-existing work intact', async t => {
  const x = await setup(t);
  const other = makeRepo(path.join(x.root, 'second'));
  const added = await x.api('POST', '/api/workspaces', { path: other });
  assert.equal(added.status, 200);
  const ids = (await x.state()).workspaces.filter(w => w.isGit).map(w => w.id);
  assert.equal(ids.length, 2);
  for (const dir of [x.repo, other]) fs.writeFileSync(path.join(dir, 'notes.txt'), 'uncommitted user work');
  const nodes = ids.map((workspaceId, i) => ({ id: 'step' + i, workspaceId, access: 'write',
    writePaths: ['reports/' + i + '.md'], goal: 'Report only #hang 30000', acceptance: ['report'] }));
  const result = await x.tool(x.owner, 'submit_plan', { scopeFromNodes: true, nodes });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'ADMISSION_REJECTED', JSON.stringify(result.body));
  assert.equal(result.body.execution, 'not_executed');
  for (const id of ids) assert.ok(result.body.error.includes(id), result.body.error);
  assert.match(result.body.hint, /не (перемещай|удаляй|очищай)/i);
  assert.match(result.body.hint, /read.*output/i);
  assert.ok(!(await x.session(x.owner)).orchestrationPlan);
  const readers = nodes.map(({ writePaths, ...n }) => ({ ...n, access: 'read' }));
  const accepted = await x.tool(x.owner, 'submit_plan', { scopeFromNodes: true, nodes: readers });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  for (const dir of [x.repo, other]) assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'uncommitted user work');
});

test('a technical choice before team dispatch does not open a question in full access', async t => {
  const x = await setup(t);
  const automatic = await x.tool(x.owner, 'ask', { question: 'Каким способом записать файл?',
    answer_authority: 'execution', options: ['Скриптом', 'Вручную'], blocking: true });
  assert.equal(automatic.body.state, 'continue', JSON.stringify(automatic.body));
  assert.ok(!(await x.session(x.owner)).openQuestionCount);
});

test('large results are paged by default and a precise edit never rewrites an ambiguous or changed file', async t => {
  const x = await setup(t);
  const target = 'reports/big.yaml';
  const content = 'x'.repeat(15999) + '😀' + '\n' + 'field: sample\n'.repeat(14000) + 'title: Original\n';
  const write = await x.op({ action: 'write', zone: 'output', path: target, text: content });
  assert.equal(write.status, 200);
  let page = (await x.op({ action: 'read', path: target })).body;
  assert.ok(page.content.length <= 16000);
  assert.equal(page.length, content.length);
  assert.equal(page.nextOffset, page.content.length);
  let combined = '';
  for (;;) {
    assert.equal(page.version, write.body.version);
    assert.ok(page.content.isWellFormed());
    combined += page.content;
    if (page.nextOffset == null) break;
    assert.equal(page.nextOffset, combined.length);
    page = (await x.op({ action: 'read', path: target, offset: page.nextOffset })).body;
  }
  assert.equal(combined, content);
  const edge = await x.op({ action: 'read', path: target, offset: 15999, limit: 1 });
  assert.equal(edge.body.content, '😀');
  assert.equal((await x.op({ action: 'read', path: target, offset: 16000, limit: 32 })).status, 400);
  const match = await x.op({ action: 'search', path: target, text: '😀' });
  assert.equal(match.status, 200);
  assert.match(match.body.matches[0].text, /😀/u);
  assert.ok(match.body.matches[0].text.length <= 1000 && match.body.matches[0].text.isWellFormed());
  const op = { action: 'replace', zone: 'output', path: target, version: write.body.version, find: 'title: Original', text: 'title: Correct' };
  const full = path.join(x.root, target);
  assert.equal((await x.op({ ...op, find: 'field:' })).status, 409);
  assert.equal((await x.op({ ...op, find: 'missing' })).status, 409);
  assert.equal(fs.readFileSync(full, 'utf8'), content);
  const saved = await x.op(op);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(fs.readFileSync(saved.body.backup, 'utf8'), content);
  assert.equal(fs.readFileSync(full, 'utf8'), content.replace(op.find, op.text));
  assert.equal((await x.op(op)).status, 409);
});

test('large read and search results in temp respect the context budget without skipping a match', async t => {
  const x = await setup(t);
  const path = 'long.txt', text = ('item ' + 'c'.repeat(760) + '\n').repeat(124);
  const file = await x.op({ action: 'write', path, zone: 'temp', text });
  assert.equal(file.status, 200);
  const first = await x.op({ action: 'read', path, zone: 'temp', if_read: 'new' });
  assert.ok(first.body.content.length <= 16000);
  assert.ok(first.body.nextOffset > 0);
  assert.equal((await x.op({ action: 'read', path, zone: 'temp', if_read: first.body.readId })).body.unchanged, true);
  let offset = 0;
  const lines = [];
  do {
    const result = await x.op({ action: 'search', path, zone: 'temp', text: 'item', offset });
    assert.equal(result.status, 200);
    assert.ok(JSON.stringify(result.body).length < 18000);
    lines.push(...result.body.matches.map(m => m.line));
    assert.ok(result.body.nextOffset == null || result.body.nextOffset > offset);
    offset = result.body.nextOffset;
  } while (offset != null);
  assert.deepEqual(lines, Array.from({ length: 124 }, (_, i) => i + 1));
});

test('a full-access writer saves and proves its shared result without a preselected folder', async t => {
  const x = await setup(t);
  assert.equal((await x.submit('Prepare a report #hang 60000')).status, 200);
  const member = await waitFor(async () => (await x.state()).sessions.find(s => s.parentId === x.owner && s.pid));
  const save = await x.op({ action: 'write', path: 'reports/a/report.md', text: 'complete' }, member.id);
  assert.equal(save.status, 200, JSON.stringify(save.body));
  assert.equal(fs.readFileSync(path.join(x.reports, 'a/report.md'), 'utf8'), 'complete');
  assert.ok(!fs.existsSync(path.join(member.cwd, 'reports')));
  const other = path.join(x.temp, 'other', 'draft.yml');
  assert.equal((await x.op({ action: 'write', path: other, text: 'title: item' }, member.id)).status, 200);
  assert.ok(!fs.existsSync(path.join(member.cwd, 'other')));
  const done = await x.tool(member.id, 'worker_done', { status: 'done', attemptId: member.plan.attemptId, criteria: ['report'], summary: 'saved' });
  assert.equal(done.body.state, 'accepted', JSON.stringify(done.body));
  assert.equal(done.body.verifiedFiles, 1);
  assert.ok(!(await x.session(x.owner)).outputProposal);
});

test('the agent exports its own reports, verifies JSON, respects the selected version and loses access on revoke', async t => {
  const x = await setup(t, true, 'default');
  const filename = 'a/validation/f01.json';
  const create = { action: 'write', zone: 'temp', path: filename, text: '{"valid":true}' };
  assert.equal((await x.op(create)).status, 200);
  const areas = (await x.op({ action: 'areas' })).body;
  assert.equal((await x.op({ action: 'read', path: path.join(areas.temporary, filename) })).body.content, create.text);
  assert.equal((await x.op({ action: 'read', path: path.join(x.temp, 'unknown.json') })).status, 403);
  const exportFile = { action: 'export', path: filename };
  assert.equal((await x.op(exportFile)).status, 403);
  const request = await x.op({ action: 'request_output', path: 'reports' });
  assert.equal(request.body.state, 'pending', JSON.stringify(request.body));
  const card = (await x.session(x.owner)).outputProposal;
  assert.equal(card.path, x.reports);
  assert.equal((await x.op(exportFile)).status, 403);
  assert.equal((await x.choose({ proposalId: card.id, decision: 'approve', path: x.repo })).status, 400);
  const chosen = await x.choose({ proposalId: card.id, decision: 'approve', path: card.path });
  assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
  const id = chosen.body.outputFolder.id;
  const written = await x.op(exportFile);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.equal((await x.op(exportFile)).body.unchanged, true);
  const old = await x.op({ action: 'read', path: filename, zone: 'output' });
  assert.equal(old.body.content, create.text);
  const next = { ...create, zone: 'output', text: '{"valid":false}' };
  assert.equal((await x.op(next)).status, 409);
  assert.equal((await x.op({ ...next, text: '{', version: old.body.version })).status, 400);
  const saved = await x.op({ ...next, version: old.body.version });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(fs.readFileSync(saved.body.backup, 'utf8'), create.text);
  fs.writeFileSync(path.join(x.reports, 'a/validation/f02.json'), '{"invalid":');
  const files = await x.op({ zone: 'output', action: 'verify_files', path: 'a/validation' });
  assert.deepEqual(files.body.entries.map(e => e.state).sort(), ['invalid_json', 'ok']);
  assert.equal((await x.op({ ...next, action: 'remove' })).status, 403);
  assert.equal((await x.choose({ expectedId: id, decision: 'revoke' })).status, 200);
  assert.equal((await x.op(next)).status, 403);
  assert.equal(fs.readFileSync(path.join(x.reports, filename), 'utf8'), next.text);
});

test('artifact_copy without a producer can copy a local output file only inside the selected output', async t => {
  const x = await setup(t, true, 'default');
  const source = 'result/section/source.yaml';
  const destination = 'result/section/part.yaml';
  const args = { action: 'artifact_copy', zone: 'output', path: source, destination };
  const grant = await x.choose({ decision: 'approve', path: x.reports });
  assert.equal(grant.status, 200);
  const text = '\uFEFFtitle: Копия\r\n';
  const saved = await x.op({ action: 'write', zone: 'output', path: source, text });
  assert.equal(saved.status, 200);
  const result = await x.op(args);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.version, saved.body.version);
  assert.equal(result.body.sourceZone, 'output');
  assert.equal(fs.readFileSync(path.join(x.reports, destination), 'utf8'), text);
  assert.equal((await x.op(args)).body.unchanged, true);
  const denied = await x.op({ ...args, source_node: 'not-accepted', destination: 'other.yaml' });
  assert.equal(denied.status, 403);
  assert.ok(!fs.existsSync(path.join(x.reports, 'other.yaml')));
  const temp = await x.op({ ...args, zone: 'temp' });
  assert.equal(temp.status, 400);
  assert.ok(temp.body.missing.includes('source_node'));
  assert.match(temp.body.hint, /source_node/);
  assert.equal((await x.choose({ expectedId: grant.body.outputFolder.id, decision: 'revoke' })).status, 200);
  assert.equal((await x.op(args)).status, 403);
});

test('explicit output export with a distinct destination can use an output-only source and never replaces a lost temp file', async t => {
  const x = await setup(t);
  assert.equal((await x.choose({ decision: 'approve', path: x.reports })).status, 200);
  const source = 'result/section/part.yaml';
  const args = { action: 'export', zone: 'output', path: source, destination: 'section/part.yaml' };
  assert.equal((await x.op({ action: 'write', zone: 'output', path: source, text: 'title: saved' })).status, 200);
  const result = await x.op(args);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.sourceZone, 'output');
  assert.equal(fs.readFileSync(path.join(x.reports, args.destination), 'utf8'), 'title: saved');
  const missing = await x.op({ action: 'export', path: source, destination: 'from-temp.yaml' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.execution, 'not_executed');
  assert.match(missing.body.hint, /copy/);
  assert.ok(!fs.existsSync(path.join(x.reports, 'from-temp.yaml')));
  assert.equal((await x.op({ action: 'export', zone: 'output', path: source })).status, 404);
  assert.equal((await x.op({ action: 'write', zone: 'temp', path: source, text: 'title: draft' })).status, 200);
  const draft = await x.op({ ...args, destination: 'draft.yaml' });
  assert.equal(draft.status, 200);
  assert.equal(draft.body.sourceZone, 'temp');
  assert.equal(fs.readFileSync(path.join(x.reports, 'draft.yaml'), 'utf8'), 'title: draft');
  const temp = (await x.op({ action: 'areas' })).body.temporary;
  fs.unlinkSync(path.join(temp, source));
  assert.equal((await x.op({ ...args, destination: 'stale.yaml' })).status, 409);
  assert.ok(!fs.existsSync(path.join(x.reports, 'stale.yaml')));
});

test('copy in output verifies the source, preserves the destination and checks its version before replacement', async t => {
  const x = await setup(t);
  assert.equal((await x.choose({ decision: 'approve', path: x.reports })).status, 200);
  const args = { action: 'copy', zone: 'output', path: 'input.txt', destination: 'nested/target.md' };
  fs.writeFileSync(path.join(x.reports, args.path), 'first');
  assert.equal((await x.op({ action: 'write', zone: 'temp', path: args.path, text: 'other' })).status, 200);
  const first = await x.op(args);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.path, args.destination);
  const target = path.join(x.reports, args.destination);
  assert.equal(fs.readFileSync(target, 'utf8'), 'first');
  fs.writeFileSync(path.join(x.reports, args.path), 'second');
  assert.equal((await x.op(args)).status, 409);
  assert.equal(fs.readFileSync(target, 'utf8'), 'first');
  const next = await x.op({ ...args, version: first.body.version });
  assert.equal(next.status, 200);
  assert.equal(fs.readFileSync(next.body.backup, 'utf8'), 'first');
  assert.equal(fs.readFileSync(target, 'utf8'), 'second');
  assert.equal((await x.op({ ...args, destination: 'bad.json' })).status, 400);
  assert.equal((await x.op({ ...args, destination: args.path })).status, 400);
  assert.equal((await x.op({ ...args, zone: 'workspace' })).status, 400);
  assert.equal((await x.op({ ...args, source_node: 'other' })).status, 400);
  assert.ok(!fs.existsSync(path.join(x.reports, 'bad.json')));
});

test('a report grant rejects replaced roots, project folders, links and out of scope files', async t => {
  const x = await setup(t, true, 'default');
  for (const candidate of [x.repo, x.root, x.temp]) assert.equal((await x.choose({ decision: 'approve', path: candidate })).status, 403);
  const granted = await x.choose({ decision: 'approve', path: x.reports });
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  fs.symlinkSync(x.repo, path.join(x.reports, 'other'), process.platform === 'win32' ? 'junction' : 'dir');
  const write = file => x.op({ action: 'write', zone: 'output', path: file, text: 'report' });
  for (const file of ['../other.txt', 'x/.git/secret.md', 'other/README.md', 'x/script.ps1', '.env', 'a/secret.json']) {
    assert.equal((await write(file)).status, 403, file);
  }
  const copy = { action: 'copy', zone: 'output', path: 'input.md', destination: 'copy.md' };
  assert.equal((await write(copy.path)).status, 200);
  for (const file of ['../other.txt', 'other/README.md', 'draft.ps1', '.env']) {
    assert.equal((await x.op({ ...copy, path: file })).status, 403, file);
    assert.equal((await x.op({ ...copy, destination: file })).status, 403, file);
  }
  assert.ok(!fs.existsSync(path.join(x.reports, copy.destination)));
  assert.equal(fs.existsSync(path.join(x.reports, 'x')), false);
  assert.equal(gitIn(x.repo, 'diff', 'HEAD', '--', 'README.md'), '');
  fs.renameSync(x.reports, path.join(x.root, 'previous'));
  fs.mkdirSync(x.reports);
  assert.equal((await x.op(copy)).status, 409);
  assert.equal((await write('report.md')).status, 409);
  assert.equal(fs.readdirSync(x.reports).length, 0);
  assert.equal((await x.op({ zone: 'temp', action: 'write', path: 'fallback.md', text: 'still available' })).status, 200);
});

test('a planned writer writes only its exact shared output without creating a shadow directory in its worktree', async t => {
  const x = await setup(t, true, 'default');
  const planned = await x.submit('Prepare a report #hang 60000');
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  const controls = '/api/sessions/' + x.owner + '/plan-actions';
  const offer = (await x.api('GET', controls)).body;
  assert.ok(!offer.canRetire && !offer.retryable.length);
  assert.equal((await x.api('POST', controls, { action: 'retire', planId: planned.body.id,
    revision: offer.revision, turn: offer.turn })).status, 409);
  const member = await waitFor(async () => (await x.state()).sessions.find(s => s.parentId === x.owner && s.pid));
  assert.equal((await x.choose({ decision: 'approve', path: x.reports }, member.id)).status, 403);
  assert.equal((await x.choose({ decision: 'approve', path: x.reports })).status, 200);
  const area = await x.op({ action: 'areas' }, member.id);
  assert.deepEqual(area.body.output?.writePaths, ['a/report.md'], JSON.stringify(area.body));
  const write = (file, id = member.id) => x.op({ action: 'write', zone: 'output', path: file, text: 'complete' }, id);
  const copy = (file, id = member.id) => x.op({ action: 'copy', zone: 'output', path: 'source.md', destination: file }, id);
  assert.equal((await write('source.md', x.owner)).status, 200);
  assert.equal((await copy('a/report.md', x.owner)).status, 403);
  assert.equal((await copy('b/report.md')).status, 403);
  assert.equal((await write('a/report.md', x.owner)).status, 403);
  assert.equal((await write('b/report.md')).status, 403);
  assert.equal((await copy('reports/a/report.md')).status, 200);
  assert.equal(fs.readFileSync(path.join(x.reports, 'a/report.md'), 'utf8'), 'complete');
  assert.ok(!fs.existsSync(path.join(member.cwd, 'reports')));
  assert.equal((await write('SUMMARY.md', x.owner)).status, 200);
  assert.equal((await x.tool(member.id, 'manage_chats', { action: 'list' })).status, 403);
  const finish = () => x.tool(member.id, 'worker_done', { status: 'done', attemptId: member.plan.attemptId, criteria: ['report'], summary: 'report saved' });
  fs.writeFileSync(path.join(x.reports, 'a/report.md'), 'changed externally');
  assert.equal((await finish()).status, 409);
  const reread = await x.op({ action: 'read', path: 'a/report.md', zone: 'output' }, member.id);
  assert.equal(reread.body.content, 'changed externally');
  const accepted = await finish();
  assert.equal(accepted.body.state, 'accepted', JSON.stringify(accepted.body));
  assert.equal((await x.tool(x.owner, 'plan_status', {})).body.nodes[0].state, 'accepted');
  assert.equal((await write('a/report.md')).status, 409);
});

test('a full-access step can save supplementary files and prove them with its report', async t => {
  const x = await setup(t);
  assert.equal((await x.choose({ decision: 'approve', path: x.reports })).status, 200);
  assert.equal((await x.submit('Prepare a report #hang 60000')).status, 200);
  const member = await waitFor(async () => (await x.state()).sessions.find(s => s.parentId === x.owner && s.pid));
  const write = (file, text) => x.op({ action: 'write', zone: 'output', path: file, text }, member.id);
  const done = () => x.tool(member.id, 'worker_done', { status: 'done', attemptId: member.plan.attemptId, criteria: ['report'], summary: 'saved' });
  const missing = await done();
  assert.equal(missing.status, 409);
  assert.match(missing.body.error, /report\.md/);
  assert.equal((await x.tool(x.owner, 'plan_status', {})).body.nodes[0].state, 'running');
  assert.equal((await write('a/report.md', 'See validation/original.json')).status, 200);
  const raw = JSON.stringify({ findings: ['example'.repeat(14000)] });
  const evidence = await write('a/validation/original.json', raw);
  assert.equal(evidence.status, 200, JSON.stringify(evidence.body));
  const output = path.join(x.reports, 'a/validation/original.json');
  assert.equal(fs.readFileSync(output, 'utf8'), raw);
  fs.writeFileSync(output, '{}');
  assert.equal((await done()).status, 409);
  fs.writeFileSync(output, raw);
  const accepted = await done();
  assert.equal(accepted.body.state, 'accepted', JSON.stringify(accepted.body));
  assert.equal(accepted.body.verifiedFiles, 2);
});

test('a dependent reviewer reads accepted output versions, including supplementary files, without choosing a folder', async t => {
  const gate = reportGate(t);
  const x = await setup(t, true, 'auto', false, gate.command);
  const workspaceId = (await x.state()).workspaces.find(w => w.isGit).id;
  const report = 'reports/a/report.md', raw = 'reports/validation/data.json';
  const plan = await x.tool(x.owner, 'submit_plan', { scopeFromNodes: true, nodes: [
    { id: 'writer', workspaceId, access: 'write', writePaths: [report], goal: 'Prepare result #await-local-report', acceptance: ['report'] },
    { id: 'review', workspaceId, access: 'read', teamRole: 'reviewer', dependencies: ['writer'],
      goal: 'Verify the report #hang 30000', acceptance: ['checked'] },
  ] });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const member = id => waitFor(async () => (await x.state()).sessions.find(s => s.plan?.nodeId === id && s.pid));
  const finish = (s, criterion) => x.tool(s.id, 'worker_done', { status: 'done', attemptId: s.plan.attemptId,
    criteria: [criterion], summary: 'confirmed' });
  const author = await member('writer');
  for (const [file, text] of [[report, 'checked'], [raw, '{"count":8}']]) {
    assert.equal((await x.op({ action: 'write', path: file, text }, author.id)).status, 200);
  }
  const done = await finish(author, 'report');
  assert.equal(done.body.state, 'accepted', JSON.stringify(done.body));
  assert.equal(done.body.verifiedFiles, 2);
  gate.release();
  const reviewer = await member('review');
  const op = (action, file, args = {}) => x.op({ action, zone: 'output', path: file, ...args }, reviewer.id);
  fs.writeFileSync(path.join(x.reports, 'private.txt'), 'unrelated');
  assert.deepEqual((await op('list', 'reports')).body.entries.map(e => e.name).sort(), ['a', 'validation']);
  assert.equal((await op('read', report)).body.content, 'checked');
  assert.equal((await op('stat', raw)).body.state, 'ok');
  assert.equal((await op('read', 'reports/private.txt')).status, 403);
  assert.equal((await op('write', report, { text: 'wrong' })).status, 403);
  fs.writeFileSync(path.join(x.root, raw), '{}');
  assert.equal((await op('read', raw)).status, 409);
  fs.writeFileSync(path.join(x.root, raw), '{"count":8}');
  assert.equal((await finish(reviewer, 'checked')).body.state, 'accepted');
  assert.ok(!(await x.session(x.owner)).outputProposal);
});

test('stat and verify_files confirm a native output without retransmitting a large file', async t => {
  const x = await setup(t);
  const workspaceId = (await x.state()).workspaces.find(w => w.isGit).id;
  const paths = ['reports/a/report.md', 'reports/raw/observations.json'];
  const plan = await x.tool(x.owner, 'submit_plan', { scopeFromNodes: true, nodes: [{
    id: 'writer', workspaceId, access: 'write', writePaths: paths, goal: 'Create results #hang 30000', acceptance: ['checked'],
  }] });
  assert.equal(plan.status, 200);
  const worker = await waitFor(async () => (await x.state()).sessions.find(s => s.plan?.nodeId === 'writer' && s.pid));
  const report = 'review '.repeat(28000);
  for (const [file, text] of [[paths[0], report], [paths[1], '{"seen":true}']]) {
    const target = path.join(x.root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  const stat = await x.op({ action: 'stat', zone: 'output', path: paths[0] }, worker.id);
  assert.equal(stat.body.state, 'ok');
  assert.equal(stat.body.content, undefined);
  const verified = await x.op({ action: 'verify_files', zone: 'output', path: 'reports/raw' }, worker.id);
  assert.equal(verified.body.entries[0].state, 'ok');
  const done = await x.tool(worker.id, 'worker_done', { status: 'done', attemptId: worker.plan.attemptId, criteria: ['checked'], summary: 'ready' });
  assert.equal(done.body.state, 'accepted', JSON.stringify(done.body));
  assert.equal(done.body.verifiedFiles, 2);
});

test('the next assignment can recover a declared report left in a failed worktree without altering it', async t => {
  const x = await setup(t);
  const submitted = await x.submit('Prepare report #fail');
  assert.equal(submitted.status, 200);
  const previous = await waitFor(async () => {
    const node = (await x.tool(x.owner, 'plan_status', {})).body.nodes[0];
    return node.retryable && node;
  });
  const worker = await x.session(previous.sessionId);
  const file = 'reports/a/report.md';
  const original = path.join(worker.cwd, file);
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, 'prior report');
  const recover = { action: 'export', source_node: 'writer', source_attempt: worker.plan.attemptId,
    path: file, zone: 'output', destination: file };
  const saved = await x.op(recover);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.sourceZone, 'worktree');
  assert.equal(fs.readFileSync(path.join(x.root, file), 'utf8'), 'prior report');
  assert.equal(fs.readFileSync(original, 'utf8'), 'prior report');
  assert.equal((await x.op(recover)).body.unchanged, true);
  assert.equal((await x.op({ ...recover, path: 'README.md' })).status, 403);
  assert.equal((await x.op({ ...recover, source_attempt: 'wrong' })).status, 409);
  assert.equal((await x.op({ ...recover, source_node: 'other' })).status, 403);
  assert.equal((await x.tool(x.owner, 'plan_status', {})).body.nodes[0].state, 'failed');
});

test('a read-only contributor can share supplementary outputs with a dependent reviewer', async t => {
  const gate = reportGate(t);
  const x = await setup(t, true, 'auto', false, gate.command);
  const workspaceId = (await x.state()).workspaces.find(w => w.isGit).id;
  const created = await x.tool(x.owner, 'submit_plan', { scopeFromNodes: true, nodes: [
    { id: 'inspect', workspaceId, access: 'read', goal: 'Read contract #await-local-report', acceptance: ['collected'] },
    { id: 'review', workspaceId, access: 'read', teamRole: 'reviewer', dependencies: ['inspect'],
      goal: 'Check the result #hang 30000', acceptance: ['reviewed'] },
  ] });
  assert.equal(created.status, 200);
  const member = id => waitFor(async () => (await x.state()).sessions.find(s => s.plan?.nodeId === id && s.pid));
  const reader = await member('inspect');
  const input = { action: 'write', zone: 'output', path: 'reports/a/out.json', text: '{"lines":42}' };
  assert.equal((await x.op(input, reader.id)).status, 200);
  const done = await x.tool(reader.id, 'worker_done', { status: 'done', attemptId: reader.plan.attemptId, criteria: ['collected'], summary: 'collected' });
  assert.equal(done.body.state, 'accepted', JSON.stringify(done.body));
  gate.release();
  const reviewer = await member('review');
  assert.equal((await x.op({ action: 'read', zone: 'output', path: input.path }, reviewer.id)).body.content, input.text);
  assert.equal((await x.op(input, reviewer.id)).status, 403);
});

test('a missing report triggers a single correction that names the exact file and preserves the attempt', async t => {
  const x = await setup(t, true, 'auto', true);
  assert.equal((await x.submit('Inspect and write the result #hang 1400')).status, 200);
  const writer = await waitFor(async () => (await x.state()).sessions.find(s => s.parentId === x.owner && s.pid));
  const first = await x.tool(writer.id, 'worker_done', { status: 'done', attemptId: writer.plan.attemptId, criteria: ['report'], summary: 'ready' });
  assert.equal(first.status, 409);
  const node = await waitFor(async () => {
    const n = (await x.tool(x.owner, 'plan_status', {})).body.nodes[0];
    return n.state === 'blocked' && n;
  }, { what: 'bounded correction' });
  const history = (await x.api('GET', '/api/sessions/' + writer.id + '/messages')).body;
  const retries = history.filter(m => m.from === 'harness' && m.kind === 'user' && m.turn > 1);
  assert.equal(retries.length, 1);
  assert.match(retries[0].text, /reports\/a\/report\.md/);
  assert.match(node.reason, /reports\/a\/report\.md/);
  assert.equal(node.sessionId, writer.id);
});

test('a scheduler notice for an idle writer can wake its lead to retry that step before the plan settles', async t => {
  const agent = new URL('../scripts/mock-agent.js', import.meta.url).href;
  const command = [process.execPath, '--input-type=module', '-e',
    `if (process.argv.some(arg => arg.includes('завершён без worker_done. Исполнитель'))) await new Promise(resolve => setTimeout(resolve, 20000));
     await import(${JSON.stringify(agent)});`, '--', 'mock-agent'];
  const x = await setup(t, false, 'auto', false, command);
  const workspaceId = (await x.state()).workspaces.find(w => w.isGit).id;
  const nodes = [
    { id: 'writer', workspaceId, access: 'write', writePaths: ['reports/a/report.md'],
      goal: 'Create a report', acceptance: ['report'] },
    { id: 'other', workspaceId, access: 'read', goal: 'Check independently #hang 30000', acceptance: ['checked'] },
  ];
  const created = await x.tool(x.owner, 'submit_plan', { nodes, scopeFromNodes: true });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const history = async () => (await x.api('GET', '/api/sessions/' + x.owner + '/messages')).body;
  const status = async () => (await x.tool(x.owner, 'plan_status', {})).body;
  const before = await waitFor(async () => {
    const plan = await status();
    if (!plan.nodes[0].retryable || plan.nodes[1].state !== 'running') return;
    if ((await history()).some(m => m.agentMessage?.subtype === 'blocking_finding') && (await x.session(x.owner)).pid) return plan;
  }, { what: 'the internal notice about the missing report', timeout: 17000 });
  assert.ok(!before.settledAt);
  assert.equal(before.nodes[0].canMessage, false);
  assert.deepEqual(before.retry?.node_ids, ['writer']);
  const retry = revision => x.tool(x.owner, 'retry_plan_nodes', { revision, node_ids: ['writer'] });
  const result = await retry(before.revision);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.revision, 2);
  assert.equal(result.body.nodes[1].attemptId, before.nodes[1].attemptId);
  assert.equal((await history()).filter(m => m.kind === 'user' && m.from === 'user').length, 1);
  await waitFor(async () => (await status()).nodes[0].state === 'blocked');
  assert.equal((await retry(2)).status, 403);
});

test('an interim worker report lets the lead retry that failure while another assignment runs', async t => {
  // Give the lead time to inspect the failed step during a report-driven turn.
  const agent = new URL('../scripts/mock-agent.js', import.meta.url).href;
  const command = [process.execPath, '--input-type=module', '-e',
    `if (process.argv.some(arg => arg.includes('mock failure'))) await new Promise(resolve => setTimeout(resolve, 20000));
     await import(${JSON.stringify(agent)});`, '--', 'mock-agent'];
  const x = await setup(t, false, 'auto', false, command);
  const workspaceId = (await x.state()).workspaces.find(w => w.isGit).id;
  const nodes = [
    { id: 'writer', workspaceId, access: 'write', writePaths: ['reports/a/report.md'],
      goal: 'Create report #fail', acceptance: ['report'] },
    { id: 'other', workspaceId, access: 'read', goal: 'Check independently #hang 30000', acceptance: ['checked'] },
    { id: 'review', workspaceId, access: 'read', teamRole: 'reviewer', dependencies: ['writer', 'other'],
      goal: 'Review both', acceptance: ['reviewed'] },
  ];
  const created = await x.tool(x.owner, 'submit_plan', { nodes, scopeFromNodes: true });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const history = async () => (await x.api('GET', '/api/sessions/' + x.owner + '/messages')).body;
  const status = async () => (await x.tool(x.owner, 'plan_status', {})).body;
  const before = await waitFor(async () => {
    const plan = await status();
    if (!plan.retry?.node_ids.includes('writer') || plan.nodes[1].state !== 'running') return;
    if ((await history()).some(m => m.agentMessage?.subtype === 'dependency_result') && (await x.session(x.owner)).pid) return plan;
  }, { what: 'coordinator processing the failed worker report' });
  assert.ok(!before.settledAt);
  const retry = revision => x.tool(x.owner, 'retry_plan_nodes', { revision, node_ids: ['writer'] });
  const result = await retry(before.revision);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.revision, 2);
  assert.equal(result.body.nodes[1].sessionId, before.nodes[1].sessionId);
  assert.equal(result.body.nodes[2].state, 'pending');
  assert.equal((await history()).filter(m => m.kind === 'user' && m.from === 'user').length, 1);
  // After replacement, the old sender's receipt no longer describes the active attempt.
  await waitFor(async () => (await status()).nodes[0].state === 'failed');
  assert.equal((await retry(2)).status, 403);
});

test('full-access coordinator retries remaining work from an answered question in the same assignment', async t => {
  const x = await setup(t, false);
  const submitted = await x.submit('Collect the report #fail');
  assert.equal(submitted.status, 200);
  await waitFor(async () => {
    const owner = await x.session(x.owner);
    return owner.orchestrationPlan?.settledAt && owner.status === 'idle' && !owner.turnClosing;
  });
  const q = (await x.tool(x.owner, 'ask', { question: 'Continue the assignment?', answer_authority: 'user' })).body;
  assert.ok(q.questionId, JSON.stringify(q));
  const answered = await x.api('POST', '/api/sessions/' + x.owner + '/answer', {
    questionId: q.questionId, expectedTurn: q.expectedTurn, answer: 'Заверши задачу #hang 20000' });
  assert.equal(answered.status, 200);
  await waitFor(async () => (await x.session(x.owner)).pid);
  const retry = await x.tool(x.owner, 'retry_plan_nodes', { revision: 1, node_ids: ['writer'] });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.revision, 2);
});

for (const removed of [true, false]) test('plan retry after worker ' + (removed ? 'deletion' : 'archival') + ' uses a fresh tree without losing previous files', async t => {
  const x = await setup(t);
  const submitted = await x.submit('Prepare a report #fail');
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const plan = async () => (await x.tool(x.owner, 'plan_status', {})).body;
  const prior = await waitFor(async () => { const n = (await plan()).nodes[0]; return n.retryable && n; }, { what: 'terminal worker' });
  const worker = await x.session(prior.sessionId);
  const file = path.join(worker.cwd, 'report-proof.txt');
  fs.writeFileSync(file, 'previous result');
  const target = '/api/sessions/' + worker.id;
  const response = removed ? await x.api('DELETE', target) : await x.api('PATCH', target, { archived: true });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const stopped = await plan();
  assert.equal(stopped.nodes[0].canMessage, false);
  assert.equal(stopped.nodes[0].retryable, true, JSON.stringify(stopped.nodes[0]));
  const args = { revision: stopped.revision, node_ids: ['writer'] };
  const again = await x.tool(x.owner, 'retry_plan_nodes', args);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  const next = await waitFor(async () => {
    const n = (await plan()).nodes[0];
    if (n.state === 'blocked') throw new Error(n.reason);
    return n.sessionId && n.state === 'failed' && n;
  }, { what: 'replacement writer' });
  assert.notEqual(next.sessionId, prior.sessionId);
  assert.equal(next.taskId, prior.taskId);
  assert.notEqual((await x.session(next.sessionId)).cwd, worker.cwd);
  assert.equal(fs.readFileSync(file, 'utf8'), 'previous result');
  assert.equal((await x.tool(x.owner, 'retry_plan_nodes', args)).status, 409);
});

test('retry_plan_nodes reuses an existing scoped task and refuses stale or recursive replay', async t => {
  const x = await setup(t);
  const submitted = await x.submit('Collect the report #fail');
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const plan = async () => (await x.tool(x.owner, 'plan_status', {})).body;
  const current = await waitFor(async () => { const n = (await plan()).nodes[0]; return n.retryable && n; }, { what: 'terminal worker' });
  assert.equal(current.canMessage, false);
  const retry = revision => x.tool(x.owner, 'retry_plan_nodes', { revision, node_ids: ['writer'] });
  const accepted = await retry(1);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.revision, 2);
  assert.equal((await retry(1)).status, 409);
  const next = await waitFor(async () => {
    const n = (await plan()).nodes[0];
    if (n.state === 'blocked') throw new Error(n.reason);
    return n.sessionId && n.state === 'failed' && n;
  });
  assert.equal(current.taskId, next.taskId);
  assert.notEqual(current.sessionId, next.sessionId);
  assert.deepEqual(current.writePaths, next.writePaths);
  assert.equal((await retry(2)).status, 409);
});

test('a finished plan can be retried from its own chat without a provider turn, then retired without deleting files or marking steps accepted', async t => {
  const x = await setup(t, false);
  const started = (await x.submit('Prepare separate report #fail')).body;
  const pathFor = '/api/sessions/' + x.owner + '/plan-actions';
  const inspect = async () => (await x.api('GET', pathFor)).body;
  const choose = async (action, changes = {}) => x.api('POST', pathFor, { action, planId: started.id, revision: 1,
    turn: (await x.session(x.owner)).turnCount, ...changes });
  await waitFor(async () => (await x.tool(x.owner, 'plan_status', {})).body.nodes[0].retryable);
  await waitFor(async () => (await inspect()).canRetire, { what: 'terminal plan with idle coordinator' });
  const get = async () => (await x.tool(x.owner, 'plan_status', {})).body;
  const first = (await get()).nodes[0];
  const worker = await x.session(first.sessionId);
  const old = path.join(worker.cwd, 'keep.txt');
  fs.writeFileSync(old, 'keep');
  const prior = await x.session(x.owner);
  const taskId = prior.taskId;
  assert.equal((await x.api('DELETE', '/api/sessions/' + worker.id)).status, 200);
  const eligible = await inspect();
  assert.equal(eligible.planId, started.id);
  assert.deepEqual(eligible.retryable, ['writer'], JSON.stringify(eligible));
  assert.equal(eligible.canRetire, true, JSON.stringify(eligible));
  assert.equal((await choose('retry', { nodeIds: ['missing'] })).status, 409);
  assert.equal((await choose('retry', { nodeIds: ['writer'], revision: 99 })).status, 409);
  assert.equal((await choose('retire', { planId: 'stale' })).status, 409);
  const res = await choose('retry', { nodeIds: ['writer'] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await choose('retry', { nodeIds: ['writer'] })).status, 409);
  const next = await waitFor(async () => {
    const plan = await get();
    if (plan.nodes[0].state === 'blocked') throw Error(JSON.stringify(plan.nodes[0]));
    return plan.revision === 2 && plan.nodes[0].state === 'failed' && plan.nodes[0];
  }, { what: 'direct retry' });
  assert.equal(next.taskId, first.taskId);
  assert.notEqual(next.sessionId, first.sessionId);
  assert.equal(fs.readFileSync(old, 'utf8'), 'keep');
  await waitFor(async () => (await inspect()).canRetire);
  const result = await choose('retire', { revision: 2 });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal((await get()).hasPlan, false);
  const released = await x.session(x.owner);
  assert.ok(!released.orchestrationPlan && !released.workRoute.planId && !released.taskId);
  assert.equal(released.lastTeamPlan.accepted, 0);
  assert.equal(released.lastTeamPlan.taskId, taskId);
  assert.equal(released.lastTeamPlan.revision, 2);
  assert.ok(!(await x.state()).tasks.some(row => row.id === prior.assignmentId));
  assert.ok(await x.session(next.sessionId));
  assert.equal(fs.readFileSync(old, 'utf8'), 'keep');
  const newPlan = await x.submit('A different assignment #fail');
  assert.equal(newPlan.status, 200, JSON.stringify(newPlan.body));
  assert.notEqual(newPlan.body.id, started.id);
  assert.equal((await choose('retire', { revision: 2 })).status, 409);
});

test('a tracking card assigned to multiple worktrees does not lock a settled coordinator after deleting its workers', async t => {
  const x = await setup(t, false);
  const extra = makeRepo(path.join(x.root, 'second'));
  const added = await x.api('POST', '/api/workspaces', { path: extra });
  assert.equal(added.status, 200);
  const nodes = (await x.state()).workspaces.filter(w => w.isGit).map((w, i) => ({
    id: 'step' + i, goal: 'Inspect #fail', workspaceId: w.id, access: 'write', acceptance: ['report'],
    writePaths: ['reports/' + i + '.md'],
  }));
  const submitted = await x.tool(x.owner, 'submit_plan', { nodes, scopeFromNodes: true });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const pathFor = '/api/sessions/' + x.owner + '/plan-actions';
  const choice = await waitFor(async () => {
    const offer = (await x.api('GET', pathFor)).body;
    return offer.canRetire && offer.retryable.length === 2 && offer;
  }, { what: 'multi-project plan controls', timeout: 24000 });
  const current = (await x.session(x.owner)).orchestrationPlan;
  for (const n of current.nodes) assert.equal((await x.api('DELETE', '/api/sessions/' + n.sessionId)).status, 200);
  const latest = (await x.api('GET', pathFor)).body;
  assert.deepEqual(latest.retryable, ['step0', 'step1']);
  assert.equal(latest.canRetire, true);
  assert.equal(latest.trackingTaskId, choice.trackingTaskId);
  const retire = { action: 'retire', planId: current.id, revision: current.revision, turn: latest.turn };
  assert.equal((await x.api('POST', pathFor, { ...retire, turn: latest.turn - 1 })).status, 409);
  assert.equal((await x.api('POST', pathFor, retire)).body.state, 'retired');
  assert.equal((await x.api('POST', pathFor, retire)).body.duplicate, true);
  assert.equal((await x.session(x.owner)).turnCount, latest.turn);
  const request = async text => {
    const before = (await x.session(x.owner)).turnCount;
    const sent = await x.api('POST', '/api/sessions/' + x.owner + '/messages', { text, clientMessageId: 'message-' + before });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await waitFor(async () => {
      const current = await x.session(x.owner);
      return current.turnCount > before && current.status === 'idle' && !current.turnClosing;
    });
    return (await x.tool(x.owner, 'plan_status', {})).body;
  };
  const question = await request('Что уже сделано?');
  assert.equal(question.hasPlan, false);
  assert.equal(question.nextAction, undefined);
  const next = await request('Продолжи');
  assert.equal(next.executionMode, 'team', JSON.stringify(next));
  assert.equal(next.nextAction, 'submit_plan');
  assert.equal(next.hasPlan, false);
  assert.equal((await x.state()).sessions.filter(s => s.parentId === x.owner).length, 0);
  const resumed = await x.tool(x.owner, 'submit_plan', { nodes: nodes.map(n => ({ ...n, goal: 'Verify remaining files #hang 30000' })), scopeFromNodes: true });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.notEqual(resumed.body.id, current.id);
  const writers = await waitFor(async () => {
    const workers = (await x.state()).sessions.filter(s => s.parentId === x.owner && s.pid);
    return workers.length === 2 && workers;
  }, { what: 'new independent writers after a short continuation', timeout: 24000 });
  assert.equal(new Set(writers.map(w => w.workspaceId)).size, 2);
});
