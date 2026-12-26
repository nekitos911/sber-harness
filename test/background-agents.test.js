import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { backgroundResult, backgroundSteps } from '../server/background-agents.js';
import { tmpDir, rmrf } from './helpers.js';

test('a quiet partial result cannot turn the preceding background step into a success', t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const file = path.join(dir, 'agent.jsonl');
  const capture = fs.readFileSync(new URL('./fixtures/gigacode.stream-tool.ndjson', import.meta.url), 'utf8');
  const [step, result] = capture.trim().split(/\r?\n/).slice(-2);
  const failure = JSON.stringify({ ...JSON.parse(result), subtype: 'error', is_error: true, result: 'Оборвано' });
  fs.writeFileSync(file, step + '\n' + failure.slice(0, -1));
  const first = backgroundSteps(file);
  assert.deepEqual(first.items, [{ kind: 'text', text: 'Файл содержит: OK' }]);
  assert.equal(backgroundResult(file, { now: Date.now() + 60000 }), null);

  fs.appendFileSync(file, failure.slice(-1) + '\n');
  assert.deepEqual(backgroundSteps(file, first.offset), { offset: fs.statSync(file).size, items: [] });
  assert.deepEqual(backgroundResult(file), { output: 'Оборвано', isError: true });
});
