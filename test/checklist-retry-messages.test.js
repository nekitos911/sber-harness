import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rejectedChecklist } from '../server/orchestration-evidence.js';

const conflict = { error: 'Проверьте каждый обязательный пункт. Передайте все 7 пунктов в одном items без повторов.',
  code: 'STATE_CONFLICT', execution: 'unconfirmed', retry: 'after_reconciliation' };
const sent = { accepted: true, target: 'user', receipt: { id: 'agent-' + 'a'.repeat(40), state: 'published', at: 13 } };
const row = (at, name, input, result, status = 'ok') => ({ sessionId: 's', kind: 'tool', turn: 2, at,
  tool: { name: 'mcp__harness__' + name, evidenceLease: 'l', status, input, output: JSON.stringify(result) } });
const verify = row(10, 'workflow_verify', { id: 'v', outcome: 'passed', items: [] }, conflict, 'error');
const check = row(11, 'check_in', {}, { ok: true });
const send = row(12, 'send_message', { to: 'parent', body: 'Проверка прервана.' }, sent);
const patch = (m, fields) => ({ ...m, tool: { ...m.tool, ...fields } });
const retry = (...messages) => rejectedChecklist(messages, 's', 'v', 14);

test('legacy checklist accepts only an empty check-in followed by a published parent notice', () => {
  assert.equal(retry(verify, check, send), true);
  assert.equal(retry(verify, patch(check, { input: null }), send), true);
  const quoted = m => patch(m, { output: JSON.stringify(m.tool.output) });
  assert.equal(retry(quoted(verify), quoted(check), quoted(send)), true);
  assert.equal(retry(verify, check, { sessionId: 's', turn: 2, kind: 'system',
    outgoingMessage: { to: 'parent', targets: ['user'], subtype: 'info' } }, send), true);
  assert.equal(retry(verify, check, send, { sessionId: 's', turn: 3, kind: 'user', from: 'user',
    deliveryState: 'dispatching', queueId: 'q', clientMessageId: 'new' }), true);
  for (const tail of [[check], [send], [send, check], [check, check, send], [check, send, send]]) {
    assert.equal(retry(verify, ...tail), false);
  }
  for (const extra of [
    { kind: 'user', sessionId: 's', turn: 2, from: 'user', deliveryVia: 'mcp' },
    { kind: 'user', sessionId: 's', turn: 3, from: 'x', agentMessage: {} },
    { kind: 'system', sessionId: 's', turn: 2, outgoingMessage: { to: 'x', targets: ['x'] } },
    patch(check, { name: 'write_file' }), patch(check, { name: 'run_shell_command' }),
    patch(check, { name: 'mcp__other__update' }), patch(verify, { status: 'ok' }),
  ]) {
    assert.equal(retry(verify, check, extra, send), false);
    assert.equal(retry(verify, check, send, extra), false);
  }
});

test('legacy notice cannot change session, turn, lease, time or MCP identity', () => {
  for (const m of [check, send]) {
    const changed = replacement => retry(verify, ...[check, send].map(item => item === m ? replacement : item));
    for (const fields of [{ sessionId: 'x' }, { turn: 3 }, { at: 9 }, { at: 15 }, { at: undefined }, { imported: true }]) {
      assert.equal(changed({ ...m, ...fields }), false, JSON.stringify(fields));
    }
    for (const fields of [{ evidenceLease: 'x' }, { evidenceLease: null }, { mcpIdentityConflict: true },
      { mcpCall: 'mcp__other__call' }, { name: m.tool.name.replace('harness', 'other') }, { status: 'error' },
      { status: 'running' }, { stillRunning: true }, { timedOut: true }, { outputTruncated: true }, { unconfirmed: true },
      { execution: true }, { bgShell: true }, { isError: true }, { observation: { isError: true } },
      { output: '' }, { output: m.tool.output + '\n{}' }]) {
      assert.equal(changed(patch(m, fields)), false, JSON.stringify(fields));
    }
  }
});

test('legacy notice requires the exact refusal, empty reply and single user receipt', () => {
  for (const outcome of ['passed', 'failed']) {
    assert.equal(retry(patch(verify, { status: 'ok', output: JSON.stringify({ outcome }) }), verify, check, send), false);
  }
  for (const fields of [{ input: { ...verify.tool.input, id: 'x' } }, { input: { ...verify.tool.input, outcome: 'failed' } },
    { observation: { execution: 'unknown' } }, { status: 'ok' }, { outputTruncated: true }]) {
    assert.equal(retry(patch(verify, fields), check, send), false);
  }
  for (const fields of [{ execution: 'unknown' }, { retry: 'no' }, { outcome: 'passed' }, { error: 'Проверка уже запущена' }]) {
    assert.equal(retry(patch(verify, { output: JSON.stringify({ ...conflict, ...fields }) }), check, send), false);
  }
  for (const result of [{ ok: false }, { ok: true, next: '...' }, { ok: true, messages: [] }]) {
    assert.equal(retry(verify, patch(check, { output: JSON.stringify(result) }), send), false);
  }
  for (const fields of [{ to: 'user' }, { to: 'x' }, { to: '@all' }, { reply_to: 'x' }, { expect_reply: true }]) {
    assert.equal(retry(verify, check, patch(send, { input: { ...send.tool.input, ...fields } })), false);
  }
  for (const fields of [{ accepted: false }, { target: 'x' }, { targets: [] }, { receipt: undefined },
    ...[{ id: 'agent-1' }, { state: 'queued' }, { at: 1 }, { at: 15 }, { clientMessageId: 'x' }]
      .map(change => ({ receipt: { ...sent.receipt, ...change } }))]) {
    assert.equal(retry(verify, check, patch(send, { output: JSON.stringify({ ...sent, ...fields }) })), false);
  }
});
