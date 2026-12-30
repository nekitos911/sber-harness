import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const cliEntry = fileURLToPath(new URL('./fixtures/acp-external-permission.mjs', import.meta.url));

async function exercise(t, directive, env = {}, { enabled = false, queue = false, project = false, followThrough = true } = {}) {
  const root = tmpDir();
  makeRepo(path.join(root, 'repo'));
  const shim = path.join(root, 'fixture.cmd');
  const log = path.join(root, 'prompts.jsonl');
  const gate = path.join(root, 'continue');
  const userSettingsPath = path.join(root, 'profile.json');
  fs.writeFileSync(userSettingsPath, JSON.stringify({
    mcpServers: env.MOCK_PR_ARGUMENTS ? { sourcecontrol: { command: process.execPath, args: ['--version'] } }
      : enabled ? { fixture: { command: process.execPath, args: ['--version'] } } : {},
    ...(directive === '#local-permission' && { tools: { exclude: ['run_shell_command'] } }),
  }));
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const h = await startTestServer({ workspaces: { root, repos: ['repo'] }, recovery: { autoResume: true },
    orchestration: { smartFeatures: { followThrough } },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry, isolatedHome: true,
      modelsDiscovery: null, transport: 'acp', approvalMode: 'auto', approvalModes: ['auto', 'default', 'plan'],
      ...(env.MOCK_PR_ARGUMENTS === 'disabled' && { mcpExclude: ['sourcecontrol'] }),
      userSettingsPath, env: { ...env, MOCK_PERMISSION_LOG: log, ...(queue && { MOCK_PERMISSION_GATE: gate }) } } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const { body: chat } = await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'fixture', cwd: project ? path.join(root, 'repo') : root,
  });
  const route = '/api/sessions/' + chat.id;
  const prior = env.MOCK_FILE_ARGUMENTS === 'followup' ? 1 : 0;
  if (prior) {
    assert.equal((await h.api('POST', route + '/messages', { text: 'Начни проверку', clientMessageId: 'first-message' })).status, 200);
    await waitFor(async () => {
      const state = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
      return state.turnCount === 1 && state.status === 'idle' && !state.turnClosing;
    });
  }
  const clientMessageId = 'validation-input';
  const res = await fetch(h.srv.url + route + '/attachments?name=work.zip', {
    method: 'POST', headers: { 'x-harness-token': h.srv.token }, body: Buffer.from('archive fixture'),
  });
  assert.equal(res.status, 200);
  const text = env.MOCK_PARTIAL_READ ? directive : 'Собери контракты сервисов ' + directive + ' [Файл №1]\n\nВложения:\n1. ' + (await res.json()).path;
  const sent = await h.api('POST', route + '/messages', { text, clientMessageId, manualSend: true });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  if (env.MOCK_PARTIAL_READ === 'stop') {
    await waitFor(() => fs.existsSync(log + '.ready'));
    assert.equal((await h.api('POST', route + '/stop')).status, 200);
  }
  if (queue) {
    await waitFor(() => fs.existsSync(gate + '.ready'));
    const queued = await h.api('POST', route + '/messages', { text: 'Уточни отчёт', clientMessageId: 'new-request', deliveryMode: 'queue' });
    assert.equal(queued.status, 200);
    fs.writeFileSync(gate, '');
  }
  const state = await waitFor(async () => {
    const s = (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
    return s.turnCount >= prior + (queue ? 2 : 1) && !s.turnClosing && !s.executionQueued && s.status !== 'running' && s;
  });
  if (project) assert.ok(!state.atRoot && !state.parentId);
  else assert.ok(state.routingId && state.readOnly && state.atRoot);
  const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  const messages = (await h.api('GET', route + '/messages')).body;
  if (env.MOCK_DEFERRED_PLAN === 'lookup') {
    const page = (await h.api('GET', route + '/messages?view=page&preview=1')).body;
    const read = page.items.find(m => m.tool?.name === 'mcp__harness__plan_status');
    assert.equal(read?.tool.planLookupFor, messages.find(m => m.tool?.id === 'bridge').id);
  }
  if (env.MOCK_PARTIAL_READ === 'stop') {
    assert.equal(state.status, 'stopped');
    return { prompts, messages, state };
  }
  const receipt = (await h.api('GET', route + '/delivery/' + clientMessageId)).body.receipt;
  assert.equal(receipt.state, 'completed', 'the provider received the prompt even if the tool was denied');
  const users = messages.filter(m => m.kind === 'user' && m.from === 'user');
  assert.equal(users.length, prior + (queue ? 2 : 1));
  assert.equal(users[prior].text, text);
  assert.equal(users[prior].deliveryState, 'completed');
  assert.ok(!messages.some(m => /Остановлено пользователем/.test(m.text)));
  assert.ok(!messages.some(m => /canceled by the user/i.test(m.tool?.output)));
  if (env.MOCK_PR_ARGUMENTS === 'unknown') {
    assert.ok(state.interrupted || state.startBlocked || state.acpRecovery);
    return { prompts, messages, state };
  }
  assert.ok(!state.interrupted && !state.acpRecovery && !state.startBlocked);
  assert.equal(state.status, 'idle');
  return { prompts, messages, state };
}

