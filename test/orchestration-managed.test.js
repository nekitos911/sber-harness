import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { autoApprove } from '../server/acp.js';
import { startServer } from '../server/index.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { candidateEvidence, parentBaseline } from '../server/orchestration-evidence.js';
import { git } from '../server/git.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('ACP automatically selects only a known one-time approval, never a question', () => {
  const options = [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' }];
  assert.equal(autoApprove({ toolCall: { fullAccess: true }, options }).optionId, 'once');
  assert.equal(autoApprove({ toolCall: { fullAccess: true }, options: [options[0]] }), null);
  assert.equal(autoApprove({ toolCall: { fullAccess: true, rawInput: { questions: ['?'] } }, options }), null);
  const recovery = (toolName) => autoApprove({ recoveryOnly: true, toolCall: { fullAccess: true, _meta: { serverId: 'harness', toolName } }, options });
  assert.equal(recovery('mcp__harness__read_chat_history')?.optionId, 'once');
  assert.equal(recovery('mcp__harness__worker_done'), null);
});

test('parent fingerprint detects index, unstaged and untracked changes without rewriting them', async () => {
  const root = tmpDir();
  try {
    const repo = makeRepo(path.join(root, 'repo'));
    const clean = await candidateEvidence(repo);
    assert.equal(await parentBaseline(repo), clean.head);
    const tracked = path.join(repo, 'README.md');
    fs.writeFileSync(tracked, 'staged');
    await git(repo, ['add', 'README.md']);
    const staged = await candidateEvidence(repo);
    fs.appendFileSync(tracked, ' unstaged');
    const unstaged = await candidateEvidence(repo);
    fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked');
    const dirty = await candidateEvidence(repo);
    assert.equal(new Set([clean, staged, unstaged, dirty].map((e) => e.fingerprint)).size, 4);
    await assert.rejects(parentBaseline(repo), { status: 409 });
    assert.equal((await git(repo, ['show', ':README.md'])).stdout, 'staged');
    assert.equal(fs.readFileSync(tracked, 'utf8'), 'staged unstaged');
    assert.equal(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8'), 'untracked');
  } finally { rmrf(root); }
});

test('a nested repository and its linked checkout participate in the parent review snapshot', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const repo = makeRepo(path.join(root, 'parent'));
  const fingerprint = async () => (await candidateEvidence(repo)).fingerprint;
  const empty = await fingerprint();
  const nested = makeRepo(path.join(repo, 'nested repo'));
  const linked = path.join(repo, 'linked copy');
  await git(nested, ['worktree', 'add', '-q', '-b', 'review', linked]);
  const clean = await fingerprint();
  assert.notEqual(clean, empty);
  assert.equal(await fingerprint(), clean);
  fs.appendFileSync(path.join(nested, 'README.md'), 'edit');
  const dirty = await fingerprint();
  await git(nested, ['add', '--', 'README.md']);
  const staged = await fingerprint();
  fs.appendFileSync(path.join(linked, 'README.md'), 'other edit');
  const changed = await fingerprint();
  fs.writeFileSync(path.join(linked, 'notes.txt'), 'draft');
  const added = await fingerprint();
  fs.writeFileSync(path.join(linked, 'notes.txt'), 'other');
  const modified = await fingerprint();
  assert.equal(new Set([clean, dirty, staged, changed, added, modified]).size, 6);
  assert.equal((await git(repo, ['diff', '--cached', '--name-only'])).stdout, '');
  assert.equal((await git(nested, ['show', ':README.md'])).stdout.endsWith('edit'), true);
});

test('a nested worktree whose owner is outside the project cannot extend the snapshot boundary', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const repo = makeRepo(path.join(root, 'parent'));
  const outside = makeRepo(path.join(root, 'other'));
  await git(outside, ['worktree', 'add', '-q', '-b', 'review', path.join(repo, 'linked')]);
  await assert.rejects(candidateEvidence(repo), /границы вложенного репозитория/);
});

