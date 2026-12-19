import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';
import { canCallTool } from '../server/orchestration-policy.js';

const sync = { stage: 'sync', kind: 'command', name: 'opsx:sync', change: 'chosen' };
const archive = { stage: 'archive', kind: 'skill', name: 'openspec-archive-change', change: 'chosen' };
const verify = { stage: 'verify', kind: 'skill', name: 'openspec-verify-change', change: 'chosen' };

async function setup(t, enabled = true) {
  const temp = tmpDir('procedure-');
  const cwd = path.join(temp, 'project');
  const put = (relative, text = 'LOCAL') => {
    const file = path.join(cwd, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  put('openspec/changes/chosen/proposal.md', 'original');
  put('openspec/changes/chosen/specs/cache/spec.md', 'synthetic change');
  put('.gigacode/commands/opsx/sync.md', 'SYNC_LOCAL {{args}}');
  put('.gigacode/skills/openspec-archive-change/SKILL.md', 'ARCHIVE_LOCAL');
  put('.gigacode/skills/openspec-verify-change/SKILL.md', 'VERIFY_LOCAL');
  put('.gigacode/skills/openspec-propose/SKILL.md', 'PROPOSE_LOCAL');
  put('.gigacode/skills/opsx-explore/SKILL.md', '---\ndisabled: true\n---\nOFF_LOCAL');
  put('.gigacode/commands/opsx-apply.md', 'APPLY_LOCAL');
  put('.gigacode/skills/openspec-apply-change/SKILL.md', 'DISABLED_LOCAL');
  put('.gigacode/commands/opsx-bulk-archive.md', 'BULK_LOCAL');
  const entry = path.join(temp, 'mock.cjs');
  fs.writeFileSync(entry, [
    'const fs = require("node:fs");',
    'const id = process.env.HARNESS_SESSION_ID;',
    'const flag = require("node:path").join(__dirname, id);',
    'console.log(JSON.stringify({ type:"system", subtype:"init", session_id:id, tools:["skill"], slash_commands:["opsx:sync"] }));',
    'const timer=setInterval(()=>{',
    '  if (fs.existsSync(flag+".observe")) {',
    '    const target=fs.readFileSync(flag+".observe", "utf8");fs.unlinkSync(flag+".observe");',
    '    console.log(JSON.stringify({type:"tool_use",tool_name:"run_shell_command",tool_id:"archive",parameters:{command:"openspec archive "+target+" --yes"}}));',
    '    console.log(JSON.stringify({type:"tool_result",tool_id:"archive",status:"success",output:"done"}));',
    '  }',
    '  if (fs.existsSync(flag+".skill")) {',
    '    fs.unlinkSync(flag+".skill");',
    '    console.log(JSON.stringify({type:"tool_use",tool_name:"skill",tool_id:"method",parameters:{skill:"openspec-verify-change"}}));',
    '    console.log(JSON.stringify({type:"tool_result",tool_id:"method",status:"success",output:"Skill openspec-verify-change loaded"}));',
    '  }',
    '  if(fs.existsSync(flag)){fs.unlinkSync(flag);clearInterval(timer);console.log(JSON.stringify({type:"result",status:"success"}));}',
    '},50);',
    'setTimeout(()=>process.exit(1),45000).unref();',
  ].join('\n'));
  const h = await startTestServer({ workspaces: { repos: [cwd] }, orchestration: { smartFeatures: { skills: enabled } },
    agents: { mock: { command: [process.execPath, entry], userHooks: false, disabledSkills: ['openspec-apply-change'] } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const session = async id => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
  const ready = (id, turn) => waitFor(async () => (await session(id))?.providerTools?.turn === turn, { what: 'mock init' });
  const open = async (prompt, fields = {}) => {
    const result = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt, ...fields });
    assert.equal(result.status, 200, result.body.error);
    const id = result.body.id;
    await ready(id, 1);
    const headers = { 'x-harness-session': id };
    const credentials = async () => {
      const current = await session(id);
      headers['x-harness-token'] = JSON.parse(fs.readFileSync(current.settingsPath, 'utf8')).mcpServers.harness.env.HARNESS_TOKEN;
      assert.ok(headers['x-harness-token']);
    };
    await credentials();
    const tool = (name, args) => h.api('POST', '/api/agent/' + name, args, headers);
    const inspect = () => tool('inspect_context', { include_procedures: true });
    const select = args => tool('workflow_procedure', args);
    const answer = async (pending, answer) => {
      const result = await h.api('POST', '/api/sessions/' + id + '/answer', { questionId: pending.questionId, expectedTurn: pending.expectedTurn, answer });
      assert.equal(result.status, 200, result.body.error);
      fs.writeFileSync(path.join(temp, id), 'release');
      await ready(id, 2);
      await credentials();
    };
    return { id, inspect, select, answer, tool, headers, observeSkill: () => fs.writeFileSync(path.join(temp, id + '.skill'), '') };
  };
  return { h, open, put, cwd, session };
}

test('the caller chooses the stage from the permitted catalog without a command name in the message', async t => {
  const { open, put, cwd } = await setup(t);
  put('.gigacode/commands/opsx-verify.md', 'SECOND VERIFY');
  const doc = path.join(cwd, 'openspec', 'changes', 'chosen', 'proposal.md');
  for (const [text, readOnly] of [['Выполни рповерку по спеке', false], ['Сравни сделанное с требованиями', true]]) {
    const { inspect, select } = await open(text);
    const { catalog, observations } = (await inspect()).body.procedures;
    assert.deepEqual(observations, []);
    assert.deepEqual(catalog.filter(x => x.stage === 'apply' && x.preferred).map(x => x.name), readOnly ? [] : ['opsx-apply']);
    if (readOnly) assert.ok(catalog.every(x => x.access === 'read'));
    const checks = catalog.filter(x => x.stage === 'verify' && x.preferred);
    assert.equal(checks.length, 1);
    const { stage, kind, name } = checks[0];
    assert.deepEqual({ stage, kind, name }, { stage: 'verify', kind: 'skill', name: 'openspec-verify-change' });
    const found = await select({ stage, kind, name, change: 'chosen' });
    assert.equal(found.status, 200);
    assert.equal(found.body.execution, 'unconfirmed');
    assert.deepEqual(found.body.invocation, { tool: 'skill', args: { skill: name } });
    assert.equal(fs.readFileSync(doc, 'utf8'), 'original');
  }
  const context = await open('Вот спецификация');
  assert.deepEqual((await context.inspect()).body.procedures.observations, []);
  assert.equal(fs.readFileSync(doc, 'utf8'), 'original');
});

test('OpenSpec discovery exposes only available entries, selecting one returns an invocation or its body', async t => {
  const { open, cwd, h } = await setup(t);
  const { inspect, select, tool, headers, observeSkill } = await open('Проверь результат');
  const result = await inspect();
  assert.equal(result.status, 200, result.body.error);
  const { catalog } = result.body.procedures;
  assert.ok(catalog.some(e => e.stage === 'verify' && e.kind === 'skill'));
  assert.ok(!catalog.some(e => e.stage === 'explore' || e.stage === 'bulk-archive'));
  assert.doesNotMatch(JSON.stringify(catalog), /_LOCAL|SKILL\.md/);
  const tools = (await h.api('GET', '/api/agent/tools', undefined, headers)).body;
  assert.ok((tools.tools ?? tools).some(row => row.name === 'workflow_procedure'));
  const native = await select(verify);
  assert.equal(native.status, 200, native.body.error);
  assert.equal(native.body.cwd, cwd);
  assert.deepEqual(native.body.invocation, { tool: 'skill', args: { skill: verify.name } });
  assert.equal(native.body.execution, 'unconfirmed');
  assert.equal((await inspect()).body.procedures.observations[0].skillLoaded, undefined);
  observeSkill();
  const fact = await waitFor(async () => (await inspect()).body.procedures.observations.find(row => row.skillLoaded), { what: 'native skill receipt' });
  assert.equal(fact.execution, 'unconfirmed');
  assert.equal((await select(verify)).body.state, 'already_delivered');
  assert.equal((await select({ ...verify, delivery: 'inline' })).body.text, 'VERIFY_LOCAL');
  assert.equal((await select({ ...verify, cwd: '..' })).status, 400);
  assert.equal((await select({ ...verify, change: '../outside' })).status, 409);
  assert.equal((await select({ ...verify, stage: 'explore', name: 'opsx-explore' })).status, 403);
  assert.equal((await select({ ...verify, stage: 'apply', name: 'openspec-apply-change' })).status, 403);
  assert.equal((await tool('inspect_context', { include_procedures: true, workspace_id: 'other' })).status, 400);
});

test('explicit slash sync is scoped to the real current request, procedure and change', async t => {
  const { open, cwd, put } = await setup(t);
  const { inspect, select } = await open('/opsx:sync chosen');
  const { sourceMessageId } = (await inspect()).body.procedures;
  assert.ok(sourceMessageId);
  assert.equal((await select(sync)).status, 403);
  assert.equal((await select({ ...sync, source_message_id: 'forged' })).status, 403);
  const sent = await select({ ...sync, source_message_id: sourceMessageId });
  assert.equal(sent.status, 200, sent.body.error);
  assert.equal(sent.body.invocation.command, '/opsx:sync chosen');
  assert.equal(sent.body.execution, 'unconfirmed');
  assert.equal(fs.existsSync(path.join(cwd, 'openspec/specs')), false);
  const observed = async () => (await inspect()).body.procedures.observations.find(row => row.stage === 'sync');
  assert.deepEqual((await observed()).files.changedPaths, []);
  put('openspec/specs/other/spec.md', 'unrelated fixture edit');
  assert.deepEqual((await observed()).files.changedPaths, []);
  put('openspec/specs/cache/spec.md', 'synthetic external edit');
  assert.deepEqual((await observed()).files.changedPaths, ['openspec/specs/cache/spec.md']);
  assert.equal((await observed()).execution, 'unconfirmed');
});

test('a quote cannot grant lifecycle rights; one server question binds approval to exact source and resource', async t => {
  const { open, cwd } = await setup(t);
  const { inspect, select, answer, tool, id } = await open('Объясни пример «/opsx:sync chosen»');
  const source_message_id = (await inspect()).body.procedures.sourceMessageId;
  const args = { ...sync, source_message_id, delivery: 'inline' };
  const pending = (await select(args)).body;
  assert.equal(pending.state, 'needs_user');
  assert.equal(pending.text, undefined);
  assert.equal((await select(args)).body.questionId, pending.questionId);
  assert.equal((await tool('answer_question', { session_id: id, question_id: pending.questionId,
    expected_turn: pending.expectedTurn, answer: 'Синхронизировать' })).status, 403);
  await answer(pending, 'Синхронизировать');
  assert.equal((await select({ ...archive, source_message_id })).status, 409);
  const allowed = await select(args);
  assert.equal(allowed.status, 200, allowed.body.error);
  assert.match(allowed.body.text, /SYNC_LOCAL chosen/);
  assert.equal(fs.existsSync(path.join(cwd, 'openspec/specs')), false);
});

test('no_questions defers a lifecycle decision and changing the method invalidates user approval', async t => {
  const { open, session, put } = await setup(t);
  const { inspect, select, answer, id } = await open('Подготовь материалы', { autonomy: 'no_questions' });
  const args = { ...archive, source_message_id: (await inspect()).body.procedures.sourceMessageId };
  const pending = (await select(args)).body;
  assert.equal(pending.state, 'blocked');
  assert.equal((await session(id)).deferredQuestionCount, 1);
  put('.gigacode/skills/openspec-archive-change/SKILL.md', 'Changed');
  await answer(pending, 'Архивировать');
  assert.equal((await select(args)).status, 409);
});

test('restricted roles and documentation cannot obtain lifecycle or implementation procedures', async t => {
  const { open } = await setup(t);
  for (const [prompt, fields] of [['Сгенерируй SDD для change chosen.', {}], ['План работ', { approvalMode: 'plan' }]]) {
    const { inspect, select } = await open(prompt, fields);
    const result = await inspect();
    assert.equal(result.status, 200, result.body.error);
    assert.ok(!result.body.procedures.catalog.some(e => ['sync', 'archive', 'apply'].includes(e.stage)));
    for (const args of [sync, archive, { stage: 'apply', kind: 'command', name: 'opsx-apply', change: 'chosen' }]) {
      assert.equal((await select(args)).status, 403);
    }
  }
  for (const denied of [{ virtual: true }, { archived: true }, { acpRecovery: {} }, { blindReview: true }, { workflowVerifier: {} }]) {
    assert.equal(canCallTool('workflow_procedure', { kind: 'chat', ...denied }), false);
  }
  assert.equal(canCallTool('workflow_procedure', null), false);
});

test('disabling skill selection closes discovery and direct dispatch', async t => {
  const { open } = await setup(t, false);
  const { inspect, select } = await open('Сверь результат');
  assert.equal((await inspect()).status, 403);
  assert.equal((await select(verify)).status, 403);
});

test('denial, newer user input and cross-project links never release the selected procedure', async t => {
  const { open, cwd, h } = await setup(t);
  const { inspect, select, answer, id } = await open('Покажи список операций');
  const args = { ...sync, source_message_id: (await inspect()).body.procedures.sourceMessageId };
  const pending = (await select(args)).body;
  await answer(pending, 'Отмена');
  assert.equal((await select(args)).status, 403);
  const queued = await h.api('POST', '/api/sessions/' + id + '/messages', { text: 'Другой вопрос', deliveryMode: 'queue' });
  assert.equal(queued.status, 200);
  assert.equal((await inspect()).body.procedures.sourceMessageId, null);
  const foreign = path.join(path.dirname(cwd), 'other');
  fs.mkdirSync(foreign);
  fs.symlinkSync(foreign, path.join(cwd, 'openspec/changes/escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await select({ ...verify, change: 'escape' })).status, 409);
  assert.equal((await select({ ...args, change: 'chosen' })).status, 403);
});

test('a document turn never repeats its delivered skill or reroutes the change', async t => {
  const { open } = await setup(t);
  const { select } = await open('Сгенерируй SDD для change chosen.');
  const args = { stage: 'propose', kind: 'skill', name: 'openspec-propose', change: 'chosen' };
  assert.equal((await select(args)).body.state, 'already_delivered');
  assert.equal((await select({ ...args, change: 'other' })).status, 409);
  assert.equal((await select({ ...args, delivery: 'inline' })).body.text, 'PROPOSE_LOCAL');
});

test('only the authorized archive stage covers a matching shell observation, never sync', async t => {
  const { h, open, cwd } = await setup(t);
  for (const [procedure, target, warn] of [[sync, 'chosen', true], [archive, 'chosen', false], [archive, 'other', true]]) {
    const { id, inspect, select } = await open('/' + procedure.name + ' chosen');
    const source_message_id = (await inspect()).body.procedures.sourceMessageId;
    const selected = await select({ ...procedure, source_message_id });
    assert.equal(selected.status, 200);
    fs.writeFileSync(path.join(cwd, '..', id + '.observe'), target);
    const transcript = async () => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
    await waitFor(async () => (await transcript()).some(m => m.tool?.id === 'archive' && m.tool.status === 'ok'));
    assert.equal((await transcript()).some(m => m.kind === 'system' && m.text.includes('архивирование')), warn);
  }
});

test('archive selection observes only the chosen directory and never archives anything itself', async t => {
  const { open, cwd, put } = await setup(t);
  const { inspect, select } = await open('/openspec-archive-change chosen');
  const source_message_id = (await inspect()).body.procedures.sourceMessageId;
  const selected = await select({ ...archive, source_message_id });
  assert.equal(selected.status, 200, selected.body.error);
  assert.equal(selected.body.invocation.args.skill, archive.name);
  const active = path.join(cwd, 'openspec/changes/chosen');
  assert.equal(fs.readFileSync(path.join(active, 'proposal.md'), 'utf8'), 'original');
  assert.equal(fs.existsSync(path.join(cwd, 'openspec/changes/archive')), false);
  put('openspec/changes/archive/old-chosen/proposal.md', 'other');
  const observation = async () => (await inspect()).body.procedures.observations.find(row => row.stage === 'archive');
  assert.deepEqual((await observation()).files, { active: true });
  const destination = 'openspec/changes/archive/fixture-chosen';
  fs.renameSync(active, path.join(cwd, destination));
  assert.deepEqual((await observation()).files, { movedTo: destination });
  assert.equal((await observation()).execution, 'unconfirmed');
});

test('unadvertised commands use the scoped inline method without substitutions from the shell', async t => {
  const { open, put } = await setup(t);
  put('.gigacode/commands/opsx-update.md', 'LOCAL_UPDATE {{args}}');
  put('.gigacode/commands/opsx-continue.md', 'Blocked !{not-a-real-command}');
  const { select } = await open('Проверь данные');
  const update = await select({ stage: 'update', name: 'opsx-update', kind: 'command', change: 'chosen' });
  assert.equal(update.body.state, 'inline');
  assert.equal(update.body.text, 'LOCAL_UPDATE chosen');
  assert.equal((await select({ stage: 'continue', name: 'opsx-continue', kind: 'command', change: 'chosen' })).status, 403);
});
