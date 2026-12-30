import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evidenceDigest, mcpResultReceipt, requiredMcpFacts } from '../server/required-mcp.js';
import { inspectChecklist, makeEvidenceProbe, outcomeOfProbes, rejectedChecklist, unboundNegativeResults, UNFINISHED_TOOL } from '../server/orchestration-evidence.js';

const call = 'mcp__fixture__validate';
const expect = { path: ['valid'], op: 'equals', value: true };
const req = { server: 'fixture', tool: 'validate', expect };
const file = { ...req, artifactPath: 'api.yaml' };
const key = evidenceDigest(file);
const binding = { key, proof: 'snapshot', resultPath: expect.path };
const receipt = (event) => mcpResultReceipt([req, file], call, event, 'passed', [binding]);
const block = (text) => ({ type: 'text', text });

test('legacy checklist recovery requires a confirmed item rejection for this exact attempt', () => {
  const refusal = { code: 'STATE_CONFLICT', error: 'Проверьте каждый обязательный пункт', execution: 'unconfirmed' };
  const call = { name: 'workflow_verify', args: { id: 'attempt', outcome: 'passed', items: [] } };
  const error = { isError: true, content: [block(JSON.stringify(refusal))] };
  const result = [{ functionResponse: { name: call.name, response: { error } } }];
  const output = "MCP tool 'workflow_verify' reported tool error for function call: " + JSON.stringify(call) +
    ' with response: ' + JSON.stringify(result);
  const tool = { name: 'mcp__harness__workflow_verify', evidenceLease: 'lease', status: 'error', input: call.args, output };
  const row = { kind: 'tool', turn: 3, at: 9, sessionId: 'owner', tool };
  const accepted = messages => rejectedChecklist(messages, 'owner', 'attempt', 10);
  for (const raw of [output, JSON.stringify(output), JSON.stringify(refusal)]) {
    assert.equal(accepted([{ ...row, tool: { ...tool, output: raw } }]), true);
  }
  for (const patch of [{ name: 'mcp__other__workflow_verify' }, { mcpCall: 'mcp__other__workflow_verify' },
    { mcpIdentityConflict: true }, { evidenceLease: undefined }, { unconfirmed: true }, { timedOut: true },
    { input: { id: 'different' } }, { output: output.replace('attempt', 'different') }, { outputTruncated: true },
    { status: 'ok' }, { output: 'STATE_CONFLICT' }, { output: JSON.stringify({ ...refusal, execution: 'unknown' }) },
    { output: JSON.stringify({ ...refusal, error: 'Проверка уже запущена' }) }]) {
    assert.equal(accepted([{ ...row, tool: { ...tool, ...patch } }]), false, JSON.stringify(patch));
  }
  assert.equal(accepted([{ ...row, sessionId: 'another' }]), false);
  assert.equal(accepted([{ ...row, at: 11 }]), false);
  assert.equal(accepted([row, { ...row, tool: { ...tool, status: 'ok' } }]), false);
  for (const pending of [{ name: 'write_file', status: 'running' }, { name: 'git_create_pull_request', status: 'error' },
    { name: 'run_shell_command', status: 'ok', output: 'started' }, { name: 'write_file', status: 'error', unconfirmed: true }]) {
    const messages = [{ ...row, tool: pending }, row];
    assert.equal(accepted(messages), false);
    assert.equal(inspectChecklist({ at: 8 }, { id: 'owner' }, messages).unresolved, true);
  }
});

test('only an unconfirmed earlier call from the verification turn blocks a checklist retry', () => {
  const actor = { id: 'owner', turnCount: 6 };
  const start = { at: 12, turn: 4 };
  const call = { kind: 'tool', turn: 4, sessionId: actor.id, at: 10,
    tool: { name: 'write_file', status: 'error', output: UNFINISHED_TOOL } };
  const inspect = (message, attempt = start) => inspectChecklist(attempt, actor, [message]);
  assert.equal(inspect(call).unresolved, true);
  assert.equal(inspect(call, { at: 12 }).unresolved, true);
  for (const valid of [{ ...call, turn: 3 }, { ...call, sessionId: 'other' },
    { ...call, tool: { name: 'read_file', status: 'error', output: 'File does not exist' } },
    { ...call, tool: { name: 'write_file', status: 'ok', output: 'saved' } }]) {
    assert.deepEqual(inspect(valid), { unresolved: false, failures: [] });
  }
});