test('a shared-folder read and dependent review work with an unrelated nested repository', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'project'));
  const nested = makeRepo(path.join(repo, 'nested'));
  await git(nested, ['worktree', 'add', '-q', '-b', 'other', path.join(repo, 'other')]);
  const h = await startTestServer({ workspaces: { root, repos: [repo] } });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const workspaceId = (await state()).workspaces.find(ws => ws.path === repo).id;
  const { body: lead } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: root,
    prompt: 'Check the project #hang 60000' });
  const nodes = ['server', 'ui', 'review'].map(id => ({
    id, workspaceId, access: 'read', goal: 'Read project\n#done inspected', acceptance: ['inspected'],
    ...(id === 'review' && { teamRole: 'reviewer', dependencies: ['server', 'ui'] }),
  }));
  const response = await h.api('POST', '/api/agent/submit_plan', { nodes }, { 'x-harness-session': lead.id });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const plan = await waitFor(async () => {
    const p = (await state()).sessions.find(s => s.id === lead.id).orchestrationPlan;
    return p?.settledAt && p;
  }, { timeout: 30000, what: 'review in the parent repository' });
  assert.deepEqual(plan.nodes.map(n => n.state), ['accepted', 'accepted', 'accepted'], JSON.stringify(plan.nodes));
});

test('HTTP plan: one writer is admitted after its check and review, then the dependent is dispatched', async () => {
  const root = tmpDir();
  const h = await startTestServer({
    agents: { mock: { exitGraceMs: 20000 } },
    orchestration: { review: { promptTemplate: '#reviewer round={round} approve-at=1' } },
  });
  try {
    const repo = makeRepo(path.join(root, 'repo'));
    const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
    const c = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
    const headers = { 'x-harness-session': c.id };
    assert.equal((await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [ws.id]: 'node -e "0"' } } })).status, 200);
    const nodes = [
      { id: 'writer', goal: 'Implementation #done implementation evidence #linger', access: 'write', workspaceId: ws.id, acceptance: ['checks'] },
      { id: 'reader', goal: 'Verify #slow #done reviewed', access: 'read', workspaceId: ws.id, acceptance: ['snapshot verified'], dependencies: ['writer'] },
    ];
    const send = () => h.api('POST', '/api/agent/submit_plan', { nodes }, headers);
    const [one, two] = await Promise.all([send(), send()]);
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(two.status, 200, JSON.stringify(two.body));
    assert.equal(one.body.id, two.body.id);
    const accepted = await waitFor(async () => {
      const current = (await h.api('POST', '/api/agent/plan_status', {}, headers)).body;
      return current.nodes[0].state === 'accepted' && current;
    }, { timeout: 15000, what: 'writer accepted' });
    const writer = (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === accepted.nodes[0].sessionId);
    assert.ok(writer.pid && writer.turnClosing, 'accepted writer still holds its process');
    assert.equal(accepted.nodes[1].state, 'pending');
    assert.equal(accepted.nodes[1].attemptId, undefined, 'the dependent has not consumed an attempt');
    assert.equal((await h.api('POST', '/api/sessions/' + writer.id + '/stop')).status, 200);
    const liveReader = await waitFor(async () => {
      const current = (await h.api('POST', '/api/agent/plan_status', {}, headers)).body;
      const session = (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === current.nodes[1].sessionId);
      return session?.mcpLease && { current, session };
    }, { timeout: 15000, what: 'reader has an active attempt' }).catch(async (error) => {
      const current = (await h.api('POST', '/api/agent/plan_status', {}, headers)).body;
      throw new Error(error.message + ': ' + JSON.stringify(current.nodes.map(({ id, state, reason, sessionId }) => ({ id, state, reason, sessionId }))));
    });
    const reader = liveReader.session.id;
    const token = deriveMcpToken(h.srv.token, reader, liveReader.session.mcpLease.id);
    const credentials = { 'x-harness-session': reader, 'x-harness-token': token };
    assert.equal((await h.api('POST', '/api/agent/whoami', {}, credentials)).status, 200);
    const denied = await h.api('POST', '/api/agent/task_update', { PRIVATE: 'untrusted' }, credentials);
    assert.deepEqual([denied.status, denied.body.code, denied.body.execution], [403, 'ACCESS_DENIED', 'not_executed']);
    assert.ok(!JSON.stringify(denied.body).includes('PRIVATE'));
    assert.equal((await h.api('POST', '/api/agent/task_update', { id: liveReader.current.nodes[0].taskId, status: 'done' }, credentials)).status, 403);
    assert.equal((await h.api('GET', '/api/state', undefined, credentials)).status, 401);
    assert.equal((await h.api('POST', '/api/agent/whoami', {}, { ...credentials, 'x-harness-session': c.id })).status, 401);
    const final = await waitFor(async () => {
      const r = (await h.api('POST', '/api/agent/plan_status', {}, headers)).body;
      return r?.settledAt && r;
    }, { timeout: 15000, what: 'plan settled' });
    assert.deepEqual(final.nodes.map((node) => [node.id, node.state, node.reason]), [['writer', 'accepted', null], ['reader', 'accepted', null]]);
    assert.equal(new Set(final.nodes.map((node) => node.sessionId)).size, 2);
    assert.equal((await h.api('POST', '/api/agent/worker_start', { spec: 'extra' }, headers)).status, 409);

    await waitFor(async () => (await h.api('POST', '/api/agent/whoami', {}, credentials)).status === 401, { what: 'reader attempt revoked' });
  } finally { await h.close(); rmrf(root); }
});


