import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { failedMutation, mutationTool, pendingPullKeys, recordGitResult, recordedOptionRetry } from '../server/turn-mutations.js';
import { gitIn, makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';
import { createStore } from '../server/store.js';
import { createSessions, settledTool } from '../server/sessions.js';
import { loadConfig } from '../server/config.js';
import { startServer } from '../server/index.js';

const provider = fileURLToPath(new URL('./fixtures/git-retry.mjs', import.meta.url));
const failedCommit = ['git add -A && git commit -F - <<"EOF"\nОписание\nEOF', 1];
const commit = ['git add -A && git commit -F .git\\HARNESS_COMMIT_MSG.txt', 0];
const push = ['git push origin master', 0];
const status = ['git status --short --branch', 0];
test('command aliases flag a failed push but do not grant new ways to confirm its retry', () => {
  for (const name of ['bash', 'exec_command', 'execute', 'run_command']) {
    const failed = { tool: { name, status: 'error', input: { cmd: push[0] } } };
    assert.equal(mutationTool(failed.tool), true, name);
    assert.equal(mutationTool({ name, input: { command: status[0] } }), false, name);
    const turn = { tools: new Map([['failed', failed]]) };
    recordGitResult(turn, failed, true);
    const success = { tool: { ...failed.tool, id: 'later', status: 'ok', exitCode: 0 } };
    turn.tools.set('later', success);
    recordGitResult(turn, success, true);
    assert.equal(failedMutation(turn), failed.tool, name);
  }
});
const prTool = 'mcp__sourcecontrol__git_create_pull_request';
const opened = JSON.parse(readFileSync(new URL('./fixtures/sourcecontrol.git_create_pull_request.json', import.meta.url), 'utf8'));
const listed = JSON.parse(readFileSync(new URL('./fixtures/sourcecontrol.git_list_pull_requests.json', import.meta.url), 'utf8'));
const request = { project: 'PROJ', repository: 'demo-service', head: opened.head.name, base: opened.base.name, title: opened.title };

async function attempt(t, transport, steps, fixtures, initRepo = makeRepo, during) {
  const cwd = tmpDir();
  const gate = during && path.join(fixtures, 'finish');
  const agent = { launcher: 'mock', transport, command: [process.execPath, provider], env: {
    TEST_TOOL_STEPS: JSON.stringify(steps), TEST_INITIAL_PROMPT: 'Сохрани изменения', ...(gate && { TEST_FINISH_GATE: gate }),
  } };
  const h = await startTestServer({ agents: { fixture: agent }, recovery: { autoResume: true },
    ...(fixtures && { mcpServers: { sourcecontrol: { transport: 'stdio', command: process.execPath,
      env: { MOCK_MCP_LOG: path.join(fixtures, 'calls.log') },
      args: [fileURLToPath(new URL('../scripts/mock-mcp.js', import.meta.url)), '--fixtures', fixtures, '--server', 'sourcecontrol'] } } }),
  });
  t.after(async () => { await h.close(); rmrf(cwd); });
  if (fixtures) {
    initRepo(cwd);
    gitIn(cwd, 'remote', 'add', 'origin', 'ssh://git@code.example:7998/PROJ/demo-service.git');
    assert.equal((await h.api('POST', '/api/workspaces', { path: cwd })).status, 200);
  }
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
  const route = '/api/sessions/' + chat.id;
  const clientMessageId = 'test-commit-retry';
  const send = () => h.api('POST', route + '/messages', { text: 'Сохрани изменения', clientMessageId });
  assert.equal((await send()).status, 200);
  const state = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
  if (during) {
    await waitFor(async () => (await h.api('GET', route + '/messages')).body.some(m => m.tool?.status === 'error'));
    try { await during(h.api, route); } finally { writeFileSync(gate, 'done'); }
  }
  const session = await waitFor(async () => {
    const s = await state();
    return s.turnCount && !s.turnClosing && !s.executionQueued && s.status !== 'running' && s;
  });
  const messages = (await h.api('GET', route + '/messages')).body;
  const receipt = (await h.api('GET', route + '/delivery/' + clientMessageId)).body.receipt;
  assert.equal(messages.filter(m => m.tool).length, steps.length);
  assert.equal(messages.find(m => m.clientMessageId === clientMessageId)?.deliveryState, receipt.state);
  return { session, receipt, messages, state, send, api: h.api, server: h.srv };
}

for (const transport of ['acp', 'headless']) test(transport + ': a rejected commit lookup is not a failed write', async t => {
  const tool = 'mcp__sourcecontrol__git_get_commit';
  const { session, receipt, messages } = await attempt(t, transport, [
    [{ repository: 'sample' }, 1, tool, { error: 'missing commitSha' }],
    [{ repository: 'sample', commitSha: 'abc' }, 0, tool, { commitSha: 'abc' }],
    [{ repository: 'sample' }, 1, 'mcp__sourcecontrol__git_get_branch_protection', { error: '403' }],
  ]);
  assert.equal(session.interrupted?.reason, undefined);
  assert.equal(session.status, 'idle');
  assert.equal(receipt.state, 'completed');
  assert.deepEqual(messages.filter(m => m.tool).map(m => m.tool.status), ['error', 'ok', 'error']);
});

// A rejected status lookup followed by the corrected read and an empty CI list.
const statuses = 'mcp__sourcecontrol__git_list_commit_statuses';
const missingSha = readFileSync(new URL('./fixtures/gigacode.commit-status-arguments.txt', import.meta.url), 'utf8').trim();
const projectRef = { project: 'PROJ', repository: 'sample' };
const statusReads = [
  [projectRef, 1, statuses, missingSha],
  [{ ...projectRef, commitSha: 'a'.repeat(40) }, 0, statuses, { statuses: [], pagination: { total_items: 0 } }],
];

for (const transport of ['acp', 'headless']) test(transport + ': CI lookup refusal keeps the error but lets the next request run once', async t => {
  const { session, receipt, messages, state, api } = await attempt(t, transport, statusReads);
  const route = '/api/sessions/' + session.id;
  const next = { text: 'Проверь следующие ветки', deliveryMode: 'queue', clientMessageId: 'after-status' };
  const send = () => api('POST', route + '/messages', next);
  assert.equal((await send()).status, 200);
  assert.deepEqual(messages.filter(m => m.tool).map(m => m.tool.status), ['error', 'ok']);
  assert.equal(receipt.state, 'completed');
  assert.equal(session.interrupted?.reason, undefined);
  await waitFor(async () => (await api('GET', route + '/delivery/' + next.clientMessageId)).body.receipt?.state === 'completed');
  assert.equal((await send()).body.receipt.state, 'completed');
  const after = await state();
  assert.equal(after.turnCount, 2);
  assert.equal(after.queued, 0);
  assert.ok(!after.interrupted && !after.startBlocked);
  assert.equal((await api('GET', route + '/messages')).body.filter(m => m.clientMessageId === next.clientMessageId).length, 1);
});

// Captured from Git for Windows with transport restricted to a local repository.
const usageError = readFileSync(new URL('./fixtures/git.push-unknown-option.txt', import.meta.url), 'utf8');
const refspec = 'origin work/review:refs/heads/work/target';
const invalidPublish = 'git push --ff-only ' + refspec;
const invalidResult = { type: 'shell_result', version: 1, exitCode: 129, output: usageError, signal: null, truncated: false };

test('a command rejected by git push before dispatch never parks the next message', async t => {
  const { session, receipt, messages, state, api } = await attempt(t, 'acp', [
    [invalidPublish, 129, 'run_shell_command', invalidResult], ['git push ' + refspec, 0],
    ['git add -A && git commit -m "docs"', 0], ['git push ' + refspec, 0], status,
  ]);
  assert.equal(session.interrupted?.reason, undefined);
  assert.equal(receipt.state, 'completed');
  assert.equal(messages.filter(m => m.tool?.status === 'error').length, 1);
  const route = '/api/sessions/' + session.id;
  const next = { text: 'Проверь тесты', deliveryMode: 'queue', clientMessageId: 'after-option-error' };
  const send = () => api('POST', route + '/messages', next);
  assert.equal((await send()).status, 200);
  await waitFor(async () => (await api('GET', route + '/delivery/' + next.clientMessageId)).body.receipt?.state === 'completed');
  assert.equal((await send()).body.receipt.state, 'completed');
  assert.equal((await state()).turnCount, 2);
  assert.equal((await state()).queued, 0);
  assert.equal((await api('GET', route + '/messages')).body.filter(m => m.clientMessageId === next.clientMessageId).length, 1);
});

function oldPushRows(id) {
  const cmd = 'git push ' + refspec + ' && git ls-remote origin refs/heads/work/target refs/heads/develop';
  const base = { sessionId: id, turn: 3, at: 1, text: '' };
  const frame = (call, code, output) =>
    'Command: ' + call + '\nDirectory: project\nOutput: ' + output + '\nError: (none)\nExit Code: ' + code +
    '\nSignal: (none)\nProcess Group PGID: (none)';
  const step = (key, at, command, exitCode, output) => ({
    ...base, id: key, at, kind: 'tool', text: 'run_shell_command',
    tool: { id: key, name: 'run_shell_command', execution: true, input: { command, directory: 'project' },
      status: exitCode === 0 ? 'ok' : 'error', exitCode, durationMs: 120, output: frame(command, exitCode, output) },
  });
  return [
    { ...base, id: 'human', kind: 'user', text: 'Publish', from: 'user', clientMessageId: 'original-001', queueId: 'q-old', deliveryState: 'completed' },
    step('inspect', 5, 'git show HEAD:missing.md', 128, 'missing file'),
    step('denied', 201, invalidPublish, 129, usageError),
    step('corrected', 400, cmd, 0, 'updated'),
    step('docs', 800, 'git add docs.md && git commit -m "docs" && ' + cmd, 0, 'updated'),
    { ...base, id: 'done', kind: 'assistant', at: 1000, text: 'Finished' },
    { ...base, id: 'review', kind: 'system', systemInfo: 'operation-review', at: 1010 },
  ];
}

test('restart releases only confirmed option refusals and delivers the existing queued message once', { timeout: 30000 }, async t => {
  const dir = tmpDir();
  const config = loadConfig({ root: dir, configFile: fileURLToPath(new URL('../harness.config.json', import.meta.url)),
    dataDir: dir, overrides: { defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, recovery: { autoResume: true },
      agents: { mock: { transport: 'acp', modelsDiscovery: null, userHooks: false, command: [process.execPath, provider], env: { TEST_TOOL_STEPS: '[]' } } } } });
  let store, sessions;
  const start = () => {
    store = createStore(dir);
    sessions = createSessions({ store, config, bus: { send() {} }, getUrl: () => '', issueAgentToken: () => 'fixture' });
  };
  start();
  t.after(async () => { await sessions.close(); store.close(); rmrf(dir); });
  const cases = ['queued', 'empty', 'timeout', 'mismatch', 'extra', 'no-answer', 'lost', 'other-turn', 'unconfirmed', 'overlap',
    'unfinished', 'incomplete', 'stopped', 'receipt-stopped', 'duplicate', 'error-text'];
  const chats = new Map();
  for (const mode of cases) {
    const { id } = await sessions.create({ cwd: dir });
    chats.set(mode, id);
    const s = store.db.sessions.find(row => row.id === id);
    Object.assign(s, { transport: 'acp', turnCount: 3, status: 'error', errorKind: 'turn',
      lastAcpTurn: { turn: mode === 'other-turn' ? 2 : 3, stopReason: 'end_turn', toolCalls: 4 },
      interrupted: { at: 1010, reason: 'unknown_result', lastActivity: 'run_shell_command ' + invalidPublish } });
    const rows = oldPushRows(id);
    if (mode === 'timeout') rows[2].tool.output = 'connection lost';
    if (mode === 'mismatch') rows[3].tool.input.directory = 'elsewhere';
    if (mode === 'extra') rows[1].tool.input.command = 'git push origin other';
    if (mode === 'no-answer') rows[5].text = '';
    if (mode === 'overlap') rows[3].at = 260;
    if (mode === 'unconfirmed') rows[4].tool.unconfirmed = true;
    if (mode === 'unfinished') rows[4].tool = settledTool({ id: 'docs', name: 'write_file', status: 'running', input: { path: 'report.md' } });
    if (mode === 'incomplete') Object.assign(s, { incompleteTurn: 3, incompleteReason: 'file_arguments' });
    if (mode === 'stopped') rows[0].turnOutcome = 'stopped_by_user';
    if (mode === 'duplicate') rows[3].tool.output = rows[3].tool.output.replace('Error: (none)',
      'Error: (none)\nExit Code: 1\nSignal: SIGTERM\nProcess Group PGID: 1\nError: (none)');
    if (mode === 'error-text') rows[3].tool.output = rows[3].tool.output.replace('Error: (none)', 'Error: timeout');
    for (const m of rows) store.putMessage(id, m);
    (store.db.deliveryBySession ??= {})[id] = { 'm:original-001': {
      id: 'q-old', clientMessageId: 'original-001', state: mode === 'lost' ? 'unknown_delivery' : 'completed', at: 1,
    } };
    if (mode === 'receipt-stopped') store.db.deliveryBySession[id]['m:original-001'].turnOutcome = 'stopped_by_user';
    if (mode === 'queued') sessions.deliver(id, { from: 'user', clientMessageId: 'next-001', deliveryMode: 'queue', text: 'New work' });
  }
  await sessions.close(); store.close();
  start();
  await sessions.resumeRuns();
  const record = mode => store.db.sessions.find(row => row.id === chats.get(mode));
  assert.equal(record('empty').status, 'idle');
  assert.equal(record('empty').turnCount, 3);
  assert.ok(!record('queued').interrupted);
  for (const mode of cases.slice(2)) assert.equal(record(mode).interrupted?.reason, 'unknown_result', mode);
  const id = chats.get('queued');
  await waitFor(() => sessions.readDelivery(id, 'next-001')?.receipt.state === 'completed');
  assert.equal(record('queued').turnCount, 4);
  assert.equal(record('queued').queue.length, 0);
  assert.equal(store.messages(id).filter(m => m.clientMessageId === 'next-001').length, 1);
  assert.equal(store.messages(id).filter(m => m.tool?.id === 'denied' && m.tool.status === 'error').length, 1);
});

test('legacy push evidence is tied to a single branch, process and time interval', () => {
  const rows = oldPushRows('legacy');
  const replaceRetry = (from, to) => {
    const changed = structuredClone(rows);
    const retry = changed[3].tool;
    retry.input.command = retry.input.command.replace(from, to);
    retry.output = retry.output.replace(from, to);
    return changed;
  };
  assert.equal(recordedOptionRetry(rows), rows[2].tool);
  const base = replaceRetry('refs/heads/develop', 'refs/heads/release');
  assert.equal(recordedOptionRetry(base), base[2].tool);
  for (const [from, to] of [
    ['work/target', 'work/elsewhere'], ['work/review', 'work/mismatch'], ['origin', 'upstream'],
    ['git ls-remote origin', 'git ls-remote elsewhere'], ['refs/heads/develop', 'refs/heads/base || true'],
    ['refs/heads/develop', 'refs/heads/base && git push origin other'], ['git push', 'git push --dry-run'],
  ]) assert.equal(recordedOptionRetry(replaceRetry(from, to)), undefined, to);
  for (const [index, fields] of [[2, { output: 'unknown option' }], [2, { outputTruncated: true }],
    [2, { mcpIdentityConflict: true }], [3, { unconfirmed: true }], [3, { exitCode: 1 }],
    [3, { timedOut: true }], [4, { exitCode: 1 }], [4, { bgShell: { state: 'running' } }]]) {
    const changed = structuredClone(rows);
    Object.assign(changed[index].tool, fields);
    assert.equal(recordedOptionRetry(changed), undefined, JSON.stringify(fields));
  }
});

test('Git option errors need a matching standalone invocation and a complete usage receipt', () => {
  const trace = (command, result, patch = {}) => {
    const tool = { name: 'run_shell_command', status: 'error', exitCode: 129, input: { command }, ...patch };
    const m = { tool };
    const turn = { tools: new Map([['call', m]]) };
    recordGitResult(turn, m, true, undefined, result);
    return { tool, turn };
  };
  const { turn, tool } = trace(invalidPublish, invalidResult);
  assert.equal(failedMutation(turn), undefined);
  assert.equal(failedMutation(turn, false), tool);
  for (const [command, result = invalidResult, patch] of [
    ['git push ' + refspec], ['git push --other ' + refspec], ['git push origin main && ' + invalidPublish],
    [invalidPublish + ' || true'], ['git commit -m "git push --ff-only"'], [invalidPublish, { ...invalidResult, exitCode: 1 }],
    [invalidPublish, { ...invalidResult, output: 'fatal: connection lost' }],
    [invalidPublish, { ...invalidResult, output: 'remote: ' + usageError }],
    [invalidPublish, { ...invalidResult, timedOut: true }], [invalidPublish, { ...invalidResult, signal: 'SIGTERM' }],
    [invalidPublish, { ...invalidResult, execution: 'unknown' }], [invalidPublish, { ...invalidResult, truncated: true }],
    [invalidPublish, { ...invalidResult, outcome: 'timeout' }], [invalidPublish, { ...invalidResult, outcome: 'cancelled' }],
    [invalidPublish, { ...invalidResult, error: 'connection lost' }],
    [invalidPublish, invalidResult, { mcpIdentityConflict: true }], [invalidPublish, invalidResult, { unconfirmed: true }],
    [invalidPublish, invalidResult, { bgShell: { state: 'running' } }], [invalidPublish, invalidResult, { exitCode: 1 }],
  ]) {
    const rejected = trace(command, result, patch);
    assert.equal(failedMutation(rejected.turn), rejected.tool, command);
  }
  const real = { name: 'run_shell_command', status: 'error', input: { command: push[0] } };
  turn.tools.set('another', { tool: real });
  assert.equal(failedMutation(turn), real);
});

for (const transport of ['acp', 'headless']) test(transport + ': a final answer cannot release the queue past a push without a result', async t => {
  const { session, receipt, messages, state, api } = await attempt(t, transport, [...statusReads, [push[0], null]]);
  assert.equal(receipt.state, 'completed');
  assert.equal(session.interrupted?.reason, 'unknown_result');
  assert.ok(session.interrupted.lastActivity.includes('git push'));
  assert.equal(messages.filter(m => m.systemInfo === 'operation-review').length, 1);
  const route = '/api/sessions/' + session.id;
  const next = { text: 'Проверь следующую ветку', deliveryMode: 'queue', clientMessageId: 'after-incomplete-push' };
  assert.equal((await api('POST', route + '/messages', next)).body.receipt.state, 'queued');
  const waiting = await state();
  assert.equal(waiting.turnCount, 1);
  assert.equal(waiting.queue.length, 1);
  assert.equal(waiting.interrupted?.reason, 'unknown_result');
});

test('a rejected CI lookup cannot settle a separate push or a conflicting observation', () => {
  const cfg = { server: 'sourcecontrol' };
  for (const [patch, observation, accepted] of [
    [{}, undefined, true], [{ name: 'git_list_commit_statuses' }, { error: missingSha }, true],
    [{ mcpCall: null }], [{ mcpIdentityConflict: true }], [{ mcpCall: 'mcp__other__git_list_commit_statuses' }],
    [{ name: 'git_commit' }], [{ unconfirmed: true }], [{ input: { command: 'git push' } }],
    [{}, { execution: 'unknown' }], [{}, { timedOut: true }], [{ output: 'timeout' }],
  ]) {
    const tool = { id: 'list', status: 'error', name: statuses, mcpCall: statuses, input: projectRef, output: missingSha, ...patch };
    const message = { tool };
    const turn = { tools: new Map([[tool.id, message]]) };
    recordGitResult(turn, message, true, cfg, observation);
    assert.equal(failedMutation(turn), accepted ? undefined : tool);
    const write = { id: 'push', name: 'run_shell_command', status: 'error', input: { command: 'git push' } };
    turn.tools.set(write.id, { tool: write });
    assert.equal(failedMutation(turn), write);
  }
});

test('a read-like name alone cannot conceal a write or an uncertain outcome', () => {
  for (const name of ['git_get_commit', 'getCommit', 'readCommit', 'api.show_commit', 'mcp__other__get_push',
    'git_commit', 'push', 'commitChanges', 'git_get_commit_and_push', 'commit_get_commit',
    'get_or_create_pull_request', 'mcp__git__git_create_commit', 'git_commit_status']) {
    assert.equal(mutationTool({ name, status: 'error' }), true, name);
  }
  for (const uncertain of [{ unconfirmed: true }, { execution: true }, { mcpIdentityConflict: true },
    { status: 'running' }, { mcpCall: 'mcp__external__commit' }]) {
    assert.equal(mutationTool({ name: 'git_get_commit', status: 'error', ...uncertain }), true);
  }
});

test('only the resolved lookup on the configured provider, on the same recorded call, can close a read failure', () => {
  const server = 'repository';
  const name = 'mcp__repository__git_get_commit';
  const attempt = (patch, confirmed = true) => {
    const tool = { id: 'check', name, mcpCall: name, status: 'error', input: { repository: 'sample' },
      output: JSON.stringify({ error: 'missing commitSha' }), ...patch };
    const message = { tool };
    const turn = { tools: new Map([[tool.id, message]]) };
    recordGitResult(turn, message, confirmed, { server });
    return { tool, turn, message };
  };
  for (const spelling of [name, 'git_get_commit']) {
    const { turn, message, tool } = attempt({ name: spelling });
    assert.equal(failedMutation(turn), undefined);
    assert.equal(failedMutation(turn, false), tool);
    message.tool = { ...tool };
    assert.equal(failedMutation(turn), message.tool);
  }
  for (const patch of [{ mcpCall: null }, { mcpIdentityConflict: true }, { name: 'commit' }, { mcpCall: 'mcp__other__git_get_commit' },
    { mcpArtifact: true }, { timedOut: true }, { execution: true }, { unconfirmed: true }, { stillRunning: true },
    { input: { command: 'git push origin main' } }, { output: '{"execution":"unknown","timeout":true}' }]) {
    const { turn, tool } = attempt(patch);
    assert.equal(failedMutation(turn), tool, JSON.stringify(patch));
  }
  const missing = attempt({}, false);
  assert.equal(failedMutation(missing.turn), missing.tool);
  const lost = attempt({ name: 'git_push', status: 'ok', unconfirmed: true }, false);
  assert.equal(failedMutation(lost.turn), lost.tool);
});

test('use the Git subcommand, not a quoted filename or an option value, to detect writes', () => {
  const check = command => mutationTool({ name: 'run_shell_command', input: { command } });
  for (const line of ['git log --grep push', 'git show HEAD -- commit', 'git -C push status', 'git diff -- push',
    "git log --grep='git push'", 'git log --grep "git push"', 'echo "git push"', 'echo git push',
    'bash -c "echo hello" "git push"', 'git status && git log --grep=commit']) {
    assert.equal(check(line), false, line);
  }
  for (const line of ['git -C "a b" push', 'git -c color.ui=false commit -m "m"', 'cd /d x && git push',
    'git status && git push', 'cmd /c "git push"', 'git.exe --git-dir=x commit -m x', 'git --no-pager push',
    "git -c user.name='Foo Bar' commit -m x", "git --git-dir='.git' push origin main", 'cd /d C:\\repo & git commit -m "done"',
    'bash -lc "git -C app push"', 'pwsh -Command "cd repo; git commit -m update"', '"C:\\Git\\bin\\git.exe" push',
    'sudo -u deploy git -C app push', 'wsl.exe -- git push', 'bash -lc "git push" --', '(git push)',
    ['bash', '-c', 'git push', 'argument']]) {
    assert.equal(check(line), true, line);
  }
});

test('свежий список открытых PR снимает сомнение после ответа без второго хода или повторной записи', async t => {
  const fixtures = tmpDir();
  t.after(() => rmrf(fixtures));
  const save = pulls => writeFileSync(path.join(fixtures, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({ pulls }));
  const { session, api, state } = await attempt(t, 'acp', [[request, 1, prTool, { status: 409 }]], fixtures);
  const read = async () => {
    const r = await api('GET', '/api/prs?scope=all&refresh=1');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.errors, []);
    return r.body.items.map(p => p.index);
  };
  assert.equal(session.interrupted?.reason, 'unknown_result');
  save([{ ...opened, base: { name: 'release' } }]);
  assert.deepEqual(await read(), [opened.index]);
  assert.equal((await state()).interrupted?.reason, 'unknown_result');
  save([opened]);
  await api('GET', '/api/prs?scope=all');
  assert.equal((await state()).interrupted?.reason, 'unknown_result', 'a cache hit cannot settle an operation');
  assert.deepEqual(await read(), [opened.index]);
  const after = await state();
  assert.equal(after.turnCount, 1);
  assert.equal(after.status, 'idle');
  assert.ok(!after.interrupted);
  const log = (await api('GET', '/api/sessions/' + session.id + '/messages')).body;
  assert.equal(log.filter(m => m.tool).length, 1);
  assert.equal(log.find(m => m.tool).tool.status, 'error');
  assert.ok(!log.some(m => m.kind === 'system' && /Ход прервался|Инструмент сообщил об ошибке/.test(m.text)));
});

test('после перезапуска только свежий точный список PR закрывает сверку без повторной отправки', async t => {
  const fixtures = tmpDir();
  t.after(() => rmrf(fixtures));
  const { session, server, messages } = await attempt(t, 'acp', [[request, 1, prTool, { status: 409 }]], fixtures);
  assert.equal(session.interrupted?.reason, 'unknown_result');
  assert.equal(session.interrupted.pullReview, undefined, 'review proof is local to the Runtime');
  await server.close();
  const { dataDir, configFile } = server.config;
  const next = await startServer({ dataDir, configFile, configOverrides: server.config, port: 0 });
  try {
    const read = async route => {
      const r = await fetch(next.url + '/api/' + route, { headers: { 'x-harness-token': next.token } });
      assert.equal(r.status, 200);
      return r.json();
    };
    const current = async () => (await read('state')).sessions.find(s => s.id === session.id);
    const refresh = async pulls => {
      writeFileSync(path.join(fixtures, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({ pulls }));
      assert.deepEqual((await read('prs?scope=all&refresh=1')).errors, []);
    };
    assert.equal((await current()).interrupted?.reason, 'unknown_result');
    await refresh([{ ...opened, base: { name: 'other' } }]);
    assert.equal((await current()).interrupted?.reason, 'unknown_result');
    await refresh([opened, { ...opened, index: 563, html_url: opened.html_url.replace(/562$/, '563') }]);
    assert.equal((await current()).interrupted?.reason, 'unknown_result');
    const config = next.config.mcpServers.sourcecontrol;
    const args = config.args;
    config.args = [...args, '--changed-connection'];
    await refresh([opened]);
    assert.equal((await current()).interrupted?.reason, 'unknown_result', 'changed PR provider');
    config.args = args;
    await refresh([opened]);
    const after = await current();
    assert.equal(after.status, 'idle');
    assert.ok(!after.interrupted);
    assert.equal(after.turnCount, session.turnCount);
    const history = await read('sessions/' + session.id + '/messages');
    assert.deepEqual(history.map(m => m.id), messages.map(m => m.id));
    assert.equal(history.find(m => m.tool).tool.status, 'error');
  } finally { await next.close(); }
});

test('сверка PR не закрывает неизвестный результат другой команды со статусом ok', () => {
  const tool = { name: prTool, status: 'error', input: request, id: 'create' };
  const command = { name: 'run_shell_command', status: 'ok', input: { command: push[0] }, id: 'other', unconfirmed: true };
  const turn = { tools: new Map([[tool.id, { tool }], [command.id, { tool: command }]]) };
  recordGitResult(turn, { tool }, true);
  assert.equal(failedMutation(turn), command);
  assert.deepEqual(pendingPullKeys(turn), []);
});

test('подтверждённый отказ чтения не мешает сверке PR, неопределённая запись её блокирует', async t => {
  const fixtures = tmpDir();
  t.after(() => rmrf(fixtures));
  writeFileSync(path.join(fixtures, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({ pulls: [opened] }));
  for (const extra of [['git push origin other', 1], statusReads[0]]) {
    const { state, api } = await attempt(t, 'acp', [extra, [request, 1, prTool, { status: 409 }]], fixtures);
    assert.equal((await state()).interrupted?.reason, 'unknown_result');
    assert.equal((await api('GET', '/api/prs?scope=all&refresh=1')).body.items[0].index, opened.index);
    assert.equal((await state()).status, extra === statusReads[0] ? 'idle' : 'error');
  }
});

for (const [label, step] of [
  ['нет результата push', [push[0], null]],
  ['команда вернула ошибку', [push[0], 1]],
  ['создание PR отклонено', [request, 1, prTool, { status: 409 }]],
]) test('только предупреждение и новый ход без повтора — ' + label, async t => {
  const fixtures = tmpDir();
  t.after(() => rmrf(fixtures));
  const { session, state, api, messages } = await attempt(t, 'acp', [step], fixtures);
  const route = '/api/sessions/' + session.id;
  assert.equal(session.interrupted?.noticeOnly, true);
  assert.equal(messages.filter(m => m.kind === 'system' && m.text.startsWith('⚠')).length, 1);
  assert.equal(session.turnCount, 1);
  const next = { text: 'Внеси изменения в документацию', manualSend: true, clientMessageId: 'new-after-warning', deliveryMode: 'steer' };
  const send = () => api('POST', route + '/messages', next);
  const sent = await send();
  assert.equal(sent.status, 200);
  assert.notEqual(sent.body.wait, 'review');
  await waitFor(async () => (await api('GET', route + '/delivery/' + next.clientMessageId)).body.receipt.state === 'completed',
    { timeout: 5000, what: 'fresh turn after warning' });
  assert.equal((await send()).body.receipt.id, sent.body.receipt.id);
  const after = await state();
  assert.equal(after.turnCount, 2);
  assert.equal(after.queued, 0);
  assert.ok(!after.interrupted);
  const history = (await api('GET', route + '/messages')).body;
  assert.deepEqual(history.filter(m => m.kind === 'user').map(m => m.text), ['Сохрани изменения', next.text]);
  assert.equal(history.filter(m => m.tool).length, 1);
  assert.equal(history.at(-1).text, 'Принято без повтора');
});

test('явное уточнение во время хода доставляется один раз без повторного создания PR', async t => {
  const fixtures = tmpDir();
  t.after(() => rmrf(fixtures));
  writeFileSync(path.join(fixtures, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({ pulls: [opened] }));
  const next = { text: 'Проверь документацию', manualSend: true, clientMessageId: 'fresh-while-pending', deliveryMode: 'steer' };
  const { session, state, api } = await attempt(t, 'acp', [[request, 1, prTool, { status: 409 }]], fixtures,
    makeRepo, async (call, route) => {
      const sent = await call('POST', route + '/messages', next);
      assert.equal(sent.body.receipt.state, 'queued');
    });
  const route = '/api/sessions/' + session.id;
  await waitFor(async () => (await api('GET', route + '/delivery/' + next.clientMessageId)).body.receipt.state === 'completed',
    { timeout: 5000, what: 'undelivered clarification after warning' });
  assert.equal((await state()).turnCount, 2);
  const rows = (await api('GET', route + '/messages')).body;
  assert.equal(rows.filter(m => m.tool?.name === prTool).length, 1);
  assert.equal(rows.filter(m => m.clientMessageId === next.clientMessageId).length, 1);
});

test('список PR не снимает неопределённый результат другого действия и не запускает очередь', async t => {
  const fixtures = tmpDir();
  t.after(() => rmrf(fixtures));
  writeFileSync(path.join(fixtures, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({ pulls: [opened] }));
  for (const queued of [true, false]) {
    const steps = [[request, 1, prTool, { status: 409 }]];
    if (!queued) steps.unshift(['git push origin develop', 1]);
    const { session, state, api } = await attempt(t, 'headless', steps, fixtures);
    if (queued) await api('POST', '/api/sessions/' + session.id + '/messages', {
      clientMessageId: 'after-unknown-pr', text: 'Следующее сообщение',
    });
    const r = await api('GET', '/api/prs?scope=all&refresh=1');
    assert.equal(r.body.items[0].index, opened.index);
    const after = await state();
    assert.equal(after.turnCount, 1);
    assert.equal(after.interrupted?.reason, 'unknown_result');
    assert.equal(after.queued, queued ? 1 : 0);
  }
});

test('свежий список сверяет оставшийся PR после подтверждённого повтора в другой ветке', async t => {
  const fixtures = tmpDir();
  t.after(() => rmrf(fixtures));
  const another = { ...request, base: 'release' };
  const released = { ...opened, index: opened.index + 1, base: { name: another.base },
    html_url: opened.html_url.replace(/\d+$/, String(opened.index + 1)) };
  writeFileSync(path.join(fixtures, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({ pulls: [released] }));
  const { session, state, api, messages } = await attempt(t, 'acp', [
    [another, 1, prTool, { status: 409 }],
    [request, 1, prTool, { status: 409 }],
    [request, 0, prTool, opened],
  ], fixtures, cwd => gitIn(cwd, 'init', '-q'));
  assert.equal(messages.filter(m => m.tool).at(-1).tool.status, 'ok');
  assert.equal(session.interrupted?.reason, 'unknown_result');
  assert.match(session.interrupted.lastActivity, /release/);
  const { body } = await api('GET', '/api/prs?scope=all&refresh=1');
  assert.deepEqual(body.items.map(p => p.index), [released.index]);
  assert.equal((await state()).status, 'idle');
});

for (const transport of ['acp', 'headless']) {
  test('сверка двух веток PR оставляет блокировку для неопределённой попытки — ' + transport, async t => {
    const another = { ...request, base: 'release' };
    const { session, messages } = await attempt(t, transport, [
      [another, 1, prTool, { status: 504 }],
      [another, 0, prTool, { ...opened, base: { name: another.base } }],
      [request, 0, prTool, opened],
    ]);
    assert.equal(messages.filter(m => m.tool).at(-1).tool.status, 'ok');
    assert.equal(session.interrupted?.reason, 'unknown_result');
    assert.match(session.interrupted.lastActivity, /release/);
  });

  test('успешная оболочка с ошибкой PR в теле требует сверки — ' + transport, async t => {
    const { session } = await attempt(t, transport, [
      [request, 0, prTool, { status: 200, error: 'synthetic failure' }],
    ]);
    assert.equal(session.interrupted?.reason, 'unknown_result');
  });

  test('повтор ID и другая целевая ветка оставляют исходный PR на сверке — ' + transport, async t => {
    const another = { ...request, base: 'release' };
    const { session } = await attempt(t, transport, [
      [{ ...another, body: 'private-test-body' }, 1, prTool, { status: 409 }, 'reused'],
      [request, 0, prTool, opened, 'reused'],
    ]);
    assert.equal(session.interrupted?.reason, 'unknown_result');
    assert.match(session.interrupted.lastActivity, /release.*идентификатор вызова неоднозначен/);
    assert.doesNotMatch(session.interrupted.lastActivity, /private-test-body/);
  });

  test('успех PR с другими параметрами не подтверждает исходный вызов — ' + transport, async t => {
    const { session, messages } = await attempt(t, transport, [
      [{ ...request, body: 'first version' }, 1, prTool, { status: 409 }],
      [{ ...request, body: 'second version' }, 0, prTool, opened],
    ]);
    assert.equal(messages.filter(m => m.tool).at(-1).tool.status, 'ok');
    assert.equal(session.interrupted?.reason, 'unknown_result');
    assert.match(session.interrupted.lastActivity, /шаг 1/);
    assert.doesNotMatch(session.interrupted.lastActivity, /first version|second version/);
  });

  test('квитанция подтверждает повтор создания того же PR в одном ходе — ' + transport, async t => {
    const steps = [[request, 1, prTool, { status: 409 }], [request, 0, prTool, opened]];
    const { session, receipt, messages } = await attempt(t, transport, steps);
    assert.deepEqual(messages.filter(m => m.tool).map(m => m.tool.status), ['error', 'ok']);
    assert.equal(receipt.state, 'completed');
    assert.equal(session.status, 'idle');
    assert.ok(!session.interrupted);
    assert.equal(session.turnCount, 1);
  });

  test('успешный повтор commit после ошибки heredoc не требует восстановления — ' + transport, async t => {
    const steps = [failedCommit, [{ path: '.git\\HARNESS_COMMIT_MSG.txt' }, 0, 'write_file'], commit, push, status];
    const { session, receipt, messages, send, state } = await attempt(t, transport, steps);
    assert.deepEqual(messages.filter(m => m.tool).map(m => m.tool.status), ['error', 'ok', 'ok', 'ok', 'ok']);
    assert.equal(receipt.state, 'completed');
    assert.equal(session.status, 'idle');
    assert.ok(!session.interrupted && !session.acpRecovery && !session.startBlocked);
    assert.ok(!messages.some(m => m.text?.includes('Ход прервался')));
    assert.equal((await send()).body.receipt.state, 'completed');
    assert.equal((await state()).turnCount, 1);
  });

  test('третья попытка commit и push успешна в одном ходе — ' + transport, async t => {
    const steps = [failedCommit, ['git commit -F missing.txt', 128], commit, [push[0], 1], [push[0], 1], push, status];
    const { session, receipt, messages } = await attempt(t, transport, steps);
    assert.equal(session.turnCount, 1);
    assert.equal(session.status, 'idle');
    assert.equal(receipt.state, 'completed');
    assert.equal(messages.filter(m => m.tool?.status === 'error').length, 4);
    assert.ok(!session.interrupted && !session.acpRecovery && !session.startBlocked);
  });
}

test('успешный повтор push именно в ту же ветку закрывает ошибку', async t => {
  const { session, receipt } = await attempt(t, 'acp', [[push[0], 1], push, status]);
  assert.equal(receipt.state, 'completed');
  assert.ok(!session.interrupted);
});

for (const transport of ['acp', 'headless']) {
  test('Windows push after fetch/rebase settles the original attempt and preserves its history, ' + transport, async t => {
    const prefix = 'cd /d C:\\Projects\\billing && git ';
    const publish = prefix + 'push origin master 2>&1';
    const { session, receipt, messages, state, send } = await attempt(t, transport, [
      [prefix + 'commit -F note.txt', 0], [publish, 1], [prefix + 'fetch origin', 0],
      [prefix + 'rebase origin/master 2>&1', 0], [publish, 0], [prefix + 'status -sb', 0],
    ]);
    assert.equal(receipt.state, 'completed');
    assert.equal(messages.filter(m => m.tool?.status === 'error').length, 1);
    assert.equal(session.status, 'idle');
    assert.ok(!session.interrupted);
    assert.equal((await send()).body.receipt.state, 'completed');
    assert.equal((await state()).turnCount, 1);
  });

  test('delivery and effects are separate when push to another branch succeeds, ' + transport, async t => {
    const { session, receipt, send, state } = await attempt(t, transport, [[push[0], 1], ['git push origin another', 0], status]);
    assert.equal(receipt.state, 'completed');
    assert.equal(session.interrupted?.reason, 'unknown_result');
    assert.match(session.interrupted.lastActivity, /git push origin master/);
    assert.equal((await send()).body.receipt.state, 'completed');
    assert.equal((await state()).turnCount, 1);
  });
}

// Model actual call order separately from result order. No processes are started here.
function calls() {
  const turn = { tools: new Map() };
  const start = (command, input = {}, name = 'run_shell_command') => {
    const message = { tool: { id: String(turn.tools.size), name, input: { command, ...input }, status: 'running' } };
    turn.tools.set(message.tool.id, message);
    return (exitCode, fields = {}, confirmed = true) => {
      message.tool = { ...message.tool, status: exitCode ? 'error' : 'ok', exitCode, ...fields };
      recordGitResult(turn, message, confirmed);
      return message.tool;
    };
  };
  return { turn, start };
}

test('квитанция повтора проверяет каталог, ветку, режим и явное завершение команды', () => {
  for (const [command, input, code = 0, fields, confirmed] of [
    ['git status --short --branch'], ['git commit -m "fix"'], ['git push upstream master'], ['git push origin HEAD:another'],
    ['git -C other push origin master'], ['git push --dry-run origin master'], ['git push origin master || true'],
    ['echo git push origin master'], [push[0], { cwd: 'other' }], [push[0], { directory: 'other' }],
    [push[0], { background: true }], [push[0], {}, null], [push[0], {}, 0, { stillRunning: true }],
    [push[0], {}, 0, { bgShell: { state: 'running' } }], [push[0], {}, 0, {}, false],
  ]) {
    const { turn, start } = calls();
    const original = start(push[0])(1);
    start(command, input)(code, fields, confirmed);
    assert.equal(failedMutation(turn), original, command);
  }
});

test('Windows retry compares the actual directory and permits only a simple stderr merge', () => {
  const cd = 'cd /d "C:\\Мои проекты\\demo" && ';
  const cmd = cd + push[0];
  for (const [retry, settles] of [
    [cmd, true], [cmd + ' 2>&1', true], ['CD /D "C:\\Мои проекты\\demo" && git push origin master', true],
    [push[0], false], [cmd.replace('demo', 'another'), false], [cmd.replace('master', 'release'), false],
    [cmd + ' 2>&1 && echo ok', false], [cmd + ' > log', false], [cmd + ' | more', false],
    [cmd + ' --dry-run', false], [cmd.replace('&&', '&'), false], ['echo ' + cmd, false],
    [cd + 'git push --force origin master 2>&1', false],
  ]) {
    const { turn, start } = calls();
    const first = start(cmd + ' 2>&1')(1);
    start(retry)(0);
    assert.equal(failedMutation(turn), settles ? undefined : first, retry);
  }
  for (const unsafe of ['cd /d %FOLDER% && ', 'cd /d !ROOT! && ', 'cd /d "C:\\tmp" & ', 'cd /d .. && ']) {
    const { turn, start } = calls();
    const first = start(unsafe + push[0])(1);
    start(unsafe + push[0])(0);
    assert.equal(failedMutation(turn), first, unsafe);
  }
});

test('параллельный вызов не повторяет ошибку, а успешная команда не подтверждает оборванный ход', () => {
  const { turn, start } = calls();
  const fail = start('git commit -m "первая попытка"');
  const concurrent = start('git commit -m "параллельно"');
  const error = fail(1);
  concurrent(0);
  assert.equal(failedMutation(turn), error);
  start('git commit --amend -m "другая операция"')(0);
  assert.equal(failedMutation(turn), error);
  start(commit[0])(0);
  assert.equal(failedMutation(turn), undefined);
  assert.equal(failedMutation(turn, false), error);
  const later = start(push[0])(1);
  assert.equal(failedMutation(turn), later);
});

test('ошибка публикации и неясный результат внешнего сервиса сохраняются независимо от commit', () => {
  const { turn, start } = calls();
  const external = start('', { id: 'one' }, 'mcp__test__git_create_pull_request')(1);
  const rejected = start(push[0])(1);
  start(failedCommit[0])(1);
  start(commit[0])(0);
  assert.equal(failedMutation(turn), rejected);
  start(push[0])(0);
  assert.equal(failedMutation(turn), external);
});

test('число неудачных команд не ограничивает исправления агентом', () => {
  const { turn, start } = calls();
  for (let i = 0; i < 10; i++) start('git -C "project a" commit -F msg' + i)(1);
  start('git -C "project b" commit -m "fix"')(0);
  assert.ok(failedMutation(turn));
  start('git -C "project a" commit -m "fix"')(0);
  assert.equal(failedMutation(turn), undefined);
});

test('для PR важны адрес репозитория, обе ветки, источник, очерёдность и подтверждённый результат', () => {
  for (const [args, result, tool, confirmed = true] of [
    [{ base: 'release' }, opened], [{ head: 'another' }, opened], [{ repository: 'other' }, opened],
    [{ project: 'OTHER' }, opened], [{}, { ...opened, head: { name: 'another' } }],
    [{}, { ...opened, base: { name: 'release' } }], [{}, { ...opened, index: 111 }],
    [{}, { ...opened, html_url: opened.html_url.replace('demo-service', 'other') }],
    [{}, { ...opened, html_url: 'https://code.example/pulls/562' }],
    [{}, { ...opened, html_url: 'https://code.example/pulls/562?from=/PROJ/demo-service/pulls/562' }],
    [{}, { ...opened, state: 'closed' }], [{}, { ...opened, html_url: undefined }],
    [{}, { ...opened, isError: true }], [{}, { ...opened, repository: { slug: 'other' } }],
    [{}, 'Открыт PR #562'], [{}, opened, 'mcp__other__git_create_pull_request'], [{}, opened, prTool, false],
  ]) {
    const { turn, start } = calls();
    const first = start('', request, prTool)(1);
    start('', { ...request, ...args }, tool ?? prTool)(0, { output: JSON.stringify(result) }, confirmed);
    assert.equal(failedMutation(turn), first);
  }
  const { turn, start } = calls();
  const fail = start('', request, prTool);
  const parallel = start('', request, prTool);
  const error = fail(1);
  parallel(0, { output: JSON.stringify(opened) });
  assert.equal(failedMutation(turn), error);
  start('', request, prTool)(0, { mcpIdentityConflict: true, output: JSON.stringify(opened) });
  assert.equal(failedMutation(turn), error);
  start('', request, prTool)(0, { mcpCall: 'mcp__other__git_create_pull_request', output: JSON.stringify(opened) });
  assert.equal(failedMutation(turn), error);
  start('', request, prTool)(0, { output: JSON.stringify(opened) });
  assert.equal(failedMutation(turn), undefined);
  assert.equal(failedMutation(turn, false), error);
});

test('PR в develop не подтверждает PR в release, а обрыв не разрешает повтор отправки', () => {
  const { turn, start } = calls();
  const pending = start('', { ...request, base: 'release' }, prTool)(1);
  start('', request, prTool)(1);
  start('', request, prTool)(0, { output: JSON.stringify({ structuredContent: opened }) });
  assert.equal(failedMutation(turn), pending);
  start('', { ...request, base: 'release' }, prTool)(0, { output: JSON.stringify(opened) });
  assert.equal(failedMutation(turn), pending);
});

test('квитанция чтения списка подтверждает ровно один открытый PR без второго создания', () => {
  const { turn, start } = calls();
  const { project, repository } = request;
  const list = 'mcp__sourcecontrol__git_list_pull_requests';
  const response = { output: JSON.stringify(listed) };
  const args = { ...request, head: listed.pulls[0].head.name };
  const started = start('', { project, repository }, list);
  const first = start('', args, prTool)(1);
  started(0, response);
  assert.equal(failedMutation(turn), first, 'read started before the failure');
  for (const [input, data, confirmed = true] of [
    [{ project, repository: 'other' }, listed],
    [{ project, repository }, { pulls: [opened] }],
    [{ project, repository }, { pulls: [{ ...listed.pulls[0], state: 'merged' }] }],
    [{ project, repository }, { pulls: [...listed.pulls, ...listed.pulls] }],
    [{ project, repository }, listed, false],
  ]) {
    start('', input, list)(0, { output: JSON.stringify(data) }, confirmed);
    assert.equal(failedMutation(turn), first);
  }
  start('', { project, repository }, list)(0, response);
  assert.equal(failedMutation(turn), undefined);
  assert.equal(failedMutation(turn, false), first);
});

test('a commit read needs a definite refusal rather than an empty or ambiguous transport response', () => {
  const name = 'mcp__fixture__git_get_commit';
  for (const [output, rejected] of [
    [undefined, false], ['', false], ['{}', false], ['null', false], ['timeout', false],
    ['{"error":"timeout"}', false], ['{"code":"UNKNOWN_OUTCOME"}', false],
    ['{"execution":"not_executed","code":"INVALID_ARGUMENTS"}', true],
    ["params must have required property 'commitSha'", true], ['{"error":"missing commitSha"}', true],
  ]) {
    const tool = { id: 'lookup', name, mcpCall: name, status: 'error', input: { repository: 'sample' }, output };
    const message = { tool };
    const turn = { tools: new Map([[tool.id, message]]) };
    recordGitResult(turn, message, true, { server: 'fixture' });
    assert.equal(failedMutation(turn), rejected ? undefined : tool, output);
  }
});