test('transport success and a matching selector cannot hide business or batch failures', () => {
  for (const error of [
    { success: false }, { isValid: false }, { status: 'FAILED' }, { httpStatusCode: 422 },
    { errors: ['Invalid YAML'] }, { errorCount: 1 }, { hasErrors: true }, { severity: 'error' },
    { failedCount: 1 }, { status: '422' },
  ]) {
    for (const details of [
      { response: { body: error } }, { result: [{ valid: true }, error] },
      { results: [{ valid: true }, error] }, { content: [block(JSON.stringify(error))] },
    ]) {
      const event = { observation: { status: 200, valid: true, ...details } };
      const result = receipt(event);
      assert.equal(result.state, 'failed', JSON.stringify(event));
      assert.equal(result.bound[key].state, 'failed');
      assert.doesNotMatch(JSON.stringify(result), /Invalid YAML/);
    }
  }
});

test('raw batches and structured ACP blocks veto success even without an expectation', () => {
  for (const event of [
    { output: JSON.stringify([{ valid: true }, { valid: false }]) },
    { resultBlocks: [block('{"valid":true}'), { type: 'content', content: block('{"success":false}') }] },
    { observation: { structuredContent: { valid: true } }, output: '{"body":{"passed":false}}' },
  ]) assert.equal(mcpResultReceipt([{ server: 'fixture' }], call, event, 'passed').state, 'failed');
});

test('only an explicit selector on the actual result can certify an artifact', () => {
  for (const observation of [
    { valid: true, structuredContent: { other: true } },
    { structuredContent: { other: true }, content: [block('{"valid":true}')] },
    { valid: true, content: [block('{"other":true}')] },
    { input: { example: block('{"valid":true}') } },
    { valid: true, results: [{ valid: true }, { valid: null }] },
    { valid: true, results: [{ valid: true }, { verdict: 'NOT_EVALUATED' }] },
    { valid: true, results: [{ valid: true }, { status: 'skipped' }] },
    { valid: true, artifactPath: 'different.yaml' },
    { content: [block('{"valid":true}'), block('{"errors":[')] },
    { results: [{ valid: true }] },
  ]) assert.equal(receipt({ observation }).bound[key].state, 'unknown', JSON.stringify(observation));
  // Large complete reports are supported. A traversal that reaches the
  // bounded node budget still cannot certify any unseen tail.
  const many = length => receipt({ observation: { valid: true, results: Array(length).fill({ valid: true }) } }).bound[key].state;
  assert.equal(many(150), 'passed');
  assert.equal(many(65537), 'unknown');
  for (const event of [
    { observation: { structuredContent: { valid: true, errors: [], errorCount: 0, warnings: ['deprecated'] } } },
    { output: { content: [block('No errors'), block('{"valid":true}')] } },
    { output: { valid: true, results: [{ valid: true }, { success: true }] } },
    { output: { valid: true, errors: {}, error: null, failedCount: 0, message: 'No errors' } },
  ]) assert.equal(receipt(event).bound[key].state, 'passed');
  const event = { observation: { structuredContent: { other: true } }, output: '{"valid":true}' };
  assert.equal(receipt(event).bound[key].state, 'unknown');
  const explicit = { ...expect, path: ['structuredContent', 'other'] };
  const result = mcpResultReceipt([{ ...req, expect: explicit }], call, event, 'passed');
  assert.equal(result.assertions[JSON.stringify(explicit)], 'passed');
});

test('artifact facts require the right tool, attempt, selector and current proof', () => {
  const worker = { id: 'w', mcpAttemptId: 'attempt' };
  const result = receipt({ output: { valid: true } });
  const fact = (changes, proof = binding.proof) => requiredMcpFacts([file], () => ({ available: true }), worker,
    [{ kind: 'tool', id: 'm', sessionId: 'w', turn: 1, tool: { evidenceLease: 'l',
      mcpReceipt: { ...result, revision: 1, attemptId: 'attempt', ...changes } } }], () => proof, () => true)[0];
  assert.equal(fact({}).state, 'passed');
  assert.equal(fact({}, 'changed').state, 'stale');
  assert.equal(fact({ call: call + '_other' }).state, 'unknown');
  assert.equal(fact({ attemptId: 'old' }).state, 'unknown');
  assert.equal(fact({ revision: 2 }).state, 'unknown');
  const wrong = mcpResultReceipt([file], call, { output: { ok: true } }, 'passed', [{ ...binding, resultPath: ['ok'] }]);
  assert.notEqual(wrong.state, 'passed');
});

