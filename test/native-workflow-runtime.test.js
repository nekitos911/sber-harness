import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const link = 'https://tracker.example.invalid/swtr/units/all/unit/DEMO-41';
const implementation = 'Исправь чтение кеша по описанию, сохрани TTL.';
const secret = 'FULL_TASK_POISON_SHOULD_NOT_APPEAR';
async function setup(t, { transport = 'headless', installed = false, poison = false, probeFixture = false, ponytail = false, verificationMode = 'business', cli = false, extraEnv = {}, plain = false } = {}) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const a = makeRepo(path.join(projects, 'alpha'));
  makeRepo(path.join(projects, 'beta'));
  if (plain) fs.mkdirSync(path.join(projects, 'plain'));
  const commands = path.join(temp, 'commands');
  fs.mkdirSync(commands);
  const shim = path.join(temp, 'giga.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  if (poison) fs.writeFileSync(path.join(commands, 'full-task.md'), secret + '\n{{args}}');
  const log = path.join(temp, 'argv.ndjson');
  const hookLog = path.join(temp, 'hook-env.ndjson');
  const ponytailHome = path.join(temp, 'shared-ponytail-state');
  if (ponytail) {
    fs.mkdirSync(ponytailHome);
    fs.writeFileSync(path.join(ponytailHome, '.ponytail-active'), 'off');
  }
  const providerState = path.join(temp, 'provider');
  const witness = path.join(temp, 'witness.ndjson');
  const gate = path.join(temp, 'gate');
  fs.mkdirSync(gate);
  const verify = path.join(temp, 'verify.mjs');
  fs.writeFileSync(verify, 'import fs from "node:fs"; import {execFileSync} from "node:child_process"; const [log,change] = process.argv.slice(2); fs.appendFileSync(log, JSON.stringify({change,cwd:process.cwd(),head:execFileSync("git",["rev-parse","HEAD"],{windowsHide:true,encoding:"utf8"}).trim(),pid:process.pid})+"\\n"); process.stdout.write(JSON.stringify({retained:fs.readFileSync("README.md","utf8").includes("Actual TTL fixed")}));');
  const command = `node "${verify}" "${witness}" chosen`;
  if (cli) {
    const dir = path.join(temp, 'cli');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'openspec.cmd' : 'openspec'), '');
    const priorPath = process.env.PATH;
    process.env.PATH = dir + path.delimiter + priorPath;
    t.after(() => { process.env.PATH = priorPath; });
  }
  const fixture = path.join(temp, 'fixture.mjs');
  const acpFixture = path.join(temp, 'acp-fixture.mjs');
  const captureHookEnv = `
    fs.appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify({
      id: process.env.HARNESS_SESSION_ID,
      fullTask: process.env.GIGACODE_FULL_TASK_HINT,
      safeMode: process.argv.includes('--safe-mode'),
      automaticApproval: process.argv.includes('auto'),
      ponytailHome: process.env.CLAUDE_CONFIG_DIR,
      ponytailDefault: process.env.PONYTAIL_DEFAULT_MODE,
      disableAllHooks: JSON.parse(fs.readFileSync(process.env.GIGACODE_SYSTEM_SETTINGS_PATH, 'utf8')).disableAllHooks,
    }) + '\\n');
  `;
  fs.writeFileSync(acpFixture, `
    import fs from 'node:fs';
    ${captureHookEnv}
    await import(${JSON.stringify(new URL('../scripts/mock-acp-agent.js', import.meta.url).href)});
  `);
  fs.writeFileSync(fixture, `
    import fs from 'node:fs'; import {spawnSync} from 'node:child_process';
    ${captureHookEnv}
    const prompt = process.argv[process.argv.indexOf('-p')+1];
    if (prompt?.includes('Local review fixture') || ${plain} && prompt?.includes('reviewAttempt: "')) {
      fs.appendFileSync(process.env.MOCK_AGENT_ARGV_FILE, JSON.stringify({argv:process.argv.slice(2),env:{HARNESS_SESSION_ID:process.env.HARNESS_SESSION_ID}})+'\\n');
      process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'fixture-reviewer',model:'GLM-5.3-Flash'})+'\\n');
      await new Promise(resolve=>setTimeout(resolve,3000));
    }
    else if (${!!probeFixture} && !prompt?.includes('Проверка только чтением.')) {
      const log = process.env.MOCK_AGENT_ARGV_FILE;
      const id = process.env.HARNESS_SESSION_ID;
      const count = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse).filter(row => row.env.HARNESS_SESSION_ID === id).length : 0;
      fs.appendFileSync(log, JSON.stringify({argv:process.argv.slice(2),env:{HARNESS_SESSION_ID:id}})+'\\n');
      const row = value => process.stdout.write(JSON.stringify(value) + '\\n');
      row({type:'system',subtype:'init',session_id:id,model:'Qwen-Demo-4'});
      const file = ${JSON.stringify(gate)} + '/' + id + '-' + (count + 1);
      const manual = ${probeFixture === 'manual'};
      const waitForFile = (name) => new Promise((resolve, reject) => {
        const check = () => {
          if (!fs.existsSync(name)) return;
          watcher.close();
          resolve();
        };
        const watcher = fs.watch(${JSON.stringify(gate)}, check);
        watcher.on('error', reject);
        check();
      });
      if (manual) await waitForFile(file);
      else for (let i=0; i<200 && !fs.existsSync(file); i++) await new Promise(resolve=>setTimeout(resolve,50));
      if (fs.existsSync(file)) for (const [i,event] of JSON.parse(fs.readFileSync(file, 'utf8')).entries()) {
        row({type:'tool_use',tool_name:event.tool,tool_id:'fixture-tool-'+i,parameters:event.input});
        if (!event.pending) row({type:'tool_result',tool_id:'fixture-tool-'+i,status:'success',
          output:event.readReport ? fs.readFileSync('report.txt','utf8') : event.output});
      }
      if (manual && fs.existsSync(file + '.echo-wait')) {
        await waitForFile(file + '.echo');
        row({type:'tool_result',tool_id:'fixture-tool-1',status:'success',output:fs.readFileSync(file + '.echo','utf8')});
      }
      if (manual) await waitForFile(file + '.done');
      else await new Promise(resolve=>setTimeout(resolve,650));
      const answer = fs.existsSync(file + '.answer') ? fs.readFileSync(file + '.answer', 'utf8') : undefined;
      row({type:'result',status:'success',result:answer});
    }
    else if (!prompt?.includes('Проверка только чтением.')) await import(${JSON.stringify(new URL('../scripts/mock-agent.js', import.meta.url).href)});
    else {
      const row = value => process.stdout.write(JSON.stringify(value) + '\\n');
      fs.appendFileSync(process.env.MOCK_AGENT_ARGV_FILE, JSON.stringify({argv:process.argv.slice(2),env:{HARNESS_SESSION_ID:process.env.HARNESS_SESSION_ID}})+'\\n');
      row({type:'system',subtype:'init',session_id:'fixture-verifier',model:'Qwen-Demo-4'});
      const gate = ${JSON.stringify(gate)} + '/' + process.env.HARNESS_SESSION_ID;
      for (let i=0; i<600 && !fs.existsSync(gate); i++) await new Promise(resolve=>setTimeout(resolve,50));
      const mode = ${JSON.stringify(verificationMode)};
      if (mode === 'validate-only' || mode === 'cli-only') {
        const validationCommand = 'openspec validate chosen --strict';
        const exitCode = fs.existsSync('openspec/changes/chosen/tasks.md') ? 0 : 1;
        row({type:'tool_use',tool_name:'run_shell_command',tool_id:'fixture-validation',parameters:{command:validationCommand}});
        row({type:'tool_result',tool_id:'fixture-validation',status:'success',output:JSON.stringify({type:'shell_result',version:1,directory:process.cwd(),exitCode,outcome:'completed',truncated:false,output:'Synthetic spec validation'})});
      }
      if (mode === 'read-only' || mode === 'cli-only') {
        row({type:'tool_use',tool_name:'read_file',tool_id:'fixture-code',parameters:{path:'README.md'}});
        row({type:'tool_result',tool_id:'fixture-code',status:'success',output:fs.readFileSync('README.md', 'utf8')});
      }
      if (mode === 'business') {
        const result = spawnSync(process.execPath,[${JSON.stringify(verify)},${JSON.stringify(witness)},'chosen'],{windowsHide:true,cwd:process.cwd(),encoding:'utf8'});
        row({type:'tool_use',tool_name:'run_shell_command',tool_id:'fixture-verify',parameters:{command:${JSON.stringify(command)}}});
        row({type:'tool_result',tool_id:'fixture-verify',status:'success',output:JSON.stringify({type:'shell_result',version:1,directory:process.cwd(),exitCode:result.status,signal:result.signal,error:null,outcome:'completed',truncated:false,output:'Synthetic verification for chosen',report:JSON.parse(result.stdout || '{}')})});
      }
      for (let i=0; i<600 && !fs.existsSync(gate + ".done"); i++) await new Promise(resolve=>setTimeout(resolve,50));
      row({type:'result',status:'success'});
    }
  `);
  if (installed) fs.writeFileSync(path.join(commands, 'opsx-verify.md'), '# Actual verifier for selected change\n' +
    (verificationMode === 'read-only' ? 'Read the implementation and compare registered criteria' : command));
  fs.mkdirSync(path.join(a, 'openspec', 'changes', 'chosen'), { recursive: true });
  fs.writeFileSync(path.join(a, 'openspec', 'changes', 'chosen', 'tasks.md'), '- [ ] Keep TTL\n- [ ] Handle misses\n');
  fs.writeFileSync(path.join(a, 'sa.md'), '- Cache misses fall back to source\n');
  gitIn(a, 'add', '-A'); gitIn(a, 'commit', '-qm', 'Synthetic source artifacts');
  const configOverrides = {
    workspaces: { root: projects, repos: plain ? ['alpha', 'beta', 'plain'] : ['alpha', 'beta'] }, defaultAgent: 'fixture',
    integrations: { tasks: { enabled: false, urlTemplate: 'https://tracker.example.invalid/swtr/units/all/unit/{key}' } },
    orchestration: { review: { promptTemplate: 'Local review fixture\n#hang 15000' } },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: transport === 'acp' ? acpFixture : fixture,
      transport, commandsDir: commands, approvalMode: 'default', approvalModes: ['default'], modelsDiscovery: null,
      settings: { agents: {
        allowedGrades: ['default', 'fast', 'middle', 'senior', 'explore', 'review'],
        modelGrades: { default: 'Qwen-Demo-4', fast: 'Qwen-Demo-4', middle: 'Qwen-Demo-4', senior: 'Qwen-Demo-4',
          explore: 'Qwen-Demo-4', review: 'GLM-5.3-Flash' },
      } },
      taskPromptTemplate: '/full-task {taskUrl}{notes}', freePromptTemplate: '/full-task-harness {text}{notes}',
      reworkPromptTemplate: '/full-task {taskUrl} Extra: {notes}',
      env: { MOCK_AGENT_ARGV_FILE: log, MOCK_AGENT_STATE_DIR: providerState, ...extraEnv, ...(ponytail ? {
        CLAUDE_CONFIG_DIR: ponytailHome, PONYTAIL_DEFAULT_MODE: 'off',
      } : {}) } } },
  };
  const h = await startTestServer(configOverrides);
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = () => h.api('GET', '/api/state').then((r) => r.body);
  const session = async (id) => (await state()).sessions.find((s) => s.id === id);
  const open = (prompt, cwd = a) => h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, ...(prompt ? { prompt } : {}) });
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const messages = (id) => h.api('GET', `/api/sessions/${id}/messages`).then(r => r.body);
  const records = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const hookEnv = (id) => waitFor(() => fs.existsSync(hookLog) &&
    fs.readFileSync(hookLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).find((row) => row.id === id),
  { what: 'hook environment of launched process' });
  const prompt = (id) => waitFor(async () => {
    if (transport === 'acp') {
      const external = (await session(id))?.externalSessionId;
      const file = external && path.join(providerState, 'acp-' + external.replace(/[^\w-]/g, '_') + '.json');
      return file && fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).history[0];
    }
    const row = records().find((r) => r.env.HARNESS_SESSION_ID === id);
    if (!row) return null;
    const chat = await session(id);
    if (chat?.role === 'reviewer' && !chat.workflowVerifier && (!chat.cliModel || !chat.externalSessionId)) return null;
    return row.argv[row.argv.indexOf('-p') + 1];
  }, { what: 'actual provider dispatch' });
  const enableCheck = async () => {
    const { id } = (await state()).workspaces.find((w) => w.name === 'alpha');
    const cmd = 'node -e "if (!require(\'node:fs\').readFileSync(\'README.md\', \'utf8\').includes(\'line 1\')) process.exit(1)"';
    const result = await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [id]: cmd } } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  return { h, a, projects, open, tool, prompt, records, state, session, messages, witness, configOverrides, gate, command, commands, enableCheck, hookEnv, ponytailHome };
}

for (const transport of ['headless', 'acp']) test(`native ${transport} preserves the user's hook setting and explicit full-task command`, async t => {
  const key = 'GIGACODE_FULL_TASK_HINT';
  const before = process.env[key];
  process.env[key] = 'fixture-parent';
  t.after(() => {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  });
  const extraEnv = transport === 'acp' ? { [key]: 'fixture-profile' } : {};
  const s = await setup(t, { transport, poison: true, extraEnv });
  const native = await s.open(implementation);
  const ordinary = await s.open('Объясни, откуда берутся промахи кеша?');
  const explicit = await s.open('/full-task Use the explicitly selected command');
  for (const response of [native, ordinary, explicit]) assert.equal(response.status, 200);
  const [nativeEnv, ordinaryEnv, explicitEnv] = await Promise.all([native, ordinary, explicit].map(r => s.hookEnv(r.body.id)));
  for (const row of [nativeEnv, ordinaryEnv, explicitEnv]) {
    assert.equal(row.fullTask, extraEnv[key] ?? 'fixture-parent');
    assert.equal(row.disableAllHooks, undefined);
    assert.equal(row.safeMode, false);
    assert.equal(row.automaticApproval, false);
  }
  assert.equal(process.env[key], 'fixture-parent');
  const nativePrompt = await s.prompt(native.body.id);
  assert.match(nativePrompt, /workflow_prepare/);
  assert.doesNotMatch(nativePrompt, new RegExp(secret));
  assert.match(await s.prompt(explicit.body.id), new RegExp(secret));
});

test('native processes leave the configured optional hook environment and off state intact', async t => {
  const s = await setup(t, { transport: 'acp', ponytail: true });
  const [a, b, ordinary] = await Promise.all([s.open(implementation), s.open(implementation), s.open('Объясни, откуда берутся промахи кеша?')]);
  for (const response of [a, b, ordinary]) assert.equal(response.status, 200);
  const [first, second, normal] = await Promise.all([a, b, ordinary].map(r => s.hookEnv(r.body.id)));
  for (const row of [first, second, normal]) {
    assert.equal(row.ponytailHome, s.ponytailHome);
    assert.equal(row.ponytailDefault, 'off');
    assert.equal(row.disableAllHooks, undefined);
  }
  assert.equal(fs.readFileSync(path.join(s.ponytailHome, '.ponytail-active'), 'utf8'), 'off');
});

