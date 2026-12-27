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
    if (url === acpUrl) return { ...result, source: String(result.source) + '\nexport { compressionTools, workspaceQuestion, externalPermissionTool };' };
    if (url !== sessionsUrl) return result;
    return { ...result, source: String(result.source).replace('  return api;',
      '  return { ...api, applyEvent, runtime, finishTurn, selfTurn, shellDone, planCheck, settledForContinuation };') };
  },
});
const { acpEvents, acpToolCall, autoApprove, compressionTools, workspaceQuestion, externalPermissionTool } = await import(acpUrl);
const { normalize } = await import('../server/launchers.js');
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
    begin, observed, session: s, runtime: r, hooks: api.hooks, messages: store.messages, api, db,
    idleUpdate: update => api.selfTurn(s.id, acpEvents(update)),
    shellDone: bgShell => api.shellDone(s, { turn: r.turn, tool: { bgShell } }),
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

test('a background wake redacts sensitive JVM options before shortening the command', t => {
  const tr = transcript(t);
  tr.runtime.running = true;
  tr.shellDone({ command: 'set "MAVEN_OPTS=-Djavax.net.ssl.trustStorePassword=synthetic" && mvn clean verify',
    state: 'failed', exitCode: 1, tail: 'Authorization: Bearer synthetic' });
  const [{ text }] = tr.session.shellWakes;
  assert.doesNotMatch(text, /synthetic/);
  assert.match(text, /mvn clean verify.*код выхода 1/);
  tr.runtime.running = false;
});

test('a shell wake distinguishes the shell exit from the individual steps', t => {
  const tr = transcript(t);
  tr.runtime.running = true;
  tr.shellDone({ command: 'mvn test > run.log 2>&1 & echo EXIT=%ERRORLEVEL%', state: 'completed', exitCode: 0 });
  assert.match(tr.session.shellWakes[0].text, /код выхода 0.*проверь.*журнал/i);
  tr.shellDone({ command: 'check | report', state: 'completed', exitCode: 0 });
  assert.match(tr.session.shellWakes.at(-1).text, /код выхода 0.*Код оболочки/);
  tr.runtime.running = false;
});

test('a wait reminder cannot strand queue mail after the plan closes its worker attempt', t => {
  const tr = transcript(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    tr.session.turnCount = tr.runtime.turn;
    tr.session.plan = { planId: 'p', nodeId: 'n1', attemptId: 'a' };
    let closed = false;
    tr.hooks.frozenPlanAttempt = () => closed;
    tr.runtime.running = true;
    tr.emit({ type: 'text', text: 'Жду результат проверки.' });
    tr.emit({ type: 'result', deliveryCompleted: true });
    tr.finish();
    assert.ok(tr.runtime.waitNudge);
    closed = true;
    t.mock.timers.tick(600000);
    assert.equal(tr.runtime.waitNudge, null);
    assert.deepEqual(tr.session.queue, []);
  } finally {
    t.mock.timers.reset();
  }
});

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

