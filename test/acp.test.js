// ACP transport (agents.<id>.transport "acp"): a long-lived agent process per session over JSON-RPC; permission
// requests held until the user answers; Stop cancels; a dead process or a harness restart resumes via session/load.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../server/index.js';
import { acpFailureDisposition, acpRecoveryReason, redactHistory } from '../server/acp-recovery.js';
import { CODE_ROOT } from '../server/config.js';
import { acpEvents, acpMcpServers, patientRequest, createAcp } from '../server/acp.js';
import { makeRepo, tmpDir, rmrf, waitFor, waitPidGone } from './helpers.js';

const root = tmpDir();
const cwd = path.join(root, 'проект');
const dataDir = path.join(root, 'данные');
const argvFile = path.join(root, 'acp.ndjson');
const configFile = path.join(root, 'config.json');
fs.mkdirSync(cwd);
fs.writeFileSync(path.join(cwd, 'inside.txt'), 'внутри');
fs.writeFileSync(path.join(root, 'outside.txt'), 'снаружи');
// an «agent» that never answers initialize and says nothing on stderr
const deadAgent = path.join(root, 'dead-agent.js');
fs.writeFileSync(deadAgent, 'setInterval(() => {}, 1000);\n');
// one that never answers initialize but keeps writing to stderr (MCP warnings): its start is waited for patiently
const chattyAgent = path.join(root, 'chatty-agent.js');
fs.writeFileSync(chattyAgent, "setInterval(() => process.stderr.write('Warning: MCP server still starting\\n'), 200);\n");
const compressionAgent = path.join(root, 'compression-agent.mjs');
const compressionLog = path.join(root, 'compression-prompts.jsonl');
const compressionGate = path.join(root, 'compression-gate');
fs.writeFileSync(compressionAgent, String.raw`
  import fs from 'node:fs';
  import { randomUUID } from 'node:crypto';
  import { createInterface } from 'node:readline';
  import { setTimeout as sleep } from 'node:timers/promises';
  const [log, gate] = process.argv.slice(2);
  const args = process.argv.slice(2);
  if (args.includes('-p') && args[args.indexOf('-p') + 1] === '/context') {
    const text = 'Model: Demo-128k  Context window: 128000 tokens';
    process.stdout.write(JSON.stringify({ type: 'result', status: 'success', result: text }) + '\n');
    process.exit(0);
  }
  const emit = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  let cancelled = false;
  createInterface({ input: process.stdin }).on('line', async (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'session/cancel') {
      cancelled = true;
      fs.appendFileSync(log, JSON.stringify('cancel') + '\n');
      return;
    }
    const reply = (result) => emit({ id, result });
    if (method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    // Independent chats need independent native IDs, including when both triggers run in one test.
    if (method === 'session/new') return reply({ sessionId: randomUUID(), models: { currentModelId: 'Demo-128k', availableModels: [{ modelId: 'Demo-128k', name: 'Demo' }] } });
    if (method === 'session/load') return reply({});
    if (method !== 'session/prompt') return reply(null);
    const text = params.prompt[0].text;
    fs.appendFileSync(log, JSON.stringify(text) + '\n');
    if (text.includes('Восстановление прерванной работы')) {
      return reply({ stopReason: fs.readFileSync(gate, 'utf8') });
    }
    if (text === '/compress') {
      while (!cancelled && !fs.existsSync(gate)) await sleep(20);
      if (cancelled) return reply({ stopReason: 'cancelled' });
      const outcome = fs.readFileSync(gate, 'utf8');
      if (outcome === 'exit') process.exit(3);
      return reply({ stopReason: outcome, usage: { inputTokens: 100, outputTokens: 0 } });
    }
    if (text.endsWith('#overflow-after-tool')) {
      emit({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'tool_call', toolCallId: 'running-effect', title: 'Run task', status: 'in_progress',
      } } });
      return emit({ id, error: { code: -32603, message: 'maximum context length is 128000' } });
    }
    if (text.endsWith('#overflow-compress')) {
      return emit({ id, error: { code: -32603, message: 'maximum context length is 128000' } });
    }
    const inputTokens = text.endsWith('#context-fill') ? 120000 : 100;
    if (text.endsWith('#context-fill')) {
      emit({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', _meta: { usage: { inputTokens, outputTokens: 1 } },
      } } });
    }
    return reply({ stopReason: 'end_turn', usage: { inputTokens, outputTokens: 1 } });
  });
`);
fs.copyFileSync(path.join(CODE_ROOT, 'harness.config.json'), configFile);
let h;

async function harness(autoResume = false) {
  const srv = await startServer({
    dataDir, configFile, port: 0,
    configOverrides: {
      // the mock connects no MCP: a turn past 3 s says so (the «#slow» ones)
      defaultAgent: 'mock', recovery: { autoResume }, mcpServersFrom: null, history: { adopt: false }, session: { mcpGraceSec: 3 }, agents: {
        mock: { modelsDiscovery: null },
        acpearly: { launcher: 'mock', transport: 'acp', env: { MOCK_ACP_INIT_DELAY_MS: '950' }, command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')] },
        acpcompress: { launcher: 'mock', transport: 'acp', compressCommand: '/compress', models: [{ id: 'Demo-128k', context: '128000' }], command: [process.execPath, compressionAgent, compressionLog, compressionGate] },
        acpmock: { launcher: 'mock', label: 'ACP mock', transport: 'acp', acpClientFs: true, command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], approvalMode: 'auto', approvalModes: ['default', 'auto'], modelsDiscovery: { prompt: '/models', maxAgeHours: 24 } },
        acpworker: { launcher: 'mock', transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')],
          approvalMode: 'auto', approvalModes: ['default', 'auto'],
          settings: { agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } } } },
        // the same mock: its hooks never answer until the run settings turn them off
        acphooks: { launcher: 'mock', label: 'ACP hooks', transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], approvalMode: 'auto', approvalModes: ['default', 'auto'] },
        acpnohooks: { launcher: 'mock', label: 'ACP no hooks', transport: 'acp', userHooks: false, command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], approvalMode: 'auto', approvalModes: ['default', 'auto'] },
        // a process that never answers initialize (and says nothing on stderr)
        acpdead: { launcher: 'mock', label: 'ACP dead', transport: 'acp', firstEventTimeoutMs: 1500, command: [process.execPath, deadAgent], approvalMode: 'auto', approvalModes: ['default', 'auto'] },
        // the same mock, unloaded after 0.4 s idle
        // the first session/new times out on a SessionStart hook, the next one works
        acpnewhook: { launcher: 'mock', label: 'ACP new hook', transport: 'acp', env: { MOCK_ACP_NEW_HOOKTIMEOUT: path.join(root, 'newhook.flag') }, command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], approvalMode: 'auto', approvalModes: ['default', 'auto'] },
        // GigaCode 26.11: every --acp launch is «managed» — session/new waits for credentials the harness does not have
        // a CLI that no longer knows --experimental-acp: the harness starts it once more with --acp
        acprefuse: { launcher: 'mock', label: 'ACP refuse', transport: 'acp', acpFlag: '--experimental-acp', env: { MOCK_ACP_REFUSE: '--experimental-acp', MOCK_AGENT_ARGV_FILE: path.join(root, 'refuse-argv.jsonl') }, command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], approvalMode: 'auto', approvalModes: ['default', 'auto'] },
        acpmanaged: { launcher: 'mock', label: 'ACP managed', transport: 'acp', env: { MOCK_ACP_MANAGED: '1' }, command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], approvalMode: 'auto', approvalModes: ['default', 'auto'] },
        ...Object.fromEntries([400, 429].map((status) => ['acphttp' + status, { launcher: 'mock', transport: 'acp',
          command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], env: { MOCK_ACP_NEW_HTTP_STATUS: String(status) } }])),
        acpchatty: { launcher: 'mock', label: 'ACP chatty', transport: 'acp', firstEventTimeoutMs: 1500, command: [process.execPath, chattyAgent], approvalMode: 'auto', approvalModes: ['default', 'auto'] },
        acpslot: { launcher: 'mock', label: 'ACP slot', transport: 'acp', maxStarting: 1, env: { MOCK_ACP_INIT_DELAY_MS: '1800' }, command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], approvalMode: 'auto', approvalModes: ['default', 'auto'] },
        acpidle: { launcher: 'mock', label: 'ACP idle', transport: 'acp', acpIdleMin: 0.4 / 60, command: [process.execPath, path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')], approvalMode: 'auto', approvalModes: ['default', 'auto'] },
      },
    },
  });
  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(srv.url + p, { method, headers: { 'x-harness-token': srv.token, 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { srv, api };
}
const session = async (id) => (await h.api('GET', '/api/state')).body.sessions.find((s) => s.id === id);
const messages = async (id) => (await h.api('GET', `/api/sessions/${id}/messages`)).body;
const idle = (id) => waitFor(async () => {
  const s = await session(id);
  // A chat awaiting admission is also idle. Recovery can intentionally hold later messages in the queue.
  return s.status === 'idle' && s.turnCount > 0 && !s.executionQueued && !s.turnClosing;
}, { what: `${id} settled after a turn` });
const send = (id, text) => h.api('POST', `/api/sessions/${id}/messages`, { text });
const said = async (id) => (await messages(id)).filter((m) => m.kind === 'assistant').map((m) => m.text);
const records = () => fs.readFileSync(argvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
async function disconnectIdle(id) {
  await idle(id);
  assert.equal((await session(id)).warm, true);
  const provider = records().findLast((row) => row.env.HARNESS_SESSION_ID === id);
  assert.ok(provider?.pid, 'fixture recorded the current provider PID');
  process.kill(provider.pid);
  await waitFor(async () => !(await session(id)).warm, { what: 'the idle ACP connection closes' });
  const state = await session(id);
  assert.equal(state.status, 'idle');
  assert.ok(!state.acpRecovery, 'no turn was submitted while the idle process exited');
}
/** The `update` objects of a sanitized ACP fixture: bare updates or whole JSON-RPC session/update lines; requests are skipped. */
const fixture = (name) => fs.readFileSync(path.join(CODE_ROOT, 'test', 'fixtures', name), 'utf8').split('\n').filter(Boolean)
  .map((l) => JSON.parse(l)).filter((m) => !m.method || m.method === 'session/update').map((m) => m.params?.update ?? m);
const tools = (evs) => evs.filter((e) => e.type === 'tool_call').map((e) => [e.id, e.name, e.input]);
let chat;

before(async () => {
  process.env.MOCK_AGENT_ARGV_FILE = argvFile;
  process.env.MOCK_AGENT_STATE_DIR = path.join(root, 'mock-state');
  h = await harness();
  chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'привет' })).body;
  await idle(chat.id);
});
after(async () => {
  delete process.env.MOCK_AGENT_ARGV_FILE;
  await h.srv.close();
  for (const { pid } of records()) await waitPidGone(pid); // the agent's cwd is inside root
  rmrf(root);
});

