import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createNativeWorkflow } from '../server/native-workflow.js';
import { checkWorkScope, prepareWorkScope, validatePlan } from '../server/orchestration-plan.js';
import { nativeWorkflowSessions } from './fixtures/native-workflow-sessions.js';
import { makeRepo, rmrf, startTestServer, tmpDir } from './helpers.js';

const row = (workspaceId, criterion, file) => ({
  workspaceId, criteria: [criterion], reason: 'Пункт договора требует ' + criterion,
  ...(file ? { access: 'write', writePaths: [file] } : { access: 'read' }),
});
const node = ({ workspaceId, criteria, access, writePaths }, index) => ({
  id: 'step' + index, goal: criteria[0], workspaceId, access, acceptance: criteria, dependencies: [],
  ...(writePaths && { writePaths }),
});

async function setup(t) {
  const root = tmpDir();
  const repos = ['alpha', 'beta'].map(name => makeRepo(path.join(root, name)));
  const h = await startTestServer({ workspaces: { root, repos }, agents: { mock: { userHooks: false, spawnGapMs: 0 } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const initial = await state();
  const [a, b] = repos.map(repo => initial.workspaces.find(w => w.name === path.basename(repo)));
  const areas = async () => (await h.api('GET', '/api/settings')).body.orchestration.workAreaByWorkspace;
  const patch = workAreaByWorkspace => h.api('PUT', '/api/settings', { orchestration: { workAreaByWorkspace } });
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const open = async (ws, prompt) => (await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'mock', cwd: ws.path, workspaceId: ws.id, prompt,
  })).body;
  return { h, state, a, b, root: initial.workspaces.find(w => w.kind === 'root'), areas, patch, call, open };
}

test('work area is a per-project profile preference; clearing one cannot change the other or write a config', async t => {
  const { h, a, b, root, areas, patch } = await setup(t);
  const file = h.srv.config.localConfigFile;
  const config = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const before = config();
  assert.deepEqual(await areas(), {});
  const first = 'В этом проекте занимаюсь обработкой событий';
  const second = 'Обычно меняю только представление';
  assert.equal((await patch({ [a.id]: first })).status, 200);
  assert.equal((await patch({ [b.id]: second })).status, 200);
  assert.deepEqual(await areas(), { [a.id]: first, [b.id]: second });
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: a.path, workspaceId: a.id })).body;
  const inspect = workspace_id => h.api('POST', '/api/agent/inspect_context', { workspace_id }, { 'x-harness-session': owner.id });
  const own = await inspect(a.id);
  assert.equal(own.body.facilities.workArea, first);
  assert.equal(JSON.stringify(own.body).includes(second), false);
  assert.equal((await inspect(b.id)).status, 403);
  for (const bad of [{ missing: 'x' }, { [root.id]: 'x' }, { [a.id]: 1 }, { [b.id]: 'я'.repeat(1001) }, []]) {
    assert.equal((await patch(bad)).status, 400);
  }
  assert.equal((await patch({ [a.id]: '  ' })).status, 200);
  assert.deepEqual(await areas(), { [b.id]: second });
  h.srv.flush();
  const db = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8'));
  assert.deepEqual(db.prefs.workAreaByWorkspace, { [b.id]: second });
  assert.equal(config(), before);
});

test('ordinary plans pin exact related files, reject new writers on revision and stop a direct bypass', async t => {
  const { h, a, b, patch, open, call, state } = await setup(t);
  assert.equal((await h.api('PUT', '/api/settings', { orchestration: { smartFeatures: { context: false } } })).status, 200);
  await patch({ [a.id]: 'Отвечаю за обработчик событий' });
  const owner = await open(a);
  const tool = (name, args) => call(owner.id, name, args);
  const { instanceId } = (await h.api('GET', '/api/runtime/status')).body;
  await h.api('POST', '/api/runtime/pause', { instanceId });
  const workScope = [row(a.id, 'Принять параметр', 'src/consumer.js'), row(b.id, 'Передать параметр', 'deploy/options.yaml')];
  const nodes = workScope.map(node);
  assert.equal((await tool('worker_start', { spec: 'bypass', workspace: a.id })).status, 409);
  assert.equal((await tool('worker_run', { spec: 'bypass', workspace: b.id })).status, 409);
  assert.equal((await tool('submit_plan', { nodes })).status, 409);
  const separate = (await h.api('POST', '/api/tasks', { workspaceId: b.id, title: 'Отдельное поручение другой команды' })).body;
  const extra = { ...nodes[1], taskId: separate.id };
  assert.equal((await tool('submit_plan', { nodes: [nodes[0], extra], workScope })).status, 403);
  assert.equal((await state()).sessions.length, 1);
  const accepted = await tool('submit_plan', { nodes, workScope });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.body.workScope, workScope);
  const expanded = [nodes[0], { ...nodes[1], writePaths: ['deploy/options.yaml', 'ui/form.ts'] }];
  const denied = await tool('revise_plan', { nodes: expanded, revision: accepted.body.revision });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal((await tool('plan_status', {})).body.revision, accepted.body.revision);
});

