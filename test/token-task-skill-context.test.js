import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOrchestration } from '../server/orchestration.js';
import { projectAccess } from '../server/project-hooks.js';
import { createTasks } from '../server/tasks.js';
import { createWorkRouting } from '../server/work-routing.js';
import { checkArgs } from '../server/tool-arguments.js';

const bytes = value => Buffer.byteLength(JSON.stringify(value));

function fixture(t, projectSettings) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'synthetic-context-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), tmp);
    fs.rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(os, 'homedir', () => root);
  t.mock.method(Date, 'now', () => 1800000000000);
  const cwd = path.join(root, 'project');
  const skillsDir = path.join(root, 'skills');
  fs.mkdirSync(cwd);
  const createActor = (id, role, extra = {}) => ({ id, agent: 'fixture', launcherId: 'gigacode', kind: 'chat', role, status: 'running',
    cwd, workspaceId: 'ws', turnCount: 1, approvalMode: 'default', ...extra });
  const ordinary = createActor('ordinary', 'solo');
  const lead = createActor('lead', 'coordinator', { routingId: 'run', orchestrationPlan: { id: 'plan' } });
  const worker = createActor('worker', 'worker', { parentId: lead.id,
    plan: { planId: 'plan', nodeId: 'node-0', attemptId: 'one', revision: 3 } });
  const plan = { id: 'plan', owner: lead.id, revision: 3, nodes: [] };
  const run = { id: 'run', owner: lead.id, state: 'ready', strategy: 'delegate', executionMode: 'team',
    preference: 'adaptive', workspaceIds: ['ws'], revision: 3, requests: [] };
  const db = { sessions: [ordinary, lead, worker], workspaces: [{ id: 'ws', path: cwd, isGit: false }],
    workRuns: { run }, orchestrationPlans: { plan }, tasks: [], seq: { task: 0 }, notifications: [], prefs: {} };
  const store = { dataDir: root, db, save() {} };
  const bus = { send() {} };
  const messages = new Map(db.sessions.map(actor => [actor.id, [
    { kind: 'user', from: 'user', id: actor.id + '-first', turn: 1, text: 'Сохрани исходный сценарий' },
    { kind: 'user', from: 'user', id: actor.id + '-followup', turn: 2, text: 'Не трогай вложения' },
  ]]));
  store.messages = id => messages.get(id);
  const sessions = { hooks: {}, find: id => db.sessions.find(s => s.id === id), children: () => [], chatTrusted: () => false,
    flag(id, name) { (sessions.find(id).turnFlags ??= {})[name] = true; },
    messages: store.messages, historyForRecovery: store.messages, activeUserRequest: () => null, mcpAttempt: () => ({ id: 'synthetic-lease' }),
    chatAccess: actor => projectAccess(db, actor.workspaceId), isRunning: () => true, cliLive: () => false };
  const config = { dataDir: root, agents: { fixture: { launcher: 'gigacode', skillsDir,
    userSettingsPath: path.join(root, 'absent-settings.json') } }, orchestration: {} };
  const tasks = createTasks({ store, bus });
  const routing = createWorkRouting({ store, sessions, config });
  const api = createOrchestration({ config, store, bus, tasks, sessions, routing, projectSettings });
  t.after(() => api.closeWaits());
  const call = (actor, name, args) => api.call(name, args, actor.id, true);
  const inspect = (actor, args) => call(actor, 'inspect_context', args);
  const install = (name, flags = '', content = 'SYNTHETIC METHOD\n', directory = skillsDir) => {
    const dir = path.join(directory, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name +
      '\ndescription: Synthetic search phrase\n' + flags + '---\n' + content);
  };
  const sizePlan = length => {
    plan.nodes = Array.from({ length }, (_, i) => ({ id: 'node-' + i, workspaceId: 'ws',
      goal: ('Синтетическая цель ' + i + '. ').repeat(9), access: 'read',
      acceptance: [('Синтетическое условие ' + i + '. ').repeat(9)], dependencies: i ? ['node-' + (i - 1)] : [],
      state: i ? 'pending' : 'running', ...(!i && { sessionId: worker.id, attemptId: 'one', attemptRevision: 3 }) }));
  };
  sizePlan(2);
  return { api, call, inspect, tasks, ordinary, lead, worker, plan, run, messages, db, config, install, sizePlan, root };
}