test('mapping helpers: session/update -> events, MCP servers in ACP shape', () => {
  assert.deepEqual(acpEvents({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', content: [{ type: 'diff', path: 'a.txt', oldText: 'x', newText: 'y' }] }),
    [{ type: 'tool_result', id: 't', output: '--- a.txt\n+++ a.txt\n-x\n+y', isError: false }]);
  assert.deepEqual(acpEvents({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old' } }), []);
  // the model the agent itself switched to is the model the bar names (the chat with «по умолчанию» learns it here)
  assert.deepEqual(acpEvents({ sessionUpdate: 'current_model_update', modelId: 'DeepSeek-V4.1-Flash-1017' }), [{ type: 'init', model: 'DeepSeek-V4.1-Flash-1017' }]);
  assert.deepEqual(acpEvents({ sessionUpdate: 'current_model_update' }), []);
  // the per-step usage rides in _meta of the agent's own chunks: it becomes the ring's «последний ход»
  assert.deepEqual(acpEvents({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' }, _meta: { usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 4 } } }),
    [{ type: 'usage', contextTokens: 10, input: 10, output: 2, cacheRead: 4 }, { type: 'text', text: 'x', delta: true }]);
  // only the harness server: a chat's own MCP list is the CLI's settings.json, and the agent waits for every server it
  // is given before it answers session/new; `timeoutMs` (mcp.acpStartTimeoutMs) is where a dead one gives way
  assert.deepEqual(acpMcpServers({ command: 'node', args: ['h.js'], env: { A: '1' } }, { timeoutMs: 5000 }),
    [{ name: 'harness', command: 'node', args: ['h.js'], env: [{ name: 'A', value: '1' }], timeoutMs: 5000 }]);
  assert.equal(acpMcpServers({ command: 'node' })[0].timeoutMs, 30000, 'a server that does not start gives way after 30 s');
});

test('a prompt streams text, thought and plan; the next message reuses the same agent session', async () => {
  await idle(chat.id);
  const s = await session(chat.id);
  assert.ok(s.externalSessionId);
  const msgs = await messages(chat.id);
  assert.ok(msgs.some((m) => m.kind === 'thought' && m.text === 'думаю'));
  // the plan message is kept current: the step was in progress, the turn's end closed it
  assert.ok(msgs.some((m) => m.kind === 'system' && /^План:\n✓ ответить$/.test(m.text)));
  assert.deepEqual(await said(chat.id), ['ACP mock, turn 1. Done.']);
  const [rec] = records();
  const sent = path.join(dataDir, 'runs', chat.id, 'sent');
  assert.deepEqual(rec.argv, ['--acp', '--approval-mode', 'auto', '--include-directories', sent]);
  assert.deepEqual(fs.readdirSync(sent), [], 'draft uploads are outside the provider directory');
  const harnessMcp = rec.mcpServers.find((m) => m.name === 'harness');
  assert.deepEqual([harnessMcp.command, harnessMcp.args], [process.execPath, [path.join(CODE_ROOT, 'mcp', 'harness-mcp.js')]]);
  assert.ok(harnessMcp.env.some((e) => e.name === 'HARNESS_SESSION_ID' && e.value === chat.id));
  await send(chat.id, 'ещё');
  await waitFor(async () => (await said(chat.id)).includes('ACP mock, turn 2. Done.'), { what: 'turn 2' });
  await idle(chat.id);
  assert.equal(records().length, 1, 'one process, one session/new');
});

test('a real GigaCode plan: todo_write without ids fails as a tool error, plan updates carry the entries (target, 2026-11-25)', () => {
  const evs = fixture('gigacode.acp-plan.ndjson').flatMap(acpEvents);
  const result = evs.find((e) => e.type === 'tool_result' && e.id === 'call_todo1');
  assert.equal(result.isError, true);
  assert.match(result.output, /non-empty "id"/);
  const plans = evs.filter((e) => e.type === 'plan');
  assert.equal(plans.length, 4);
  assert.equal(plans[0].text, 'План:\n… Сказать «раз»\n· Сказать «два»\n· Сказать «три»');
  assert.ok(plans[1].entries.every((x) => x.status === 'completed'));
  assert.deepEqual(plans[3].entries.map((x) => [x.content, x.status]), [['первый шаг', 'completed'], ['второй шаг', 'completed']]);
});

test('tool cards carry the real tool and its arguments: «2 searches» announced as `Glob`/`Поиск` with {}, the ToolCall wrapper as the harness tool', () => {
  const evs = fixture('gigacode.acp-toolcall.ndjson').flatMap(acpEvents);
  assert.deepEqual(tools(evs).slice(0, 3), [
    ['call_glob1', 'glob', null], // announced before the pattern was known: the name is there at once, the input follows
    ['call_glob2', 'glob', null],
    ['call_search3', 'search', null],
  ]);
  assert.deepEqual(evs.filter((e) => e.type === 'tool_input' && e.input?.pattern).map((e) => [e.id, e.input.pattern]),
    [['call_glob1', '**/harness/**/*.md'], ['call_glob2', '.gigacode/agents/**/*.md'], ['call_search3', '**/harness/**/*.md']]);
  assert.deepEqual(evs.find((e) => e.type === 'tool_input' && e.id === 'call_shell4').input, { command: 'git rev-parse --short HEAD', description: 'Show the short HEAD hash' });
  // a wrapper whose call is not named yet (its JSON is in the title, the tool is not): the card waits for the update,
  // and «tool» is the name the turn keeps until then
  assert.deepEqual(tools(evs).find(([id]) => id === 'call_wrapper6'), ['call_wrapper6', 'tool', null], 'no card of the wrapper while the name is on its way');
  const agentCall = evs.find((e) => e.type === 'tool_input' && e.id === 'call_wrapper6');
  assert.deepEqual([agentCall.name, agentCall.input.subagent_type], ['mcp__harness__agent', 'general-purpose']);
  assert.deepEqual(tools(evs).find(([id]) => id === 'call_ask7').slice(0, 2), ['call_ask7', 'AskUserQuestion'], 'a question is its own tool: the card says so at once');
  assert.deepEqual(tools(evs).find(([id]) => id === 'call_search5').slice(0, 2), ['call_search5', 'tool_search']);
  assert.deepEqual(tools(evs).find(([id]) => id === 'call_edit8').slice(0, 2), ['call_edit8', 'write_file']);
  assert.deepEqual(evs.filter((e) => e.type === 'tool_result').map((e) => [e.id, e.isError]),
    [['call_glob1', false], ['call_glob2', false], ['call_search3', false], ['call_shell4', false], ['call_search5', false], ['call_wrapper6', false], ['call_ask7', false]]);
});

test('ACP keeps partial shell text separate from the result and never treats it as completion', async () => {
  const updates = fixture('gigacode.acp-toolcall.ndjson').filter(frame => frame.toolCallId === 'call_shell4');
  const active = updates.find(frame => frame.status === 'in_progress');
  assert.ok(!acpEvents(active).some(e => e.type === 'tool_progress'));
  const [, progressFrame] = fixture('mock-acp.shell-progress.ndjson');
  assert.deepEqual(acpEvents(progressFrame).filter(e => e.type !== 'tool_input'),
    [{ type: 'tool_progress', id: 'progress-shell', output: 'TAP version 13' }]);
  assert.deepEqual(acpEvents({ ...active, rawOutput: { output: 'partial' } }).filter(e => e.type !== 'tool_input'),
    [{ type: 'tool_progress', id: 'call_shell4', output: 'partial' }]);
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: '#streamcommand' })).body;
  const call = async () => (await messages(chat.id)).find(m => m.tool?.id === 'progress-shell')?.tool;
  const progress = await waitFor(async () => { const t = await call(); return t?.liveOutput && t; });
  assert.equal(progress.status, 'running');
  assert.equal(progress.output, null);
  assert.equal(progress.liveOutput, 'TAP version 13');
  assert.equal(progress.input.command, 'node --test example.test.js');
  fs.writeFileSync(path.join(cwd, 'stream-ready'), '');
  await idle(chat.id);
  const done = await call();
  assert.equal(done.status, 'ok');
  assert.equal(done.liveOutput, undefined);
  assert.equal(done.output, 'TAP version 13\n1..1');
});

test('ACP keeps the typed shell result separately from the human tool card', () => {
  const messages = fixture('gigacode.acp-toolcall.ndjson');
  const event = messages.flatMap(acpEvents).find((row) => row.type === 'tool_result' && row.id === 'call_shell4');
  assert.match(event.output, /Exit Code: 0/);
  assert.equal(event.observation.type, 'shell_result');
  assert.equal(event.observation.exitCode, 0);
  assert.equal(event.observation.version, 1);
});

test('terminal metadata stays on the exact call ID and precedes its result without supplying replacement args', () => {
  const updates = fixture('gigacode.acp-toolcall.ndjson');
  const frames = updates.filter(({ toolCallId }) => toolCallId === 'call_wrapper6');
  const [pending, running, completed] = frames;
  assert.deepEqual(acpEvents(pending).map(({ type, id }) => [type, id]), [['tool_call', 'call_wrapper6']]);
  assert.equal(acpEvents(running)[0].input.subagent_type, 'general-purpose');
  assert.deepEqual(acpEvents(completed), [
    { type: 'tool_input', id: 'call_wrapper6', name: 'mcp__harness__agent', input: null },
    { type: 'tool_result', id: 'call_wrapper6', output: 'PING-OK', isError: false },
  ]);
});

test('ACP wrapper rejection distinguishes envelope validation and omits rejected raw arguments', () => {
  const events = acpEvents({ sessionUpdate: 'tool_call_update', toolCallId: 'refused', status: 'failed',
    _meta: { toolName: 'tool_call' }, rawInput: { authorization: 'fixture confidential' },
    rawOutput: '[tool_call bridge refused] params must NOT have additional properties' });
  assert.deepEqual(events.map((event) => [event.type, event.id, event.isError]), [['tool_result', 'refused', true]]);
  assert.match(events[0].output, /обёртку.*params.*Заново обнаружь/);
  assert.doesNotMatch(JSON.stringify(events), /fixture confidential/);
});

test('a late namespaced MCP tool update keeps the card without inventing a worker chat', async () => {
  const lines = fixture('gigacode.acp-late-input.ndjson');
  const evs = lines.flatMap(acpEvents);
  assert.deepEqual([...new Set(evs.filter((e) => e.type === 'tool_input').map((e) => e.id))], ['toolu_01', 'toolu_02']);
  const firstWrappedInput = evs.find((e) => e.type === 'tool_input' && e.id === 'toolu_02');
  const laterRaw = lines.find((line) => line.toolCallId === 'toolu_02' && line.rawInput?.subagent_type);
  assert.deepEqual(firstWrappedInput.input, laterRaw.rawInput);
  // both are announced as a wrapper being prepared: «tool_search» is the wrapper's own tool name (known at once), and
  // the card of the wrapped call appears with the update that names it
  assert.deepEqual(evs.filter((e) => e.type === 'tool_call').map((e) => [e.name, e.input]), [['tool_search', null], ['tool', null]], 'no card of the wrapper while the name is on its way');

  await send(chat.id, '#late');
  const agent = await waitFor(async () => (await messages(chat.id)).find((m) => m.tool?.id === 'toolu_02' && m.tool.status === 'ok' && m.tool.input?.subagent_type), { what: 'namespaced tool card' });
  const tool = await waitFor(async () => (await messages(chat.id)).find((m) => m.tool?.id === 'toolu_01' && m.tool.status === 'ok'), { what: 'ToolSearch done' });
  assert.deepEqual(tool.tool.input, { query: 'harness', max_results: 5 });
  assert.deepEqual([agent.tool.name, agent.tool.input.subagent_type], ['mcp__harness__agent', 'general-purpose']);
  const cards = (await messages(chat.id)).filter((m) => ['toolu_01', 'toolu_02'].includes(m.tool?.id));
  assert.deepEqual(cards.map(({ tool }) => [tool.id, tool.name, tool.status]), [
    ['toolu_01', 'tool_search', 'ok'], ['toolu_02', 'mcp__harness__agent', 'ok'],
  ]);
  assert.equal(agent.tool.subSessionId, undefined, 'this fixture contains no scoped MCP worker ID');
  await idle(chat.id);
});

test('an error stop reason (max_tokens) is shown although the turn closes at its result', async () => {
  const command = { text: '#maxtokens', clientMessageId: 'acknowledged-max-tokens' };
  const route = `/api/sessions/${chat.id}`;
  await h.api('POST', route + '/messages', command);
  const err = await waitFor(async () => (await messages(chat.id)).find((m) => m.kind === 'error' && /max_tokens/.test(m.text)), { what: 'stop reason error' });
  assert.equal(err.text, 'Агент остановился: max_tokens');
  await waitFor(async () => { const s = await session(chat.id); return s.status === 'error' && !s.turnClosing; }, { what: 'error status' });
  const acknowledged = (await h.api('GET', route + '/delivery/' + command.clientMessageId)).body.receipt;
  assert.equal(acknowledged.state, 'completed');
  assert.deepEqual((await h.api('POST', route + '/messages', command)).body.receipt, acknowledged);
  assert.ok(!(await session(chat.id)).acpRecovery);
});

test('the model is set over the ACP session: one the catalogue names, or a note and the agent\'s own default', async () => {
  const fit = async (model) => {
    const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, model, prompt: 'привет' })).body;
    await idle(s.id);
    return messages(s.id);
  };
  // the catalogue's ids keep the context suffix the backend does not take in argv: the session gets the very id
  assert.ok((await fit('GLM-5.3-Flash-262k')).some((m) => m.kind === 'assistant' && m.text.includes('ACP mock') && m.text.includes('[GLM-5.3-Flash]')));
  const gone = await fit('Nope-1.0-262k');
  assert.ok(gone.some((m) => m.kind === 'system' && /Модели «Nope-1.0-262k» нет в каталоге сервера/.test(m.text)), JSON.stringify(gone.filter((m) => m.kind === 'system')));
  assert.ok(gone.some((m) => m.kind === 'assistant' && m.text.includes('ACP mock') && !m.text.includes('[')), 'the turn ran with the agent\'s own default');
});

test('«Полный доступ»: a permission request is allowed once by the harness, no card; the CLI\'s question is ONE card that pauses the turn', async () => {
  const full = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, approvalMode: 'auto', prompt: '#perm' })).body;
  await idle(full.id);
  const msgs = await messages(full.id);
  assert.ok(!msgs.some((m) => m.kind === 'permission'), 'no permission card in full access');
  assert.ok((await said(full.id)).at(-1).includes('записано'));
  fs.rmSync(path.join(cwd, 'out.txt'), { force: true });

  await send(full.id, '#ask');
  const q = await waitFor(async () => (await messages(full.id)).find((m) => m.kind === 'question' && !m.question.answered), { what: 'question card' });
  assert.deepEqual(q.question.options?.map((o) => (typeof o === 'string' ? o : o.label)), ['Конфиг', 'Код']);
  assert.ok(!(await messages(full.id)).some((m) => m.kind === 'permission'), 'not a second card for the same question');
  // the card is written a moment before waitingFor: wait for the state instead of reading it at once (a flake under load)
  await waitFor(async () => { const x = await session(full.id); return x.status === 'running' && x.waitingFor === 'answer'; }, { what: 'the agent really waits' });
  await send(full.id, 'Это уточнение в очередь, не ответ');
  assert.equal((await session(full.id)).waitingFor, 'answer');
  assert.equal((await h.api('POST', `/api/sessions/${full.id}/answer`, { questionId: q.id, expectedTurn: q.turn, answer: 'Код, и ещё тесты' })).status, 200);
  await waitFor(async () => (await said(full.id)).some((t) => t.includes('turn 3')), { what: 'the answer as the next turn' });
  await idle(full.id);
  const after = await messages(full.id);
  assert.ok(!after.some((m) => m.text === 'Остановлено пользователем'), 'paused for the answer, not «stopped»');
  assert.ok(!after.some((m) => m.text?.includes('вопрос: submit')), 'the question was not «submitted» with a default');
  assert.equal((await session(full.id)).status, 'idle');
});

