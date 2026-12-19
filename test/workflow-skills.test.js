import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createWorkflowSkillDelivery, SKILL_CONTEXT_LIMIT, workflowSkillSelection } from '../server/workflow-skills.js';
import { taskMethod } from '../server/task-method.js';

function install(dir, name, text = '', front = '') {
  const skill = path.join(dir, name, 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, `---\nname: ${name}\n${front}---\n# ${name}\n${text}\n`);
  return skill;
}

test('neither a project manifest nor keywords in the request select skills for the agent', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'task-skill-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const skillsDir = path.join(cwd, 'skills');
  fs.writeFileSync(path.join(cwd, 'pom.xml'), '<project><artifactId>spring-boot</artifactId></project>');
  install(skillsDir, 'a', 'Upgrade', 'description: Migrate Spring Boot applications\n');
  install(skillsDir, 'b', 'Develop', 'description: Develop Spring Boot services\n');
  for (const request of ['Поправь код', 'Обнови версию Spring Boot', '🧩']) {
    const names = taskMethod({ cwd, request, paths: ['src/main/java/DataService.java'] }).skillsByPhase.implementation;
    assert.deepEqual(names, []);
    const result = workflowSkillSelection({ names, phase: 'implementation', options: {
      cwd, homeDir: cwd, role: 'implementer', agentCfg: { skillsDir },
    } });
    assert.deepEqual(result.rows, []);
    assert.equal(result.materials.size, 0);
  }
});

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
  const continuation = JSON.parse(/workflow_skill\((\{[^\n]+?\})\)/.exec(first.text)[1]);
  assert.deepEqual(continuation, { phase: 'implementation', name: 'release-compass', offset: cursor,
    digest: first.deliveries[0].digest, delivery: 'inline' });
  assert.ok(Buffer.byteLength(first.text) <= SKILL_CONTEXT_LIMIT);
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
    'purpose: java-springboot\ndescription: Diagnose a Spring Boot configuration with a failing service.\nrole: implementer\n');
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
    // Keep the first prompt active while the test calls its tools. Ending it can schedule normal follow-through.
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(process.env.METHOD_LOG + '.read') && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 25));
    if (process.argv.some((arg) => arg.includes('исследован'))) await new Promise((resolve) => setTimeout(resolve, 1500));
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
  assert.equal(first.fullTask, undefined);
  const menu = await method(id, 'inspect_context', { skill_query: '*' });
  assert.equal(menu.body.skillPhase, 'requirements');
  const early = await method(id, 'workflow_skill', { name: 'signal-map', phase: 'implementation', reason: 'Проверить правило' });
  assert.equal(early.status, 200);
  assert.equal(early.body.phase, 'requirements');
  assert.match(early.body.text, /CACHE-SIGNAL-729/);
  assert(early.body.text.includes(projectRule));
  assert.match(early.body.text, /second DAG/);
  assert.match(early.body.instruction, /разрешённые для текущей роли инструменты Harness/);
  assert.doesNotMatch(early.body.text, /WRONG-PROFILE-77/);
  assert(Buffer.byteLength(early.body.text) <= SKILL_CONTEXT_LIMIT);
  const next = JSON.parse(early.body.nextAction.match(/workflow_skill\((.*)\)/)[1]);
  assert.equal(next.phase, 'requirements');
  const continued = await method(id, 'workflow_skill', next);
  assert.equal(continued.status, 200);
  assert.equal(continued.body.offset, early.body.nextOffset);
  assert.match(continued.body.text, new RegExp(lateRule));
  assert.ok(!continued.body.text.includes(projectRule));
  const prepare = { sources: [], criteria: ['TTL сохранён'], paths: ['README.md'] };
  const result = await method(id, 'workflow_prepare', prepare);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.methodContext, undefined);
  const choose = (name, more) => method(id, 'workflow_skill', { name, phase: 'implementation', reason: 'Проверить правило', ...more });
  const selected = await choose('signal-map');
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  assert.equal(selected.body.name, 'signal-map');
  assert.equal(selected.body.digest, early.body.digest);
  assert.equal(selected.body.alreadyDelivered, true);
  assert.equal(selected.body.text, undefined);
  assert.equal(frames(id).length, 1, 'method delivery must not start another CLI process');
  assert.equal((await method(id, 'inspect_context', {})).body.methodContext, undefined);
  const repeat = await choose('signal-map');
  assert.equal(repeat.body.alreadyDelivered, true);
  assert.equal(repeat.body.state, 'full');
  assert.equal(repeat.body.text, undefined);
  const rows = (await details(id)).skills;
  const loaded = rows.find(row => row.name === 'signal-map' && row.phase === 'implementation');
  assert.equal(loaded.state, 'full');
  assert.equal(loaded.channel, 'workflow-skill');
  assert.equal(loaded.source, path.join(projectSkills, 'signal-map', 'SKILL.md'));
  assert.match((await choose('disabled-map')).body.reason, /отключён/);
  assert.ok(!rows.some(row => row.name === 'z-orchestration-map'));
  const extra = await choose('z-orchestration-map');
  assert.equal(extra.body.state, 'full');
  assert.match(extra.body.text, /subagent strategy.*Git worktree/);
  assert.match((await choose('wrong-role-map')).body.reason, /другой этап или роль/);
  assert.deepEqual(profileFiles.map((file) => fs.readFileSync(file, 'utf8')), initialProfile);
  fs.writeFileSync(log + '.read', '');

  fs.renameSync(path.join(projectSkills, 'signal-map'), path.join(temp, 'removed-project-skill'));
  fs.renameSync(path.join(skillsDir, 'signal-map'), path.join(temp, 'removed-profile-skill'));
  const missing = await start('Исправь другой дефект, сохрани таймаут.');
  assert.equal(missing.status, 200);
  const missingId = missing.body.id;
  await waitFor(() => frames(missingId)[0]);
  const fallback = await method(missingId, 'workflow_prepare', prepare);
  assert.equal(fallback.status, 200, JSON.stringify(fallback.body));
  assert.equal(fallback.body.methodContext, undefined);
  const other = await method(missingId, 'workflow_skill', { name: 'z-orchestration-map', phase: 'implementation',
    reason: 'Check the applicable method.' });
  assert.equal(other.body.name, 'z-orchestration-map');
  assert.doesNotMatch(other.body.text, /CACHE-SIGNAL-729|WRONG-PROFILE-77/);
  assert.ok((await details(missingId)).skills.every(row => row.name !== 'signal-map'));

  const analyst = await start('Подготовь SDD без реализации. Сначала проведи независимое исследование требований к кешу.');
  assert.equal(analyst.status, 200);
  const analystId = analyst.body.id;
  const researcher = await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.parentId === analystId), { what: 'independent SDD researcher' });
  const actual = await waitFor(() => frames(researcher.id)[0], { what: 'actual researcher CLI prompt' });
  assert.equal(actual.fullTask, undefined);
  assert(actual.excludes.includes('agent'));
  assert(actual.excludes.includes('write_file'));
  assert.ok(!actual.prompt.includes(analystRule));
  assert.equal((await method(researcher.id, 'submit_plan', { nodes: [] })).status, 403);
  assert.equal((await details(analystId)).mode, 'documentation-only');
  assert.equal((await method(researcher.id, 'workflow_skill', { name: 'task-requirements-audit', phase: 'implementation' })).status, 403);
  const load = () => method(researcher.id, 'workflow_skill', { name: 'evidence-compass', phase: 'requirements', reason: 'Check evidence.' });
  const full = await load();
  assert.equal(full.status, 200, JSON.stringify(full.body));
  assert.equal(full.body.state, 'full');
  assert.ok(full.body.text.includes(analystRule));
  assert.equal((await load()).body.alreadyDelivered, true);
  const delivered = await waitFor(async () => (await details(analystId)).skills?.find(row => row.state === 'full'));
  assert.equal(delivered.channel, 'workflow-skill');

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

