import readline from 'node:readline';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const sessionId = randomUUID();
let current;
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const update = value => send({ method: 'session/update', params: { sessionId, update: value } });

readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (method === 'session/new') return send({ id, result: { sessionId } });
  if (method === 'session/cancel') return send({ id: current, result: { stopReason: 'cancelled' } });
  if (method !== 'session/prompt') return;
  current = id;
  const prompt = params.prompt[0].text;
  fs.appendFileSync(process.env.IDLE_RECOVERY_LOG, JSON.stringify({ prompt }) + '\n');
  if (prompt.includes('Восстановление прерванной работы') && process.env.IDLE_RECOVERY_MODE !== 'timeout-twice') {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Исход операции не подтверждён.' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  update({ sessionUpdate: 'tool_call', toolCallId: 'unknown-operation', title: 'Fixture operation' });
});
