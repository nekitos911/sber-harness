import test from 'node:test';
import assert from 'node:assert/strict';
import { observeBehavior, reserveAdvice } from '../server/behavior-guard.js';

const build = (id, command = 'npm run build', output = 'Compiler error E101') =>
  ({ id, name: 'shell', input: { command }, exitCode: 1, output });
const edit = { id: 'edit', name: 'write_file', status: 'ok', output: 'changed' };

test('edit resets repeat evidence; every attempt after a fix runs and a new confirmed repeat can be noticed', () => {
  const state = {};
  for (const op of [build('1'), build('2'), edit, build('3'), build('3'), build('4')])
    assert.equal(observeBehavior(state, op, 1), undefined);
  assert.match(observeBehavior(state, build('5'), 1).text, /Три одинаковых/);
  observeBehavior(state, edit, 1);
  assert.equal(reserveAdvice(state, {}, 1), null);
  assert.equal(observeBehavior(state, build('6'), 1), undefined);
});

test('A/B needs distinct operations with matching results and revision; transient failures stay quiet', () => {
  const run = (commands, results, revs) => {
    const state = {};
    return commands.map((command, i) => observeBehavior(state, build(String(i), command, results?.[i]), revs?.[i] ?? 1)?.text);
  };
  const ops = ['npm test', 'npm run build', 'npm test', 'npm run build'];
  assert.match(run(ops).at(-1), /A\/B/);
  assert.equal(run(ops, ['a', 'b', 'c', 'b']).at(-1), undefined);
  assert.equal(run(ops, undefined, [1, 1, 2, 2]).at(-1), undefined);
  assert.equal(run(Array(4).fill('npm test'), ['a', 'b', 'a', 'b']).at(-1), undefined);
  assert.equal(run(Array(4).fill('npm test'), Array(4).fill('timeout')).at(-1), undefined);
});
