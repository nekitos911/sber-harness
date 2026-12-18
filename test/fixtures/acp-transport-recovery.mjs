import fs from 'node:fs';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';

let sessionId = randomUUID();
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
  if (method === 'initialize') {
    if (PROBE_MODE === 'mixed-startup') {
      fs.appendFileSync(PROBE_LOG + '.opens', 'x');
      const count = fs.statSync(PROBE_LOG + '.opens').size;
      return send({ id, error: { code: count === 2 ? 503 : 500, message: 'Temporary provider error' } });
    }
    if (PROBE_MODE === 'startup-reconnect' || PROBE_MODE === 'inspection-reconnect' && fs.existsSync(PROBE_LOG)) {
      if (!fs.existsSync(PROBE_LOG + '.retry')) {
        fs.writeFileSync(PROBE_LOG + '.retry', 'failed');
        return send({ id, error: { code: -32603, message: 'Internal error: Connection error.' } });
      }
    }
    return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: PROBE_MODE === 'reload' }, authMethods: [] } });
  }
  if (method === 'session/load' && PROBE_MODE === 'reload') {
    const first = PROBE_LOG + '.loading';
    if (!fs.existsSync(first)) fs.writeFileSync(first, String(process.pid));
    if (fs.readFileSync(first, 'utf8') === String(process.pid)) {
      return send({ id, error: { code: -32603, message: 'Internal error', data: { details: 'Connection error.' } } });
    }
    sessionId = params.sessionId;
    return send({ id, result: { sessionId } });
  }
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
  if (PROBE_MODE === 'settled' || PROBE_MODE === 'settled-queued' || PROBE_MODE === 'closed-write' ||
      PROBE_MODE.startsWith('lost-frame-')) {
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
    if (PROBE_MODE.startsWith('lost-frame-')) {
      const shell = fs.readFileSync(new URL('./gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
        .trim().split(/\r?\n/).map(JSON.parse).find(m => m.params?.update?.toolCallId === 'call_shell4');
      shell.params.sessionId = sessionId;
      const prefix = JSON.stringify(shell).slice(0, -4);
      if (PROBE_MODE === 'lost-frame-limit') return process.stdout.write(prefix + 'x'.repeat(8 * 1024 * 1024));
      if (PROBE_MODE === 'lost-frame-eof') return process.stdout.write(prefix, () => process.exit(1));
      process.stdout.write(prefix + '\n');
    }
    if (PROBE_MODE !== 'settled-queued') return send({ id, error: { code: -32603, message: 'Internal error: Connection error.' } });
  } else if (!['terminated-clean', 'death-clean'].includes(PROBE_MODE)) {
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
    if (PROBE_MODE === 'connection-single' || PROBE_MODE === 'settled-queued' || PROBE_MODE === 'inspection-reconnect') return send({ id, error: {
      code: -32603, message: 'Internal error: Connection error.'
    } });
    if (PROBE_MODE === 'quota') return send({ id, error: { code: 429, message: 'Quota' } });
    send({ id, error: { code: -32603, message: 'Internal error', data: { details: '400: Terminated' } } });
  }, 15);
});