test('a team-only continuation keeps the full original response and respects the tool list', async t => {
  const { api, call, inspect, lead, sizePlan, config } = fixture(t);
  assert.equal((await inspect(lead, {})).team.nextAction, undefined);
  sizePlan(50);
  const first = await inspect(lead, {});
  assert.equal(first.plan.nodes.length, 50);
  assert.equal(first.workRun.plan.nodes.length, 50);
  let full = 0, compact = bytes(first);
  let team = first.team;
  for (let page = first;;) {
    const { nextAction, ...expected } = page.team;
    if (page !== first) assert.deepEqual(team, expected);
    full += bytes({ ...page, team: expected });
    if (team.nextOffset == null) break;
    assert.deepEqual(nextAction, { tool: 'worktree_peers', arguments: { scope: 'team', offset: team.nextOffset } });
    page = await inspect(lead, { team_offset: team.nextOffset });
    team = await call(lead, nextAction.tool, nextAction.arguments);
    compact += bytes(team);
  }
  t.diagnostic('Team pages UTF-8 bytes ' + JSON.stringify({ full, compact }));
  assert.ok(compact < full / 3);
  config.orchestration.strategy = 'plan';
  assert.equal(api.toolsFor(lead.id, true).some(tool => tool.name === 'worktree_peers'), false);
  const restricted = await inspect(lead, {});
  assert.equal(restricted.team.nextOffset, 12);
  assert.equal(restricted.team.nextAction, undefined);
});

test('history summaries do not nest old reads and explicit pages stay inside the visible scope', async t => {
  const { call, lead, worker, messages } = fixture(t);
  const read = args => call(lead, 'read_chat_history', args);
  const list = messages.get(lead.id);
  list[0].text = 'Keep the original output. '.repeat(280);
  list[1].text = 'Цитата «не удалять»\nСохранить порядок.';
  list.push({ kind: 'question', id: 'decision', turn: 2, question: { text: 'Выбор?', answer: 'Оба варианта' } });
  const requirements = await read({ scope: 'requirements' });
  const sizes = [];
  for (let turn = 3; turn <= 8; turn++) {
    const page = await read({});
    assert.equal(page.next, null);
    sizes.push(bytes(page));
    const name = turn % 2 ? 'mcp__harness__read_chat_history' : 'harness.read_chat_history';
    list.push({ id: 'history-' + turn, kind: 'tool', turn, tool: { name, status: 'ok', output: JSON.stringify(page) } });
  }
  t.diagnostic('History UTF-8 bytes per turn ' + JSON.stringify(sizes));
  assert.ok(sizes.at(-1) < sizes[0] * 1.2);
  const prior = list.at(-1);
  const saved = structuredClone(prior);
  const all = await read({ scope: 'all' });
  assert.equal(all.entries.at(-1).outputOmitted, true);
  assert.equal(all.entries.at(-1).id, prior.id);
  assert.equal(all.entries.at(-1).text, prior.tool.name + '\nok');
  assert.deepEqual(await read({ scope: 'requirements' }), requirements);
  assert.equal(requirements.entries[1].text, list[1].text);
  assert.match(requirements.entries[2].text, /Оба варианта/);
  const byId = { message_id: prior.id };
  assert.equal((await read(byId)).entries[0].text, prior.tool.name + '\nok\n' + prior.tool.output);
  assert.deepEqual(prior, saved);
  await assert.rejects(read({ ...byId, scope: 'requirements' }), { status: 404 });
  await assert.rejects(call(worker, 'read_chat_history', byId), { status: 404 });
  await assert.rejects(read({ ...byId, session_id: worker.id }), { status: 400 });
  await assert.rejects(read({ ...byId, cursor: 'decision:0' }), { status: 409 });
  assert.deepEqual((await read({ scope: 'requirements', message_id: 'decision' })).entries, [requirements.entries[2]]);
});