test('a harness MCP tool is allowed without a card in the default mode too: the agent asking «may I?» never waits', async () => {
  const plain = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, approvalMode: 'default', prompt: '#mcp' })).body;
  await idle(plain.id);
  const msgs = await messages(plain.id);
  assert.ok(!msgs.some((m) => m.kind === 'permission'), 'no card for the harness tool');
  assert.ok(msgs.some((m) => m.kind === 'system' && m.text === 'Разрешено автоматически: mcp__harness__ask {"question":"Куда коммитить?"}'), JSON.stringify(msgs.filter((m) => m.kind === 'system')));
  assert.ok((await said(plain.id)).at(-1).includes('спросил harness'));
  const call = msgs.find((m) => m.tool?.id === 't2');
  assert.deepEqual([call.tool.name, call.tool.input], ['mcp__harness__ask', { question: 'Куда коммитить?' }], 'the card names the wrapped tool, not ToolCall');
  // ACP reports no MCP status: the chat lists the servers the run was given, the one the agent used is «connected»
  assert.equal((await session(plain.id)).mcpStatus.find((m) => m.name === 'harness')?.status, 'connected');
  assert.equal((await session(plain.id)).waitingFor ?? null, null);
});

test('«Полный доступ» leaves a line instead of a card: every permission request is answered by the harness', async () => {
  const full = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, approvalMode: 'auto', prompt: '#mcp' })).body;
  await idle(full.id);
  const msgs = await messages(full.id);
  assert.ok(!msgs.some((m) => m.kind === 'permission'), 'no card in full access');
  const line = msgs.find((m) => m.kind === 'system' && m.text.startsWith('Разрешено автоматически:'));
  assert.equal(line.systemInfo, 'auto-permission');
  assert.equal(line.autoPermissionToolId, msgs.find(m => m.tool?.name === 'mcp__harness__ask' && m.tool.autoApproved)?.tool.id);
  assert.ok(msgs.some(m => m.tool?.name === 'mcp__harness__ask' && m.tool.autoApproved === true));
  assert.match(line.text, /^Разрешено автоматически: mcp__harness__ask /);
  assert.ok((await said(full.id)).some((t) => t.includes('спросил harness')), JSON.stringify(await said(full.id)));
});

test('ACP: анализ не получает запись, а явная просьба исправить возвращает исходный режим разрешений', async () => {
  const tree = path.join(root, 'investigation');
  fs.mkdirSync(tree);
  const opened = await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'acpmock', cwd: tree, approvalMode: 'default', prompt: 'Разберись, почему оно не работает. #perm',
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const current = opened.body;
  const settled = (turn) => waitFor(async () => {
    const state = await session(current.id);
    return state.turnCount === turn && (['idle', 'stopped', 'error'].includes(state.status) || state.waitingFor === 'permission') && state;
  });
  const analysis = await settled(1);
  assert.ok(['idle', 'stopped'].includes(analysis.status), JSON.stringify(await messages(current.id)));
  assert.equal(analysis.approvalMode, 'default');
  assert.equal(analysis.effectiveApprovalMode, 'plan');
  assert.equal(fs.existsSync(path.join(tree, 'out.txt')), false);
  assert.ok(!(await messages(current.id)).some((message) => message.kind === 'permission'));
  await send(current.id, 'Уточнение: проверь второй сценарий. #perm');
  assert.ok(['idle', 'stopped'].includes((await settled(2)).status));
  assert.equal(fs.existsSync(path.join(tree, 'out.txt')), false);
  await send(current.id, 'Внеси правки в код. #perm');
  const card = await waitFor(async () => (await messages(current.id)).find((message) =>
    message.kind === 'permission' && !message.permission.resolved), { what: 'обычное разрешение записи после явной команды' });
  assert.equal((await h.api('POST', '/api/sessions/' + current.id + '/permission', { permissionId: card.permission.id, optionId: 'allow' })).status, 200);
  await idle(current.id);
  assert.equal((await session(current.id)).effectiveApprovalMode, 'default');
  assert.ok(fs.existsSync(path.join(tree, 'out.txt')));
});

test('permission request: held until answered (allow writes the file, reject is reported), the card shows the answer', async () => {
  await h.api('PATCH', `/api/sessions/${chat.id}`, { approvalMode: 'default' }); // asks (not «Полный доступ»)
  await waitFor(async () => (await session(chat.id)).approvalMode === 'default', { what: 'default mode' });
  await send(chat.id, '#perm');
  const card = await waitFor(async () => (await messages(chat.id)).find((m) => m.kind === 'permission' && !m.permission.resolved), { what: 'permission card' });
  assert.deepEqual([card.permission.transport, card.permission.tool, card.permission.options.map((o) => o.id)], ['acp', 'Запись out.txt', ['allow', 'reject']]);
  const call = (await messages(chat.id)).find((m) => m.tool?.id === 't1');
  assert.match(String(call.tool.input?.path), /out\.txt$/, 'the call announced with {} gets its arguments from the permission request');
  const s = await session(chat.id);
  assert.deepEqual([s.status, s.waitingFor], ['running', 'permission']);
  assert.equal((await h.api('POST', `/api/sessions/${chat.id}/permission`, { permissionId: card.permission.id, optionId: 'allow' })).status, 200);
  await idle(chat.id);
  assert.equal(fs.readFileSync(path.join(cwd, 'out.txt'), 'utf8'), 'ok\n', 'written through fs/write_text_file');
  const tool = (await messages(chat.id)).find((m) => m.kind === 'tool' && m.tool.id === 't1');
  assert.deepEqual([tool.tool.status, /\+ok$/.test(tool.tool.output)], ['ok', true]);
  assert.ok((await said(chat.id)).at(-1).includes('записано'));
  assert.equal((await session(chat.id)).waitingFor, null);

  await send(chat.id, '#perm');
  const second = await waitFor(async () => (await messages(chat.id)).find((m) => m.kind === 'permission' && !m.permission.resolved), { what: 'second card' });
  await h.api('POST', `/api/sessions/${chat.id}/permission`, { permissionId: second.permission.id, optionId: 'reject' });
  await idle(chat.id);
  assert.ok((await said(chat.id)).at(-1).includes('отказано, иду другим путём'));
  assert.equal((await messages(chat.id)).find((m) => m.permission?.id === second.permission.id).permission.resolved, 'reject');
});

test('Stop cancels: a held permission is answered "cancelled", a streaming turn ends; fs reads stay inside the folders', async () => {
  await h.api('PATCH', `/api/sessions/${chat.id}`, { approvalMode: 'default' });
  await send(chat.id, '#perm');
  const card = await waitFor(async () => (await messages(chat.id)).find((m) => m.kind === 'permission' && !m.permission.resolved), { what: 'card' });
  await h.api('POST', `/api/sessions/${chat.id}/stop`);
  await waitFor(async () => (await session(chat.id)).status === 'stopped' && !(await messages(chat.id)).some((m) => m.kind === 'permission' && !m.permission.resolved), { what: 'cancelled' });
  assert.equal((await messages(chat.id)).find((m) => m.permission?.id === card.permission.id).permission.resolved, 'cancelled');
  assert.equal((await h.api('POST', `/api/sessions/${chat.id}/permission`, { permissionId: card.permission.id, optionId: 'allow' })).status, 409);

  await send(chat.id, '#slow');
  await waitFor(async () => (await said(chat.id)).at(-1)?.includes('slow'), { what: 'streaming' });
  await h.api('POST', `/api/sessions/${chat.id}/stop`);
  await waitFor(async () => (await session(chat.id)).status === 'stopped', { what: 'stopped' });
  assert.ok(!(await said(chat.id)).at(-1).includes('Done.'));

  await send(chat.id, `#read inside.txt`);
  await idle(chat.id);
  assert.ok((await said(chat.id)).at(-1).includes('прочитал: внутри'));
  await send(chat.id, `#read ${path.join(root, 'outside.txt')}`);
  await idle(chat.id);
  assert.match((await said(chat.id)).at(-1), /не прочитал: путь вне папки сессии/);
});

test('a dead agent process restarts on the next message with session/load; so does a harness restart', async () => {
  const before = records().length;
  await disconnectIdle(chat.id);
  await send(chat.id, 'снова');
  await waitFor(async () => (await said(chat.id)).some((t) => /^loaded, ACP mock, turn \d+\. Done\.$/.test(t)), { what: 'loaded after death' });
  await idle(chat.id);
  assert.equal(records().length, before + 1);
  assert.ok(!(await said(chat.id)).some((t) => t.includes('(replay of')), 'load replays are not shown again');

  await h.srv.close();
  h = await harness();
  assert.equal((await session(chat.id)).status, 'idle');
  const turnsBefore = (await said(chat.id)).length;
  await send(chat.id, 'после перезапуска');
  await waitFor(async () => (await said(chat.id)).length > turnsBefore, { what: 'answer after restart' });
  await idle(chat.id);
  assert.match((await said(chat.id)).at(-1), /^loaded, ACP mock, turn \d+\. Done\.$/);
  assert.equal(records().length, before + 2, 'session/load after the harness restart');
});

test('an ACP process whose MCP servers never connected is named in the chat; one that asked for the harness tools is not', async () => {
  const lone = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: '#slow' })).body; // the mock connects no MCP
  await idle(lone.id);
  assert.ok((await messages(lone.id)).some((m) => m.kind === 'system' && /MCP харнесса не подтверждена/.test(m.text)));
  const ok = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpearly', cwd, prompt: '#slow' })).body;
  const bridge = await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(ok.settingsPath, 'utf8')).mcpServers.harness.env.HARNESS_TOKEN; }
    catch { return null; }
  });
  const lease = await h.api('POST', '/api/agent/credential', {}, { 'x-harness-session': ok.id, 'x-harness-token': bridge });
  assert.equal(lease.status, 200);
  assert.ok(!(await session(ok.id)).warm, 'discovery precedes ACP session/new');
  assert.equal((await h.api('GET', '/api/agent/tools', undefined, { 'x-harness-session': ok.id, 'x-harness-token': lease.body.token })).status, 200);
  await idle(ok.id);
  assert.ok(!(await messages(ok.id)).some((m) => /MCP харнесса не подтверждена/.test(m.text)));
  assert.equal((await session(ok.id)).harnessLink.state, 'connected');
  await send(ok.id, 'warm follow-up');
  await waitFor(async () => (await said(ok.id)).some((m) => m.includes('turn 2')));
  assert.equal((await session(ok.id)).harnessLink.state, 'connected');
});

test('a session that will not load: a few tries, then a new one that gets the harness\'s record of the chat', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'задача: поправь кеш' })).body;
  await idle(s.id);
  const ext = (await session(s.id)).externalSessionId;
  await disconnectIdle(s.id);
  fs.rmSync(path.join(root, 'mock-state', `acp-${ext.replace(/[^\w-]/g, '_')}.json`)); // the CLI lost it: its load fails
  await send(s.id, 'что дальше?');
  await waitFor(async () => (await said(s.id)).some((t) => t.includes('(запись чата: задача: поправь кеш)')), { timeout: 30000, what: 'the recap reached the new session' });
  assert.ok((await messages(s.id)).some((m) => /не удалось загрузить сессию агента .* харнесс передал ей правила и краткую запись/.test(m.text)));
  assert.notEqual((await session(s.id)).externalSessionId, ext, 'a new CLI session');
  await idle(s.id);
  // the lost session's record is still this chat: never adopted as a «CLI chat» of its own
  await waitFor(() => (JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8')).cliIgnored || []).includes(ext), { what: 'the old record ignored' });
});

