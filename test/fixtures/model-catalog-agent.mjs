import fs from 'node:fs';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const state = () => JSON.parse(fs.readFileSync(process.env.CATALOG_FIXTURE_STATE, 'utf8'));
const log = (event) => fs.appendFileSync(process.env.CATALOG_FIXTURE_LOG, JSON.stringify(event) + '\n');
const send = (value) => process.stdout.write(JSON.stringify(value) + '\n');
const args = process.argv.slice(2);
const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;

if (args.includes('--experimental-acp') || args.includes('--acp')) {
  const sessions = new Map();
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id == null) continue;
    const reply = (result) => send({ jsonrpc: '2.0', id, result });
    const fail = (message, code = 400, data) => send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
    const snapshot = state();
    log({ method, pid: process.pid, model: params?.modelId ?? params?.value ?? sessions.get(params?.sessionId), argvModel: option('--model'), snapshot: snapshot.models, at: Date.now(),
      ...(snapshot.traceSession && params?.sessionId && { sessionId: params.sessionId }),
      ...(method === 'session/set_config_option' && { configId: params.configId }),
      ...(method === 'session/prompt' ? { prompt: params.prompt.map(item => item.text).join('') } : {}) });
    if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    else if (method === 'session/new' || method === 'session/load') {
      if (snapshot.newGate && method === 'session/new') {
        const deadline = Date.now() + 10000;
        while (!fs.existsSync(snapshot.newGate) && Date.now() < deadline) await delay(25);
      }
      const sessionId = params.sessionId || `fixture-${process.pid}-${id}`;
      sessions.set(sessionId, snapshot.current);
      const models = { ...(snapshot.partial ? {} : { currentModelId: snapshot.current }),
        availableModels: snapshot.models.map(modelId => ({ modelId, name: modelId })) };
      reply({ ...(method === 'session/new' ? { sessionId } : {}), ...(snapshot.frame ?? { models }) });
    } else if (method === 'session/set_config_option') {
      if (snapshot.configUnsupported) {
        fail('Method not found', -32601);
        continue;
      }
      const option = snapshot.frame?.configOptions?.find(row => row.id === params.configId);
      if (params.configId !== 'model' || !option?.options.some(row => row.value === params.value)) {
        fail('Invalid model option', -32602);
        continue;
      }
      if (snapshot.rejectSelection === params.value) {
        fail('Model is not present in the current backend catalogue', -32602);
        continue;
      }
      sessions.set(params.sessionId, params.value);
      if (snapshot.selectedModel) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
        update: { sessionUpdate: 'current_model_update', modelId: snapshot.selectedModel } } });
      if (snapshot.configTimeout) continue;
      reply(snapshot.configReply ?? { configOptions: [{ ...option, currentValue: params.value }] });
    } else if (method === 'session/set_model') {
      if (snapshot.rejectSelection === params.modelId) fail('Internal error', -32603, { details: '404 Model not found' });
      else if (!snapshot.models.includes(params.modelId)) fail('Model is not present in the current backend catalogue');
      else {
        const selected = snapshot.selectedModel ?? params.modelId;
        sessions.set(params.sessionId, selected);
        if (snapshot.selectedModel) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'current_model_update', modelId: selected } } });
        reply({});
      }
    } else if (method === 'session/prompt') {
      if (snapshot.promptGate) {
        const deadline = Date.now() + 20000;
        while (!fs.existsSync(snapshot.promptGate) && Date.now() < deadline) await delay(20);
      }
      if (snapshot.switchTo) {
        sessions.set(params.sessionId, snapshot.switchTo);
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'current_model_update', modelId: snapshot.switchTo } } });
      }
      const model = sessions.get(params.sessionId);
      if (!snapshot.models.includes(model)) {
        fail('Model is not present in the current backend catalogue');
        continue;
      }
      const refusal = snapshot.refusals?.[model];
      if (refusal) {
        if (refusal.partial) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial response' } } } });
        if (refusal.effect) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'fixture-mutation', title: 'Update the working tree', kind: 'edit', status: 'in_progress' } } });
        fail(refusal.message, refusal.code ?? 429, { status: refusal.status === null ? undefined : refusal.status ?? 429, details: refusal.details,
          headers: { 'Retry-After': refusal.retryAfter ?? '0' } });
        continue;
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Finished with ${model}` } } } });
      reply({ stopReason: 'end_turn' });
    } else fail('Unexpected fixture request');
  }
} else {
  const snapshot = state();
  const asked = option('--model');
  const model = asked || snapshot.current;
  const prompt = option('-p') || '';
  log({ method: prompt.startsWith('/model ') ? 'discovery' : 'headless', argvModel: asked, model });
  if (!snapshot.models.includes(model)) {
    process.stderr.write('Selected model is not present in the current backend catalogue\n');
    process.exitCode = 1;
  } else if (prompt === '/model harness-catalogue-probe') {
    if (snapshot.delayDiscovery) await delay(snapshot.delayDiscovery);
    send({ type: 'result', status: 'success', result: snapshot.badDiscovery ? 'No model list' :
      `Available models: ${snapshot.models.join(', ')}\nCurrent model: ${snapshot.current}` });
  } else {
    const session_id = option('--resume') || `fixture-${process.pid}`;
    send({ type: 'system', subtype: 'init', session_id, model });
    send({ type: 'assistant', session_id, message: { content: [{ type: 'text', text: `Finished with ${model}` }] } });
    send({ type: 'result', session_id, status: 'success', result: 'Finished' });
  }
}
