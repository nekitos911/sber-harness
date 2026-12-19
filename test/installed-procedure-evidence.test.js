import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acpEvents } from '../server/acp.js';
import { installedVerificationOutcome, structuredObservation } from '../server/orchestration-evidence.js';
import { createNativeWorkflow } from '../server/native-workflow.js';

const cwd = path.resolve('test-worktree');
const file = path.join(cwd, 'opsx-verify.md');
const actor = { id: 'reader', turnCount: 3, mcpLease: { id: 'lease' } };
const attempt = {
  id: 'current', verifier: actor.id, at: 100, candidate: { cwd }, resourceDigest: 'digest',
  procedure: { id: 'current', actor: actor.id, file, digest: 'digest', lease: 'lease', turn: 3, at: 110 },
};
function observed(command, extra = {}) {
  return { id: 'event', sessionId: actor.id, kind: 'tool', turn: 3, at: 120, tool: {
    status: 'ok', name: 'run_shell_command', input: { command }, evidenceLease: 'lease',
    observation: { type: 'shell_result', version: 1, outcome: 'completed', exitCode: 0, truncated: false, directory: cwd, ...extra },
  } };
}
const gate = (text, events, scope = attempt, reader = actor) =>
  installedVerificationOutcome(events, scope, reader, { name: 'opsx-verify', kind: 'command', stage: 'verify', file, text }, 'chosen');

test('installed commands require the exact expanded command, including arguments and continuations', () => {
  for (const [source, command] of [
    ['node verify.mjs {{args}}', 'node verify.mjs chosen'],
    ['npm run verify chosen', 'npm run verify chosen'],
    ['npm run verify -- \\\r\n  "$ARGUMENTS"', 'npm run verify -- chosen'],
    ['~~~sh\n./check-spec --change <change-id>\n~~~', './check-spec --change chosen'],
    ['1. \x60node check.mjs "$ARGUMENTS"\x60', 'node check.mjs "chosen"'],
    ['- \x60npm run verify -- {{args}}\x60.', 'npm run verify -- chosen'],
    ['Verify: \x60npm run verify -- {{args}}\x60.', 'npm run verify -- chosen'],
    ['openspec status --change "<name>" --json', 'openspec status --change chosen --json'],
    ['~~~bash\npython -m checks --change={{args}}\n~~~', 'python -m checks --change=chosen'],
    ['node "tool path.mjs" \x60\n  {{args}}', 'node "tool path.mjs" chosen'],
    ['node verify.mjs\n  {{args}}', 'node verify.mjs chosen'],
  ]) {
    assert.equal(gate(source, []).passed, false, source);
    assert.equal(gate(source, [observed(command.replace('chosen', 'chosen-other'))]).passed, false, source);
    assert.equal(gate(source, [observed('openspec validate chosen --strict')]).passed, false, source);
    assert.equal(gate(source, [observed(command)]).passed, true, source);
  }
  assert.equal(gate('npm run verify\nnode check.mjs chosen', [observed('node check.mjs chosen')]).passed, false);
  const both = '  node first.mjs {{args}}\n  npm run verify -- {{args}}';
  const checks = [observed('node first.mjs chosen'), { ...observed('npm run verify -- chosen'), id: 'second' }];
  assert.equal(gate(both, checks).passed, true);
  assert.equal(gate(both, checks.slice(1)).passed, false);
});

