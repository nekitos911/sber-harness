import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { acpEvents, createAcp } from '../server/acp.js';
import { loadConfig } from '../server/config.js';
import { launchers } from '../server/launchers.js';
import { createModelCatalog } from '../server/models.js';
import { createStore } from '../server/store.js';
import { addTokenUsage, turnTokenUsage } from '../server/token-usage.js';

const sessionsUrl = new URL('../server/sessions.js', import.meta.url).href;
const hook = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url !== sessionsUrl) return result;
    return { ...result, source: String(result.source)
      .replace('  return api;', '  return { ...api, applyEvent, runtime, finishTurn };') };
  },
});
const { createSessions } = await import(sessionsUrl);
hook.deregister();
const fixture = file => fs.readFileSync(new URL(file, import.meta.url), 'utf8')
  .trim().split(/\r?\n/).map(line => JSON.parse(line));

function transcript(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-token-audit-'));
  const s = { id: 'chat', agent: 'synthetic', kind: 'chat', queue: [], status: 'running', turnCount: 1,
    cliModel: 'Sample', tokensIn: 0, tokensOut: 0 };
  const rows = new Map();
  const store = { dataDir, db: { sessions: [s], workspaces: [], tasks: [], agentMeta: {} }, save() {}, flush() {}, flushTurn() {},
    messages: () => [...rows.values()], putMessage: (_, message) => rows.set(message.id, message),
    messageIndex: (_, id) => [...rows.keys()].indexOf(id) };
  const config = { agents: { synthetic: { launcher: 'mock', models: [{ id: 'Sample', context: '128000' }] } } };
  const catalog = createModelCatalog({ config, store });
  const api = createSessions({ store, config, bus: { send() {} }, catalog });
  t.after(async () => { await api.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const r = api.runtime(s.id);
  Object.assign(r, { turn: 1, running: true, cur: { tools: new Map(), subTools: new Map() } });
  return { s, r, api, catalog, store, profile: catalog.windowProfile(s.agent), push: event => api.applyEvent(s, event), finish: () => api.finishTurn(s,
    { turn: 1, sawResult: false, code: 1, eventCount: 5, stderrTail: '' }) };
}

test('one early checkpoint per measured high turn, with no mid-command compression or repeated hints', t => {
  const { s, r, api, catalog, store, profile, push } = transcript(t);
  const saved = [];
  store.flushTurn = id => saved.push(id);
  const usage = contextTokens => push({ type: 'usage', contextTokens, input: 20, output: 1 });
  usage(110000); // configured size alone isn't a measurement
  assert.deepEqual(saved, []);
  assert.ok(catalog.rememberWindow(s.agent, 'Sample', { limit: 128000, precision: 'exact' }, profile));
  usage(95999);
  assert.deepEqual(saved, []);
  usage(96000);
  usage(117000);
  assert.deepEqual(saved, [s.id]);
  assert.match(api.currentPlanAdvice(s), /контекст/iu);
  assert.equal(api.currentPlanAdvice(s), undefined);
  assert.equal(r.running, true);
  assert.deepEqual(s.queue, []);
  assert.equal(s.compression, undefined);
});

for (const complete of [true, false]) test('recorded headless steps survive ' + (complete ? 'matching result' : 'synthetic cutoff'), t => {
  const { s, push, finish } = transcript(t);
  for (const row of fixture('./fixtures/gigacode.stream-tool.ndjson')) {
    if (row.type === 'result' && !complete) break;
    for (const event of launchers.gigacode.parse(row)) push(event);
  }
  if (!complete) finish();
  assert.deepEqual([s.tokensIn, s.tokensOut, s.tokensCacheInput, s.tokensCacheRead], [108400, 49, 108400, 35328]);
  assert.equal(!!s.tokenUsagePartial, !complete);
  assert.equal(s.context.tokens, 54300);
});

test('GigaCode headless keeps the final cache even when the last step has a different input', t => {
  const { s, push } = transcript(t);
  for (const row of fixture('./fixtures/gigacode.stream.ndjson')) {
    for (const event of launchers.gigacode.parse(row)) push(event);
  }
  assert.deepEqual([s.tokensIn, s.tokensOut, s.tokensCacheInput, s.tokensCacheRead], [124394, 133, 124394, 512]);
  assert.equal(s.context.tokens, 54989);
  assert.deepEqual(s.context.lastTurn, { input: 54989, output: 2, cacheRead: 0 });
});

test('ACP 26.11.141 uses the last main prompt for context while charging each step once', () => {
  // Реальные поля usage из двух сеансов. Оболочка, граница шагов и вложенный вызов синтетические.
  const { context, background } = JSON.parse(fs.readFileSync(new URL('./fixtures/gigacode.acp-usage-26.11.141.live.json', import.meta.url), 'utf8'));
  const chunk = (usage, extra = {}, sessionUpdate = 'agent_message_chunk') =>
    acpEvents({ sessionUpdate, content: { type: 'text', text: '' }, _meta: { usage, ...extra } });
  assert.deepEqual(chunk(context)[0], { type: 'usage', contextTokens: 17111, input: 17111, output: 135, cacheRead: 64 });
  assert.equal(chunk({ ...context, cacheReadTokens: 64 })[0].cacheRead, 64);
  assert.equal(chunk({ ...context, cacheReadTokens: 16 })[0].cacheRead, undefined);
  assert.equal(chunk({ inputTokens: 0, outputTokens: 0 }).some(event => event.type === 'usage'), false);
  const meter = turnTokenUsage();
  for (const [index, { event, fields }] of background.entries()) {
    if (index) meter.observe({ type: 'tool_result' });
    const [sample] = chunk(fields, {}, event);
    assert.equal(sample.contextTokens, fields.inputTokens);
    assert.equal(sample.cacheRead, fields.cachedReadTokens);
    meter.observe(sample);
    meter.observe(sample);
  }
  const child = chunk(context, { parentToolCallId: 'child' });
  assert.ok(child.every(event => event.type !== 'usage'));
  assert.equal(child.at(-1).type, 'text');
  const total = meter.total();
  assert.deepEqual([total.tokensIn, total.tokensOut], [41578, 265]);
  assert.deepEqual(total.tokenSteps.map(step => step.cacheRead), [0, 64]);
  for (const inputTokens of [-1, 0.1, '12', Number.MAX_SAFE_INTEGER + 1, null]) {
    assert.equal(chunk({ ...context, inputTokens }).some(event => event.type === 'usage'), false);
  }
  for (const outputTokens of [-1, 0.1, '12', Number.MAX_SAFE_INTEGER + 1]) {
    const [sample] = chunk({ ...context, outputTokens });
    assert.equal(sample.contextTokens, 17111);
    assert.equal(sample.output, 0);
  }
});

test('recorded ACP steps fill cache coverage only for a matching synthetic final total', () => {
  const meter = turnTokenUsage();
  const events = fixture('./fixtures/gigacode.acp-toolcall.ndjson').flatMap(row => acpEvents(row.params?.update));
  assert.deepEqual(events.findLast(event => event.type === 'usage'),
    { type: 'usage', contextTokens: 42846, input: 42846, output: 121, cacheRead: 41472 });
  for (const event of events) meter.observe(event);
  for (const [inputTokens, outputTokens, cacheRead, expected] of [
    [126194, 276, undefined, 82944], [126195, 276, undefined, undefined],
    [126194, 277, undefined, undefined], [126194, 276, 0, 0],
  ]) {
    const actual = { tokensIn: 0, tokensOut: 0 };
    addTokenUsage(actual, meter.total({ inputTokens, outputTokens, cacheRead }));
    assert.deepEqual([actual.tokensIn, actual.tokensOut, actual.tokensCacheRead], [inputTokens, outputTokens, expected]);
  }
  assert.equal(meter.total({ inputTokens: 126194, outputTokens: 276 }, true).partialUsage, true);
  meter.nextPrompt({ inputTokens: 126194, outputTokens: 276 });
  meter.observe({ type: 'usage', input: 20, output: 1, cacheRead: 5 });
  const continued = { tokensIn: 0, tokensOut: 0 };
  addTokenUsage(continued, meter.total({ inputTokens: 20, outputTokens: 1 }));
  assert.deepEqual([continued.tokensIn, continued.tokensOut, continued.tokensCacheRead], [126214, 277, 82949]);
});

test('a local ACP /context -d answer keeps the exact input and does not create missing usage or inflate activity', t => {
  const { s, r, profile, push } = transcript(t);
  const report = fs.readFileSync(new URL('./fixtures/gigacode-context-acp-26.11.141.live.txt', import.meta.url), 'utf8');
  const sample = { model: 'GigaCode', turn: 1, profile, stepMeasured: true, tokens: 17111, lastTurn: { input: 17111, output: 135, cacheRead: 64 } };
  Object.assign(s, { transport: 'acp', launcherId: 'gigacode', cliModel: 'GigaCode', context: sample, turnCount: 2, tokensIn: 17111, tokensOut: 135 });
  r.turn = 2;
  r.lastItems = [{ from: 'user', text: '/context -d' }];
  r.cur.acpUsage = true;
  r.cur.assistant = { turn: 2, text: report };
  r.cur.promptChars = 11;
  push({ type: 'usage', contextTokens: null });
  push({ type: 'result', deliveryCompleted: true, ...turnTokenUsage().total() });
  assert.deepEqual(s.context, sample);
  assert.deepEqual([s.tokensIn, s.tokensOut], [17111, 135]);
  assert.equal(s.tokenUsagePartial, undefined);
  assert.equal(s.tokenActivity, undefined);
  assert.equal(s.tokenDays, undefined);
});

for (const kind of ['not-command', 'stale', 'failure', 'billed']) test('ACP measurement respects other receipts: ' + kind, t => {
  const { s, r, profile, push } = transcript(t);
  Object.assign(s, { transport: 'acp', launcherId: 'gigacode', cliModel: 'GigaCode', turnCount: 2,
    context: { model: 'GigaCode', turn: 1, profile, stepMeasured: true, tokens: kind === 'stale' ? 10000 : 17111 } });
  r.turn = 2;
  r.lastItems = [{ from: 'user', text: kind === 'not-command' ? 'Проверь данные' : '/context' }];
  r.cur.acpUsage = true;
  r.cur.assistant = { turn: 2, text: fs.readFileSync(new URL('./fixtures/gigacode-context-acp-26.11.141.live.txt', import.meta.url), 'utf8') };
  push({ type: 'usage', contextTokens: null });
  const final = kind === 'billed' ? { inputTokens: 2, outputTokens: 1 } : undefined;
  push({ type: 'result', deliveryCompleted: kind !== 'failure', ...turnTokenUsage().total(final) });
  assert.equal(s.context, undefined);
  assert.equal(s.tokensIn, kind === 'billed' ? 2 : 0);
  assert.equal(!!s.tokenUsagePartial, ['not-command', 'failure'].includes(kind));
});

test('synthetic ACP transport separates context, spend and repeated inspect_context sections', async t => {
  const { s, r, profile, push } = transcript(t);
  s.transport = 'acp';
  r.cur.acpUsage = true;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-token-peer-'));
  const pool = createAcp();
  t.after(async () => {
    pool.close();
    await pool.waitForRetired('synthetic');
    await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const peer = path.join(cwd, 'peer.mjs');
  const log = path.join(cwd, 'prompts.ndjson');
  const gate = path.join(cwd, 'release');
  fs.writeFileSync(peer, `
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
let refusedOverflow = false;
let compressions = 0;
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  const emit = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
  const reply = result => emit({ id, result });
  if (method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === 'session/new') return reply({ sessionId: 'native', models: { currentModelId: 'Sample' } });
  if (method !== 'session/prompt') return reply({});
  const update = update => emit({ method: 'session/update', params: { sessionId: params.sessionId, update } });
  const step = inputTokens => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'sample' },
    _meta: { usage: { inputTokens, outputTokens: 1 } } });
  const tool = (id, name, value) => {
    update({ sessionUpdate: 'tool_call', toolCallId: String(id), status: 'in_progress',
      _meta: { provenance: 'mcp', serverId: 'harness', toolName: name } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: String(id), status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(value) } }] });
  };
  const prompt = params.prompt[0].text;
  if (process.env.SYNTHETIC_PROMPT_LOG) fs.appendFileSync(process.env.SYNTHETIC_PROMPT_LOG, JSON.stringify(prompt) + '\\n');
  if (prompt === 'steps') {
    step(60000);
    tool(0, 'inspect_context', { plan: { id: 'small' } });
    step(60000);
  }
  if (prompt === 'high') step(120001);
  if (prompt === 'overflow' && !refusedOverflow) {
    refusedOverflow = true;
    return emit({ id, error: { code: -32603, message: 'maximum context length is 128000' } });
  }
  if (prompt === '/compress') {
    if (++compressions === 3 && process.env.SYNTHETIC_COMPRESS_GATE) {
      for (let i = 0; i < 250 && !fs.existsSync(process.env.SYNTHETIC_COMPRESS_GATE); i++) await delay(20);
    }
    step(1000);
    return reply({ stopReason: 'end_turn' });
  }
  if (prompt === 'disconnect') { step(1200); return process.exit(1); }
  if (prompt === 'inspection') {
    [1, 2, 2].forEach((observedAt, id) => tool(id, 'inspect_context', {
      plan: { steps: 'x'.repeat(8000), revision: 1 },
      facilities: { factId: 'fresh', data: 'y'.repeat(3000) },
      workRun: { revision: observedAt },
      team: { observedAt },
    }));
    tool(4, 'other_tool', { plan: { steps: 'x'.repeat(8000), revision: 1 }, team: { observedAt: 4 } });
  }
  reply({ stopReason: 'end_turn', usage: { inputTokens: 120000, outputTokens: 2 } });
});
`);
  const events = [];
  const run = prompt => pool.turn({ sid: 'synthetic', agent: 'synthetic', prompt, cwd, roots: [cwd],
    launcher: { id: 'mock', acpArgs: () => [] }, ctx: { harnessMcp: { command: process.execPath, args: ['--version'] } },
    command: { file: process.execPath, args: [peer] }, env: process.env, logFile: path.join(cwd, 'acp.log'),
    onEvent(event) { events.push(event); if (event.type === 'usage') push(event); } }).done;
  await t.test('aggregate-only receipt invalidates the previous window sample', async () => {
    await run('steps');
    assert.equal(s.context.tokens, 60000);
    assert.equal(s.context.profile, profile);
    await run('high');
    assert.equal(s.context.tokens, 120001);
    assert.equal(s.context.stepMeasured, true);
    await run('total-only');
    assert.equal(s.context, undefined);
    assert.deepEqual(events.filter(e => e.type === 'result').map(e => [e.tokensIn, e.tokensOut]),
      [[120000, 2], [120000, 2], [120000, 2]]);
  });
  await t.test('stable sections count alongside exact duplicates without changing output', async () => {
    events.length = 0;
    const inspected = await run('inspection');
    const outputs = events.filter(e => e.type === 'tool_result').map(e => e.output);
    const [first, second, third] = outputs.map(output => JSON.parse(output));
    assert.deepEqual([first.team.observedAt, second.team.observedAt, third.team.observedAt], [1, 2, 2]);
    assert.equal(first.facilities.factId, 'fresh');
    assert.equal(inspected.payload.toolBytes, outputs.reduce((total, output) => total + Buffer.byteLength(output), 0));
    assert.equal(inspected.payload.repeatedToolBytes, Buffer.byteLength(outputs[2]));
    assert.deepEqual(inspected.payload.repeatedInspectContextBytes, {
      plan: 2 * Buffer.byteLength(JSON.stringify(first.plan)),
      facilities: 2 * Buffer.byteLength(JSON.stringify(first.facilities)),
      workRun: Buffer.byteLength(JSON.stringify(second.workRun)),
    });
  });
  await t.test('a dropped transport reports known usage without a result', async () => {
    events.length = 0;
    const dropped = await run('disconnect');
    assert.equal(dropped.sawResult, false);
    assert.equal(events.some(e => e.type === 'result'), false);
    const partial = events.find(e => e.type === 'token_usage');
    assert.deepEqual([partial.tokensIn, partial.tokensOut, partial.partialUsage], [1200, 1, true]);
  });
  await t.test('only a measured high step dispatches proactive compression', async () => {
    const dataDir = path.join(cwd, 'data');
    const configFile = path.join(cwd, 'config.json');
    fs.writeFileSync(configFile, '{}');
    const config = loadConfig({ root: cwd, configFile, dataDir, overrides: { defaultAgent: 'mock',
      mcpServersFrom: null, history: { adopt: false }, agents: { mock: {
        launcher: 'mock', transport: 'acp', command: [process.execPath, peer], compressCommand: '/compress',
        modelsDiscovery: null, userHooks: false, models: [{ id: 'Sample' }],
        env: { SYNTHETIC_PROMPT_LOG: log, SYNTHETIC_COMPRESS_GATE: gate },
      } } } });
    const store = createStore(dataDir);
    const catalog = createModelCatalog({ config, store });
    assert.equal(catalog.rememberWindow('mock', 'Sample', { limit: 128000, precision: 'exact' },
      catalog.windowProfile('mock')), true);
    const sessions = createSessions({ store, config, catalog, bus: { send() {} }, getUrl: () => '', issueAgentToken: () => '' });
    try {
      const chat = await sessions.create({ cwd });
      const prompts = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const until = async (predicate, label) => {
        for (let i = 0; i < 250; i++) {
          if (predicate()) return;
          await delay(20);
        }
        assert.fail(`Unsettled ${label}: ${chat.status}`);
      };
      const completed = id => sessions.readDelivery(chat.id, id).receipt?.state === 'completed' && chat.status === 'idle';
      const send = async (label, text = label) => {
        const clientMessageId = 'synthetic-' + label;
        sessions.deliver(chat.id, { text, clientMessageId });
        await until(() => completed(clientMessageId), label);
      };
      await send('total-only');
      assert.equal(chat.context, undefined);
      await send('next-after-total', 'steps');
      assert.equal(chat.context.tokens, 60000);
      await send('high');
      assert.equal(chat.context.tokens, 120001);
      await send('next-after-high');
      assert.deepEqual(prompts(), ['total-only', 'steps', 'high', '/compress', 'next-after-high']);
      await send('manual-compression', '/compress');
      assert.equal(prompts().at(-1), '/compress');
      sessions.deliver(chat.id, { text: 'overflow', clientMessageId: 'synthetic-overflow' });
      await until(() => prompts().filter(text => text === '/compress').length === 3, 'overflow compression');
      const followup = { text: 'queued steer', deliveryMode: 'steer', clientMessageId: 'synthetic-steer' };
      assert.equal(sessions.deliver(chat.id, followup).receipt.state, 'queued');
      assert.equal(prompts().at(-1), '/compress');
      fs.writeFileSync(gate, '');
      await until(() => completed(followup.clientMessageId), 'queued steer');
      assert.equal(prompts().filter(text => text.includes(followup.text)).length, 1);
      const before = [chat.tokensIn, chat.tokensOut];
      sessions.deliver(chat.id, { text: 'disconnect', clientMessageId: 'synthetic-disconnect' });
      await until(() => sessions.readDelivery(chat.id, 'synthetic-disconnect').receipt?.state === 'unknown_delivery', 'disconnect');
      assert.equal(chat.tokenUsagePartial, true);
      assert.deepEqual([chat.tokensIn, chat.tokensOut], [before[0] + 1200, before[1] + 1]);
      assert.equal(sessions.readDelivery(chat.id, 'synthetic-disconnect').receipt.state, 'unknown_delivery');
    } finally {
      await sessions.close();
      store.close();
    }
  });
});