test('ordinary Home text starts the native workflow without a slash command and leaves verification to the agent', async t => {
  const s = await setup(t, { poison: true, probeFixture: 'manual' });
  const workspaceId = (await s.state()).workspaces.find(w => w.name === 'alpha').id;
  assert.equal((await s.h.api('PUT', '/api/projects/' + workspaceId + '/hooks', { trusted: false })).status, 200);
  for (const [name, stage, flags, body] of [
    ['import-audit', 'implementation', '', 'IMPORT_AUDIT_BODY'],
    ['review-only', 'review', '', 'REVIEW_ONLY_BODY'],
    ['disabled-audit', 'implementation', 'disabled: true\n', 'DISABLED_AUDIT_BODY'],
  ]) {
    const dir = path.join(s.a, '.gigacode', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'),
      `---\nname: ${name}\npurpose: diagnose-failure\nrole: implementer\nstage: ${stage}\n${flags}---\n${body}\n`);
  }
  const handoff = async (input, requestId) => {
    const response = await s.h.api('POST', '/api/handoff',
      { input, requestId, agent: 'fixture', workspaceId, manualSend: true });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const { id } = response.body.session;
    return { id, prompt: await s.prompt(id) };
  };
  const finishMock = async id => {
    const gate = path.join(s.gate, id + '-1');
    fs.writeFileSync(gate, '[]');
    fs.writeFileSync(gate + '.done', '');
    await waitFor(async () => (await s.session(id)).status === 'idle', { what: 'mock prompt finished' });
  };

  const conversation = 'Объясни, откуда берутся ошибки импорта?';
  const casual = await handoff(conversation, 'ordinary-conversation');
  assert.ok(casual.prompt.includes(conversation));
  assert.equal((await s.h.api('GET', '/api/sessions/' + casual.id + '/workflow')).status, 404);
  assert.doesNotMatch(casual.prompt, /workflow_prepare|\/full-task/);
  await finishMock(casual.id);

  const request = 'Исправь ошибку импорта и проверь тесты';
  const work = await handoff(request, 'ordinary-implementation');
  assert.equal((await s.session(work.id)).workflow.intent, 'implement-description');
  assert.match(work.prompt, /workflow_prepare/);
  assert.ok(work.prompt.includes(request));
  assert.doesNotMatch(work.prompt, /\/full-task|FULL_TASK_POISON|IMPORT_AUDIT_BODY/);
  const launched = await s.hookEnv(work.id);
  assert.equal(launched.disableAllHooks, true);
  assert.equal(launched.automaticApproval, false);
  const details = () => s.h.api('GET', '/api/sessions/' + work.id + '/workflow');
  assert.equal((await s.session(work.id)).nativeWorkflow.phase, 'preparing');
  assert.deepEqual((await details()).body.requirements, []);
  const { settingsPath } = await s.session(work.id);
  const { env } = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).mcpServers.harness;
  const auth = { 'x-harness-token': env.HARNESS_TOKEN, 'x-harness-session': work.id };
  const registered = await s.h.api('GET', '/api/agent/tools', undefined, auth);
  assert.equal(registered.status, 200);
  for (const name of ['inspect_context', 'workflow_prepare', 'workflow_skill', 'workflow_begin_verify', 'workflow_verify']) {
    assert.ok(registered.body.some(tool => tool.name === name), name);
  }

  // From here the test plays the model using its current bridge token.
  const invoke = (tool, args) => s.h.api('POST', '/api/agent/' + tool, args, auth);
  assert.equal((await invoke('workflow_begin_verify', {})).status, 409);
  const prepared = await invoke('workflow_prepare', { sources: [], criteria: ['Импорт исправлен, тесты проходят'], paths: ['README.md'] });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal((await s.session(work.id)).nativeWorkflow.phase, 'implementing');
  assert.doesNotMatch(JSON.stringify(prepared.body), /IMPORT_AUDIT_BODY|REVIEW_ONLY_BODY|DISABLED_AUDIT_BODY/);
  const catalog = await invoke('inspect_context', { skill_query: 'audit' });
  assert.equal(catalog.status, 200);
  assert.ok(catalog.body.matchingSkills.some(row => row.name === 'import-audit'));
  assert.ok(!catalog.body.matchingSkills.some(row => ['review-only', 'disabled-audit'].includes(row.name)));
  const selected = await invoke('workflow_skill', { name: 'import-audit', phase: 'implementation',
    reason: 'Проверить ошибку на входных данных', delivery: 'inline' });
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  assert.match(selected.body.text, /IMPORT_AUDIT_BODY/);
  assert.doesNotMatch(selected.body.text, /REVIEW_ONLY_BODY|DISABLED_AUDIT_BODY/);
  assert.equal((await invoke('worker_done', { status: 'done', summary: 'Without verification' })).status, 409);
  await finishMock(work.id);
  assert.equal((await s.session(work.id)).nativeWorkflow.phase, 'implementing');
  assert.equal((await details()).body.requirements[0].verified, false);
  assert.equal((await s.state()).sessions.filter(row => row.parentId === work.id).length, 0);
});

for (const transport of ['headless', 'acp']) test(`native description over ${transport} needs no legacy command, no DAG and no DONE before verification`, async t => {
  const s = await setup(t, { transport, poison: true });
  await s.enableCheck();
  const opened = await s.open(implementation);
  assert.equal(opened.status, 200);
  const { id } = opened.body;
  assert.equal((await s.hookEnv(id)).fullTask, undefined);
  const prompt = await s.prompt(id);
  assert.ok(prompt.includes(implementation));
  assert.doesNotMatch(prompt, /FULL_TASK_POISON|установленн.{0,30}\/full-task/);
  const done = () => s.tool(id, 'worker_done', { status: 'done', summary: 'Ready' });
  assert.equal((await done()).status, 409);
  const prep = await s.tool(id, 'workflow_prepare', { sources: [], criteria: ['Keep TTL'], paths: ['README.md'], obvious: true });
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  assert.equal(prep.body.requirements.length, 1);
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nPreserve TTL\n');
  const verify = await s.tool(id, 'workflow_begin_verify', {});
  assert.equal(verify.body.method, 'checklist');
  assert.equal((await s.tool(id, 'workflow_verify', { id: verify.body.id, outcome: 'passed', items: [{ id: 'task:1', projectCheck: true }] })).status, 200);
  fs.appendFileSync(path.join(s.a, 'README.md'), 'Drift\n');
  assert.equal((await done()).status, 409);
  assert.equal((await s.session(id)).nativeWorkflow.profile, 'FAST');
  assert.equal((await s.state()).sessions.filter((child) => child.parentId === id).length, 0);
});

test('a scoped requirements conflict holds claims and acceptance until its exact owner answer', async t => {
  const s = await setup(t, { probeFixture: 'manual' });
  const { id } = (await s.open(implementation)).body;
  await s.prompt(id);
  const prepare = () => s.tool(id, 'workflow_prepare', { sources: [], criteria: ['Keep TTL'],
    paths: ['README.md'], obvious: true, estimatedLines: 5 });
  const initial = await prepare();
  assert.equal(initial.status, 200);
  const conflict = { subtype: 'requirements_conflict', question: 'Does the new TTL override the accepted TTL?',
    options: ['Keep TTL', 'Use 60 seconds'], expected_revision: initial.body.revision };
  assert.equal((await s.tool(id, 'ask', { ...conflict, expected_revision: conflict.expected_revision + 1 })).status, 409);
  const asked = await s.tool(id, 'ask', conflict);
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.equal((await s.tool(id, 'ask', conflict)).body.questionId, asked.body.questionId);
  assert.equal((await s.tool(id, 'worktree_claim', { paths: ['README.md'] })).status, 409);
  assert.equal((await s.tool(id, 'workflow_begin_verify', {})).status, 409);
  assert.equal((await s.tool(id, 'worker_done', { status: 'done', summary: 'Accept anyway' })).status, 409);
  const answer = { session_id: id, question_id: asked.body.questionId, expected_turn: asked.body.expectedTurn, answer: 'Keep TTL' };
  assert.equal((await s.tool(id, 'answer_question', answer)).status, 403);
  assert.equal((await s.h.api('POST', '/api/agent/answer_question', { ...answer, expected_turn: answer.expected_turn + 1 })).status, 409);
  assert.equal((await s.h.api('POST', '/api/agent/answer_question', answer)).status, 200);
  const finishTurn = (turn) => {
    const file = path.join(s.gate, id + '-' + turn);
    fs.writeFileSync(file, '[]');
    fs.writeFileSync(file + '.done', '');
  };
  finishTurn(1);
  await waitFor(async () => (await s.session(id)).nativeWorkflow?.revision === conflict.expected_revision + 1);
  const resumed = await prepare();
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  const claim = await s.tool(id, 'worktree_claim', { paths: ['README.md'] });
  assert.equal(claim.status, 200, JSON.stringify(claim.body));
  finishTurn(2);
});

test('no_questions records an addressed hold without blocking the chat or fabricating an answer', async t => {
  const s = await setup(t);
  const { id } = (await s.open(implementation)).body;
  await s.prompt(id);
  assert.equal((await s.h.api('PATCH', '/api/sessions/' + id, { autonomy: 'no_questions' })).status, 200);
  assert.equal((await s.tool(id, 'ask', { question: 'Which optional sample should I use?' })).body.state, 'blocked');
  assert.equal((await s.messages(id)).some((message) => message.kind === 'question'), false);
  const prepared = await s.tool(id, 'workflow_prepare', { sources: [], criteria: ['Keep TTL'],
    paths: ['README.md'], obvious: true, estimatedLines: 5 });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const asked = await s.tool(id, 'ask', { question: 'The two required TTL values conflict',
    subtype: 'requirements_conflict', expected_revision: prepared.body.revision });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.equal(asked.body.state, 'blocked');
  assert.equal(asked.body.delivered, undefined);
  const entry = (await s.messages(id)).find((message) => message.id === asked.body.questionId);
  assert.equal(entry.question.deferredUser, true);
  assert.equal(entry.question.answer, undefined);
  assert.notEqual((await s.session(id)).waitingFor, 'answer');
  assert.ok(!(await s.state()).notifications.some((notice) => notice.questionId === entry.id));
  assert.equal((await s.tool(id, 'worker_done', { status: 'done', summary: 'Cannot accept yet' })).status, 409);
  const answer = await s.h.api('POST', '/api/agent/answer_question', {
    session_id: id, question_id: entry.id, expected_turn: entry.turn, answer: 'Keep the original TTL',
  });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  await waitFor(async () => (await s.session(id)).nativeWorkflow?.revision === prepared.body.revision + 1);
});

test('ordinary entry preserves STRICT and independent review across a clarification', async t => {
  const s = await setup(t);
  const { id } = (await s.open('Добавь атомарное обновление кеша.')).body;
  await s.prompt(id);
  const prepare = (extra) => s.tool(id, 'workflow_prepare', {
    sources: [], criteria: ['Keep TTL'], paths: ['README.md'], obvious: true, estimatedLines: 5, ...extra,
  });
  const first = await prepare({ risks: ['concurrency'], reviewRequired: true });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.profile, 'STRICT');
  assert.equal(first.body.method.reviewCount, 2);

  const sent = await s.h.api('POST', '/api/sessions/' + id + '/messages', { text: 'Уточнение: TTL по умолчанию составляет 60 секунд.' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  await waitFor(async () => (await s.session(id)).nativeWorkflow?.revision === 2);
  const revised = await prepare({ profile: 'FAST' });
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  assert.equal(revised.body.profile, 'STRICT');
  assert.equal(revised.body.method.reviewCount, 2);
  assert.deepEqual(revised.body.method.guidance.risks, ['concurrency']);
  assert.equal((await s.session(id)).cwd, s.a);
  assert.equal((await s.state()).sessions.length, 1);
});

test('native SDD uses reviewed full inventory, an actual separate verifier and rejects changed trees', async t => {
  const s = await setup(t, { installed: true, poison: true });
  const { body: { id } } = await s.open('Реализуй по SDD openspec/changes/chosen/tasks.md.');
  await s.prompt(id);
  const sources = [{ kind: 'sa', path: 'sa.md' }, { kind: 'sdd', path: 'openspec/changes/chosen/tasks.md' }];
  const prep = await s.tool(id, 'workflow_prepare', { sources, criteria: ['Implement chooses safe fallback'] });
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const ids = prep.body.requirements.map((r) => r.id);
  assert.equal(ids.length, 4);
  assert.equal(prep.body.auditRequired, true);
  const audit = ids.map((requirement) => ({ id: requirement, decision: 'implement', code: 'README.md', reason: 'Existing fixture behavior was read before changes' }));
  assert.equal((await s.tool(id, 'workflow_prepare', { sources, criteria: ['Implement chooses safe fallback'], audit: audit.slice(1) })).status, 409);
  assert.equal((await s.tool(id, 'workflow_prepare', { sources, criteria: ['Implement chooses safe fallback'], audit })).status, 200);
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nChosen implementation\n');
  const review = await s.tool(id, 'workflow_begin_verify', {});
  assert.equal(review.body.phase, 'reviewing', JSON.stringify(review.body));
  const reviewer = (await s.state()).sessions.find((child) => child.parentId === id && child.role === 'reviewer');
  assert.ok(reviewer);
  assert.equal((await s.hookEnv(reviewer.id)).fullTask, undefined);
  const request = await s.prompt(reviewer.id);
  const board = (await s.state()).tasks.find((task) => task.review?.reviewerSessionId === reviewer.id);
  assert.equal(board?.review?.state, 'reviewing');
  const attempt = board.review.attempt;
  assert.ok(request.includes(attempt));
  const reviewResult = await s.tool(reviewer.id, 'worker_done', { status: 'done', verdict: 'APPROVED', findings: [], summary: 'Reviewed', criteria: ids, reviewAttempt: attempt });
  assert.equal(reviewResult.body.verificationPending, true, JSON.stringify(reviewResult.body));
  assert.notEqual((await s.session(id)).status, 'done');
  const verify = await s.tool(id, 'workflow_begin_verify', {});
  assert.equal(verify.body.method, 'installed', JSON.stringify(verify.body));
  assert.notEqual(verify.body.verifierSessionId, reviewer.id);
  const reader = verify.body.verifierSessionId;
  await s.prompt(reader);
  assert.equal((await s.hookEnv(reader)).fullTask, undefined);
  const procedure = await s.tool(reader, 'workflow_skill', { name: 'opsx-verify', phase: 'completion' });
  assert.equal(procedure.status, 200, JSON.stringify(procedure.body));
  assert.ok(procedure.body.text.includes(s.command));
  for (const requirementId of ids) {
    const expectation = await s.tool(reader, 'workflow_expect', { id: verify.body.id, requirementId, tool: 'run_shell_command',
      input: { command: s.command }, expect: { path: ['output'], op: 'contains', value: 'Synthetic verification for chosen' } });
    assert.equal(expectation.status, 200, JSON.stringify(expectation.body));
  }
  fs.writeFileSync(path.join(s.gate, reader), 'go');
  assert.equal((await s.tool(id, 'workflow_verify', { id: verify.body.id, outcome: 'passed', items: [] })).status, 403);
  const evidence = await waitFor(async () => (await s.messages(reader)).find((m) => m.tool?.name === 'run_shell_command' && m.tool.status === 'ok'));
  assert.ok(fs.existsSync(s.witness));
  assert.equal(JSON.parse(fs.readFileSync(s.witness, 'utf8').trim()).change, 'chosen');
  const report = { id: verify.body.id, outcome: 'passed', findings: [], items: ids.map((item) => ({ id: item, evidence: [evidence.id] })) };
  assert.equal((await s.tool(reader, 'workflow_verify_report', { ...report, items: report.items.slice(1) })).status, 409);
  const verified = await s.tool(reader, 'workflow_verify_report', report);
  fs.writeFileSync(path.join(s.gate, reader + '.done'), 'reported');
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(verified.body.trust, 'observed-verify');
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nChanged after verify\n');
  assert.equal((await s.tool(id, 'worker_done', { status: 'done', summary: 'Complete' })).status, 409);
});

test('project-folder task links are native even with legacy default templates; exact repeated receipt does not relaunch', async t => {
  const s = await setup(t, { poison: true });
  const empty = (await s.open(undefined, s.projects)).body;
  const url = `/api/sessions/${empty.id}/messages`;
  const body = { text: `Сделай задачу ${link} Не меняй TTL.`, clientMessageId: 'native-task-link-id' };
  const existing = await s.h.api('POST', url, body);
  assert.equal(existing.status, 200, JSON.stringify(existing.body));
  const repeat = await s.h.api('POST', url, body);
  assert.equal(repeat.body.sessionId, existing.body.sessionId);
  assert.equal(repeat.body.receipt.id, existing.body.receipt.id);
  const sent = await s.prompt(existing.body.sessionId);
  assert.doesNotMatch(sent, /FULL_TASK_POISON|^\s*\/full-task/m);
  assert.ok(sent.includes(link));
  assert.equal(s.records().filter((row) => row.env.HARNESS_SESSION_ID === existing.body.sessionId).length, 1);
  const conflict = await s.open(`Сделай задачу ${link} и ${link.replace('41','42')}`, s.projects);
  assert.equal(conflict.status, 409);
});

test('a shared-folder lead without shell gets a single-writer route for an existing SDD', async t => {
  const s = await setup(t, { probeFixture: 'manual' });
  const alpha = (await s.state()).workspaces.find(w => w.name === 'alpha');
  const { body: { id } } = await s.open('Реализуй код для задачи ' + link +
    ' по существующему SDD из карточки. Начни с нуля в новой локальной рабочей копии без прежней реализации. Без публикации.', s.projects);
  const prompt = await s.prompt(id);
  const tool = (name, args = {}) => s.tool(id, name, args);
  assert.equal((await s.session(id)).workRoute.executionMode, 'solo');
  assert.equal((await tool('whoami')).body.shell.available, false);
  assert.match(prompt, /workflow_prepare.*submit_plan.*одним исполнителем/);
  const { messageId } = (await tool('inspect_context')).body.briefSources[0];
  const assessment = await tool('assess_work', { source_message_id: messageId, finding: 'local_edit', action: 'new' });
  assert.equal(assessment.status, 200);
  const next = await tool('plan_status');
  assert.equal(next.body.nextAction, 'workflow_prepare');
  assert.match(next.body.hint, /workspaceIds/);
  const prepared = await tool('workflow_prepare', { workspaceIds: [alpha.id], criteria: ['Keep TTL'],
    sources: [{ kind: 'sdd', workspaceId: alpha.id, path: 'openspec/changes/chosen/tasks.md' }] });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal((await tool('plan_status')).body.nextAction, 'submit_plan');
  const plan = await tool('submit_plan', { nodes: [
    { id: 'dev', workspaceId: alpha.id, access: 'write', goal: 'Implement and test the cache', acceptance: ['Keep TTL'] },
  ] });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const writer = await waitFor(async () => (await s.state()).sessions.find(c => c.parentId === id && c.plan?.nodeId === 'dev'));
  assert.equal(writer.plan.access, 'write');
  assert.ok(writer.worktreePath && writer.cwd === writer.worktreePath);
  assert.notEqual(writer.cwd, s.a);
  assert.notEqual(writer.cwd, s.projects);
});

test('workflow preparation identifies malformed sources and shows where the requirement budget went', async t => {
  const s = await setup(t);
  fs.writeFileSync(path.join(s.a, 'analysis.md'), Array.from({ length: 120 }, (_, i) => '- Requirement ' + i).join('\n'));
  const { body: { id } } = await s.open(implementation);
  await s.prompt(id);
  const prepare = entry => s.tool(id, 'workflow_prepare', { sources: [entry], criteria: ['Keep TTL'] });
  const missing = await prepare({ path: 'analysis.md' });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.execution, 'not_executed');
  assert.ok(missing.body.missing.includes('sources[0].kind'));
  const many = await prepare({ path: 'analysis.md', kind: 'sa' });
  assert.equal(many.status, 409);
  assert.match(many.body.error, /121.*120.*критерии 1.*документы 120.*покрытие 0/);
  assert.doesNotMatch(many.body.error, /Requirement 1/);
});

