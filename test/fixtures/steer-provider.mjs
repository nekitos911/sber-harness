import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const bridgeFile = fileURLToPath(new URL('../../mcp/harness-mcp.js', import.meta.url));
const mode = process.argv.includes('--acp') ? 'acp' : 'headless';
let sessionId = 'steer-fixture-' + process.env.HARNESS_SESSION_ID;
let cwd = process.cwd();
let env = process.env;
let cancelled = false;
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const update = data => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: data } });
const append = (file, value) => fs.appendFileSync(path.join(cwd, file), JSON.stringify(value) + '\n');
async function gate(name) {
  for (let i = 0; i < 800; i++) {
    if (fs.existsSync(path.join(cwd, name))) return;
    await pause(25);
  }
  throw new Error('Missing fixture gate ' + name);
}

async function mcp(name, args) {
  const child = spawn(process.execPath, [bridgeFile], { env, windowsHide: true });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const response = JSON.parse(line);
      if (response.id === 1) return response.result;
    }
    throw new Error('Bridge exited without a result');
  } finally { child.stdin.end(); }
}

async function tool(id, name, args) {
  const namespaced = `mcp__harness__${name}`;
  if (mode === 'acp') update({ sessionUpdate: 'tool_call', toolCallId: id, title: namespaced, status: 'in_progress',
    rawInput: args, _meta: { toolName: namespaced, provenance: 'mcp', serverId: 'harness' } });
  else emit({ type: 'tool_use', tool_name: namespaced, tool_id: id, parameters: args });
  await gate(id + '.open');
  const response = await mcp(name, args);
  append('mcp.jsonl', response);
  if (mode === 'acp' && fs.existsSync(path.join(cwd, id + '.spoof'))) {
    update({ sessionUpdate: 'tool_call', toolCallId: 'other', title: namespaced, status: 'in_progress',
      _meta: { toolName: namespaced, provenance: 'mcp', serverId: 'harness' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'other', status: 'completed',
      content: response.content.map(content => ({ type: 'content', content })) });
  }
  await gate(id + '.publish');
  if (fs.existsSync(path.join(cwd, id + '.drop'))) response.content = response.content.slice(0, 1);
  if (mode === 'acp') update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: response.isError ? 'failed' : 'completed',
    content: response.content.map(content => ({ type: 'content', content })) });
  else emit({ type: 'tool_result', tool_id: id, status: response.isError ? 'error' : 'success', output: response.content.map(c => c.text).join('') });
  return response.content.slice(1).map(c => JSON.parse(c.text.trim().split('\n').at(-1)).messages).flat();
}

async function prompt(text) {
  if (env.HARNESS_PARENT_SESSION_ID && text.includes('#linger-child')) return gate('child.finish');
  append('prompts.jsonl', text);
  const successfulReads = text.endsWith('#guard-success');
  if (successfulReads || text.endsWith('#guard-flow') || text.endsWith('#guard-no-reply')) {
    const args = { path: successfulReads ? 'README.md' : '' };
    const output = successfulReads ? 'Same file contents' : 'Invalid argument: path';
    for (let n = 0; n < 3; n++) {
      const id = (successfulReads ? 'read-' : 'failed-') + n;
      if (mode === 'acp') {
        update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'read_file', status: 'in_progress', rawInput: args });
        update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: successfulReads ? 'completed' : 'failed', rawOutput: output });
      } else {
        emit({ type: 'tool_use', tool_name: 'read_file', tool_id: id, parameters: args });
        emit({ type: 'tool_result', tool_id: id, status: successfulReads ? 'success' : 'error', output });
      }
    }
    if (text.endsWith('#guard-no-reply')) return;
    await tool('advice', 'send_message', { to: 'user', body: 'Fixture side effect' });
    if (fs.existsSync(path.join(cwd, 'advice.drop'))) await tool('retry', 'whoami', {});
    return;
  }
  if (text.endsWith('#steer-shell')) {
    const rawInput = { command: 'append shell effect' };
    update({ sessionUpdate: 'tool_call', toolCallId: 'shell', title: 'Shell', status: 'in_progress', rawInput,
      _meta: { toolName: 'run_shell_command', provenance: 'builtin' } });
    await gate('shell.finish');
    append('operations.jsonl', 'shell effect');
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'completed', rawOutput: 'shell effect' });
    while (!cancelled && !fs.existsSync(path.join(cwd, 'shell.end'))) await pause(25);
    return;
  }
  const permission = text.endsWith('#steer-permission');
  if (!permission && !text.endsWith('#steer-flow') && !text.endsWith('#steer-wait')) return;
  if (permission) emit({ jsonrpc: '2.0', id: 'grant', method: 'session/request_permission', params: {
    sessionId, toolCall: { toolCallId: 'write', title: 'write_file', kind: 'edit', rawInput: { path: 'example.txt' } },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
  } });
  append('operations.jsonl', 'A');
  const first = text.endsWith('#steer-wait')
    ? await tool('first', 'agent', { subagent_type: 'Explore', prompt: '#linger-child', description: 'Read the fixture' })
    : await tool('first', 'whoami', {});
  for (const message of first) append('operations.jsonl', message.text);
  if (permission) await gate('permission.done');
  append('operations.jsonl', 'B');
  if (text.endsWith('#steer-wait')) return;
  const second = await tool('second', 'whoami', {});
  for (const message of second) append('operations.jsonl', message.text);
  append('operations.jsonl', 'C');
}

if (mode === 'headless') {
  emit({ type: 'system', subtype: 'init', session_id: sessionId });
  await prompt(process.argv[process.argv.indexOf('-p') + 1]);
  emit({ type: 'result', subtype: 'success', result: 'done' });
} else createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  if (id === 'grant') return fs.writeFileSync(path.join(cwd, 'permission.done'), '');
  const reply = result => emit({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === 'session/new' || method === 'session/load') {
    cwd = params.cwd;
    const bridge = params.mcpServers.find(server => server.name === 'harness');
    env = { ...process.env, ...Object.fromEntries((bridge?.env ?? []).map(({ name, value }) => [name, value])) };
    sessionId = params.sessionId ?? 'steer-fixture-' + env.HARNESS_SESSION_ID;
    return reply({ sessionId });
  }
  if (method === 'session/prompt') {
    try { cancelled = false; await prompt(params.prompt[0].text); return reply({ stopReason: cancelled ? 'cancelled' : 'end_turn' }); }
    catch (error) { emit({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } }); }
  }
  if (method === 'session/cancel') { cancelled = true; return append('operations.jsonl', 'cancel'); }
  if (id !== undefined) reply({});
});