test('an idle ACP process is unloaded (warm false) and reloaded with session/load on the next message', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpidle', cwd, prompt: 'привет' })).body;
  await idle(s.id);
  await waitFor(async () => (await session(s.id)).warm === false, { what: 'unloaded after idle' });
  // by default the agent keeps its own file system (GigaCode's «read before edit» guard sees its reads)
  assert.equal(records().find((r) => r.env.HARNESS_SESSION_ID === s.id).clientFs, false);
  const before = records().length;
  await send(s.id, 'снова');
  await waitFor(async () => (await said(s.id)).some((t) => /^loaded, ACP mock, turn 2\. Done\.$/.test(t)), { what: 'reloaded' });
  assert.equal(records().length, before + 1, 'one session/load');
  assert.ok(!(await messages(s.id)).some((m) => m.kind === 'system' && /ACP:/.test(m.text)), 'no note when the load works');
  await idle(s.id);
});

test('model discovery asks a warm ACP process in a hidden session (no headless cold start)', async () => {
  const target = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'подготовь тёплое подключение' })).body;
  await idle(target.id);
  assert.equal((await session(target.id)).warm, true);
  const r = (await h.api('POST', '/api/agents/acpmock/models/refresh')).body;
  for (const id of ['Qwen-Demo-4', 'GigaChat-4-Demo', 'GLM-5.3-Flash']) assert.ok(r.models.some((m) => m.id === id && m.available), JSON.stringify(r));
  // (a headless run of this ACP-only mock could not answer: the catalogue came from the warm process)
  assert.ok(!(await said(target.id)).some((t) => t.includes('GLM-5.3-Flash')), 'the helper session stays out of the chat');
});

test('a GigaCode hook that never answers (hook-execution-response): said so, one retry on a fresh process, hooks stay on', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acphooks', cwd, prompt: 'сделай #hooktimeout' })).body;
  const err = await waitFor(async () => (await messages(s.id)).find((m) => m.kind === 'error'), { timeout: 30000, what: 'the retry failed too' });
  const ms = await messages(s.id);
  assert.equal(ms.filter((m) => m.kind === 'system' && /Хук ACP hooks не ответил вовремя .*Повторяю ход на новом процессе/.test(m.text)).length, 1, JSON.stringify(ms.map((m) => m.text)));
  assert.match(err.text, /Хук ACP hooks не ответил вовремя .*~\/\.gigacode\/settings\.json .*userHooks: false/s);
  assert.ok(!ms.some((m) => /disableAllHooks/.test(m.text)), 'nothing switched off by itself');
});

test('agents.<id>.userHooks: false — the harness runs go without the hooks (disableAllHooks in the run settings)', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpnohooks', cwd, prompt: 'сделай #hooktimeout' })).body;
  await waitFor(async () => (await said(s.id)).some((t) => /ACP mock, turn 1/.test(t)), { timeout: 30000, what: 'the turn ran without hooks' });
  assert.ok(!(await messages(s.id)).some((m) => m.kind === 'error'));
  await idle(s.id);
});

test('an ACP agent that never answers initialize: the start is retried by itself, the messages wait in the queue', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpdead', cwd, prompt: 'привет' })).body;
  const err = await waitFor(async () => (await messages(s.id)).find((m) => m.kind === 'error'), { timeout: 30000, what: 'the start failed' });
  assert.match(err.text, /ACP initialize: нет ответа за \d+ с/);
  assert.match(err.text, /Повторю запуск сам через 20 с \(попытка 2 из 4\)/);
  const x = await session(s.id);
  assert.equal(x.queue.length, 1);
  assert.ok(x.startRetryAt > Date.now());
  await h.api('POST', `/api/sessions/${s.id}/stop`);
  assert.equal((await session(s.id)).startRetryAt, null, 'Stop cancels the retry and its countdown');
});

test('patientRequest: waits while the agent writes to stderr, fails after a silence', async () => {
  const errFile = path.join(root, 'patient.err.txt');
  fs.writeFileSync(errFile, '');
  const never = { request: () => new Promise(() => {}) };
  const started = Date.now();
  const writer = setInterval(() => fs.appendFileSync(errFile, '[perf] acp agent event loop stall\n'), 100);
  const p = patientRequest(never, 'initialize', {}, { idleMs: 400, errFile, pollMs: 50 });
  await assert.rejects(p, /ACP initialize: нет ответа/);
  clearInterval(writer);
  const took = Date.now() - started;
  // past the 400 ms silence limit while stderr grew, but never past 2 × the limit: a start that keeps writing is not forever
  assert.ok(took >= 700 && took < 1500, `took ${took} ms`);
  const answered = await patientRequest({ request: async () => 'ok' }, 'initialize', {}, { idleMs: 400, errFile });
  assert.equal(answered, 'ok');
});

test('«Переподключить MCP»: a new agent process on the same CLI session (session/load), the chat keeps its context', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'привет' })).body;
  await idle(s.id);
  const ext = (await session(s.id)).externalSessionId;
  const pid = records().filter((r) => r.env.HARNESS_SESSION_ID === s.id).at(-1).pid;
  assert.equal((await h.api('POST', `/api/sessions/${s.id}/restart`, { keepContext: true })).status, 200);
  await waitFor(async () => (await session(s.id)).warm === false, { what: 'the old process unloaded' });
  await send(s.id, 'дальше');
  await waitFor(async () => (await said(s.id)).some((t) => /^loaded, ACP mock, turn 2\./.test(t)), { what: 'the same CLI session, loaded by a new process' });
  assert.equal((await session(s.id)).externalSessionId, ext);
  assert.notEqual(records().filter((r) => r.env.HARNESS_SESSION_ID === s.id).at(-1).pid, pid, 'a new process');
  assert.ok((await messages(s.id)).some((m) => m.kind === 'system' && /Агент перезапущен: MCP-серверы подключаются заново/.test(m.text)));
  await idle(s.id);
});

test('a CLI that refuses --experimental-acp («Unknown argument») is started once more with --acp, and the chat works', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acprefuse', cwd, prompt: 'привет' })).body;
  await waitFor(async () => (await said(s.id)).some((t) => /ACP mock/.test(t)), { timeout: 30000, what: 'the answer after the fallback' });
  const argv = fs.readFileSync(path.join(root, 'refuse-argv.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv);
  assert.equal(argv.at(-1)[0], '--acp');
});

test('a turn the agent takes by itself (GigaCode woke it after a background task) shows in the chat', async () => {
  const chat = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'сделай #selfturn' })).body;
  await waitFor(async () => (await messages(chat.id)).some((m) => m.kind === 'system' && /Агент продолжил сам/.test(m.text)), { timeout: 20000, what: 'the self turn' });
  await waitFor(async () => (await messages(chat.id)).some((m) => m.kind === 'assistant' && /продолжаю сам/.test(m.text)), { what: 'its text' });
  assert.ok((await messages(chat.id)).some((m) => m.kind === 'tool' && m.tool?.id === 'self_t1'), 'its tool step too');
});

test('GigaCode asking for Desktop credentials (session/requestCredentialsRefresh): said at once, no 120 s wait, no retries', async () => {
  const started = Date.now();
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmanaged', cwd, prompt: 'привет' })).body;
  const err = await waitFor(async () => (await messages(s.id)).find((m) => m.kind === 'error'), { timeout: 30000, what: 'the managed-launch error' });
  assert.match(err.text, /ждёт вход от GigaCode Desktop.*«На каждое сообщение»/s);
  const info = (await h.api('GET', '/api/agents/acpmanaged/info')).body;
  assert.equal(info.auth, 'unknown');
  assert.equal(info.connection.transports.acp.state, 'error');
  assert.equal(info.connection.transports.acp.reason, 'managed-credentials');
  assert.equal(info.connection.transports.headless, undefined);
  assert.ok(Date.now() - started < 20000, 'failed fast, not after the start timeout');
  await new Promise((r) => setTimeout(r, 1500));
  { const ms = await messages(s.id); assert.ok(!ms.some((m) => /Повторю запуск сам/.test(m.text)), JSON.stringify(ms.map((m) => [m.kind, m.text]))); }
});

test('a hook timeout while the session starts (session/new): the messages wait in the queue once, never run twice', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpnewhook', cwd, prompt: 'первое' })).body;
  const err = await waitFor(async () => (await messages(s.id)).find((m) => m.kind === 'error'), { timeout: 30000, what: 'the start failed' });
  assert.match(err.text, /Хук ACP new hook не ответил вовремя/);
  assert.match(err.text, /Повторю запуск сам через 20 с/);
  // the person does not wait for the automatic retry: the queue goes with the next message, in one turn
  await send(s.id, 'второе');
  await waitFor(async () => (await said(s.id)).some((t) => /ACP mock, turn 1\./.test(t)), { timeout: 20000, what: 'the turn ran' });
  await idle(s.id);
  await new Promise((r) => setTimeout(r, 1000));
  assert.ok(!(await said(s.id)).some((t) => /turn 2/.test(t)), JSON.stringify(await said(s.id)));
  assert.equal((await session(s.id)).queue.length, 0);
});

test('a sub-agent whose turn the harness retries (hook timeout) is not reported «no_report» to its caller before the retry', async () => {
  const caller = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acphooks', cwd, prompt: 'привет' })).body;
  await idle(caller.id);
  const r = await h.api('POST', '/api/agent/worker_run', { spec: 'сделай #hooktimeout', background: true }, { 'x-harness-session': caller.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const id = r.body.sessionId;
  // the hook retry ran (and failed too): the harness goes on continuing it by itself
  await waitFor(async () => (await messages(id)).some((m) => m.kind === 'error'), { timeout: 30000, what: 'the retry failed' });
  await new Promise((r) => setTimeout(r, 500));
  const child = await session(id);
  assert.equal(child.report ?? null, null, `the caller was told ${JSON.stringify(child.report)} while the harness still retries`);
  assert.ok(!child.archived);
  await h.api('POST', `/api/sessions/${id}/stop`);
});

test('Stop during a long ACP start (the agent writes to stderr, initialize not answered yet) ends the turn at once', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpchatty', cwd, prompt: 'привет' })).body;
  await new Promise((r) => setTimeout(r, 700));
  const at = Date.now();
  await h.api('POST', `/api/sessions/${s.id}/stop`);
  const x = await waitFor(async () => { const y = await session(s.id); return y.status === 'stopped' && !y.phase && !y.warm && y; }, { timeout: 10000, what: 'the turn ended' });
  assert.ok(Date.now() - at < 3000, `stopped after ${Date.now() - at} ms`);
  assert.equal(x.queue.length, 0);
  assert.ok(!(await messages(s.id)).some((m) => m.kind === 'error'), 'a stop is not an error');
});

test('an idle ACP process that was busy with a helper prompt when its idle time ran out is still unloaded after it', async () => {
  const warm = new Map();
  const acp = createAcp({ onWarm: (sid, w) => warm.set(sid, w) });
  const o = {
    sid: 'idle-helper', agent: 'idlehelper', launcher: { acpArgs: () => ['--acp'] }, ctx: { harnessMcp: { url: 'http://127.0.0.1:9/mcp' } },
    command: { file: process.execPath, args: [path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js')] }, cwd, env: process.env,
    logFile: path.join(root, 'idle-helper.log'), roots: [cwd], idleMs: 300, prompt: 'привет', onEvent: () => {},
  };
  try {
    assert.equal((await acp.turn(o).done).sawResult, true);
    const helper = acp.helperPrompt('idlehelper', '#slow'); // ~4 s: the idle time runs out meanwhile
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(acp.warm('idle-helper'), true, 'not unloaded under a running helper');
    await helper;
    await waitFor(() => !acp.warm('idle-helper'), { timeout: 3000, what: 'unloaded after the helper' });
    assert.equal(warm.get('idle-helper'), false);
  } finally {
    acp.close();
  }
});

test('a sub-agent whose start is retried later by itself is not reported «failed» to its caller meanwhile', async () => {
  const flag = path.join(root, 'newhook.flag');
  fs.writeFileSync(flag, '1'); // the caller starts normally
  const caller = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpnewhook', cwd, prompt: 'привет' })).body;
  await idle(caller.id);
  fs.rmSync(flag); // ...its sub-agent's first session/new times out
  const r = await h.api('POST', '/api/agent/worker_run', { spec: 'посмотри', background: true }, { 'x-harness-session': caller.id });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const id = r.body.sessionId;
  const err = await waitFor(async () => (await messages(id)).find((m) => m.kind === 'error'), { timeout: 30000, what: 'the start failed' });
  assert.match(err.text, /Повторю запуск сам через 20 с/);
  await new Promise((r) => setTimeout(r, 500));
  const child = await session(id);
  assert.equal(child.report ?? null, null, `the caller was told ${JSON.stringify(child.report)} before the retry`);
  assert.equal(child.queue.length, 1);
  await h.api('POST', `/api/sessions/${id}/stop`);
});

test('plan check: a top-level agent that ends with open plan steps is asked once; the same open steps are not asked again', async () => {
  const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'сделай #planopen' })).body;
  const nudge = await waitFor(async () => (await messages(s.id)).find((m) => m.kind === 'user' && /В твоём плане не закрыты пункты: «прогнать тесты»/.test(m.text)), { timeout: 30000, what: 'asked about the open step' });
  assert.equal(nudge.from, 'harness');
  await idle(s.id);
  // its answer closed the plan: nothing more; and the open step never brings a second reminder
  assert.equal((await messages(s.id)).filter((m) => /В твоём плане не закрыты пункты/.test(m.text)).length, 1);
  await send(s.id, 'ещё раз #planopen');
  await idle(s.id);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal((await messages(s.id)).filter((m) => /В твоём плане не закрыты пункты/.test(m.text)).length, 1, 'the same open steps: no second reminder');
});

