import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { installedVerificationOutcome } from '../server/orchestration-evidence.js';

const cwd = path.resolve('fixtures-worktree');
const actor = { id: 'verifier', turnCount: 2, mcpLease: { id: 'lease' } };
const method = { kind: 'command', name: 'opsx-verify', file: path.join(cwd, 'opsx-verify.md'), text: '# Verify\nnode verify.mjs chosen' };
const attempt = { id: 'attempt', at: 100, verifier: actor.id, candidate: { cwd }, resourceDigest: 'digest',
  procedure: { id: 'attempt', actor: actor.id, turn: 2, lease: 'lease', digest: 'digest', file: method.file } };
const observation = (command, at = 110, directory = cwd) => ({
  id: 'tool', kind: 'tool', sessionId: actor.id, at, turn: 2, tool: { name: 'run_shell_command', status: 'ok',
    evidenceLease: 'lease', input: { command }, observation: { type: 'shell_result', version: 1, outcome: 'completed', exitCode: 0,
      truncated: false, directory } },
});

test('успешный OpenSpec Validate не заменяет точную установленную проверку', () => {
  const validated = installedVerificationOutcome([observation('openspec validate chosen --strict')], attempt, actor, method, 'chosen');
  assert.equal(validated.passed, false);
  assert.equal(installedVerificationOutcome([observation('node verify.mjs chosen')], attempt, actor, method, 'chosen').passed, true);
});

test('процедура чтения допускает отчёт без shell, но требует чтение методологии этой попытки', () => {
  const resource = { ...method, text: '# Verify\nПрочитай реализацию и сравни контракт по зарегистрированным критериям.' };
  assert.equal(installedVerificationOutcome([], attempt, actor, resource, 'chosen').passed, true);
  assert.equal(installedVerificationOutcome([], { ...attempt, procedure: { ...attempt.procedure, lease: 'old' } }, actor, resource, 'chosen').passed, false);
});

test('конфликт последнего вызова не позволяет принять прежнюю успешную проверку', () => {
  const cli = { kind: 'cli', name: 'openspec', text: 'openspec validate chosen --strict' };
  const run = (...rows) => installedVerificationOutcome(rows, attempt, actor, cli, 'chosen').passed;
  const first = observation(cli.text);
  const last = observation(cli.text, 120);
  Object.assign(last.tool, { status: 'error', mcpIdentityConflict: true, input: { command: cli.text, description: 'again' } });
  assert.equal(run(first, last), false);
  assert.equal(run(last, observation(cli.text, 130)), true);
  assert.equal(run({ ...first, tool: { ...first.tool, name: 'run_command', execution: true } }), false);
});

test('CLI Validate принимает только актуальный успешный strict для точного change и дерева', () => {
  const cli = { kind: 'cli', name: 'openspec', text: 'openspec validate chosen --strict' };
  const run = (message) => installedVerificationOutcome([message], attempt, actor, cli, 'chosen').passed;
  assert.equal(run(observation(cli.text)), true);
  assert.equal(run(observation(cli.text, 90)), false);
  assert.equal(run(observation(cli.text, 110, path.join(cwd, 'other'))), false);
  assert.equal(run(observation('openspec validate another --strict')), false);
  assert.equal(run(observation('openspec validate chosen')), false);
});
