import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installedVerificationOutcome, makeEvidenceProbe, outcomeOfProbes } from '../server/orchestration-evidence.js';

const acpUrl = new URL('../server/acp.js', import.meta.url).href;
const sessionsUrl = new URL('../server/sessions.js', import.meta.url).href;
// Exercise the transcript reducer without starting a runtime or a CLI.
const hook = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url === acpUrl) return { ...result, source: String(result.source) + '\nexport { compressionTools, workspaceQuestion };' };
    if (url !== sessionsUrl) return result;
    return { ...result, source: String(result.source).replace('  return api;',
      '  return { ...api, applyEvent, runtime, finishTurn, settledForContinuation };') };
  },
});
const { acpEvents, acpToolCall, autoApprove, compressionTools, workspaceQuestion } = await import(acpUrl);
const { createSessions, UNFINISHED_TOOL } = await import(sessionsUrl);
hook.deregister();

const frames = fs.readFileSync(new URL('./fixtures/gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line).params);
const announcement = frames.find(p => p.update?.toolCallId === 'call_edit8').update;
const permission = frames.find(p => p.toolCall?.toolCallId === 'call_edit8').toolCall;
const target = acpToolCall(permission).input.path;
const call = (id, fields = {}) => ({ ...announcement, toolCallId: id, ...fields });
const change = (id, fields) => ({ sessionUpdate: 'tool_call_update', toolCallId: id, ...fields });
const result = (id, rawOutput = 'completed') => change(id, { status: 'completed', rawOutput });

function transcript(t, agent = {}) {
  const rows = new Map();
  const s = { id: 'chat', kind: 'chat', agent: 'synthetic', launcherId: 'gigacode', transport: 'acp',
    externalSessionId: 'peer', turnCount: 0, phase: null, status: 'idle', queue: [] };
  const db = { sessions: [s], workspaces: [], tasks: [], agentMeta: {} };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-acp-events-'));
  const store = { db, dataDir, save() {}, flush() {}, flushTurn() {}, messages: () => [...rows.values()],
    putMessage: (_, message) => rows.set(message.id, message),
    messageIndex: (_, id) => [...rows.keys()].indexOf(id) };
  const config = { agents: { synthetic: agent }, integrations: { pr: { server: 'fixture' } } };
  const api = createSessions({ config, store, bus: { send() {} } });
  const observed = [];
  api.hooks.observeTool = (_, tool) => observed.push(tool);
  t.after(async () => {
    await api.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const r = api.runtime(s.id);
  let tracker;
  const begin = (provider = s.externalSessionId) => {
    tracker = compressionTools();
    s.externalSessionId = provider;
    r.turn++;
    r.cur = { assistant: null, thought: null, raw: null, tools: new Map(), subTools: new Map(), gotText: false };
    Object.assign(s, { phase: 'streaming', status: 'running' });
  };
  begin();
  return {
    begin, observed, session: s, messages: store.messages,
    emit: event => api.applyEvent(s, event),
    push(update) {
      tracker.observeUpdate(update);
      for (const event of acpEvents(update)) {
        tracker.observe(event, update);
        api.applyEvent(s, event);
      }
    },
    permission(toolCall) {
      tracker.observePermission(toolCall);
      const { name, input } = acpToolCall(toolCall);
      for (const event of [{ type: 'tool_input', id: toolCall.toolCallId, name, input },
        { type: 'permission_auto', toolId: toolCall.toolCallId, tool: name, input }]) {
        tracker.observe(event);
        api.applyEvent(s, event);
      }
    },
    safe: () => api.settledForContinuation(s, r, { closedReadCount: tracker.closedReadCount() }),
    blocker: () => tracker.blocker(),
    tools: () => [...rows.values()].filter(row => row.kind === 'tool').map(row => row.tool),
    finish: (stopped = false) => {
      r.running = true;
      if (stopped) r.userStop = { turn: r.turn };
      api.finishTurn(s, { turn: r.turn, stopped, sawResult: true, eventCount: 1, stderrTail: '' });
    },
  };
}

const updatesFor = id => frames.map(p => p.update).filter(u => u?.toolCallId === id);
const [shell, shellInput, shellResult] = updatesFor('call_shell4');
const [glob, globInput, globResult] = updatesFor('call_glob1');

test('preparing a turn does not count as silence from a newly started process', t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const { session } = transcript(t);
  Object.assign(session, { phase: 'starting', pid: process.pid, pidStartedAt: now - 5, lastActivityAt: now - 310000 });
  try {
    t.mock.timers.tick(15000);
    assert.equal(!!session.stalled, false);
    t.mock.timers.tick(300000);
    assert.equal(session.stalled, true);
    session.lastEventAt = Date.now();
    t.mock.timers.tick(15000);
    assert.equal(session.stalled, false);
  } finally {
    session.pid = null;
    t.mock.timers.reset();
  }
});

test('a builtin ACP execute event supplies activity and exit code without granting a command by name', t => {
  for (const name of ['run_shell_command', 'exec', 'execute', 'run_command', 'bash', 'exec_command', 'shell', 'custom_runner']) {
    const tr = transcript(t);
    const rename = update => ({ ...update, _meta: { ...update._meta, toolName: name, provenance: 'builtin' } });
    tr.push(rename(shell));
    tr.push(rename(shellInput));
    tr.emit({ type: 'tool_progress', id: shell.toolCallId, output: 'partial' });
    assert.equal(tr.tools()[0].liveOutput, 'partial', name);
    assert.equal(tr.tools()[0].execution, true, name);
    tr.push(rename(shellResult));
    assert.equal(tr.tools()[0].exitCode, 0, name);
    assert.equal(tr.tools()[0].liveOutput, undefined, name);
    assert.equal(tr.safe(), false, name);
  }
  for (const meta of [{ toolName: 'custom_runner' }, { ...shell._meta, serverId: 'external' },
    { ...shell._meta, provenance: 'mcp' }, { ...shell._meta, toolName: 'mcp__other__execute' }]) {
    assert.equal(acpEvents({ ...shell, _meta: meta })[0].execution, undefined);
  }
});

test('Stop does not settle a running execute event with a read-like name', t => {
  for (const kind of ['read', 'execute']) {
    const tr = transcript(t);
    tr.push({ ...shell, kind, _meta: { ...shell._meta, toolName: 'read_file' },
      rawInput: kind === 'read' ? { file_path: 'file.txt' } : { command: 'node build.js' } });
    assert.equal(tr.tools()[0].name, 'read_file');
    tr.finish(true);
    assert.equal(tr.session.interrupted?.reason, kind === 'read' ? undefined : 'unknown_result', kind);
  }
});

test('early ACP input fills only its matching card, never permission or completion', t => {
  const tr = transcript(t);
  tr.push(shellInput);
  tr.push(shell);
  assert.deepEqual(tr.tools()[0].displayInput, shellInput.rawInput);
  assert.equal(tr.tools()[0].input, null);
  assert.equal(tr.tools()[0].status, 'running');
  assert.ok(!tr.tools()[0].autoApproved);
  tr.push(shellResult);
  assert.deepEqual(tr.tools()[0].displayInput, shellInput.rawInput);
  assert.equal(tr.tools()[0].input, null);
  assert.equal(tr.observed[0].input, null);
  assert.equal(tr.safe(), false);
  tr.permission(permission);
  tr.push(announcement);
  assert.deepEqual(tr.tools()[1].displayInput, permission.rawInput);
  assert.equal(tr.tools()[1].input, null);
  assert.equal(tr.tools()[1].autoApproved, true);
  assert.equal(tr.tools()[1].status, 'running');
});

test('only post-announcement ACP input can prove a probe or installed procedure in stored history', t => {
  const cwd = path.resolve(shellResult.rawOutput.directory);
  const input = shellInput.rawInput;
  const resource = { kind: 'skill', file: 'SKILL.md', name: 'verify', text: '~~~sh\n' + input.command + '\n~~~' };
  for (const confirmed of [false, true]) {
    const tr = transcript(t);
    const actor = Object.assign(tr.session, { cwd, turnCount: 1, workflowVerifier: { id: 'v' }, mcpLease: { id: 'l' } });
    const probe = makeEvidenceProbe({ requirementId: 'r', tool: shell._meta.toolName, input,
      expect: { path: ['$text'], op: 'contains', value: shellResult.rawOutput.output } }, 'k', actor, [], cwd);
    const verification = { id: 'v', verifier: actor.id, at: 0, candidate: { cwd }, probes: { p: probe }, resourceDigest: 'd',
      procedure: { id: 'v', actor: actor.id, turn: 1, lease: 'l', file: resource.file, digest: 'd' } };
    tr.push(shellInput);
    tr.push(shell);
    if (confirmed) tr.push(shellInput);
    tr.push({ ...shellResult, rawOutput: { ...shellResult.rawOutput, directory: cwd } });
    const messages = JSON.parse(JSON.stringify(tr.messages()));
    const state = outcomeOfProbes(verification, actor, messages)[0].state;
    const outcome = installedVerificationOutcome(messages, verification, actor, resource, 'demo');
    assert.equal(outcome.loaded, true);
    assert.deepEqual([state, outcome.passed], confirmed ? ['passed', true] : ['unknown', false]);
    assert.deepEqual(messages[0].tool.input, confirmed ? input : null);
    assert.deepEqual(messages[0].tool.displayInput, confirmed ? undefined : input);
    assert.equal(messages[0].tool.evidenceLease, confirmed ? 'l' : undefined);
    assert.equal(messages[0].tool.mcpReceipt, undefined);
    assert.deepEqual(tr.observed[0].input, confirmed ? input : null);
  }
});

test('ordinary ACP preserves a commit lookup refusal but never hides conflicting identity or outcome', t => {
  const meta = { toolName: 'git_get_commit', provenance: 'mcp', serverId: 'fixture' };
  const input = { repository: 'sample' };
  const refusal = { error: 'missing commitSha' };
  const content = [{ type: 'content', content: { type: 'text', text: JSON.stringify(refusal) } }];
  for (const [extra, uncertain] of [
    [{}, false], [{ _meta: { ...meta, serverId: 'other' } }, true],
    [{ _meta: { ...meta, serverId: 'other', toolName: 'check' } }, true],
    [{ rawOutput: { execution: 'unknown' } }, true], [{ rawOutput: { timedOut: true } }, true],
  ]) {
    const tr = transcript(t);
    tr.push({ sessionUpdate: 'tool_call', toolCallId: 'lookup', rawInput: input, _meta: meta });
    tr.push(change('lookup', { status: 'failed', rawOutput: refusal, content, ...extra }));
    tr.finish();
    assert.equal(tr.tools()[0].status, 'error');
    assert.equal(tr.tools()[0].output, JSON.stringify(refusal));
    assert.equal(tr.tools()[0].observation, undefined);
    assert.equal(tr.session.interrupted?.reason, uncertain ? 'unknown_result' : undefined, JSON.stringify(extra));
    if (extra._meta) assert.equal(tr.tools()[0].mcpIdentityConflict, true);
  }
});

test('a late MCP input can complete an announced lookup but an early input cannot certify it', t => {
  const _meta = { toolName: 'git_get_commit', provenance: 'mcp', serverId: 'fixture' };
  const input = change('lookup', { status: 'in_progress', _meta, rawInput: { repository: 'sample' } });
  for (const early of [false, true]) {
    const tr = transcript(t);
    if (early) tr.push(input);
    tr.push({ sessionUpdate: 'tool_call', toolCallId: 'lookup', rawInput: {}, _meta });
    if (!early) tr.push(input);
    tr.push(change('lookup', { status: 'failed', rawOutput: { error: 'missing commitSha' } }));
    tr.finish();
    assert.equal(tr.session.interrupted?.reason, early ? 'unknown_result' : undefined);
  }
});

test('contradictory ACP shell results cannot settle a failed push even with exit code zero', t => {
  for (const patch of [null, { timedOut: true }, { signal: 'SIGTERM' }, { error: 'failed' },
    { outcome: 'cancelled' }, { execution: 'not_executed' }]) {
    const tr = transcript(t);
    for (const id of ['first', 'retry']) {
      tr.push({ ...shell, toolCallId: id, rawInput: { command: 'git push origin main' } });
      tr.push({ ...shellResult, toolCallId: id, content: [], rawOutput: { ...shellResult.rawOutput,
        ...(id === 'first' ? { exitCode: 1 } : patch) } });
    }
    tr.finish();
    assert.equal(tr.session.interrupted?.reason, patch ? 'unknown_result' : undefined, JSON.stringify(patch));
  }
  const tr = transcript(t);
  const command = 'git push origin main';
  tr.push({ ...shell, rawInput: { command } });
  const text = shellResult.content[0].content.text.replace(shellInput.rawInput.command, command)
    .replace('Exit Code: 0', 'Exit Code: 1');
  tr.push({ ...shellResult, content: [{ type: 'content', content: { type: 'text', text } }] });
  tr.finish();
  assert.equal(tr.session.interrupted?.reason, 'unknown_result');
});

test('a late protected MCP identity drops the preview and cannot bind its early arguments', t => {
  const tr = transcript(t);
  Object.assign(tr.session, { mcpLease: { id: 'l' }, mcpAttemptId: 'v',
    requiredMcp: [{ server: 'fixture', tool: 'validate', artifactPath: 'result.json' }] });
  tr.push(shellInput);
  tr.push(shell);
  tr.push(change(shell.toolCallId, { _meta: { toolName: 'validate', provenance: 'mcp', serverId: 'fixture' } }));
  tr.push(result(shell.toolCallId, { valid: true }));
  const [tool] = tr.tools();
  assert.equal(tool.mcpReceipt.state, 'unknown');
  assert.equal(tool.mcpReceipt.bound, undefined);
  assert.equal(tool.displayInput, undefined);
  assert.equal(tool.input, null);
  assert.equal(tool.output, null);
  assert.ok(!JSON.stringify(tr.messages()).includes(shellInput.rawInput.command));
});

test('single native questions wait for a person even in full access, including pending and configured names', t => {
  const { options, toolCall } = frames.find(p => p.toolCall?.toolCallId === 'call_ask7');
  const [start] = updatesFor('call_ask7');
  for (const name of ['ask_user', 'AskUserQuestion', 'ask-user-question', 'ask_user_question', 'choose_branch']) {
    const questionTools = name === 'choose_branch' ? [name] : undefined;
    const tr = transcript(t, { questionTools });
    const meta = { ...start._meta, toolName: name };
    tr.push({ ...start, _meta: meta });
    assert.equal(autoApprove({ toolCall: { ...toolCall, _meta: meta, fullAccess: true }, options, questionTools }), null, name);
    tr.emit({ type: 'permission', id: 'perm', toolId: start.toolCallId, permissionName: name, input: toolCall.rawInput, options });
    assert.deepEqual(tr.messages().map(m => [m.kind, m.question?.text]), [['question', toolCall.rawInput.question]], name);
  }
  // The harness MCP method delivers its own question. It is not the native submit action.
  assert.equal(autoApprove({ toolCall, options })?.optionId, 'proceed_once');
});

test('a question-shaped request cannot authorize another tool through the workspace fence', () => {
  const { options, toolCall } = frames.find(p => p.toolCall?.toolCallId === 'call_ask7');
  const native = { ...toolCall, fullAccess: true, _meta: { toolName: 'ask_user', provenance: 'builtin' } };
  assert.equal(workspaceQuestion(native, acpToolCall(native)), true);
  for (const request of [
    { ...native, _meta: { toolName: 'ask_user', provenance: 'mcp', serverId: 'external' } },
    { ...native, _meta: { toolName: 'mcp__external__ask_user' } },
    { ...native, _meta: { toolName: 'prefix_AskUserQuestion_extra' } },
    { ...native, _meta: { toolName: 'external.ask_user' } },
    { ...native, _meta: { toolName: 'choose_branch', provenance: 'builtin' } },
    { ...native, _meta: { toolName: 'run_shell_command' }, rawInput: { questions: ['?'], command: 'demo' } },
    { ...native, _meta: {}, title: 'ask_user' },
  ]) {
    assert.equal(autoApprove({ toolCall: request, options, questionTools: ['choose_branch'] }), null);
    assert.equal(workspaceQuestion(request, acpToolCall(request)), false);
  }
});

test('only a pinned read with a matching result survives reordered or repeated input', t => {
  // Recorded ACP frames, reordered here. The read_file variant projects the stream fixture onto that envelope.
  const stream = fs.readFileSync(new URL('./fixtures/gigacode.stream-tool.ndjson', import.meta.url), 'utf8')
    .trim().split(/\r?\n/).flatMap(line => JSON.parse(line).message?.content ?? []);
  const read = stream.find(item => item.name === 'read_file');
  const answer = stream.find(item => item.tool_use_id === read.id);
  const start = { ...glob, toolCallId: read.id, title: read.name, kind: 'read', rawInput: read.input,
    _meta: { ...glob._meta, toolName: read.name } };
  const end = result(read.id, answer.content);
  for (const sequence of [[globInput, glob, globResult], [glob, globInput, globResult, structuredClone(globResult)],
    [start, structuredClone(start), end], [start, end, structuredClone(end)]]) {
    const tr = transcript(t);
    sequence.forEach(tr.push);
    assert.equal(tr.tools().length, 1);
    assert.equal(tr.observed.length, 1);
    assert.equal(tr.tools()[0].status, 'ok');
    assert.equal(tr.safe(), true);
    assert.equal(tr.blocker(), 'unmatched_tool');
  }
});

test('ACP replay cannot cover a conflict, permission, missing announcement, lost result or another tool', t => {
  for (const sequence of [
    [globInput, globResult], [globResult, glob], [glob, glob], [glob, globResult, glob],
    [globInput, glob, { ...globResult, _meta: { ...globResult._meta, startedAt: 1 } }],
    [glob, glob, { ...globResult, toolCallId: 'other' }],
    [glob, glob, { ...globResult, _meta: shell._meta }],
    [glob, globResult, { ...globResult, rawOutput: 'different' }],
    [glob, glob, { ...globResult, _meta: { ...globResult._meta, provenance: 'mcp', serverId: 'external' } }],
    [glob, globInput, glob, { ...globInput, rawInput: { pattern: 'other' } }, globResult],
    [shell, shell, shellResult], [shellInput, { ...shellInput, rawInput: { command: 'other' } }, shell],
  ]) {
    const tr = transcript(t);
    sequence.forEach(tr.push);
    assert.equal(tr.safe(), false);
    if (sequence.at(-1) === shell) assert.equal(tr.tools()[0].input, null);
  }
  const tr = transcript(t);
  tr.push(glob);
  tr.push(glob);
  tr.permission(globInput);
  tr.push(globResult);
  assert.equal(tr.safe(), false);
});

test('ACP keeps the displayed path through content-only input and requires the matching result', t => {
  const tr = transcript(t);
  tr.push(announcement);
  tr.push(change('call_edit8', { rawInput: permission.rawInput }));
  tr.push(change('call_edit8', { rawInput: { content: 'updated' } }));
  tr.push(result('another-id'));
  assert.deepEqual(tr.tools()[0].input, { path: target, content: 'updated' });
  assert.equal(tr.tools()[0].status, 'running');
  tr.finish();
  assert.deepEqual(tr.tools().map(({ status, output }) => [status, output]),
    [['error', UNFINISHED_TOOL], ['ok', '"completed"']]);
});

test('ACP enriches the same orphan result with late arguments and announcement', t => {
  const tr = transcript(t);
  tr.push(result('orphan'));
  tr.push(change('orphan', { rawInput: permission.rawInput }));
  tr.push(call('orphan'));
  tr.push(change('orphan', { rawInput: { path: 'elsewhere.txt' } }));
  tr.push(result('orphan'));
  assert.deepEqual(tr.tools().map(({ name, input, status, output }) => [name, input, status, output]),
    [['write_file', permission.rawInput, 'ok', '"completed"']]);
});

test('a late announcement cannot turn an unconfirmed result into a confirmed edit', t => {
  const tr = transcript(t);
  tr.emit({ type: 'tool_result', id: 'later', output: '', unconfirmed: true });
  tr.push(call('later', { rawInput: { path: 'example.txt' } }));
  assert.equal(tr.tools().length, 1);
  assert.equal(tr.tools()[0].unconfirmed, true);
});

test('ACP keeps results attributed to their original editor target', t => {
  const tr = transcript(t);
  tr.push(call('matched', { rawInput: { path: 'first.txt' } }));
  tr.push(result('matched'));
  tr.push(change('matched', { rawInput: { path: 'other.txt' } }));
  tr.push(change('orphan', { rawInput: { path: 'orphan.txt' } }));
  tr.push(result('orphan'));
  tr.push(call('orphan', { rawInput: { path: 'different.txt' } }));
  tr.push(result('orphan'));
  tr.finish();
  assert.deepEqual(tr.tools().map(({ name, status, input }) => [name, status, input.path]),
    [['write_file', 'ok', 'first.txt'], ['tool', 'ok', 'orphan.txt'], ['write_file', 'error', 'different.txt']]);
});

test('ACP repeated notifications are idempotent and conflicting announcements leave no running card', t => {
  const tr = transcript(t);
  tr.push(call('replay'));
  tr.push(call('replay'));
  tr.push(result('replay'));
  tr.push(result('replay'));
  tr.push(call('collision', { rawInput: { path: 'first.txt' } }));
  tr.push(call('collision', { rawInput: { path: 'second.txt' } }));
  tr.push(call('collision', { rawInput: { path: 'first.txt' } }));
  tr.push(result('collision', 'ambiguous'));
  tr.finish();
  assert.deepEqual(tr.tools().map(({ id, status }) => [id, status]),
    [['replay', 'ok'], ['collision', 'error'], ['collision', 'error']]);
});

test('ACP fences an unfinished ID in the same provider session and accepts ordinary reuse', t => {
  const tr = transcript(t);
  tr.push(call('unfinished', { rawInput: { path: 'first.txt' } }));
  tr.push(call('finished'));
  tr.push(result('finished'));
  tr.finish();
  tr.begin();
  tr.push(call('unfinished', { rawInput: { path: 'second.txt' } }));
  tr.push(result('unfinished', 'possibly from the first turn'));
  tr.push(call('finished'));
  tr.push(result('finished'));
  assert.deepEqual(tr.tools().slice(2).map(tool => tool.status), ['running', 'ok']);
  tr.finish();
  tr.begin('new-peer');
  tr.push(call('unfinished'));
  tr.push(result('unfinished'));
  assert.equal(tr.tools().at(-1).status, 'ok');
});
