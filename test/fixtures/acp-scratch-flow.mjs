// Local scripted ACP peer. No real shell commands or external MCP services.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const records = fs.readFileSync(new URL('./gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line).params);
const edit = records.find(p => p.update?.toolCallId === 'call_edit8').update;
const permission = records.find(p => p.toolCall?.toolCallId === edit.toolCallId);
const pending = new Map();
let serial = 0, bridge, sessionId, turn = 0;
const log = data => fs.appendFileSync(process.env.MOCK_FLOW_LOG, JSON.stringify({ turn, sessionId, pid: process.pid, ...data }) + '\n');
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
const update = data => send({ method: 'session/update', params: { sessionId, update: data } });
function request(method, params) {
  const id = 'request-' + ++serial;
  return new Promise(resolve => {
    pending.set(id, resolve);
    send({ id, method, params: { sessionId, ...params } });
  });
}

async function run(text) {
  turn++;
  const env = { ...process.env, ...Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])) };
  const proc = spawn(bridge.command, bridge.args, { env, windowsHide: true });
  const reader = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  async function rpc(method, params) {
    const id = ++serial;
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
    const result = JSON.parse((await reader.next()).value);
    if (result.id !== id || !result.result) throw new Error('Bad MCP response');
    return result.result;
  }
  async function call(name, args) {
    const id = 'bridge-' + serial;
    const toolName = 'mcp__harness__' + name;
    update({ sessionUpdate: 'tool_call', status: 'pending', toolCallId: id, title: toolName,
      rawInput: args, _meta: { toolName, provenance: 'mcp', serverId: 'harness' } });
    const result = await rpc('tools/call', { name, arguments: args });
    update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: result.isError ? 'failed' : 'completed',
      content: result.content.map(content => ({ type: 'content', content })) });
    if (process.env.MOCK_TEAM_CASE && result.isError) log({ event: 'error', tool: name, reason: result.content[0].text.slice(0, 360) });
    return result.isError ? null : JSON.parse(result.content[0].text);
  }
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'local', version: '1' } });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const catalog = await rpc('tools/list', {});
    if (process.env.MOCK_TEAM_CASE) {
      const { teamRun } = await import('./acp-team-run.mjs');
      log({ event: 'prompt', bytes: Buffer.byteLength(text), fullHelp: text.includes('Большие ответы MCP сохраняй'),
        workspaceHelp: text.includes('Собственная временная область'), taskCopies: text.split('Задание ').length - 1,
        workspaceHints: text.split('Сверь workspace_ops(action="areas")').length - 1,
        leadHints: text.split('Распределение уже выбрано').length - 1,
        hints: text.split('[harness]').length - 1 });
      return await teamRun({ text, sessionId, update, log, call });
    }
    log({ prompt: text });
    if (process.env.MOCK_FLOW_AREA === 'assessment') {
      if (turn < 3) {
        if (turn === 2) {
          const sourceId = text.match(/Оценка поручения\. source_message_id="([^"]+)"/)?.[1];
          if (!sourceId) throw new Error('Missing source in assessment instruction');
          const decision = await call('assess_work', { finding: 'local_edit', source_message_id: sourceId, delegation: 'solo' });
          if (decision?.executionMode !== 'solo') throw new Error('The active request did not admit solo selection');
        }
        const progress = count => update({ sessionUpdate: 'plan', entries: Array.from({ length: 6 }, (_, index) => ({
          content: 'Шаг ' + (index + 1), priority: 'medium', status: index < count ? 'completed' : 'pending',
        })) });
        progress(3);
        const file = path.join(path.dirname(process.env.MOCK_FLOW_LOG), 'projects', 'example-' + turn + '.txt');
        const rawInput = { file_path: file, content: 'fixture ' + turn };
        update({ ...edit, rawInput });
        const answer = await request('session/request_permission', { options: permission.options, toolCall: { ...permission.toolCall, rawInput } });
        if (answer.result?.outcome?.optionId !== 'proceed_once') throw new Error('Fixture write was denied');
        const write = await request('fs/write_text_file', { path: file, content: rawInput.content });
        if (write.error) throw new Error(write.error.message);
        update({ sessionUpdate: 'tool_call_update', toolCallId: edit.toolCallId, status: 'completed' });
        progress(6);
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Пример проверен.' } });
      return 'end_turn';
    }
    const chooseTeam = async current => {
      const sourceId = current?.workAssessment?.sourceMessageId;
      if (!sourceId) throw new Error('No current user source for team assessment');
      const assessment = await call('assess_work', { action: 'new', finding: 'independent_parts', source_message_id: sourceId });
      if (assessment?.executionMode !== 'team') throw new Error('The active request did not admit team selection');
      const available = await rpc('tools/list', {});
      const submit = available.tools.find(tool => tool.name === 'submit_plan');
      const plan = await call('plan_status', {});
      log({ sourceId, assessed: true, reason: assessment.reason, hasPlan: plan?.hasPlan, nextAction: plan?.nextAction,
        planHint: plan?.hint, planTool: submit?.description });
    };
    if (process.env.MOCK_FLOW_AREA === 'ordinary') {
      const instruction = text.split('\n').at(-1);
      if (['Комить и пушь тесты можешь не гонять', 'Закоммить без тестов', 'Теперь запусти проверки'].includes(instruction)) {
        await call('set_test_policy', { mode: instruction === 'Теперь запусти проверки' ? 'allow' : 'skip', instruction });
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Принято.' } });
      return 'end_turn';
    }
    if (process.env.MOCK_FLOW_AREA === 'neighbors') {
      const say = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      if (text.includes('Разовый вопрос из другого чата')) {
        const history = await call('read_chat_history', { scope: 'requirements' });
        log({ peerTools: catalog.tools.map(t => t.name).sort(), recalled: history?.entries?.some(m => m.text.includes('Cranberry')) });
        say('Проверено семь операций.');
      } else if (text.includes('Спроси у ')) {
        const lookup = await call('search_chats', { query: 'Cranberry' });
        const peer = lookup?.matches?.[0]?.sessionId;
        const result = peer && await call('ask_chat', { session_id: peer });
        log({ state: result?.state, received: result?.answer?.includes('семь операций'), peer });
        say('Закончил сверку.');
      } else say('Сводка Cranberry готова.');
      return 'end_turn';
    }
    if (process.env.MOCK_FLOW_AREA === 'delegation') {
      const current = await call('inspect_context', { include_work: true });
      // The scripted model chooses a team only for the third fixture turn.
      if (turn === 3) await chooseTeam(current);
      else log({ nextAction: current?.workAssessment?.next ?? null });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Проверил состояние.' } });
      return 'end_turn';
    }
    if (process.env.MOCK_FLOW_AREA === 'answered') {
      if (!text.includes('#owner-answer')) {
        const toolCall = { toolCallId: 'native-question', title: 'Question',
          rawInput: { questions: [{ question: 'Куда сохранить отчёт?' }] },
          _meta: { toolName: 'ask_user_question', provenance: 'builtin' } };
        update({ ...toolCall, sessionUpdate: 'tool_call', status: 'pending' });
        await request('session/request_permission', { options: permission.options, toolCall });
        return 'cancelled';
      }
      const current = await call('inspect_context', { include_work: true, include_checks: true });
      const work = current?.workAssessment;
      const assessment = await call('assess_work', { action: 'new', finding: 'independent_parts' });
      log({ sourceId: work?.sourceMessageId, omitted: current?.unavailable, assessed: assessment?.executionMode === 'team' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Область проверена.' } });
      return 'end_turn';
    }
    if (process.env.MOCK_FLOW_AREA === 'live') {
      await chooseTeam(await call('inspect_context', { include_work: true }));
      const sample = (inputTokens, outputTokens) => update({ sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Шаг.' }, _meta: { usage: { inputTokens, outputTokens, cachedReadTokens: 2 } } });
      sample(10, 1);
      sample(10, 3);
      const start = toolCallId => update({ sessionUpdate: 'tool_call', toolCallId, title: 'lookup',
        status: 'in_progress', _meta: { toolName: 'mcp__fixture__lookup', provenance: 'mcp', serverId: 'fixture' } });
      const finish = toolCallId => update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
      start('first');
      finish('first');
      sample(20, 2);
      start('pending');
      const until = Date.now() + 10000;
      while (!fs.existsSync(process.env.MOCK_FLOW_LOG + '.release') && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      finish('pending');
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Готово.' } });
      return 'end_turn';
    }
    if (turn === 1) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Проверяю папки.' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'git', title: 'Git', status: 'in_progress',
        rawInput: { command: 'git status' }, _meta: { toolName: 'run_shell_command', provenance: 'builtin' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'git', status: 'failed',
        rawOutput: { type: 'shell_result', version: 1, exitCode: 128, error: 'fatal: not a git repository' } });
      const invalid = await call('inspect_context', { bad_property: true });
      const ctx = await call('inspect_context', {});
      const areas = await call('workspace_ops', { action: 'areas' });
      if (process.env.MOCK_FLOW_AREA === 'silent') {
        log({ invalid: !invalid, pending: ctx?.workRun?.assessmentPending, advice: ctx?.next });
        return 'end_turn';
      }
      const runtime = process.env.MOCK_FLOW_AREA === 'runtime';
      const target = runtime ? path.join(process.env.TEMP, 'example', 'calc.py')
        : process.env.MOCK_FLOW_AREA === 'own' ? path.join(areas.temporary, 'helper.txt')
        : path.join(path.dirname(process.env.MOCK_FLOW_LOG), 'unassigned.txt');
      if (runtime) {
        fs.mkdirSync(path.dirname(target));
        fs.writeFileSync(target, 'def triple(n): return n * 2');
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Подготовлю вспомогательный файл.' } });
      const tool = runtime ? { ...edit, _meta: { ...edit._meta, toolName: 'edit' } } : edit;
      update(tool);
      const rawInput = runtime ? { file_path: target, old_string: 'n * 2', new_string: 'n * 3' }
        : { file_path: target, content: 'temporary result' };
      const toolCall = { ...permission.toolCall, rawInput, _meta: { ...permission.toolCall._meta, toolName: tool._meta.toolName } };
      const answer = await request('session/request_permission', { options: permission.options, toolCall });
      const granted = answer.result?.outcome?.optionId === 'proceed_once';
      const write = granted && await request('fs/write_text_file', { path: target, content: rawInput.content });
      const ok = granted && !write.error;
      log({ invalid: !invalid, pending: ctx?.workRun?.assessmentPending, advice: ctx?.next, granted, written: !!ok, target });
      update({ sessionUpdate: 'tool_call_update', toolCallId: edit.toolCallId, status: ok ? 'completed' : 'failed' });
      if (!ok) return process.env.MOCK_FLOW_FINISH || 'cancelled';
    } else {
      const result = await call('workspace_ops', { action: 'write', zone: 'temp', path: 'report.txt', text: 'result' });
      const areas = await call('workspace_ops', { action: 'areas' });
      log({ fallback: !!result?.version, target: path.join(areas.temporary, 'report.txt') });
    }
    const discovery = await call('inspect_context', { include_work: true, skill_query: 'local-suite', mcp_query: 'offline-docs' });
    const methods = discovery?.matchingSkills;
    const read = name => call('workflow_skill', { name, phase: 'requirements', reason: 'Локальная диагностика', delivery: 'inline' });
    const local = await read('local-suite:troubleshoot');
    const manual = await read('local-suite:manual');
    const work = (await call('inspect_context', { include_work: true }))?.workAssessment;
    const assessment = work && await call('assess_work', { source_message_id: work.sourceMessageId, finding: 'independent_parts', action: 'new' });
    log({ sourceId: work?.sourceMessageId, assessed: assessment?.executionMode === 'team',
      discovered: !!(discovery?.workAssessment?.sourceMessageId === work?.sourceMessageId &&
        discovery?.facilities && !JSON.stringify(discovery).includes('Local method troubleshoot')),
      method: !!(methods?.some(item => item.name === 'local-suite:troubleshoot') && local?.text?.includes('Local method troubleshoot')),
      manualBlocked: !!(methods?.some(item => item.name === 'local-suite:manual' && item.manualOnly) && !manual?.text) });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Результат сохранён.' } });
    return 'end_turn';
  } finally { proc.stdin.end(); }
}

createInterface({ input: process.stdin }).on('line', async line => {
  const frame = JSON.parse(line);
  if (!frame.method) {
    pending.get(frame.id)?.(frame);
    pending.delete(frame.id);
    return;
  }
  const { id, method, params } = frame;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === 'session/new' || method === 'session/load') {
    bridge = params.mcpServers.find(server => server.name === 'harness');
    sessionId = params.sessionId ?? randomUUID();
    const model = process.env.MOCK_TEAM_CASE && 'Qwen-Demo-4';
    return send({ id, result: { sessionId, ...(model && { models: {
      currentModelId: model, availableModels: [{ modelId: model }],
    } }) } });
  }
  if (method !== 'session/prompt') return send({ id, result: {} });
  try { send({ id, result: { stopReason: await run(params.prompt[0].text),
    ...(process.env.MOCK_FLOW_AREA === 'live' && { usage: { inputTokens: 24, outputTokens: 4 } }) } }); }
  catch (error) { send({ id, error: { code: -32603, message: error.message } }); }
});
