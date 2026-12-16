import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const sessionId = 'idle-fixture';
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const update = (value, session = sessionId) => send({ method: 'session/update', params: { sessionId: session, update: value } });
const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const call = toolCallId => update({ sessionUpdate: 'tool_call', toolCallId, title: 'Fixture build' });
const result = toolCallId => update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
let permission;
let current;
let waitOutStop;

readline.createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  if (method === 'session/new') return send({ id, result: { sessionId } });
  if (method === 'session/load') return send({ id, result: { sessionId } });
  if (method === 'session/cancel') {
    if (!waitOutStop) send({ id: current, result: { stopReason: 'cancelled' } });
    return;
  }
  if (id === 'permit' && !method) return permission?.();
  if (method !== 'session/prompt') return;
  const text = params.prompt[0].text;
  if (text.includes('#idle-ready')) return send({ id, result: { stopReason: 'end_turn' } });
  if (text.includes('#idle-mcp-ask')) {
    current = id;
    waitOutStop = false;
    update({ sessionUpdate: 'tool_call', toolCallId: 'mcp-ask-' + id, title: 'Harness question',
      _meta: { toolName: 'mcp__harness__ask', provenance: 'mcp', serverId: 'harness' }, rawInput: { question: 'Choose?' } });
    return;
  }
  const mode = text.includes('#idle-noise') ? 'noise' : text;
  current = id;
  waitOutStop = mode === 'stop';
  if (waitOutStop) {
    update(chunk('ready to stop'));
    return;
  }
  if (mode === 'permission' || mode === 'question-silent') {
    await new Promise(resolve => {
      permission = resolve;
      send({ id: 'permit', method: 'session/request_permission', params: { sessionId,
        toolCall: { toolCallId: 'confirmation', title: 'Fixture question', _meta: { toolName: 'ask_user_question' },
          rawInput: { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] } },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }] } });
    });
    if (mode === 'question-silent') await sleep(1450);
  } else {
    if (mode === 'long-text' || mode === 'long-tools') {
      for (let i = 0; i < 4200; i++) {
        if (mode === 'long-text') update(chunk('token ' + i));
        else { call('tool-' + i); result('tool-' + i); }
      }
    }
    for (let n = 0; n < 8; n++) {
      if (mode === 'long-text' || mode === 'long-tools') {
        for (let copy = 0; copy < 20; copy++) update(chunk('same text'));
        if (mode === 'long-text') update(chunk('continued ' + n));
        else { call('tail-' + n); result('tail-' + n); }
      } else if (mode === 'progress' || mode === '/compress' || mode === '/context') {
        if (n === 0) call('build');
        else update({ sessionUpdate: 'tool_call_update', toolCallId: 'build', status: 'in_progress', rawOutput: 'step ' + n });
      } else if (mode === 'noise') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'running', title: 'Fixture call' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'running', status: 'in_progress', rawOutput: 'same progress' });
        update(chunk('same text'));
        update(chunk('foreign ' + n), 'other-session');
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' }, _meta: { usage: { inputTokens: n } } });
        update({ sessionUpdate: 'current_model_update', modelId: 'model-' + n });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'unseen', status: 'in_progress', rawOutput: 'unknown ' + n });
        send({ method: 'heartbeat', params: { sessionId } });
      }
      await sleep(220);
    }
    if (mode === 'noise') update(chunk('late result text'));
  }
  send({ id, result: { stopReason: 'end_turn' } });
});
