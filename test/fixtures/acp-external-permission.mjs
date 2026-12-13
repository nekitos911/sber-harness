// Synthetic ACP peer. No actual tool calls or MCP connections.
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const pending = new Map();
const attempts = new Map();
let next = 0;

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) return pending.get(id)?.(result);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === 'session/new') return send({ id, result: { sessionId: randomUUID() } });
  if (method === 'session/load') return send({ id, result: {} });
  if (method !== 'session/prompt') return;
  const { sessionId } = params;
  const text = params.prompt[0].text;
  if (process.env.MOCK_PERMISSION_LOG) fs.appendFileSync(process.env.MOCK_PERMISSION_LOG,
    JSON.stringify({ sessionId, pid: process.pid, text }) + '\n');
  const update = update => send({ method: 'session/update', params: { sessionId, update } });
  const attempt = 1 + (attempts.get(sessionId) ?? 0);
  attempts.set(sessionId, attempt);
  if (attempt <= Number(process.env.MOCK_PERMISSION_NO_NAME) || (attempt === 1 && text.includes('#correct-tool'))) {
    update({ sessionUpdate: 'tool_call', toolCallId: 'unnamed', title: 'ToolCall', status: 'pending', rawInput: {},
      _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'unnamed', status: 'failed',
      content: [{ type: 'content', content: { type: 'text',
        text: fs.readFileSync(new URL('./gigacode.bridge-no-name.txt', import.meta.url), 'utf8').trim() } }] });
    if (!text.includes('#correct-tool')) return send({ id, result: { stopReason: 'end_turn' } });
  }
  const repeat = process.env.MOCK_PERMISSION_REPEAT === '1';
  const exercise = process.env.MOCK_PERMISSION_FRAMES === '1';
  const requests = exercise ? JSON.parse(text) : { calls: [] };
  if (!exercise && (repeat || attempt === 1 && /#(mcp|local)-permission/.test(text))) {
    const local = !repeat && text.includes('#local-permission');
    const serverId = process.env.MOCK_PERMISSION_SERVER || 'fixture';
    const toolName = local ? 'run_shell_command' : 'mcp__' + serverId + '__validateSpec';
    const toolCall = { toolCallId: 'validation', title: 'Validate', rawInput: local ? { command: 'echo fixture' } : { document: 'spec' },
      _meta: local ? { toolName, provenance: 'builtin' } : { toolName, provenance: 'mcp', serverId } };
    update({ sessionUpdate: 'tool_call', status: 'pending', ...toolCall });
    requests.calls.push({ toolCall, options: [
      { optionId: 'always', kind: 'allow_always' }, { optionId: 'once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' },
    ] });
  }
  const outcomes = [];
  for (const { updates = [], ...args } of requests.calls) {
    for (const frame of updates) update(frame);
    const serial = ++next;
    const reply = await new Promise(resolve => {
      pending.set(serial, resolve);
      send({ id: serial, method: 'session/request_permission', params: { sessionId, ...args } });
    });
    pending.delete(serial);
    outcomes.push(reply?.outcome);
    if (!exercise) {
      const ok = reply?.outcome?.optionId === 'once';
      const output = ok ? 'Validated' : 'Tool ' + args.toolCall._meta.toolName + ' was canceled by the user.';
      update({ sessionUpdate: 'tool_call_update', toolCallId: args.toolCall.toolCallId, status: ok ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: output } }] });
      if (!ok && process.env.MOCK_PERMISSION_GATE) {
        fs.writeFileSync(process.env.MOCK_PERMISSION_GATE + '.ready', '');
        for (let i = 0; i < 400 && !fs.existsSync(process.env.MOCK_PERMISSION_GATE); i++) await pause(25);
      }
      if (!ok && (repeat || !text.includes('#end-turn'))) return send({ id, result: { stopReason: 'cancelled' } });
    }
  }
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: exercise ? JSON.stringify(outcomes) : 'Mock response' } });
  send({ id, result: { stopReason: requests.stopReason ?? 'end_turn' } });
});
