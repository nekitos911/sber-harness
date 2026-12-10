import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const link = 'https://tracker.example.invalid/swtr/units/all/unit/DEMO-41';
const implementation = 'Исправь чтение кеша по описанию, сохрани TTL.';
const secret = 'FULL_TASK_POISON_SHOULD_NOT_APPEAR';
async function setup(t, { transport = 'headless', installed = false, poison = false } = {}) {
  const temp = tmpDir();
  const projects = path.join(temp, 'projects');
  fs.mkdirSync(projects);
  const a = makeRepo(path.join(projects, 'alpha'));
  makeRepo(path.join(projects, 'beta'));
  const commands = path.join(temp, 'commands');
  fs.mkdirSync(commands);
  const shim = path.join(temp, 'giga.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  if (poison) fs.writeFileSync(path.join(commands, 'full-task.md'), secret + '\n{{args}}');
  const log = path.join(temp, 'argv.ndjson');
  const providerState = path.join(temp, 'provider');
  const witness = path.join(temp, 'witness.ndjson');
  const verify = path.join(temp, 'verify.mjs');
  fs.writeFileSync(verify, 'import fs from "node:fs"; import {execFileSync} from "node:child_process"; const [log,change] = process.argv.slice(2); fs.appendFileSync(log, JSON.stringify({change,cwd:process.cwd(),head:execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim(),pid:process.pid})+"\\n");');
  const command = `node "${verify}" "${witness}" chosen`;
  const fixture = path.join(temp, 'fixture.mjs');
  fs.writeFileSync(fixture, `
    import fs from 'node:fs'; import {execFileSync} from 'node:child_process';
    const prompt = process.argv[process.argv.indexOf('-p')+1];
    if (prompt?.includes('Local review fixture')) {
      fs.appendFileSync(process.env.MOCK_AGENT_ARGV_FILE, JSON.stringify({argv:process.argv.slice(2),env:{HARNESS_SESSION_ID:process.env.HARNESS_SESSION_ID}})+'\\n');
      process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'fixture-reviewer',model:'fixture-review-model'})+'\\n');
      await new Promise(resolve=>setTimeout(resolve,3000));
    }
    else if (!prompt?.includes('Проверка только чтением.')) await import(${JSON.stringify(new URL('../scripts/mock-agent.js', import.meta.url).href)});
    else {
      const row = value => process.stdout.write(JSON.stringify(value) + '\\n');
      fs.appendFileSync(process.env.MOCK_AGENT_ARGV_FILE, JSON.stringify({argv:process.argv.slice(2),env:{HARNESS_SESSION_ID:process.env.HARNESS_SESSION_ID}})+'\\n');
      row({type:'system',subtype:'init',session_id:'fixture-verifier',model:'fixture-model'});
      execFileSync(process.execPath,[${JSON.stringify(verify)},${JSON.stringify(witness)},'chosen'],{cwd:process.cwd()});
      row({type:'tool_use',tool_name:'run_shell_command',tool_id:'fixture-verify',parameters:{command:${JSON.stringify(command)}}});
      row({type:'tool_result',tool_id:'fixture-verify',status:'success',output:'Synthetic verify passed for chosen'});
      await new Promise(resolve=>setTimeout(resolve,3000));
      row({type:'result',status:'success'});
    }
  `);
  if (installed) fs.writeFileSync(path.join(commands, 'opsx-verify.md'), '# Actual verifier for selected change\n' + command);
  fs.mkdirSync(path.join(a, 'openspec', 'changes', 'chosen'), { recursive: true });
  fs.writeFileSync(path.join(a, 'openspec', 'changes', 'chosen', 'tasks.md'), '- [ ] Keep TTL\n- [ ] Handle misses\n');
  fs.writeFileSync(path.join(a, 'sa.md'), '- Cache misses fall back to source\n');
  gitIn(a, 'add', '-A'); gitIn(a, 'commit', '-qm', 'Synthetic source artifacts');
  const configOverrides = {
    workspaces: { root: projects, repos: ['alpha', 'beta'] }, defaultAgent: 'fixture',
    integrations: { tasks: { enabled: false, urlTemplate: 'https://tracker.example.invalid/swtr/units/all/unit/{key}' } },
    orchestration: { review: { promptTemplate: 'Local review fixture\n#hang 15000' } },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: transport === 'acp' ? path.resolve('scripts/mock-acp-agent.js') : fixture,
      transport, commandsDir: commands, approvalMode: 'default', approvalModes: ['default'], modelsDiscovery: null,
      taskPromptTemplate: '/full-task {taskUrl}{notes}', freePromptTemplate: '/full-task-harness {text}{notes}',
      reworkPromptTemplate: '/full-task {taskUrl} Extra: {notes}',
      env: { MOCK_AGENT_ARGV_FILE: log, MOCK_AGENT_STATE_DIR: providerState } } },
  };
  const h = await startTestServer(configOverrides);
  t.after(async () => { await h.close(); rmrf(temp); });
  const state = () => h.api('GET', '/api/state').then((r) => r.body);
  const session = async (id) => (await state()).sessions.find((s) => s.id === id);
  const open = (prompt, cwd = a) => h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, ...(prompt ? { prompt } : {}) });
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const messages = (id) => h.api('GET', `/api/sessions/${id}/messages`).then(r => r.body);
  const records = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const prompt = (id) => waitFor(async () => {
    if (transport === 'acp') {
      const external = (await session(id))?.externalSessionId;
      const file = external && path.join(providerState, 'acp-' + external.replace(/[^\w-]/g, '_') + '.json');
      return file && fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).history[0];
    }
    const row = records().find((r) => r.env.HARNESS_SESSION_ID === id);
    return row && row.argv[row.argv.indexOf('-p') + 1];
  }, { what: 'actual provider dispatch' });
  return { h, a, projects, open, tool, prompt, records, state, session, messages, witness, configOverrides };
}