test('a stored purpose matches explicit bindings only, never incidental prose or directory words', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-intent-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const skillsDir = path.join(cwd, 'skills');
  install(skillsDir, 'blue-map', 'Bound', 'purpose: diagnose-failure\nrole: implementer\n');
  install(skillsDir, 'paper-lantern', 'Not bound', 'description: Reproduce a failure and isolate its root cause.\n');
  install(skillsDir, 'root-cause-notes', 'Also not bound');
  install(skillsDir, 'wrong-role', 'Reviewer instructions.', 'purpose: diagnose-failure\nrole: reviewer\n');
  const options = { cwd, role: 'implementer', homeDir: path.join(cwd, 'absent'), agentCfg: { skillsDir } };
  const names = ['intent/diagnose-failure', 'intent/arbitrary-bound-method'];
  const { rows, materials } = workflowSkillSelection({ names, phase: 'implementation', options });
  assert.deepEqual(rows.filter(row => row.state === 'recommended').map(row => row.name), ['blue-map']);
  assert.equal(materials.size, 1);
  assert.equal(rows.find(row => row.name === 'wrong-role').state, 'skipped');
  const unavailable = rows.find(row => row.name === 'arbitrary-bound-method');
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.source, undefined);
});

test('saved review selections keep reviewer and author methods in separate phases', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-review-intent-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  install(cwd, 'envelope', 'Send the diff and evidence.', 'description: Request an independent code review.\n');
  install(cwd, 'reply-card', 'Resolve each comment with evidence.', 'description: Triage feedback from an independent code review.\n');
  const owner = { id: 'dev' }, reviewer = { id: 'rev', role: 'reviewer' };
  const record = { method: { skillsByPhase: { review: ['envelope', 'reply-card'] } } };
  const offer = createWorkflowSkillDelivery({
    options: recipient => ({ cwd, homeDir: path.join(cwd, 'absent'), agentCfg: { skillsDir: cwd },
      role: recipient === reviewer ? 'reviewer' : 'implementer' }), lookup: () => record, publish() {},
  });
  assert.deepEqual(offer(owner, reviewer, 'review', 'prompt').recommendations.map(r => r.name), ['envelope']);
  assert.deepEqual(offer(owner, owner, 'review-feedback', 'prompt').recommendations.map(r => r.name), ['reply-card']);
});