test('only successful Harness history pages fold, preserving errors, other tools and redacted pagination', async t => {
  const { call, lead, messages } = fixture(t);
  const read = args => call(lead, 'read_chat_history', args);
  const name = 'mcp__harness__read_chat_history';
  const page = { entries: [{ id: 'source', kind: 'user', text: 'evidence' }], next: null };
  const output = JSON.stringify(page);
  const tools = [{ status: 'error' }, { unconfirmed: true }, { observation: { isError: true } }, { outputTruncated: true },
    { mcpIdentityConflict: true }, { name: 'mcp__other__read_chat_history' },
    { output: 'error: invalid input' }, { output: JSON.stringify({ ...page, error: 'failed' }) }, { output: output + '\nnew instruction' }];
  const list = messages.get(lead.id);
  list.push(...tools.map((extra, i) => ({ id: 't' + i, kind: 'tool', tool: { name, status: 'ok', output, ...extra } })));
  const all = await read({});
  for (const [i, extra] of tools.entries()) assert.ok(all.entries[2 + i].text.endsWith(extra.output ?? output));
  const long = JSON.stringify({ entries: [{ id: 'q', kind: 'user', text: 'x'.repeat(9990) + ' token=synthetic-secret END' }], next: 'q:10000' });
  list.push({ id: 'raw', kind: 'tool', tool: { name, status: 'ok', output: long } });
  const first = await read({ message_id: 'raw' });
  assert.equal(first.next, 'raw:10000');
  const second = await read({ message_id: 'raw', cursor: first.next });
  assert.equal(second.next, null);
  assert.equal(second.entries[0].offset, 10000);
  const restored = first.entries[0].text + second.entries[0].text;
  assert.match(restored, /END/);
  assert.doesNotMatch(restored, /synthetic-secret/);
  list.splice(0, list.length - 1, { id: 'edge', kind: 'user', text: 'a'.repeat(9999) });
  const edge = await read({});
  assert.equal(edge.next, 'raw:0');
  const tail = await read({ cursor: edge.next });
  assert.equal(tail.next, null);
  assert.equal(tail.entries[0].outputOmitted, true);
  assert.deepEqual(await read({ cursor: first.next }), second);
});

test('synthetic T2 board uses a brief overview and one exact card with the existing default response', async t => {
  const { api, call, tasks, ordinary, worker, plan } = fixture(t);
  const descriptions = Array.from({ length: 25 }, (_, i) => ('Синтетическая спецификация ' + i + '. ').repeat(46));
  const targetDescription = descriptions[7] + '\nЗапрещено удалять файлы. Поправка: сохранить исходный порядок.';
  const attachments = [{ id: 'one', name: 'first.txt' }, { id: 'two', name: 'second.txt' }];
  for (const [i, description] of descriptions.entries()) {
    tasks.create({ title: 'Синтетическая карточка ' + i, workspaceId: 'ws', externalId: 'CASE-' + i, description,
      ...(i === 7 && { attachments }), ...(i === 1 && { deps: ['T-1'] }), ...(i === 4 && { status: 'done' }) }, 'harness');
  }
  tasks.update('T-8', { description: targetDescription, comment: 'Последняя поправка получена' });
  plan.nodes[0].taskId = worker.taskId = 'T-8';
  const full = await call(ordinary, 'task_list', {});
  const brief = await call(ordinary, 'task_list', { brief: true });
  const detail = await call(ordinary, 'task_get', { id: 'T-8' });
  t.diagnostic('Synthetic T2 JSON UTF-8 bytes ' + JSON.stringify({
    default: bytes(full), brief: bytes(brief), detail: bytes(detail), overviewAndDetail: bytes(brief) + bytes(detail),
    callsBefore: 1, callsAfter: 2, knownIdCalls: 1,
  }));
  assert.equal(full.length, 25);
  assert.deepEqual(await call(ordinary, 'task_list', { brief: false }), full);
  assert.deepEqual(brief, full.map(({ id, externalId, title, workspaceId, status }) =>
    ({ id, key: externalId || id, title, workspaceId, status })));
  assert.deepEqual(detail, full.find(({ id }) => id === 'T-8'));
  assert.equal(detail.description, targetDescription);
  assert.deepEqual(detail.attachments, attachments);
  assert.equal(detail.log.at(-1).text, 'Последняя поправка получена');
  assert.deepEqual(await call(ordinary, 'task_list', { brief: true, status: 'done' }), [brief.find(row => row.id === 'T-5')]);
  assert.ok(!(await call(ordinary, 'task_list', { brief: true, ready: true })).some(row => row.id === 'T-2'));
  assert.deepEqual(await call(worker, 'task_list', { brief: true }), brief.filter(row => row.id === 'T-8'));
  await assert.rejects(call(worker, 'task_get', { id: 'T-1' }), { status: 403 });
  assert.ok(bytes(brief) + bytes(detail) < bytes(full) / 4);
  const tools = api.toolsFor(ordinary.id, true);
  assert.match(tools.find(tool => tool.name === 'task_list').description, /brief:true.*task_get/s);
  assert.match(tools.find(tool => tool.name === 'task_get').description, /known/i);
});