test('managed questions stay open through unrelated chat and settle by exact ID', async () => {
  const root = tmpDir();
  const h = await startTestServer();
  try {
    const repo = makeRepo(path.join(root, 'repo'));
    const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
    const c = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
    const other = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
    const headers = { 'x-harness-session': c.id };
    const plan = (await h.api('POST', '/api/agent/submit_plan', { nodes: [
      { id: 'research', goal: 'Check the contract #ask Which revision?|one|two', access: 'read', workspaceId: ws.id, acceptance: ['contract'] },
    ] }, headers)).body;
    assert.ok(plan.id);
    const question = await waitFor(async () => (await h.api('POST', '/api/agent/question_list', {}, headers)).body.find((q) => q.state === 'pending'));
    const tag = '/api/agent/answer_question';
    const body = { question_id: question.id, answer: 'Use revision two' };
    assert.equal((await h.api('POST', tag, body, { 'x-harness-session': other.id })).status, 403);
    await h.api('POST', '/api/sessions/' + question.sessionId + '/messages', { text: 'Unrelated status request' });
    assert.equal((await h.api('POST', '/api/agent/question_list', {}, headers)).body[0].state, 'pending');
    assert.equal((await h.api('POST', tag, body, headers)).status, 403);
    const result = await h.api('POST', tag, body);
    assert.deepEqual(result.body, { id: question.id, state: 'queued' });
    assert.equal((await h.api('POST', tag, body)).body.duplicate, true);
    assert.equal((await h.api('POST', tag, { ...body, answer: 'Changed' })).status, 409);
  } finally { await h.close(); rmrf(root); }
});

test('ACP delegates one in-scope read by exact ID and rejects an unrelated coordinator', async () => {
  const root = tmpDir();
  const h = await startTestServer({ agents: { acpscope: {
    launcher: 'mock', transport: 'acp', approvalMode: 'default', approvalModes: ['default', 'auto'],
    command: [process.execPath, path.join(process.cwd(), 'scripts', 'mock-acp-agent.js')],
  } } });
  try {
    const repo = makeRepo(path.join(root, 'repo'));
    const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
    const c = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpscope', cwd: repo })).body;
    const unrelated = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body;
    const headers = { 'x-harness-session': c.id };
    assert.equal((await h.api('POST', '/api/sessions/' + c.id + '/approval-delegation', { enabled: true })).status, 200);
    const plan = await h.api('POST', '/api/agent/submit_plan', { nodes: [
      { id: 'read', goal: 'Read one file #permread', access: 'read', workspaceId: ws.id, acceptance: ['read'] },
    ] }, headers);
    assert.equal(plan.status, 200);
    const approval = await waitFor(async () => (await h.api('POST', '/api/agent/approval_list', {}, headers)).body.find((p) => p.state === 'pending'));
    assert.equal(approval.scope, 'README.md');
    const endpoint = '/api/agent/resolve_approval';
    const body = { approval_id: approval.id, decision: 'allow_once' };
    assert.equal((await h.api('POST', endpoint, body, { 'x-harness-session': unrelated.id })).status, 403);
    assert.equal((await h.api('POST', endpoint, body, headers)).body.state, 'selected');
    assert.equal((await h.api('POST', endpoint, body, headers)).body.duplicate, true);
    await waitFor(async () => (await h.api('GET', '/api/sessions/' + approval.sessionId + '/messages')).body.some((m) =>
      m.kind === 'assistant' && m.text.includes('delegated option=once')));
  } finally { await h.close(); rmrf(root); }
});