test('plan check: a request for an explicit choice is not answered by the open plan reminder', async () => {
  const { id } = (await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'acpmock', cwd, prompt: 'Проверь обе ветки #decision-needed #planopen',
  })).body;
  await idle(id);
  const log = await messages(id);
  assert.ok(log.some(m => m.kind === 'assistant' && m.text.includes('Скажи «делай»')));
  assert.equal((await session(id)).turnCount, 1);
  assert.deepEqual((await session(id)).planOpen, ['прогнать тесты']);
  assert.ok(!log.some(m => m.from === 'harness' && m.kind === 'user'));
  await send(id, 'Продолжай с выбранным первым вариантом.');
  await idle(id);
  assert.equal((await session(id)).turnCount, 2);
  assert.deepEqual((await session(id)).planOpen, []);
});

test('plan check off (orchestration.planCheck: false): nothing is asked', async () => {
  assert.equal((await h.api('PUT', '/api/settings', { orchestration: { planCheck: false } })).body.orchestration.planCheck, false);
  try {
    const s = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'сделай #planopen' })).body;
    await idle(s.id);
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!(await messages(s.id)).some((m) => /В твоём плане не закрыты пункты/.test(m.text)));
  } finally {
    await h.api('PUT', '/api/settings', { orchestration: { planCheck: true } });
  }
});

test('ACP terminated blocks queued work until an explicit fresh-session recovery', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'Исходная цель' })).body;
  await idle(id);
  const oldId = (await session(id)).externalSessionId;
  await send(id, '#terminated операция с неизвестным результатом');
  const failed = await waitFor(async () => {
    const current = await session(id);
    return current.acpRecovery ? current : false;
  }, { timeout: 5000, what: 'recovery required' });
  assert.equal(failed.acpRecovery.state, 'required');
  assert.equal(failed.revive, null);
  assert.equal(failed.externalSessionId, null);
  await send(id, 'Дополнение после сбоя');
  assert.equal((await session(id)).queue.length, 1);
  assert.ok(!(await messages(id)).some((m) => m.text.includes('Agent transport closed before prompt completed')));
  assert.match((await h.api('GET', `/api/sessions/${id}/log`)).body.text, /Agent transport closed before prompt completed/);
  assert.equal((await h.api('POST', `/api/sessions/${id}/revive`)).status, 200);
  await idle(id);
  const recovered = await session(id);
  assert.notEqual(recovered.externalSessionId, oldId);
  assert.equal(recovered.acpRecovery, null);
  assert.equal(recovered.queue.length, 0);
  assert.equal((await messages(id)).filter((m) => m.text.startsWith('#terminated')).length, 1);
});

test('Stop settles when an ACP agent ignores cancel and keeps the queued input safe', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: '#ignorecancel' })).body;
  await waitFor(async () => (await said(id)).includes('cancel ignored'), { what: 'running ACP prompt' });
  await h.api('POST', `/api/sessions/${id}/messages`, { text: 'Сообщение в очереди', deliveryMode: 'queue' });
  await h.api('POST', `/api/sessions/${id}/stop`);
  const afterStop = await h.api('POST', `/api/sessions/${id}/messages`, {
    text: 'Уточнение до подтверждения остановки', clientMessageId: 'steer-after-stop', deliveryMode: 'steer',
  });
  assert.equal(afterStop.body.receipt.state, 'queued');
  const stopped = await waitFor(async () => {
    const current = await session(id);
    return current.acpRecovery?.state === 'required' ? current : false;
  }, { timeout: 11000, what: 'ACP cancel timeout' });
  assert.equal(stopped.revive, null);
  assert.deepEqual(stopped.queue.map((item) => item.text), ['Уточнение до подтверждения остановки', 'Сообщение в очереди']);
});

test('client message receipts deduplicate content and reject a conflicting retry', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd })).body;
  const message = { text: 'Одинаковый пользовательский текст', clientMessageId: 'message-unique-01' };
  const path = `/api/sessions/${id}/messages`;
  const [first, second] = await Promise.all([h.api('POST', path, message), h.api('POST', path, message)]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.body.receipt.id, second.body.receipt.id);
  assert.equal((await h.api('POST', path, { ...message, text: 'изменённый текст' })).status, 409);
  await idle(id);
  const completed = await h.api('POST', path, message);
  assert.equal(completed.body.receipt.state, 'completed');
  assert.equal((await messages(id)).filter((m) => m.clientMessageId === message.clientMessageId).length, 1);
});

test('ACP recovery reuses an active attempt and keeps queued messages after a second failure', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'Исходная работа' })).body;
  await idle(id);
  await send(id, '#terminated #recoveryfail');
  await waitFor(async () => (await session(id)).acpRecovery?.state === 'required', { what: 'initial failure' });
  await send(id, 'Входные данные для следующего хода');
  const path = `/api/sessions/${id}/revive`;
  const first = await h.api('POST', path);
  const repeated = await h.api('POST', path);
  assert.equal(first.status, 200);
  assert.equal(repeated.body.attemptId, first.body.attemptId);
  const state = await waitFor(async () => {
    const current = await session(id);
    return current.acpRecovery?.state === 'exhausted' && current;
  }, { what: 'exhausted recovery' });
  assert.equal(state.queue.length, 1);
  assert.equal(state.externalSessionId, null);
  assert.equal(state.revive, null);
});

test('ACP recovery keeps the same attempt while waiting for admission and leaves user messages queued', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'Initial work' })).body;
  await idle(id);
  await send(id, '#terminated #recoveryfail');
  await waitFor(async () => (await session(id)).acpRecovery?.state === 'required');
  await send(id, 'Queued after recovery');
  const { instanceId } = (await h.api('GET', '/api/runtime/status')).body;
  const url = '/api/sessions/' + id + '/revive';
  const paused = await h.api('POST', '/api/runtime/pause', { instanceId });
  assert.equal(paused.status, 200);
  let attempt;
  try {
    const first = await h.api('POST', url);
    assert.equal(first.status, 200);
    attempt = first.body.attemptId;
    assert.ok(attempt);
    const pending = await session(id);
    assert.equal(pending.executionQueued, true);
    assert.equal(pending.acpRecovery.stage, 'preparing');
    const repeat = await h.api('POST', url);
    assert.equal(repeat.status, 200);
    assert.equal(repeat.body.attemptId, attempt);
  } finally {
    await h.api('POST', '/api/runtime/resume', { instanceId });
  }
  const done = await waitFor(async () => {
    const s = await session(id);
    return s.acpRecovery?.state === 'exhausted' && s;
  });
  assert.equal(done.acpRecovery.attemptId, attempt);
  assert.equal(done.queue.length, 1);
  assert.equal(done.queue[0].text, 'Queued after recovery');
});

test('only correlated ACP prompt responses classify a terminated provider session', () => {
  const packet = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode.acp-prompt-terminated.json', import.meta.url), 'utf8'));
  const rpc = { method: 'session/prompt', sessionId: 'old', requestId: packet.id, code: packet.error.code,
    message: packet.error.message, details: packet.error.data.details };
  const classify = (changes = {}) => acpRecoveryReason({ promptFailed: true, sessionId: 'old', promptFailure: { ...rpc, ...changes } });
  assert.equal(classify(), 'session_terminated');
  assert.equal(classify({ details: '400 session terminated' }), 'session_terminated');
  assert.equal(classify({ details: '', message: 'HTTP 400: Session terminated' }), 'session_terminated');
  assert.equal(classify({ method: 'session/load' }), null);
  assert.equal(classify({ sessionId: 'another' }), null);
  assert.equal(classify({ requestId: undefined }), null);
  assert.equal(classify({ details: '400 Unsupported model' }), null);
  assert.equal(classify({ details: '401 session terminated' }), null);
  assert.equal(acpRecoveryReason({ promptFailed: true, sessionId: 'old', stderrTail: '400 terminated', error: 'Internal error: 400 terminated' }), null);
});

test('only pre-delivery failures retry and an actually supplied Retry-After controls the deadline', () => {
  const now = 1_800_000_000_000;
  assert.deepEqual(acpFailureDisposition({ startFailure: { code: 429, retryAfter: '55' } }, now),
    { kind: 'retryable', retryAt: now + 55_000 });
  assert.deepEqual(acpFailureDisposition({ startFailure: { httpStatus: 503 } }, now), { kind: 'retryable', retryAt: null });
  assert.deepEqual(acpFailureDisposition({ startTransportFailure: true }, now), { kind: 'retryable', retryAt: null });
  assert.equal(acpFailureDisposition({ promptSent: true, promptFailure: { httpStatus: 503 } }, now), null);
  assert.equal(acpFailureDisposition({ sideEffectPossible: true, startFailure: { httpStatus: 429 } }, now), null);
  assert.equal(acpFailureDisposition({ startFailure: { message: 'tool said 503' } }, now), null);
  for (const [status, kind] of [[400, 'invalid'], [401, 'authorization'], [403, 'permission']]) {
    assert.deepEqual(acpFailureDisposition({ startFailure: { httpStatus: status } }, now), { kind });
  }
});

test('startup 429 honors the ACP Retry-After header, while 400 pauses the queue', async () => {
  const startedAt = Date.now();
  for (const status of [429, 400]) {
    const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acphttp' + status, cwd })).body;
    await h.api('POST', `/api/sessions/${id}/messages`, { text: 'request', clientMessageId: 'startup-' + status });
    const state = await waitFor(async () => {
      const current = await session(id);
      return (current.startRetryAt || current.startBlocked) && current;
    });
    assert.equal(state.pid, null);
    assert.equal(state.queue.length, 1);
    if (status === 429) {
      assert.ok(state.startRetryAt >= startedAt + 65000);
      assert.equal(state.startRetryCount, 1);
      assert.equal((await h.api('POST', `/api/sessions/${id}/revive`, {})).status, 409);
      await send(id, 'new input does not bypass the provider deadline');
      assert.equal((await session(id)).startRetryAt, state.startRetryAt);
      assert.equal((await session(id)).queue.length, 2);
      await h.api('POST', `/api/sessions/${id}/cancel-retry`, {});
    } else {
      assert.equal(state.startRetryAt, null);
      assert.equal(state.startBlocked, 'invalid');
      assert.equal(state.status, 'error');
    }
  }
});