test('wrong attempt, stale event, failed status or incomplete execution cannot certify a procedure', () => {
  const cmd = 'node verify.mjs chosen';
  const ok = observed(cmd);
  for (const extra of [{ at: 109 }, { sessionId: 'other' }, { turn: 4 }]) {
    assert.equal(gate(cmd, [{ ...ok, ...extra }]).passed, false);
  }
  for (const extra of [{ status: 'running' }, { status: 'error' }, { evidenceLease: 'old' }, { exitCode: 3 }, { name: 'skill' },
    { isError: true }, { outputTruncated: true }]) {
    assert.equal(gate(cmd, [{ ...ok, tool: { ...ok.tool, ...extra } }]).passed, false);
  }
  for (const extra of [{ signal: 'SIGTERM' }, { truncated: true }, { exitCode: 2 }, { directory: path.join(cwd, 'other') },
    { outcome: 'timeout' }, { report: { passed: false } }, { output: '{"success":false}' }]) {
    assert.equal(gate(cmd, [ok, observed(cmd, extra)]).passed, false, JSON.stringify(extra));
  }
  for (const extra of [{ verifier: 'other' }, { stopped: true }, { id: 'next' }, { resourceDigest: 'new' }]) {
    assert.equal(gate(cmd, [ok], { ...attempt, ...extra }).passed, false);
  }
  assert.equal(gate(cmd, [ok], attempt, { ...actor, workflowVerifier: { id: 'old' } }).passed, false);
  assert.equal(gate(cmd, [observed(cmd, { exitCode: 2 }), ok]).passed, true);
});