test('STRICT description does not invent an SDD or separate SA, but an explicitly named source is required', async t => {
  const s = await setup(t);
  const a = (await s.open('Почини гонку, SDD нет.')).body.id;
  await s.prompt(a);
  const strict = await s.tool(a, 'workflow_prepare', { sources: [], criteria: ['Preserve concurrency contract'], risks: ['concurrency'] });
  assert.equal(strict.status, 200, JSON.stringify(strict.body));
  assert.equal(strict.body.profile, 'STRICT');
  const b = (await s.open('Реализуй по SDD openspec/changes/chosen/tasks.md.')).body.id;
  await s.prompt(b);
  assert.equal((await s.tool(b, 'workflow_prepare', { sources: [], criteria: ['Keep TTL'] })).status, 409);
  assert.equal((await s.tool(b, 'workflow_prepare', { sources: [{ kind: 'sdd', path: 'openspec/changes/chosen/tasks.md' }], criteria: ['Keep TTL'] })).status, 200);
});

for (const transport of ['headless', 'acp']) test('unprepared native work gets one bounded continuation on ' + transport, async t => {
  const s = await setup(t, { transport });
  const settle = async id => waitFor(async () => {
    const item = await s.session(id);
    return item.turnCount && item.status === 'idle' && !item.turnClosing && !item.queued && !item.executionQueued && item;
  }, { what: 'native completion and follow-through' });
  for (const prompt of ['Реализуй по SDD openspec/changes/chosen/tasks.md', 'Реализуй API и экран, добавь миграцию в отдельном модуле']) {
    const { id } = (await s.open(prompt)).body;
    await s.prompt(id);
    const chat = await settle(id);
    assert.equal(chat.turnCount, 2, prompt);
    const history = await s.messages(id);
    const requests = history.filter(m => m.kind === 'user');
    assert.equal(requests.filter(m => m.from === 'user' && m.text === prompt).length, 1);
    const notes = requests.filter(m => m.from === 'harness' && m.text.includes('workflow_prepare'));
    assert.equal(notes.length, 1);
    assert.ok(!notes[0].text.includes(prompt));
    assert.ok(history.some(m => m.kind === 'system' && m.text.includes('workflow_prepare')));
    assert.equal(chat.nativeWorkflow.phase, 'preparing');
    assert.equal(chat.report, undefined);
  }
  const plain = await s.open('Объясни, откуда берутся ошибки импорта?');
  assert.equal((await settle(plain.body.id)).turnCount, 1);
});