test('autoResume preserves unknown mock mutations, finished mutations, receipts and the working tree across restart', async () => {
  const project = makeRepo(path.join(root, 'reconcile-recovery'));
  const effects = path.join(project, 'simulated-recovery-effects.txt');
  const baseline = fs.readFileSync(path.join(project, 'README.md'), 'utf8');
  const submitted = [];
  for (const operation of ['commit', 'push', 'pr', 'status', 'complete']) {
    const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd: project, prompt: 'Исходная задача' })).body;
    await idle(id);
    const successful = operation === 'complete';
    const text = `#simulate-mutation ${successful ? 'commit completed' : operation + ' failed'}`;
    const clientMessageId = 'receipt-' + operation;
    await h.api('POST', `/api/sessions/${id}/messages`, { text, clientMessageId });
    // ACP acknowledged each prompt. The external effect has its own outcome,
    // which must still hold the queue when the tool did not confirm success.
    const saved = await waitFor(async () => (await messages(id)).find((m) =>
      m.clientMessageId === clientMessageId && m.deliveryState === 'completed'));
    await waitFor(async () => {
      const state = await session(id);
      return state && !state.pid && (successful ? state.status === 'idle' : state.interrupted?.reason === 'unknown_result');
    });
    if (!successful) await h.api('POST', `/api/sessions/${id}/messages`, {
      text: '#simulate-mutation commit completed', clientMessageId: 'queued-' + operation,
    });
    submitted.push({ id, successful, clientMessageId, messageId: saved.id });
  }
  const applied = fs.readFileSync(effects, 'utf8');
  await h.srv.close();
  h = await harness(true);
  for (const { id, successful, clientMessageId, messageId } of submitted) {
    const state = await session(id);
    const history = await messages(id);
    assert.equal(state.pid, null);
    assert.equal(state.interrupted?.reason, successful ? undefined : 'unknown_result');
    assert.equal(history.find((m) => m.id === messageId && m.clientMessageId === clientMessageId).deliveryState, 'completed');
    assert.equal(history.find(m => m.tool?.id === 'simulated-mutation')?.tool.status, successful ? 'ok' : 'error');
    assert.equal(history.filter((m) => m.clientMessageId === clientMessageId).length, 1);
    if (!successful) assert.equal(state.queue.length, 1);
  }
  assert.equal(fs.readFileSync(effects, 'utf8'), applied);
  assert.equal(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), baseline);
  const pending = submitted.find(({ successful }) => !successful);
  assert.deepEqual((await h.api('POST', '/api/recovery/dismiss', { sessionIds: [pending.id] })).body, { dismissed: [] });
  assert.equal((await h.api('POST', '/api/recovery/resume', { sessionIds: [pending.id] })).status, 200);
  await waitFor(async () => (await messages(pending.id)).some((message) =>
    message.kind === 'user' && message.text.includes('Восстановление прерванной работы')));
  await idle(pending.id);
  assert.equal((await session(pending.id)).investigationOnly, true);
  assert.equal((await h.api('POST', '/api/sessions/' + pending.id + '/revive')).status, 409);
  assert.equal((await h.api('POST', '/api/sessions/' + pending.id + '/queue/send')).status, 409);
  assert.equal((await session(pending.id)).queue.length, 1);
  assert.equal(fs.readFileSync(effects, 'utf8'), applied);
  await h.srv.close();
  h = await harness(false);
  const revision = (await session(pending.id)).reconciliationRevision;
  assert.ok(revision);
  const added = { text: 'Прочитай итоговый отчёт', clientMessageId: 'after-inspection-01' };
  const entry = await h.api('POST', '/api/sessions/' + pending.id + '/messages', added);
  assert.equal(entry.body.wait, 'review');
  const confirm = (rev, extra = {}) => h.api('POST', '/api/recovery/confirm',
    { sessionId: pending.id, revision: rev, confirmed: true, ...extra });
  assert.equal((await confirm(revision)).status, 409);
  const current = (await session(pending.id)).reconciliationRevision;
  assert.notEqual(current, revision);
  assert.equal((await confirm(current, { confirmed: false })).status, 400);
  const input = { sessionId: pending.id, revision: current, confirmed: true };
  assert.equal((await h.api('POST', '/api/recovery/confirm', input, { 'x-harness-session': pending.id })).status, 403);
  const agentToken = JSON.parse(fs.readFileSync((await session(pending.id)).settingsPath)).mcpServers.harness.env.HARNESS_TOKEN;
  assert.equal((await h.api('POST', '/api/recovery/confirm', input, { 'x-harness-token': agentToken, 'x-harness-session': pending.id })).status, 401);
  assert.equal(fs.readFileSync(effects, 'utf8'), applied);
  assert.deepEqual((await Promise.all([confirm(current), confirm(current)])).map(r => r.status).sort(), [200, 409]);
  await waitFor(async () => (await messages(pending.id)).some(m => m.clientMessageId === added.clientMessageId && m.deliveryState === 'completed'));
  assert.equal((await session(pending.id)).queue.length, 0);
  assert.equal((await messages(pending.id)).filter(m => m.clientMessageId === pending.clientMessageId).length, 1);
  assert.equal((await messages(pending.id)).find(m => m.clientMessageId === pending.clientMessageId).deliveryState, 'completed');
  assert.equal(fs.readFileSync(effects, 'utf8'), applied + 'commit\n', 'only the separate intentionally queued command ran');

});

test('the observed short 400 terminated frame requires recovery without replaying the prompt', async () => {
  const { id } = (await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'acpmock', cwd, prompt: '#terminated-short',
  })).body;
  const failed = await waitFor(async () => {
    const current = await session(id);
    return current.acpRecovery && current;
  }, { what: 'the observed ACP reply requires recovery' });
  assert.equal(failed.acpRecovery.reason, 'session_terminated');
  assert.equal(failed.acpRecovery.state, 'required');
  assert.equal(failed.externalSessionId, null);
  assert.equal(failed.queue.length, 0);
  const old = failed.providerAliases.at(-1).id;
  assert.equal((await h.api('POST', `/api/sessions/${id}/revive`, {})).status, 200);
  const recovered = await waitFor(async () => {
    const current = await session(id);
    return current.lastRecovery?.verifiedAt && !current.acpRecovery && current;
  }, { what: 'read-only reconciliation of the same chat' });
  assert.equal(recovered.id, id);
  assert.notEqual(recovered.externalSessionId, old);
  assert.equal((await messages(id)).filter((m) => m.kind === 'user' && m.text === '#terminated-short').length, 1);
});

test('ordinary continuation retains the logical chat, while an explicit branch is independent', async () => {
  const repo = path.join(root, 'recovery-checkpoint');
  makeRepo(repo);
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd: repo, prompt: 'Исходная цель' })).body;
  await idle(id);
  const firstProvider = (await session(id)).externalSessionId;
  await send(id, 'Уточнение требований');
  await idle(id);
  fs.writeFileSync(path.join(repo, 'local-change.txt'), 'pending work');
  await send(id, '#terminated предыдущий эффект неизвестен');
  await waitFor(async () => (await session(id)).acpRecovery?.state === 'required', { what: 'initial ACP failure' });
  const sourceMessages = await messages(id);
  const route = `/api/sessions/${id}/continue-in-new-chat`;
  assert.equal((await h.api('POST', route)).body.id, id);
  assert.equal((await h.api('POST', route)).body.id, id);
  await idle(id);
  const restored = await session(id);
  assert.notEqual(restored.externalSessionId, firstProvider);
  assert.ok(restored.providerAliases.some((x) => x.id === firstProvider));
  assert.equal(restored.acpRecoveryCheckpoint.tree.changes[0].path, 'local-change.txt');
  assert.ok(restored.lastRecovery.verifiedAt);
  const after = await messages(id);
  for (const before of sourceMessages) assert.equal(after.find((m) => m.id === before.id)?.at, before.at);
  const branch = (await h.api('POST', route, { branch: true })).body;
  assert.notEqual(branch.id, id);
  assert.equal(branch.branchedFrom.sessionId, id);
  assert.equal((await session(id)).continuedTo, undefined);
  assert.equal((await messages(branch.id)).some((m) => m.kind === 'assistant'), false);
  assert.equal(fs.readFileSync(path.join(repo, 'local-change.txt'), 'utf8'), 'pending work');
});

test('steer waits for the active ACP tool and is delivered ahead of the explicit queue', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: '#holdtool' })).body;
  await waitFor(async () => (await messages(id)).find((m) => m.tool?.id === 'hold1' && m.tool.status === 'running'), { what: 'active tool' });
  const route = `/api/sessions/${id}/messages`;
  await h.api('POST', route, { text: 'Обычная очередь', deliveryMode: 'queue', clientMessageId: 'steer-test-queue' });
  const reply = await h.api('POST', route, { text: 'Срочное уточнение', deliveryMode: 'steer', clientMessageId: 'steer-test-change' });
  assert.equal(reply.body.receipt.state, 'queued');
  await h.api('POST', route, { text: '/другая-команда', deliveryMode: 'steer', cut: true, clientMessageId: 'steer-test-slash' });
  const pending = await session(id);
  assert.deepEqual(pending.queue.map((q) => [q.text, q.deliveryMode, !!q.cut]), [
    ['Срочное уточнение', 'steer', false],
    ['Обычная очередь', undefined, false],
    ['/другая-команда', undefined, false],
  ]);
  assert.equal(pending.status, 'running');
  await waitFor(async () => { const chat = await session(id); return chat.status === 'idle' && !chat.queue.length && !chat.turnClosing; }, { what: 'all delivered' });
  const transcript = await messages(id);
  assert.equal(transcript.find((m) => m.tool?.id === 'hold1').tool.status, 'ok');
  assert.equal(transcript.find((m) => m.clientMessageId === 'steer-test-change').deliveryState, 'completed');
  assert.ok(transcript.findIndex((m) => m.clientMessageId === 'steer-test-change') < transcript.findIndex((m) => m.clientMessageId === 'steer-test-queue'));
  assert.ok(!transcript.some((m) => m.text === 'Остановлено пользователем'));
});


test('ACP bridge exchanges one process credential for fresh revocable attempt credentials', async () => {
  const started = (await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'acpmock', cwd, approvalMode: 'default', prompt: '#perm',
  })).body;
  const bridge = () => JSON.parse(fs.readFileSync(started.settingsPath, 'utf8')).mcpServers.harness.env.HARNESS_TOKEN;
  const headers = (key) => ({ 'x-harness-token': key, 'x-harness-session': started.id });
  const exchange = (key) => h.api('POST', '/api/agent/credential', {}, headers(key));
  const tools = (key) => h.api('GET', '/api/agent/tools', undefined, headers(key));
  const permission = () => waitFor(async () => (await messages(started.id)).find((m) =>
    m.kind === 'permission' && !m.permission.resolved));
  const card = await permission();
  const processKey = bridge();
  const first = (await exchange(processKey)).body.token;
  assert.ok(first);
  assert.equal((await tools(processKey)).status, 401);
  assert.equal((await tools(first)).status, 200);
  assert.equal((await h.api('GET', '/api/integrations/mutations', undefined, headers(first))).status, 401);
  await h.api('POST', '/api/sessions/' + started.id + '/permission', { permissionId: card.permission.id, optionId: 'reject' });
  await waitFor(async () => {
    const current = await session(started.id);
    return current.status === 'idle' && current.warm && !current.turnClosing;
  });
  assert.equal((await tools(first)).status, 401);
  assert.equal((await exchange(processKey)).status, 401);
  await send(started.id, '#perm');
  await permission();
  assert.equal(bridge(), processKey, 'a warm ACP process keeps the exchange credential');
  const second = (await exchange(processKey)).body.token;
  assert.ok(second);
  assert.notEqual(first, second);
  assert.equal((await tools(first)).status, 401);
  assert.equal((await tools(second)).status, 200);
  await h.api('POST', '/api/sessions/' + started.id + '/stop');
  assert.equal((await tools(second)).status, 401);
});

test('a change in MCP policy retires a warm ACP process on the next turn', async () => {
  const started = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'first' })).body;
  const settings = () => JSON.parse(fs.readFileSync(started.settingsPath, 'utf8'));
  const key = () => settings().mcpServers.harness.env.HARNESS_TOKEN;
  await idle(started.id);
  const externalId = (await session(started.id)).externalSessionId;
  const previous = key();
  const original = (await h.api('GET', '/api/settings')).body.mcpDisabled;
  try {
    assert.equal((await h.api('PUT', '/api/settings', { mcpDisabled: [...original, 'new-policy-test'] })).status, 200);
    await send(started.id, '#slow');
    await waitFor(async () => key() !== previous);
    const active = await h.api('POST', '/api/agent/credential', {}, { 'x-harness-token': key(), 'x-harness-session': started.id });
    assert.equal(active.status, 200);
    assert.ok(settings().mcp.excluded.includes('new-policy-test'));
    assert.equal((await h.api('POST', '/api/agent/credential', {}, { 'x-harness-token': previous, 'x-harness-session': started.id })).status, 401);
    await idle(started.id);
    assert.equal((await session(started.id)).externalSessionId, externalId, 'the CLI session is loaded in the new process');
  } finally { await h.api('PUT', '/api/settings', { mcpDisabled: original }); }
});


