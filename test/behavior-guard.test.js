import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { behaviorRevision, checkCommands, observeBehavior, rememberChecks, reserveAdvice, confirmAdvice, verifyBuildAdvice, resetBehavior, unfinishedChecks } from '../server/behavior-guard.js';
import { makeRepo, tmpDir, rmrf, startTestServer, waitFor } from './helpers.js';

const build = (id, command = 'npm run build', output = 'Compiler error E101') =>
  ({ id, name: 'shell', input: { command }, exitCode: 1, output });
const invalid = (id, arg) => ({ id, name: 'read_file', input: { path: arg }, status: 'error', output: 'Invalid argument: path' });
const edit = { id: 'edit', name: 'write_file', status: 'ok', output: 'changed' };

test('выбранные проверки, повторы Maven и исправление ошибки относятся к одному ходу', async () => {
  assert.deepEqual(checkCommands({}, {}), []);
  const cwd = process.cwd();
  const s = { turnCount: 1 };
  rememberChecks(s, [{ command: ['project-runner', 'contract'] }]);
  rememberChecks(s, [{ command: ['other-runner', 'unit'] }]);
  const planned = checkCommands(s, {});
  const failed = build('x', 'project-runner contract');
  const gap = unfinishedChecks([failed], cwd, planned);
  assert.equal(gap.length, 1);
  assert.deepEqual(unfinishedChecks([{ ...failed, status: 'ok', exitCode: 0, timedOut: true }], cwd, planned), gap);
  assert.deepEqual(unfinishedChecks([{ ...failed, status: 'ok', exitCode: 0 }], cwd, planned, gap), []);
  assert.deepEqual(unfinishedChecks([{ ...failed, status: 'ok', exitCode: 0, observation: { outcome: 'timeout' } }], cwd, planned), gap);
  s.turnCount++;
  assert.deepEqual(checkCommands(s, {}), []);
  const state = {};
  const run = id => observeBehavior(state, build(id, 'mvn.cmd -Dtest=FooTest -DfailIfNoTests=false test'), 1,
    { cwd, snapshot: () => ({ fingerprint: 'unchanged' }) });
  assert.equal(await run('a'), undefined);
  assert.equal(await run('b'), undefined);
  assert.ok(await run('c'));
  assert.equal(await run('d'), undefined);
});

test('ложный успех после теста получает одну попытку продолжения, повторная ошибка не запускает цикл', async t => {
  const cwd = tmpDir();
  const file = path.join(cwd, 'turn.cjs');
  fs.writeFileSync(file, `
    const emit = e => console.log(JSON.stringify(e));
    const prompt = process.argv[process.argv.indexOf('-p')+1];
    emit({type:'init',session_id:process.env.HARNESS_SESSION_ID});
    const command='npm test';
    const code = prompt.includes('Осталась неуспешная проверка') && process.env.FIX === '1' ? 0 : 1;
    emit({type:'tool_use',tool_name:'run_shell_command',tool_id:'test',parameters:{command}});
    emit({type:'tool_result',tool_id:'test',status:'success',output:['Command: npm test', 'Directory: (root)', 'Output: result', 'Error: none', 'Exit Code: '+code,'Signal: none','Process Group PGID: 1'].join('\\n')});
    emit({type:'message',role:'assistant',content:'Всё готово.',delta:true});
    emit({type:'result',status:'success',stats:{input_tokens:10,output_tokens:5}});
  `);
  const agent = { launcher: 'mock', command: [process.execPath, file], modelsDiscovery: null };
  const h = await startTestServer({ agents: { fixture: agent, fixed: { ...agent, env: { FIX: '1' } } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const run = async (agent, turns) => {
    const prompt = 'Проверь, пожалуйста.\n\nТолько мой текст — «именно так».';
    const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent, cwd, prompt })).body;
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.some(x =>
      x.id === id && x.turnCount >= turns && x.status === 'idle' && !x.queued));
    const list = (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
    assert.deepEqual(list.filter(m => m.kind === 'user' && m.from === 'user').map(m => m.text), [prompt]);
    assert.equal(list.filter(m => m.kind === 'assistant').length, turns);
    return list;
  };
  const warning = list => list.some(m => m.kind === 'system' && m.text.includes('Успех проверки не подтверждён'));
  assert.equal(warning(await run('fixture', 2)), true);
  assert.equal(warning(await run('fixed', 2)), false);
  await h.api('PUT', '/api/settings', { orchestration: { smartFeatures: { followThrough: false } } });
  assert.equal(warning(await run('fixture', 1)), true);
});