test('same explicit method across stages is delivered once per context, without ignoring access', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-exact-stages-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  install(cwd, 'desk-note', 'Check the number of entries.');
  const owner = { id: 'dev' };
  const record = { method: { skillsByPhase: {} } };
  let contextEpoch = 1;
  const offer = createWorkflowSkillDelivery({
    options: () => ({ cwd, homeDir: path.join(cwd, 'absent'), agentCfg: { skillsDir: cwd }, role: 'implementer', contextEpoch }),
    lookup: () => record, publish() {},
  });
  const read = phase => offer(owner, owner, phase, 'workflow-skill', { name: 'desk-note', phase, reason: 'Audit', delivery: 'inline' });
  const initial = read('implementation');
  assert.ok(initial.text);
  initial.confirm();
  for (const phase of ['review', 'completion']) {
    const result = read(phase);
    assert.equal(result.alreadyDelivered, true);
    assert.equal(result.text, undefined);
  }
  contextEpoch++;
  assert.equal(read('review').text, initial.text);
});

test('an exact skill chosen on a saved task remains accessible after stage intents are recomputed', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-intent-save-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  install(cwd, 'desk-note', 'Check the number of entries.');
  const owner = { id: 'dev' };
  let record = { method: { skillsByPhase: { implementation: [] } } };
  const offer = createWorkflowSkillDelivery({
    options: () => ({ cwd, homeDir: path.join(cwd, 'absent'), agentCfg: { skillsDir: cwd }, role: 'implementer' }),
    lookup: () => record, publish() {},
  });
  const read = reason => offer(owner, owner, 'implementation', 'workflow-skill', { name: 'desk-note', phase: 'implementation', reason });
  const initial = read('Check the entries');
  assert.match(initial.text, /Check the number of entries/);
  initial.confirm();
  record = JSON.parse(JSON.stringify(record));
  record.method = taskMethod({ cwd, request: { defect: true } });
  assert.equal(read().alreadyDelivered, true);
  assert.equal(read().digest, initial.digest);
});