test('synthetic T3 named hit and miss have bounded answers as the plan grows', async t => {
  const { call, inspect, lead, install, sizePlan, plan } = fixture(t);
  install('exact-lookup');
  const rows = [];
  for (const count of [2, 8, 24, 50]) {
    sizePlan(count);
    for (const skill_query of ['exact-lookup', 'absent-skill']) {
      const request = { skill_query };
      const full = await inspect(lead, { ...request, team_offset: 0 });
      const focused = await inspect(lead, request);
      rows.push({ count, query: skill_query, full, focused });
    }
  }
  t.diagnostic('Synthetic T3 complete JSON UTF-8 responses ' + JSON.stringify(rows.map(({ count, query, full, focused }) =>
    ({ count, query, full: bytes(full), focused: bytes(focused), calls: 1 }))));
  for (const { count, query, full, focused } of rows) {
    assert.equal(full.plan.nodes.length, count);
    assert.equal(full.workRun.plan.nodes.length, count);
    assert.equal(full.team.revision, plan.revision);
    assert.equal(full.briefSources.at(-1).messageId, 'lead-followup');
    assert.deepEqual(focused.matchingSkills, full.matchingSkills);
    assert.equal(focused.matchingSkills.length, query === 'exact-lookup' ? 1 : 0);
    assert.deepEqual(Object.keys(focused).sort(), ['fullContext', 'matchingSkills', 'planRef']);
    assert.deepEqual(focused.planRef, { id: plan.id, revision: plan.revision });
    assert.ok(bytes(focused) < bytes(full) / 5);
  }
  const { focused, full } = rows.at(-2);
  assert.deepEqual(await call(lead, focused.fullContext.tool, focused.fullContext.arguments), full);
  assert.deepEqual(full.plan, await call(lead, 'plan_status', {}));
  assert.deepEqual(await inspect(lead, { team_offset: 0, skill_query: 'exact-lookup' }), full);
  const checks = { include_checks: true, skill_query: 'exact-lookup' };
  await assert.rejects(inspect(lead, checks), { status: 400 });
});

