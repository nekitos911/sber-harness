import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { batchAssignment, batchPlanGap, batchGuidance } from '../server/project-batch.js';
import { executionChoice } from '../server/workflow-intent.js';
import { createScheduler } from '../server/orchestration-plan.js';

const projects = ['catalog-service', 'reports-service', 'third-service'].map((name, i) => ({ id: 'w' + i, name, isGit: true }));
const batchText = 'Сделай 2 задачи по OpenAPI\n1. catalog-service — исправь пути\n2. reports-service — обнови типы';
test('an explicit work list selects a team without a second assessment or new project grants', () => {
  const batch = batchAssignment(batchText, projects);
  assert.deepEqual(batch.workspaceIds, ['w0', 'w1']);
  assert.deepEqual(batch.lines, [2,3]);
  const decision = executionChoice(batchText, { batch });
  assert.equal(decision.executionMode, 'team');
  assert.equal(decision.assessmentPending, false);
  assert.match(batchGuidance(batch, { global: 4, task: 3, checks: 1 }), /submit_plan/);
  const a = { id: 'a', workspaceId: 'w0', access: 'write' };
  const b = { id: 'b', workspaceId: 'w1', access: 'write' };
  assert.match(batchPlanGap(batch, [a]), /w1/);
  assert.match(batchPlanGap(batch, [a, { ...b, workspaceId: 'w0' }]), /w1/);
  assert.equal(batchPlanGap(batch, [a,b]), null);
  assert.equal(executionChoice(batchText, { batch, preference: 'solo' }).executionMode, 'solo');
  assert.equal(executionChoice(batchText, { batch, approvalMode: 'plan' }).executionMode, 'plan');
});

test('batch recognition uses direct instructions and distinct destinations, not sample texts or validation checklists', () => {
  for (const text of ['Сделай импорт.\n1. Добавь API.\n2. Проверь тесты.',
    'Как сделать 8 задач по OpenAPI?', 'Пример: «Сделай 8 задач по статусам»', 'Обнови документацию про 5 задач.',
    'Не выполняй 8 задач по сервисам.', 'Реализуй 4 задачи, работай один.', '/demo Сделай 8 задач',
    'Объясни пример\n> Сделай 8 задач', 'Сделай 4 задачи, без агентов', 'Сделай в одном чате 2 задачи',
    'Обнови файл\n\nВложения:\n1. catalog-service\n2. reports-service']) assert.equal(batchAssignment(text, projects), null, text);
  assert.equal(batchAssignment('Вот 10 задач по OpenAPI, делай', projects).count, 10);
  assert.equal(batchAssignment('Обнови сервисы catalog-service, reports-service', projects).count, 2);
  assert.equal(batchAssignment('Update these projects:\n- catalog-service\n- reports-service', projects).count, 2);
  assert.equal(batchAssignment('Выполни задачи:\n1. Первый пункт\n2. Второй пункт', projects).count, 2);
});

test('one slot completes a ready review before starting a new service and never creates pending chats', async () => {
  const seen = [];
  const scheduler = createScheduler({ records: {}, save() {}, allowedWorkspace: () => true,
    globalLimit: 1, runLimit: 1, launch: (_, node) => { seen.push(node.id); return 's_' + node.id; } });
  const task = (id, workspaceId, dependencies = []) => ({ id, workspaceId, goal: id, acceptance: [id], dependencies,
    access: dependencies.length ? 'read' : 'write', teamRole: dependencies.length ? 'reviewer' : 'developer' });
  const plan = scheduler.submit('p', [task('a', 'one'), task('b','two'), task('review-a','one',['a']), task('review-b','two',['b'])]);
  await scheduler.drain();
  for (const id of ['a','review-a','b','review-b']) {
    assert.equal(seen.at(-1), id);
    assert.ok(plan.nodes.filter(n => n.state === 'pending').every(n => !n.sessionId));
    const n = plan.nodes.find(n => n.id === id);
    scheduler.settle({ planId: plan.id, nodeId: id, sessionId: n.sessionId, attemptId: n.attemptId, revision: n.attemptRevision,
      outcome: 'accepted', evidence: { summary: id } });
    await scheduler.drain();
  }
  assert.equal(seen.length, 4);
  assert.ok(plan.nodes.every(n => n.state === 'accepted'));
});

test('a shared-folder request advertises a batch privately and refuses plans missing a named service before launch', async t => {
  const root = tmpDir();
  const file = path.join(root, 'args.jsonl');
  process.env.MOCK_AGENT_ARGV_FILE = file;
  const h = await startTestServer({ workspaces: { root, repos: [] }, agents: { mock: { userHooks: false, spawnGapMs: 0 } } });
  t.after(async () => { delete process.env.MOCK_AGENT_ARGV_FILE; await h.close(); rmrf(root); });
  const add = async name => (await h.api('POST', '/api/workspaces', { path: makeRepo(path.join(root, name)) })).body;
  const a = await add('catalog-service');
  const b = await add('reports-service');
  const text = batchText + '\n#hang 15000';
  const result = await h.api('POST', '/api/handoff', { input: text, agent: 'mock', manualSend: true });
  assert.equal(result.status, 200);
  const owner = result.body.session;
  assert.equal(owner.workRoute.executionMode, 'team');
  assert.equal(owner.workRoute.assessmentPending, false);
  assert.deepEqual(owner.workRoute.batch.workspaceIds, [a.id, b.id]);
  const initial = await waitFor(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim());
  const run = initial.split('\n').map(JSON.parse).find(item => item.env.HARNESS_SESSION_ID === owner.id);
  assert.match(run.argv.join(' '), /Один координатор ведёт общий план/);
  const history = (await h.api('GET', '/api/sessions/' + owner.id + '/messages')).body;
  assert.equal(history.find(m => m.kind === 'user').text, text);
  const missing = await h.api('POST', '/api/agent/submit_plan', {
    nodes: [{ id: 'one', workspaceId: a.id, access: 'read', goal: 'check it', acceptance: ['report'] }],
  }, { 'x-harness-session': owner.id });
  assert.equal(missing.status, 409);
  assert.match(missing.body.error, new RegExp(b.id));
  assert.equal(missing.body.execution, 'not_executed');
  assert.equal((await h.api('GET','/api/state')).body.sessions.filter(session => session.parentId === owner.id).length, 0);
});