for (const mode of ['assessed', 'question', 'paused', 'stopped']) test('external SDD static result after source reads: ' + mode, async t => {
  const s = await setup(t, { probeFixture: 'manual' });
  const { id } = (await s.open()).body;
  const sourceRepo = path.resolve(s.a, '..', 'beta');
  const rev = gitIn(sourceRepo, 'rev-parse', '--short', 'HEAD');
  const request = 'По ITEM-12 проверь данные в открытых PR 8 и 9 по исходной задаче и SDD list-by-state из beta на ' + rev +
    '. Доработай их при необходимости. Оставь изменения локально для просмотра. Работу по PR 7 и чужие изменения сохрани.';
  const sent = await s.h.api('POST', '/api/sessions/' + id + '/messages', { text: request, clientMessageId: 'external-sdd' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  await s.prompt(id);
  if (mode === 'assessed') {
    const source = (await s.messages(id)).find(m => m.kind === 'user' && m.from === 'user');
    const assessed = await s.tool(id, 'assess_work', { finding: 'answer', action: 'new', source_message_id: source.id });
    assert.equal(assessed.status, 200, JSON.stringify(assessed.body));
    assert.equal(assessed.body.executionMode, 'solo');
  }
  const file = path.join(s.gate, id + '-1');
  const answer = mode === 'question' ? 'Подтвердите, какую из двух целей принять?' : 'Оба результата соответствуют требованиям.';
  const reads = ['proposal.md', 'design.md', 'tasks.md', 'specs/list/spec.md'].map(name => ({
    tool: 'run_shell_command',
    input: { command: `git -C "${sourceRepo}" show ${rev}:openspec/changes/list-by-state/${name}` },
    output: JSON.stringify({ type: 'shell_result', version: 1, directory: sourceRepo,
      exitCode: 0, outcome: 'completed', truncated: false, output: 'Preserve list ordering.' }),
  }));
  fs.writeFileSync(file + '.answer', answer);
  fs.writeFileSync(file, JSON.stringify(reads));
  await waitFor(async () => (await s.messages(id)).filter(m => m.turn === 1 && m.tool?.status === 'ok').length === reads.length);
  if (mode === 'paused') {
    const { instanceId } = (await s.h.api('GET', '/api/runtime/status')).body;
    assert.equal((await s.h.api('POST', '/api/runtime/pause', { instanceId })).status, 200);
  }
  if (mode === 'stopped') assert.equal((await s.h.api('POST', `/api/sessions/${id}/stop`, {})).status, 200);
  else fs.writeFileSync(file + '.done', '');
  const settle = turn => waitFor(async () => {
    const chat = await s.session(id);
    return chat.turnCount >= turn &&
      (chat.turnCount > turn || ['idle', 'stopped'].includes(chat.status) && !chat.turnClosing && !chat.queued) && chat;
  }, { what: 'external SDD result settled' });
  const first = await settle(1);
  assert.equal(first.workflow?.intent, 'implement-sdd');
  assert.equal(first.nativeWorkflow.phase, 'preparing');
  if (mode === 'assessed') {
    assert.equal(first.turnCount, 2);
    const second = path.join(s.gate, id + '-2');
    await waitFor(() => s.records().filter(r => r.env.HARNESS_SESSION_ID === id).length === 2);
    fs.writeFileSync(second + '.answer', answer);
    fs.writeFileSync(second, '[]');
    fs.writeFileSync(second + '.done', '');
    assert.equal((await settle(2)).incompleteTurn, 2);
  } else assert.equal(first.turnCount, 1);
  const history = await s.messages(id);
  if (mode !== 'stopped') assert.ok(history.some(m => m.kind === 'assistant' && m.text === answer));
  else assert.equal(first.status, 'stopped');
  const nudges = history.filter(m => m.kind === 'user' && m.from === 'harness' && m.text.includes('workflow_prepare'));
  assert.equal(nudges.length, mode === 'assessed' ? 1 : 0);
  if (mode === 'assessed') assert.match(nudges[0].text, /точный внешний репозиторий, ревизию и change/);
  assert.equal((await s.state()).sessions.filter(child => child.parentId === id).length, 0);
});

for (const startsReview of [false, true]) test('conditional SDD continuation advances from preparation to mandatory verification once: ' +
  (startsReview ? 'agent calls the tool' : 'agent returns static prose'), async t => {
  const s = await setup(t, { probeFixture: 'manual', installed: true });
  const request = 'Проверь код по SDD openspec/changes/chosen/tasks.md. Доработай его при необходимости.';
  const { id } = (await s.open(request)).body;
  const answer = 'Код соответствует требованиям.';
  const finish = async (turn, tools = [], text = answer) => {
    const file = path.join(s.gate, id + '-' + turn);
    fs.writeFileSync(file + '.answer', text);
    if (tools.length) {
      fs.writeFileSync(file, JSON.stringify(tools));
      await waitFor(async () => (await s.messages(id)).some(m => m.turn === turn && m.tool?.status === 'ok'));
    } else fs.writeFileSync(file, '[]');
    fs.writeFileSync(file + '.done', '');
  };
  await s.prompt(id);
  const read = { tool: 'read_file', input: { path: 'openspec/changes/chosen/tasks.md' },
    output: fs.readFileSync(path.join(s.a, 'openspec/changes/chosen/tasks.md'), 'utf8') };
  await finish(1, [read]);
  const waitTurn = turn => waitFor(() => s.records().filter(r => r.env.HARNESS_SESSION_ID === id).length >= turn,
    { what: 'provider dispatch for turn ' + turn });
  await waitTurn(2);
  const prepared = await s.tool(id, 'workflow_prepare', {
    sources: [{ kind: 'sdd', path: 'openspec/changes/chosen/tasks.md' }], criteria: ['Keep TTL'],
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal((await s.session(id)).nativeWorkflow.phase, 'implementing');
  await finish(2);
  await waitFor(async () => {
    const chat = await s.session(id);
    return chat.turnCount >= 3 || chat.turnCount === 2 && chat.status === 'idle' && !chat.turnClosing && !chat.queued;
  }, { what: 'settled preparation continuation' });
  const preparing = (await s.messages(id)).filter(m => m.kind === 'user' && m.from === 'harness' && m.text.includes('workflow_prepare'));
  assert.equal(preparing.length, 1);
  assert.equal((await s.session(id)).turnCount, 3, 'a successful preparation earns a verification continuation');
  await waitTurn(3);
  const argv = s.records().filter(r => r.env.HARNESS_SESSION_ID === id)[2].argv;
  assert.match(argv[argv.indexOf('-p') + 1], /workflow_begin_verify/);
  if (startsReview) {
    const begun = await s.tool(id, 'workflow_begin_verify', {});
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    assert.equal(begun.body.phase, 'reviewing');
  }
  await finish(3);
  await waitFor(async () => {
    const chat = await s.session(id);
    return chat.status === 'idle' && !chat.turnClosing && !chat.queued;
  }, { what: 'bounded verification continuation settled' });
  const chat = await s.session(id);
  assert.equal(chat.turnCount, 3);
  assert.equal(chat.nativeWorkflow.phase, startsReview ? 'reviewing' : 'implementing');
  assert.equal(chat.incompleteTurn, startsReview ? undefined : 3);
  assert.equal(chat.report, undefined);
  assert.equal((await s.state()).sessions.filter(child => child.parentId === id).length, startsReview ? 1 : 0);
});

for (const transport of ['headless', 'acp']) test('restart keeps accepted evidence without launching ' + transport + ' again', async t => {
  const s = await setup(t, { transport });
  const owner = (await s.open('Переименуй подпись настройки.')).body.id;
  await s.prompt(owner);
  // This fixture prepares the work through HTTP after the simulated model exits.
  // Account for its one automatic reminder before comparing launches across restart.
  await waitFor(async () => {
    const current = await s.session(owner);
    return current.turnCount === 2 && current.status === 'idle' && !current.queued && !current.turnClosing;
  });
  const launches = () => s.records().filter(row => row.env.HARNESS_SESSION_ID === owner).length;
  const beforeRestart = launches();
  assert.equal(beforeRestart, transport === 'acp' ? 1 : 2);
  const prepared = await s.tool(owner, 'workflow_prepare', { sources: [], criteria: ['Label changed'], paths: ['README.md'], obvious: true, estimatedLines: 1 });
  assert.equal(prepared.body.profile, 'FAST');
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nNew label\n');
  await s.enableCheck();
  const verify = await s.tool(owner, 'workflow_begin_verify', {});
  assert.equal((await s.tool(owner, 'workflow_verify', { id: verify.body.id, outcome: 'passed', items: [{ id: 'task:1', projectCheck: true }] })).status, 200);
  await s.h.srv.close();
  const next = await startServer({
    port: 0, dataDir: s.h.dataDir, configFile: s.h.configFile,
    configOverrides: { ...s.configOverrides, mcpServersFrom: null, history: { adopt: false } },
  });
  try {
    const headers = { 'x-harness-token': next.token, 'x-harness-session': owner, 'content-type': 'application/json' };
    const detail = await fetch(next.url + `/api/sessions/${owner}/workflow`, { headers });
    assert.equal((await detail.json()).requirements[0].verified, true);
    const finish = await fetch(next.url + '/api/agent/worker_done', { method: 'POST', headers, body: JSON.stringify({ status: 'done', summary: 'Updated label' }) });
    assert.equal(finish.status, 200);
    const send = (text, clientMessageId) => fetch(next.url + '/api/sessions/' + owner + '/messages', {
      method: 'POST', headers, body: JSON.stringify({ text, clientMessageId }),
    });
    const first = await Promise.all([send('Как статус?', 'status-one'), send('Как статус?', 'status-one'), send('Продолжай.', 'status-two')]);
    assert.ok(first.every((response) => response.ok));
    const read = async (tail) => (await fetch(next.url + '/api/sessions/' + owner + tail, { headers })).json();
    await waitFor(async () => (await read('/messages')).some((message) => message.kind === 'assistant' && message.text.includes('1 из 1')));
    for (const id of ['status-one', 'status-two']) {
      const completed = await waitFor(async () => {
        const { receipt } = await read('/delivery/' + id);
        return receipt?.state === 'completed' && receipt;
      });
      assert.equal(completed.state, 'completed');
    }
    const after = await read('/workflow');
    assert.equal(after.revision, 1);
    assert.equal(after.requirements[0].verified, true);
    assert.equal((await read('/messages')).filter((message) => message.clientMessageId === 'status-one').length, 1);
    assert.equal(launches(), beforeRestart);

    assert.ok((await send('Почему ты выбрал такую подпись?', 'explain-label')).ok);
    await waitFor(async () => (await read('/delivery/explain-label')).receipt?.state === 'completed');
    const explained = await read('/workflow');
    const stateAfter = (await (await fetch(next.url + '/api/state', { headers })).json()).sessions.find(item => item.id === owner);
    assert.equal(stateAfter.nativeWorkflow.phase, 'done');
    assert.equal(stateAfter.report?.status, 'done');
    assert.equal(explained.revision, 1);
    assert.equal(explained.requirements[0].verified, true);
    assert.equal(launches(), beforeRestart + 1);
    const nextRequirement = 'Как статус? Добавь новую подпись.';
    const nextInputs = await Promise.all([send('Статус?', 'status-three'), send(nextRequirement, 'requirement')]);
    assert.ok(nextInputs.every((response) => response.ok));
    await waitFor(async () => (await read('/delivery/requirement')).receipt?.state === 'completed');
    assert.equal((await read('/workflow')).revision, 2);
    assert.equal((await read('/messages')).filter((message) => message.text === nextRequirement).length, 1);
  } finally { await next.close(); }
});

test('installed poison and absent full-task produce the same native provider prompt', async t => {
  const absent = await setup(t);
  const installed = await setup(t, { poison: true });
  const a = (await absent.open(implementation)).body;
  const b = (await installed.open(implementation)).body;
  const [first, second] = await Promise.all([absent.prompt(a.id), installed.prompt(b.id)]);
  const canonical = async (server, id, prompt) => {
    const source = (await server.messages(id)).find(m => m.kind === 'user' && m.from === 'user');
    assert.ok(source?.id && (source.requestText ?? source.text) === implementation);
    const ref = `source_message_id="${source.id}"`;
    const example = JSON.stringify({ finding: 'answer', source_message_id: source.id });
    assert.equal(prompt.split(ref).length, 2, 'one assessment header for this request');
    assert.equal(prompt.split(example).length, 2, 'one matching JSON example for this request');
    return prompt.replaceAll(server.a, '<workspace>').replace(ref, 'source_message_id="<source>"')
      .replace(example, JSON.stringify({ finding: 'answer', source_message_id: '<source>' }));
  };
  assert.equal(await canonical(absent, a.id, first), await canonical(installed, b.id, second));
  assert.doesNotMatch(first, /FULL_TASK_POISON/);
});

test('missing mandatory OpenSpec verify is blocked after review without launching a verifier', async t => {
  const s = await setup(t);
  const id = (await s.open('Реализуй по SDD openspec/changes/chosen/tasks.md.')).body.id;
  await s.prompt(id);
  const prepared = await s.tool(id, 'workflow_prepare', { sources: [{ kind: 'sdd', path: 'openspec/changes/chosen/tasks.md' }], criteria: ['TTL kept'], verifyRequired: true });
  assert.equal(prepared.status, 200);
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nChose safe TTL\n');
  assert.equal((await s.tool(id, 'workflow_begin_verify', {})).body.phase, 'reviewing');
  const reviewer = (await s.state()).sessions.find((child) => child.parentId === id && child.role === 'reviewer');
  await s.prompt(reviewer.id);
  const review = (await s.state()).tasks.find((task) => task.review?.reviewerSessionId === reviewer.id).review;
  const accepted = await s.tool(reviewer.id, 'worker_done', { status: 'done', verdict: 'APPROVED', findings: [], summary: 'Reviewed',
    criteria: prepared.body.requirements.map(({ id }) => id), reviewAttempt: review.attempt });
  assert.equal(accepted.body.verificationPending, true);
  assert.equal((await s.tool(id, 'workflow_begin_verify', {})).status, 409);
  assert.equal((await s.session(id)).nativeWorkflow.missingResource, 'verify');
  assert.equal((await s.tool(id, 'worker_done', { status: 'done', summary: 'Not checked' })).status, 409);
  assert.equal((await s.state()).sessions.filter((child) => child.parentId === id).length, 1);
});

for (const request of ['Реализуй по SDD docs/target.md', 'Исправь TTL. SDD: docs/target.md']) {
  test('HTTP закрепляет точный Markdown SDD: ' + request, async t => {
    const s = await setup(t);
    fs.mkdirSync(path.join(s.a, 'docs'));
    fs.writeFileSync(path.join(s.a, 'docs', 'target.md'), '## Requirements\n1. Keep TTL');
    fs.writeFileSync(path.join(s.a, 'docs', 'wrong.md'), '## Requirements\n1. Remove TTL');
    const { id } = (await s.open(request)).body;
    await s.prompt(id);
    const prepare = sources => s.tool(id, 'workflow_prepare', { sources, criteria: ['Keep cache compatible'] });
    assert.equal((await prepare([{ kind: 'sdd', path: 'docs/wrong.md' }])).status, 409);
    const admitted = await prepare(request.includes('SDD:') ? [{ kind: 'sdd', path: 'docs/target.md' }] : []);
    assert.equal(admitted.status, 200, JSON.stringify(admitted.body));
    assert.ok(admitted.body.requirements.some(({ text }) => text === 'Keep TTL'));
  });
}

test('явно обязательная OpenSpec verify не заменяется checklist для связанного Markdown SDD', async t => {
  const s = await setup(t, { installed: true });
  const id = (await s.open('Реализуй по SDD sa.md.')).body.id;
  await s.prompt(id);
  const fields = { sources: [{ kind: 'sdd', path: 'sa.md' }], criteria: ['Keep TTL'], verifyRequired: true };
  const unknown = await s.tool(id, 'workflow_prepare', fields);
  assert.equal(unknown.body.needsChange, true);
  assert.equal((await s.tool(id, 'workflow_prepare', { ...fields, verifyRequired: false })).body.needsChange, true);
  assert.equal((await s.session(id)).nativeWorkflow.phase, 'blocked');
  assert.equal((await s.tool(id, 'worker_done', { status: 'done', summary: 'Checklist only' })).status, 409);
  assert.equal((await s.tool(id, 'workflow_prepare', { ...fields, change: 'missing' })).status, 409);
  assert.equal((await s.tool(id, 'workflow_prepare', { ...fields, change: 'chosen' })).status, 200);
  assert.equal((await s.session(id)).nativeWorkflow.phase, 'implementing');
});

test('native clarification carries exact prior evidence but requires verification of a new tree', async t => {
  const s = await setup(t);
  await s.enableCheck();
  const { id } = (await s.open('Добавь короткую подпись настройки.')).body;
  const tool = (name, args) => s.tool(id, name, args);
  const prep = (criteria) => tool('workflow_prepare', { sources: [], criteria, paths: ['README.md'], obvious: true, estimatedLines: 1 });
  const start = () => tool('workflow_begin_verify', {});
  const finish = (verification, items) => tool('workflow_verify', { id: verification, outcome: 'passed', items });
  const send = (text) => s.h.api('POST', '/api/sessions/' + id + '/messages', { text });
  await s.prompt(id);
  assert.equal((await prep(['Keep TTL', 'Use old label'])).status, 200);
  assert.equal((await send('Продолжай.')).status, 200);
  await waitFor(() => s.records().filter((row) => row.env.HARNESS_SESSION_ID === id).length === 2);
  assert.equal((await s.h.api('GET', '/api/sessions/' + id + '/workflow')).body.revision, 1);
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nImplement both old criteria.\n');
  const first = await start();
  assert.equal(first.status, 200);
  const items = ['task:1', 'task:2'].map((id) => ({ id, projectCheck: true }));
  assert.equal((await finish(first.body.id, items)).status, 200);
  assert.equal((await tool('worker_done', { status: 'done', summary: 'Old criteria verified' })).status, 200);

  assert.equal((await send('Уточнение: теперь используем новую подпись.')).status, 200);
  const previous = await waitFor(async () => {
    const reply = (await s.h.api('GET', '/api/sessions/' + id + '/workflow')).body;
    return reply.revision === 2 && reply;
  });
  assert.equal(previous.previousVerification?.revision, 1);
  assert.equal(previous.previousVerification.id, first.body.id);
  const revised = await prep(['Keep TTL', 'Use new label']);
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  assert.equal(revised.body.requirements[0].priorEvidence?.id, 'task:1');
  assert.equal(revised.body.requirements[1].priorEvidence, undefined);
  assert.ok(revised.body.requirements.every((requirement) => !requirement.verified));
  assert.equal((await finish(first.body.id, items)).status, 409);
  assert.equal((await tool('worker_done', { status: 'done', summary: 'Stale verification' })).status, 409);
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nNew label.\n');
  const stale = await start();
  assert.equal(stale.status, 200);
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nChange during verify.\n');
  assert.equal((await finish(stale.body.id, items)).status, 409);
  const current = await start();
  assert.equal(current.status, 200);
  assert.equal((await finish(current.body.id, items)).status, 200);
});

test('native evidence rejects a FAST claim backed only by prose', async t => {
  const s = await setup(t);
  const { id } = (await s.open(implementation)).body;
  await s.prompt(id);
  assert.equal((await s.tool(id, 'workflow_prepare', { sources: [], criteria: ['Keep TTL'], paths: ['README.md'], obvious: true })).status, 200);
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nUnverified change\n');
  const verify = await s.tool(id, 'workflow_begin_verify', {});
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  const result = await s.tool(id, 'workflow_verify', { id: verify.body.id, outcome: 'passed', items: [{ id: 'task:1', note: 'Trust me' }] });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal((await s.tool(id, 'worker_done', { status: 'done', summary: 'Complete' })).status, 409);
});


async function openProbeTask(t, probeFixture = true) {
  const s = await setup(t, { probeFixture });
  const { id } = (await s.open(implementation)).body;
  const tool = (name, args) => s.tool(id, name, args);
  await s.prompt(id);
  const prep = await tool('workflow_prepare', { sources: [], criteria: ['Keep TTL'], paths: ['README.md'], obvious: true, estimatedLines: 1 });
  assert.equal(prep.body.profile, 'FAST', JSON.stringify(prep.body));
  const change = (text) => fs.appendFileSync(path.join(s.a, 'README.md'), '\n' + text + '\n');
  const begin = async () => {
    const result = await tool('workflow_begin_verify', {});
    assert.ok(result.body.id, JSON.stringify(result.body));
    return result.body.id;
  };
  const expect = (attempt, toolName, input, check, session = id) => s.tool(session, 'workflow_expect', {
    id: attempt, requirementId: 'task:1', tool: toolName, input, expect: check,
  });
  const emit = async (turn, events) => {
    await waitFor(() => s.records().filter((row) => row.env.HARNESS_SESSION_ID === id).length >= turn);
    fs.writeFileSync(path.join(s.gate, id + '-' + turn), JSON.stringify(events));
    return waitFor(async () => {
      const tools = (await s.messages(id)).filter((m) => m.kind === 'tool' && m.turn === turn && m.tool.status === 'ok');
      return tools.length === events.length && tools;
    });
  };
  const report = (attempt, ids = []) => tool('workflow_verify', { id: attempt, outcome: 'passed', items: [{ id: 'task:1', evidence: ids }] });
  const finish = () => tool('worker_done', { status: 'done', summary: 'Complete' });
  return { ...s, id, change, begin, expect, emit, report, finish };
}
const targetProbe = { tool: 'test_behavior', input: { target: 'cache-ttl' } };
const targetCondition = { path: ['retained'], op: 'equals', value: true };

function targetOutput(retained) {
  return { ...targetProbe, output: JSON.stringify({ retained }) };
}

test('retry an idle rejected checklist once, using only new observations in its own turn', async t => {
  const s = await openProbeTask(t, 'manual');
  s.change('Confirmed TTL implementation');
  const attempt = await s.begin();
  const url = '/api/sessions/' + s.id + '/workflow';
  const retry = (attemptId = attempt, clientMessageId = 'retry-one') =>
    s.h.api('POST', url + '/retry', { attemptId, clientMessageId });
  const register = id => s.expect(id, targetProbe.tool, targetProbe.input, targetCondition);
  const first = await register(attempt);
  const [prior] = await s.emit(1, [targetOutput(true)]);
  assert.equal((await s.report(attempt, ['wrong'])).status, 409);
  assert.equal((await retry()).status, 409);
  fs.writeFileSync(path.join(s.gate, s.id + '-1.done'), '');
  await waitFor(async () => (await s.session(s.id)).status === 'idle');
  assert.equal((await s.session(s.id)).nativeWorkflow.retryAttemptId, attempt);
  const original = (await s.h.api('GET', url)).body;
  assert.equal(original.retryAttemptId, attempt);
  const agentRetry = await s.h.api('POST', url + '/retry', { attemptId: attempt, clientMessageId: 'retry-one' },
    { 'x-harness-session': s.id });
  assert.equal(agentRetry.status, 403);
  assert.equal((await retry('wrong')).status, 409);
  const file = path.join(s.a, 'README.md');
  const content = fs.readFileSync(file);
  s.change('New candidate');
  assert.equal((await retry()).status, 409);
  fs.writeFileSync(file, content);
  const responses = await Promise.all([retry(), retry()]);
  for (const response of responses) {
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(response.body.receipt.id, responses[0].body.receipt.id);
  }
  await waitFor(() => s.records().filter(row => row.env.HARNESS_SESSION_ID === s.id)[1]);
  const current = (await s.h.api('GET', url)).body;
  assert.deepEqual(current.requirements, original.requirements);
  assert.equal(current.revision, original.revision);
  const second = await s.begin();
  assert.notEqual(second, attempt);
  assert.equal(current.retryAttemptId, second);
  assert.equal(await s.begin(), second);
  s.change('Drift after retry');
  assert.equal((await s.tool(s.id, 'workflow_begin_verify', {})).status, 409);
  fs.writeFileSync(file, content);
  assert.equal(await s.begin(), second);
  assert.equal((await retry(second)).status, 409);
  assert.equal((await retry(attempt, 'different-id')).status, 409);
  assert.equal((await register(attempt)).status, 409);
  assert.equal((await s.report(attempt, [prior.id])).status, 409);
  assert.equal((await s.finish()).status, 409);
  const fresh = await register(second);
  assert.notEqual(fresh.body.id, first.body.id);
  assert.equal((await register(second)).body.duplicate, true);
  assert.equal((await s.report(second, [fresh.body.id])).status, 409);
  await s.emit(2, [targetOutput(true)]);
  for (const stale of [prior.id, first.body.id]) assert.equal((await s.report(second, [stale])).status, 409);
  assert.equal((await s.report(second, [fresh.body.id])).body.outcome, 'passed');
  assert.equal((await s.finish()).status, 200);
  fs.writeFileSync(path.join(s.gate, s.id + '-2.done'), '');
  assert.equal((await retry()).body.receipt.id, responses[0].body.receipt.id);
  assert.equal((await retry(second, 'retry-two')).status, 409);
  const inputs = (await s.messages(s.id)).filter(m => m.clientMessageId === 'retry-one');
  assert.equal(inputs.length, 1);
  assert.match(inputs[0].text, /проверк/);
  assert.ok(!inputs[0].text.includes(attempt));
  assert.equal((await s.session(s.id)).nativeWorkflow.retryAttemptId, undefined);
});

test('a queued checklist retry rechecks the snapshot and cannot absorb a later user request', async t => {
  const s = await openProbeTask(t, 'manual');
  const attemptId = await s.begin();
  await s.emit(1, []);
  fs.writeFileSync(path.join(s.gate, s.id + '-1.done'), '');
  await waitFor(async () => (await s.session(s.id)).status === 'idle');
  const url = '/api/sessions/' + s.id;
  const body = { attemptId, clientMessageId: 'retry-delayed' };
  const retry = args => s.h.api('POST', url + '/workflow/retry', args);
  const { instanceId } = (await s.h.api('GET', '/api/runtime/status')).body;
  const mode = async action => assert.equal((await s.h.api('POST', '/api/runtime/' + action, { instanceId })).status, 200);
  await mode('pause');
  assert.equal((await retry({ ...body, text: 'Replace criteria' })).status, 400);
  assert.equal((await retry({ attemptId })).status, 400);
  assert.equal((await retry(body)).body.queued, true);
  assert.equal((await retry({ ...body, clientMessageId: 'retry-other' })).status, 409);
  s.change('different candidate');
  await mode('resume');
  await waitFor(async () => (await s.messages(s.id)).some(m => m.localStatusFor && /Снимок/.test(m.text)));
  assert.equal((await s.session(s.id)).nativeWorkflow.retryAttemptId, attemptId);
  assert.equal(s.records().length, 1);
  fs.writeFileSync(path.join(s.a, 'README.md'), 'line 1\nline 2\nline 3\n');
  const strategy = async value => assert.equal((await s.h.api('PUT', '/api/settings', { orchestration: { strategy: value } })).status, 200);
  await mode('pause');
  assert.equal((await retry({ ...body, clientMessageId: 'retry-before-plan' })).body.queued, true);
  await strategy('plan');
  await mode('resume');
  await waitFor(async () => (await s.messages(s.id)).some(m => m.localStatusFor && /Режим работы изменился/.test(m.text)));
  assert.equal((await s.session(s.id)).nativeWorkflow.retryAttemptId, attemptId);
  assert.equal(s.records().length, 1);
  await strategy('adaptive');
  await mode('pause');
  assert.equal((await retry({ ...body, clientMessageId: 'retry-with-user' })).body.queued, true);
  const text = 'Дополнительное требование к кэшу.';
  assert.equal((await s.h.api('POST', url + '/messages', { text, clientMessageId: 'new-request', deliveryMode: 'queue' })).status, 200);
  await mode('resume');
  await waitFor(() => s.records().length === 2);
  const history = await s.messages(s.id);
  const user = history.find(m => m.clientMessageId === 'new-request');
  assert.ok(user);
  assert.notEqual(history.find(m => m.clientMessageId === 'retry-with-user').turn, user.turn);
  assert.ok(s.records()[1].argv.some(arg => arg.includes(text) && !arg.includes('побочными эффектами')));
  assert.equal((await s.session(s.id)).nativeWorkflow.phase, 'preparing');
  assert.equal((await retry({ ...body, clientMessageId: 'new-request' })).status, 409);
});

for (const stop of [false, true]) test('unreported negative evidence survives ' + (stop ? 'Stop and continuation' : 'explicit retry'), async t => {
  const s = await openProbeTask(t, 'manual');
  const attemptId = await s.begin();
  await s.expect(attemptId, targetProbe.tool, targetProbe.input, targetCondition);
  const [negative] = await s.emit(1, [targetOutput(false)]);
  const base = '/api/sessions/' + s.id;
  if (stop) assert.equal((await s.h.api('POST', base + '/stop')).status, 200);
  else fs.writeFileSync(path.join(s.gate, s.id + '-1.done'), '');
  await waitFor(async () => {
    const chat = await s.session(s.id);
    return chat.status === (stop ? 'stopped' : 'idle') && !chat.turnClosing && !chat.pid;
  });
  if (stop) assert.equal((await s.session(s.id)).nativeWorkflow.openIssues, 1);
  const sent = stop ? await s.h.api('POST', base + '/messages', { text: 'Продолжай', clientMessageId: 'resume-after-stop' })
    : await s.h.api('POST', base + '/workflow/retry', { attemptId, clientMessageId: 'retry-negative' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  await waitFor(() => s.records().length === 2);
  const next = await s.begin();
  const check = await s.expect(next, targetProbe.tool, targetProbe.input, targetCondition);
  await s.emit(2, [targetOutput(true)]);
  const result = await s.report(next, [check.body.id]);
  assert.equal(result.body.outcome, 'failed', JSON.stringify(result.body));
  assert.equal(result.body.issues[0].state, 'open');
  assert.equal(result.body.issues[0].observation, negative.id);
  assert.equal(result.body.issues[0].attemptId, attemptId);
  assert.equal((await s.finish()).status, 409);
});

test('retry does not run a changed project command or silently discard an unfinished tool', async t => {
  const s = await openProbeTask(t, 'manual');
  const attemptId = await s.begin();
  await s.expect(attemptId, targetProbe.tool, targetProbe.input, targetCondition);
  const base = path.join(s.gate, s.id + '-1');
  fs.writeFileSync(base, JSON.stringify([{ ...targetProbe, pending: true }]));
  await waitFor(async () => (await s.messages(s.id)).some(m => m.tool?.status === 'running'));
  fs.writeFileSync(base + '.done', '');
  await waitFor(async () => (await s.session(s.id)).status === 'idle');
  const retry = () => s.h.api('POST', '/api/sessions/' + s.id + '/workflow/retry', { attemptId, clientMessageId: 'retry-not-safe' });
  const incomplete = await retry();
  assert.equal(incomplete.status, 409);
  assert.match(incomplete.body.error, /незавершённые вызовы/);
  await s.enableCheck();
  const changed = await retry();
  assert.equal(changed.status, 409);
  assert.match(changed.body.error, /команда проверки/);
  assert.equal((await s.session(s.id)).nativeWorkflow.verified, 0);
  assert.equal(s.records().length, 1);
});

async function restartWorkflowServer(s) {
  await s.h.srv.close();
  const next = await startServer({ port: 0, configFile: s.h.configFile, dataDir: s.h.dataDir,
    configOverrides: { ...s.configOverrides, mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: false } } });
  Object.assign(s.h.srv, next); // Keep the API helper and cleanup pointed at the live server.
}

test('a write left open before beginVerify blocks retry on both sides of a restart', async t => {
  const s = await openProbeTask(t, 'manual');
  const gate = path.join(s.gate, s.id + '-1');
  fs.writeFileSync(gate, JSON.stringify([{ tool: 'write_file', input: { path: 'report.txt', content: 'new' }, pending: true }]));
  await waitFor(async () => (await s.messages(s.id)).some(m => m.tool?.status === 'running'));
  const attemptId = await s.begin();
  fs.writeFileSync(gate + '.done', '');
  await waitFor(async () => {
    const chat = await s.session(s.id);
    return chat.status === 'idle' && !chat.pid && !chat.turnClosing;
  });
  for (const restart of [false, true]) {
    if (restart) await restartWorkflowServer(s);
    const retry = await s.h.api('POST', '/api/sessions/' + s.id + '/workflow/retry',
      { attemptId, clientMessageId: 'unsettled-write-' + restart });
    assert.equal(retry.status, 409);
    assert.match(retry.body.error, /незавершённые вызовы/);
    assert.equal(s.records().length, 1);
    assert.equal((await s.finish()).status, 409);
  }
});

test('a failed project check stays open across check_in, context classification and a green retry', async t => {
  const s = await openProbeTask(t, 'manual');
  const ws = (await s.session(s.id)).workspaceId;
  const file = s.witness;
  const cmd = file + '.mjs';
  fs.writeFileSync(cmd, `import fs from 'node:fs';
    const path = process.argv[2], fail = !fs.existsSync(path);
    fs.appendFileSync(path, fail ? '1' : '0');
    for (let i=0; i<500 && !fs.existsSync(path+'.release'); i++) await new Promise(resolve=>setTimeout(resolve,30));
    process.exitCode = fail ? 1 : 0;`);
  const settings = { checks: { byWorkspace: { [ws]: `node "${cmd}" "${file}"` } } };
  assert.equal((await s.h.api('PUT', '/api/settings', settings)).status, 200);
  const attemptId = await s.begin();
  const first = await s.expect(attemptId, targetProbe.tool, targetProbe.input, targetCondition);
  const base = '/api/sessions/' + s.id;
  const gate = path.join(s.gate, s.id + '-1');
  fs.writeFileSync(gate + '.echo-wait', '');
  fs.writeFileSync(gate, JSON.stringify([targetOutput(true), { tool: 'mcp__harness__check_in', input: {}, pending: true }]));
  await waitFor(async () => (await s.messages(s.id)).some(m => m.tool?.status === 'running' && m.tool.name.endsWith('check_in')));
  const result = s.report(attemptId, [first.body.id]);
  const classify = liveInput => s.tool(s.id, 'workflow_verify', { liveInput });
  let context;
  try {
    await waitFor(() => fs.existsSync(file));
    const input = { text: 'Как долго ждать?', clientMessageId: 'question-during-check', deliveryMode: 'steer' };
    assert.equal((await s.h.api('POST', base + '/messages', input)).status, 200);
    const lease = (await s.session(s.id)).mcpLease.id;
    const headers = { 'x-harness-session': s.id, 'x-harness-token': deriveMcpToken(s.h.srv.token, s.id, lease) };
    assert.equal((await s.h.api('POST', '/api/agent/check_in', {}, headers)).status, 200);
    const echo = await s.h.api('POST', '/api/agent/steer_response', { tool: 'check_in', input: {} }, headers);
    assert.ok(echo.body.text, JSON.stringify(echo.body));
    fs.writeFileSync(gate + '.echo', '{"ok":true}' + echo.body.text);
    await waitFor(async () => (await s.h.api('GET', base + '/delivery/' + input.clientMessageId)).body.receipt.state === 'completed');
    const [message] = (await classify([])).body.pending;
    context = [{ ...message, kind: 'context' }];
    assert.equal((await classify(context)).status, 409);
  } finally { fs.writeFileSync(file + '.release', ''); }
  assert.equal((await result).status, 409);
  assert.equal((await s.finish()).status, 409);
  const [issue] = (await s.h.api('GET', base + '/workflow')).body.issues;
  assert.equal(issue.tool, 'project-check');
  assert.equal(issue.actual, 1);
  assert.equal(issue.state, 'open');
  assert.equal((await classify(context)).body.outcome, 'context_recorded');
  fs.writeFileSync(gate + '.done', '');
  await waitFor(async () => (await s.session(s.id)).status === 'idle');
  assert.equal((await s.h.api('POST', base + '/workflow/retry', { attemptId, clientMessageId: 'retry-after-check' })).status, 200);
  await waitFor(() => s.records().length === 2);
  const next = await s.begin();
  const second = await s.expect(next, targetProbe.tool, targetProbe.input, targetCondition);
  await s.emit(2, [targetOutput(true)]);
  const final = await s.report(next, [second.body.id]);
  assert.equal(fs.readFileSync(file, 'utf8'), '10');
  assert.equal(final.body.outcome, 'failed');
  assert.equal(final.body.issues[0].observation, issue.observation);
  assert.equal((await s.finish()).status, 409);
});

// Let another HTTP client edit the card while the real snapshot is in progress.
async function duringSnapshot(t, file, request, update) {
  const open = fs.promises.open;
  let changed = false;
  const hook = t.mock.method(fs.promises, 'open', async function (target, ...args) {
    if (!changed && target === file) {
      changed = true;
      await update();
    }
    return open.call(this, target, ...args);
  });
  try {
    const result = await request();
    assert.ok(changed, 'the second request ran during the file read');
    return result;
  } finally { hook.mock.restore(); }
}

for (const closeTask of [false, true]) test(closeTask
  ? 'a task closed while its queued retry takes a snapshot cannot dispatch'
  : 'T-53: retry after restart retains the reviewed plain snapshot and all seven criteria', async t => {
  const s = await setup(t, { probeFixture: 'manual', plain: true });
  const cwd = path.join(s.projects, 'plain');
  const { id } = (await s.open('Сделай отчёт report.txt из семи строк.', cwd)).body;
  const url = '/api/sessions/' + id + '/workflow';
  const tool = (name, args = {}) => s.tool(id, name, args);
  const criteria = Array.from({ length: 7 }, (_, i) => 'Отчёт содержит значение ' + (i + 1));
  const file = path.join(cwd, 'report.txt');
  const gate = n => path.join(s.gate, id + '-' + n);
  const active = n => waitFor(() => s.records().filter(row => row.env.HARNESS_SESSION_ID === id)[n - 1]);
  const finish = async n => {
    if (!fs.existsSync(gate(n))) fs.writeFileSync(gate(n), '[]');
    fs.writeFileSync(gate(n) + '.done', '');
    await waitFor(async () => {
      const chat = await s.session(id);
      return chat.status !== 'running' && !chat.turnClosing && !chat.pid;
    }, { what: 'end of turn ' + n });
  };
  const restart = () => restartWorkflowServer(s);
  await active(1);
  const prep = await tool('workflow_prepare', { sources: [], criteria, paths: ['report.txt'], reviewRequired: true });
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  fs.writeFileSync(file, criteria.join('\n'));
  const mtime = fs.statSync(file).mtimeMs;
  assert.equal((await tool('workflow_begin_verify')).body.phase, 'reviewing');
  await finish(1);
  const task = async () => (await s.state()).tasks.find(t => t.assigneeSessionId === id);
  const review = (await task()).review;
  await s.prompt(review.reviewerSessionId);
  const approved = await s.tool(review.reviewerSessionId, 'worker_done', { status: 'done', verdict: 'APPROVED',
    summary: 'Сверены семь строк отчёта.', criteria: prep.body.requirements.map(r => r.id), findings: [], reviewAttempt: review.attempt });
  assert.equal(approved.body.verificationPending, true, JSON.stringify(approved.body));
  await active(2);
  const read = { tool: 'read_file', input: { path: file } };
  const observe = async (n, attempt, bad) => {
    const items = [];
    for (const { id: requirementId, text } of attempt.requirements) {
      const probe = await tool('workflow_expect', { id: attempt.id, requirementId, ...read,
        expect: { path: [bad && !items.length ? 'content' : '$text'], op: 'contains', value: text } });
      assert.equal(probe.status, 200, JSON.stringify(probe.body));
      items.push({ id: requirementId, evidence: [probe.body.id] });
    }
    const submit = () => tool('workflow_verify', { id: attempt.id, outcome: 'passed', items });
    assert.equal((await submit()).status, 409);
    fs.writeFileSync(gate(n), JSON.stringify([{ ...read, readReport: true }]));
    await waitFor(async () => (await s.messages(id)).some(m => m.turn === n && m.tool?.status === 'ok'));
    return submit();
  };
  const old = (await tool('workflow_begin_verify')).body;
  assert.equal(old.candidate.kind, 'plain');
  assert.equal((await observe(2, old, true)).status, 409);
  await finish(2);
  await restart();
  const blocked = (await s.session(id)).nativeWorkflow;
  assert.equal(blocked.phase, 'blocked');
  assert.equal(blocked.retryAttemptId, old.id);
  assert.equal(blocked.verified, 0);
  assert.equal((await tool('workflow_begin_verify')).status, 409);
  assert.equal((await tool('workflow_prepare', { sources: [], criteria: ['Убраны шесть пунктов'] })).status, 409);
  const retry = { attemptId: old.id, clientMessageId: 'retry-reviewed' };
  const card = await task();
  const rename = async title => assert.equal((await s.h.api('PATCH', '/api/tasks/' + card.id, { title })).status, 200);
  await rename('Другая задача');
  assert.equal((await s.h.api('POST', url + '/retry', retry)).status, 409);
  await rename(card.title);
  const { instanceId } = (await s.h.api('GET', '/api/runtime/status')).body;
  if (closeTask) assert.equal((await s.h.api('POST', '/api/runtime/pause', { instanceId })).status, 200);
  const sent = await s.h.api('POST', url + '/retry', retry);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  if (closeTask) {
    const refused = await duringSnapshot(t, file, async () => {
      assert.equal((await s.h.api('POST', '/api/runtime/resume', { instanceId })).status, 200);
      return waitFor(async () => (await s.messages(id)).find(m => m.localStatusFor) ||
        s.records().filter(r => r.env.HARNESS_SESSION_ID === id)[2]);
    }, async () => {
      assert.equal((await s.h.api('PATCH', '/api/tasks/' + card.id, { status: 'done' })).status, 200);
    });
    assert.match(refused.text, /Повтор проверки не запущен/);
    assert.equal(s.records().filter(r => r.env.HARNESS_SESSION_ID === id).length, 2);
    assert.equal((await s.session(id)).nativeWorkflow.verified, 0);
    return;
  }
  const turn = await active(3);
  assert.ok(turn.argv.some(arg => arg.includes('workflow_begin_verify') && arg.includes('побочными эффектами')));
  const fresh = (await tool('workflow_begin_verify')).body;
  assert.notEqual(fresh.id, old.id);
  assert.deepEqual(fresh.candidate, old.candidate);
  assert.deepEqual(fresh.requirements, old.requirements);
  assert.deepEqual(fresh.requirements.map(item => item.text), criteria);
  assert.equal((await tool('worker_done', { status: 'done', summary: 'Старый отчёт' })).status, 409);
  const verified = await observe(3, fresh, false);
  assert.equal(verified.body.outcome, 'passed', JSON.stringify(verified.body));
  const stale = await duringSnapshot(t, file, () => tool('worker_done', { status: 'done', summary: 'Старые условия' }),
    () => rename('Добавьте восьмую строку'));
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  assert.equal((await task()).log.some(entry => entry.type === 'agent_done'), false);
  assert.equal((await s.session(id)).nativeWorkflow.phase, 'verified');
  await rename(card.title);
  assert.equal((await tool('worker_done', { status: 'done', summary: 'Все семь пунктов проверены.' })).status, 200);
  await finish(3);
  await restart();
  const completed = (await s.session(id)).nativeWorkflow;
  assert.equal(completed.phase, 'done');
  assert.equal(completed.revision, blocked.revision);
  assert.equal(completed.reviewRequired, true);
  assert.equal(completed.verified, 7);
  assert.equal((await task()).review.attempt, review.attempt);
  assert.equal(fs.statSync(file).mtimeMs, mtime);
  const replay = await s.h.api('POST', url + '/retry', retry);
  assert.equal(replay.body.receipt.id, sent.body.receipt.id);
  assert.equal((await s.session(id)).turnCount, 3);
});

test('verification explains missing items and distinguishes an unmatched call from an unreadable result', async t => {
  const s = await openProbeTask(t);
  s.change('Confirmed TTL implementation');
  const attempt = await s.begin();
  const missing = await s.tool(s.id, 'workflow_verify', { id: attempt, outcome: 'passed', items: [] });
  assert.equal(missing.status, 409);
  assert.match(missing.body.error, /Пропущены: task:1/);
  const registration = await s.expect(attempt, targetProbe.tool, targetProbe.input, targetCondition);
  const report = () => s.report(attempt, [registration.body.id]);
  const unmatched = await report();
  assert.equal(unmatched.status, 409);
  assert.match(unmatched.body.error, /Нет совпадающего вызова/);
  await s.emit(1, [{ ...targetProbe, output: 'plain output' }]);
  const unreadable = await report();
  assert.equal(unreadable.status, 409);
  assert.match(unreadable.body.error, /Вызов найден.*\$text/);
  assert.doesNotMatch(unreadable.body.error, /plain output|cache-ttl/);
  assert.equal((await s.finish()).status, 409);
});

test('FAST needs matched semantic evidence and rejects an unrelated technically successful tool', async t => {
  const s = await openProbeTask(t);
  s.change('Confirmed TTL implementation');
  const attempt = await s.begin();
  assert.equal((await s.expect(attempt, 'worker_inspect', { session_id: 'another-writer' }, targetCondition)).status, 400);
  assert.equal((await s.expect(attempt, targetProbe.tool, targetProbe.input, targetCondition)).status, 200);
  const [unrelated, relevant] = await s.emit(1, [{ tool: 'read_file', input: { path: 'README.md' }, output: 'Contents displayed' }, targetOutput(true)]);
  assert.equal((await s.report(attempt, [unrelated.id])).status, 409);
  assert.equal((await s.finish()).status, 409);
  const checked = await s.report(attempt, [relevant.id]);
  assert.equal(checked.body.trust, 'observed-tools', JSON.stringify(checked.body));
  assert.equal((await s.finish()).status, 200);
  assert.equal((await s.state()).sessions.filter((child) => child.parentId === s.id).length, 0);
});

test('an omitted negative result opens a durable repair and only the matched check after an edit closes it', async t => {
  const s = await openProbeTask(t);
  s.change('First implementation');
  const first = await s.begin();
  await s.expect(first, targetProbe.tool, targetProbe.input, targetCondition);
  const [negative] = await s.emit(1, [targetOutput(false)]);
  const rejected = await s.report(first);
  assert.equal(rejected.body.outcome, 'failed', JSON.stringify(rejected.body));
  assert.equal(rejected.body.issues[0].observation, negative.id);
  assert.equal(rejected.body.issues[0].state, 'open');
  assert.equal((await s.report(first)).status, 409);
  assert.equal((await s.finish()).status, 409);
  const key = rejected.body.repair;
  assert.ok(key);
  await waitFor(async () => (await s.messages(s.id)).find((m) => m.clientMessageId === key));
  const repairedPrompt = await waitFor(() => s.records().filter((row) => row.env.HARNESS_SESSION_ID === s.id)[1]);
  assert.ok(repairedPrompt.argv.some((arg) => arg.includes('cache-ttl') && arg.includes(negative.id)));
  s.change('Fixed TTL implementation');
  const second = await s.begin();
  assert.notEqual(first, second);
  const foreign = (await s.open()).body.id;
  assert.equal((await s.expect(second, targetProbe.tool, targetProbe.input, targetCondition, foreign)).status, 403);
  await s.expect(second, targetProbe.tool, targetProbe.input, targetCondition);
  const [positive] = await s.emit(2, [targetOutput(true)]);
  assert.equal((await s.report(second, [negative.id])).status, 409);
  const verified = await s.report(second, [positive.id]);
  assert.equal(verified.body.outcome, 'passed', JSON.stringify(verified.body));
  assert.equal(verified.body.issues[0].state, 'resolved');
  assert.equal(verified.body.issues[0].resolution, positive.id);
  assert.equal((await s.messages(s.id)).filter((m) => m.clientMessageId === key).length, 1);
  s.change('Later drift');
  assert.equal((await s.finish()).status, 409);
});

test('a declared negative test may pass; an incidental empty search is not a defect', async t => {
  const s = await openProbeTask(t);
  s.change('Reject invalid input');
  const attempt = await s.begin();
  const tool = 'run_shell_command';
  const input = { command: 'node -e "process.exit(2)"' };
  const probe = (value) => ({ path: ['exitCode'], op: 'equals', value });
  assert.equal((await s.expect(attempt, tool, input, probe(0))).status, 400);
  assert.equal((await s.expect(attempt, tool, input, probe(2))).status, 200);
  const [negative] = await s.emit(1, [{ tool, input, output: JSON.stringify({ type: 'shell_result', version: 1,
    directory: s.a, exitCode: 2, signal: null, error: null, outcome: 'completed', truncated: false }) },
    { tool: 'search', input: { pattern: 'unrelated' }, output: 'No matches' }]);
  const verified = await s.report(attempt, [negative.id]);
  assert.equal(verified.body.outcome, 'passed', JSON.stringify(verified.body));
  assert.deepEqual(verified.body.issues, []);
  assert.equal((await s.finish()).status, 200);
});

for (const [kind, correct] of [['http', true], ['shell', true], ['http', false], ['shell', false]]) test(
  `expected rejection also checks the reason from the same observation: ${kind}, correct=${correct}`, async t => {
  const s = await openProbeTask(t);
  s.change('Reject invalid input');
  const attempt = await s.begin();
  const http = kind === 'http';
  const tool = http ? 'read_api' : 'run_shell_command';
  const input = http ? { endpoint: 'fixture-cache' } : { command: 'node fixture-check.js' };
  const expected = 'input temporarily refused';
  for (const [field, value] of [[http ? 'status' : 'exitCode', http ? 503 : 2], [http ? 'reason' : '$text', expected]]) {
    assert.equal((await s.expect(attempt, tool, input, { path: [field], op: 'equals', value })).status, 200);
  }
  const actual = correct ? expected : 'unrelated failure';
  const [observed] = await s.emit(1, [{ tool, input, output: JSON.stringify(http ? { status: 503, reason: actual } : {
    type: 'shell_result', version: 1, directory: s.a, exitCode: 2, signal: null, error: null, outcome: 'completed', truncated: false, output: actual,
  }) }]);
  const verified = await s.report(attempt, [observed.id]);
  assert.equal(verified.body.outcome, correct ? 'passed' : 'failed', JSON.stringify(verified.body));
  if (correct) assert.deepEqual(verified.body.issues, []);
  else assert.equal(verified.body.issues[0].actual, actual);
  assert.equal((await s.finish()).status, correct ? 200 : 409);
});

test('an unchanged snapshot cannot reopen a repair loop for the same issue', async t => {
  const s = await openProbeTask(t);
  s.change('Implementation lacking TTL');
  for (let turn = 1; turn <= 2; turn++) {
    if (turn > 1) await waitFor(() => s.records().filter((row) => row.env.HARNESS_SESSION_ID === s.id).length >= turn);
    const attempt = await s.begin();
    await s.expect(attempt, targetProbe.tool, targetProbe.input, targetCondition);
    await s.emit(turn, [targetOutput(false)]);
    const result = await s.report(attempt);
    assert.equal(result.body.outcome, 'failed');
    assert.equal(!!result.body.repair, turn === 1);
    if (turn === 2) assert.equal(result.body.phase, 'blocked');
  }
  assert.equal((await s.finish()).status, 409);
});

test('Stop and server restart keep the issue without restarting its durable repair', async t => {
  const s = await openProbeTask(t);
  s.change('Implementation lacking TTL');
  const attempt = await s.begin();
  await s.expect(attempt, targetProbe.tool, targetProbe.input, targetCondition);
  await s.emit(1, [targetOutput(false)]);
  const rejected = await s.report(attempt);
  assert.ok(rejected.body.repair);
  assert.equal((await s.h.api('POST', `/api/sessions/${s.id}/stop`, {})).status, 200);
  await s.h.srv.close();
  const next = await startServer({ port: 0, dataDir: s.h.dataDir, configFile: s.h.configFile,
    configOverrides: { ...s.configOverrides, mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: true } } });
  try {
    const headers = { 'x-harness-token': next.token, 'x-harness-session': s.id, 'content-type': 'application/json' };
    const read = async (suffix) => (await fetch(next.url + `/api/sessions/${s.id}/${suffix}`, { headers })).json();
    const detail = await read('workflow');
    assert.equal(detail.issues[0].state, 'open');
    const stored = await read('delivery/' + rejected.body.repair);
    assert.ok(['cancelled', 'unknown_delivery'].includes(stored.receipt.state), JSON.stringify(stored));
    const replay = await fetch(next.url + '/api/agent/workflow_verify', { method: 'POST', headers,
      body: JSON.stringify({ id: attempt, outcome: 'passed', items: [] }) });
    assert.equal(replay.status, 409);
    assert.ok((await read('messages')).filter((m) => m.clientMessageId === rejected.body.repair).length <= 1);
  } finally { await next.close(); }
});


test('an independent OpenSpec verifier routes a semantic failure to the concrete writer despite exit zero', async t => {
  const s = await setup(t, { installed: true });
  const { id } = (await s.open('Реализуй по SDD openspec/changes/chosen/tasks.md.')).body;
  await s.prompt(id);
  const tool = (name, args) => s.tool(id, name, args);
  const prep = await tool('workflow_prepare', { sources: [{ kind: 'sdd', path: 'openspec/changes/chosen/tasks.md' }], criteria: ['Keep TTL'] });
  assert.equal(prep.status, 200, JSON.stringify(prep.body));
  const ids = prep.body.requirements.map((requirement) => requirement.id);
  const gate = async () => {
    assert.equal((await tool('workflow_begin_verify', {})).body.phase, 'reviewing');
    const task = await waitFor(async () => (await s.state()).tasks.find((task) => task.review?.state === 'reviewing' && task.review.reviewerSessionId));
    const { reviewerSessionId, attempt, reviewerTurn } = task.review;
    await s.prompt(reviewerSessionId);
    await waitFor(async () => (await s.session(reviewerSessionId)).cliModelTurn === reviewerTurn,
      { what: 'provider model confirmation for this review attempt' });
    const approved = await s.tool(reviewerSessionId, 'worker_done', { status: 'done', verdict: 'APPROVED', findings: [], summary: 'Reviewed', criteria: ids, reviewAttempt: attempt });
    assert.equal(approved.body.verificationPending, true, JSON.stringify(approved.body));
    const prepared = (await tool('workflow_begin_verify', {})).body;
    const verifier = prepared.verifierSessionId;
    await s.prompt(verifier);
    assert.equal((await s.tool(verifier, 'workflow_skill', { name: 'opsx-verify', phase: 'completion' })).status, 200);
    for (const requirementId of ids) {
      const registered = await s.tool(verifier, 'workflow_expect', { id: prepared.id, requirementId, tool: 'run_shell_command',
        input: { command: s.command }, expect: { path: ['report', 'retained'], op: 'equals', value: true } });
      assert.equal(registered.status, 200, JSON.stringify(registered.body));
    }
    fs.writeFileSync(path.join(s.gate, verifier), 'go');
    const observation = await waitFor(async () => (await s.messages(verifier)).find((m) => m.tool?.name === 'run_shell_command' && m.tool.status === 'ok'));
    assert.equal(JSON.parse(observation.tool.output).exitCode, 0);
    const result = await s.tool(verifier, 'workflow_verify_report', { id: prepared.id, outcome: 'passed', findings: [],
      items: ids.map((requirementId) => ({ id: requirementId, evidence: [observation.id] })) });
    fs.writeFileSync(path.join(s.gate, verifier + '.done'), 'reported');
    return { result, verifier, observation };
  };
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nFirst implementation\n');
  const failed = await gate();
  assert.equal(failed.result.body.outcome, 'failed', JSON.stringify(failed.result.body));
  assert.ok(failed.result.body.issues.every((item) => item.actual === false && item.observation === failed.observation.id));
  const repairId = failed.result.body.repair;
  assert.ok(repairId);
  await waitFor(async () => (await s.messages(id)).some((message) => message.clientMessageId === repairId));
  assert.ok(!(await s.messages(failed.verifier)).some((message) => message.clientMessageId === repairId));
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nActual TTL fixed\n');
  const confirmed = await gate();
  assert.notEqual(confirmed.verifier, failed.verifier);
  assert.equal(confirmed.result.body.trust, 'observed-verify', JSON.stringify(confirmed.result.body));
  assert.ok(confirmed.result.body.issues.every((item) => item.state === 'resolved' && item.resolution === confirmed.observation.id));
  assert.equal((await tool('worker_done', { status: 'done', summary: 'Complete' })).status, 200);
});

test('unbound nonzero exit is unknown, and a declared path cannot leave the verification tree', async t => {
  const s = await openProbeTask(t);
  s.change('A focused change');
  const attempt = await s.begin();
  const outside = path.join(s.projects, 'beta', 'README.md');
  assert.equal((await s.expect(attempt, 'read_file', { path: outside }, { path: ['$text'], op: 'contains', value: 'line 1' })).status, 400);
  assert.equal((await s.expect(attempt, targetProbe.tool, targetProbe.input, targetCondition)).status, 200);
  const [positive] = await s.emit(1, [targetOutput(true), { tool: 'run_shell_command', input: { command: 'node -e "process.exit(3)"' },
    output: JSON.stringify({ type: 'shell_result', version: 1, directory: s.a, exitCode: 3, signal: null, error: null, outcome: 'completed', truncated: false }) }]);
  const unknown = await s.report(attempt, [positive.id]);
  assert.equal(unknown.body.outcome, 'unknown', JSON.stringify(unknown.body));
  assert.equal(unknown.body.phase, 'blocked');
  assert.equal(unknown.body.repair, undefined);
  assert.equal((await s.finish()).status, 409);
});


test('restart preserves an admitted repair and never relaunches its receipt twice', async t => {
  const s = await openProbeTask(t);
  s.change('Implementation lacking TTL');
  const attempt = await s.begin();
  await s.expect(attempt, targetProbe.tool, targetProbe.input, targetCondition);
  await s.emit(1, [targetOutput(false)]);
  const rejected = await s.report(attempt);
  assert.ok(rejected.body.repair);
  await s.h.srv.close();
  const next = await startServer({ port: 0, dataDir: s.h.dataDir, configFile: s.h.configFile,
    configOverrides: { ...s.configOverrides, mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: true } } });
  try {
    const headers = { 'x-harness-token': next.token, 'x-harness-session': s.id, 'content-type': 'application/json' };
    const read = async (suffix) => (await fetch(next.url + `/api/sessions/${s.id}/${suffix}`, { headers })).json();
    const detail = await read('workflow');
    assert.equal(detail.issues[0].state, 'open');
    await waitFor(async () => (await read('messages')).find((m) => m.clientMessageId === rejected.body.repair));
    await waitFor(() => s.records().filter((row) => row.env.HARNESS_SESSION_ID === s.id)[1]);
    fs.writeFileSync(path.join(s.gate, s.id + '-2'), '[]');
    await waitFor(async () => (await read('delivery/' + rejected.body.repair)).receipt?.state === 'completed');
    assert.equal((await read('messages')).filter((m) => m.clientMessageId === rejected.body.repair).length, 1);
    assert.equal(s.records().filter((row) => row.env.HARNESS_SESSION_ID === s.id).length, 2);
    assert.equal((await read('workflow')).issues[0].state, 'open');
  } finally { await next.close(); }
});

test('обычный второй ход использует тот же чат после подготовки входа', async (t) => {
  const s = await setup(t);
  const id = (await s.open('Привет')).body.id;
  await s.prompt(id);
  const text = 'Обычное уточнение';
  const reply = await s.h.api('POST', '/api/sessions/' + id + '/messages', { text, clientMessageId: 'ordinary-second-turn' });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  await waitFor(async () => (await s.messages(id)).some((message) => message.kind === 'user' && message.text === text));
  assert.ok(!(await s.session(id)).workflow?.taskSnapshot);
});

async function reviewedChange(s, { cli = false, verifyProcedure, namedInRequest } = {}) {
  const request = 'Реализуй по SDD openspec/changes/chosen/tasks.md.' +
    (namedInRequest ? '\nОбязательно выполни /' + namedInRequest + '.' : '');
  const { id } = (await s.open(request)).body;
  await s.prompt(id);
  const tool = (name, args) => s.tool(id, name, args);
  const prepared = await tool('workflow_prepare', { sources: [{ kind: 'sdd', path: 'openspec/changes/chosen/tasks.md' }],
    criteria: ['Verify implementation'], ...(verifyProcedure ? { verifyProcedure } : {}) });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const ids = prepared.body.requirements.map(({ id }) => id);
  if (cli) assert.equal((await tool('workflow_skill', { name: 'apply', phase: 'implementation' })).status, 200);
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nVerified implementation\nKeep TTL proof\nHandle misses proof\n');
  assert.equal((await tool('workflow_begin_verify', {})).body.phase, 'reviewing');
  const task = await waitFor(async () => (await s.state()).tasks.find((task) => task.review?.state === 'reviewing' && task.review.reviewerSessionId));
  const { reviewerSessionId, attempt } = task.review;
  await s.prompt(reviewerSessionId);
  const reviewed = await s.tool(reviewerSessionId, 'worker_done', { status: 'done', verdict: 'APPROVED',
    findings: [], summary: 'Reviewed', criteria: ids, reviewAttempt: attempt });
  assert.equal(reviewed.body.verificationPending, true, JSON.stringify(reviewed.body));
  return { id, ids, tool };
}

for (const retained of [true, false]) test('без OPSX после ревью проверяются критерии, даже при exit 0: ' + retained, async t => {
  const s = await setup(t, { probeFixture: 'manual' });
  await s.enableCheck();
  const { id, ids, tool } = await reviewedChange(s);
  const gate = path.join(s.gate, id + '-1');
  t.after(() => fs.existsSync(s.gate) && fs.writeFileSync(gate + '.done', ''));
  const begin = await tool('workflow_begin_verify', {});
  assert.equal(begin.body.method, 'checklist', JSON.stringify(begin.body));
  assert.match(begin.body.warning, /verify/);
  assert.doesNotMatch(begin.body.warning, /validate/);
  assert.equal(begin.body.missingResource, 'verify');
  const report = items => tool('workflow_verify', { id: begin.body.id, outcome: 'passed', items });
  assert.equal((await report(ids.map(id => ({ id })))).status, 409);
  assert.equal((await report(ids.map(id => ({ id, projectCheck: true })))).status, 409);
  const facts = ['Verified implementation', retained ? 'Keep TTL proof' : 'Missing TTL marker', 'Handle misses proof'];
  const shell = 'run_shell_command';
  const input = { command: 'node read-readme.js', directory: s.a };
  const technical = await tool('workflow_expect', { id: begin.body.id, requirementId: ids[0], tool: shell, input,
    expect: { path: ['outcome'], op: 'equals', value: 'completed' } });
  assert.equal(technical.status, 400);
  for (const [index, requirementId] of ids.entries()) {
    const expected = await tool('workflow_expect', { id: begin.body.id, requirementId, tool: shell, input,
      expect: { path: ['$text'], op: 'contains', value: facts[index] } });
    assert.equal(expected.status, 200, JSON.stringify(expected.body));
  }
  fs.writeFileSync(gate, JSON.stringify([{ tool: shell, input, output: JSON.stringify({ type: 'shell_result', version: 1,
    directory: s.a, exitCode: 0, outcome: 'completed', truncated: false, output: fs.readFileSync(path.join(s.a, 'README.md'), 'utf8') }) }]));
  const observed = await waitFor(async () => (await s.messages(id)).find(m => m.tool?.name === shell && m.tool.status === 'ok'));
  const result = await report(ids.map(id => ({ id, evidence: [observed.id] })));
  if (!retained) {
    assert.equal(result.body.outcome, 'failed', JSON.stringify(result.body));
    assert.ok(result.body.issues.some(issue => issue.requirementId === ids[1] && issue.observation === observed.id));
    assert.equal((await tool('worker_done', { status: 'done', summary: 'Exit 0' })).status, 409);
    return;
  }
  assert.equal(result.body.trust, 'observed-tools', JSON.stringify(result.body));
  assert.equal(result.body.specificationValidation, undefined);
  const done = await tool('worker_done', { status: 'done', summary: 'Проверено локально' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await s.session(id)).nativeWorkflow.warning, begin.body.warning);
});

for (const stage of ['verify', 'validate']) test('именованная OPSX процедура не заменяется доступной CLI-валидацией: ' + stage, async (t) => {
  const s = await setup(t, { cli: true });
  const { id, tool } = await reviewedChange(s, { cli: true, namedInRequest: 'opsx:' + stage });
  const result = await tool('workflow_begin_verify', {});
  assert.equal(result.status, 409);
  assert.equal(result.body.error, 'Обязательная процедура /opsx:' + stage + ' недоступна');
  assert.equal((await s.session(id)).nativeWorkflow.phase, 'blocked');
  assert.ok(!(await s.state()).sessions.some((session) => session.workflowVerifier?.owner === id));
});

test('загрузка opsx-validate без исполнения не подтверждает валидацию', async t => {
  const s = await setup(t, { verificationMode: 'read-only' });
  fs.writeFileSync(path.join(s.commands, 'opsx-validate.md'), 'openspec validate chosen --strict');
  const { id, ids, tool } = await reviewedChange(s);
  const verify = (await tool('workflow_begin_verify', {})).body;
  const verifier = verify.verifierSessionId;
  await s.prompt(verifier);
  assert.equal((await s.tool(verifier, 'workflow_skill', { phase: 'completion', name: 'opsx-validate' })).status, 200);
  const result = await s.tool(verifier, 'workflow_verify_report', { id: verify.id, outcome: 'passed', findings: [],
    items: ids.map(id => ({ id, evidence: [] })) });
  assert.equal(result.body.outcome, 'unknown', JSON.stringify(result.body));
  assert.equal((await s.session(id)).nativeWorkflow.phase, 'blocked');
});

test('успешная валидация спецификации не подтверждает именованную установленную проверку', async (t) => {
  const s = await setup(t, { installed: true, verificationMode: 'validate-only' });
  const { id, ids, tool } = await reviewedChange(s, { verifyProcedure: 'opsx-verify' });
  const verify = (await tool('workflow_begin_verify', {})).body;
  const verifier = verify.verifierSessionId;
  await s.prompt(verifier);
  assert.equal((await s.tool(verifier, 'workflow_skill', { phase: 'completion', name: 'opsx-verify' })).status, 200);
  fs.writeFileSync(path.join(s.gate, verifier), 'go');
  await waitFor(async () => (await s.messages(verifier)).find((m) =>
    m.tool?.input?.command === 'openspec validate chosen --strict' && m.tool.status === 'ok'));
  const result = await s.tool(verifier, 'workflow_verify_report', { id: verify.id, outcome: 'passed', findings: [],
    items: ids.map((requirementId) => ({ id: requirementId, evidence: [] })) });
  fs.writeFileSync(path.join(s.gate, verifier + '.done'), 'reported');
  assert.equal(result.body.outcome, 'unknown', JSON.stringify(result.body));
  assert.equal((await s.session(id)).nativeWorkflow.phase, 'blocked');
});

for (const mode of ['read-only', 'cli-only', 'validate', 'both']) test('подтверждены отдельные критерии реализации: ' + mode, async (t) => {
  const cli = mode === 'cli-only';
  const installed = mode === 'read-only' || mode === 'both';
  const validate = mode === 'validate' || mode === 'both';
  const s = await setup(t, { cli, installed, verificationMode: validate ? 'cli-only' : mode });
  if (validate) fs.writeFileSync(path.join(s.commands, 'opsx-validate.md'), 'openspec validate chosen --strict');
  if (mode === 'both') fs.writeFileSync(path.join(s.commands, 'opsx-verify.md'), 'Compare implementation with change criteria');
  const { id, ids, tool } = await reviewedChange(s, { cli });
  const prepared = await tool('workflow_begin_verify', {});
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const { id: attempt, verifierSessionId: verifier } = prepared.body;
  await s.prompt(verifier);
  if (validate) {
    const skill = await s.tool(verifier, 'workflow_skill', { phase: 'completion', name: 'opsx-validate' });
    assert.equal(skill.status, 200, JSON.stringify(skill.body));
    if (installed) assert.match(skill.body.nextAction, /opsx-verify/);
  }
  if (installed) {
    assert.equal((await s.tool(verifier, 'workflow_skill', { phase: 'completion', name: 'openspec-verify-change' })).status, 409);
    assert.equal((await s.tool(verifier, 'workflow_skill', { phase: 'completion', name: 'opsx-verify' })).status, 200);
  }
  const invalid = await s.tool(verifier, 'workflow_expect', { id: attempt, requirementId: ids[0],
    tool: 'run_shell_command', input: { command: 'openspec validate chosen --strict' },
    expect: { path: ['$text'], op: 'contains', value: 'validation' } });
  assert.equal(invalid.status, 400);
  const facts = ['Verified implementation', 'Keep TTL proof', 'Handle misses proof'];
  for (const [index, requirementId] of ids.entries()) {
    const expectation = await s.tool(verifier, 'workflow_expect', { id: attempt, requirementId, tool: 'read_file',
      input: { path: 'README.md' }, expect: { path: ['$text'], op: 'contains', value: facts[index] } });
    assert.equal(expectation.status, 200, JSON.stringify(expectation.body));
  }
  fs.writeFileSync(path.join(s.gate, verifier), 'go');
  const observations = await waitFor(async () => {
    const all = await s.messages(verifier);
    const code = all.find((m) => m.tool?.name === 'read_file' && m.tool.status === 'ok');
    const spec = all.find((m) => m.tool?.input?.command === 'openspec validate chosen --strict' && m.tool.status === 'ok');
    return code && (!(cli || validate) || spec) && { code, spec };
  });
  const report = (observation) => s.tool(verifier, 'workflow_verify_report', { id: attempt, outcome: 'passed', findings: [],
    items: ids.map((requirementId) => ({ id: requirementId, evidence: [observation] })) });
  if (cli || validate) assert.equal((await report(observations.spec.id)).status, 409);
  const result = await report(observations.code.id);
  fs.writeFileSync(path.join(s.gate, verifier + '.done'), 'reported');
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.trust, installed ? 'observed-verify' : 'spec-validation-and-observed-tools');
  if (cli || validate) assert.equal(result.body.specificationValidation, observations.spec.id);
  if (!installed) {
    const done = await s.tool(id, 'worker_done', { status: 'done', summary: 'Ценность реализации подтверждена' });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.verification, 'spec-validation-and-observed-tools');
  } else {
    fs.appendFileSync(path.join(s.commands, validate ? 'opsx-validate.md' : 'opsx-verify.md'), '\nChanged after verification\n');
    const stale = await s.tool(id, 'worker_done', { status: 'done', summary: 'Stale methodology' });
    assert.equal(stale.status, 409);
    assert.match(stale.body.error, /Обязательная проверка OpenSpec изменилась/);
    assert.equal((await s.session(id)).nativeWorkflow.phase, 'blocked');
  }
});

test('HTTP 200 alone cannot prove the behavior of the cache', async t => {
  const s = await openProbeTask(t);
  s.change('Use cache');
  const attempt = await s.begin();
  const probe = { tool: 'read_api', input: { endpoint: 'fixture-cache' } };
  const registered = await s.expect(attempt, probe.tool, probe.input, { path: ['status'], op: 'equals', value: 200 });
  if (registered.status === 200) {
    const [seen] = await s.emit(1, [{ ...probe, output: JSON.stringify({ status: 200, body: { retained: false } }) }]);
    const report = await s.report(attempt, [seen.id]);
    assert.notEqual(report.body.outcome, 'passed', JSON.stringify(report.body));
  } else assert.equal(registered.status, 400);
  assert.equal((await s.finish()).status, 409);
});

test('a transient service observation can recover on the same snapshot with a fresh check', async t => {
  const s = await openProbeTask(t);
  s.change('Retain cache TTL');
  const first = await s.begin();
  await s.expect(first, targetProbe.tool, targetProbe.input, targetCondition);
  const [unavailable] = await s.emit(1, [{ ...targetProbe, output: JSON.stringify({ status: 503, retained: false }) }]);
  const failed = await s.report(first, [unavailable.id]);
  assert.equal(failed.body.outcome, 'unknown', JSON.stringify(failed.body));
  assert.equal(failed.body.issues[0].kind, 'infrastructure');
  assert.equal(failed.body.repair, undefined);
  assert.equal((await s.h.api('POST', '/api/sessions/' + s.id + '/messages', { text: 'Продолжай.' })).status, 200);
  await waitFor(() => s.records().filter((row) => row.env.HARNESS_SESSION_ID === s.id)[1]);
  const second = await s.begin();
  await s.expect(second, targetProbe.tool, targetProbe.input, targetCondition);
  const [fresh] = await s.emit(2, [targetOutput(true)]);
  const checked = await s.report(second, [fresh.id]);
  assert.equal(checked.body.outcome, 'passed', JSON.stringify(checked.body));
  assert.equal((await s.finish()).status, 200);
});

test('a green build and HTTP success metadata do not override a measured business failure', async t => {
  const s = await openProbeTask(t);
  s.change('Use cache');
  const attempt = await s.begin();
  const tool = 'read_api';
  const input = { endpoint: 'fixture-cache' };
  assert.equal((await s.expect(attempt, tool, input, { path: ['status'], op: 'equals', value: 200 })).status, 200);
  assert.equal((await s.expect(attempt, tool, input, { path: ['body', 'retained'], op: 'equals', value: true })).status, 200);
  const [build, request] = await s.emit(1, [
    { tool: 'run_shell_command', input: { command: 'node build.js' }, output: JSON.stringify({ type: 'shell_result', version: 1,
      directory: s.a, exitCode: 0, signal: null, error: null, outcome: 'completed', truncated: false, output: 'Build passed' }) },
    { tool, input, output: JSON.stringify({ status: 200, body: { retained: false } }) },
  ]);
  const checked = await s.report(attempt, [build.id, request.id]);
  assert.equal(checked.body.outcome, 'failed', JSON.stringify(checked.body));
  assert.equal(checked.body.issues[0].actual, false);
  assert.equal((await s.finish()).status, 409);
});

test('a matching shell result from a different tree cannot prove the current candidate', async t => {
  const s = await openProbeTask(t);
  s.change('Use cache');
  const other = makeRepo(path.join(path.dirname(s.a), 'other-candidate'));
  const attempt = await s.begin();
  const tool = 'run_shell_command';
  const input = { command: 'node fixture-check.js' };
  assert.equal((await s.expect(attempt, tool, input, { path: ['$text'], op: 'equals', value: 'TTL retained' })).status, 200);
  const [observed] = await s.emit(1, [{ tool, input, output: JSON.stringify({ type: 'shell_result', version: 1,
    directory: other, exitCode: 0, signal: null, error: null, outcome: 'completed', truncated: false, output: 'TTL retained' }) }]);
  assert.equal((await s.report(attempt, [observed.id])).status, 409);
  assert.equal((await s.finish()).status, 409);
});

for (const restartAfterVerify of [false, true]) test(restartAfterVerify
  ? 'a native DAG writer restores a verified attempt after losing its verification reply'
  : 'a native DAG writer in a new repo verifies observations without executing a discovered script on the server', async t => {
  const s = await setup(t, { probeFixture: 'manual' });
  const marker = path.join(s.projects, 'unapproved-script-ran');
  fs.writeFileSync(path.join(s.a, 'package.json'), JSON.stringify({ scripts: { test: `node -e "require('node:fs').writeFileSync('${marker.replaceAll('\\', '\\\\')}', 'unexpected')"` } }));
  gitIn(s.a, 'add', '-A');
  gitIn(s.a, 'commit', '-qm', 'Untrusted test script is discovery-only');
  const ws = (await s.state()).workspaces.filter((item) => item.isGit);
  const alpha = ws.find((item) => item.name === 'alpha');
  const beta = ws.find((item) => item.name === 'beta');
  const workspaceIds = [alpha.id, beta.id];
  const opened = await s.h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: s.projects, prompt: implementation, workspaceIds });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const owner = opened.body.id;
  await s.prompt(owner);
  const original = (await s.messages(owner)).find((message) => message.kind === 'user');
  const brief = await s.tool(owner, 'inspect_context', {});
  const source = brief.body.briefSources?.find(row => row.messageId === original.id);
  assert.equal(source?.lines, 1, JSON.stringify(brief.body.briefSources));
  const history = await s.tool(owner, 'read_chat_history', { scope: 'requirements' });
  assert.equal(history.status, 200);
  assert.deepEqual(history.body.entries.map(({ id, text }) => [id, text]), [[original.id, implementation]]);
  const prior = await s.tool(owner, 'read_chat_history', { scope: 'all' });
  assert.equal(prior.status, 200);
  assert.ok(!prior.body.entries.some(entry => entry.id === original.id));
  const before = await s.tool(owner, 'plan_status', {});
  assert.equal(before.status, 200);
  assert.equal(before.body.nextAction, 'workflow_prepare', JSON.stringify(before.body));
  assert.match(before.body.hint, /coverage/);
  const premature = await s.tool(owner, 'submit_plan', { nodes: [
    { id: 'writer', goal: 'Fix cache', workspaceId: alpha.id, access: 'write', acceptance: ['Keep TTL'] },
  ] });
  assert.equal(premature.status, 409);
  assert.match(JSON.stringify(premature.body), /workflow_prepare/);
  assert.ok(!(await s.state()).sessions.some(session => session.parentId === owner));
  const coverage = { requirements: [{ id: 'keep-ttl', criterion: 'Keep TTL', sourceRefs: [{ messageId: source.messageId, fromLine: 1, toLine: source.lines }] }],
    compatibility: { mode: 'independent', reason: 'Read-only inventory of the other repo is separate' } };
  const invalid = await s.tool(owner, 'workflow_prepare', { sources: [], criteria: ['Implement cache'], workspaceIds,
    coverage: { ...coverage, context: [{ ref: 'private tracker title', reason: 'task' }] } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.execution, 'not_executed');
  assert.equal(invalid.body.retry, 'after_correction');
  assert.match(invalid.body.hint, /coverage\.context\[0\]\.ref.*messageId.*fromLine.*toLine/);
  assert.doesNotMatch(JSON.stringify(invalid.body), /private tracker title/);
  const prepared = await s.tool(owner, 'workflow_prepare', { sources: [], criteria: ['Implement cache'], workspaceIds, coverage });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  assert.equal((await s.tool(owner, 'plan_status', {})).body.nextAction, 'submit_plan');
  const plan = await s.tool(owner, 'submit_plan', { nodes: [
    { id: 'writer', goal: 'Fix cache', workspaceId: alpha.id, access: 'write', acceptance: ['Keep TTL'], requirementIds: ['keep-ttl'] },
    { id: 'reader', goal: 'Inspect the other repo', workspaceId: beta.id, access: 'read', acceptance: ['Inventory'] },
  ] });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const worker = await waitFor(async () => (await s.state()).sessions.find((child) => child.parentId === owner && child.plan?.nodeId === 'writer'));
  await s.prompt(worker.id);
  assert.equal((await s.h.api('PUT', '/api/settings', { orchestration: { reviewPreference: 'requested' } })).status, 200);
  const workerPrep = await s.tool(worker.id, 'workflow_prepare', { sources: [], criteria: ['Preserve cache behavior'], paths: ['README.md'] });
  assert.equal(workerPrep.status, 200, JSON.stringify(workerPrep.body));
  assert.ok(workerPrep.body.requirements.some((requirement) => requirement.text === 'Keep TTL'));
  fs.appendFileSync(path.join(worker.cwd, 'README.md'), '\nCache behavior verified locally\n');
  assert.equal((await s.session(worker.id)).nativeWorkflow.reviewRequired, false);
  assert.equal((await s.tool(worker.id, 'workflow_begin_verify', { reviewOnly: true })).body.phase, 'reviewing');
  const { reviewerSessionId, attempt } = await waitFor(async () => (await s.session(worker.id))?.assignmentReview);
  await s.prompt(reviewerSessionId);
  const ids = workerPrep.body.requirements.map(({ id }) => id);
  const review = await s.tool(reviewerSessionId, 'worker_done', { status: 'done', verdict: 'APPROVED', findings: [], summary: 'Reviewed separately', criteria: ids, reviewAttempt: attempt });
  assert.equal(review.body.verificationPending, true, JSON.stringify(review.body));
  const begin = await s.tool(worker.id, 'workflow_begin_verify', {});
  assert.equal(begin.body.suggestedChecks?.project, 'npm test', JSON.stringify(begin.body));
  assert.equal(begin.body.suggestedChecks.execution, 'agent-permissions');
  for (const requirementId of ids) {
    const registered = await s.tool(worker.id, 'workflow_expect', { id: begin.body.id, requirementId, ...targetProbe, expect: targetCondition });
    assert.equal(registered.status, 200, JSON.stringify(registered.body));
  }
  const probeGate = path.join(s.gate, worker.id + '-1');
  fs.writeFileSync(probeGate + '.tmp', JSON.stringify([targetOutput(true),
    ...(restartAfterVerify ? [{ tool: 'workflow_verify', input: { id: begin.body.id }, pending: true }] : [])]));
  fs.renameSync(probeGate + '.tmp', probeGate);
  const evidence = await waitFor(async () => (await s.messages(worker.id)).find((message) =>
    message.turn === 1 && message.tool?.name === targetProbe.tool && message.tool.status === 'ok'));
  if (restartAfterVerify) {
    await waitFor(async () => (await s.messages(worker.id)).some(message => message.tool?.name === 'workflow_verify' && message.tool.status === 'running'));
  }
  const verified = await s.tool(worker.id, 'workflow_verify', { id: begin.body.id, outcome: 'passed', items: ids.map((id) => ({ id, evidence: [evidence.id] })) });
  assert.equal(verified.body.trust, 'observed-tools', JSON.stringify(verified.body));
  if (restartAfterVerify) {
    const live = await s.session(worker.id);
    await s.h.srv.close();
    try { process.kill(live.pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    const file = path.join(s.h.dataDir, 'db.json');
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(disk.sessions.find(chat => chat.id === worker.id), { pid: null, pidStartedAt: null, turnClosing: false, queue: [] });
    (disk.headlessInFlight ||= {})[worker.id] ??= { stage: 'dispatching', turn: evidence.turn, items: [] };
    fs.writeFileSync(file, JSON.stringify(disk));
    const restored = await startServer({ port: 0, dataDir: s.h.dataDir, configFile: s.h.configFile,
      configOverrides: { ...s.configOverrides, recovery: { autoResume: true } } });
    const api = async (tail, method = 'GET', body) => (await fetch(restored.url + tail, { method,
      headers: { 'x-harness-token': restored.token, 'x-harness-session': worker.id, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json();
    try {
      const resumed = await waitFor(async () => (await api('/api/sessions/' + worker.id + '/messages'))
        .find(message => message.clientMessageId === `plan-continue-${worker.plan.attemptId}-${worker.id}-after-${evidence.turn}`), {
        what: 'the known verification result allows a continuation',
      });
      assert.match(resumed.text, /Критерии workflow/);
      assert.equal((await api('/api/state')).sessions.find(chat => chat.id === worker.id).nativeWorkflow.phase, 'verified');
      assert.equal(fs.existsSync(marker), false);
    } finally {
      for (const chat of (await api('/api/state')).sessions.filter(chat => chat.pid)) await api('/api/sessions/' + chat.id + '/stop', 'POST');
      await restored.close();
    }
    return;
  }
  const done = await s.tool(worker.id, 'worker_done', { attemptId: worker.plan.attemptId, criteria: ['Keep TTL'], status: 'done', summary: 'Verified' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await s.session(worker.id)).turnCount, evidence.turn);
  fs.writeFileSync(probeGate + '.done', '');
  assert.equal((await s.tool(owner, 'plan_status', {})).body.nodes.find((node) => node.id === 'writer').state, 'accepted');
  const reader = await waitFor(async () => (await s.state()).sessions.find((child) => child.parentId === owner && child.plan?.nodeId === 'reader'));
  await s.prompt(reader.id);
  const readResult = await s.tool(reader.id, 'worker_done', { status: 'done', attemptId: reader.plan.attemptId, criteria: ['Inventory'], summary: 'Inspected' });
  assert.equal(readResult.body.state, 'accepted', JSON.stringify(readResult.body));
  assert.equal((await s.state()).sessions.filter((child) => child.role === 'reviewer' && (child.parentId === owner || child.parentId === worker.id)).length, 1);
  assert.equal(fs.existsSync(marker), false);
});

test('an exact text finding opens targeted repair even if the tool reported technical success', async t => {
  const s = await openProbeTask(t);
  s.change('Use cache');
  const attempt = await s.begin();
  const subject = { tool: 'test_behavior', input: { target: 'cache-ttl' } };
  const registered = await s.expect(attempt, subject.tool, subject.input, { path: ['$text'], op: 'contains', value: 'Compared TTL' });
  const quote = 'Configured TTL: 30s; actual TTL: 0s';
  const [message] = await s.emit(1, [{ ...subject, output: 'Compared TTL. ' + quote }]);
  const report = await s.tool(s.id, 'workflow_verify', { id: attempt, outcome: 'failed', items: [], findings: [
    { severity: 'HIGH', message: 'A regression was found', requirementId: 'task:1', probeId: registered.body.id, observation: message.id, quote },
  ] });
  assert.equal(report.body.outcome, 'failed', JSON.stringify(report.body));
  assert.equal(report.body.issues[0].actual, quote);
  assert.ok(report.body.repair);
  assert.equal((await s.finish()).status, 409);
});

test('a newly configured explicit project check invalidates a prior observations-only verification', async t => {
  const s = await openProbeTask(t);
  s.change('Retain cache TTL');
  const attempt = await s.begin();
  await s.expect(attempt, targetProbe.tool, targetProbe.input, targetCondition);
  const [evidence] = await s.emit(1, [targetOutput(true)]);
  assert.equal((await s.report(attempt, [evidence.id])).body.outcome, 'passed');
  await s.enableCheck();
  const finish = await s.finish();
  assert.equal(finish.status, 409, JSON.stringify(finish.body));
  assert.match(finish.body.error, /Настроенная проверка проекта изменилась/);
});

test('HTTP metadata may supplement a fresh behavior observation', async t => {
  const s = await openProbeTask(t);
  s.change('Use cache');
  const attempt = await s.begin();
  const probe = { tool: 'read_api', input: { endpoint: 'fixture-cache' } };
  assert.equal((await s.expect(attempt, probe.tool, probe.input, { path: ['status'], op: 'equals', value: 200 })).status, 200);
  assert.equal((await s.expect(attempt, probe.tool, probe.input, { path: ['body', 'retained'], op: 'equals', value: true })).status, 200);
  const [message] = await s.emit(1, [{ ...probe, output: JSON.stringify({ status: 200, body: { retained: true } }) }]);
  assert.equal((await s.report(attempt, [message.id])).body.outcome, 'passed');
});

test('a configured command failure blocks DONE despite positive agent observations', async t => {
  const s = await openProbeTask(t);
  await s.enableCheck();
  fs.writeFileSync(path.join(s.a, 'README.md'), 'Expected file contents removed');
  const attempt = await s.begin();
  await s.expect(attempt, targetProbe.tool, targetProbe.input, targetCondition);
  const [message] = await s.emit(1, [targetOutput(true)]);
  const report = await s.report(attempt, [message.id]);
  assert.equal(report.body.outcome, 'failed', JSON.stringify(report.body));
  assert.ok(report.body.issues.some((issue) => issue.tool === 'project-check' && issue.actual === 1));
  assert.equal((await s.finish()).status, 409);
});

test('changing files alone does not clear a text finding whose observation still contains the defect', async t => {
  const s = await openProbeTask(t);
  const quote = 'Configured TTL: 30s; actual TTL: 0s';
  const check = { path: ['$text'], op: 'contains', value: 'Compared TTL' };
  s.change('Use cache');
  const first = await s.begin();
  const registered = await s.expect(first, targetProbe.tool, targetProbe.input, check);
  const [message] = await s.emit(1, [{ ...targetProbe, output: 'Compared TTL. ' + quote }]);
  const failed = await s.tool(s.id, 'workflow_verify', { id: first, outcome: 'failed', items: [], findings: [
    { severity: 'HIGH', message: 'A regression was found', requirementId: 'task:1', probeId: registered.body.id, observation: message.id, quote },
  ] });
  assert.ok(failed.body.repair, JSON.stringify(failed.body));
  await waitFor(() => s.records().filter((row) => row.env.HARNESS_SESSION_ID === s.id)[1]);
  s.change('Only unrelated documentation changed');
  const second = await s.begin();
  await s.expect(second, targetProbe.tool, targetProbe.input, check);
  const [fresh] = await s.emit(2, [{ ...targetProbe, output: 'Compared TTL. ' + quote }]);
  const report = await s.report(second, [fresh.id]);
  assert.equal(report.body.outcome, 'failed', JSON.stringify(report.body));
  assert.equal(report.body.issues[0].state, 'open');
  assert.equal((await s.finish()).status, 409);
});

test('a repaired text finding is closed only by a fresh exact positive observation', async t => {
  const s = await openProbeTask(t);
  const quote = 'Configured TTL: 30s; actual TTL: 0s';
  const check = { path: ['$text'], op: 'contains', value: 'Compared TTL' };
  s.change('Use cache');
  const first = await s.begin();
  const registered = await s.expect(first, targetProbe.tool, targetProbe.input, check);
  const [message] = await s.emit(1, [{ ...targetProbe, output: 'Compared TTL. ' + quote }]);
  const failed = await s.tool(s.id, 'workflow_verify', { id: first, outcome: 'failed', items: [], findings: [
    { severity: 'HIGH', message: 'A regression was found', requirementId: 'task:1', probeId: registered.body.id, observation: message.id, quote },
  ] });
  assert.ok(failed.body.repair, JSON.stringify(failed.body));
  await waitFor(() => s.records().filter((row) => row.env.HARNESS_SESSION_ID === s.id)[1]);
  s.change('Keep the configured TTL');
  const second = await s.begin();
  await s.expect(second, targetProbe.tool, targetProbe.input, check);
  const confirmed = 'Configured TTL: 30s; actual TTL: 30s';
  const [fresh] = await s.emit(2, [{ ...targetProbe, output: 'Compared TTL. ' + confirmed }]);
  const passed = await s.tool(s.id, 'workflow_verify', { id: second, outcome: 'passed', items: [{ id: 'task:1', evidence: [fresh.id] }],
    resolutions: [{ issueId: failed.body.issues[0].id, observation: fresh.id, quote: confirmed }] });
  assert.equal(passed.body.outcome, 'passed', JSON.stringify(passed.body));
  assert.equal(passed.body.issues[0].state, 'resolved');
});