test('projects-root handoff groups work in two registered repositories under one goal', async () => {
  const root = tmpDir();
  const projects = path.join(root, 'projects');
  fs.mkdirSync(projects);
  const a = makeRepo(path.join(projects, 'service-a'));
  const b = makeRepo(path.join(projects, 'service-b'));
  const h = await startTestServer({
    workspaces: { root: projects, repos: [a, b] },
    orchestration: { review: { promptTemplate: '#reviewer round={round} approve-at=1' } },
  });
  const state = async () => (await h.api('GET', '/api/state')).body;
  try {
    const input = 'Обнови общий контракт и проверь оба сервиса';
    const initial = await h.api('POST', '/api/handoff', { input });
    assert.equal(initial.status, 200);
    assert.equal(initial.body.session.atRoot, true);
    assert.equal(path.resolve(initial.body.session.cwd), path.resolve(projects));
    const sid = initial.body.session.id;
    const headers = { 'x-harness-session': sid };
    const ws = (await h.api('POST', '/api/agent/workspace_list', {}, headers)).body;
    const repos = [a, b].map((dir) => ws.find((w) => path.resolve(w.path) === path.resolve(dir)));
    assert.ok(repos.every(Boolean));
    const projectsByName = names => h.api('POST', '/api/agent/workspace_list', { names }, headers);
    assert.deepEqual((await projectsByName(['service-a'])).body, [repos[0]]);
    assert.deepEqual((await projectsByName(['service', 'service-a-api'])).body, []);
    assert.equal((await projectsByName([])).status, 400);
    const nodes = repos.map((repo, i) => ({
      id: 'service-' + i, goal: 'Update contract in ' + repo.name + ' #done updated', access: 'write', workspaceId: repo.id, acceptance: ['tested'],
    }));
    assert.equal((await h.api('PUT', '/api/settings', { checks: { byWorkspace: Object.fromEntries(repos.map((repo) => [repo.id, 'node -e "0"'])) } })).status, 200);
    assert.equal((await h.api('POST', '/api/agent/submit_plan', { nodes }, headers)).status, 200);
    await waitFor(async () => (await state()).sessions.find((s) => s.id === sid)?.orchestrationPlan?.settledAt,
      { timeout: 20000, what: 'multi-repo parent plan settled' });
    const final = await state();
    const parent = final.sessions.find((s) => s.id === sid);
    const children = parent.orchestrationPlan.nodes;
    assert.ok(parent.assignmentId && !parent.taskId);
    assert.equal(final.tasks.length, 0);
    assert.equal(children.length, 2);
    const records = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).tasks;
    assert.ok(children.every((n) => n.state === 'accepted' && records.find((t) => t.id === n.taskId)?.parentId === parent.assignmentId));
    for (const [i, child] of children.entries()) {
      const session = final.sessions.find((s) => s.id === child.sessionId);
      assert.equal(session.workspaceId, repos[i].id);
      assert.notEqual(path.resolve(session.cwd), path.resolve(repos[i].path));
      assert.ok(path.basename(path.dirname(session.cwd)).startsWith(path.basename(repos[i].path) + '-worktrees'));
    }
    await h.srv.close();
    const reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: {
      defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, integrations: { tasks: { enabled: false } }, agents: { mock: { modelsDiscovery: null } },
    } });
    try {
      const response = await fetch(reopened.url + '/api/agent/submit_plan', { method: 'POST', headers: {
        ...headers, 'x-harness-token': reopened.token, 'content-type': 'application/json',
      }, body: JSON.stringify({ nodes }) });
      assert.equal(response.status, 200);
      const recovered = await response.json();
      assert.equal(recovered.id, parent.orchestrationPlan.id);
      assert.deepEqual(recovered.nodes.map((node) => [node.state, node.sessionId]), children.map((node) => [node.state, node.sessionId]));
    } finally { await reopened.close(); }
  } finally { await h.close(); rmrf(root); }
});

test('two unrelated tasks cannot start writers in the same Git worktree', async () => {
  const root = tmpDir();
  const h = await startTestServer();
  try {
    const repo = makeRepo(path.join(root, 'repo'));
    const first = (await h.api('POST', '/api/tasks', { title: 'first writer #hang 3000' })).body;
    const second = (await h.api('POST', '/api/tasks', { title: 'second writer' })).body;
    const left = await h.api('POST', '/api/tasks/' + first.id + '/assign', { cwd: repo, worktree: 'current' });
    assert.equal(left.status, 200, JSON.stringify(left.body));
    const right = await h.api('POST', '/api/tasks/' + second.id + '/assign', { cwd: repo, worktree: 'current' });
    assert.equal(right.status, 409);
    assert.match(right.body.error, /дерево занято исполнителем/);
  } finally { await h.close(); rmrf(root); }
});

