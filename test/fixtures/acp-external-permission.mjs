// Synthetic ACP peer. Only explicit fixture directions use the local Harness MCP bridge.
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';

const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const pending = new Map();
const attempts = new Map();
const bridges = new Map();
const retryMode = process.env.MOCK_RETRY_COMPRESSION;
let next = 0;
let replacement;
let guardedPrompt;

async function callHarness(bridge, update, { localEdit = false, readPlan = false } = {}) {
  if (!bridge) throw new Error('Harness MCP bridge unavailable');
  const env = { ...process.env, ...Object.fromEntries(bridge.env.map(({ name, value }) => [name, value])) };
  const proc = spawn(bridge.command, bridge.args, { env, windowsHide: true });
  const replies = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  async function rpc(method, params) {
    const id = ++next;
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const response = JSON.parse((await replies.next()).value);
    if (response.id !== id || !response.result) throw new Error(method + ': ' + JSON.stringify(response.error));
    return response.result;
  }
  async function call(name, args) {
    const toolCallId = name + '-' + ++next;
    const toolName = 'mcp__harness__' + name;
    update({ sessionUpdate: 'tool_call', toolCallId, title: toolName, status: 'pending', rawInput: args,
      _meta: { toolName, provenance: 'mcp', serverId: 'harness' } });
    const result = await rpc('tools/call', { name, arguments: args });
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: result.isError ? 'failed' : 'completed',
      content: result.content.map(content => ({ type: 'content', content })) });
    if (result.isError) throw new Error(name + ': ' + result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'synthetic', version: '1' } });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const names = async () => (await rpc('tools/list', {})).tools.map(tool => tool.name);
    if (readPlan) {
      if (!(await names()).includes('plan_status')) throw new Error('plan_status unavailable');
      return await call('plan_status', {});
    }
    if (!(await names()).includes('assess_work')) throw new Error('assess_work missing before team selection');
    const source = (await call('inspect_context', { include_work: true })).workAssessment?.sourceMessageId;
    if (!source) throw new Error('Missing current user source for assess_work');
    const decision = await call('assess_work', { finding: localEdit ? 'local_edit' : 'independent_parts', action: 'new', source_message_id: source });
    if (localEdit && decision.executionMode === 'solo') return;
    if (decision.executionMode !== 'team' || !(await names()).includes('submit_plan')) {
      throw new Error('submit_plan unavailable after team selection');
    }
  } finally { proc.stdin.end(); }
}

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params, result, error } = JSON.parse(line);
  if (!method) return pending.get(id)?.(result, error);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  if (method === 'session/set_model' && process.env.MOCK_TEAM_GATE) return send({ id, result: {} });
  if (method === 'session/new' && retryMode === 'work-exhausted-stop' && attempts.size) {
    // Hold the replacement until Stop, then deliver a late success.
    replacement = { id, result: { sessionId: randomUUID() } };
    fs.writeFileSync(process.env.MOCK_PERMISSION_LOG + '.replacement', '');
    return;
  }
  if (method === 'session/cancel' && guardedPrompt?.sessionId === params.sessionId) {
    const active = guardedPrompt;
    guardedPrompt = null;
    fs.writeFileSync(process.env.MOCK_PERMISSION_LOG + '.cancelled', 'yes');
    return send({ id: active.id, result: { stopReason: 'cancelled' } });
  }
  if (method === 'session/cancel' && replacement) {
    send(replacement);
    replacement = null;
    return;
  }
  if (method === 'session/new' || method === 'session/load') {
    const sessionId = method === 'session/new' ? randomUUID() : params.sessionId;
    bridges.set(sessionId, params.mcpServers?.find(server => server.name === 'harness'));
    return send({ id, result: { ...(method === 'session/new' && { sessionId }), ...(process.env.MOCK_PERMISSION_MODEL && {
      models: { currentModelId: process.env.MOCK_PERMISSION_MODEL, availableModels: [{ modelId: process.env.MOCK_PERMISSION_MODEL },
        ...(process.env.MOCK_TEAM_GATE ? [{ modelId: 'GLM-5.3-Flash' }] : [])] },
    }) } });
  }
  if (method !== 'session/prompt') return;
  const { sessionId } = params;
  const text = params.prompt[0].text;
  if (process.env.MOCK_PERMISSION_LOG) fs.appendFileSync(process.env.MOCK_PERMISSION_LOG,
    JSON.stringify({ sessionId, pid: process.pid, text }) + '\n');
  const update = update => send({ method: 'session/update', params: { sessionId, update } });
  if (text.endsWith('#editor-boundary')) {
    guardedPrompt = { id, sessionId };
    update({ sessionUpdate: 'tool_call', toolCallId: 'refused-edit', title: 'Edit', status: 'pending',
      rawInput: { file_path: '../example.java' }, _meta: { toolName: 'edit', provenance: 'builtin' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'refused-edit', status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: fs.readFileSync(new URL('./gigacode.edit-workspace-escape.txt', import.meta.url), 'utf8').trim() } }] });
    await pause(1200);
    if (guardedPrompt?.id !== id) return;
    guardedPrompt = null;
    fs.writeFileSync(process.env.MOCK_PERMISSION_LOG + '.continued', 'yes');
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (retryMode && (text.trimEnd().endsWith('#shrink-test') || text === '/compress')) {
    const n = attempts.get(sessionId) ?? 0;
    attempts.set(sessionId, n + 1);
    const message = fs.readFileSync(new URL('./gigacode.compression-failed.txt', import.meta.url), 'utf8').trim();
    if (n === 0 && retryMode.startsWith('recorded-tools')) {
      const updates = fs.readFileSync(new URL('./gigacode.acp-toolcall.ndjson', import.meta.url), 'utf8')
        .trim().split(/\r?\n/).map(line => JSON.parse(line).params.update).filter(Boolean);
      const replayed = new Set(['call_glob1', 'call_glob2', 'call_wrapper6']);
      // Replay the lifecycle notifications. Permissions are tested separately.
      for (const recorded of updates) if (replayed.has(recorded.toolCallId)) update(recorded);
      // The two recorded globs succeeded. Model a third glob with a synthetic
      // terminal failure using the same preparing and in-progress frames.
      for (const recorded of updates) {
        if (recorded.toolCallId !== 'call_glob2') continue;
        const toolCallId = 'synthetic-glob-failure';
        if (recorded.status !== 'completed') update({ ...recorded, toolCallId });
        else update({ ...recorded, toolCallId, status: 'failed', content: [], rawOutput: 'Synthetic glob failure' });
      }
      if (retryMode === 'recorded-tools-write-failed') {
        const recorded = updates.find(update => update.toolCallId === 'call_edit8');
        update(recorded);
        // The recording contains only the announcement for this write.
        update({ sessionUpdate: 'tool_call_update', toolCallId: recorded.toolCallId,
          status: 'failed', rawOutput: 'Synthetic write failure' });
      }
    }
    if (n === 0 && retryMode === 'work-lookup-only') {
      update({ sessionUpdate: 'tool_call', toolCallId: 'old-cursor', status: 'pending', title: 'workflow_skill',
        _meta: { toolName: 'mcp__harness__workflow_skill', provenance: 'mcp', serverId: 'harness' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'old-cursor', status: 'failed',
        rawOutput: 'params must NOT have additional properties' });
      update({ sessionUpdate: 'tool_call', toolCallId: 'read-after-error', title: 'read_file', status: 'pending',
        _meta: { toolName: 'read_file', provenance: 'builtin' }, rawInput: { path: 'example.md' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-after-error', status: 'completed', rawOutput: 'ok' });
    } else if (n === 0 && retryMode?.startsWith('work-')) {
      const mode = retryMode.slice(5);
      const completed = (toolCallId, toolName, rawInput, rawOutput) => {
        update({ sessionUpdate: 'tool_call', toolCallId, title: toolName, status: 'pending', rawInput, _meta: { toolName } });
        update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput });
      };
      completed('shell-finished', 'run_shell_command', { command: 'node --version' }, { output: 'fixture', exitCode: 0 });
      const toolCall = { toolCallId: 'save-result', title: 'Save result', rawInput: { action: 'save_result', path: 'report.json' },
        _meta: { toolName: 'mcp__harness__workspace_ops', provenance: 'mcp', serverId: 'harness' } };
      update({ sessionUpdate: 'tool_call', status: 'pending', ...toolCall });
      const serial = ++next;
      const decision = await new Promise(resolve => {
        pending.set(serial, resolve);
        send({ id: serial, method: 'session/request_permission', params: { sessionId, toolCall,
          options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } });
      });
      pending.delete(serial);
      update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId,
        status: decision?.outcome?.optionId === 'once' ? 'completed' : 'failed', rawOutput: { saved: true } });
      if (mode === 'failed-method') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'old-cursor', status: 'pending', title: 'workflow_skill',
          _meta: { toolName: 'mcp__harness__workflow_skill', provenance: 'mcp', serverId: 'harness' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'old-cursor', status: 'failed',
          rawOutput: 'params must NOT have additional properties' });
        completed('last-shell', 'run_shell_command', { command: 'node --version' }, { output: 'ready', exitCode: 0 });
      }
      const remote = { toolName: 'mcp__fixture__validateSpec', provenance: 'mcp', serverId: 'fixture' };
      update({ sessionUpdate: 'tool_call', toolCallId: 'audit', title: 'ToolCall', status: 'pending',
        _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'audit', status: 'in_progress', _meta: remote, rawInput: { document: 'spec' } });
      if (mode !== 'pending') update({ sessionUpdate: 'tool_call_update', toolCallId: mode === 'orphan' ? 'other' : 'audit',
        status: mode === 'failed' ? 'failed' : 'completed', rawOutput: { summary: { errors: 4 } } });
      if (mode === 'duplicate') completed('audit', 'read_file', { path: 'report.json' }, { content: 'ok' });
    }
    if (n === 0 && ['after-read', 'pending-read'].includes(retryMode)) {
      update({ sessionUpdate: 'tool_call', toolCallId: 'first-read', title: 'read_file', status: 'pending',
        _meta: { toolName: 'read_file' }, rawInput: { path: 'example.md' } });
      if (retryMode === 'after-read') update({ sessionUpdate: 'tool_call_update', toolCallId: 'first-read',
        status: 'completed', rawOutput: { content: 'data' } });
    }
    if (n === 0 && retryMode.startsWith('failed-read-')) {
      const mode = retryMode.slice('failed-read-'.length);
      const call = (toolCallId, toolName, provenance = 'builtin') => update({
        sessionUpdate: 'tool_call', toolCallId, title: toolName, status: 'pending', rawInput: { path: 'example.md' },
        _meta: { toolName, provenance, ...(provenance === 'mcp' && { serverId: 'fixture' }) },
      });
      const result = (toolCallId, status) => update({
        sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput: { content: 'Command executed successfully.' },
      });
      call('failed-read', mode === 'shell' ? 'run_shell_command' : 'read_file', mode === 'remote' ? 'mcp' : 'builtin');
      if (mode === 'conflicting-origin') {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'failed-read', status: 'in_progress',
          _meta: { provenance: 'mcp', serverId: 'fixture' } });
      }
      if (mode === 'inconsistent-result') {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'failed-read', status: 'completed', rawOutput: { isError: true } });
      } else result('failed-read', 'failed');
      if (mode === 'duplicate') {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'failed-read', status: 'pending' });
      }
      if (mode === 'write-rpc') {
        const serial = ++next;
        const writeError = await new Promise(resolve => {
          pending.set(serial, (_, error) => resolve(error));
          send({ id: serial, method: 'fs/write_text_file', params: { sessionId, path: '../outside-fixture', content: 'fixture' } });
        });
        pending.delete(serial);
        if (writeError?.code !== -32602) return send({ id, error: { code: -32603, message: 'Expected the write to be refused' } });
      }
      if (mode === 'during-delay') {
        send({ id, error: { code: -32603, message } });
        await pause(500);
        return update({ sessionUpdate: 'tool_call_update', toolCallId: 'failed-read', status: 'pending' });
      }
      call('next-tool', mode === 'write' ? 'write_file' : 'read_file');
      if (mode !== 'pending') result('next-tool', mode === 'write' ? 'failed' : 'completed');
    }
    if (text !== '/compress' || retryMode === 'fail' || retryMode.startsWith('work-exhausted') || retryMode === 'second' && n === 1 ||
        retryMode === 'manual' && n === 0) {
      return send({ id, error: { code: -32603, message,
        data: retryMode === 'after-read' || retryMode.startsWith('work-') ? {} : { status: retryMode === 'denied' ? 403 : 503,
          headers: { 'Retry-After': retryMode === 'limit' ? '120' : '1' } } } });
    }
    if (retryMode === 'unexpected-activity') {
      update({ sessionUpdate: 'tool_call', toolCallId: 'late-call', title: 'read_file', status: 'pending' });
    }
    const value = retryMode === 'mismatch' ? 'Context compressed (~100 -> ~200).'
      : retryMode === 'no-proof' ? 'Command executed successfully.' : 'Context compressed (~186462 -> ~60376).';
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text.trimEnd().endsWith('#large-context')) {
    const toolName = 'mcp__harness__workspace_ops';
    update({ sessionUpdate: 'tool_call', toolCallId: 'earlier', title: toolName, status: 'pending',
      _meta: { toolName, provenance: 'mcp', serverId: 'harness' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'earlier', status: 'completed', rawOutput: { saved: true } });
    const message = fs.readFileSync(new URL('./gigacode.compression-failed.txt', import.meta.url), 'utf8').trim();
    return send({ id, error: { code: -32603, message } });
  }
  const attempt = 1 + (attempts.get(sessionId) ?? 0);
  attempts.set(sessionId, attempt);
  const deferred = process.env.MOCK_DEFERRED_PLAN;
  if (deferred && (attempt === 1 || deferred === 'repeat' || ['lookup', 'search-only'].includes(deferred) && attempt === 2)) {
    // Only the diagnostic is transcribed from the screenshot. The ACP envelope is synthetic.
    const refusal = fs.readFileSync(new URL('./gigacode.deferred-plan.txt', import.meta.url), 'utf8').trim();
    const error = deferred === 'other' ? refusal.replace('plan_status', 'send_message') : refusal;
    const begin = (toolCallId, toolName, rawInput = {}) => update({ sessionUpdate: 'tool_call', toolCallId,
      status: 'pending', title: toolName === 'tool_call' ? 'ToolCall' : toolName, rawInput, _meta: { toolName, provenance: 'builtin' } });
    const finish = (toolCallId, text, status = 'completed', rawOutput) => update({ sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput,
      content: [{ type: 'content', content: { type: 'text', text } }] });
    if (deferred === 'lookup' || deferred === 'search-only') {
      begin('search-' + attempt, 'tool_search', { query: attempt === 1 ? 'harness' : 'select:mcp__harness__plan_status' });
      finish('search-' + attempt, attempt === 1 ? 'No tools found matching harness.' : 'mcp__harness__plan_status');
      if (attempt === 2) {
        if (deferred === 'search-only') return send({ id, result: { stopReason: 'end_turn' } });
        await callHarness(bridges.get(sessionId), update, { readPlan: true });
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Получен ответ plan_status.' } });
        return send({ id, result: { stopReason: 'end_turn' } });
      }
    }
    if (deferred === 'write') {
      begin('write', 'write_file', { path: 'report.md' });
      finish('write', 'saved');
    }
    begin('bridge', deferred === 'file' ? 'read_file' : 'tool_call');
    if (deferred === 'raw') update({ sessionUpdate: 'tool_call_update', toolCallId: 'bridge', status: 'in_progress',
      rawInput: { name: 'mcp__harness__plan_status', arguments: {} }, _meta: { toolName: 'tool_call', provenance: 'builtin' } });
    if (deferred === 'raw') update({ sessionUpdate: 'tool_call_update', toolCallId: 'bridge', status: 'failed', rawOutput: error });
    else finish('bridge', deferred === 'extra' ? error + ' More text' : error, deferred === 'success' ? 'completed' : 'failed',
      deferred === 'unknown' ? { execution: 'unknown' } : undefined);
    if (deferred === 'late') finish('bridge', 'conflicting result');
    if (deferred === 'answered') update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Нет данных.' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  const partial = process.env.MOCK_PARTIAL_READ;
  if (partial) {
    if (attempt === 1) {
      const call = (toolCallId, title, rawInput, rawOutput, status = 'completed') => {
        update({ sessionUpdate: 'tool_call', toolCallId, title, rawInput, status: 'pending',
          _meta: { toolName: title, provenance: 'builtin' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId, status, rawOutput });
      };
      if (partial === 'git') {
        call('status', 'run_shell_command', { command: 'git status' }, 'clean');
        call('log', 'run_shell_command', { command: 'git log -1' }, 'private-content');
      } else {
        call('a', 'read_file', { path: 'tasks.md' }, '- [ ] example');
        call('b', 'read_file', { path: 'tasks.md' }, 'MUST private-content');
      }
      if (partial === 'mixed') call('write', 'write_file', { path: 'file.txt' }, 'saved');
      if (partial === 'shell') call('mixed', 'run_shell_command', { command: 'git status && build' }, 'done');
      const command = partial === 'pair' ? 'git -C ../private-path log -1 && git -C ../private-path status' : 'dir ../private-path';
      call('denied', 'run_shell_command', { command }, 'Access is denied.', 'failed');
      if (partial === 'stop') {
        guardedPrompt = { sessionId, id };
        fs.writeFileSync(process.env.MOCK_PERMISSION_LOG + '.ready', '');
        return;
      }
      if (process.env.MOCK_PERMISSION_GATE) {
        fs.writeFileSync(process.env.MOCK_PERMISSION_GATE + '.ready', '');
        for (let i = 0; i < 400 && !fs.existsSync(process.env.MOCK_PERMISSION_GATE); i++) await pause(25);
      }
    }
    if (attempt > 1 || partial === 'answered') update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Independent reply' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  const pullMode = process.env.MOCK_PR_ARGUMENTS;
  if (pullMode && (text.includes('#read-required') || pullMode === 'repeat')) {
    const list = ['list', 'title', 'structured'].includes(pullMode);
    const name = list ? 'git_list_pull_requests' : 'git_get_pull_request';
    const field = list ? 'repository' : 'pullRequestIndex';
    const serverId = pullMode === 'foreign' ? 'other' : 'sourcecontrol';
    if (!list && text.includes('#read-required')) {
      const commands = ['mixed', 'opaque'].includes(pullMode)
        ? ['git status', 'npm test', 'git add file', 'git commit -m fixture', 'git push origin topic'] : ['git push origin topic'];
      for (const [i, command] of commands.entries()) {
        const toolCallId = 'command-' + i;
        update({ sessionUpdate: 'tool_call', toolCallId, kind: 'execute', status: 'in_progress',
          rawInput: { command }, _meta: { toolName: 'run_shell_command', provenance: 'builtin' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
          rawOutput: pullMode === 'unknown' || pullMode === 'opaque' && i === 1 ? { execution: 'unknown' }
            : { type: 'shell_result', version: 1, exitCode: 0, output: 'fixture' } });
      }
    }
    for (let i = 0; i < 3; i++) {
      const toolCallId = 'pull-' + i;
      update({ sessionUpdate: 'tool_call', toolCallId, status: 'pending', title: 'mcp__' + serverId + '__' + name,
        rawInput: { project: 'fixture', ...(!list && { repository: 'sample' }), ...(pullMode === 'present' && { pullRequestIndex: 7 }) },
        ...(pullMode !== 'title' && { _meta: { toolName: 'mcp__' + serverId + '__' + name, provenance: 'mcp', serverId } }) });
      if (pullMode === 'structured') update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed',
        rawOutput: { error: 'missing repository', code: -32602 } });
      else update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed',
        ...(pullMode === 'conflict' && { rawOutput: { success: true } }),
        content: [{ type: 'content', content: { type: 'text', text: "params must have required property '" + field + "'" } }] });
    }
    if (pullMode === 'queue') {
      fs.writeFileSync(process.env.MOCK_PERMISSION_GATE + '.ready', '');
      for (let i = 0; i < 400 && !fs.existsSync(process.env.MOCK_PERMISSION_GATE); i++) await pause(25);
    }
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (pullMode === 'mixed') {
    // Permission probes only. Never invoke a command or a remote service.
    const decisions = [];
    for (const name of ['git_get_pull_request', 'git_create_pull_request', 'run_shell_command']) {
      const meta = name === 'run_shell_command' ? { toolName: name, provenance: 'builtin' } :
        { toolName: 'mcp__sourcecontrol__' + name, provenance: 'mcp', serverId: 'sourcecontrol' };
      const serial = ++next;
      const rawInput = { project: 'fixture', repository: 'sample', pullRequestIndex: 7 };
      if (name === 'git_get_pull_request') update({ sessionUpdate: 'tool_call', toolCallId: name, status: 'pending', _meta: meta, rawInput });
      const outcome = await new Promise(resolve => {
        pending.set(serial, resolve);
        send({ id: serial, method: 'session/request_permission', params: { sessionId,
          toolCall: { toolCallId: name, _meta: meta, rawInput },
          options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] } });
      });
      pending.delete(serial);
      decisions.push(outcome?.outcome?.optionId === 'once');
      if (name === 'git_get_pull_request' && decisions.at(-1)) update({ sessionUpdate: 'tool_call_update',
        toolCallId: name, status: 'completed', rawOutput: { index: 7, state: 'OPEN' } });
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(decisions) } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  const fileMode = process.env.MOCK_FILE_ARGUMENTS;
  if (fileMode && (attempt === (fileMode === 'followup' ? 2 : 1) || fileMode === 'repeat')) {
    const say = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    const call = (toolName, n, failure, serverId = 'sourcecontrol') => {
      const toolCallId = 'file-' + n;
      update({ sessionUpdate: 'tool_call', toolCallId, title: toolName, status: 'pending', rawInput: {},
        _meta: serverId ? { toolName: 'mcp__' + serverId + '__' + toolName, provenance: 'mcp', serverId }
          : { toolName, provenance: 'builtin' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: failure ? 'failed' : 'completed',
        content: [{ type: 'content', content: { type: 'text', text: failure || 'ok' } }] });
    };
    say('Продолжаю в том же чате.');
    if (fileMode === 'followup') {
      // Synthetic mix of discovery, context and ticket reads before the three observed refusals.
      for (let i = 0; i < 2; i++) {
        call('tool_search', 'find-' + i, null, null);
        call('assess_work', 'assess-' + i, i ? null : 'TOOL_ERROR', 'harness');
        call('inspect_context', 'inspect-' + i, null, 'harness');
      }
      call('workflow_skill', 'skill', null, 'harness');
      for (let i = 0; i < 3; i++) call('fixture_getTaskContext', 'context-' + i, i ? null : 'TOOL_ERROR', 'fixture');
      call('fixture_search', 'search', null, 'fixture');
      call('sbertrack_findIssues', 'locate', 'TOOL_ERROR', 'onework');
      for (let i = 0; i < 2; i++) call('sbertrack_getIssue', 'issue-' + i, null, 'onework');
    }
    call('git_get_pull_request', 'one', null);
    call('git_get_pull_request', 'two', null);
    if (fileMode === 'write') call('edit_item', 'change', null);
    const errors = fs.readFileSync(new URL('./gigacode.file-arguments.txt', import.meta.url), 'utf8').trim().split(/\r?\n/);
    for (const [i, error] of errors.entries()) call('git_get_file_content', i, fileMode === 'other' ? 'Remote service unavailable' : error,
      fileMode === 'foreign' ? 'other' : 'sourcecontrol');
    if (fileMode === 'answered') say('Проверка заблокирована. Нужен путь к документу.');
    if (fileMode === 'queue') {
      fs.writeFileSync(process.env.MOCK_PERMISSION_GATE + '.ready', '');
      for (let i = 0; i < 400 && !fs.existsSync(process.env.MOCK_PERMISSION_GATE); i++) await pause(25);
    }
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (/^#fixture-choose-(team|local)\s*$/m.test(text)) {
    try { await callHarness(bridges.get(sessionId), update, { localEdit: /^#fixture-choose-local\s*$/m.test(text) }); }
    catch (error) { return send({ id, error: { code: -32603, message: error.message } }); }
  }
  if (attempt === 1 && text.includes('#survey-only')) {
    const toolName = 'mcp__harness__workspace_list';
    update({ sessionUpdate: 'tool_call', toolCallId: 'survey', title: toolName, status: 'pending', rawInput: {},
      _meta: { toolName, provenance: 'mcp', serverId: 'harness' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'survey', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'All projects listed' } }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Сейчас запущу исполнителей.' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (attempt === 1 && text.includes('#missing-message')) {
    const toolName = 'mcp__harness__send_message';
    const messages = fs.readFileSync(new URL('./gigacode.send-missing.txt', import.meta.url), 'utf8').trim().split(/\r?\n/);
    for (const [i, error] of messages.entries()) {
      const toolCallId = 'message-' + i;
      update({ sessionUpdate: 'tool_call', toolCallId, title: toolName, status: 'pending', rawInput: {},
        _meta: { toolName, provenance: 'mcp', serverId: 'harness' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: error } }] });
    }
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (attempt <= Number(process.env.MOCK_WORKSPACE_EXTRA)) {
    const toolName = 'mcp__harness__workspace_ops';
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Читаю актуальную версию.' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 'ws-extra', title: toolName, status: 'pending', rawInput: {},
      _meta: { toolName, provenance: 'mcp', serverId: 'harness' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'ws-extra', status: 'failed',
      content: [{ type: 'content', content: { type: 'text',
        text: fs.readFileSync(new URL('./gigacode.workspace-extra.txt', import.meta.url), 'utf8').trim() } }] });
    if (!text.includes('#end-turn')) return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (attempt <= Number(process.env.MOCK_BRIDGE_ARGUMENTS)) {
    const events = JSON.parse(fs.readFileSync(new URL('./gigacode.bridge-arguments-26.11.141.live.json', import.meta.url), 'utf8'));
    const calls = ['read_file', 'tool_call', 'tool_search', 'tool_search', 'tool_call', 'tool_call'];
    for (const [i, name] of calls.entries()) {
      const toolCallId = 'args-' + i;
      update({ sessionUpdate: 'tool_call', toolCallId, status: 'pending', title: name === 'tool_call' ? 'ToolCall' : name,
        rawInput: {}, _meta: { toolName: name, provenance: 'builtin', phase: 'preparing' } });
      const blocked = name === 'tool_call' && events.shift();
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: blocked ? 'failed' : 'completed',
        content: [{ type: 'content', content: { type: 'text', text: blocked ? blocked.output : 'ok' } }] });
    }
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (attempt <= Number(process.env.MOCK_PERMISSION_NO_NAME) || (attempt === 1 && text.includes('#correct-tool'))) {
    update({ sessionUpdate: 'tool_call', toolCallId: 'unnamed', title: 'ToolCall', status: 'pending', rawInput: {},
      _meta: { toolName: 'tool_call', provenance: 'builtin', phase: 'preparing' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'unnamed', status: 'failed',
      content: [{ type: 'content', content: { type: 'text',
        text: fs.readFileSync(new URL('./gigacode.bridge-no-name.txt', import.meta.url), 'utf8').trim() } }] });
    if (!text.includes('#correct-tool')) return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (attempt === 1 && text.includes('#large-replies')) {
    const data = ['😀'.repeat(1200), 'ё'.repeat(2400), '😀'.repeat(1200), 'ok', 'ok'];
    for (const [i, value] of data.entries()) {
      const toolCallId = 'result-' + i;
      update({ sessionUpdate: 'tool_call', toolCallId, title: 'read_file', status: 'pending', rawInput: { path: 'report.md' },
        _meta: { toolName: 'read_file', provenance: 'builtin' } });
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: value } }] });
    }
  }
  if (attempt === 1 && text.includes('#after-progress') || process.env.MOCK_LIMIT_AFTER_PROGRESS === '1') {
    const toolName = 'read_file';
    update({ sessionUpdate: 'tool_call', toolCallId: 'read-coverage', title: toolName, status: 'pending', rawInput: { path: 'report.md' },
      _meta: { toolName, provenance: 'builtin' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-coverage', status: text.includes('#failed-read') ? 'failed' : 'completed', rawOutput: { content: 'partial' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Часть отчётов готова. Упоминаю лимит вызовов.' } });
    return send({ id, result: { stopReason: text.includes('#actual-turn-limit') || process.env.MOCK_LIMIT_AFTER_PROGRESS === '1' ? 'max_turn_requests' : 'end_turn' } });
  }
  if (attempt === 1 && text.includes('#broken-format')) {
    const raw = fs.readFileSync(new URL('./gigacode.dsml-fragment.txt', import.meta.url), 'utf8').trim();
    const value = text.includes('#example') ? 'Example: ' + raw : raw;
    for (const part of [value.slice(0, 7), value.slice(7)]) {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } });
    }
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (process.env.MOCK_ALIAS_FIXED && attempt === 2 && text.includes('run_shell_command')) {
    const toolName = 'run_shell_command', toolCallId = 'corrected-shell';
    const command = 'git status --short --branch';
    update({ sessionUpdate: 'tool_call', toolCallId, title: toolName, status: 'pending', rawInput: { command },
      _meta: { toolName, provenance: 'builtin' } });
    const result = spawnSync('git', ['status', '--short', '--branch'], { encoding: 'utf8', windowsHide: true });
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: result.status === 0 ? 'completed' : 'failed',
      content: [{ type: 'content', content: { type: 'text', text: result.stdout || result.stderr } }] });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checked project after correction' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (text.includes('#missing-alias') || (process.env.MOCK_ALIAS_REPEAT && attempt === 2)) {
    const toolName = 'run_command';
    const rawInput = process.env.MOCK_ALIAS_FIXED ? {} : { command: 'git status' };
    update({ sessionUpdate: 'tool_call', toolCallId: 'alias', title: toolName, status: 'pending', rawInput,
      _meta: { toolName, provenance: 'builtin' } });
    const error = fs.readFileSync(new URL('./gigacode.run-command-missing.txt', import.meta.url), 'utf8').trim();
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'alias', status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: error } }] });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (attempt === 1 && /#(?:code-off|guard-no-write|missing-shell)/.test(text)) {
    const editor = text.includes('#guard-no-write');
    const shell = text.includes('#missing-shell');
    const toolName = editor ? 'write_file' : text.includes('#foreign-message') ? 'read_file' : shell ? 'run_shell_command' : 'exec';
    const rawInput = editor ? { file_path: 'reports/final.md', content: 'report' } : shell ? { command: 'git status' } : { code: 'readArchive()' };
    update({ sessionUpdate: 'tool_call', toolCallId: 'native-failed', title: toolName, status: 'pending', rawInput,
      _meta: { toolName, provenance: 'builtin' } });
    const sample = editor ? './gigacode.workspace-escape.txt' : shell ? './gigacode.shell-not-registered.txt' : './gigacode.code-mode-disabled.txt';
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'native-failed', status: 'failed',
      content: [{ type: 'content', content: { type: 'text', text: fs.readFileSync(new URL(sample, import.meta.url), 'utf8').trim() } }] });
    if (!text.includes('#end-turn')) return send({ id, result: { stopReason: 'end_turn' } });
  }
  const repeat = process.env.MOCK_PERMISSION_REPEAT === '1';
  const exercise = process.env.MOCK_PERMISSION_FRAMES === '1';
  const requests = exercise ? JSON.parse(text) : { calls: [] };
  if (!exercise && (repeat || (attempt === 1 || text.includes('#same-process')) && /#(?:(?:mcp|local)-permission|disabled-editor)/.test(text))) {
    const local = !repeat && text.includes('#local-permission');
    const serverId = process.env.MOCK_PERMISSION_SERVER || 'fixture';
    const editor = text.includes('#disabled-editor');
    const toolName = text.includes('#exit-plan') ? 'exit_plan_mode' : editor ? 'write_file' : local ? 'run_shell_command' : 'mcp__' + serverId + '__validateSpec';
    const rawInput = editor ? { file_path: 'reports/final.md', content: 'report' } : local ? { command: 'echo fixture' } : { document: 'spec' };
    const toolCall = { toolCallId: 'validation', title: 'Validate', rawInput,
      _meta: local || editor ? { toolName, provenance: 'builtin' } : { toolName, provenance: 'mcp', serverId } };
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
      const output = ok ? text.includes('#large-result') ? JSON.stringify({
        ...(text.includes('#report-findings') ? { summary: { errors: 70, warnings: 7 }, problems: [{ severity: 'ERROR' }] } : { valid: true }),
        rows: Array.from({ length: 550 }, (_, i) =>
        ({ number: i, value: 'sample'.repeat(43) })) }) : 'Validated' : 'Tool ' + args.toolCall._meta.toolName + ' was canceled by the user.';
      update({ sessionUpdate: 'tool_call_update', toolCallId: args.toolCall.toolCallId, status: ok ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: output } }] });
      if (!ok && process.env.MOCK_PERMISSION_GATE) {
        fs.writeFileSync(process.env.MOCK_PERMISSION_GATE + '.ready', '');
        for (let i = 0; i < 400 && !fs.existsSync(process.env.MOCK_PERMISSION_GATE); i++) await pause(25);
      }
      if (!ok && (repeat || !text.includes('#end-turn'))) return send({ id, result: { stopReason: 'cancelled' } });
    }
  }
  if (process.env.MOCK_TEAM_GATE) {
    const gate = process.env.MOCK_TEAM_GATE + '/' + process.env.HARNESS_SESSION_ID;
    let tested = false;
    for (let n = 0; n < 1800 && !fs.existsSync(gate); n++) {
      if (!tested && fs.existsSync(gate + '.check')) {
        tested = true;
        const toolName = 'test_behavior', toolCallId = 'order-test';
        update({ sessionUpdate: 'tool_call', toolCallId, title: toolName, status: 'pending', rawInput: { target: 'order' },
          _meta: { toolName, provenance: 'builtin' } });
        const result = spawnSync(process.execPath, ['--test', 'order.test.mjs'], { windowsHide: true });
        update({ sessionUpdate: 'tool_call_update', toolCallId, status: result.status === 0 ? 'completed' : 'failed',
          content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({ ordered: result.status === 0 }) } }] });
      }
      await pause(50);
    }
  } else if (text.includes('#hold-result')) await pause(5000);
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: exercise ? JSON.stringify(outcomes) : 'Mock response' } });
  send({ id, result: { stopReason: requests.stopReason ?? 'end_turn' } });
});