test('запрос Git из обычного чата замечает провал команды до ответа агента и снимает предупреждение после исправления', async t => {
  const root = tmpDir();
  const cwd = makeRepo(path.join(root, 'repo'));
  const file = path.join(root, 'check.cjs');
  fs.writeFileSync(file, `
    const emit = e => console.log(JSON.stringify(e));
    const fs = require('node:fs');
    const wait = name => new Promise(resolve => {
      const timer = setInterval(() => {
        if (fs.existsSync(__filename + name)) { clearInterval(timer); resolve(); }
      }, 50);
    });
    (async () => {
      emit({type:'init',session_id:process.env.HARNESS_SESSION_ID});
      for (const code of [1, 0]) {
        const tool_id = 'check-' + code;
        emit({type:'tool_use',tool_name:'run_shell_command',tool_id,parameters:{command:'npm test'}});
        emit({type:'tool_result',tool_id,status:'success',output:['Command: npm test', 'Directory: (root)', 'Output: result', 'Error: none', 'Exit Code: '+code,'Signal: none','Process Group PGID: 1'].join('\\n')});
        await wait(code);
      }
      emit({type:'result',status:'success'});
    })();
  `);
  const h = await startTestServer({ agents: { fixture: { launcher: 'mock', command: [process.execPath, file], modelsDiscovery: null } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const workspaceId = (await h.api('POST', '/api/workspaces', { path: cwd })).body.id;
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd, workspaceId, prompt: 'Сверь готовность к отправке' })).body;
  for (const code of [1, 0]) {
    await waitFor(async () => (await h.api('GET', '/api/sessions/' + id + '/messages')).body.some(m => m.tool?.exitCode === code));
    const res = await h.api('POST', '/api/agent/inspect_context', { include_git: true, include_checks: true }, { 'x-harness-session': id });
    assert.equal(res.status, 200);
    assert.equal(res.body.git.publication.state, code ? 'blocked' : 'unconfigured');
    fs.writeFileSync(file + code, '');
  }
  await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id)?.status === 'idle');
});

test('three distinct successful reads of the same input and result produce one advisory', async () => {
  const state = {};
  const read = (id, path = 'README.md', output = 'contents') => ({ id, name: 'read_file', input: { path }, output, status: 'ok' });
  for (const event of [read('1'), read('1'), read('2')]) assert.equal(await observeBehavior(state, event, 1), undefined);
  assert.match((await observeBehavior(state, read('3'), 1)).text, /те же данные/);
  assert.equal(await observeBehavior(state, read('4'), 1), undefined);
  for (const progress of [read('3','other'), read('3','README.md','changed'), edit,
    { ...read('3'), outputTruncated: true }, { ...read('3'), name:'worker_wait' }]) {
    const fresh = {};
    for (const event of [read('1'), read('2'), progress, read('4')]) assert.equal(await observeBehavior(fresh, event, 1), undefined);
  }
  const revised = {};
  await observeBehavior(revised,read('1'),1);
  await observeBehavior(revised,read('2'),1);
  assert.equal(await observeBehavior(revised,read('3'),2),undefined);
});

test('same failure on a committed, dirty and untracked snapshot does not form a repeat; validate again before delivery', async t => {
  const cwd = makeRepo(tmpDir());
  t.after(() => rmrf(cwd));
  const state = {};
  const run = id => observeBehavior(state, build(id), 1, { cwd });
  assert.equal(await run('1'), undefined);
  fs.appendFileSync(path.join(cwd, 'README.md'), 'fix');
  assert.equal(await run('2'), undefined);
  fs.writeFileSync(path.join(cwd, 'new-input'), 'unfinished fix');
  assert.equal(await run('3'), undefined);
  assert.equal(await run('4'), undefined);
  assert.match((await run('5')).text, /тот же Git-снимок/);
  fs.writeFileSync(path.join(cwd, 'new-input'), 'different fix');
  assert.equal(await verifyBuildAdvice(state, cwd), false);
  assert.equal(reserveAdvice(state, {}, 1), null);
});

test('unchanged build advice uses one echo; a different receipt cannot confirm it', async () => {
  const state = {};
  const root = process.cwd();
  const snapshot = async () => ({ fingerprint: 'same-git-content' });
  for (const id of ['one', 'two', 'three']) {
    await observeBehavior(state, build(id), 'rev', { cwd: root, snapshot });
  }
  assert.equal(await verifyBuildAdvice(state, root, snapshot), true);
  const binding = { id: 'tool', name: 'whoami', lease: 'attempt' };
  const advice = reserveAdvice(state, binding, 'rev');
  assert.match(advice.text, /Git-снимок/);
  assert.equal(reserveAdvice(state, binding, 'rev'), null);
  assert.equal(confirmAdvice(state, { ...binding, lease: 'another' }, advice.text), undefined);
  assert.equal(confirmAdvice(state, binding, 'result' + advice.text).text, advice.text);
});