test('startup folds a verified legacy successor into the original route without deleting either transcript', async () => {
  const a = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'Старая цель' })).body.id;
  const b = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'Старое продолжение' })).body.id;
  await idle(a);
  await idle(b);
  const aMessages = await messages(a);
  const bMessages = await messages(b);
  const provider = (await session(b)).externalSessionId;
  await h.srv.close();
  const file = path.join(dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.sessions.find((x) => x.id === a).continuedTo = b;
  db.sessions.find((x) => x.id === b).continuation = { sourceSessionId: a };
  fs.writeFileSync(file, JSON.stringify(db));
  h = await harness();
  const combined = await messages(a);
  assert.equal((await session(b)).continuityRootId, a);
  assert.equal((await session(a)).externalSessionId, provider);
  assert.deepEqual(await messages(b), combined);
  for (const original of [...aMessages, ...bMessages]) assert.equal(combined.find((m) => m.id === original.id)?.at, original.at);
  assert.ok(fs.existsSync(path.join(dataDir, 'transcripts', b + '.json')));
});

test('restart resumes only a pre-dispatch ACP attempt and auto recovery keeps the original route', async () => {
  const phase = async (prompt) => {
    const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt })).body;
    await idle(id);
    return id;
  };
  const preparing = await phase('До отправки');
  const dispatching = await phase('После отправки');
  const stopped = await phase('Остановленная сверка');
  const awaitingAdmission = await phase('Сверка ожидает допуска');
  await h.srv.close();
  const file = path.join(dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [id, stage] of [[preparing, 'preparing'], [dispatching, 'dispatching'], [stopped, 'preparing']]) {
    const chat = db.sessions.find((x) => x.id === id);
    chat.acpRecovery = { state: 'running', stage, attemptId: id + '-attempt', reason: 'unknown_delivery', at: Date.now(), turn: chat.turnCount };
    chat.status = id === stopped ? 'stopped' : 'running';
    chat.pid = null;
    if (id === stopped) chat.acpRecovery.cancelled = true;
    db.acpInFlight ??= {};
    db.acpInFlight[id] = { stage, turn: chat.turnCount + 1, items: [] };
  }
  const waiting = db.sessions.find(x => x.id === awaitingAdmission);
  waiting.acpRecovery = { state: 'running', stage: 'preparing', attemptId: 'awaiting-id', reason: 'unknown_delivery', at: Date.now(), turn: waiting.turnCount };
  fs.writeFileSync(file, JSON.stringify(db));
  h = await harness(true);
  await waitFor(async () => (await session(preparing)).lastRecovery?.attemptId === preparing + '-attempt', { what: 'undispatched attempt resumed' });
  await waitFor(async () => (await session(awaitingAdmission)).lastRecovery?.attemptId === 'awaiting-id', { what: 'attempt waiting for admission resumed' });
  assert.equal((await session(dispatching)).acpRecovery.state, 'exhausted');
  assert.equal((await session(dispatching)).externalSessionId, null);
  assert.equal((await session(dispatching)).turnCount, 1);
  assert.equal((await session(preparing)).turnCount, 2);
  const count = (await h.api('GET', '/api/state')).body.sessions.length;
  assert.equal((await session(stopped)).status, 'stopped');
  assert.equal((await session(stopped)).acpRecovery.cancelled, true);
  assert.equal((await session(stopped)).lastRecovery, undefined);
  const provider = (await session(preparing)).externalSessionId;
  await send(preparing, '#terminated');
  await waitFor(async () => {
    const chat = await session(preparing);
    return chat.lastRecovery?.verifiedAt && chat.externalSessionId && chat.externalSessionId !== provider && !chat.acpRecovery;
  }, { what: 'automatic recovery' });
  assert.equal((await h.api('GET', '/api/state')).body.sessions.length, count);
});


for (const stopReason of ['max_turn_requests', 'end_turn']) test('empty ACP recovery holds its queue after ' + stopReason, async () => {
  fs.writeFileSync(compressionGate, stopReason);
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpcompress', cwd, prompt: '#overflow-after-tool' })).body;
  await waitFor(async () => (await session(id)).acpRecovery?.state === 'required');
  await send(id, 'Queued after reconciliation');
  assert.equal((await h.api('POST', '/api/sessions/' + id + '/revive')).status, 200);
  const settled = await waitFor(async () => {
    const state = await session(id);
    return state.turnCount >= 2 && state.status !== 'running' && state;
  });
  assert.equal(settled.acpRecovery?.state, 'exhausted');
  assert.equal(settled.lastRecovery, undefined);
  assert.equal(settled.queue[0]?.text, 'Queued after reconciliation');
});

test('own history is paged without truncating requirements and rejects a foreign session selector', async () => {
  const initial = 'goal ' + 'x'.repeat(11000) + ' api_key=synthetic-secret';
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: initial })).body;
  await idle(id);
  const headers = { 'x-harness-session': id };
  const route = '/api/agent/read_chat_history';
  const first = await h.api('POST', route, { scope: 'requirements' }, headers);
  assert.equal(first.status, 200);
  assert.ok(first.body.next);
  const second = await h.api('POST', route, { scope: 'requirements', cursor: first.body.next }, headers);
  assert.equal(second.body.next, null);
  const text = [...first.body.entries, ...second.body.entries].map((e) => e.text).join('');
  assert.ok(text.includes('x'.repeat(11000)));
  assert.ok(!text.includes('synthetic-secret'));
  assert.equal((await h.api('POST', route, { session_id: 'any-other-chat' }, headers)).status, 400);
  assert.equal((await h.api('POST', route, { scope: 'all' })).status, 403);
});

test('Stop during an automatic recovery takes priority across restart without losing the chat', async () => {
  // This case also runs alone, without a previous test enabling automatic recovery.
  await h.srv.close();
  h = await harness(true);
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: '#slow Исходная задача' })).body;
  await idle(id);
  const old = await messages(id);
  await send(id, '#terminated');
  await waitFor(async () => (await session(id)).acpRecovery?.stage === 'dispatching', { what: 'auto recovery prompt in progress' });
  assert.equal((await h.api('POST', `/api/sessions/${id}/stop`)).status, 200);
  const cancelled = await waitFor(async () => {
    const current = await session(id);
    return current.acpRecovery?.state === 'exhausted' && current.acpRecovery.cancelled && current;
  }, { what: 'cancel settles' });
  await h.srv.close();
  h = await harness(true);
  assert.equal((await session(id)).acpRecovery.attemptId, cancelled.acpRecovery.attemptId);
  assert.equal((await session(id)).acpRecovery.state, 'exhausted');
  assert.equal((await session(id)).externalSessionId, null);
  const all = await messages(id);
  assert.ok(old.every((m) => all.some((n) => n.id === m.id && n.at === m.at)));
});

test('retrying a worker whose provider failed retains its existing ownership', async () => {
  await h.srv.close();
  h = await harness(false);
  const coordinator = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, role: 'coordinator' })).body;
  const headers = { 'x-harness-session': coordinator.id };
  const started = await h.api('POST', '/api/agent/worker_start', { spec: 'Продолжать эту работу', agent: 'acpworker', worktree: 'current' }, headers);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const worker = started.body;
  await idle(worker.id);
  await send(worker.id, '#terminated');
  await waitFor(async () => (await session(worker.id)).acpRecovery?.state === 'required', { what: 'worker needs recovery' });
  const result = await h.api('POST', '/api/agent/worker_retry', { session_id: worker.id }, headers);
  assert.equal(result.status, 200);
  assert.equal(result.body.id, worker.id);
  await waitFor(async () => (await session(worker.id)).lastRecovery?.verifiedAt, { what: 'worker recovered' });
  const children = (await h.api('GET', '/api/state')).body.sessions.filter((s) => s.parentId === coordinator.id);
  assert.deepEqual(children.map((s) => s.id), [worker.id]);
});

test('history strips quoted credentials and PKCS8 before paging', () => {
  const clean = redactHistory('{"password":"multiple words"}\n-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----');
  assert.match(clean, /скрыто/);
  assert.doesNotMatch(clean, /multiple words|private-material/);
});

test('an unverified legacy successor stays visible until verified recovery of its original chat', async () => {
  await h.srv.close();
  h = await harness(false);
  const a = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'Исходный чат' })).body.id;
  const b = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: 'Отдельная история до исправления' })).body.id;
  await idle(a);
  await idle(b);
  await send(b, '#terminated');
  await waitFor(async () => (await session(b)).acpRecovery?.state === 'required', { what: 'legacy successor is unverified' });
  await h.srv.close();
  const file = path.join(dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.sessions.find((x) => x.id === a).continuedTo = b;
  db.sessions.find((x) => x.id === b).continuation = { sourceSessionId: a };
  fs.writeFileSync(file, JSON.stringify(db));
  h = await harness(false);
  assert.equal((await session(a)).acpRecovery.state, 'required');
  assert.equal((await session(a)).continuityRootId, undefined);
  assert.equal((await session(b)).continuityRootId, undefined);
  assert.ok((await messages(b)).some((m) => m.text === 'Отдельная история до исправления'));
  assert.equal((await h.api('POST', `/api/sessions/${a}/revive`)).status, 200);
  await waitFor(async () => (await session(b)).continuityRootId === a, { what: 'successful root confirmation' });
  assert.ok((await messages(a)).some((m) => m.text === 'Отдельная история до исправления'));
  assert.deepEqual(await messages(b), await messages(a));
});

test('receipt follows an ACP 400, an immediate clarification and a durable cancellation', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd })).body;
  const path = '/api/sessions/' + id;
  const messagesRoute = path + '/messages';
  const delivery = (key) => path + '/delivery/' + key;
  const broken = { text: '#terminated-short', clientMessageId: 'steer-broken-prompt', deliveryMode: 'steer' };
  const intake = await h.api('POST', messagesRoute, broken);
  assert.equal(intake.status, 200);
  await waitFor(async () => (await session(id)).acpRecovery?.state === 'required');
  assert.equal((await h.api('GET', delivery(broken.clientMessageId))).body.receipt.state, 'unknown_delivery');
  const stale = { text: 'Не отправляй эту правку', clientMessageId: 'steer-cancelled-input', deliveryMode: 'steer' };
  await h.api('POST', messagesRoute, stale);
  assert.equal((await h.api('POST', path + '/queue/send', {})).status, 409);
  assert.equal((await h.api('DELETE', delivery(stale.clientMessageId))).body.receipt.state, 'cancelled');
  assert.equal((await h.api('POST', messagesRoute, stale)).body.receipt.state, 'cancelled');

  const next = { text: 'Уточнение сразу после ошибки', clientMessageId: 'steer-immediate-new', deliveryMode: 'steer' };
  const [a, b] = await Promise.all([h.api('POST', messagesRoute, next), h.api('POST', messagesRoute, next)]);
  assert.equal(a.body.receipt.id, b.body.receipt.id);
  assert.equal(a.body.receipt.state, 'queued');
  assert.equal((await h.api('GET', delivery(next.clientMessageId))).body.wait, 'recovery');
  assert.deepEqual((await session(id)).queue.map((item) => item.clientMessageId), [next.clientMessageId]);
  assert.equal((await h.api('POST', path + '/revive', {})).status, 200);
  await waitFor(async () => (await h.api('GET', delivery(next.clientMessageId))).body.receipt?.state === 'completed');
  assert.equal((await messages(id)).filter((m) => m.clientMessageId === next.clientMessageId).length, 1);
  assert.equal((await messages(id)).filter((m) => m.clientMessageId === stale.clientMessageId).length, 0);
});

test('cancelling an outbox ID before admission prevents a late request from sending it', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd })).body;
  const key = 'steer-before-admission';
  const path = '/api/sessions/' + id;
  assert.equal((await h.api('DELETE', path + '/delivery/' + key)).body.receipt.state, 'cancelled');
  const sent = await h.api('POST', path + '/messages', { text: 'Не должно уйти', clientMessageId: key });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.receipt.state, 'cancelled');
  assert.deepEqual((await messages(id)).filter((m) => m.clientMessageId === key), []);
});

test('cancel during the ACP start slot cancels only that message and new input runs once', async () => {
  const started = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpslot', cwd, prompt: 'Занимаю слот' })).body;
  await waitFor(async () => (await session(started.id)).phase === 'starting');
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpslot', cwd })).body;
  const path = '/api/sessions/' + id;
  const cancelled = { text: 'Убрать до запуска', clientMessageId: 'steer-slot-cancelled', deliveryMode: 'steer' };
  const sent = await h.api('POST', path + '/messages', cancelled);
  assert.equal(sent.status, 200);
  await waitFor(async () => (await session(id)).startWait > 0);
  assert.deepEqual((await session(id)).cancellableDeliveryIds, [cancelled.clientMessageId]);
  assert.equal((await h.api('DELETE', path + '/delivery/' + cancelled.clientMessageId)).body.receipt.state, 'cancelled');
  const next = { text: 'Новый ввод в слоте', clientMessageId: 'steer-slot-replacement', deliveryMode: 'steer' };
  assert.equal((await h.api('POST', path + '/messages', next)).status, 200);
  await waitFor(async () => (await h.api('GET', path + '/delivery/' + next.clientMessageId)).body.receipt?.state === 'completed',
    { timeout: 10000, what: 'the new prompt after slot cancellation' });
  assert.equal((await h.api('GET', path + '/delivery/' + cancelled.clientMessageId)).body.receipt.state, 'cancelled');
  assert.equal((await messages(id)).filter((m) => m.clientMessageId === next.clientMessageId).length, 1);
  assert.ok(!(await messages(id)).some(m => m.kind === 'error' && /завершился без результата/.test(m.text)));
  assert.equal((await session(id)).cancellableDeliveryIds, undefined);
  assert.ok(!(await said(id)).some((text) => text.includes(cancelled.text)));
});

