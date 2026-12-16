import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir, rmrf, makeRepo, waitFor, startTestServer } from './helpers.js';

import { acpRecoveryContext, compressionCheckpoint } from '../server/acp-recovery.js';

test('recovery includes short requirements and user answers without depending on a second history call', () => {
  const prior = [
    { id: 'm1', turn: 1, kind: 'user', from: 'user', text: 'Проверь спецификацию' },
    { id: 'm2', turn: 1, kind: 'question', question: { text: 'Маршруты?', answer: 'Не добавлять' } },
    { id: 'm3', turn: 1, kind: 'user', from: 'other-agent', text: 'unrelated' },
    { id: 'm4', turn: 2, kind: 'user', from: 'user', text: 'Сохрани отчёт' },
    { id: 'm5', turn: 2, kind: 'tool', tool: { name: 'write_file', status: 'ok', input: { file_path: 'report.md' }, output: 'extra output' } },
  ];
  const recovery = acpRecoveryContext(prior, 2);
  assert.match(recovery, /Все требования/);
  assert.match(recovery, /Проверь спецификацию/);
  assert.match(recovery, /Не добавлять/);
  assert.match(recovery, /Сохрани отчёт/);
  assert.doesNotMatch(recovery, /unrelated|read_chat_history/);
  const checkpoint = compressionCheckpoint(prior, 2);
  assert.match(checkpoint, /report.md/);
  assert.doesNotMatch(checkpoint, /extra output|unrelated/);
  assert.equal(compressionCheckpoint([...prior, { ...prior.at(-1), tool: { status: 'running' } }], 2), null);
  const large = [...prior, { id: 'm6', turn: 2, kind: 'user', from: 'user', text: 'a '.repeat(7000) }];
  assert.equal(compressionCheckpoint(large, 2), null);
  assert.match(acpRecoveryContext(large, 2), /частично.*блок истории/);
  assert.doesNotMatch(acpRecoveryContext(large, 2), /read_chat_history|question_list|exit_plan_mode/);
});

test('a bounded set of short instructions can span multiple UI history pages', () => {
  const entries = Array.from({ length: 31 }, (_, i) =>
    ({ id: 'in-' + i, turn: 1, kind: 'user', from: 'user', text: 'Instruction ' + i }));
  assert.match(compressionCheckpoint(entries, 1) ?? '', /Instruction 30/);
});

async function setup(t, mode, { project = mode.startsWith('work-exhausted'), autoResume = true } = {}) {
  const root = tmpDir();
  const shim = path.join(root, 'fixture.cmd');
  const log = path.join(root, 'requests.jsonl');
  fs.writeFileSync(shim, 'set GIGACODE_PACKAGE_IDENTITY=' + 'a'.repeat(64) + '\n');
  const cwd = project ? makeRepo(path.join(root, 'sample')) : root;
  const h = await startTestServer({ workspaces: { root, repos: cwd === root ? [] : [cwd] }, recovery: { autoResume },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath,
      cliEntry: fileURLToPath(new URL('./fixtures/acp-external-permission.mjs', import.meta.url)),
      isolatedHome: true, modelsDiscovery: null, transport: 'acp', approvalMode: 'auto',
      approvalModes: ['auto', 'default', 'plan'], userHooks: false, env: { MOCK_PERMISSION_LOG: log, MOCK_RETRY_COMPRESSION: mode } } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const { body: chat } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
  const base = '/api/sessions/' + chat.id;
  const state = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === chat.id);
  const messages = async () => (await h.api('GET', base + '/messages')).body;
  const prompts = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const send = async (text = 'Проверь файлы #shrink-test', clientMessageId = 'compression-test') => {
    const result = await h.api('POST', base + '/messages', { text, clientMessageId });
    assert.equal(result.status, 200);
  };
  const settled = async (minTurn = 1) => waitFor(async () => {
    const s = await state();
    return s.turnCount >= minTurn && !s.turnClosing && !s.executionQueued && s.status !== 'running' && s;
  }, { what: 'compression settlement', timeout: 24000 });
  const retrying = () => waitFor(async () => {
    const s = await state();
    if (s.status === 'error') assert.fail('intermediate error instead of retry');
    return s.compression?.state === 'running' && s.compression.retryAttempt && s;
  }, { what: 'visible retry', timeout: 4500 });
  const replacementPending = () => waitFor(() => fs.existsSync(log + '.replacement'), { what: 'pending replacement session/new' });
  return { h, base, send, state, messages, prompts, settled, retrying, replacementPending };
}