test('a mixed work and skill query retains the latest source message and matching skills', async t => {
  const { db, lead, run, messages, config, install, inspect } = fixture(t);
  db.workspaces.push({ id: 'root', kind: 'root', path: path.dirname(lead.cwd) });
  delete db.orchestrationPlans.plan;
  delete lead.orchestrationPlan;
  Object.assign(lead, { atRoot: true, readOnly: true, workspaceId: 'root', cwd: db.workspaces.at(-1).path,
    workRoute: run, turnCount: 2 });
  config.orchestration.strategy = 'adaptive';
  Object.assign(messages.get(lead.id).at(-1), { queueId: 'synthetic-source', requestText: 'Не трогай вложения' });
  install('exact-lookup');
  const query = { include_work: true, skill_query: 'exact-lookup' };
  const mixed = await inspect(lead, query);
  assert.equal(mixed.workAssessment.sourceMessageId, 'lead-followup');
  assert.deepEqual(mixed.matchingSkills, (await inspect(lead, { skill_query: 'exact-lookup' })).matchingSkills);
  assert.equal(mixed.fullContext, undefined);
  const partial = await inspect(lead, { ...query, include_checks: true });
  assert.deepEqual(partial.workAssessment, mixed.workAssessment);
  assert.deepEqual(partial.matchingSkills, mixed.matchingSkills);
  assert.deepEqual(partial.unavailable, ['checks']);
  assert.equal(partial.checks, undefined);
  const search = await inspect(lead, { include_work: true, include_checks: true, mcp_query: 'not-listed',
    skill_query: '*', skill_offset: 0 });
  assert.deepEqual(search.workAssessment, mixed.workAssessment);
  assert.deepEqual(search.unavailable, ['checks']);
  assert.equal(search.facilities.catalogMatch, false);
  assert.deepEqual(search.matchingSkills.map(row => row.name), ['exact-lookup']);
  await assert.rejects(inspect(lead, { ...query, include_checks: true, check_paths: ['src/x.js'] }), { status: 403 });
  const combined = await inspect(lead, { include_work: true, include_procedures: true, skill_query: '*' });
  assert.equal(combined.workAssessment.sourceMessageId, 'lead-followup');
  assert.deepEqual(combined.matchingSkills, (await inspect(lead, { skill_query: '*' })).matchingSkills);
  assert.deepEqual(combined.procedures, (await inspect(lead, { include_procedures: true })).procedures);
  assert.equal(combined.sessions, undefined);
  assert.equal(combined.plan, undefined);
  config.orchestration.smartFeatures = { context: false };
  const staleSchema = await inspect(lead, query);
  assert.deepEqual(staleSchema.matchingSkills, mixed.matchingSkills);
  assert.deepEqual(staleSchema.sessions.map(row => row.id), [lead.id]);
  assert.equal(staleSchema.fullContext, undefined);
});

test('work, checks and skill pages stay in the current project and MCP attempt', async t => {
  const { ordinary, worker, inspect, config, messages, install, api } = fixture(t);
  config.orchestration.strategy = 'adaptive';
  ordinary.turnCount = 2;
  ordinary.workRoute = { preference: 'adaptive', executionMode: 'solo', state: 'ready', assessmentPending: true };
  Object.assign(messages.get(ordinary.id).at(-1), { queueId: 'q', requestText: 'Проверь проект' });
  for (let i = 0; i < 14; i++) install('unit-' + i);
  install('hidden-role', 'role: reviewer\n');
  const args = { include_work: true, include_checks: true, skill_query: '*' };
  const first = await inspect(ordinary, args);
  assert.equal(first.workAssessment.sourceMessageId, 'ordinary-followup');
  assert.deepEqual(first.checks, (await inspect(ordinary, { include_checks: true })).checks);
  assert.equal(first.nextSkillOffset, 12);
  assert.ok(first.matchingSkills.every(skill => !skill.source));
  assert.deepEqual(Object.keys(first).sort(), ['checks', 'matchingSkills', 'nextSkillOffset', 'workAssessment']);
  const tail = await inspect(ordinary, { ...args, skill_offset: first.nextSkillOffset });
  assert.equal(tail.matchingSkills.length, 2);
  const exact = await inspect(ordinary, { ...args, skill_query: 'unit-13' });
  assert.deepEqual(exact.matchingSkills, (await inspect(ordinary, { skill_query: 'unit-13' })).matchingSkills);
  await assert.rejects(inspect(worker, args), { status: 403 });
  await assert.rejects(inspect(ordinary, { ...args, workspace_id: 'other' }), { status: 400 });
  await assert.rejects(inspect(ordinary, { ...args, check_paths: ['../outside'] }), { status: 409 });
  await assert.rejects(api.call('inspect_context', args, ordinary.id, true, () => false), { status: 403 });
});

