// A scripted ACP peer. Commands only record their effect; the Harness MCP server is real.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

let sessionId, bridge;
const wrapped = process.env.MOCK_CHECK_IN_WRAPPER === '1' &&
  JSON.parse(fs.readFileSync(new URL('./gigacode.acp-check-in-26.11.141.live.json', import.meta.url), 'utf8'));
const permissions = new Map();
const emit = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = data => emit({ method: 'session/update', params: { sessionId, update: data } });
// Keep test synchronization out of a read-only plan's project snapshot.
const controls = process.env.MOCK_CHECK_IN_DIR || '.';
const record = value => fs.appendFileSync(path.join(controls, 'steps.jsonl'), JSON.stringify(value) + '\n');

function gate(file) {
  return new Promise((resolve, reject) => {
    const watcher = fs.watch(controls, check);
    const timer = setTimeout(() => { watcher.close(); reject(new Error('Missing gate ' + file)); }, 15000);
    function check() {
      if (!fs.existsSync(path.join(controls, file))) return;
      clearTimeout(timer);
      watcher.close();
      resolve();
    }
    check();
  });
}

async function shell(id, command) {
  update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Shell', status: 'in_progress',
    rawInput: { command }, _meta: { toolName: 'run_shell_command', provenance: 'builtin' } });
  if (id === 'A') await gate('finish-A');
  record(command);
  update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: command });
}

async function prompt() {
  record('prompt');
  await shell('A', 'effect A');
  const env = { ...process.env, ...Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])) };
  const child = spawn(bridge.command, bridge.args, { env, windowsHide: true });
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function rpc(id, method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const reply = JSON.parse((await reader.next()).value);
    if (reply.id !== id || !reply.result || reply.result.isError) throw new Error('Failed MCP request: ' + method);
    return reply.result;
  }
  async function checkIn(id) {
    const name = 'mcp__harness__check_in';
    if (wrapped) {
      update({ ...wrapped.start, toolCallId: id });
      const requestId = 'permit-' + id;
      const grant = new Promise(resolve => permissions.set(requestId, resolve));
      emit({ id: requestId, method: 'session/request_permission', params: {
        sessionId, toolCall: { ...wrapped.permission, toolCallId: id },
        options: [{ kind: 'allow_once', optionId: 'once' }, { kind: 'reject_once', optionId: 'reject' }],
      } });
      if ((await grant)?.outcome?.optionId !== 'once') throw new Error('check_in was not approved');
    } else update({ sessionUpdate: 'tool_call', toolCallId: id, title: name, status: 'in_progress', rawInput: {},
      _meta: { toolName: name, provenance: 'mcp', serverId: 'harness' } });
    if (id === 'first') await gate('check-in');
    const { content } = await rpc(id, 'tools/call', { name: 'check_in', arguments: {} });
    const messages = content[1] ? JSON.parse(content[1].text.trim().split('\n').at(-1)).messages : [];
    record({ id, blocks: content.length, messages: messages.length, result: JSON.parse(content[0].text) });
    if (id === 'first') await gate('echo');
    update({ sessionUpdate: 'tool_call_update', ...wrapped.finish, toolCallId: id, status: 'completed',
      content: content.map(content => ({ type: 'content', content })) });
    return messages;
  }
  try {
    await rpc('init', 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const { tools } = await rpc('list', 'tools/list', {});
    const tool = tools.find(item => item.name === 'check_in');
    record({ readOnly: tool?.annotations?.readOnlyHint, schema: tool?.inputSchema });
    const corrections = await checkIn('first');
    const change = corrections.find(m => m.role === 'user');
    await shell('B', change?.text ?? 'original B');
    // Simulate a second call after the correction was consumed. Never wait for new work.
    await checkIn('repeat');
    // Let the plan test inspect the original lease before the prompt ends.
    if (process.env.MOCK_CHECK_IN_DIR) await gate('finish-plan');
  } finally { child.stdin.end(); }
}

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params, result } = JSON.parse(line);
  if (permissions.has(id)) { permissions.get(id)(result); permissions.delete(id); return; }
  if (method === 'session/cancel') return record('cancel');
  if (method === 'initialize') return emit({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === 'session/new' || method === 'session/load') {
    bridge = params.mcpServers.find(server => server.name === 'harness');
    sessionId = params.sessionId ?? 'mock-check-in';
    return emit({ id, result: { sessionId, ...(wrapped && { models: {
      currentModelId: 'GigaCode', availableModels: [{ modelId: 'GigaCode' }] } }) } });
  }
  if (method === 'session/prompt') {
    try { await prompt(); return emit({ id, result: { stopReason: 'end_turn' } }); }
    catch (error) { return emit({ id, error: { code: -32603, message: error.message } }); }
  }
  if (id !== undefined) emit({ id, result: {} });
});
