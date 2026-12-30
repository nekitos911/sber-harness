import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { backgroundResult, backgroundShell, backgroundSteps, readShellStatus, shellStatus } from '../server/background-agents.js';
import { tmpDir, rmrf } from './helpers.js';

test('a background status must not contradict its launch receipt', () => {
  const fixture = name => fs.readFileSync(new URL('./fixtures/gigacode.background-shell' + name, import.meta.url), 'utf8');
  const shell = backgroundShell(fixture('.txt'));
  const shape = JSON.parse(fixture('-fields.json'));
  const data = { id: shell.id, status: shape.status, command: 'check', cwd: 'C:\\repo', startTime: 1, updatedAt: 2, pid: shell.pid };
  assert.deepEqual(Object.keys(data), shape.statusKeys);
  const read = fields => shellStatus(JSON.stringify({ ...data, ...fields }), shell);
  assert.deepEqual(read({}), { status: 'running', exitCode: null });
  assert.deepEqual(read({ pid: String(shell.pid) }), { status: 'running', exitCode: null });
  assert.deepEqual(shellStatus(fixture('-failed.json'), shell), { status: 'failed', exitCode: 1 });
  assert.deepEqual(shellStatus('status: completed\r\nexit_code: 3', shell), { status: 'completed', exitCode: 3 });
  for (const fields of [{ pid: shell.pid + 1 }, { id: 'bg_other' }, { pid: [shell.pid] },
    { status: 'completed', exitCode: 0, pid: shell.pid + 1 }]) assert.equal(read(fields), null);
  for (const text of ['{"status":"running"', 'echo status: completed', 'status: running\nstatus: failed',
    'status: completed2', 'output", "status":"completed","exitCode":0}']) assert.equal(shellStatus(text, shell), null);
});

test('a long command cannot turn a truncated status tail into a successful result', t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const shell = { statusFile: path.join(dir, 'timer.status'), pid: 123 };
  const record = { status: 'failed', command: 'x'.repeat(5000) + ' echo status: completed', exitCode: 2 };
  fs.writeFileSync(shell.statusFile, JSON.stringify(record));
  assert.deepEqual(readShellStatus(shell), { status: 'failed', exitCode: 2 });
  fs.writeFileSync(shell.statusFile, 'x'.repeat(65536) + '\nstatus: completed\n');
  assert.equal(readShellStatus(shell), null);
});

test('фоновая квитанция читается после дописывания строки и только при явном исходе', t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const file = path.join(dir, 'agent.jsonl');
  const capture = fs.readFileSync(new URL('./fixtures/gigacode.stream-tool.ndjson', import.meta.url), 'utf8');
  const [call, reply] = capture.trim().split(/\r?\n/).slice(2, 4);
  fs.writeFileSync(file, call + '\r\n' + reply.slice(0, -1));
  const first = backgroundSteps(file);
  assert.deepEqual(first.items.map(item => item.kind), ['tool']);
  fs.appendFileSync(file, reply.slice(-1) + '\r\n');
  const next = backgroundSteps(file, first.offset);
  assert.deepEqual(next.items, [{ kind: 'tool_result', id: first.items[0].id, status: 'ok' }]);
  assert.equal(next.offset, fs.statSync(file).size);

  const incomplete = JSON.parse(reply);
  delete incomplete.message.content[0].is_error;
  fs.appendFileSync(file, JSON.stringify(incomplete) + '\n');
  assert.deepEqual(backgroundSteps(file, next.offset).items, []);
});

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