const actor = { id: 'w', turnCount: 1, mcpLease: { id: 'l' } };
const input = { file: 'api.yaml' };
const probe = (condition) => makeEvidenceProbe({ requirementId: 'check', tool: call, input, expect: condition },
  'key', actor, [], process.cwd());
const message = (id, observation, args = input) => ({ id, kind: 'tool', at: 2, turn: 1, sessionId: 'w',
  tool: { name: call, status: 'ok', evidenceLease: 'l', input: args, observation } });

test('a command probe requires a completed result in the candidate directory for every command name', () => {
  const cwd = process.cwd();
  for (const name of ['shell', 'exec', 'run_shell_command', 'Bash', 'exec_command', 'execute', 'run_command']) {
    const args = { command: 'echo MATCH' };
    const check = makeEvidenceProbe({ requirementId: 'check', tool: name, input: args,
      expect: { path: ['$text'], op: 'contains', value: 'MATCH' } }, 'key', actor, [], cwd);
    const row = message('run', undefined, args);
    Object.assign(row.tool, { name, output: 'MATCH' });
    const state = () => outcomeOfProbes({ at: 1, candidate: { cwd }, probes: [check] }, actor, [row])[0].state;
    assert.equal(state(), 'unknown', name);
    row.tool.observation = { type: 'shell_result', version: 1, outcome: 'completed', exitCode: 0,
      truncated: false, output: 'MATCH', directory: cwd + '/other' };
    assert.equal(state(), 'unknown', name);
    row.tool.observation.directory = cwd;
    assert.equal(state(), 'passed', name);
    for (const mismatch of [{ unconfirmed: true }, { exitCode: 1 }, { status: 'error' }, { timedOut: true }]) {
      const actual = row.tool;
      row.tool = { ...actual, ...mismatch };
      assert.equal(state(), 'unknown', JSON.stringify(mismatch));
      row.tool = actual;
    }
    row.tool.mcpCall = 'mcp__other__' + name;
    assert.equal(state(), 'unknown', name);
  }
});

test('a native shell description is presentation only, while arguments, outcome and attempt stay bound', () => {
  const cwd = process.cwd();
  const input = { command: 'node check.cjs', directory: cwd };
  const name = 'run_shell_command';
  const registration = { requirementId: 'task:1', tool: name, input,
    expect: { path: ['$text'], op: 'contains', value: 'sum=42' } };
  const probe = makeEvidenceProbe(registration, 'key', actor, [], cwd);
  const output = { type: 'shell_result', version: 1, outcome: 'completed', exitCode: 0,
    truncated: false, output: 'sum=42', directory: cwd };
  const invoke = (extra = {}, fields = {}, observation = output, snapshot = probe) => {
    const row = message('actual', observation, { ...input, description: 'Проверка суммы', ...extra });
    Object.assign(row.tool, { name, ...fields });
    return outcomeOfProbes({ at: 1, candidate: { cwd }, probes: [snapshot] }, actor, [row])[0];
  };
  assert.equal(invoke().state, 'passed');
  assert.equal(invoke().observation, 'actual');
  assert.equal(invoke({ description: 'sum=42' }, {}, { ...output, output: 'sum=7' }).state, 'failed');
  for (const extra of [{ command: 'node other.cjs' }, { directory: cwd + '/other' }, { description: {} },
    { timeout: 1 }, { env: {} }, { is_background: true }]) assert.equal(invoke(extra).state, 'unknown');
  for (const extra of [{ unconfirmed: true }, { evidenceLease: 'different' }, { mcpCall: 'mcp__other__run_shell_command' },
    { mcpIdentityConflict: true }, { outputTruncated: true }, { name: 'other' }]) assert.equal(invoke({}, extra).state, 'unknown');
  for (const observation of [null, { ...output, directory: cwd + '/other' }, { ...output, truncated: true }]) {
    assert.equal(invoke({}, {}, observation).state, 'unknown');
  }
  const custom = makeEvidenceProbe({ ...registration, tool: 'custom' }, 'key', actor, [], cwd);
  assert.equal(invoke({}, { name: 'custom' }, output, custom).state, 'unknown');
});