test('intent matching and exact selection both honor merged profile disables and SKILL.md invocation gates', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-intent-gates-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const intent = 'intent/diagnose-failure';
  const purpose = 'purpose: diagnose-failure\n';
  install(cwd, 'almanac', 'Automatic advice.', purpose);
  install(cwd, 'pinboard', 'Explicitly selected advice.', purpose);
  install(cwd, 'archived', 'Blocked profile body.', purpose);
  install(cwd, 'paused', 'Blocked session body.', purpose);
  install(cwd, 'local-off', 'Disabled metadata body.', purpose + 'disabled: true\n');
  install(cwd, 'hand-start', 'Manual body.', purpose + 'disable-model-invocation: true\n');
  install(cwd, 'touch-first', 'Gated body.', purpose + 'paths:\n  - src/**/*.js\n');
  install(cwd, 'excluded', 'Hidden body.', purpose + 'user-invocable: false\ndisable-model-invocation: true\n');
  const owner = { id: 'dev' };
  const record = { method: { skillsByPhase: { implementation: [intent, 'pinboard'] } } };
  const offer = createWorkflowSkillDelivery({
    options: () => ({ cwd, homeDir: path.join(cwd, 'absent'), role: 'implementer', disabledSkills: ['paused'],
      agentCfg: { skillsDir: cwd, disabledSkills: ['archived'] } }), lookup: () => record, publish() {},
  });
  const result = offer(owner, owner, 'implementation', 'prompt');
  assert.deepEqual(result.recommendations.map(row => row.name), ['pinboard', 'almanac']);
  assert.equal(result.deliveries[0].name, 'pinboard');
  assert.doesNotMatch(result.text, /Blocked|Disabled|Manual|Gated|Hidden/);
  const rows = record.methodStages['implementation:dev'];
  assert.ok(rows.every(row => row.name !== 'excluded'));
  const read = name => offer(owner, owner, 'implementation', 'workflow-skill', { name, phase: 'implementation', reason: 'Confirm exact choice' });
  assert.equal(read('excluded'), null);
  for (const [name, reason] of [
    ['archived', /отключён/], ['paused', /отключён/], ['local-off', /отключён/],
    ['hand-start', /явному выбору/], ['touch-first', /по пути/],
  ]) {
    assert.equal(rows.find(row => row.name === name).state, 'skipped');
    const denied = read(name);
    assert.equal(denied.available, false);
    assert.match(denied.reason, reason);
    assert.equal(denied.text, undefined);
  }
  assert.equal(read('pinboard').inPrompt, true);
});

test('declared intent matches outrank descriptions and blocked matches cannot exhaust the recommendation or history budget', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-intent-priority-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const description = 'description: Reproduce a failure and isolate its root cause.\n';
  for (let i = 0; i < 25; i++) install(cwd, 'blocked-' + String(i).padStart(2, '0'), 'Blocked body.', description + 'purpose: diagnose-failure\ndisabled: true\n');
  install(cwd, 'hidden-note', 'Hidden body.', description + 'user-invocable: false\ndisable-model-invocation: true\n');
  install(cwd, 'inferred-note', 'Inferred body.', description);
  install(cwd, 'pinned-note', 'Declared diagnostic method.', 'purpose: diagnose-failure\n');
  install(cwd, 'test-plan', 'Declared test method.', 'purpose: verify-behavior-with-tests\n');
  const owner = { id: 'dev' };
  const record = { method: { skillsByPhase: { implementation: ['hidden-note', 'intent/diagnose-failure', 'intent/verify-behavior-with-tests'] } } };
  const offer = createWorkflowSkillDelivery({
    options: () => ({ cwd, homeDir: path.join(cwd, 'absent'), role: 'implementer', agentCfg: { skillsDir: cwd } }),
    lookup: () => record, publish() {},
  });
  const result = offer(owner, owner, 'implementation', 'prompt');
  assert.deepEqual(result?.deliveries.map(row => row.name), ['pinned-note', 'test-plan']);
  assert.deepEqual(result.recommendations.map(row => row.name), ['pinned-note', 'test-plan']);
  assert.doesNotMatch(result.text, /Blocked body|Hidden body|Inferred body/);
  assert.ok(Buffer.byteLength(result.text) <= SKILL_CONTEXT_LIMIT);
  const rows = record.methodStages['implementation:dev'];
  assert.equal(rows.length, 24);
  assert.ok(rows.some(row => row.state === 'skipped'));
  assert.ok(rows.every(row => row.name !== 'hidden-note'));
});