test('forced solo still gets its own Git project checks and skills without requesting an assessment', async t => {
  const projectSettings = { gitRules: { projectFor: cwd => cwd === ordinary.cwd ? db.workspaces[0] : null },
    configuredCheck: () => 'synthetic check' };
  const { api, db, ordinary, config, inspect, install } = fixture(t, projectSettings);
  db.workspaces[0].isGit = true;
  config.orchestration = { strategy: 'solo', smartFeatures: { advice: false } };
  ordinary.workRoute = { preference: 'solo', executionMode: 'solo', state: 'ready' };
  install('exact-lookup');
  const args = { include_work: true, include_checks: true, skill_query: '*' };
  const cached = api.toolsFor(ordinary.id, true).find(tool => tool.name === 'inspect_context').inputSchema;
  for (const turn of [1, 2]) {
    ordinary.turnCount = turn;
    const schema = api.toolsFor(ordinary.id, true).find(tool => tool.name === 'inspect_context').inputSchema;
    checkArgs('inspect_context', cached, args);
    checkArgs('inspect_context', schema, args);
    const result = await inspect(ordinary, { ...args, skill_query: turn === 1 ? '*' : 'exact-lookup' });
    assert.deepEqual(result.unavailable, ['workAssessment']);
    assert.equal(result.checks.required, true);
    assert.deepEqual(result.matchingSkills.map(row => row.name), ['exact-lookup']);
  }
});

test('named pages retain role filters, exact manual hints and mixed context', async t => {
  const { api, inspect, ordinary, lead, worker, plan, config, install } = fixture(t);
  for (let i = 0; i < 15; i++) install('unit-' + i);
  install('lead-only', 'role: coordinator\nstage: requirements\n');
  install('worker-only', 'role: implementer\n');
  install('ordinary-reviewer', 'role: reviewer\n');
  install('manual-name', 'disable-model-invocation: true\n');
  install('disabled-name', 'disabled: true\n');
  install('path-name', 'paths: ["src/**"]\n');
  install('hidden-name', 'user-invocable: false\ndisable-model-invocation: true\n');
  for (const [actor, allowed] of [[ordinary, 'worker-only'], [worker, 'worker-only'], [lead, 'lead-only']]) {
    const first = await inspect(actor, { skill_query: 'synthetic search' });
    const second = await inspect(actor, { skill_query: 'synthetic search', skill_offset: first.nextSkillOffset });
    const full = await inspect(actor, { skill_query: 'synthetic search', full_context: true });
    const secondFull = await inspect(actor, second.fullContext.arguments);
    assert.equal(first.nextSkillOffset, 12);
    assert.deepEqual(first.matchingSkills, full.matchingSkills);
    assert.deepEqual(second.matchingSkills, secondFull.matchingSkills);
    assert.equal(second.fullContext.arguments.skill_offset, 12);
    assert.equal(second.nextSkillOffset, undefined);
    const names = first.matchingSkills.concat(second.matchingSkills).map(row => row.name);
    assert.equal(new Set(names).size, 16);
    assert.ok(names.includes(allowed));
    assert.ok(names.every(name => name === allowed || /^unit-\d+$/.test(name)));
    assert.ok(first.matchingSkills.every(row => row.source && row.disabled === false));
    assert.equal(Object.hasOwn(first, 'planRef'), actor === lead);
    assert.deepEqual((await inspect(actor, { skill_query: 'manual-name' })).matchingSkills,
      [{ name: 'manual-name', disabled: false, manualOnly: true }]);
    for (const skill_query of ['ordinary-reviewer', 'disabled-name', 'path-name', 'hidden-name']) {
      assert.deepEqual((await inspect(actor, { skill_query })).matchingSkills, []);
    }
    const browse = await inspect(actor, { skill_query: '*' });
    assert.deepEqual(Object.keys(browse).sort(), ['catalogId', 'matchingSkills', 'nextSkillOffset']);
    const same = await inspect(actor, { skill_query: '*', known_catalog: browse.catalogId });
    assert.equal(same.unchanged, true);
    assert.ok(!('matchingSkills' in same));
    assert.ok(browse.matchingSkills.every(row => !row.source && !row.manualOnly));
    assert.deepEqual((await inspect(actor, { skill_query: '*', full_context: true })).matchingSkills, browse.matchingSkills);
  }
  const mixed = await inspect(lead, { include_facilities: true, mcp_query: 'unconfigured', skill_query: 'lead-only' });
  assert.equal(mixed.facilities.catalogMatch, false);
  assert.equal(mixed.plan.id, plan.id);
  assert.equal(mixed.matchingSkills[0].name, 'lead-only');
  assert.equal(mixed.fullContext, undefined);
  await assert.rejects(inspect(worker, { include_work: true, skill_query: 'unit-1' }), { status: 403 });
  await assert.rejects(inspect(worker, { task_id: 'out-of-scope', skill_query: 'unit-1' }), { status: 403 });
  await assert.rejects(inspect(worker, { role: 'reviewer', skill_query: 'unit-1' }), { status: 403 });
  await assert.rejects(api.call('inspect_context', { skill_query: 'unit-1' }, worker.id, true, () => false), { status: 403 });
  config.orchestration.smartFeatures = { skills: false };
  assert.deepEqual((await inspect(ordinary, { skill_query: 'unit-1' })).matchingSkills, []);
  await assert.rejects(inspect(ordinary, { skill_query: 'unit-1', skill_offset: -1 }), { status: 400 });
  await assert.rejects(inspect(ordinary, { skill_query: 'unit-1', full_context: 'true' }), { status: 400 });
  worker.plan.attemptId = 'superseded';
  for (const options of [{}, { full_context: true }]) {
    await assert.rejects(inspect(worker, { skill_query: 'unit-1', ...options }), { status: 403 });
  }
});