const fileTurn = (t, mode, opts) => exercise(t, '#read-required', { MOCK_FILE_ARGUMENTS: mode }, { project: true, ...opts });

const deferredTurn = (t, mode, opts) => exercise(t, '#plan-lookup', { MOCK_DEFERRED_PLAN: mode }, opts);
const exactLookup = 'tool_search(query="select:mcp__harness__plan_status")';
const deferredError = fs.readFileSync(new URL('./fixtures/gigacode.deferred-plan.txt', import.meta.url), 'utf8').trim();

test('deferred plan discovery asks once in the same ACP session and reads the real Harness tool', async t => {
  const { prompts, messages } = await deferredTurn(t, 'lookup');
  assert.equal(prompts.length, 2);
  assert.ok(prompts[0].text.includes(exactLookup), 'the coordinator gets the exact selector before its first call');
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.ok(prompts[1].text.includes(exactLookup));
  assert.doesNotMatch(prompts[1].text, /#plan-lookup|work\.zip|Собери контракты|Продолжай доступную часть|workspace_ops|retry_plan_nodes/);
  const refused = messages.find(m => m.tool?.id === 'bridge');
  assert.equal(refused.tool.status, 'error');
  assert.equal(refused.tool.output, deferredError);
  const reads = messages.filter(m => m.tool?.name === 'mcp__harness__plan_status');
  assert.equal(reads.length, 1);
  assert.equal(reads[0].tool.status, 'ok');
  assert.equal(reads[0].turn, refused.turn + 1);
  assert.equal(reads[0].sessionId, refused.sessionId);
  assert.equal(reads[0].tool.planLookupFor, refused.id);
  assert.equal(messages.filter(m => m.tool?.planLookupFor).length, 1);
  assert.equal(JSON.parse(reads[0].tool.output).hasPlan, false);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Получен ответ plan_status.'));
});

test('a successful search alone is not confirmation of plan_status', async t => {
  const { prompts, messages, state } = await deferredTurn(t, 'search-only');
  assert.equal(prompts.length, 2);
  assert.equal(state.incompleteReason, 'tool_error');
  assert.ok(messages.some(m => m.systemInfo === 'tool-stop' && m.text.includes('plan_status')));
  assert.ok(!messages.some(m => m.tool?.name === 'mcp__harness__plan_status'));
  assert.ok(!messages.some(m => m.tool?.planLookupFor));
});

for (const mode of ['repeat', 'raw', 'write', 'unknown', 'late', 'answered', 'off', 'file', 'extra', 'success', 'other']) {
  test('deferred plan correction boundaries: ' + mode, async t => {
    const { prompts, messages } = await deferredTurn(t, mode, { followThrough: mode !== 'off', project: mode === 'success' });
    assert.equal(prompts.length, ['repeat', 'raw'].includes(mode) ? 2 : 1);
    const calls = messages.filter(m => m.tool?.id === 'bridge');
    assert.equal(calls.length, mode === 'repeat' ? 2 : 1);
    for (const { tool } of calls) {
      assert.equal(tool.status, mode === 'success' ? 'ok' : 'error');
      assert.equal(tool.output, mode === 'extra' ? deferredError + ' More text'
        : mode === 'other' ? deferredError.replace('plan_status', 'send_message') : deferredError);
    }
    if (mode === 'write') assert.equal(messages.filter(m => m.tool?.name === 'write_file').length, 1);
    const notice = messages.find(m => m.systemInfo === 'tool-stop' && m.text.includes(exactLookup));
    if (['repeat', 'off', 'write', 'unknown', 'late'].includes(mode)) assert.equal(notice?.stoppedToolMessageId, calls.at(-1).id);
    else assert.equal(notice, undefined);
  });
}

for (const mode of ['opsx', 'git', 'pair', 'mixed', 'shell', 'answered', 'queued', 'stop']) test('silent access failure after reads: ' + mode, async t => {
  const { prompts, messages, state } = await exercise(t, mode === 'opsx' ? '/opsx-verify demo' : 'Проверь проект',
    { MOCK_PARTIAL_READ: mode }, { project: mode !== 'git', queue: mode === 'queued', followThrough: mode !== 'git' });
  assert.equal(prompts.length, mode === 'queued' ? 2 : 1);
  const notes = messages.filter(m => m.systemInfo === 'tool-stop');
  if (['answered', 'queued', 'stop'].includes(mode)) return assert.equal(notes.length, 0);
  assert.equal(notes.length, 1);
  assert.equal(state.incompleteReason, 'tool_error');
  assert.equal(messages.find(m => m.id === notes[0].stoppedToolMessageId).tool.id, 'denied');
  assert.doesNotMatch(notes[0].text, /private-|MUST|\[ \]/);
  if (mode === 'mixed' || mode === 'shell') return assert.doesNotMatch(notes[0].text, /Частичный итог/);
  assert.match(notes[0].text, /Частичный итог.*Ошибок: 1.*доступ.*не подтвержд/i);
  assert.ok(notes[0].text.includes(mode === 'git' ? 'git status — 1, git log — 1' : 'чтение файлов — 2'));
  assert.match(notes[0].text, mode === 'pair' ? /Последний сбой — группа команд Git/ : /Последний сбой — просмотр каталога/);
  assert.equal(messages.filter(m => m.kind === 'assistant').length, 0);
});

for (const mode of ['get', 'list', 'structured', 'mixed', 'opaque', 'repeat', 'unknown', 'foreign', 'conflict', 'present', 'title', 'disabled']) {
  test('silent PR schema refusal: ' + mode, async t => {
    const { prompts, messages, state } = await exercise(t, '#read-required', { MOCK_PR_ARGUMENTS: mode }, { project: true });
    const list = ['list', 'structured', 'title'].includes(mode);
    const retry = ['get', 'list', 'structured', 'mixed', 'repeat'].includes(mode);
    assert.equal(prompts.length, retry ? 2 : 1);
    assert.equal(messages.filter(m => m.tool?.input?.command === 'git push origin topic').length, list ? 0 : 1);
    if (['opaque', 'title', 'repeat', 'unknown', 'disabled'].includes(mode)) {
      const notice = messages.find(m => m.systemInfo === 'tool-stop');
      assert.match(notice?.text, mode === 'title' ? /repository.*не подтвержден/ : /pullRequestIndex/);
      assert.ok(notice.stoppedToolMessageId);
    }
    if (retry) {
      assert.equal(prompts[1].sessionId, prompts[0].sessionId);
      assert.match(prompts[1].text, list ? /git_list_pull_requests.*repository/ : /git_get_pull_request.*pullRequestIndex/);
      assert.match(prompts[1].text, /только чтение/i);
      assert.doesNotMatch(prompts[1].text, /#read-required|work\.zip|Собери контракты|git push origin|sample/);
      if (mode === 'mixed') {
        assert.equal(messages.findLast(m => m.kind === 'assistant')?.text, '[true,false,false]');
        assert.deepEqual(messages.filter(m => m.turn === 2 && m.tool?.status === 'ok').map(m => m.tool.input.pullRequestIndex), [7]);
      }
    }
    if (mode !== 'unknown') assert.equal(state.incompleteTurn, retry && mode !== 'repeat' ? undefined : state.turnCount);
  });
}

test('a queued user request supersedes the PR check', async t => {
  const { prompts } = await exercise(t, '#read-required', { MOCK_PR_ARGUMENTS: 'queue' }, { project: true, queue: true });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /Уточни отчёт/);
  assert.doesNotMatch(prompts[1].text, /pullRequestIndex/);
});

test('silent MCP failures: one schema hint in the same project chat without replaying the human request', async t => {
  const { prompts, messages, state } = await fileTurn(t, 'recover');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.match(prompts[1].text, /схем.*path/is);
  assert.doesNotMatch(prompts[1].text, /Собери контракты|work\.zip|#read-required/);
  assert.equal(messages.filter(m => m.tool?.status === 'error').length, 3);
  assert.equal(messages.filter(m => m.kind === 'assistant').at(-1).text, 'Mock response');
  assert.equal(state.incompleteTurn, undefined);
});

test('silent MCP failures: second turn with 19 calls including discovery, skills and a task lookup', async t => {
  const { prompts, messages, state } = await fileTurn(t, 'followup');
  assert.equal(messages.filter(m => m.kind === 'tool' && m.turn === 2).length, 19);
  assert.equal(prompts.length, 3);
  assert.equal(new Set(prompts.map(p => p.sessionId)).size, 1);
  assert.match(prompts[2].text, /схем.*path/is);
  assert.doesNotMatch(prompts[2].text, /Собери контракты|Начни проверку|work\.zip|#read-required/);
  assert.equal(state.incompleteTurn, undefined);
});

for (const mode of ['repeat', 'other', 'write', 'disabled', 'foreign']) test('silent MCP failures: visible incomplete result, bounded continuation — ' + mode, async t => {
  const { prompts, messages, state } = await fileTurn(t, mode, { followThrough: mode !== 'disabled' });
  assert.equal(prompts.length, mode === 'repeat' ? 2 : 1);
  assert.equal(state.incompleteTurn, state.turnCount);
  assert.equal(state.incompleteReason, mode === 'other' || mode === 'foreign' ? 'tool_error' : 'file_arguments');
  assert.equal(state.lastAcpTurn.stopReason, 'end_turn');
  assert.ok(messages.some(m => m.kind === 'system' && /нет итогового ответа/i.test(m.text)));
});

test('silent MCP failures: a real reply or newer queued request wins', async t => {
  const replied = await fileTurn(t, 'answered');
  assert.equal(replied.prompts.length, 1);
  assert.equal(replied.state.incompleteTurn, undefined);
  const queued = await fileTurn(t, 'queue', { queue: true });
  assert.equal(queued.prompts.length, 2);
  assert.match(queued.prompts[1].text, /Уточни отчёт/);
  assert.equal(queued.state.incompleteTurn, undefined);
  assert.ok(!queued.messages.some(m => m.kind === 'system' && /нет итогового ответа/i.test(m.text)));
});

for (const [label, directive, env] of [
  ['нет доступа к внешнему MCP', '#mcp-permission', {}],
  ['не разрешена локальная команда', '#local-permission', {}],
  ['вызов без имени', '#missing-name', { MOCK_PERMISSION_NO_NAME: '1' }],
]) test('координатор продолжает в том же ACP без повтора задания — ' + label, async t => {
  const { prompts, messages } = await exercise(t, directive, env);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].pid, prompts[0].pid);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.doesNotMatch(prompts[1].text, /Собери контракты сервисов|work\.zip/);
  assert.match(prompts[1].text, /Продолжай/);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Mock response'));
});

test('a refused bridge envelope after local reads gets one schema correction, never a replay', async t => {
  const { prompts, messages } = await exercise(t, '#invalid-envelope', { MOCK_BRIDGE_ARGUMENTS: '2' }, { project: true });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.equal(prompts[1].pid, prompts[0].pid);
  assert.match(prompts[1].text, /tool_call.*name.*arguments/);
  assert.doesNotMatch(prompts[1].text, /Собери контракты сервисов|work\.zip/);
  assert.equal(messages.filter(m => m.kind === 'user' && m.from === 'user').length, 1);
});

test('a refused bridge envelope respects disabled follow-through', async t => {
  const { prompts } = await exercise(t, '#invalid-envelope', { MOCK_BRIDGE_ARGUMENTS: '1' }, { project: true, followThrough: false });
  assert.equal(prompts.length, 1);
});

test('context diagnostics count exact payload bytes and large repeated replies without storing response contents', async t => {
  const { prompts, state } = await exercise(t, '#large-replies');
  assert.equal(prompts.length, 1);
  assert.deepEqual(state.lastAcpPayload, { turn: 1, promptBytes: Buffer.byteLength(prompts[0].text),
    toolBytes: 14404, largestToolBytes: 4800, repeatedToolBytes: 4800, omittedHintBytes: 0 });
});

test('a provider turn limit after progress text resumes once without resending the job or attachment', async t => {
  const { prompts, messages, state } = await exercise(t, '#after-progress #actual-turn-limit');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.match(prompts[1].text, /Лимит действий предыдущего запроса исчерпан/);
  assert.match(prompts[1].text, /list_results.*save_result/);
  assert.deepEqual(state.lastAcpLimit, { turn: 1, stopReason: 'max_turn_requests', toolCalls: 1 });
  assert.deepEqual(state.lastAcpTurn, { turn: 2, stopReason: 'end_turn', toolCalls: 0 });
  assert.doesNotMatch(prompts[1].text, /Собери контракты сервисов|work\.zip/);
  assert.equal(messages.filter(m => m.tool?.id === 'read-coverage').length, 1);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Mock response'));
  assert.ok(!state.openQuestionCount && !state.waitingFor);
});

test('a failed last tool followed by text does not authorize another request', async t => {
  const { prompts } = await exercise(t, '#after-progress #actual-turn-limit #failed-read');
  assert.equal(prompts.length, 1);
});

test('the continuation budget is shared across repeated explicit limits after a progress note', async t => {
  const { prompts, messages, state } = await exercise(t, '#after-progress', { MOCK_LIMIT_AFTER_PROGRESS: '1' });
  assert.equal(prompts.length, 3);
  assert.equal(prompts.filter(p => p.text.includes('#after-progress')).length, 1);
  assert.ok(messages.some(m => m.kind === 'system' && m.text.includes('исчерпал лимит действий')));
  assert.equal(state.incompleteTurn, state.turnCount);
});

test('a mention of a limit in a normal answer is not a provider turn limit', async t => {
  const { prompts, state } = await exercise(t, '#after-progress');
  assert.equal(prompts.length, 1);
  assert.equal(state.lastAcpTurn?.stopReason, 'end_turn');
  assert.ok(!state.lastAcpLimit);
});

test('a silent missing native shell prompts discovery without replaying the command or the user request', async t => {
  const { prompts, messages } = await exercise(t, '#missing-shell', {}, { project: true });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.match(prompts[1].text, /run_shell_command.*workspace_ops/);
  assert.doesNotMatch(prompts[1].text, /Собери контракты|work\.zip|git status|#missing-shell/);
  assert.equal(messages.filter(m => m.tool?.name === 'run_shell_command').length, 1);
});

test('a missing run_command gets a single correction without replaying command or attachments', async t => {
  const { prompts, messages } = await exercise(t, '#missing-alias', { MOCK_ALIAS_REPEAT: '1' }, { project: true });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.match(prompts[1].text, /run_shell_command/);
  assert.doesNotMatch(prompts[1].text, /work\.zip|git status|#missing-alias/);
  assert.equal(messages.filter(m => m.tool?.name === 'run_command').length, 2);
});

test('empty run_command input recovers in the same ACP chat and gets real output without user intervention', async t => {
  const { prompts, messages, state } = await exercise(t, '#missing-alias', { MOCK_ALIAS_FIXED: '1' }, { project: true });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.equal(state.status, 'idle');
  assert.ok(!state.interrupted && !state.incompleteTurn);
  const calls = messages.filter(m => m.tool?.name === 'run_shell_command');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool.status, 'ok');
  assert.match(calls[0].tool.output, /## develop/);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text.includes('Checked project after correction')));
});

test('a bare DSML fragment prompts correction without parsing it as a tool call', async t => {
  const { prompts, messages } = await exercise(t, '#broken-format', {}, { project: true });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.doesNotMatch(prompts[1].text, /mcp__harness__inspect_context|work\.zip|#broken-format/);
  assert.equal(messages.filter(m => m.tool).length, 0);
  assert.ok(messages.some(m => m.toolSyntaxError && m.text.includes('DSML')));
});

test('explanatory text with DSML is ordinary content', async t => {
  const { prompts, messages } = await exercise(t, '#broken-format #example', {}, { project: true });
  assert.equal(prompts.length, 1);
  assert.ok(messages.some(m => !m.toolSyntaxError && m.text.includes('DSML')));
});

test('a denied exit_plan_mode points to a read-only checksum in the same session', async t => {
  const { prompts, messages } = await exercise(t, '#local-permission #exit-plan');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.match(prompts[1].text, /file_sha256/);
  assert.doesNotMatch(prompts[1].text, /work\.zip|#exit-plan/);
  assert.ok(messages.some(m => m.tool?.name === 'exit_plan_mode' && m.tool.status === 'error' && /режим/i.test(m.tool.output)));
});

test('a registry string from a different tool never wakes a session', async t => {
  const { prompts } = await exercise(t, '#missing-shell #foreign-message');
  assert.equal(prompts.length, 1);
});

test('отключённый Code Mode направляет к доступному терминалу и чтению ZIP без нового вопроса', async t => {
  const { prompts, messages, state } = await exercise(t, '#code-off');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.match(prompts[1].text, /Code Mode.*run_shell_command/);
  assert.match(prompts[1].text, /zip_list.*zip_read/);
  assert.doesNotMatch(prompts[1].text, /Собери контракты сервисов|work\.zip|readArchive\(\)/);
  assert.equal(messages.filter(m => m.tool?.name === 'exec').length, 1);
  assert.match(messages.find(m => m.tool?.name === 'exec').tool.output, /Code Mode.*workspace_ops/);
  assert.ok(!state.openQuestionCount && !state.waitingFor && !messages.some(m => m.permission || m.question));
});

test('обычный чат проекта проверяет реальные инструменты CLI без требования отсутствующего shellAvailable', async t => {
  const { prompts, messages } = await exercise(t, '#code-off', {}, { project: true });
  assert.equal(prompts.length, 2);
  const next = prompts[1].text;
  assert.doesNotMatch(next, /Только при shellAvailable=true/);
  assert.match(next, /run_shell_command.*списке инструментов/);
  assert.match(next, /не проси.*выбрать/iu);
  assert.equal(messages.filter(m => m.tool?.name === 'exec').length, 1);
});

test('одинаковый текст в чужом инструменте не даёт ложный диагноз Code Mode', async t => {
  const { prompts, messages } = await exercise(t, '#code-off #foreign-message');
  // The generic unfinished-turn check may still nudge this silent coordinator.
  assert.equal(messages.find(m => m.tool?.name === 'read_file').tool.output, 'Code Mode is no longer enabled.');
  for (const prompt of prompts.slice(1)) assert.doesNotMatch(prompt.text, /Code Mode отключён/);
});

test('самостоятельный ответ после отказа exec не порождает лишний ход', async t => {
  const { prompts, messages } = await exercise(t, '#code-off #end-turn');
  assert.equal(prompts.length, 1);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Mock response'));
});

test('если агент продолжил самостоятельно, дополнительного запроса нет', async t => {
  const { prompts, messages } = await exercise(t, '#mcp-permission #end-turn');
  assert.equal(prompts.length, 1);
  assert.ok(messages.some(m => m.tool?.status === 'error' && m.tool.output.includes('Harness')));
});

test('после пропуска имени разрешённый валидатор вызывается в исходном ходе', async t => {
  const { prompts, messages } = await exercise(t, '#correct-tool #mcp-permission', {}, { enabled: true });
  assert.equal(prompts.length, 1);
  assert.deepEqual(messages.filter(m => m.tool).map(m => [m.tool.name, m.tool.status]),
    [['tool', 'error'], ['mcp__fixture__validateSpec', 'ok']]);
  assert.ok(messages.some(m => m.tool?.id === 'validation' && m.tool.autoApproved));
  assert.ok(!messages.some(m => m.permission));
});

test('явное сообщение в очереди идёт вместо служебной подсказки после отказа', async t => {
  const { prompts, messages } = await exercise(t, '#mcp-permission', {}, { queue: true });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /Уточни отчёт/);
  assert.doesNotMatch(prompts[1].text, /Продолжай доступную/);
  assert.equal(messages.find(m => m.clientMessageId === 'new-request').deliveryState, 'completed');
});

test('повторный автоматический отказ не запускает бесконечные запросы', async t => {
  const { prompts, messages } = await exercise(t, '#mcp-permission', { MOCK_PERMISSION_REPEAT: '1' });
  assert.equal(prompts.length, 3);
  assert.ok(messages.some(m => m.kind === 'system' && m.text.includes('повторно')));
});

test('две ошибки вызова без имени дают возможность исправиться на третьем запросе', async t => {
  const { prompts, messages } = await exercise(t, '#missing-name', { MOCK_PERMISSION_NO_NAME: '2' });
  assert.equal(prompts.length, 3);
  assert.equal(new Set(prompts.map(p => p.sessionId)).size, 1);
  assert.equal(new Set(prompts.map(p => p.pid)).size, 1);
  assert.ok(prompts.slice(1).every(p => p.text.includes('name') && !p.text.includes('work.zip')));
  assert.equal(messages.filter(m => m.tool?.status === 'error').length, 2);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Mock response'));
});

test('последняя ошибка параметров workspace_ops даёт подсказку на том же ходе работы без повторной отправки файлов', async t => {
  const { prompts, messages } = await exercise(t, '#workspace-extra', { MOCK_WORKSPACE_EXTRA: '1' });
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.match(prompts[1].text, /workspace_ops/);
  assert.match(prompts[1].text, /action.*read.*path/);
  assert.doesNotMatch(prompts[1].text, /Собери контракты сервисов|work\.zip/);
  const error = messages.find(m => m.tool?.id === 'ws-extra').tool;
  assert.equal(error.status, 'error');
  assert.match(error.output, /лишн/);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Mock response'));
});

test('a provider rejection of send_message teaches both fields without inventing a new recipient', async t => {
  const { prompts, messages } = await exercise(t, '#missing-message');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1].text, /send_message.*to.*body/);
  const attempts = messages.filter(m => m.tool?.name === 'mcp__harness__send_message');
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every(m => m.tool.status === 'error' && m.tool.output.includes('to') && m.tool.output.includes('body')));
  assert.ok(!messages.some(m => m.agentMessage));
});

test('если после ошибки параметров уже есть ответ, второй запрос не нужен', async t => {
  const { prompts, messages } = await exercise(t, '#workspace-extra #end-turn', { MOCK_WORKSPACE_EXTRA: '1' });
  assert.equal(prompts.length, 1);
  assert.ok(messages.some(m => m.kind === 'assistant' && m.text === 'Mock response'));
});

test('после неудачного сжатия агент сверяет итоги в новой сессии того же чата без повтора задания', async t => {
  const root = tmpDir();
  const shim = path.join(root, 'fixture.cmd');
  const log = path.join(root, 'prompts.jsonl');
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const h = await startTestServer({ workspaces: { root, repos: [] }, recovery: { autoResume: true },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry, isolatedHome: true,
      modelsDiscovery: null, transport: 'acp', approvalMode: 'auto', approvalModes: ['auto', 'default', 'plan'],
      userHooks: false, env: { MOCK_PERMISSION_LOG: log } } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: root });
  const route = '/api/sessions/' + chat.id;
  const current = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
  const text = 'Сверь готовые отчёты #large-context';
  await h.api('POST', route + '/messages', { text, clientMessageId: 'large-context' });
  const stopped = await waitFor(async () => {
    const s = await current();
    return s.status === 'error' && !s.turnClosing && s.acpRecovery;
  });
  assert.equal(stopped.state, 'required');
  assert.equal(stopped.reason, 'unknown_delivery');
  assert.equal(stopped.contextTooLarge, true, JSON.stringify(stopped));
  assert.equal((await h.api('POST', route + '/revive')).status, 200);
  await waitFor(async () => { const s = await current(); return s.status === 'idle' && !s.acpRecovery && s.lastRecovery?.verifiedAt; });
  const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  // The tool finished. Attempt compression in place before requiring a new context.
  // This fixture returns plain text without proof of a smaller context.
  assert.equal(prompts.length, 3);
  assert.equal(prompts[1].text, '/compress');
  assert.equal(prompts[1].sessionId, prompts[0].sessionId);
  assert.notEqual(prompts[2].sessionId, prompts[0].sessionId);
  assert.match(prompts[2].text, /Восстановление прерванной работы/);
  assert.equal(prompts.filter(p => p.text.endsWith(text)).length, 1);
  assert.equal((await h.api('GET', route + '/messages')).body.filter(m => m.tool?.id === 'earlier').length, 1);
  assert.match(prompts[2].text, /Все требования этого чата/);
  assert.doesNotMatch(prompts[2].text, /До продолжения прочитай все страницы/);
  await h.api('POST', route + '/messages', { text: 'Продолжай с отчёта', clientMessageId: 'after-check' });
  await waitFor(async () => { const s = await current(); return s.turnCount === 3 && s.status === 'idle'; });
  const next = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).at(-1);
  assert.match(next.text, /Предыдущий ход сверки завершён/);
  assert.match(next.text, /Продолжай с отчёта/);
});