test('A/B requires two distinct operations with matching outcomes in the same revision', async () => {
  const run = async (args, results, revs) => {
    const state = {}; let last;
    for (const [i, arg] of args.entries()) last = await observeBehavior(state, {
      ...invalid(String(i), arg), ...(results && { output: 'Invalid argument: ' + results[i] }),
    }, revs?.[i] ?? 1);
    return last;
  };
  const ops = ['a', 'b', 'a', 'b'];
  assert.match((await run(ops)).text, /A\/B/);
  assert.equal(await run(ops, ['a', 'b', 'c', 'b']), undefined);
  assert.equal(await run(ops, undefined, [1, 1, 2, 2]), undefined);
  assert.equal(await run(['a','a','a','a'], ['a','b','a','b']), undefined);
  assert.equal(await run(['a','a','c']), undefined);
});

test('edited task, revised requirements and another accepted node invalidate an active sequence', async () => {
  const session = { taskId: 'T-1', plan: { planId: 'p' }, nativeWorkflow: { revision: 1 } };
  const task = { id: 'T-1', updatedAt: 1 }, node = { state: 'running' };
  const db = { tasks: [task], orchestrationPlans: { p: { revision: 1, nodes: [node] } } };
  for (const change of [() => task.updatedAt++, () => session.nativeWorkflow.revision++, () => { node.state = 'accepted'; }]) {
    const state = {};
    const run = id => observeBehavior(state, invalid(id, 'a'), behaviorRevision(session, db));
    await run('1');
    await run('2');
    change();
    assert.equal(await run('3'), undefined);
    assert.equal(state.steps.length, 1);
  }
});

test('different validation groups returning the same verdict are independent calls', async () => {
  for (const status of ['ok', 'error']) {
    const state = {};
    for (let group = 0; group < 11; group++) {
      const row = { id: 'group-' + group, name: 'mcp__fixture__validateSpec',
        input: { document: 'paths: /group' + group }, status, output: 'validation error' };
      assert.equal(await observeBehavior(state, row, 1), undefined);
    }
    assert.ok(!state.issued && !state.pending);
  }
  const same = {};
  const request = { name: 'mcp__fixture__validateSpec', input: { document: 'paths: /same' },
    status: 'error', output: 'validation error' };
  let advice;
  for (let i = 0; i < 3; i++) advice = await observeBehavior(same, { ...request, id: String(i) }, 1);
  assert.match(advice.text, /Три одинаковых вызова/);
});

test('successful work, duplicate completions, waits and investigations are not loop evidence', async () => {
  const state = {};
  for (const op of [invalid('1','a'),invalid('2','a'),edit,invalid('3','a'),invalid('3','a'),invalid('4','a')])
    assert.equal(await observeBehavior(state, op, 1), undefined);
  assert.ok(await observeBehavior(state, invalid('5','a'), 1));
  assert.equal(await observeBehavior(state, edit, 1), undefined);
  assert.equal(reserveAdvice(state, {}, 1), null);
  const snapshot = () => { throw new Error('unexpected snapshot'); };
  for (const op of [build('1', 'npm test', 'timeout'), build('2', 'git grep foo'), { ...build('3'), exitCode: 0 },
    build('4', 'npm run build', 'Command: npm run build\nDirectory: ../other\nOutput: failed')]) {
    const fresh = {};
    for (let i = 0; i < 4; i++) {
      assert.equal(await observeBehavior(fresh, { ...op, id: String(i) }, 1, { cwd: process.cwd(), snapshot }), undefined);
    }
    assert.equal(fresh.samples,undefined);
  }
});

test('overlapping corrections discard late scans; six scans and one recommendation bound a turn', async () => {
  const state = {}, cwd = process.cwd();
  let resolve;
  const first = observeBehavior(state,build('1'),1,{cwd,snapshot:()=>new Promise(r=>{resolve=r;})});
  resetBehavior(state);
  resolve({fingerprint:'old'});
  assert.equal(await first,undefined);
  assert.deepEqual(state.steps,[]);
  let probes = 1;
  for (let i = 2; i <= 10; i++) {
    await observeBehavior(state, build(String(i)), 1, { cwd, snapshot: async () => ({ fingerprint: String(++probes) }) });
  }
  assert.equal(probes,6);
  assert.equal(state.pending,null);
});
