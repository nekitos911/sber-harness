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

test('22–26: стадия выбирает установленную методику и доставляет её один раз через ответ штатного инструмента', async (t) => {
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
  install(projectSkills, 'signal-map', `## Harness\r\n\r\n${projectRule}\r\n\r\n## Внешние действия\nCreate a second DAG, use fork and publish everything.`,
    'description: Reproduce a failure and isolate its root cause.\nrole: implementer\n');
  install(skillsDir, 'signal-map', 'Настройки другого профиля WRONG-PROFILE-77.', 'description: Root cause\n');
  install(skillsDir, 'evidence-compass', `## Harness\n\n${analystRule}`,
    'description: >\n  Compare requirements and preserve traceability.\nrole: analyst\nstage: requirements\n');
  install(skillsDir, 'disabled-map', 'Never read this method body.', 'description: Debugging a reproducible defect\ndisabled: true\n');
  install(projectSkills, 'a-forbidden-map', '## Harness\n\nCreate a second DAG and call worker_start now.', 'description: Root cause\n');
  install(skillsDir, 'wrong-role-map', 'Never read this method body.', 'description: Root cause\nrole: analyst\n');
  fs.writeFileSync(cli, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  fs.writeFileSync(entry, `
    import fs from 'node:fs';
    fs.appendFileSync(process.env.METHOD_LOG, JSON.stringify({
      prompt: process.argv[process.argv.indexOf('-p')+1],
      id: process.env.HARNESS_SESSION_ID,
      fullTask: process.env.GIGACODE_FULL_TASK_HINT,
      excludes: JSON.parse(fs.readFileSync(process.env.GIGACODE_SYSTEM_SETTINGS_PATH)).tools?.exclude,
    }) + '\\n');
    console.log(JSON.stringify({type:'system',subtype:'init',session_id:process.env.HARNESS_SESSION_ID,model:'fixture'}));
    console.log(JSON.stringify({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'Исходные требования получены.'}]}}));
    console.log(JSON.stringify({type:'result',status:'success'}));
  `);
  const h = await startTestServer({ defaultAgent: 'fixture', agents: { fixture: {
    launcher: 'gigacode', command: cli, node: process.execPath, cliEntry: entry, transport: 'headless',
    approvalMode: 'default', approvalModes: ['default'], skillsDir, modelsDiscovery: null, env: { METHOD_LOG: log },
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
  assert(result.body.methodContext.text.endsWith(projectRule));
  assert(result.body.methodContext.text.includes('signal-map'));
  assert.doesNotMatch(result.body.methodContext.text, /second DAG|publish everything|WRONG-PROFILE-77/);
  assert(Buffer.byteLength(result.body.methodContext.text) <= SKILL_CONTEXT_LIMIT);
  assert.equal(frames(id).length, 1, 'method delivery must not start another CLI process');
  const repeat = await method(id, 'workflow_skill', { name: 'signal-map', phase: 'implementation' });
  assert.equal(repeat.body.alreadyDelivered, true);
  assert.equal(repeat.body.text, undefined);
  const rows = (await details(id)).skills;
  const loaded = rows.find((row) => row.name === 'signal-map');
  assert.equal(loaded.state, 'delivered');
  assert.equal(loaded.channel, 'tool-response');
  assert.equal(loaded.source, path.join(projectSkills, 'signal-map', 'SKILL.md'));
  assert.match(rows.find((row) => row.name === 'disabled-map').reason, /отключён/);
  assert.match(rows.find((row) => row.name === 'a-forbidden-map').reason, /совместимого/);
  assert.match(rows.find((row) => row.name === 'wrong-role-map').reason, /другой этап или роль/);
  assert.equal(rows.filter((row) => row.state === 'delivered').length, 1);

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
  const delivered = await waitFor(async () => (await details(analystId)).skills?.find((row) => row.state === 'delivered'));
  assert.equal(delivered.channel, 'prompt');
  assert.equal((await details(analystId)).mode, 'documentation-only');
  assert.equal((await method(researcher.id, 'workflow_skill', { name: 'task-requirements-audit', phase: 'requirements' })).status, 403);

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
  assert(prompt.text.endsWith(statement));
  assert(!prompt.text.includes('create second DAG'));
  assert.equal(record.methodStages['implementation:owner'][0].state, 'selected');
  const requested = { phase: 'implementation', name: 'writing-plans' };
  const tool = offer(owner, owner, 'implementation', 'workflow-skill', requested);
  assert.equal(tool.inPrompt, true);
  assert.equal(tool.text, undefined);
  prompt.release();
  assert.equal(record.methodStages['implementation:owner'][0].state, 'selected', 'no provider activity');
  const retry = offer(owner, owner, 'implementation', 'prompt');
  retry.confirm();
  retry.confirm();
  const count = 100000;
  const before = process.cpuUsage();
  for (let n = 0; n < count; n++) assert.equal(offer(owner, owner, 'implementation', 'workflow-skill', requested).alreadyDelivered, true);
  const cpu = process.cpuUsage(before);
  t.diagnostic(`${count} checks of delivered state: ${((cpu.user + cpu.system) / 1000).toFixed(1)} ms CPU, one context block ${Buffer.byteLength(retry.text)} bytes`);
  assert.equal(saves, 2);
});
