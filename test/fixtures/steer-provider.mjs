import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const bridgeFile = fileURLToPath(new URL('../../mcp/harness-mcp.js', import.meta.url));
const mode = process.argv.some(arg => arg === '--acp' || arg === '--experimental-acp') ? 'acp' : 'headless';
let sessionId = 'steer-fixture-' + process.env.HARNESS_SESSION_ID;
let cwd = process.cwd();
let env = process.env;
let cancelled = false;
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const update = data => emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: data } });
const append = (file, value) => fs.appendFileSync(path.join(cwd, file), JSON.stringify(value) + '\n');

const pending = new Map();
function readAsClient(id, file) {
  return new Promise(resolve => {
    pending.set(id, resolve);
    emit({ jsonrpc: '2.0', id, method: 'fs/read_text_file', params: { sessionId, path: file } });
  });
}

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
  if (text.includes('#project-batch')) {
    for (const [index, subdir] of ['repo', 'repo', 'other'].entries()) {
      const id = 'build-' + index;
      const folder = path.join(cwd, subdir);
      const rawInput = index === 2 ? { command: 'cd /d "' + folder + '" && npm run build' }
        : { cwd: folder, command: 'npm run build' };
      update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Shell', status: 'in_progress', rawInput,
        _meta: { toolName: 'run_shell_command', provenance: 'builtin' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed',
        rawOutput: { type: 'shell_result', version: 1, exitCode: 0, output: 'done' } });
      await tool('after-' + index, 'check_in', {});
    }
    await tool('again', 'check_in', {});
    return;
  }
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
  if (text.includes('#steer-native-batch')) {
    const begin = id => update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Shell', status: 'in_progress',
      rawInput: { command: 'append ' + id }, _meta: { toolName: 'run_shell_command', provenance: 'builtin' } });
    const finish = id => {
      append('operations.jsonl', id);
      update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed',
        rawOutput: { type: 'shell_result', version: 1, exitCode: 0, output: 'done' } });
    };
    update({ sessionUpdate: 'plan', entries: [{ content: 'Проверить первый вариант', status: 'in_progress' }] });
    begin('native-a');
    begin('native-b');
    await gate('a.done');
    finish('native-a');
    await gate('b.done');
    finish('native-b');
    while (!cancelled && !fs.existsSync(path.join(cwd, 'native.end'))) await pause(25);
    return;
  }
  if (text.includes('#native-correction')) {
    append('operations.jsonl', 'new decision');
    update({ sessionUpdate: 'plan', entries: [{ content: 'Сверить новое условие', status: 'completed' }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Уточнение учтено' } });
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
  if (text.endsWith('#next-question')) {
    const answers = await tool('next', 'ask', { question: 'Логи приложить?', blocking: false });
    for (const answer of answers) append('operations.jsonl', answer);
    return;
  }
  const files = text.includes('#steer-files');
  if (!permission && !files && !text.endsWith('#steer-flow') && !text.endsWith('#steer-wait')) return;
  if (permission) emit({ jsonrpc: '2.0', id: 'grant', method: 'session/request_permission', params: {
    sessionId, toolCall: { toolCallId: 'write', title: 'write_file', kind: 'edit', rawInput: { path: 'example.txt' } },
    options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
  } });
  append('operations.jsonl', 'A');
  const first = files ? await tool('first', 'workspace_ops', { action: 'areas' }) : text.endsWith('#steer-wait')
    ? await tool('first', 'agent', { subagent_type: 'Explore', prompt: '#linger-child', description: 'Read the fixture' })
    : await tool('first', 'whoami', {});
  for (const message of first) {
    append('operations.jsonl', message.text);
    if (files) {
      const file = message.text.split('\n\nВложения:\n1. ')[1];
      const roots = process.argv.flatMap((arg, i) => arg === '--include-directories' ? [process.argv[i + 1]] : []);
      if (!file || !roots.includes(path.dirname(file))) throw new Error('Attachment not in a granted directory');
      append('image.jsonl', { bytes: fs.readFileSync(file).toString('base64'), roots });
      if (mode === 'acp') {
        const archive = text.split('Вложения:\n1. ')[1].split('\n')[0];
        const draft = JSON.parse(fs.readFileSync(path.join(cwd, 'unpublished.json'), 'utf8'));
        const allowed = await readAsClient('sent-copy', archive);
        const denied = await readAsClient('draft', draft);
        const planted = await readAsClient('planted', path.join(path.dirname(file), 'extra.txt'));
        append('client-read.jsonl', { sent: allowed.result?.content, draftDenied: !!denied.error, plantedDenied: !!planted.error });
      }
    }
  }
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
  if (pending.has(id) && !method) {
    pending.get(id)(JSON.parse(line));
    pending.delete(id);
    return;
  }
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
    if (params.prompt[0].text.endsWith('#self-check-in')) {
      append('prompts.jsonl', 'initial');
      reply({ stopReason: 'end_turn' });
      await gate('self.begin');
      for (const [step, name] of [['busy', 'whoami'], ['checkpoint', 'check_in']]) {
        const messages = await tool(step, name, {});
        append('operations.jsonl', [step, ...messages.map(m => m.text)]);
      }
      return;
    }
    try { cancelled = false; await prompt(params.prompt[0].text); return reply({ stopReason: cancelled ? 'cancelled' : 'end_turn' }); }
    catch (error) { emit({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } }); }
  }
  if (method === 'session/cancel') { cancelled = true; return append('operations.jsonl', 'cancel'); }
  if (id !== undefined) reply({});
});
