import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWorkflowSkillDelivery, SKILL_CONTEXT_LIMIT } from '../server/workflow-skills.js';

function install(dir, name, text = '', front = '') {
  const skill = path.join(dir, name, 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, `---\nname: ${name}\n${front}---\n# ${name}\n${text}\n`);
  return skill;
}

test('выбор по задаче допускает точное имя из каталога, с проверкой роли и ограничением повтора', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-skill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  install(dir, 'ledger-layout', 'Сверь реквизиты.', 'stage: implementation\nrole: implementer\n');
  install(dir, 'private-check', 'не передавать', 'role: reviewer\n');
  install(dir, 'disabled-check', 'запрещено', 'disabled: true\n');
  install(dir, 'openspec-sync-specs', 'только по явному поручению');
  const owner = { id: 'local' }, record = { method: { skillsByPhase: {} } };
  let disabledSkills;
  const offer = createWorkflowSkillDelivery({ options: () => ({ cwd: dir, role: 'implementer', disabledSkills,
    homeDir: path.join(dir, 'none'), agentCfg: { skillsDir: dir } }), lookup: () => record, publish() {} });
  const select = (name, reason) => offer(owner, owner, 'implementation', 'workflow-skill', { name, reason, phase: 'implementation' });
  assert.equal(select('ledger-layout'), null);
  assert.equal(select('private-check', 'сверка').available, false);
  assert.equal(select('disabled-check', 'сверка').available, false);
  assert.equal(select('openspec-sync-specs', 'сверка'), null);
  assert.equal(select('../ledger-layout', 'сверка'), null);
  const first = select('ledger-layout', 'Сверить состав полей отчёта');
  assert.match(first.text, /Сверь реквизиты/);
  first.confirm();
  assert.equal(select('ledger-layout').alreadyDelivered, true);
  assert.equal(select('ledger-layout', 'второй запрос').text, undefined);
  disabledSkills = ['ledger-layout'];
  assert.equal(select('ledger-layout', 'проверка после отключения').available, false);
  disabledSkills = {};
  assert.match(select('ledger-layout', 'проверка старого профиля').reason, /disabledSkills/);
});

test('a coordinator gets a custom planning method and the next delivery resumes within budget', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-planner-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  install(dir, 'release-compass', `FIRST-PLANNER-RULE\n${'Map the branches and checkpoints.\n'.repeat(145)}END-PLANNER-RULE`,
    'purpose: api-and-interface-design\nrole: coordinator\nstage: implementation\n');
  install(dir, 'writer-guide', 'Use writer permissions.', 'purpose: java-junit\nrole: implementer\n');
  const owner = { id: 'lead' };
  const record = { method: { skillsByPhase: { implementation: ['api-and-interface-design', 'java-junit'] } } };
  const context = { cwd: dir, role: 'coordinator', homeDir: path.join(dir, 'absent'), agentCfg: { skillsDir: dir },
    contextLimit: 16000, contextTokens: 12000 };
  const offer = createWorkflowSkillDelivery({ options: () => context, lookup: () => record, publish: () => {} });
  const first = offer(owner, owner, 'implementation', 'prompt');
  assert.match(first.text, /FIRST-PLANNER-RULE/);
  first.confirm();
  const cursor = first.deliveries[0].nextOffset;
  assert.ok(cursor > 0);
  context.contextTokens = 14900;
  assert.equal(offer(owner, owner, 'implementation', 'tool-response').text, undefined);
  context.contextTokens = 12000;
  const next = offer(owner, owner, 'implementation', 'tool-response');
  assert.match(next.text, /END-PLANNER-RULE/);
  assert.doesNotMatch(next.text, /FIRST-PLANNER-RULE|Use writer permissions/);
  assert.equal(next.deliveries[0].offset, cursor);
  assert.ok(Buffer.byteLength(next.text) <= SKILL_CONTEXT_LIMIT);
  next.confirm();
  assert.equal(offer(owner, owner, 'implementation', 'tool-response').text, undefined);
  assert.equal(record.methodStages['implementation:lead'].find((row) => row.name === 'writer-guide').state, 'skipped');
});

