import fs from 'node:fs';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

const sessionId = randomUUID();
const { PROBE_LOG, PROBE_RELEASE, PROBE_MODE, PROBE_WRITE, PROBE_WRITE_RESULT } = process.env;
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const update = value => send({ method: 'session/update', params: { sessionId, update: value } });
let current;
let release;

function report() {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Исход операции не подтверждён.' } });
  send({ id: current, result: { stopReason: 'end_turn' } });
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, error } = JSON.parse(line);
  if (id === 920 && !method) {
    fs.writeFileSync(PROBE_WRITE_RESULT, JSON.stringify(error ?? null));
    return report();
  }
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (method === 'session/new') return send({ id, result: { sessionId } });
  if (method === 'session/cancel') {
    clearInterval(release);
    return send({ id: current, result: { stopReason: 'cancelled' } });
  }
  if (method !== 'session/prompt') return;
  current = id;
  const prompt = params.prompt[0].text;
  fs.appendFileSync(PROBE_LOG, JSON.stringify({ sessionId, prompt, references: params.prompt.slice(1) }) + '\n');
  if (PROBE_MODE.startsWith('refusal-')) {
    const [, status, noise] = PROBE_MODE.split('-');
    if (noise) process.stderr.write('registered event hook-execution-response\n');
    return setTimeout(() => send({ id, error: { code: -32603, message: 'Internal error',
      data: { details: 'HTTP ' + status + ' request failed' } } }), 40);
  }
  if (PROBE_MODE.startsWith('parallel-')) {
    for (const toolCallId of PROBE_MODE.slice(9)) {
      update({ sessionUpdate: 'tool_call', title: 'read_file', toolCallId,
        _meta: { toolName: 'read_file', provenance: 'builtin' }, rawInput: { file_path: toolCallId } });
    }
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed', rawOutput: 'OK' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'failed', rawOutput: 'Read failed' });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (prompt.includes('Восстановление прерванной работы')) {
    if (PROBE_MODE === 'unverified') return send({ id, result: { stopReason: 'end_turn' } });
    if (PROBE_MODE === 'death-write') {
      return send({ id: 920, method: 'fs/write_text_file', params: { sessionId, path: PROBE_WRITE, content: 'must not write' } });
    }
    return report();
  }
  if (prompt.includes('NEXT-QUEUED-FIXTURE') || prompt.includes('Продолжение после сверки')) {
    update({ sessionUpdate: 'plan', entries: [{ content: 'Проверить сборку', status: 'completed' }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Работа завершена' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (PROBE_MODE === 'settled' || PROBE_MODE === 'closed-write') {
    if (PROBE_MODE === 'closed-write') {
      update({ sessionUpdate: 'tool_call', title: 'write_file', toolCallId: 'bare-write',
        _meta: { toolName: 'write_file', provenance: 'builtin' }, rawInput: { file_path: PROBE_WRITE } });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'bare-write', status: 'completed', rawOutput: 'done' });
    }
    update({ sessionUpdate: 'plan', entries: [
      { content: 'Сверить изменения', status: 'completed' }, { content: 'Проверить сборку', status: 'in_progress' }
    ] });
    update({ sessionUpdate: 'tool_call', title: 'read_file', toolCallId: 'current-plan',
      _meta: { toolName: 'read_file', provenance: 'builtin' }, rawInput: { file_path: 'docs/plans/feature.md' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'current-plan', status: 'completed', rawOutput: 'SENSITIVE_FILE_CONTENT' });
    return send({ id, error: { code: -32603, message: 'Internal error: Connection error.' } });
  }
  if (!['terminated-clean', 'death-clean'].includes(PROBE_MODE)) {
    update({ sessionUpdate: 'tool_call', toolCallId: 'uncertain', title: 'Synthetic Git operation' });
  }
  if (PROBE_MODE === 'idle') return;
  release = setInterval(() => {
    if (!fs.existsSync(PROBE_RELEASE)) return;
    clearInterval(release);
    if (PROBE_MODE === 'frame-limit') return process.stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));
    if (PROBE_MODE.startsWith('death') || PROBE_MODE === 'unverified') return process.exit(17);
    if (PROBE_MODE === 'connection') return send({ id, error: {
      code: -32603, message: 'Internal error', data: { details: 'Connection error.' }
    } });
    if (PROBE_MODE === 'connection-single') return send({ id, error: {
      code: -32603, message: 'Internal error: Connection error.'
    } });
    if (PROBE_MODE === 'quota') return send({ id, error: { code: 429, message: 'Quota' } });
    send({ id, error: { code: -32603, message: 'Internal error', data: { details: '400: Terminated' } } });
  }, 15);
});
