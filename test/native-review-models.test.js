import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { gitIn, makeRepo, rmrf, tmpDir, waitFor } from './helpers.js';

const writer = 'Alpha-1';
const alternative = 'Beta-1';
const third = 'Gamma-1';
const finding = 'FIRST_REVIEW_PRIVATE_CONCLUSION';

async function setup(t, { models = [writer, alternative], actual = {}, risks = ['concurrency'], strict = false, planned = false, grades = {}, sharedReviewContext = false, reviewProfile = false } = {}) {
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'repo'));
  if (reviewProfile) {
    const profiles = path.join(repo, '.gigacode', 'agents');
    fs.mkdirSync(profiles, { recursive: true });
    fs.writeFileSync(path.join(profiles, 'ttl-specialist.md'), `---\nmodel: ${third}\napprovalMode: auto\n---\nInspect TTL boundaries as the configured specialist.\n`);
  }
  if (planned) {
    if (planned !== 'single') makeRepo(path.join(temp, 'consumer'));
    const profiles = path.join(repo, '.gigacode', 'agents');
    fs.mkdirSync(profiles, { recursive: true });
    fs.writeFileSync(path.join(profiles, 'file-worker.md'), '---\nname: file-worker\n---\nEdit files for the assigned task.\n');
    gitIn(repo, 'add', '-A');
    gitIn(repo, 'commit', '-qm', 'Fixture: local agent profile');
  }
  const dataDir = path.join(temp, 'data');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ agentMeta: {
    fixture: { catalog: { at: Date.now(), models: models.map(id => ({ id })) } },
  } }));
  const shim = path.join(temp, 'giga.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const configFile = path.join(temp, 'harness.config.json');
  fs.copyFileSync(new URL('../harness.config.json', import.meta.url), configFile);
  const fixture = path.join(temp, 'fixture.mjs');
  const log = path.join(temp, 'runs.ndjson');
  fs.writeFileSync(fixture, `
    import fs from 'node:fs';
    const opt = name => process.argv[process.argv.indexOf(name) + 1];
    const prompt = opt('-p');
    const id = process.env.HARNESS_SESSION_ID;
    const requested = process.argv.includes('--model') ? opt('--model') : null;
    const choices = ${JSON.stringify(actual)};
    const model = Object.hasOwn(choices, requested) ? choices[requested] : (requested ?? '${writer}');
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ id, requested, prompt }) + '\\n');
    const sessionId = ${sharedReviewContext} && prompt?.includes('Review ') ? 'already-used-provider-session' : id;
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, ...(model ? { model } : {}) }));
    console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Ready to report' }] } }));
    await new Promise(resolve => setTimeout(resolve, 60000));
  `);
  const srv = await startServer({ port: 0, dataDir, configFile, configOverrides: {
    defaultAgent: 'fixture', workspaces: { root: temp, repos: planned && planned !== 'single' ? ['repo', 'consumer'] : ['repo'] }, mcpServersFrom: null, history: { adopt: false },
    integrations: { tasks: { enabled: false } }, orchestration: { review: { promptTemplate: 'Review {title}\n{previous}', ...(reviewProfile ? { profile: 'ttl-specialist' } : {}) } },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: fixture,
      transport: 'headless', approvalMode: 'default', approvalModes: ['default'], modelsDiscovery: null,
      settings: { agents: { modelGrades: { default: writer, review: writer, fast: writer, strong: alternative, explore: alternative, ...grades } } } } },
  } });
  const api = async (method, endpoint, body, sessionId) => {
    const response = await fetch(srv.url + endpoint, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json',
      ...(sessionId ? { 'x-harness-session': sessionId } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const state = () => api('GET', '/api/state').then(r => r.body);
  t.after(async () => {
    for (const session of (await state()).sessions) if (session.pid) await api('POST', `/api/sessions/${session.id}/stop`);
    await srv.close();
    rmrf(temp);
  });
  const tool = (id, name, args) => api('POST', '/api/agent/' + name, args, id);
  const runs = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const workspaceIds = planned ? (await state()).workspaces.filter(w => w.isGit).map(w => w.id) : [];
  const open = await api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: planned ? temp : repo, workspaceIds, model: writer, prompt: 'Исправь чтение кеша по описанию, сохрани TTL.' });
  assert.equal(open.status, 200, JSON.stringify(open.body));
  const id = open.body.id;
  await waitFor(async () => (await state()).sessions.some(s => s.id === id && s.cliModel === writer));
  const original = planned && (await api('GET', `/api/sessions/${id}/messages`)).body.find((message) => message.kind === 'user');
  const coverage = original && { requirements: [{ id: 'keep-ttl', criterion: 'Keep TTL', sourceRefs: [{ messageId: original.id, fromLine: 1, toLine: 1 }] }],
    compatibility: { mode: 'independent', reason: 'The other repository is an independent read-only probe' } };
  const prepared = await tool(id, 'workflow_prepare', { sources: [], criteria: ['Keep TTL'], risks, independentModel: strict, workspaceIds,
    ...(coverage ? { coverage } : {}) });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  if (!planned) fs.appendFileSync(path.join(repo, 'README.md'), '\nKeep TTL\n');
  const begin = () => tool(id, 'workflow_begin_verify', {});
  const review = async (previous) => {
    const task = await waitFor(async () => (await state()).tasks.find(x => x.review?.state === 'reviewing' && x.review.reviewerSessionId && x.review.reviewerSessionId !== previous));
    const { reviewerSessionId, attempt } = task.review;
    const run = await waitFor(() => runs().find(x => x.id === reviewerSessionId));
    const seen = await waitFor(async () => {
      const own = (await state()).sessions.find(s => s.id === reviewerSessionId);
      return own.cliModel || own.preview?.includes('Ready to report') && 'missing';
    });
    const report = (summary = 'Verified TTL') => tool(reviewerSessionId, 'worker_done', {
      verdict: 'APPROVED', findings: [], status: 'done', summary, criteria: ['task:1'], reviewAttempt: attempt,
    });
    return { ...run, seen, report };
  };
  return { id, begin, review, state, runs, tool, workspaceIds, repo };
}

