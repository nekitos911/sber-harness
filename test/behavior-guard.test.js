import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { behaviorRevision, observeBehavior, reserveAdvice, confirmAdvice, verifyBuildAdvice, resetBehavior } from '../server/behavior-guard.js';
import { makeRepo, tmpDir, rmrf } from './helpers.js';

const build = (id, command = 'npm run build', output = 'Compiler error E101') =>
  ({ id, name: 'shell', input: { command }, exitCode: 1, output });
const invalid = (id, arg) => ({ id, name: 'read_file', input: { path: arg }, status: 'error', output: 'Invalid argument: path' });
const edit = { id: 'edit', name: 'write_file', status: 'ok', output: 'changed' };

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