test('a shared specification can mark another assignment out of scope, never a mandatory task criterion', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const cwd = makeRepo(path.join(root, 'domain'));
  fs.writeFileSync(path.join(cwd, 'sa.md'), '## Критерии приёмки\n1. Сохранить TTL\n');
  fs.writeFileSync(path.join(cwd, 'sdd.md'), '## Requirements\n1. Display the expiration time in the client\n');
  const s = { id: 'lead', role: 'coordinator', cwd, workspaceId: 'w', includeDirs: [],
    agent: 'mock', workflow: { harness: true, intent: 'implement-description' } };
  const config = { agents: { mock: {} } };
  const store = { db: { prefs: { workAreaByWorkspace: { w: 'Сервис выдачи' } } }, commitDb() {} };
  const flow = createNativeWorkflow({ store, config, workspaces: () => [{ id: 'w', isGit: true, path: cwd }],
    sessions: nativeWorkflowSessions(s, [], config), taskFor: () => null, checkFor: () => null, childrenFor: () => [] });
  await flow.beginTurn(s, [{ from: 'user', id: 'req', text: 'Keep TTL' }]);
  const input = { sources: [{ kind: 'sa', path: 'sa.md' }, { kind: 'sdd', path: 'sdd.md' }], criteria: ['Keep TTL'],
    workspaceIds: ['w'], workScope: [row('w', 'Keep TTL', 'README.md')] };
  const prepared = await flow.prepare(s, input);
  assert.equal(prepared.auditRequired, true);
  const audit = prepared.requirements.map(({ id }) => ({ id, code: 'README.md',
    decision: id.startsWith('sdd:') ? 'out-of-scope' : 'implement', reason: 'Presentation is assigned separately' }));
  assert.ok(audit.some(entry => entry.decision === 'out-of-scope'));
  await assert.rejects(flow.prepare(s, { ...input, audit: audit.map(item => ({ ...item, decision: 'out-of-scope' })) }),
    { status: 409, message: /task:1/ });
  await flow.prepare(s, { ...input, audit });
  assert.equal(flow.state(s).phase, 'implementing');
  assert.deepEqual(flow.state(s).workScope, input.workScope);
});

test('context=false stops semantic shortcuts and ordinary assessment, keeps explicit IDs, legacy assessment and request replay', async t => {
  const { h, a, root, open, call } = await setup(t);
  const update = context => h.api('PUT', '/api/settings', { orchestration: { smartFeatures: { context } } });
  const tools = async id => (await h.api('GET', '/api/agent/tools', undefined, { 'x-harness-session': id })).body;
  assert.equal((await update(false)).status, 200);
  assert.equal((await h.api('GET', '/api/settings')).body.orchestration.smartFeatures.context, false);
  const local = await open(a, 'Что-то сложное нужно распределить');
  assert.equal(local.workRoute.assessmentPending, false);
  const list = await tools(local.id);
  assert.equal(list.some(item => item.name === 'assess_work'), false);
  assert.equal(list.find(item => item.name === 'inspect_context').inputSchema.properties.include_work, undefined);
  assert.equal((await call(local.id, 'inspect_context', { include_work: true })).status, 403);
  assert.equal((await call(local.id, 'assess_work', { finding: 'answer', source_message_id: 'invented' })).status, 403);
  const legacy = await open(root, 'Оценка обработки событий');
  assert.equal((await call(legacy.id, 'assess_work', { finding: 'local_edit' })).status, 200);
  const request = { input: 'Продолжи обработку событий', requestId: 'without-context' };
  const send = async args => (await h.api('POST', '/api/handoff', args)).body;
  const ask = await send(request);
  assert.equal(ask.routing.state, 'selection_required');
  assert.equal(ask.routing.candidates, undefined);
  const exact = { ...request, workRunId: legacy.routingId, requestId: 'explicit-existing' };
  assert.equal((await send(exact)).session.id, legacy.id);
  assert.equal((await send(exact)).session.id, legacy.id);
  assert.equal((await update(true)).status, 200);
  assert.ok((await tools(local.id)).some(item => item.name === 'assess_work'));
});