test('an exact plugin skill loads and continues using its current digest', async t => {
  const { call, inspect, ordinary, config, install, root } = fixture(t);
  const pack = path.join(root, '.gigacode', 'extensions', 'example', 'skills');
  const v1 = 'SYNTHETIC V1 CONTENT\n'.repeat(800);
  const v2 = 'SYNTHETIC V2 CONTENT\n'.repeat(800);
  config.agents.fixture.localSkillPacks = ['example'];
  install('plugin-skill', 'purpose: synthetic version one\n', v1, pack);
  const lookup = async () => (await inspect(ordinary, { skill_query: 'plugin-skill' })).matchingSkills;
  const [match] = await lookup();
  assert.equal(match.name, 'plugin-skill');
  assert.equal(match.purpose, 'synthetic version one');
  assert.doesNotMatch(JSON.stringify(match), /SYNTHETIC V1 CONTENT/);
  const request = { name: match.name, phase: 'implementation', reason: 'Probe versioned pagination', delivery: 'inline' };
  const read = args => call(ordinary, 'workflow_skill', args);
  const first = await read(request);
  assert.match(first.text, /SYNTHETIC V1 CONTENT/);
  assert.ok(first.nextOffset > 0);
  const continuation = JSON.parse(first.nextAction.match(/workflow_skill\((\{.*\})\)/u)[1]);
  assert.equal(continuation.name, match.name);
  assert.equal(continuation.digest, first.digest);
  assert.equal(continuation.offset, first.nextOffset);
  const second = await read(continuation);
  assert.equal(second.offset, first.nextOffset);
  assert.equal(second.digest, first.digest);
  assert.match(second.text, /SYNTHETIC V1 CONTENT/);
  install('plugin-skill', 'purpose: synthetic version two\n', v2, pack);
  assert.equal((await lookup())[0].purpose, 'synthetic version two');
  const stale = await read(continuation);
  assert.equal(stale.available, false);
  assert.equal(stale.text, undefined);
  const latest = await read(request);
  assert.notEqual(latest.digest, first.digest);
  assert.match(latest.text, /SYNTHETIC V2 CONTENT/);
});