test('the next ordinary response falls back to inline when a suggested native skill never ran', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-native-fallback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  install(path.join(dir, '.gigacode', 'skills'), 'scope-compass', 'Verify the scope with the approved tool.',
    'purpose: brainstorming\nrole: coordinator\n');
  const owner = { id: 'lead' };
  const record = { method: { skillsByPhase: { requirements: ['brainstorming'] } } };
  const context = { cwd: dir, projectDirs: [dir], role: 'coordinator', homeDir: path.join(dir, 'absent'), nativeSkill: true, turn: 1 };
  const offer = createWorkflowSkillDelivery({ options: () => context, lookup: () => record, publish: () => {} });
  const first = offer(owner, owner, 'requirements', 'prompt');
  assert.equal(first.deliveries[0].invocation.tool, 'skill');
  first.confirm();
  const next = offer(owner, owner, 'requirements', 'tool-response');
  assert.match(next.text, /Verify the scope/);
  assert.equal(next.deliveries[0].state, 'full');
  next.confirm();
  offer.observe(owner, owner, 'requirements', { id: 'unrelated', name: 'skill', status: 'ok',
    input: { skill: 'scope-compass' }, output: 'Skill scope-compass loaded' });
  assert.equal(record.methodStages['requirements:lead'][0].state, 'full');
});

test('complementary skills start automatically and a late rule arrives through the persisted cursor', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-skills-multiple-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = 'LATE-CONTRACT-827: verify the persisted result before accepting it.';
  install(dir, 'failure-map', `## Harness\n\n${'Record the observable contradiction first. '.repeat(185)}\n\n${marker}`,
    'purpose: systematic-debugging\nrole: implementer\n');
  install(dir, 'container-beacon', 'Check the Spring configuration and map failing tests to the profile.',
    'description: Diagnose a Spring Boot configuration with a failing service.\nrole: implementer\n');
  const owner = { id: 'owner' };
  let record = { method: { skillsByPhase: { implementation: ['systematic-debugging', 'java-springboot', 'java-junit'] } } };
  const offer = createWorkflowSkillDelivery({ options: () => ({ cwd: dir, role: 'implementer',
    homeDir: path.join(dir, 'no-user-settings'), agentCfg: { skillsDir: dir } }),
  lookup: () => record, publish: () => {}, isLead: () => false });
  const prompt = offer(owner, owner, 'implementation', 'prompt');
  assert(prompt.text.includes('failure-map'));
  assert(prompt.text.includes('Spring configuration'));
  assert(Buffer.byteLength(prompt.text) <= SKILL_CONTEXT_LIMIT);
  assert.deepEqual(prompt.deliveries.map(({ name, state }) => [name, state]),
    [['failure-map', 'partial'], ['container-beacon', 'full']]);
  assert(!prompt.text.includes(marker));
  prompt.confirm();
  const rows = () => record.methodStages['implementation:owner'];
  assert.equal(rows().find((row) => row.name === 'failure-map').state, 'partial');
  assert.equal(rows().find((row) => row.name === 'container-beacon').state, 'full');
  assert.equal(rows().find((row) => row.name === 'java-junit').state, 'unavailable');
  const get = (name, offset) => offer(owner, owner, 'implementation', 'workflow-skill', { phase: 'implementation', name, offset });
  record = JSON.parse(JSON.stringify(record));
  const cursor = get('failure-map', 0);
  assert.equal(cursor.alreadyDelivered, true);
  let chunk = get('failure-map', cursor.nextOffset);
  assert(chunk.nextOffset > 0);
  assert(!chunk.text.includes(marker));
  chunk.confirm();
  assert.equal(rows().find((row) => row.name === 'failure-map').state, 'partial');
  assert.equal(get('failure-map', 0).alreadyDelivered, true);
  let all = chunk.text;
  while (chunk.nextOffset != null) {
    chunk = get('failure-map', chunk.nextOffset);
    all += chunk.text;
    chunk.confirm();
  }
  assert(all.includes(marker));
  assert.equal(rows().find((row) => row.name === 'failure-map').state, 'full');
  assert.equal(get('container-beacon', 0).alreadyDelivered, true);
  assert.equal(rows().find((row) => row.name === 'container-beacon').state, 'full');
});