test('procedure metadata stays supporting across command aliases and provider execution events', () => {
  const cwd = process.cwd();
  for (const name of ['bash', 'execute', 'run_command', 'custom_runner']) {
    const input = { command: 'openspec validate demo --strict' };
    const check = makeEvidenceProbe({ requirementId: 'check', tool: name, input,
      expect: { path: ['outcome'], op: 'equals', value: 'completed' } }, 'key', actor, [], cwd);
    const row = message('run', { type: 'shell_result', version: 1, outcome: 'completed',
      exitCode: 0, truncated: false, directory: cwd }, input);
    Object.assign(row.tool, { name, execution: name === 'custom_runner' });
    const verification = { at: 1, resource: {}, candidate: { cwd }, probes: [check] };
    assert.equal(outcomeOfProbes(verification, actor, [row])[0].state, 'supporting', name);
  }
});

test('workspace read can verify file contents, never its metadata, another zone or a stale result', () => {
  const tool = 'mcp__harness__workspace_ops';
  const input = { action: 'read', path: 'src/file.js' };
  const expect = { path: ['content'], op: 'contains', value: 'stable order' };
  const register = overrides => makeEvidenceProbe({ requirementId: 'order', tool, input, expect, ...overrides },
    'key', actor, [], process.cwd());
  for (const bad of [{ ...input, zone: 'temp' }, { ...input, action: 'write' }, { ...input, path: '../other.js' }]) {
    assert.ok(!register({ input: bad }));
  }
  assert.ok(!register({ expect: { ...expect, path: ['status'] } }));
  assert.ok(!register({ tool: 'mcp__harness__plan_status' }));
  const check = register({});
  assert.ok(check);
  const row = message('read', { content: 'stable order' }, input);
  row.tool.name = tool;
  const result = () => outcomeOfProbes({ at: 1, probes: [check] }, actor, [row])[0].state;
  assert.equal(result(), 'passed');
  row.tool.evidenceLease = 'other';
  assert.equal(result(), 'unknown');
});

test('a successful field or another file cannot mask a failed batch in workflow evidence', () => {
  const verification = { at: 1, probes: [probe(expect)] };
  const bad = message('bad', { status: 200, valid: true, results: [{ valid: true }, { errors: ['broken'] }] });
  const other = message('other', { valid: true }, { file: 'other.yaml' });
  const [outcome] = outcomeOfProbes(verification, actor, [bad, other]);
  assert.equal(outcome.state, 'failed');
  assert.equal(outcome.observation, 'bad');
  assert.deepEqual(unboundNegativeResults([bad, other], verification, actor, []), ['bad']);
  const fixed = message('fixed', { valid: true, errors: [] });
  assert.deepEqual(unboundNegativeResults([bad, fixed], verification, actor, []), []);
  assert.equal(outcomeOfProbes(verification, actor, [bad, fixed])[0].state, 'passed');
});

test('an expected HTTP rejection permits its own reason only on the same observation', () => {
  const status = probe({ ...expect, path: ['status'], value: 422 });
  const reason = probe({ ...expect, path: ['error'], value: 'bad input' });
  const rejected = message('rejected', { status: 422, error: 'bad input' });
  const run = (probes) => outcomeOfProbes({ at: 1, probes }, actor, [rejected]).map(row => row.state);
  assert.deepEqual(run([status, reason]), ['passed', 'passed']);
  assert.deepEqual(run([reason]), ['failed']);
  assert.deepEqual(run([status, { ...reason, requirementKey: 'other' }]), ['passed', 'failed']);
});

test('warnings survive as review signals, descriptions and documentation examples are not outcomes', () => {
  for (const output of [
    { valid: true, warning: 'Error: example only' },
    { valid: true, warnings: [{ message: 'Ошибка в примере', code: 'example' }] },
    { valid: true, results: [{ severity: 'WARNING', message: 'Deprecated' }] },
  ]) {
    const result = receipt({ output });
    assert.equal(result.warnings, true);
    assert.equal(result.bound[key].state, 'passed');
    assert.doesNotMatch(JSON.stringify(result), /Deprecated|example only/);
  }
  assert.equal(receipt({ output: { status: 200, warnings: ['check'] } }).bound[key].state, 'unknown');
  assert.equal(receipt({ output: { valid: true, examples: [{ status: 404, error: 'expected' }], message: 'Ошибка в описании' } }).state, 'passed');
  assert.equal(receipt({ output: 'Error: example response' }).bound[key].state, 'unknown');
  const result = outcomeOfProbes({ at: 1, probes: [probe(expect)] }, actor,
    [message('rest', { status: 200, valid: true, warnings: ['review'] })])[0];
  assert.equal(result.warnings, true);
  assert.equal(result.state, 'passed');
})
