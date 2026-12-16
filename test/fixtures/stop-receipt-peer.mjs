import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const { STOP_FIXTURE_MODE: mode, STOP_FIXTURE_LOG: log, STOP_FIXTURE_MARKER: marker } = process.env;
const acp = !process.argv.includes('-p');
const sessionId = 'stop-fixture-session';
const send = event => process.stdout.write(JSON.stringify(event) + '\n');
const rpc = event => send({ jsonrpc: '2.0', ...event });
const update = update => rpc({ method: 'session/update', params: { sessionId, update } });
const call = (id, name, input) => acp
  ? update({ sessionUpdate: 'tool_call', title: name, toolCallId: id, rawInput: input,
    _meta: { toolName: name, provenance: 'builtin' } })
  : send({ type: 'tool_use', tool_id: id, tool_name: name, parameters: input });
const result = (id, status, output) => acp
  ? update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: output })
  : send({ type: 'tool_result', tool_id: id, status, output });

function run(prompt, id) {
  const next = prompt.includes('NEXT-STOP-FIXTURE');
  const inspection = prompt.includes('Восстановление прерванной работы');
  const original = !next && !inspection && prompt.includes('ORIGINAL-STOP-FIXTURE');
  appendFileSync(log, original ? 'original\n' : next ? 'next\n' : 'inspection\n');
  if (!original) {
    call('inspection', 'read_file', { path: 'marker.txt' });
    result('inspection', 'success', 'observed');
    if (acp) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic report' } });
      rpc({ id, result: { stopReason: 'end_turn' } });
    } else {
      send({ type: 'message', role: 'assistant', content: 'Synthetic report' });
      send({ type: 'result', status: 'success' });
    }
    return;
  }
  if (mode === 'silent') return;
  for (const id of ['search-a', 'search-b']) {
    call(id, 'tool_search', { query: id });
    result(id, 'success', 'synthetic tools');
  }
  if (mode === 'completed-read') {
    call('operation', 'mcp__fixture__list_items', {});
    result('operation', 'success', 'items');
  } else if (mode === 'running-read') {
    call('operation', 'read_file', { path: 'marker.txt' });
  } else if (['mcp-write', 'shell-write', 'completed-write', 'unconfirmed-write'].includes(mode)) {
    const shell = ['shell-write', 'unconfirmed-write'].includes(mode);
    call('operation', shell ? 'run_shell_command' : 'mcp__fixture__change_status',
      shell ? { command: 'append synthetic marker' } : { status: 'synthetic' });
    appendFileSync(marker, 'effect\n');
    if (mode === 'completed-write') result('operation', 'success', 'confirmed');
    if (mode === 'unconfirmed-write') result('operation', 'unknown', 'no confirmation');
  }
}

if (acp) {
  let promptId;
  createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line);
    if (method === 'initialize') {
      if (mode === 'before-send') appendFileSync(log, 'initializing\n');
      else rpc({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    }
    if (method === 'session/new') rpc({ id, result: { sessionId } });
    if (method === 'session/prompt') {
      promptId = id;
      run(params.prompt[0].text, id);
    }
    if (method === 'session/cancel') rpc({ id: promptId, result: { stopReason: 'cancelled' } });
  });
} else {
  const prompt = process.argv[process.argv.indexOf('-p') + 1];
  send({ type: 'init', session_id: sessionId });
  run(prompt);
  if (prompt.includes('ORIGINAL-STOP-FIXTURE')) setInterval(() => {}, 1000);
}