test('ACP recovery keeps the plan attempt and fences mutation until reconciliation', async () => {
  const root = tmpDir();
  const h = await startTestServer({ agents: { acpscope: {
    launcher: 'mock', transport: 'acp', approvalMode: 'default', approvalModes: ['default', 'auto'],
    command: [process.execPath, path.join(process.cwd(), 'scripts', 'mock-acp-agent.js')],
  } } });
  try {
    const repo = makeRepo(path.join(root, 'repo'));
    const ws = (await h.api('POST', '/api/workspaces', { path: repo })).body;
    const c = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpscope', cwd: repo })).body;
    const headers = { 'x-harness-session': c.id };
    const plan = await h.api('POST', '/api/agent/submit_plan', { nodes: [
      { id: 'read', goal: 'Inspect #terminate-managed', access: 'read', workspaceId: ws.id, acceptance: ['read'] },
      { id: 'later', goal: 'Continue', access: 'read', workspaceId: ws.id, acceptance: ['later'], dependencies: ['read'] },
    ] }, headers);
    assert.equal(plan.status, 200);
    const getPlan = async () => (await h.api('POST', '/api/agent/plan_status', {}, headers)).body;
    const held = await waitFor(async () => {
      const current = await getPlan();
      return current.nodes[0].reason === 'Нужна сверка ACP' && current;
    });
    const workerId = held.nodes[0].sessionId;
    assert.equal(held.nodes[1].state, 'pending');
    const worker = (await h.api('GET', '/api/state')).body.sessions.find((session) => session.id === workerId);
    const premature = { status: 'done', summary: 'wrong turn', attemptId: worker.plan.attemptId, criteria: ['read'] };
    assert.equal((await h.api('POST', '/api/agent/worker_done', premature, { 'x-harness-session': workerId })).status, 409);
    assert.equal((await h.api('POST', '/api/agent/worker_done', premature, {
      'x-harness-session': workerId, 'x-harness-token': deriveMcpToken(h.srv.token, workerId, 'previous-attempt'),
    })).status, 401);
    assert.equal((await h.api('POST', '/api/sessions/' + workerId + '/revive', {})).status, 200);
    const restored = await waitFor(async () => {
      const current = await getPlan();
      return /Сверка ACP завершена/.test(current.nodes[0].reason) && current;
    });
    assert.equal(restored.nodes[0].sessionId, workerId);
    assert.equal(restored.nodes[0].state, 'running');
    assert.equal(restored.nodes[1].state, 'pending');
    const continued = await h.api('POST', '/api/sessions/' + workerId + '/continue-in-new-chat', {});
    assert.equal(continued.status, 200);
    assert.equal(continued.body.id, workerId);
    assert.equal((await h.api('POST', '/api/sessions/' + workerId + '/continue-in-new-chat', { branch: true })).status, 400);
  } finally { await h.close(); rmrf(root); }
});

test('a new repository without configured checks does not fail solely because the setting is empty', async t => {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'fresh'));
  const h = await startTestServer({ workspaces: { repos: [repo] } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const ws = (await state()).workspaces.find((w) => w.isGit);
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const headers = { 'x-harness-session': owner };
  const accepted = await h.api('POST', '/api/agent/submit_plan', { nodes: [{ id: 'writer', goal: '#done verified', access: 'write', workspaceId: ws.id, acceptance: ['Keep TTL'] }] }, headers);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const worker = await waitFor(async () => (await state()).sessions.find((s) => s.parentId === owner && s.plan));
  await h.api('POST', '/api/agent/worker_done', { status: 'done', attemptId: worker.plan.attemptId, criteria: ['Keep TTL'], summary: 'Claim' }, { 'x-harness-session': worker.id });
  const plan = (await h.api('POST', '/api/agent/plan_status', {}, headers)).body;
  assert.doesNotMatch(plan.nodes[0].reason ?? '', /не настроена обязательная проверка/);
  assert.notEqual(plan.nodes[0].state, 'accepted', 'a prose-only claim has no evidence');
});