test('automatic compression gets two bounded attempts, continues on the same connection and never replays input', async t => {
  const x = await setup(t, 'second');
  await x.send();
  const waiting = await x.retrying();
  assert.equal(waiting.compression.retryAttempt, 1);
  assert.equal(waiting.compression.retryLimit, 2);
  assert.ok(waiting.compression.retryAt);
  const s = await x.settled();
  assert.equal(s.status, 'idle');
  assert.ok(!s.acpRecovery && !s.queued);
  const commands = x.prompts();
  assert.equal(new Set(commands.map(c => c.sessionId)).size, 1);
  assert.equal(commands.filter(c => c.text.includes('#shrink-test')).length, 1);
  assert.equal(commands.filter(c => c.text === '/compress').length, 2);
  assert.equal(commands.length, 4);
  assert.match(commands.at(-1).text, /Сверь.*продолжи/i);
  const history = await x.messages();
  assert.equal(history.filter(m => m.kind === 'error').length, 0);
  assert.ok(history.some(m => m.kind === 'system' && m.text.includes('Сжатие подтверждено')));
  assert.equal(s.lastCompression?.attempts, 2);
  assert.equal(s.lastCompression?.after, 60376);
  assert.equal(s.lastCompression?.before, 186462);
});

test('Stop cancels a compression delay and keeps later messages', async t => {
  const x = await setup(t, 'fail');
  await x.send();
  await x.retrying();
  await x.send('Следующая задача', 'leave-this-queued');
  assert.equal((await x.h.api('POST', x.base + '/stop')).status, 200);
  const s = await x.settled();
  assert.equal(s.status, 'stopped');
  assert.equal(s.queue.length, 1);
  assert.equal(x.prompts().length, 1);
});

test('manual compression retries the slash command alone and delivers queued input exactly once afterwards', async t => {
  const x = await setup(t, 'manual');
  await x.send('Начало', 'initial-instruction');
  await x.settled();
  await x.send('/compress', 'manual-compression');
  await x.retrying();
  await x.send('Сверь только отчёт', 'queued-after-manual');
  const s = await x.settled(3);
  assert.equal(s.status, 'idle');
  const prompts = x.prompts();
  assert.equal(prompts.filter(m => m.text === '/compress').length, 2);
  assert.equal(prompts.filter(m => m.text.includes('Сверь только отчёт')).length, 1);
  assert.equal(prompts.length, 4);
});

test('completed shell, auto-approved save and validator receipt permit control-only compression', async t => {
  const x = await setup(t, 'work-complete');
  await x.send();
  await x.retrying();
  const s = await x.settled();
  assert.equal(s.status, 'idle');
  assert.equal(s.lastCompression.state, 'completed');
  assert.equal(s.lastCompression.attempts, 1);
  assert.equal(s.lastCompression.httpStatus, null);
  const prompts = x.prompts();
  assert.equal(prompts.length, 3);
  assert.equal(prompts[1].text, '/compress');
  assert.match(prompts[2].text, /Сверь.*продолжи/i);
  assert.ok(!prompts[2].text.includes('#shrink-test'));
  assert.equal(new Set(prompts.map(p => p.sessionId)).size, 1);
  const history = await x.messages();
  assert.equal(history.filter(m => m.kind === 'error').length, 0);
  for (const id of ['shell-finished', 'save-result', 'audit']) {
    const calls = history.filter(m => m.tool?.id === id);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tool.status, 'ok');
  }
});

for (const [mode, blocker] of [['pending', 'pending_tool'], ['failed', 'tool_failed'], ['orphan', 'unmatched_tool'], ['duplicate', 'unmatched_tool']]) {
  test('compression leaves ambiguous work alone: ' + mode, async t => {
    const x = await setup(t, 'work-' + mode);
    await x.send();
    const s = await x.settled();
    assert.equal(s.status, 'error');
    assert.equal(s.lastCompression?.reason, 'interrupted');
    assert.equal(s.lastCompression.blocker, blocker);
    assert.equal(s.lastCompression.attempts, 0);
    assert.equal(s.acpRecovery?.reason, 'unknown_delivery');
    assert.equal(x.prompts().length, 1);
  });
}