test('installed procedure retains complete shell evidence within its UTF-8 budget', () => {
  const cmd = 'node verify.mjs chosen';
  const frame = fs.readFileSync(new URL('./fixtures/gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
    .trimEnd().split(/\r?\n/).map(line => JSON.parse(line).params?.update)
    .find(update => update?.rawOutput?.type === 'shell_result' && update.status === 'completed');
  assert.equal(frame.rawOutput.text, frame.rawOutput.output);
  assert.deepEqual(structuredObservation(frame.rawOutput), frame.rawOutput);
  const ascii = 'x'.repeat(17000);
  const multibyte = '\u044f';
  const negative = JSON.stringify({ success: false, detail: ascii });
  for (const [label, output, extra, state, retained = true] of [
    ['ASCII', ascii, {}, 'passed'],
    ['UTF-8 within budget', multibyte.repeat(12000), {}, 'passed'],
    ['nonzero exit', ascii, { exitCode: 2 }, 'failed'],
    ['structured negative verdict', negative, {}, 'failed'],
    ['truncated', ascii, { truncated: true }, undefined],
    ['ASCII over budget', 'x'.repeat(32768), {}, undefined, false],
    ['UTF-8 over budget', multibyte.repeat(17000), {}, undefined, false],
    ['different fields', ascii, { text: ascii + 'different' }, undefined, false],
    ['other result type', ascii, { type: 'other' }, undefined, false],
  ]) {
    const rawOutput = { ...frame.rawOutput, directory: cwd, text: output, output, ...extra };
    const { text, ...expected } = rawOutput;
    const event = acpEvents({ ...frame, rawOutput }).find(event => event.type === 'tool_result');
    const observation = structuredObservation(event.observation);
    if (retained) {
      assert.ok(observation && !Object.hasOwn(observation, 'text'), label);
      assert.deepEqual(observation, expected, label);
      assert.ok(Buffer.byteLength(JSON.stringify(observation)) <= 32768, label);
    } else {
      assert.equal(observation, undefined, label);
    }
    assert.equal(rawOutput.text, text, label);
    const message = observed(cmd);
    Object.assign(message.tool, { observation, output: event.output, isError: event.isError });
    const result = gate(cmd, [message]);
    assert.equal(result.outcomes[0]?.state, state, label);
    assert.equal(result.passed, state === 'passed', label);
  }
});

test('a different change cannot be certified by a matching command string or a foreign status report', () => {
  const other = 'openspec status --change chosen-other --json';
  assert.equal(gate(other, [observed(other)]).passed, false);
  const cmd = 'openspec status --change chosen --json';
  assert.equal(gate(cmd, [observed(cmd, { output: '{"changeName":"other"}' })]).passed, false);
  assert.equal(gate(cmd, [observed(cmd, { output: '{"changeName":"chosen"}' })]).passed, true);
});

// Exercise the native report gate with a fixed, already accepted tree. No Git writes or external CLI.
async function workflow(t, text, validation, extension = 'md') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'verify-evidence-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'openspec', 'changes', 'chosen'), { recursive: true });
  const commands = path.join(dir, '.gigacode', 'commands');
  fs.mkdirSync(commands, { recursive: true });
  fs.writeFileSync(path.join(commands, 'openspec-verify.' + extension), text);
  if (validation) fs.writeFileSync(path.join(commands, 'opsx-validate.md'), validation);
  fs.writeFileSync(path.join(dir, 'source.txt'), 'TTL=30');
  const owner = { id: 'owner', atRoot: true, cwd: dir, agent: 'mock', workflow: { harness: true, intent: 'implement-description' } };
  const reader = { ...actor, cwd: dir };
  const events = [];
  const store = { db: { nativeWorkflows: { owner: {
    phase: 'implementing', revision: 1, sources: [], change: 'chosen', verifyRequired: true, verifyProcedure: 'openspec-verify',
    requirements: [{ id: 'ttl', text: 'Keep TTL' }], requirementKeys: { ttl: 'criterion' },
  } } }, commitDb() {} };
  const flow = createNativeWorkflow({ store, config: { agents: { mock: {} } }, taskFor: () => null,
    sessions: { messages: () => events, update: (_, patch) => Object.assign(owner, patch) },
    workspaces: () => [{ path: dir, isGit: true }] });
  flow.acceptedTrees = async () => [{ cwd: dir, fingerprint: 'fixed' }];
  const { id } = await flow.beginVerify(owner);
  flow.bindVerifier(owner, id, reader.id);
  reader.workflowVerifier = { id, owner: owner.id };
  if (validation) flow.verifierMethod(owner, { id, phase: 'completion', name: 'opsx-validate' }, reader);
  flow.verifierMethod(owner, { id, phase: 'completion', name: 'openspec-verify' }, reader);
  const witness = (tool, input, output, criterion = true) => {
    if (criterion) flow.expect(owner, { id, tool, input, requirementId: 'ttl', expect: { path: ['$text'], op: 'contains', value: 'TTL=30' } }, reader);
    const msg = observed(input.command, { directory: dir, output });
    Object.assign(msg, { id: String(events.length), at: Date.now() });
    Object.assign(msg.tool, { input, name: tool, output });
    if (tool !== 'run_shell_command') delete msg.tool.observation;
    events.push(msg);
    return msg.id;
  };
  const report = evidence => flow.verify(owner, { id, outcome: 'passed', findings: [], items: [{ id: 'ttl', evidence }] }, reader);
  return { witness, report };
}

test('native read-only procedure still needs implementation evidence, not a loaded skill or a status response', async t => {
  const { witness, report } = await workflow(t, 'Read the implementation and compare registered criteria.\n~~~markdown\nnode example.mjs chosen\n~~~');
  await assert.rejects(report([]), { status: 409 });
  const skill = witness('skill', { skill: 'openspec-verify' }, 'TTL=30');
  const status = witness('run_shell_command', { command: 'openspec status --change chosen --json' }, 'TTL=30');
  await assert.rejects(report([skill]), { status: 409 });
  await assert.rejects(report([status]), { status: 409 });
  const read = witness('read_file', { path: 'source.txt' }, 'TTL=30');
  assert.equal((await report([read])).outcome, 'passed');
});

test('native report cannot replace a required executable method with a successful unrelated read', async t => {
  const { witness, report } = await workflow(t, 'npm run verify -- {{args}}');
  const read = witness('read_file', { path: 'source.txt' }, 'TTL=30');
  assert.equal((await report([read])).outcome, 'unknown');
});

test('native report admits the method and matching behavioral observation in the same attempt', async t => {
  const { witness, report } = await workflow(t, 'npm run verify -- {{args}}');
  const proof = witness('run_shell_command', { command: 'npm run verify -- chosen' }, 'TTL=30');
  assert.equal((await report([proof])).outcome, 'passed');
});

test('a TOML verify prompt cannot be replaced by a different successful check', async t => {
  const { witness, report } = await workflow(t, 'prompt = "node verify.mjs {{args}}"', null, 'toml');
  const other = witness('run_shell_command', { command: 'node check.mjs chosen' }, 'TTL=30');
  assert.equal((await report([other])).outcome, 'unknown');
});

test('TOML verify observes only the decoded prompt in the assigned attempt and worktree', () => {
  const filename = path.join(cwd, 'opsx-verify.toml');
  const scope = { ...attempt, procedure: { ...attempt.procedure, file: filename } };
  const verify = (text, events, bound = scope) => installedVerificationOutcome(events, bound, actor,
    { name: 'opsx-verify', kind: 'command', stage: 'verify', file: filename, text }, 'chosen').passed;
  const good = observed('node verify.mjs chosen');
  for (const text of [
    'prompt = "node verify.mjs \\u007B\\u007Bargs}}"',
    "prompt = '''node verify.mjs {{args}}''' # description = 'another command'",
    'description = "node other.mjs chosen"\nprompt = "node verify.mjs \\"{{args}}\\"" # verify',
    "prompt = 'node verify.mjs $ARGUMENTS'",
    'prompt = """\r\nCheck the change.\r\nnode verify.mjs {{args}}\r\n"""',
    "prompt = '''node verify.mjs <change-id>'''",
  ]) {
    assert.equal(verify(text, []), false, text);
    assert.equal(verify(text, [observed('node verify.mjs other')]), false);
    assert.equal(verify(text, [observed('node verify.mjs chosen', { directory: path.join(cwd, 'other') })]), false);
    assert.equal(verify(text, [good], { ...scope, id: 'later' }), false);
    assert.equal(verify(text, [{ ...good, tool: { ...good.tool, unconfirmed: true } }]), false);
    assert.equal(verify(text, [good]), true, text);
  }
  for (const invalid of ['description = "Read only"', 'prompt = ""', 'prompt = """unterminated', 'prompt = "!{node verify.mjs chosen}"',
    'prompt = "node verify.mjs \\/chosen"', 'prompt = "Read only\\uD800"', 'prompt = "Read only\u0000"',
    'prompt = "Read only"\n[extra]\nprompt = "node verify.mjs chosen"',
    'prompt = "Read only"\nprompt = "node verify.mjs chosen"']) assert.equal(verify(invalid, [good]), false);
});

test('all commands in a multiline TOML verify prompt require matching evidence', async t => {
  const method = 'prompt = """\nnode first.mjs {{args}}\nnode second.mjs {{args}}\n"""';
  for (const complete of [false, true]) {
    const { witness, report } = await workflow(t, method, null, 'toml');
    if (complete) witness('run_shell_command', { command: 'node first.mjs chosen' }, 'first passed', false);
    const last = witness('run_shell_command', { command: 'node second.mjs chosen' }, 'TTL=30');
    assert.equal((await report([last])).outcome, complete ? 'passed' : 'unknown');
  }
});

test('a read-only TOML method still needs a separate implementation observation', async t => {
  const { witness, report } = await workflow(t, 'prompt = "Compare the implementation with the criteria."', null, 'toml');
  await assert.rejects(report([]), { status: 409 });
  const read = witness('read_file', { path: 'source.txt' }, 'TTL=30');
  assert.equal((await report([read])).outcome, 'passed');
});

test('a change status is not a substitute for strict validation even with fresh code evidence', async t => {
  const { witness, report } = await workflow(t, 'Compare the implementation with the criteria.', 'openspec status --change "<name>" --json');
  witness('run_shell_command', { command: 'openspec status --change chosen --json' }, 'TTL=30');
  const read = witness('read_file', { path: 'source.txt' }, 'TTL=30');
  assert.equal((await report([read])).outcome, 'unknown');
});

test('reading a validation command does not prove execution', async t => {
  const { witness, report } = await workflow(t, 'Compare the implementation with the criteria.', 'openspec validate {{args}} --strict');
  const read = witness('read_file', { path: 'source.txt' }, 'TTL=30');
  assert.equal((await report([read])).outcome, 'unknown');
});

test('strict validation and an installed verify complete only with separate implementation evidence', async t => {
  const { witness, report } = await workflow(t, 'Compare the implementation with the criteria.', 'openspec validate {{args}} --strict');
  const validation = witness('run_shell_command', { command: 'openspec validate chosen --strict' }, 'validated', false);
  const read = witness('read_file', { path: 'source.txt' }, 'TTL=30');
  await assert.rejects(report([validation]), { status: 409 });
  const result = await report([read]);
  assert.equal(result.outcome, 'passed');
  assert.equal(result.specificationValidation, validation);
});