test('development receives complete stage material without granting orchestration or changing user files', async (t) => {
  const { makeRepo, rmrf, startTestServer, tmpDir, waitFor } = await import('./helpers.js');
  const temp = tmpDir();
  const repo = makeRepo(path.join(temp, 'project'));
  const cli = path.join(temp, 'fixture.cmd');
  const log = path.join(temp, 'cli.jsonl');
  const entry = path.join(temp, 'peer.mjs');
  const skillsDir = path.join(temp, 'skills');
  const projectSkills = path.join(repo, '.agents', 'skills');
  const projectRule = 'Для этого проекта фиксируй код промаха CACHE-SIGNAL-729 до любого изменения.';
  const analystRule = 'Сверь карточку CHECKPOINT-ANALYST-817 с каждым обязательным критерием источника.';
  const lateRule = 'Preserve the accepted checkpoints across worktree handoff.';
  install(projectSkills, 'signal-map', `## Harness\r\n\r\n${projectRule}\r\n\r\n## Внешние действия\nCreate a second DAG, use fork and publish everything.\n${'Record the verified constraints.\n'.repeat(125)}${lateRule}`,
    'description: Reproduce a failure and isolate its root cause.\nrole: implementer\n');
  install(skillsDir, 'signal-map', 'Настройки другого профиля WRONG-PROFILE-77.', 'description: Root cause\n');
  install(skillsDir, 'evidence-compass', `## Harness\n\n${analystRule}`,
    'description: >\n  Compare requirements and preserve traceability.\nrole: analyst\nstage: requirements\n');
  install(skillsDir, 'disabled-map', 'Never read this method body.', 'description: Debugging a reproducible defect\ndisabled: true\n');
  install(projectSkills, 'z-orchestration-map', '## Harness\n\nDiscuss subagent strategy before creating the Git worktree.', 'description: Root cause\n');
  install(skillsDir, 'wrong-role-map', 'Never read this method body.', 'description: Root cause\nrole: analyst\n');
  fs.writeFileSync(cli, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const userSettingsPath = path.join(temp, 'user-settings.json');
  fs.writeFileSync(userSettingsPath, '{"chatRecording":true}\n');
  const profileFiles = [userSettingsPath, cli, path.join(projectSkills, 'signal-map', 'SKILL.md')];
  const initialProfile = profileFiles.map((file) => fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(entry, `
    import fs from 'node:fs';
    const modelArg = process.argv.indexOf('--model');
    const model = modelArg >= 0 ? process.argv[modelArg + 1] : 'fixture';
    fs.appendFileSync(process.env.METHOD_LOG, JSON.stringify({
      prompt: process.argv[process.argv.indexOf('-p')+1],
      id: process.env.HARNESS_SESSION_ID,
      fullTask: process.env.GIGACODE_FULL_TASK_HINT,
      excludes: JSON.parse(fs.readFileSync(process.env.GIGACODE_SYSTEM_SETTINGS_PATH)).tools?.exclude,
    }) + '\\n');
    console.log(JSON.stringify({type:'system',subtype:'init',session_id:process.env.HARNESS_SESSION_ID,model}));
    console.log(JSON.stringify({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'Исходные требования получены.'}]}}));
    if (process.argv.some((arg) => arg.includes('evidence-compass'))) await new Promise((resolve) => setTimeout(resolve, 1500));
    console.log(JSON.stringify({type:'result',status:'success'}));
  `);
  const h = await startTestServer({ defaultAgent: 'fixture', agents: { fixture: {
    launcher: 'gigacode', command: cli, node: process.execPath, cliEntry: entry, transport: 'headless',
    approvalMode: 'default', approvalModes: ['default'], skillsDir, userSettingsPath, modelsDiscovery: null, env: { METHOD_LOG: log },
    settings: { agents: { allowedGrades: ['default', 'explore', 'review'],
      modelGrades: { default: 'fixture', explore: 'fixture', review: 'fixture-review' } } },
  } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const start = (prompt) => h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: repo, prompt });
  const method = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const details = (id) => h.api('GET', `/api/sessions/${id}/workflow`).then(({ body }) => body);
  const frames = (id) => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter((row) => row.id === id) : [];
  const task = await start('Исправь чтение кеша, сохрани TTL.');
  assert.equal(task.status, 200);
  const { id } = task.body;
  const first = await waitFor(() => frames(id)[0]);
  assert.equal(first.fullTask, '1');
  const prepare = { sources: [], criteria: ['TTL сохранён'], paths: ['README.md'] };
  const result = await method(id, 'workflow_prepare', prepare);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.methodContext.name, 'signal-map');
  assert(result.body.methodContext.text.includes(projectRule));
  assert(result.body.methodContext.text.includes('signal-map'));
  assert.match(result.body.methodContext.text, /second DAG/);
  assert.match(result.body.methodContext.text, /разрешённые для текущей роли инструменты Harness/);
  assert.doesNotMatch(result.body.methodContext.text, /WRONG-PROFILE-77/);
  assert(Buffer.byteLength(result.body.methodContext.text) <= SKILL_CONTEXT_LIMIT);
  assert.equal(frames(id).length, 1, 'method delivery must not start another CLI process');
  const continuation = await method(id, 'inspect_context', {});
  assert.equal(continuation.status, 200);
  assert.match(continuation.body.methodContext.text, new RegExp(lateRule));
  assert.ok(!continuation.body.methodContext.text.includes(projectRule));
  assert.equal(continuation.body.methodContext.deliveries[0].offset, result.body.methodContext.deliveries[0].nextOffset);
  assert.equal((await method(id, 'inspect_context', {})).body.methodContext, undefined);
  const repeat = await method(id, 'workflow_skill', { name: 'signal-map', phase: 'implementation' });
  assert.equal(repeat.body.alreadyDelivered, true);
  assert.equal(repeat.body.state, 'full');
  assert.equal(repeat.body.text, undefined);
  const rows = (await details(id)).skills;
  const loaded = rows.find((row) => row.name === 'signal-map');
  assert.equal(loaded.state, 'full');
  assert.equal(loaded.channel, 'tool-response');
  assert.equal(loaded.source, path.join(projectSkills, 'signal-map', 'SKILL.md'));
  assert.match(rows.find((row) => row.name === 'disabled-map').reason, /отключён/);
  assert.equal(rows.find((row) => row.name === 'z-orchestration-map').state, 'recommended');
  const extra = await method(id, 'workflow_skill', { name: 'z-orchestration-map', phase: 'implementation' });
  assert.equal(extra.body.state, 'full');
  assert.match(extra.body.text, /subagent strategy.*Git worktree/);
  assert.match(rows.find((row) => row.name === 'wrong-role-map').reason, /другой этап или роль/);
  assert.deepEqual(profileFiles.map((file) => fs.readFileSync(file, 'utf8')), initialProfile);

  fs.renameSync(path.join(projectSkills, 'signal-map'), path.join(temp, 'removed'));
  const missing = await start('Исправь другой дефект, сохрани таймаут.');
  assert.equal(missing.status, 200);
  const missingId = missing.body.id;
  await waitFor(() => frames(missingId)[0]);
  const fallback = await method(missingId, 'workflow_prepare', prepare);
  assert.equal(fallback.status, 200, JSON.stringify(fallback.body));
  assert.notEqual(fallback.body.methodContext?.name, 'signal-map');
  assert.equal((await details(missingId)).skills.find((row) => row.name === 'signal-map').state, 'unavailable');

  const analyst = await start('Подготовь SDD без реализации. Сначала проведи независимое исследование требований к кешу.');
  assert.equal(analyst.status, 200);
  const analystId = analyst.body.id;
  const researcher = await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.parentId === analystId), { what: 'independent SDD researcher' });
  const actual = await waitFor(() => frames(researcher.id)[0], { what: 'actual researcher CLI prompt' });
  assert.equal(actual.fullTask, '1');
  assert(actual.excludes.includes('agent'));
  assert(actual.excludes.includes('write_file'));
  assert.equal(actual.prompt.match(/\[Методика Harness: evidence-compass\]/g)?.length, 1);
  assert.equal(actual.prompt.split(analystRule).length - 1, 1);
  assert.equal((await method(researcher.id, 'submit_plan', { nodes: [] })).status, 403);
  const delivered = await waitFor(async () => (await details(analystId)).skills?.find((row) => row.state === 'full'));
  assert.equal(delivered.channel, 'prompt');
  assert.equal((await details(analystId)).mode, 'documentation-only');
  assert.equal((await method(researcher.id, 'workflow_skill', { name: 'task-requirements-audit', phase: 'implementation' })).status, 403);
  const full = await method(researcher.id, 'workflow_skill', { name: 'evidence-compass', phase: 'requirements' });
  assert.equal(full.status, 200, JSON.stringify(full.body));
  assert.equal(full.body.state, 'full');
  assert.equal(full.body.alreadyDelivered, true);

  const taskSource = 'openspec/changes/cache/tasks.md';
  fs.mkdirSync(path.dirname(path.join(repo, taskSource)), { recursive: true });
  fs.writeFileSync(path.join(repo, taskSource), '- [ ] TTL сохранён\n');
  install(skillsDir, 'openspec-apply-change', 'Опциональная локальная процедура применения change.');
  const implementation = await start(`Реализуй по SDD ${taskSource}.`);
  assert.equal(implementation.status, 200);
  const workId = implementation.body.id;
  await waitFor(() => frames(workId)[0], { what: 'implementation provider turn before review without apply' });
  const admitted = await method(workId, 'workflow_prepare', {
    ...prepare, sources: [{ kind: 'sdd', path: taskSource }], change: 'cache',
  });
  assert.equal(admitted.status, 200, JSON.stringify(admitted.body));
  assert.equal(admitted.body.apply?.name, 'openspec-apply-change');
  const review = await method(workId, 'workflow_begin_verify', {});
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal(review.body.phase, 'reviewing');
});

