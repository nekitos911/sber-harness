import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';

if (resolve(process.env.COMMIT_PROOF_DIR) !== process.cwd() || !existsSync('proof-fixture.txt')) process.exit(1);
const sessionId = 'proof-' + process.env.HARNESS_SESSION_ID;
const emit = packet => console.log(JSON.stringify({ jsonrpc: '2.0', ...packet }));
const update = data => emit({ method: 'session/update', params: { sessionId, update: data } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  else if (method === 'session/new' || method === 'session/load') emit({ id, result: { sessionId } });
  else if (method === 'session/prompt') {
    const command = 'git commit -m "Update fixture"';
    const toolCallId = 'local-commit';
    update({ sessionUpdate: 'tool_call', toolCallId, status: 'in_progress', rawInput: { command }, _meta: { toolName: 'run_shell_command' } });
    await delay(800);
    appendFileSync('README.md', 'changed');
    const git = (...args) => execFileSync('git', args, { windowsHide: true });
    git('add', 'README.md');
    git('commit', '-qm', 'Update fixture');
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'Command: ' + command + '\nDirectory: (root)\nOutput: fixture\nError: (none)\nExit Code: 1\nSignal: (none)\nProcess Group PGID: (none)' } }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Check the outcome' } });
    emit({ id, result: { stopReason: 'end_turn' } });
  } else if (id !== undefined) emit({ id, result: {} });
}
