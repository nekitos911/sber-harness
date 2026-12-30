import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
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
    const publish = process.env.COMMIT_PROOF_PUBLISH;
    const recorded = JSON.parse(readFileSync(new URL('./gigacode.acp-postcommit.live.json', import.meta.url), 'utf8'));
    const expand = text => text.replaceAll('{root}', process.cwd());
    const command = publish ? expand(recorded.commit) : 'git commit -m "Update fixture"';
    const toolCallId = 'local-commit';
    const shell = { sessionUpdate: 'tool_call', kind: 'execute', status: 'in_progress',
      _meta: { toolName: 'run_shell_command', provenance: 'builtin' } };
    update({ ...shell, toolCallId, rawInput: { command } });
    await delay(800);
    appendFileSync('README.md', 'changed');
    const git = (...args) => execFileSync('git', args, { windowsHide: true });
    git('add', 'README.md');
    let output = 'fixture';
    if (publish) {
      writeFileSync('.git/message.txt', 'Update fixture');
      output = git('commit', '-F', '.git/message.txt').toString() + git('rev-parse', 'HEAD').toString() + '0';
    } else git('commit', '-qm', 'Update fixture');
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: 'Command: ' + command + '\nDirectory: (root)\nOutput: ' + output + '\nError: (none)\nExit Code: 1\nSignal: (none)\nProcess Group PGID: (none)' } }] });
    if (publish) {
      const command = expand(recorded.push);
      update({ ...shell, toolCallId: 'published', rawInput: { command } });
      const ok = publish === 'success';
      if (ok) git('push', '-q', 'origin', 'HEAD:refs/heads/main');
      const remote = git('ls-remote', 'origin', 'refs/heads/main').toString().trimEnd();
      const receipt = 'Command: ' + command + '\nDirectory: (root)\nOutput: ' + remote + '\nError: (none)\nExit Code: ' + (ok ? 0 : 1) + '\nSignal: (none)\nProcess Group PGID: (none)';
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'published', status: ok ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: receipt } }] });
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Check the outcome' } });
    emit({ id, result: { stopReason: 'end_turn' } });
  } else if (id !== undefined) emit({ id, result: {} });
}
