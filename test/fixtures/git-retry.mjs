// Synthetic tool receipts, never executed as shell commands.
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const acp = process.argv.some(a => a === '--acp' || a === '--experimental-acp');
const sessionId = 'retry-' + process.env.HARNESS_SESSION_ID;
const emit = packet => process.stdout.write(JSON.stringify(packet) + '\n');
const update = data => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: data } });

function run() {
  for (const [i, [command, code, name = 'run_shell_command', receipt, id = 'step-' + i]] of JSON.parse(process.env.TEST_TOOL_STEPS).entries()) {
    const input = typeof command === 'string' ? { command } : command;
    const output = 'Command: ' + input.command + '\nDirectory: (root)\nOutput: fixture\nError: (none)\nExit Code: ' +
      code + '\nSignal: (none)\nProcess Group PGID: (none)';
    if (acp) {
      update({ sessionUpdate: 'tool_call', toolCallId: id, status: 'in_progress', rawInput: input, _meta: { toolName: name } });
      if (code === null) continue; // Only the enclosing prompt returns a result.
      update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: code ? 'failed' : 'completed',
        rawOutput: receipt ?? { type: 'shell_result', version: 1, exitCode: code, output: 'fixture' } });
    } else {
      emit({ type: 'tool_use', tool_id: id, tool_name: name, parameters: input });
      if (code === null) continue;
      emit({ type: 'tool_result', tool_id: id, status: code ? 'error' : 'success', output: receipt ? JSON.stringify(receipt) : output });
    }
  }
}

if (acp) createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => emit({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === 'session/new' || method === 'session/load') return reply({ sessionId });
  if (method === 'session/prompt') {
    const { TEST_INITIAL_PROMPT, TEST_FINISH_GATE } = process.env;
    if (!TEST_INITIAL_PROMPT || params.prompt.some(part => part.text?.includes(TEST_INITIAL_PROMPT))) {
      run();
      if (TEST_FINISH_GATE) {
        const deadline = Date.now() + 10000;
        while (!existsSync(TEST_FINISH_GATE) && Date.now() < deadline) await delay(20);
      }
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: params.prompt.some(part => part.text?.includes('Не повторяй предыдущее действие')) ? 'Принято без повтора' : 'Готово' } });
    return reply({ stopReason: 'end_turn' });
  }
  if (id !== undefined) reply({});
});
else {
  emit({ type: 'system', subtype: 'init', session_id: sessionId });
  run();
  emit({ type: 'result', subtype: 'success', result: 'Готово' });
}