for (const transport of ['headless', 'acp']) test(`native description over ${transport} needs no legacy command, no DAG and no DONE before verification`, async t => {
  const s = await setup(t, { transport, poison: true });
  const opened = await s.open(implementation);
  assert.equal(opened.status, 200);
  const { id } = opened.body;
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
  assert.equal((await s.tool(id, 'workflow_verify', { id: verify.body.id, outcome: 'passed', items: [{ id: 'task:1', note: 'Read TTL code' }] })).status, 200);
  fs.appendFileSync(path.join(s.a, 'README.md'), 'Drift\n');
  assert.equal((await done()).status, 409);
  assert.equal((await s.session(id)).nativeWorkflow.profile, 'FAST');
  assert.equal((await s.state()).sessions.filter((child) => child.parentId === id).length, 0);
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
  assert.equal((await s.tool(id, 'workflow_verify', { id: verify.body.id, outcome: 'passed', items: [] })).status, 403);
  const evidence = await waitFor(async () => (await s.messages(reader)).find((m) => m.tool?.name === 'run_shell_command' && m.tool.status === 'ok'));
  assert.ok(fs.existsSync(s.witness));
  assert.equal(JSON.parse(fs.readFileSync(s.witness, 'utf8').trim()).change, 'chosen');
  const report = { id: verify.body.id, outcome: 'passed', findings: [], items: ids.map((item) => ({ id: item, evidence: [evidence.id] })) };
  assert.equal((await s.tool(reader, 'workflow_verify_report', { ...report, items: report.items.slice(1) })).status, 409);
  const verified = await s.tool(reader, 'workflow_verify_report', report);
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

for (const transport of ['headless', 'acp']) test('restart keeps accepted evidence without launching ' + transport + ' again', async t => {
  const s = await setup(t, { transport });
  const owner = (await s.open('Переименуй подпись настройки.')).body.id;
  await s.prompt(owner);
  const prepared = await s.tool(owner, 'workflow_prepare', { sources: [], criteria: ['Label changed'], paths: ['README.md'], obvious: true, estimatedLines: 1 });
  assert.equal(prepared.body.profile, 'FAST');
  fs.appendFileSync(path.join(s.a, 'README.md'), '\nNew label\n');
  const verify = await s.tool(owner, 'workflow_begin_verify', {});
  assert.equal((await s.tool(owner, 'workflow_verify', { id: verify.body.id, outcome: 'passed', items: [{ id: 'task:1', note: 'Read the new label' }] })).status, 200);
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
    assert.equal(s.records().filter((row) => row.env.HARNESS_SESSION_ID === owner).length, 1);

    const nextRequirement = 'Как статус? Добавь новую подпись.';
    const nextInputs = await Promise.all([send('Статус?', 'status-three'), send(nextRequirement, 'requirement')]);
    assert.ok(nextInputs.every((response) => response.ok));
    await waitFor(async () => s.records().filter((row) => row.env.HARNESS_SESSION_ID === owner).length === 2);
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
  assert.equal(first, second);
  assert.doesNotMatch(first, /FULL_TASK_POISON/);
});

test('missing mandatory OpenSpec verify is blocked after review without launching a verifier', async t => {
  const s = await setup(t);
  const id = (await s.open('Реализуй по SDD openspec/changes/chosen/tasks.md.')).body.id;
  await s.prompt(id);
  const prepared = await s.tool(id, 'workflow_prepare', { sources: [{ kind: 'sdd', path: 'openspec/changes/chosen/tasks.md' }], criteria: ['TTL kept'] });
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

test('linked Markdown SDD waits for an exact OpenSpec change instead of accepting a checklist', async t => {
  const s = await setup(t, { installed: true });
  const id = (await s.open('Реализуй по SDD sa.md.')).body.id;
  await s.prompt(id);
  const fields = { sources: [{ kind: 'sdd', path: 'sa.md' }], criteria: ['Keep TTL'] };
  const unknown = await s.tool(id, 'workflow_prepare', fields);
  assert.equal(unknown.body.needsChange, true);
  assert.equal((await s.session(id)).nativeWorkflow.phase, 'blocked');
  assert.equal((await s.tool(id, 'worker_done', { status: 'done', summary: 'Checklist only' })).status, 409);
  assert.equal((await s.tool(id, 'workflow_prepare', { ...fields, change: 'missing' })).status, 409);
  assert.equal((await s.tool(id, 'workflow_prepare', { ...fields, change: 'chosen' })).status, 200);
  assert.equal((await s.session(id)).nativeWorkflow.phase, 'implementing');
});

test('native clarification carries exact prior evidence but requires verification of a new tree', async t => {
  const s = await setup(t);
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
  const items = ['task:1', 'task:2'].map((id) => ({ id, note: 'Read the implementation' }));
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