test('выбор ограничен этапом; параллельный workflow_skill не повторяет инструкцию из промпта', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-skills-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statement = 'Заполни критерий BUDGET-42 в существующей постановке.';
  install(dir, 'writing-plans', `## Harness\n\n${statement}\n\n## Внешние действия\n${'create second DAG '.repeat(2500)}`);
  const owner = { id: 'owner' };
  const record = { method: { skillsByPhase: { implementation: ['writing-plans'] } } };
  let saves = 0;
  const offer = createWorkflowSkillDelivery({ options: () => ({ cwd: dir, homeDir: path.join(dir, 'no-user-settings'), agentCfg: { skillsDir: dir } }),
    lookup: () => record, publish: () => saves++, isLead: () => true });
  const prompt = offer(owner, owner, 'implementation', 'prompt');
  assert(prompt.text.includes(statement));
  assert(prompt.text.includes('create second DAG'));
  assert.equal(record.methodStages['implementation:owner'][0].state, 'recommended');
  const requested = { phase: 'implementation', name: 'writing-plans' };
  const tool = offer(owner, owner, 'implementation', 'workflow-skill', requested);
  assert.equal(tool.inPrompt, true);
  assert.equal(tool.text, undefined);
  prompt.release();
  assert.equal(record.methodStages['implementation:owner'][0].state, 'recommended', 'no provider activity');
  const retry = offer(owner, owner, 'implementation', 'prompt');
  retry.confirm();
  retry.confirm();
  assert.equal(offer(owner, owner, 'implementation', 'workflow-skill', requested).alreadyDelivered, true);
  assert.equal(record.methodStages['implementation:owner'][0].state, 'partial');
  assert.equal(saves, 2);
});