test('native preparation ties work to the selected projects, keeps read-only dependencies and accepts explicit clarification', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const workspaces = ['one', 'two', 'three', 'other'].map(id => ({
    id, isGit: true, name: id, path: makeRepo(path.join(root, id)),
  }));
  const s = { id: 'lead', atRoot: true, cwd: root, workflow: { harness: true, intent: 'implement-description' },
    workRoute: { workspaceIds: ['one', 'two', 'three'] } };
  const store = { db: { prefs: { workAreaByWorkspace: { one: 'Обычно только обработчик', other: 'Чужой профиль' } } }, commitDb() {} };
  const config = { agents: {} };
  const messages = [];
  const make = () => createNativeWorkflow({ store, config, workspaces: () => workspaces,
    sessions: nativeWorkflowSessions(s, messages, config), taskFor: () => null, checkFor: () => null, childrenFor: () => [] });
  const flow = make();
  assert.deepEqual(flow.workAreaFor(s), [{ workspaceId: 'one', name: 'one', workArea: 'Обычно только обработчик' }]);
  assert.deepEqual(flow.workAreaFor({ id: 'child', parentId: 'lead', workspaceId: 'two' }), []);
  const criteria = ['Read request', 'Forward parameter', 'Check compatibility'];
  const workScope = [row('one', criteria[0], 'lib/entry'), row('two', criteria[1], 'config/options.yml'), row('three', criteria[2])];
  const user = { id: 'q_a', text: criteria.join('\n'), from: 'user' };
  messages.push({ ...user, kind: 'user', queueId: user.id, id: 'm_a' });
  await flow.beginTurn(s, [user]);
  const coverage = { requirements: criteria.map((criterion, i) => ({ id: 'r' + i, criterion,
    sourceRefs: [{ messageId: 'm_a', fromLine: i + 1, toLine: i + 1 }] })),
    compatibility: { mode: 'independent', reason: 'Each observation independently confirms its condition' } };
  const args = { workspaceIds: s.workRoute.workspaceIds, sources: [], criteria, coverage };
  await assert.rejects(flow.prepare(s, args), { status: 409, message: /workScope/ });
  await assert.rejects(flow.prepare(s, { ...args, workScope: workScope.slice(0, 2) }), { status: 409 });
  const prepared = await flow.prepare(s, { ...args, workScope });
  assert.deepEqual(prepared.workScope, workScope);
  const nodes = workScope.map((area, i) => ({ ...node(area, i), requirementIds: ['r' + i] }));
  assert.doesNotThrow(() => make().checkPlan(s, nodes));
  assert.throws(() => flow.checkPlan(s, [...nodes.slice(0, 2), { ...nodes[2], access: 'write', teamRole: 'developer', writePaths: ['routes'] }]), { status: 403 });
  assert.throws(() => flow.checkPlan(s, [...nodes, { ...nodes[0], workspaceId: 'other' }]), { status: 403 });
  const edit = { id: 'q_b', from: 'user', text: 'Change presentation too' };
  messages.push({ ...edit, kind: 'user', queueId: edit.id, id: 'm_b' });
  await flow.beginTurn(s, [edit]);
  const update = { id: 'extra', criterion: edit.text, sourceRefs: [{ messageId: 'm_b', fromLine: 1, toLine: 1 }] };
  const next = await flow.prepare(s, { ...args, coverage: { requirements: [update] },
    workScope: [workScope[0], workScope[1], { ...row('three', edit.text, 'ui/form.ts'), criteria: [criteria[2], edit.text] }] });
  assert.equal(next.workScope[2].access, 'write');
  assert.equal(flow.workAreaFor(s)[0].workArea, 'Обычно только обработчик');
});

test('project boundaries reject traversal, invented criteria, missing evidence, checkpoints and write-to-read downgrades', () => {
  const area = row('a', 'check', 'one');
  const prepare = item => prepareWorkScope([item], ['a'], ['check']);
  const scope = prepare(area);
  for (const input of [{ reason: '' }, { access: 'read' }, { writePaths: ['../other'] },
    { writePaths: [] }, { criteria: ['invented'] }, { workspaceId: 'b' }]) {
    assert.throws(() => prepare({ ...area, ...input }));
  }
  for (const diff of [{ checkpointPaths: ['another'] }, { writePaths: undefined },
    { acceptance: ['other'] }, { access: 'read', writePaths: undefined }]) {
    assert.throws(() => checkWorkScope(scope, [{ ...node(area, 0), ...diff }]));
  }
  assert.doesNotThrow(() => checkWorkScope(undefined, validatePlan([{ ...node(area, 0), writePaths: undefined }], () => true)));
});