test('a permission refusal does not establish a path escape or grant access to workspace_ops', t => {
  for (const [name, available] of [['tool', false], ['tool', true], ['edit', false], ['edit', true]]) {
    const tr = transcript(t);
    tr.hooks.workspaceToolAllowed = (_, name) => available && name === 'workspace_ops';
    tr.push(call('edit-in-project', { status: 'in_progress', rawInput: { path: 'calc.py' },
      _meta: { toolName: 'edit', provenance: 'builtin' } }));
    tr.emit({ type: 'workspace_denied', id: 'edit-in-project', tool: name, external: false });
    const [tool] = tr.tools();
    assert.equal(tool.status, 'error');
    assert.doesNotMatch(tool.output, /за пределами|вне проекта|пользователь отменил/);
    assert.equal(tool.output.includes('workspace_ops'), available);
    if (available) assert.match(tool.output, /action="areas"/);
    tr.push(change('edit-in-project', { status: 'failed', rawOutput: 'User cancelled' }));
    assert.equal(tr.tools()[0].output, tool.output);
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

test('only explicit provider contradictions invalidate an existing MCP identity on either transport', t => {
  const capture = name => fs.readFileSync(new URL('./fixtures/' + name + '.ndjson', import.meta.url), 'utf8')
    .trim().split(/\r?\n/).map(JSON.parse);
  const [use, reply] = capture('gigacode.slash').filter(row =>
    row.message?.content?.some(block => (block.id ?? block.tool_use_id) === 'call_get_1'));
  const flat = capture('gemini.stream').find(row => row.type === 'tool_result' && row.status === 'error');
  const terminal = updatesFor('call_wrapper6').at(-1);
  const refusal = "params must have required property 'commitSha'";
  const input = { repository: 'sample' };
  // Recorded headless results have no _meta. Inject the recorded ACP identity fields only as negative checks.
  for (const transport of ['acp', 'headless', 'blocks']) {
    for (const method of ['git_get_commit', 'git_list_commit_statuses']) {
      const name = 'mcp__fixture__' + method;
      const meta = { ...terminal._meta, toolName: name, serverId: 'fixture' };
      for (const [_meta, conflict] of [
        [undefined, false], [{ toolName: method, provenance: 'mcp' }, false], [meta, false],
        [{ ...meta, toolName: 'other' }, true], [{ ...meta, serverId: 'other' }, true],
        [{ ...meta, provenance: 'builtin' }, true], [{ serverId: 'other' }, true],
      ]) {
        const tr = transcript(t);
        const emit = frame => normalize(frame).forEach(tr.emit);
        if (transport === 'acp') {
          tr.push({ sessionUpdate: 'tool_call', toolCallId: terminal.toolCallId, status: 'pending', rawInput: input, _meta: meta });
          tr.push({ ...terminal, status: 'failed', _meta, content: [{ type: 'content', content: { type: 'text', text: refusal } }] });
        } else {
          tr.session.transport = 'headless';
          if (transport === 'blocks') {
            emit({ ...use, message: { content: [{ ...use.message.content[0], name, input }] } });
            emit({ ...reply, message: { content: [{ ...reply.message.content[0], content: refusal, _meta }] } });
          } else {
            emit({ type: 'tool_use', tool_id: flat.tool_id, tool_name: name, parameters: input });
            emit({ ...flat, error: { ...flat.error, message: refusal }, _meta });
          }
        }
        tr.finish();
        const [tool] = tr.tools();
        const label = JSON.stringify({ transport, method, _meta });
        assert.equal(tool.mcpCall, name, label);
        assert.equal(!!tool.mcpIdentityConflict, conflict, label);
        assert.equal(tr.session.interrupted?.reason, conflict ? 'unknown_result' : undefined, label);
        for (const key of ['_meta', 'serverId', 'provenance', 'toolName']) assert.ok(!Object.hasOwn(tool, key), label);
      }
    }
  }
  const native = transcript(t);
  native.session.transport = 'headless';
  normalize({ type: 'tool_use', tool_id: flat.tool_id, tool_name: 'git_get_commit', parameters: input }).forEach(native.emit);
  normalize({ ...flat, error: { ...flat.error, message: refusal },
    _meta: { ...terminal._meta, serverId: 'fixture', toolName: 'git_get_commit' } }).forEach(native.emit);
  native.finish();
  assert.equal(native.tools()[0].mcpCall, undefined);
  assert.equal(native.session.interrupted?.reason, 'unknown_result');
});

test('a lead can reconcile a stale checklist once after a delivered answer or current team summary, without more commands', t => {
  for (const mode of ['answer', 'partial', 'summary', 'old summary', 'new question', 'decision', 'open card', 'unknown',
    'failed check', 'unsettled', 'updated', 'new request', 'clarification', 'unconfirmed answer', 'limit']) {
    const tr = transcript(t);
    const { session: s, runtime: r, api } = tr;
    s.turnCount = r.turn = 1;
    r.running = true;
    r.lastItems = [];
    const entries = [
      { content: 'Запустить чтение', status: 'completed' },
      { content: 'Дождаться отчётов', status: 'in_progress' },
      { content: 'Показать два вывода', status: 'pending' },
    ];
    tr.emit({ type: 'plan', entries });
    const q = api.openQuestion(s.id, 'Ждать оба отчёта?', []);
    const team = s.orchestrationPlan = { owner: s.id, id: 'team', revision: 2, settledAt: Date.now(),
      nodes: ['a', 'b'].map(id => ({ id, state: 'accepted' })) };
    tr.hooks.takeAnswer = () => true;
    api.answerQuestion(s.id, { questionId: q.id, expectedTurn: 1, answer: mode === 'clarification'
      ? 'Уточни, какой отчёт не получен.' : 'Заверши по двум отчётам, подведи итоги.' });
    assert.equal(s.planProgress.needsReview, true);
    if (mode === 'unconfirmed answer') q.question.answerDelivery = 'unknown_delivery';
    if (mode === 'open card') api.openQuestion(s.id, 'Какой проект выбрать?', []);
    if (mode === 'unknown') team.nodes[1].unknown = true;
    if (mode === 'failed check') team.nodes[0].mcpRequirements = [{ verdict: 'failed' }];
    if (mode === 'unsettled') team.settledAt = null;
    if (mode === 'updated') tr.emit({ type: 'plan', entries: entries.map(step => ({ ...step, status: 'completed' })) });
    if (mode.includes('summary') || mode === 'new request') {
      s.turnCount = r.turn = 2;
      r.lastItems = [mode === 'new request' ? { from: 'user', text: 'Уточни срок' }
        : { from: 'harness', report: true, clientMessageId: 'plan-summary-team-' + (mode === 'summary' ? 2 : 1) }];
    }
    tr.emit({ type: 'text', text: mode === 'new question' ? 'Нужны подробности?' :
      mode === 'decision' ? 'Жду вашего подтверждения.' : 'Итоги по обоим отчётам.', delta: true });
    tr.emit({ type: 'result', deliveryCompleted: true, turnLimit: mode === 'limit' });
    const eligible = mode === 'answer' || mode === 'summary' || mode === 'partial';
    assert.equal(s.queue.length, eligible ? 1 : 0, mode);
    assert.deepEqual(s.planOpen, mode === 'updated' ? [] : entries.slice(1).map(entry => entry.content), mode);
    if (!eligible) continue;
    const reminder = s.queue.shift();
    assert.equal(reminder.followThrough.review, true);
    assert.match(reminder.text, /todo_write/);
    assert.doesNotMatch(reminder.text, /Запустить чтение|Дождаться отчётов|Показать два вывода/);
    tr.begin();
    r.closedEarly = false;
    s.turnClosing = false;
    s.turnCount = r.turn;
    r.lastItems = [reminder];
    if (mode === 'summary') tr.emit({ type: 'plan', entries: entries.map(step => ({ ...step, status: 'completed' })) });
    if (mode === 'partial') tr.emit({ type: 'plan', entries: entries.map((step, i) => i === 1 ? { ...step, status: 'completed' } : step) });
    tr.emit({ type: 'text', text: 'Сверил.', delta: true });
    tr.emit({ type: 'result', deliveryCompleted: true });
    assert.equal(s.queue.length, 0);
    assert.equal(!!s.planProgress.needsReview, mode === 'answer');
    assert.equal(s.incompleteReason, { answer: 'plan_review', partial: 'plan_incomplete' }[mode]);
    assert.equal(s.planOpen.length, { answer: 2, partial: 1, summary: 0 }[mode]);
  }
});

test('a clean ACP answer can leave personal steps open without replaying the follow-up', t => {
  for (const mode of ['answer', 'tool failure', 'limit', 'error', 'no answer', 'missing report']) {
    const tr = transcript(t);
    const { session: s, runtime: r } = tr;
    s.turnCount = r.turn = 3;
    tr.emit({ type: 'plan', entries: [{ content: 'Check the remaining files', status: 'pending' }] });
    const progress = { revision: s.planProgress.revision, completed: 0, remaining: 1 };
    s.turnCount = r.turn = 4;
    r.running = true;
    r.lastItems = [{ id: 'follow-up', from: 'harness', followThrough: { progress, checks: [] } }];
    s.orchestrationPlan = { settledAt: 1, nodes: [1, 2, 3].map(id => ({ id: String(id), state: 'accepted' })) };
    if (mode === 'missing report') {
      s.plan = { attemptId: 'attempt' };
      s.autoReport = true;
    }
    tr.push({ ...glob, toolCallId: 'read' });
    tr.push(change('read', { status: mode === 'tool failure' ? 'failed' : 'completed', rawOutput: 'result' }));
    if (mode === 'error') tr.emit({ type: 'error', text: 'error' });
    if (mode !== 'no answer') tr.emit({ type: 'text', text: 'Report', delta: true });
    tr.emit({ type: 'result', deliveryCompleted: true, turnLimit: mode === 'limit' });
    assert.equal(s.incompleteTurn, 4, mode);
    assert.equal(s.incompleteReason, mode === 'answer' ? 'plan_incomplete' : undefined, mode);
    assert.deepEqual(s.planOpen, ['Check the remaining files']);
    assert.equal(s.queue.length, 0);
    assert.ok(s.orchestrationPlan.nodes.every(n => n.state === 'accepted'));
  }
});

test('a provider can run archive without an ACP request, keep the receipt and warn without retry', t => {
  for (const [command, warn] of [
    ['openspec archive ledger-net --skip-specs --no-validate --yes --json', true],
    ['openspec archive ledger-net -h', false], ['openspec archive ledger-net --help', false],
    ['openspec validate ledger-net --strict', false], ['git log --grep="openspec archive ledger-net"', false],
  ]) {
    const tr = transcript(t);
    tr.push({ ...shell, rawInput: { command } });
    tr.push({ ...shellResult, rawInput: { command } });
    assert.equal(tr.tools()[0].status, 'ok');
    assert.equal(tr.messages().some(m => m.kind === 'system' && m.text.includes('архивирование')), warn, command);
    assert.equal(tr.session.queue.length, 0);
  }
});

test('an archive approval belongs to the project in both shell arguments and the returned receipt', t => {
  const cwd = path.resolve('project');
  for (const [input, directory, warn] of [
    [{ directory: '.' }, cwd, false], [{ cwd }, '.', false], [{ directory: '../other' }, cwd, true],
    [{ working_directory: '../other' }, cwd, true], [{ dir_path: '../other' }, cwd, true], [{}, '../other', true],
  ]) {
    const tr = transcript(t);
    tr.session.cwd = cwd;
    tr.hooks.archiveAllowed = () => true;
    tr.push({ ...shell, rawInput: { command: 'openspec archive chosen --yes', ...input } });
    tr.push({ ...shellResult, rawOutput: { ...shellResult.rawOutput, directory } });
    assert.equal(tr.messages().some(m => m.kind === 'system' && m.text.includes('архивирование')), warn,
      JSON.stringify({ input, directory }));
  }
});

test('identity metadata alone cannot wake a chat or postpone the idle deadline', t => {
  const tr = transcript(t);
  const update = change('poll', { status: 'in_progress', _meta: { serverId: 'other' } });
  tr.session.status = 'idle';
  tr.idleUpdate(update);
  assert.equal(tr.session.status, 'idle');
  assert.equal(tr.messages().length, 0);
  tr.idleUpdate(call('poll', { _meta: { toolName: 'mcp__harness__plan_status', serverId: 'harness', provenance: 'mcp' } }));
  const timer = tr.runtime.selfTimer;
  tr.idleUpdate(update);
  assert.equal(tr.runtime.selfTimer, timer);
  assert.equal(tr.tools()[0].mcpIdentityConflict, true);
});

test('only the confirmed plan lookup in the same owner, revision and attempts links the earlier refusal', t => {
  const refusal = fs.readFileSync(new URL('./fixtures/gigacode.deferred-plan.txt', import.meta.url), 'utf8').trim();
  for (const mode of ['confirmed', 'no bridge', 'other owner', 'other plan', 'other attempt', 'new revision',
    'new attempt', 'new lease', 'unknown', 'conflict', 'late failure', 'unconfirmed', 'tool error', 'unrelated', 'other chat']) {
    const tr = transcript(t, { launcher: 'gigacode', transport: 'acp' });
    const { session: s, runtime: r, api } = tr;
    const node = { id: 'one', attemptId: 'original', attemptRevision: 1, sessionId: 'worker', state: 'accepted' };
    const plan = { id: 'plan', owner: s.id, revision: 1, settledAt: 123, nodes: [node] };
    tr.db.orchestrationPlans = { plan };
    s.orchestrationPlan = { ...plan };
    tr.hooks.workspaceToolAllowed = (_, name) => name === 'plan_status';
    tr.push(call('bridge', { title: 'ToolCall', kind: 'other', rawInput: {}, _meta: { toolName: 'tool_call', provenance: 'builtin' } }));
    tr.push(change('bridge', { status: 'failed', content: [{ type: 'text', text: refusal }] }));
    const refused = tr.messages().find(m => m.tool?.id === 'bridge');
    const planLookup = r.cur.deferredPlan;
    tr.begin();
    s.turnCount = r.turn;
    s.mcpLease = { id: 'lease', expiresAt: Date.now() + 60000 };
    Object.assign(r, { running: true, mcpActive: true, lastItems: [{ from: 'harness',
      afterRefusal: { sessionId: s.externalSessionId, planLookup } }] });
    const toolName = 'mcp__harness__plan_status';
    tr.push(call('read', { title: toolName, kind: 'other', rawInput: {}, _meta: { toolName, provenance: 'mcp', serverId: 'harness' } }));
    if (mode !== 'no bridge') api.reserveSteerReply(s.id, 'plan_status', {}, true);
    if (mode === 'new lease') s.mcpLease.id = 'replacement';
    const receipt = structuredClone({ ...plan, hasPlan: true });
    if (mode === 'other owner') receipt.owner = 'other';
    if (mode === 'other plan') receipt.id = 'unrelated';
    if (mode === 'other attempt') receipt.nodes[0].attemptId = 'previous';
    if (mode === 'unknown') receipt.nodes[0].unknown = true;
    if (mode === 'tool error') receipt.error = 'denied';
    tr.push(change('read', { status: 'completed', content: [{ type: 'text', text: JSON.stringify(receipt) }],
      ...(mode === 'conflict' && { _meta: { serverId: 'other' } }),
      ...(mode === 'unconfirmed' && { rawOutput: { execution: 'unknown' } }) }));
    if (mode === 'late failure') tr.push(change('read', { status: 'failed', rawOutput: 'late' }));
    if (mode === 'new revision') plan.revision = s.orchestrationPlan.revision = 2;
    if (mode === 'new attempt') node.attemptId = 'next';
    if (mode === 'unrelated') r.lastItems = [{ from: 'user' }];
    if (mode === 'other chat') refused.sessionId = 'other';
    api.finishTurn(s, { turn: r.turn, eventCount: 2, stderrTail: '', promptSent: true, sawResult: true,
      stopReason: 'end_turn', sessionId: s.externalSessionId });
    assert.equal(tr.tools()[1].planLookupFor, mode === 'confirmed' ? refused.id : undefined, mode);
    assert.equal(refused.tool.status, 'error');
  }
});

test('a wrapper title cannot suppress a failed call or override an earlier foreign server', t => {
  const [start, named] = updatesFor('call_wrapper6');
  const id = start.toolCallId, toolName = 'mcp__harness__worker_inspect';
  const title = 'worker_inspect (harness MCP Server): {}';
  const typed = { ...named, title, rawInput: {}, _meta: { ...named._meta, toolName } };
  for (const stage of ['title', 'other', 'normal', 'initial title']) {
    const tr = transcript(t);
    tr.push(stage === 'initial title' ? { ...start, title: toolName, _meta: undefined } : start);
    if (stage === 'other') tr.push(change(id, { status: 'in_progress', _meta: { serverId: 'other' } }));
    if (stage !== 'initial title') tr.push(stage === 'title' ? { ...typed, _meta: undefined } : typed);
    tr.push(change(id, { status: 'failed', rawOutput: 'rejected' }));
    const [tool] = tr.tools();
    assert.equal(tool.status, 'error');
    assert.equal(tool.mcpCall, undefined);
    assert.equal(tool.name === toolName && !tool.mcpIdentityConflict, stage === 'normal', stage);
  }
});

test('internal polls retain contrary provider metadata from every frame without certifying a call', t => {
  const [, frame] = updatesFor('call_wrapper6');
  const error = fs.readFileSync(new URL('./fixtures/gigacode.workspace-extra.txt', import.meta.url), 'utf8').trim();
  const headless = fs.readFileSync(new URL('./fixtures/gigacode.stream-tool.ndjson', import.meta.url), 'utf8')
    .trim().split(/\r?\n/).map(JSON.parse).find(row => row.message?.content?.some(block => block.type === 'tool_use'));
  const block = headless.message.content.find(b => b.type === 'tool_use');
  for (const method of ['worker_inspect', 'workspace_ops', 'plan_status']) {
    const name = 'mcp__harness__' + method;
    const good = { ...frame._meta, toolName: name };
    const other = { ...good, serverId: 'other' };
    for (const stage of ['matching', 'announcement', 'input', 'progress', 'metadata', 'result', 'builtin', 'headless', 'blocks']) {
      const tr = transcript(t);
      const id = 'poll';
      if (stage === 'blocks' || stage === 'headless') {
        tr.session.transport = 'headless';
        normalize(stage === 'blocks'
          ? { ...headless, message: { content: [{ ...block, id, name, input: {}, _meta: other }] } }
          : { type: 'tool_use', tool_id: id, tool_name: name, parameters: {}, _meta: other }).forEach(tr.emit);
        tr.emit({ type: 'tool_result', id, output: error, isError: true });
      } else {
        tr.push(call(id, { title: name, rawInput: {}, _meta: stage === 'announcement' ? other : good }));
        if (stage === 'input') tr.push(change(id, { status: 'in_progress', rawInput: { session_id: 'child' }, _meta: { serverId: 'other' } }));
        if (stage === 'progress' || stage === 'metadata') tr.push(change(id, { status: 'in_progress', _meta: { serverId: 'other' },
          ...(stage === 'progress' && { rawOutput: 'waiting' }) }));
        tr.push(change(id, { status: 'failed', rawOutput: error,
          _meta: stage === 'result' ? other : stage === 'builtin' ? { provenance: 'builtin' } : undefined }));
      }
      const [tool] = tr.tools();
      assert.equal(tool.status, 'error');
      assert.equal(tool.mcpCall, undefined);
      assert.equal(!!tool.mcpIdentityConflict, stage !== 'matching', method + ' ' + stage);
    }
  }
});

test('a completed team with failed inspection keeps the tool errors and distinguishes external calls', t => {
  for (const mode of ['inspect', 'external', 'conflict', 'unknown', 'write', 'server', 'provenance']) {
    const { session: s, runtime: r, emit, tools, push } = transcript(t);
    s.turnCount = r.turn = 1;
    emit({ type: 'plan', entries: [{ content: 'Review', status: 'pending' }] });
    s.planNudged = s.planOpen.join('\n');
    s.orchestrationPlan = { settledAt: 1, nodes: [{ id: 'task', state: 'accepted' }] };
    s.turnCount = r.turn = 4;
    r.running = true;
    r.lastItems = [{ id: 'follow-up', from: 'harness', followThrough: { progress: { revision: 1, completed: 0, remaining: 1 } } }];
    const name = mode === 'write' ? 'mcp__harness__workspace_ops' : 'mcp__harness__worker_inspect';
    const calls = ['mcp__harness__plan_status', 'mcp__harness__workspace_ops', name, name, name, 'mcp__harness__workspace_ops'];
    calls.forEach((tool, i) => {
      const id = String(i);
      const failed = i >= 2 && i <= 4;
      emit({ type: 'tool_call', id, name: tool, input: null,
        ...(failed && mode === 'external' && { mcpCall: 'mcp__external__worker_inspect' }) });
      if (failed && (mode === 'server' || mode === 'provenance')) {
        push(change(id, { status: 'failed', rawOutput: 'result', _meta: mode === 'server' ? { serverId: 'external' } : { provenance: 'builtin' } }));
      } else emit({ type: 'tool_result', id, isError: failed, output: 'result', unconfirmed: failed && mode === 'unknown' });
      if (failed && mode === 'conflict') tools().at(-1).mcpIdentityConflict = true;
    });
    emit({ type: 'text', text: 'Reply', delta: true });
    emit({ type: 'result', deliveryCompleted: true });
    assert.equal(s.incompleteReason, mode === 'inspect' ? 'turn_incomplete' : 'plan_blocked', mode);
    assert.equal(tools().filter(tool => tool.status === 'error').length, 3);
    if (mode === 'server' || mode === 'provenance') {
      assert.equal(tools().filter(tool => tool.mcpIdentityConflict).length, 3, 'a conflicting call must not disappear as an internal poll');
    }
    assert.equal(s.queue.length, 0);
  }
});

test('a provider-bound CI validator rejection can omit rawInput, a title or a timeout cannot certify it', t => {
  const toolName = 'mcp__fixture__git_list_commit_statuses';
  const error = fs.readFileSync(new URL('./fixtures/gigacode.commit-status-arguments.txt', import.meta.url), 'utf8').trim();
  for (const [announcement, reason, blocked] of [
    [{ _meta: { toolName } }, error, false],
    [{ _meta: { toolName } }, 'timeout', true],
    [{ title: toolName }, error, true],
    [{ _meta: { toolName }, rawInput: { commitSha: 'present' } }, error, true],
    [{ _meta: { toolName }, rawInput: { command: 'git push' } }, error, true],
  ]) {
    const tr = transcript(t);
    tr.push({ sessionUpdate: 'tool_call', toolCallId: 'list', ...announcement });
    tr.push(change('list', { status: 'failed', content: [{ type: 'content', content: { type: 'text', text: reason } }] }));
    tr.push({ sessionUpdate: 'tool_call', toolCallId: 'retry', _meta: { toolName } });
    tr.push(result('retry', { statuses: [], pagination: { total_items: 0 } }));
    tr.finish();
    assert.deepEqual(tr.tools().map(tool => tool.status), ['error', 'ok']);
    if (!announcement.rawInput) assert.equal(tr.tools()[0].input, null);
    assert.equal(tr.session.interrupted?.reason, blocked ? 'unknown_result' : undefined, reason);
  }
});

test('a late CI identity from an ACP wrapper can prove a refusal without a lease, but a conflicting result revokes it', t => {
  const toolName = 'mcp__fixture__git_list_commit_statuses';
  const [start] = updatesFor('call_wrapper6');
  const text = fs.readFileSync(new URL('./fixtures/gigacode.commit-status-arguments.txt', import.meta.url), 'utf8').trim();
  const unknown = { type: 'content', content: { type: 'text', text: JSON.stringify({ execution: 'unknown', timedOut: true }) } };
  for (const [mode, late] of [['schema'], ['veto'], ['schema', { rawOutput: { timedOut: true } }],
    ['schema', { content: [unknown] }], ['veto', { content: [unknown] }],
    ['schema', { rawOutput: 'timeout' }], ['veto', { rawOutput: 'timeout' }],
    ['veto', { content: [{ type: 'content', content: { type: 'text', text: 'cancelled' } }, unknown] }],
    ['schema', { _meta: { serverId: 'other' } }], ['veto', { rawOutput: { execution: 'unknown' } }]]) {
    const tr = transcript(t);
    tr.push(start);
    const id = start.toolCallId;
    assert.equal(tr.tools()[0].mcpCall, undefined);
    if (mode === 'veto') tr.emit({ type: 'workspace_denied', id, tool: toolName, external: true });
    tr.push(change(id, { status: 'failed', _meta: { toolName, provenance: 'mcp', serverId: 'fixture' },
      content: [{ type: 'content', content: { type: 'text', text: mode === 'schema' ? text : 'cancelled' } }] }));
    if (late) {
      tr.push(change(id, { status: 'failed', ...late }));
      tr.push(change(id, { status: 'failed', title: 'mcp__fixture__list_files', rawOutput: 'cancelled' }));
    }
    tr.push({ sessionUpdate: 'tool_call', toolCallId: 'retry', _meta: { toolName } });
    tr.push(result('retry', { statuses: [], pagination: { total_items: 0 } }));
    tr.finish();
    assert.equal(tr.tools()[0].status, 'error');
    assert.equal(tr.tools()[0].name, toolName);
    assert.equal(tr.tools()[0].mcpCall, toolName);
    assert.equal(tr.tools()[0].id, id);
    assert.equal(tr.tools()[0].input, null);
    assert.equal(tr.session.interrupted?.reason, late ? 'unknown_result' : undefined, JSON.stringify({ mode, late }));
    assert.equal(tr.tools()[0].evidenceLease, undefined);
  }
});

test('only a same-turn external permission veto can precede the ACP wrapper announcement', t => {
  const [start] = updatesFor('call_wrapper6');
  const id = start.toolCallId;
  const toolName = 'mcp__fixture__git_list_commit_statuses';
  const request = frames.find(p => p.toolCall?.toolCallId === id).toolCall;
  const external = externalPermissionTool(new Map(), { ...request, _meta: { toolName } });
  assert.equal(external.name, toolName);
  for (const mode of ['veto', 'native', 'older turn', 'other id', 'other server', 'timeout', 'success', 'push', 'approved']) {
    const tr = transcript(t);
    if (mode === 'approved') tr.emit({ type: 'permission_auto', toolId: id, tool: toolName });
    tr.emit({ type: 'workspace_denied', id: mode === 'other id' ? 'other' : id, tool: external.name, external: mode !== 'native' });
    if (mode === 'older turn') tr.begin();
    tr.push(start);
    const _meta = { toolName, provenance: 'mcp', serverId: 'fixture' };
    tr.push(change(id, { status: 'failed', _meta, rawOutput: 'cancelled' }));
    if (mode === 'timeout') tr.push(change(id, { status: 'failed', rawOutput: { timedOut: true } }));
    if (mode === 'success') tr.push(result(id));
    if (mode === 'other server') tr.push(change(id, { status: 'failed', _meta: { serverId: 'other' } }));
    if (mode === 'push') tr.push({ ...shell, toolCallId: 'write', rawInput: { command: 'git push origin main' } });
    tr.push(change(id, { status: 'failed', _meta, rawOutput: 'cancelled' }));
    tr.finish();
    assert.equal(tr.tools()[0].input, null);
    assert.equal(tr.session.interrupted?.reason, mode === 'veto' ? undefined : 'unknown_result', mode);
  }
});

test('a completed ACP prompt does not settle a pending write or undo a pre-dispatch cancellation', t => {
  for (const [command, mode, blocked] of [
    ['git push origin main', 'pending', true], ['git commit -m example', 'pending', true],
    ['git status', 'pending', false], ['git push origin main', 'cancelled', false],
    ['git push origin main', 'stopped', true], ['git push origin main', 'failed', true],
  ]) {
    const tr = transcript(t);
    tr.push({ ...shell, rawInput: { command } });
    if (mode === 'cancelled') {
      tr.emit({ type: 'permission', id: 'p', toolId: shell.toolCallId, tool: 'run_shell_command', input: { command }, options: [] });
      tr.emit({ type: 'permission_cancelled' });
    }
    if (mode === 'failed') tr.push(change(shell.toolCallId, { status: 'failed' }));
    tr.finish(mode === 'stopped');
    assert.equal(tr.session.interrupted?.reason, blocked ? 'unknown_result' : undefined, command + ' ' + mode);
  }
  const tr = transcript(t);
  tr.push({ sessionUpdate: 'tool_call', toolCallId: 'read', _meta: { toolName: 'mcp__fixture__git_get_commit' } });
  tr.finish();
  assert.equal(tr.session.interrupted, undefined);
});

test('a local ACP veto of a status read needs no reconciliation, even with a late rejection', t => {
  const toolName = 'git_list_commit_statuses';
  const qualified = 'mcp__fixture__' + toolName;
  for (const [tool, external, followup, blocked] of [
    [qualified, true, null, false],
    [qualified, true, { status: 'failed', rawOutput: 'cancelled' }, false],
    [qualified, true, { status: 'failed', rawOutput: { execution: 'unknown' } }, true],
    [qualified, true, { status: 'completed', rawOutput: { ok: true } }, true],
    [qualified, false, null, true],
    ['mcp__other__' + toolName, true, null, true],
  ]) {
    const tr = transcript(t);
    tr.push({ sessionUpdate: 'tool_call', toolCallId: 'ci', _meta: { toolName, serverId: 'fixture', provenance: 'mcp' },
      rawInput: { project: 'PROJ', repository: 'sample', commitSha: 'b'.repeat(40) } });
    tr.emit({ type: 'workspace_denied', id: 'ci', tool, external });
    if (followup) tr.push(change('ci', followup));
    tr.finish();
    assert.equal(tr.tools()[0].status, 'error');
    assert.equal(tr.session.interrupted?.reason, blocked ? 'unknown_result' : undefined, JSON.stringify(followup));
    assert.equal(tr.messages().some(m => m.kind === 'system' && m.text.includes('Инструмент сообщил об ошибке')), blocked);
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

// Use the same instrumented session runtime as the ACP transcript tests.
const { createOrchestration } = await import('../server/orchestration.js');
const { createStore } = await import('../server/store.js');
const { spawnSync } = await import('node:child_process');
const { setImmediate: afterProbe } = await import('node:timers/promises');

function quietWorker(t, { command, session, pid = process.pid, waitingFor } = {}) {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-watch-'));
  const config = { root, agents: { fixture: { launcher: 'mock' } }, git: {}, orchestration: {}, session };
  const bus = { send() {} };
  const store = createStore(root);
  const sessions = createSessions({ config, store, bus });
  sessions.pauseExecution(true);
  const orch = createOrchestration({ config, store, sessions, bus, tasks: { find() {}, list: () => [] } });
  t.after(async () => { orch.closeWaits(); await sessions.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const owner = { id: 'lead', role: 'coordinator', status: 'idle', kind: 'chat', agent: 'fixture', cwd: root, turnCount: 1, queue: [] };
  const worker = { ...owner, id: 'worker', parentId: 'lead', role: 'worker', queue: [], status: 'running',
    turnStartedAt: now, lastEventAt: now, pid, pidStartedAt: now, awaitedBy: 'lead', waitingFor,
    lastEventKind: command ? 'tool_running' : 'thinking' };
  store.db.sessions.push(owner, worker);
  const h = { owner, sessions, store, orch };
  const r = h.sessions.runtime(worker.id);
  Object.assign(r, { running: true, turn: 1, handle: { pid, detach() {} } });
  if (command) r.cur = { tools: new Map([['x', { tool: { status: 'running', name: 'run_shell_command',
    input: { command: 'secret-command' } } }]]) };
  const tick = async ms => {
    // Let each scheduled probe settle before advancing to the next sweep.
    for (let left = ms; left > 0; left -= 15000) {
      t.mock.timers.tick(Math.min(left, 15000));
      await afterProbe();
    }
  };
  return { h, worker, r, tick };
}

for (const command of [false, true]) test('quiet worker wakes its waiting lead once, ' + (command ? 'command' : 'model'), async t => {
  const { h, worker, tick } = quietWorker(t, { command });
  await tick(60000);
  assert.equal(worker.workerLiveness?.state, 'verified_running');
  await tick((command ? 14 : 9) * 60000 - 1);
  assert.equal(h.owner.queue.length, 0);
  await tick(1);
  const alert = h.owner.queue[0];
  assert.equal(h.owner.queue.length, 1);
  assert.equal(alert.agentMessage.status, 'stall');
  assert.match(alert.text, /worker_inspect.*session_id.*worker/);
  assert.doesNotMatch(alert.text, /secret-command/);
  assert.equal(worker.awaitedBy, null);
  assert.equal(worker.askedParent, true);
  assert.equal(worker.status, 'running');
  assert.equal(!!worker.stalled, !command);
  assert.ok(!worker.report);
  await tick(1800000);
  assert.equal(h.owner.queue.length, 1);
  assert.equal(h.store.db.sessions.length, 2);
});

function supervisedPlan(h, worker) {
  const node = { id: 'step', sessionId: worker.id, workspaceId: 'ws', state: 'verifying', attemptId: 'first', attemptRevision: 1 };
  const plan = { id: 'plan', owner: h.owner.id, revision: 1, nodes: [node] };
  h.store.db.orchestrationPlans[plan.id] = plan;
  h.owner.orchestrationPlan = plan;
  worker.workspaceId = node.workspaceId;
  worker.plan = { planId: plan.id, nodeId: node.id, attemptId: node.attemptId, revision: 1 };
  return node;
}

test('a command finishing before end_turn delivers the pending result before any report reminder', async t => {
  const { h, worker, r } = quietWorker(t, { command: true });
  const node = supervisedPlan(h, worker);
  node.state = 'running';
  worker.autoReport = true;
  worker.status = 'idle';
  worker.pid = null;
  r.running = false;
  Object.assign(r.cur.tools.get('x').tool, { status: 'ok', bgShell: { state: 'completed', exitCode: 0 } });
  const ask = () => h.sessions.planCheck(worker, { status: 'idle', res: { sawResult: true }, cleanWorkflowResult: true, r });
  worker.shellWakes = [{ attemptId: worker.plan.attemptId, during: true, at: Date.now(), text: 'result' }];
  ask();
  assert.equal(worker.queue.length, 0, 'do not pre-empt the ready result');
  worker.shellWakes[0].attemptId = 'retired';
  ask();
  assert.ok(worker.queue[0]?.followThrough, 'an unrelated old attempt cannot suppress an eligible reminder');
});

test('a report from the previous round does not hide a quiet plan rework turn', async t => {
  const { h, worker, r, tick } = quietWorker(t, { command: true });
  supervisedPlan(h, worker);
  worker.turnCount = r.turn = 2;
  worker.report = { status: 'done', turn: 1, summary: 'first round' };
  await tick(900000);
  assert.equal(worker.workerLiveness?.state, 'verified_running');
  assert.equal(h.owner.queue[0]?.agentMessage.expectedTurn, 2);
  assert.equal(worker.report.turn, 1);
  await assert.rejects(h.orch.call('send_message', { to: worker.id, body: 'retask' }, h.owner.id, true), { status: 409 });
  assert.equal(worker.queue.length, 0);
  await tick(900000);
  assert.equal(h.owner.queue.length, 1);
});

for (const mode of ['stop', 'replacement', 'owner', 'result', 'current']) test('queued worker checkpoint at admission: ' + mode, async t => {
  const { h, worker, r, tick } = quietWorker(t, { command: true });
  const node = supervisedPlan(h, worker);
  await tick(900000);
  const { clientMessageId } = h.owner.queue[0];
  if (mode === 'stop') {
    r.handle.stop = () => {};
    h.sessions.stop(worker.id, { byUser: true });
  }
  if (mode === 'replacement') node.attemptId = worker.plan.attemptId = 'second';
  if (mode === 'owner') worker.parentId = 'other';
  if (mode === 'result') {
    r.cur.subTools = new Map();
    h.sessions.applyEvent(worker, { type: 'tool_result', id: 'x', output: 'finished', isError: false });
  }
  // Admission stays paused. A parallel report requests a fresh queue selection.
  h.sessions.deliver(h.owner.id, { from: 'harness', text: 'summary', report: true, internalDeliveryId: 'plan-summary' });
  await afterProbe();
  assert.equal(h.sessions.readDelivery(h.owner.id, clientMessageId).receipt.state, mode === 'current' ? 'queued' : 'cancelled');
  assert.equal(h.sessions.readDelivery(h.owner.id, 'plan-summary').receipt.state, 'queued');
  assert.deepEqual(h.owner.queue.map(m => m.clientMessageId), mode === 'current' ? [clientMessageId, 'plan-summary'] : ['plan-summary']);
  assert.equal(h.owner.turnCount, 1);
});

test('a late report prevents a queued checkpoint from entering the active MCP reply', async t => {
  const { h, worker, tick } = quietWorker(t, { command: true });
  const lead = h.sessions.runtime(h.owner.id);
  Object.assign(h.owner, { status: 'running', mcpLease: { id: 'lease', expiresAt: Date.now() + 1800000 } });
  const call = { id: 'a', name: 'mcp__harness__whoami', status: 'running', input: {} };
  Object.assign(lead, { running: true, mcpActive: true, cur: { tools: new Map([[call.id, { tool: call }]]) } });
  await tick(900000);
  const checkpoint = h.owner.queue[0];
  assert.equal(checkpoint.inBandTurn, lead.turn);
  worker.report = { status: 'done', turn: worker.turnCount };
  assert.equal(h.sessions.reserveSteerReply(h.owner.id, 'whoami', {}, true), null);
  assert.equal(h.sessions.readDelivery(h.owner.id, checkpoint.clientMessageId).receipt.state, 'cancelled');
});

test('a disappeared process during a tool call prompts inspection without restarting the write', async t => {
  const pid = spawnSync(process.execPath, ['-e', '']).pid;
  assert.ok(pid > 0);
  const { h, worker, tick } = quietWorker(t, { command: true, pid });
  await tick(60000);
  assert.equal(worker.workerLiveness?.state, 'lost');
  assert.equal(h.owner.queue.length, 1);
  assert.match(h.owner.queue[0].text, /не найден/);
  assert.equal(worker.status, 'running');
  assert.ok(!worker.stalled && !worker.report && !worker.revive);
  assert.equal(h.store.db.sessions.length, 2);
});

test('no wake on a pending question or a retired attempt after stop', async t => {
  const { h, worker, r, tick } = quietWorker(t, { waitingFor: 'answer' });
  await tick(1800000);
  assert.equal(h.owner.queue.length, 0);
  worker.waitingFor = null;
  worker.lastEventAt = Date.now();
  t.mock.timers.tick(900000);
  r.turn++;
  worker.turnCount++;
  worker.status = 'stopped';
  await afterProbe();
  assert.equal(h.owner.queue.length, 0);
  assert.equal(worker.workerLiveness, undefined);
});

test('disabled wake still permits checking a worker without starting another turn', async t => {
  const { h, worker, tick } = quietWorker(t, { session: { revive: { stallWakeMin: 0 } } });
  await tick(1800000);
  assert.equal(worker.workerLiveness?.state, 'verified_running');
  assert.equal(h.owner.queue.length, 0);
  assert.equal(worker.awaitedBy, 'lead');
  assert.equal(h.store.db.notifications.length, 0);
});
