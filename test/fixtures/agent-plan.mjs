// Local ACP peer. No tools run: the frames describe a rejected write and an accepted late input.
import { createInterface } from 'node:readline';

const emit = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const entries = [
  { content: 'Проверить срок', status: 'pending' },
  { content: 'Сверить тариф', status: 'in_progress' },
  { content: 'Старый расчёт', status: 'cancelled' },
];

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  const reply = result => emit({ id, result });
  if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  else if (method === 'session/new') reply({ sessionId: 'mock-plan' });
  else if (method === 'session/prompt') {
    const update = update => emit({ method: 'session/update', params: { sessionId: params.sessionId, update } });
    const prompt = params.prompt[0].text.trim();
    if (prompt.endsWith('#clear')) update({ sessionUpdate: 'plan', entries: [] });
    else if (prompt.endsWith('#reject') || prompt.endsWith('#accept')) {
      const failed = prompt.endsWith('#reject');
      const call = { toolCallId: failed ? 'reject' : 'accept', title: 'TodoWrite', kind: 'other',
        _meta: { toolName: 'todo_write', provenance: 'builtin' } };
      const todos = failed ? [{ content: 'Отклонённый шаг', status: 'pending' }]
        : entries.map((entry, i) => ({ ...entry, id: String(i + 1), status: i === 1 ? 'completed' : entry.status }));
      update({ ...call, sessionUpdate: 'tool_call', status: 'pending', rawInput: failed ? { todos } : {} });
      update({ ...call, sessionUpdate: 'tool_call_update', status: failed ? 'failed' : 'completed',
        ...(!failed && { rawInput: { todos } }), rawOutput: failed ? 'Missing id' : 'OK' });
    } else update({ sessionUpdate: 'plan', entries });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Проверка завершена' } });
    reply({ stopReason: 'end_turn' });
  } else reply({});
}