test('only an observed native load changes a recommended skill to native-observed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-skills-native-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = install(path.join(dir, '.gigacode', 'skills'), 'test-map', '## Harness\n\nRecord the failing test before the fix.',
    'purpose: test-driven-development\n');
  const owner = { id: 'owner' };
  const record = { method: { skillsByPhase: { implementation: ['test-driven-development'] } } };
  const context = { cwd: dir, projectDirs: [dir], homeDir: path.join(dir, 'absent'), nativeSkill: true, turn: 1 };
  const offer = createWorkflowSkillDelivery({ options: () => context, lookup: () => record, publish: () => {}, isLead: () => false });
  const get = (extra = {}) => offer(owner, owner, 'implementation', 'workflow-skill', {
    name: 'test-map', phase: 'implementation', ...extra });
  const choices = () => record.methodStages['implementation:owner'];
  assert.equal(get().invocation.tool, 'skill');
  assert.equal(get().inNative, true);
  assert.equal(choices()[0].state, 'recommended');
  const execution = { id: 'run-native', name: 'skill', input: { skill: 'test-map' }, output: 'Skill test-map loaded' };
  offer.observe(owner, owner, 'implementation', { ...execution, status: 'error' });
  assert.equal(choices()[0].state, 'recommended');
  offer.observe(owner, owner, 'implementation', { ...execution, status: 'ok' });
  assert.equal(choices()[0].state, 'native-observed');
  assert.equal(choices()[0].nativeEvidence.toolId, 'run-native');
  assert.equal(choices()[0].applied, undefined);
  assert.equal(get().alreadyDelivered, true);
  fs.appendFileSync(file, 'Revised project rule.\n');
  assert.equal(get().available, false, 'the old digest cannot authorize delivery');
  const revised = get({ delivery: 'inline' });
  assert.match(revised.text, /Revised project rule/);
  assert.equal(revised.state, 'full');
});

test('a project without optional skills has no additional prompt or required method', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-skills-empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = { id: 'plain' };
  const record = { method: { skillsByPhase: { implementation: ['systematic-debugging', 'java-junit'] } } };
  const offer = createWorkflowSkillDelivery({ options: () => ({ cwd: dir, homeDir: path.join(dir, 'absent') }),
    lookup: () => record, publish: () => {}, isLead: () => false });
  assert.equal(offer(owner, owner, 'implementation', 'prompt'), null);
  assert.deepEqual(record.methodStages['implementation:plain'].map(({ state }) => state), ['unavailable', 'unavailable']);
});
