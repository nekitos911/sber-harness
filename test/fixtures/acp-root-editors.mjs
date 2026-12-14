// Synthetic ACP peer. The runtime alone performs the requested file writes.
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const file = process.env.MOCK_EDITOR_JOB;
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const pending = new Map();
let serial = 0, writable = false;
function request(method, params) {
  const id = ++serial;
  return new Promise(resolve => {
    pending.set(id, resolve);
    send({ id, method, params });
  });
}

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params, result, error } = JSON.parse(line);
  if (!method) {
    pending.get(id)?.({ result, error });
    pending.delete(id);
    return;
  }
  const reply = result => send({ id, result });
  if (method === 'initialize') {
    writable = params.clientCapabilities.fs.writeTextFile;
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  }
  if (method === 'session/new') return reply({ sessionId: 'root-editor' });
  if (method !== 'session/prompt') return reply({});
  const { sessionId } = params;
  const update = update => send({ method: 'session/update', params: { sessionId, update } });
  const { call, permission, writes, pause } = JSON.parse(fs.readFileSync(file, 'utf8'));
  update(call);
  const grant = await request('session/request_permission', { ...permission, sessionId });
  if (pause) {
    fs.writeFileSync(file + '.ready', '');
    for (let i = 0; i < 500 && !fs.existsSync(file + '.go'); i++) await sleep(20);
  }
  const results = [];
  for (const write of writes) {
    const response = await request('fs/write_text_file', { sessionId, ...write });
    results.push(response.error?.code ?? 'written');
  }
  update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: results.includes('written') ? 'completed' : 'failed' });
  const text = JSON.stringify({ pid: process.pid, writable, choice: grant.result.outcome.optionId ?? grant.result.outcome.outcome, results });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  reply({ stopReason: 'end_turn' });
});