test('a refused method lookup followed by a read does not strand the chat after compression', async t => {
  const x = await setup(t, 'work-lookup-only', { project: true });
  await x.send();
  const s = await waitFor(async () => {
    const row = await x.state();
    return (row.startBlocked || row.acpRecovery?.state === 'required' || row.acpRecovery?.state === 'exhausted' ||
      row.turnCount >= 3 && row.status === 'idle') && row;
  }, { what: 'automatic work after reading the interrupted context' });
  assert.equal(s.status, 'idle');
  assert.equal(s.startBlocked ?? null, null);
  assert.equal(s.turnCount, 3);
  const [before, review, next] = x.prompts();
  assert.equal(x.prompts().length, 3);
  assert.notEqual(before.sessionId, review.sessionId);
  assert.match(review.text, /Не меняй файлы/);
  assert.match(next.text, /Продолжение после сверки/);
  assert.doesNotMatch(review.text + next.text, /#shrink-test|node --version|save_result|validateSpec/);
  const notes = (await x.messages()).filter(m => m.recoveryInfo);
  assert.equal(notes.length, 1);
  assert.deepEqual(notes[0].recoveryInfo, { status: 'completed', cause: 'compression', continued: true, confirmationRequired: false });
});

for (const mode of ['work-failed', 'work-failed-method']) test('one inspection without replay after a possible effect and ' + mode, async t => {
  const x = await setup(t, mode, { project: true });
  await x.send();
  const s = await waitFor(async () => {
    const row = await x.state();
    return (row.startBlocked === 'reconciliation' || row.acpRecovery?.state === 'required') && row;
  }, { what: 'inspection after blocked compression' });
  assert.equal(s.startBlocked, 'reconciliation');
  assert.equal(s.lastCompression.blocker, 'tool_failed');
  assert.equal(s.lastCompression.attempts, 0);
  assert.equal(x.prompts().length, 2);
  const [before, after] = x.prompts();
  assert.notEqual(after.sessionId, before.sessionId);
  assert.match(after.text, /Не меняй файлы/);
  assert.doesNotMatch(after.text, /#shrink-test|node --version|save_result|validateSpec/);
  assert.equal((await x.h.api('GET', x.base + '/delivery/compression-test')).body.receipt.state, 'unknown_delivery');
});

for (const [mode, autoResume] of [['pending', true], ['orphan', true], ['duplicate', true], ['failed', false]]) {
  test('no new context for unsafe or disabled automatic inspection ' + mode, async t => {
    const x = await setup(t, 'work-' + mode, { project: true, autoResume });
    await x.send();
    const s = await x.settled();
    assert.equal(s.acpRecovery?.state, 'required');
    assert.equal(x.prompts().length, 1);
  });
}

test('two confirmed context failures without HTTP status move one ordinary turn to a compact checkpoint', async t => {
  const x = await setup(t, 'work-exhausted');
  await x.send();
  await x.retrying();
  const s = await x.settled();
  assert.equal(s.status, 'idle');
  assert.equal(s.turnCount, 1);
  assert.equal(s.lastCompression?.attempts, 2);
  assert.equal(s.lastCompression?.freshContext, true);
  assert.ok(!s.acpRecovery && !s.compression && !s.queued);
  const { body: { receipt } } = await x.h.api('GET', x.base + '/delivery/compression-test');
  assert.equal(receipt?.state, 'completed');
  const prompts = x.prompts();
  assert.equal(prompts.length, 4);
  assert.deepEqual(prompts.slice(1, 3).map(p => p.text), ['/compress', '/compress']);
  assert.equal(new Set(prompts.slice(0, 3).map(p => p.sessionId)).size, 1);
  assert.notEqual(prompts[0].sessionId, prompts[3].sessionId);
  assert.equal(prompts[3].pid, prompts[0].pid);
  assert.equal(prompts[3].sessionId, s.externalSessionId);
  assert.equal(prompts.filter(p => p.text.endsWith('#shrink-test')).length, 1);
  assert.match(prompts[3].text, /Новый контекст того же чата/);
  assert.match(prompts[3].text, /Проверь файлы/);
  assert.match(prompts[3].text, /validateSpec/);
  assert.match(prompts[3].text, /Не повторяй/);
  const records = await x.messages();
  assert.equal(records.filter(m => m.kind === 'error').length, 0);
  assert.equal(records.filter(m => m.kind === 'user' && m.from === 'user').length, 1);
  assert.equal(records.filter(m => m.tool?.id === 'audit').length, 1);
  assert.ok(records.some(m => m.kind === 'system' && /новом контексте/.test(m.text)));
});

test('Stop during replacement session/new keeps compression stopped after a late success', async t => {
  const x = await setup(t, 'work-exhausted-stop');
  await x.send();
  await x.replacementPending();
  const before = await x.state();
  assert.equal(before.compression?.state, 'running');
  assert.equal(before.compression?.freshContext, true);
  assert.equal(before.lastCompression?.attempts, 2);
  await x.send('Следующая задача', 'leave-queued-during-replacement');
  assert.equal((await x.h.api('POST', x.base + '/stop')).status, 200);
  const s = await x.settled();
  assert.equal(s.status, 'stopped');
  assert.equal(s.externalSessionId, before.externalSessionId);
  assert.equal(s.queue.length, 1);
  assert.equal(s.queue[0].text, 'Следующая задача');
  assert.ok(!s.lastCompression?.freshContext);
  assert.deepEqual(x.prompts().map(p => p.text.endsWith('#shrink-test') ? 'original' : p.text),
    ['original', '/compress', '/compress']);
  const history = await x.messages();
  assert.ok(!history.some(m => m.kind === 'system' && /Продолжаю в новом контексте/.test(m.text)));
  assert.equal(s.compression?.state, 'stopped');
});

test('a later user message rules out automatic context replacement and remains queued on exhaustion', async t => {
  const x = await setup(t, 'work-exhausted');
  await x.send();
  await x.retrying();
  await x.send('Не отправляй новых запросов', 'queue-instead');
  const s = await x.settled();
  assert.equal(s.status, 'error');
  assert.ok(s.acpRecovery);
  assert.ok(!s.lastCompression.freshContext);
  assert.equal(s.queue.length, 1);
  assert.equal(x.prompts().length, 3);
});

test('a completed native read does not block compression and a fresh user message replaces the nudge', async t => {
  const x = await setup(t, 'after-read');
  await x.send();
  await x.retrying();
  await x.send('Проверь только результат', 'new-instruction');
  const s = await x.settled(2);
  assert.equal(s.status, 'idle');
  assert.equal(s.lastCompression.state, 'completed');
  assert.equal(s.lastCompression.httpStatus, null);
  const prompts = x.prompts();
  assert.equal(prompts.length, 3);
  assert.equal(prompts[1].text, '/compress');
  assert.match(prompts[2].text, /Проверь только результат/);
  const history = await x.messages();
  assert.equal(history.filter(m => m.tool?.id === 'first-read').length, 1);
});

test('a terminal failure of a built-in read permits control-only compression after the next read closes', async t => {
  const x = await setup(t, 'failed-read-closed');
  await x.send();
  const s = await x.settled();
  assert.equal(s.status, 'idle');
  assert.equal(s.lastCompression.state, 'completed');
  assert.equal(s.lastCompression.attempts, 1);
  assert.ok(!s.acpRecovery);
  const prompts = x.prompts();
  assert.equal(prompts.length, 3);
  assert.equal(prompts.filter(p => p.text.includes('#shrink-test')).length, 1);
  assert.equal(prompts[1].text, '/compress');
  assert.match(prompts[2].text, /Не повторяй/);
  assert.equal(new Set(prompts.map(p => p.sessionId)).size, 1);
  const history = await x.messages();
  for (const [id, status] of [['failed-read', 'error'], ['next-tool', 'ok']]) {
    assert.deepEqual(history.filter(m => m.tool?.id === id).map(m => m.tool.status), [status]);
  }
});

for (const writeFailed of [false, true]) {
  test('recorded glob and wrapper receipts followed by synthetic failures: ' +
      (writeFailed ? 'glob and write' : 'glob only'), async t => {
    const x = await setup(t, writeFailed ? 'recorded-tools-write-failed' : 'recorded-tools');
    await x.send();
    const s = await x.settled();
    const prompts = x.prompts();
    const calls = (await x.messages()).filter(m => m.kind === 'tool').map(m => m.tool);
    assert.deepEqual(calls.map(({ id, name, status }) => [id, name, status]), [
      ['call_glob1', 'glob', 'ok'],
      ['call_glob2', 'glob', 'ok'],
      ['call_wrapper6', 'mcp__harness__agent', 'ok'],
      ['synthetic-glob-failure', 'glob', 'error'],
      ...(writeFailed ? [['call_edit8', 'write_file', 'error']] : []),
    ]);
    assert.deepEqual(calls.slice(0, 2).map(tool => tool.input?.pattern), ['**/harness/**/*.md', '.gigacode/agents/**/*.md']);
    assert.equal(calls.find(tool => tool.id === 'call_wrapper6').input?.prompt, 'Reply exactly: PING-OK');
    assert.equal(prompts.filter(p => p.text.includes('#shrink-test')).length, 1);
    if (writeFailed) {
      assert.equal(s.status, 'error');
      assert.equal(s.lastCompression?.blocker, 'tool_failed');
      assert.equal(s.lastCompression?.attempts, 0);
      assert.equal(s.acpRecovery?.reason, 'unknown_delivery');
      assert.equal(prompts.length, 1);
    } else {
      assert.equal(s.status, 'idle');
      assert.equal(s.lastCompression?.state, 'completed');
      assert.equal(s.lastCompression?.attempts, 1);
      assert.ok(!s.acpRecovery);
      assert.equal(prompts.length, 3);
      assert.equal(prompts[1].text, '/compress');
      assert.match(prompts[2].text, /Не повторяй/);
      assert.equal(new Set(prompts.map(p => p.sessionId)).size, 1);
    }
  });
}

for (const [mode, blocker] of [['pending', 'pending_tool'], ['duplicate', 'unmatched_tool'], ['write', 'tool_failed'],
  ['write-rpc', 'unsettled_request'], ['remote', 'tool_failed'], ['shell', 'tool_failed'],
  ['conflicting-origin', 'tool_failed'], ['inconsistent-result', 'tool_failed'], ['during-delay', 'unsettled_request']]) {
  test('a prior failed read cannot hide a compression blocker: ' + mode, async t => {
    const x = await setup(t, 'failed-read-' + mode);
    await x.send();
    const s = await x.settled();
    assert.equal(s.status, 'error');
    assert.equal(s.lastCompression?.reason, 'interrupted');
    assert.equal(s.lastCompression?.blocker, blocker);
    assert.equal(s.lastCompression?.attempts, 0);
    assert.equal(s.acpRecovery?.reason, 'unknown_delivery');
    assert.equal(x.prompts().length, 1);
  });
}

for (const [mode, reason, calls] of [['pending-read', 'interrupted', 0], ['limit', 'retry_later', 0],
  ['mismatch', 'unconfirmed', 1], ['unexpected-activity', 'interrupted', 1]]) {
  test('compression stops on ' + mode + ' and never resends work', async t => {
    const x = await setup(t, mode);
    await x.send();
    const s = await x.settled();
    assert.equal(s.status, 'error');
    assert.equal(s.lastCompression.reason, reason);
    assert.equal(s.lastCompression.attempts, calls);
    assert.equal(x.prompts().length, 1 + calls);
    if (mode === 'pending-read') assert.equal(s.acpRecovery.reason, 'unknown_delivery');
  });
}

for (const [mode, count] of [['denied', 0], ['fail', 2], ['no-proof', 1]]) {
  test('compression failure keeps a diagnostic, no blind continuation: ' + mode, async t => {
    const x = await setup(t, mode);
    await x.send();
    const s = await x.settled();
    assert.equal(s.status, 'error');
    assert.ok(s.acpRecovery?.contextTooLarge);
    assert.equal(s.lastCompression?.attempts, count);
    assert.equal(s.lastCompression?.httpStatus, mode === 'denied' ? 403 : 503);
    assert.equal(s.lastCompression?.state, 'failed');
    assert.equal(x.prompts().length, 1 + count);
    assert.ok(x.prompts().slice(1).every(row => row.text === '/compress'));
  });
}