test('native ordinary review prefers the other available model in a single review launch', async t => {
  const h = await setup(t, { risks: [] });
  assert.equal((await h.begin()).body.phase, 'reviewing');
  const reviewer = await h.review();
  assert.equal(reviewer.requested, alternative);
  assert.equal(reviewer.seen, alternative);
  assert.equal((await reviewer.report()).body.verificationPending, true);
  assert.equal(h.runs().length, 2);
});

test('configured project profile specializes native review without changing its read-only role', async t => {
  const h = await setup(t, { risks: [], models: [writer, alternative, third], reviewProfile: true });
  assert.equal((await h.begin()).body.phase, 'reviewing');
  const reviewer = await h.review();
  assert.match(reviewer.prompt, /Inspect TTL boundaries as the configured specialist/);
  const session = (await h.state()).sessions.find(item => item.id === reviewer.id);
  assert.equal(session.profile, 'ttl-specialist');
  assert.equal(session.role, 'reviewer');
  assert.equal(session.readOnly, true);
  assert.equal(session.approvalMode, 'default');
});

test('ordinary review may choose a different model in the same family', async t => {
  const h = await setup(t, { risks: [], models: [writer, 'Alpha-2'] });
  assert.equal((await h.begin()).body.phase, 'reviewing');
  const reviewer = await h.review();
  assert.equal(reviewer.requested, 'Alpha-2');
  assert.equal((await reviewer.report()).body.verificationPending, true);
  assert.equal(h.runs().length, 2);
});

test('two available families give two blind independent reviews on different observed families', async t => {
  const h = await setup(t, { models: [writer, alternative, third] });
  assert.equal((await h.begin()).body.phase, 'reviewing');
  const first = await h.review();
  assert.equal(first.seen, alternative);
  const body = 'Private communication must not reach the reviewer';
  assert.equal((await h.tool(h.id, 'send_message', { to: first.id, body })).status, 403);
  for (const to of ['@all', '@worktree:' + h.repo]) {
    const sent = await h.tool(h.id, 'send_message', { to, body });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.targets.find((item) => item.target === first.id).code, 403);
  }
  assert.equal((await h.tool(first.id, 'send_message', { to: 'parent', body })).status, 403);
  assert.equal((await h.tool(h.id, 'worker_inspect', { session_id: first.id })).status, 403);
  const asked = await h.tool(first.id, 'ask', { question: 'Does the user require exact output?', blocking: false });
  assert.equal(asked.body.delivered, 'user');
  assert.ok(!(await h.tool(h.id, 'question_list', {})).body.some((item) => item.questionId === asked.body.questionId));
  assert.equal((await h.tool(h.id, 'answer_question', { session_id: first.id, question_id: asked.body.questionId,
    expected_turn: asked.body.expectedTurn, answer: 'yes' })).status, 403);
  assert.equal((await first.report(finding)).body.secondReviewPending, true);
  const second = await h.review(first.id);
  assert.equal(second.requested, third);
  assert.equal(second.seen, third);
  assert.ok(!second.prompt.includes(finding));
  assert.equal((await h.tool(second.id, 'task_get', { id: (await h.state()).tasks[0].id })).status, 403);
  assert.equal((await second.report()).body.verificationPending, true);
  assert.equal(h.runs().length, 3);
});

for (const observed of ['Beta-2-128k', null]) test(`cross-review blocks an unverified second execution (${observed ?? 'no provider model'})`, async t => {
  const h = await setup(t, { actual: { [third]: observed }, models: [writer, alternative, third], strict: true });
  assert.equal((await h.begin()).body.phase, 'reviewing');
  const first = await h.review();
  assert.equal(first.seen, alternative);
  assert.equal((await first.report(finding)).body.secondReviewPending, true);
  const second = await h.review(first.id);
  assert.equal(second.requested, third);
  assert.equal((await second.report()).body.verdict, 'INCONCLUSIVE');
  const work = (await h.state()).sessions.find(x => x.id === h.id).nativeWorkflow;
  assert.equal(work.phase, 'blocked');
  assert.match(work.reason, /модел/i);
  assert.equal((await h.tool(h.id, 'worker_done', { status: 'done', summary: 'Complete' })).status, 409);
});

