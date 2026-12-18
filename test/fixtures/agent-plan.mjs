// Local ACP peer. No tools run: the frames describe a rejected write and an accepted late input.
import { createInterface } from 'node:readline';

const emit = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
let progress = 0;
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
    if (prompt.includes('#progress') || progress) {
      progress++;
      update({ sessionUpdate: 'plan', entries: entries.map((step, index) => ({
        ...step, status: index < progress - 1 ? 'completed' : index === progress - 1 ? 'in_progress' : 'pending',
      })) });
    } else if (prompt.includes('#question-before-work')) {
      update({ sessionUpdate: 'plan', entries });
      update({ sessionUpdate: 'tool_call', toolCallId: 'clarification', status: 'pending', title: 'Question',
        _meta: { toolName: 'ask_user_question', provenance: 'builtin' }, rawInput: { questions: [{ question: 'Куда сохранить?' }] } });
      reply({ stopReason: 'end_turn' });
      continue;
    } else if (prompt.includes('#after-answer')) {
      if (process.env.MOCK_STALE_PLAN === 'checked') {
        for (const id of ['compare', 'report']) {
          update({ sessionUpdate: 'tool_call', toolCallId: id, status: 'pending', kind: 'execute',
            _meta: { toolName: 'run_shell_command', provenance: 'builtin' }, rawInput: { command: 'node ' + id + '.js' } });
          update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed',
            rawOutput: { type: 'shell_result', version: 1, exitCode: 0, outcome: 'completed' } });
        }
      } else {
        update({ sessionUpdate: 'tool_call', toolCallId: 'read', status: 'pending', title: 'Read',
          _meta: { toolName: 'read_file', provenance: 'builtin' }, rawInput: { file_path: 'example.txt' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed', rawOutput: 'OK' });
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text',
        text: prompt.includes('todo_write') ? 'Следующий шаг — сверить оставшиеся пункты.' : 'Нет инструкции по актуализации' } });
      reply({ stopReason: 'end_turn' });
      continue;
    } else if (prompt.includes('read_chat_history') && prompt.includes('todo_write') && prompt.includes('В прежнем плане')) {
      if (process.env.MOCK_STALE_PLAN === 'checked' && prompt.includes('не повторяй команды') && prompt.includes('completed')) {
        const todos = entries.map((entry, i) => ({ ...entry, id: String(i + 1), status: entry.status === 'cancelled' ? 'cancelled' : 'completed' }));
        update({ sessionUpdate: 'tool_call', toolCallId: 'finish', status: 'pending',
          _meta: { toolName: 'todo_write', provenance: 'builtin' }, rawInput: { todos } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'finish', status: 'completed', rawOutput: 'OK' });
      }
      if (!process.env.MOCK_STALE_PLAN) update({ sessionUpdate: 'plan',
        entries: entries.map(step => step.status === 'cancelled' ? step : { ...step, status: 'completed' }) });
    } else if (prompt.endsWith('#clear')) update({ sessionUpdate: 'plan', entries: [] });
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