test('restart preserves Stop and the cancellation tombstone for ACP messages not submitted', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd })).body;
  const route = '/api/sessions/' + id;
  await h.srv.close();
  const file = path.join(dataDir, 'db.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ready = { id: 'q_ready', from: 'user', text: 'Сохранено до передачи', clientMessageId: 'steer-restart-ready', deliveryMode: 'steer', at: Date.now() };
  const cancelled = { ...ready, id: 'q_cancelled', text: 'Не отправлять после рестарта', clientMessageId: 'steer-restart-cancelled' };
  const chat = db.sessions.find((session) => session.id === id);
  chat.status = 'running';
  chat.stopping = true;
  (db.acpInFlight ||= {})[id] = { turn: 1, stage: 'preparing', items: [ready, cancelled] };
  (db.deliveryBySession ||= {})[id] = Object.fromEntries([ready, cancelled].map((item) => {
    const key = 'm:' + item.clientMessageId;
    return [key, { key, hash: null, id: item.id, clientMessageId: item.clientMessageId, at: item.at, state: item === ready ? 'dispatching' : 'cancelled' }];
  }));
  fs.writeFileSync(file, JSON.stringify(db));
  h = await harness(true);
  const paused = await session(id);
  assert.equal(paused.acpRecovery, undefined);
  assert.equal(paused.status, 'stopped');
  assert.deepEqual(paused.queue.map((item) => item.clientMessageId), [ready.clientMessageId]);
  assert.equal((await h.api('GET', route + '/delivery/' + ready.clientMessageId)).body.receipt.state, 'queued');
  assert.equal((await h.api('GET', route + '/delivery/' + cancelled.clientMessageId)).body.receipt.state, 'cancelled');
  assert.equal((await h.api('POST', route + '/queue/send', {})).status, 200);
  await waitFor(async () => (await h.api('GET', route + '/delivery/' + ready.clientMessageId)).body.receipt?.state === 'completed');
  assert.equal((await messages(id)).filter((m) => m.clientMessageId === ready.clientMessageId).length, 1);
  assert.equal((await messages(id)).filter((m) => m.clientMessageId === cancelled.clientMessageId).length, 0);
});

test('a disconnect after submitting a receipt-backed ACP prompt does not replay it', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd })).body;
  const route = '/api/sessions/' + id;
  const work = { text: '#die', clientMessageId: 'steer-provider-disconnect', deliveryMode: 'steer' };
  const accepted = await h.api('POST', route + '/messages', work);
  assert.equal(accepted.status, 200);
  const state = await waitFor(async () => {
    const current = await session(id);
    return current.acpRecovery?.reason === 'unknown_delivery' && current;
  });
  assert.equal(state.queue.length, 0);
  assert.equal((await h.api('POST', route + '/messages', work)).body.receipt.state, 'unknown_delivery');
  assert.equal((await messages(id)).filter((m) => m.clientMessageId === work.clientMessageId).length, 1);
});

test('a disconnect without a client message ID still holds the next ACP prompt for reconciliation', async () => {
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpmock', cwd, prompt: '#die' })).body;
  await waitFor(async () => (await session(id)).status === 'error', { what: 'the provider exits after sending partial output' });
  const first = (await messages(id)).find((message) => message.kind === 'user' && message.text === '#die');
  assert.ok(first);
  assert.equal(first.clientMessageId, undefined);
  assert.equal((await session(id)).acpRecovery?.reason, 'unknown_delivery');
  assert.equal((await send(id, 'after the disconnect')).status, 200);
  const state = await session(id);
  assert.equal(state.acpRecovery.reason, 'unknown_delivery');
  assert.deepEqual(state.queue.map(({ text }) => text), ['after the disconnect']);
  assert.equal(records().filter((row) => row.env.HARNESS_SESSION_ID === id).length, 1);
});

const compressionPrompts = () => fs.existsSync(compressionLog)
  ? fs.readFileSync(compressionLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const resetCompressionPeer = () => {
  fs.rmSync(compressionLog, { force: true });
  fs.rmSync(compressionGate, { force: true });
};

test('ACP compression holds steer and queue receipts, then dispatches in priority order after end_turn', async () => {
  resetCompressionPeer();
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpcompress', cwd })).body;
  const route = `/api/sessions/${id}/messages`;
  await h.api('POST', route, { text: '/compress', clientMessageId: 'explicit-compression-request' });
  await waitFor(() => compressionPrompts().includes('/compress'), { what: 'compression submitted' });
  const queued = { text: 'Обычная очередь', deliveryMode: 'queue', clientMessageId: 'compaction-queue-input' };
  const steer = { text: 'Важное уточнение', deliveryMode: 'steer', cut: true, clientMessageId: 'compaction-steer-input' };
  const secondSteer = { ...steer, text: 'Следующее уточнение', clientMessageId: 'compaction-steer-second' };
  const secondQueued = { ...queued, text: 'Второе в очереди', clientMessageId: 'compaction-queue-second' };
  for (const body of [queued, steer, secondQueued, secondSteer]) {
    const first = await h.api('POST', route, body);
    assert.equal(first.status, 200);
    assert.equal(first.body.receipt.state, 'queued');
    assert.deepEqual((await h.api('POST', route, body)).body.receipt, first.body.receipt);
  }
  assert.equal((await session(id)).compression.state, 'running');
  assert.equal((await h.api('POST', `/api/sessions/${id}/restart`, { keepContext: true })).status, 409);
  assert.deepEqual(compressionPrompts(), ['/compress']);
  const order = [steer, secondSteer, queued, secondQueued];
  assert.deepEqual((await session(id)).queue.map(q => q.clientMessageId), order.map(item => item.clientMessageId));
  fs.writeFileSync(compressionGate, 'end_turn');
  await waitFor(async () => { const s = await session(id); return s.turnCount >= 4 && !s.queue.length && s.status === 'idle'; }, { what: 'queue drained' });
  assert.deepEqual(compressionPrompts().slice(0, 3), ['/compress', steer.text, secondSteer.text]);
  assert.deepEqual((await messages(id)).filter(m => m.kind === 'user' && m.text !== '/compress').map(m => m.text), order.map(item => item.text));
  for (const item of order) assert.equal((await h.api('POST', route, item)).body.receipt.state, 'completed');
});

test('restart during submitted ACP compression preserves receipts without replay or automatic drain', async () => {
  resetCompressionPeer();
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpcompress', cwd })).body;
  const route = `/api/sessions/${id}/messages`;
  const manual = { text: '/compress', clientMessageId: 'compaction-restart-request' };
  await h.api('POST', route, manual);
  await waitFor(() => compressionPrompts().includes('/compress'), { what: 'compression dispatched before restart' });
  const message = { text: 'После сверки', deliveryMode: 'steer', clientMessageId: 'compaction-restart-input' };
  const receipt = (await h.api('POST', route, message)).body.receipt;
  await h.srv.close();
  h = await harness(true);
  const restored = await session(id);
  assert.equal(restored.compression.state, 'failed');
  assert.equal(restored.queue[0].clientMessageId, message.clientMessageId);
  assert.deepEqual((await h.api('GET', `/api/sessions/${id}/delivery/${message.clientMessageId}`)).body.receipt, receipt);
  assert.deepEqual((await h.api('POST', route, message)).body.receipt, receipt);
  assert.equal((await h.api('POST', route, manual)).body.receipt.state, 'unknown_delivery');
  assert.deepEqual(compressionPrompts(), ['/compress']);
});

test('automatic ACP compression from the threshold or overflow drains later input only after end_turn', async () => {
  for (const trigger of ['threshold', 'overflow']) {
    resetCompressionPeer();
    const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpcompress', cwd })).body;
    const route = `/api/sessions/${id}/messages`;
    if (trigger === 'threshold') {
      await h.api('POST', route, { text: '#context-fill' });
      await waitFor(async () => { const s = await session(id); return s.turnCount === 1 && s.status === 'idle'; }, { what: 'high usage reported' });
      assert.equal((await session(id)).context.tokens, 120000);
      assert.equal((await h.api('GET', `/api/sessions/${id}/context?refresh=1`)).status, 200);
      const measured = await session(id);
      assert.equal(measured.contextWindow.source, 'context-command');
      assert.equal(measured.contextMatchesWindow, true);
      await h.api('POST', route, { text: 'Работа до порога', clientMessageId: 'auto-compression-before' });
    } else await h.api('POST', route, { text: '#overflow-compress', clientMessageId: 'overflow-compression-source' });
    await waitFor(() => compressionPrompts().includes('/compress'), { what: `automatic compression after ${trigger}` });
    const text = `Уточнение ${trigger}`;
    const receipt = (await h.api('POST', route, { text, deliveryMode: 'steer', clientMessageId: 'auto-compression-steer' })).body.receipt;
    assert.equal(receipt.state, 'queued');
    assert.equal(compressionPrompts().at(-1), '/compress');
    fs.writeFileSync(compressionGate, 'end_turn');
    await waitFor(async () => { const s = await session(id); return s.status === 'idle' && !s.queue.length; }, { what: `automatic compression drained after ${trigger}` });
    const prompts = compressionPrompts();
    assert.equal(prompts.filter((prompt) => prompt === '/compress').length, 1);
    assert.equal(prompts[prompts.indexOf('/compress') + 1], text);
    const readReceipt = async (clientMessageId) => (await h.api('GET', `/api/sessions/${id}/delivery/${clientMessageId}`)).body.receipt;
    assert.equal((await readReceipt('auto-compression-steer')).state, 'completed');
    assert.equal((await readReceipt(trigger === 'threshold' ? 'auto-compression-before' : 'overflow-compression-source')).state, 'completed');
    if (trigger === 'overflow') {
      assert.equal(prompts.filter((prompt) => prompt.endsWith('#overflow-compress')).length, 1);
      assert.ok(!(await session(id)).acpRecovery);
    }
  }
});

test('a context error after ACP tool activity keeps the old receipt unknown and requires recovery', async () => {
  resetCompressionPeer();
  const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpcompress', cwd })).body;
  const route = `/api/sessions/${id}`;
  const command = { text: '#overflow-after-tool', clientMessageId: 'overflow-unknown-tool' };
  await h.api('POST', route + '/messages', command);
  const blocked = await waitFor(async () => (await session(id)).acpRecovery, { what: 'recovery after a potentially mutating tool' });
  assert.equal(blocked.reason, 'unknown_delivery');
  assert.equal((await h.api('POST', route + '/messages', command)).body.receipt.state, 'unknown_delivery');
  assert.equal(compressionPrompts().length, 1);
});

test('a non-end_turn compression result and Stop leave queued inputs paused', async () => {
  for (const outcome of ['max_turn_requests', 'stop']) {
    resetCompressionPeer();
    const { id } = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'acpcompress', cwd })).body;
    const route = `/api/sessions/${id}/messages`;
    await h.api('POST', route, { text: '/compress' });
    await waitFor(() => compressionPrompts().includes('/compress'), { what: 'compression prompt' });
    const text = `Сохранено после ${outcome}`;
    await h.api('POST', route, { text, deliveryMode: 'steer', clientMessageId: 'paused-compression-input' });
    if (outcome === 'stop') await h.api('POST', `/api/sessions/${id}/stop`);
    else fs.writeFileSync(compressionGate, outcome);
    const expected = outcome === 'stop' ? 'stopped' : 'failed';
    const paused = await waitFor(async () => { const s = await session(id); return s.compression?.state === expected && !s.stopping && s.status !== 'running' && s; }, { what: `compression ${expected}` });
    assert.equal(paused.queue[0].clientMessageId, 'paused-compression-input');
    assert.equal((await h.api('POST', route, { text, deliveryMode: 'steer', clientMessageId: 'paused-compression-input' })).body.receipt.state, 'queued');
    assert.equal(compressionPrompts().includes(text), false);
    assert.equal(compressionPrompts().filter((prompt) => prompt === '/compress').length, 1);
    if (expected === 'failed') assert.ok((await messages(id)).some((m) => m.kind === 'error' && m.text.includes('Очередь сохранена')));
  }
});