test('cross-review rejects reuse of a provider conversation across reviewers', async t => {
  const h = await setup(t, { models: [writer, alternative, third], sharedReviewContext: true });
  assert.equal((await h.begin()).body.phase, 'reviewing');
  const first = await h.review();
  assert.equal((await first.report(finding)).body.secondReviewPending, true);
  const second = await h.review(first.id);
  assert.equal(second.requested, third);
  assert.equal((await second.report()).body.verdict, 'INCONCLUSIVE');
  assert.match((await h.state()).sessions.find(x => x.id === h.id).nativeWorkflow.reason, /сесси/i);
});

test('explicit cross-review does not substitute the writer family for a missing second alternative', async t => {
  const h = await setup(t, { strict: true });
  assert.equal((await h.begin()).status, 409);
  assert.equal((await h.state()).sessions.find(x => x.id === h.id).nativeWorkflow.phase, 'blocked');
  assert.equal(h.runs().length, 1);
});

test('automatic independent review does not use the writer model when the catalogue has only one alternative', async t => {
  const h = await setup(t);
  const response = await h.begin();
  assert.equal(response.status, 409);
  assert.equal(h.runs().length, 1);
});

for (const [profile, risks, implementation] of [
  ['STANDARD', [], 'Gamma-1'],
  ['STRICT', ['concurrency'], 'Gamma-2'],
]) test(`native ${profile} plan launches just the scoped researcher and graded writer`, async t => {
  const h = await setup(t, {
    risks, planned: true, models: [writer, alternative, 'Gamma-1', 'Gamma-2'],
    grades: { middle: 'Gamma-1', senior: 'Gamma-2' },
  });
  const candidate = (await h.state()).sessions.find(s => s.id === h.id);
  assert.equal(candidate.nativeWorkflow.profile, profile);
  const plan = await h.tool(h.id, 'submit_plan', { nodes: [
    { id: 'research', goal: 'Locate existing TTL entrypoint', access: 'read', workspaceId: h.workspaceIds[1], acceptance: ['Identify source'] },
    { id: 'implement', goal: 'Implement fallback read', access: 'write', profile: 'file-worker', workspaceId: h.workspaceIds[0], acceptance: ['Keep TTL'], requirementIds: ['keep-ttl'] },
  ] });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const dispatched = await waitFor(async () => {
    const p = (await h.tool(h.id, 'plan_status', {})).body;
    const research = p.nodes.find(node => node.id === 'research')?.sessionId;
    const implement = p.nodes.find(node => node.id === 'implement')?.sessionId;
    return research && implement && h.runs().length === 3 && { research, implement };
  });
  const reader = (await h.state()).sessions.find(s => s.id === dispatched.research);
  assert.equal(reader.readOnly, true);
  assert.equal(h.runs().find(run => run.id === dispatched.research).requested, alternative);
  assert.equal(h.runs().find(run => run.id === dispatched.implement).requested, implementation);
});

test('ordinary WorkRun admits independent research with one writer in the selected repo', async t => {
  const h = await setup(t, { planned: 'single', risks: [] });
  const head = gitIn(h.repo, 'rev-parse', 'HEAD');
  const [workspaceId] = h.workspaceIds;
  const read = { id: 'research', goal: 'Find the documented TTL limits', access: 'read', workspaceId, acceptance: ['Identify source'] };
  const write = { id: 'implement', goal: 'Preserve TTL on fallback', access: 'write', workspaceId, acceptance: ['Keep TTL'], requirementIds: ['keep-ttl'] };
  const unsafe = await h.tool(h.id, 'submit_plan', { nodes: [write, { ...write, id: 'second-writer' }] });
  assert.equal(unsafe.status, 409);
  const accepted = await h.tool(h.id, 'submit_plan', { nodes: [read, write] });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const children = await waitFor(async () => {
    const children = (await h.state()).sessions.filter(s => s.parentId === h.id);
    return children.length === 2 && h.runs().length === 3 && children;
  });
  assert.equal(children.find(s => s.readOnly).cwd, h.repo);
  const tree = children.find(s => !s.readOnly).cwd;
  assert.notEqual(tree, h.repo);
  assert.equal(gitIn(tree, 'rev-parse', 'HEAD'), head);
  assert.equal(gitIn(h.repo, 'rev-parse', 'HEAD'), head);
  assert.equal(gitIn(h.repo, 'status', '--porcelain'), '');
  assert.equal(gitIn(h.repo, 'for-each-ref', 'refs/remotes'), '');
});
