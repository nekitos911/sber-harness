import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { createAcp } from '../server/acp.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const peer = fileURLToPath(new URL('./fixtures/acp-prompt-idle-peer.mjs', import.meta.url));
const promptLimit = 950;

function shortenDeadlines(t, prompted) {
  const original = globalThis.setTimeout;
  let promptAllocations = 0;
  // Shrink the production RPC deadline without changing the provider's timers.
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!prompted()) return original(callback, ms, ...args);
    if (ms === 3600000) promptAllocations++;
    const adjusted = ms <= 3600000 && ms > 3590000 ? Math.max(0, promptLimit - (3600000 - ms))
      : ms === 120000 ? promptLimit : ms === 5000 ? 1800 : ms;
    return original(callback, adjusted, ...args);
  });
  return () => promptAllocations;
}

function fixture(t) {
  const cwd = tmpDir();
  let prompting = false;
  const promptAllocations = shortenDeadlines(t, () => prompting);
  const idle = [];
  const acp = createAcp({ onIdleEvents: (_id, events) => idle.push(...events) });
  t.after(async () => { acp.close(); await acp.waitForRetired('owner'); rmrf(cwd); });
  const run = (prompt, acpRecovery = false) => {
    const events = [];
    prompting = false;
    const beforePrompt = promptAllocations();
    const turn = acp.turn({ sid: 'owner', agent: 'fixture', prompt, cwd, roots: [cwd], env: process.env,
      command: { file: process.execPath, args: [peer] }, launcher: { id: 'fixture', acpArgs: () => [],
        defaults: { compressCommand: '/compress', contextCommand: '/context' } },
      ctx: { acpRecovery, harnessMcp: { command: process.execPath } }, logFile: path.join(cwd, 'log'), initTimeoutMs: 9000, idleMs: 0,
      onEvent(event) {
        if (event.type === 'session') prompting = true;
        events.push(event);
      } });
    return { events, turn, promptTimerAllocations: () => promptAllocations() - beforePrompt };
  };
  return { acp, idle, run };
}

test('ordinary ACP prompt survives its old total deadline while the same tool makes progress', async t => {
  const { run } = fixture(t);
  const { turn, events } = run('progress');
  const r = await turn.done;
  assert.equal(r.error, null);
  assert.equal(r.sawResult, true);
  assert.equal(events.filter(event => event.type === 'tool_progress').length, 7);
});

for (const mode of ['long-text', 'long-tools']) test(`ACP ${mode} continues after 4096 entries with one deadline allocation`, async t => {
  const { run } = fixture(t);
  const { turn, events, promptTimerAllocations } = run(mode);
  const r = await turn.done;
  assert.equal(r.error, null);
  assert.equal(r.sawResult, true);
  assert.ok(events.filter(event => event.type === (mode === 'long-text' ? 'text' : 'tool_result')).length > 4096);
  assert.equal(promptTimerAllocations(), 1);
});

test('foreign events, duplicate chunks and service noise do not extend an ACP prompt', async t => {
  const { run, idle } = fixture(t);
  const { turn, events } = run('noise');
  const r = await turn.done;
  assert.equal(r.sawResult, false);
  assert.equal(r.promptIdleTimeout, true);
  assert.equal(r.rpcTimedOut, true);
  assert.equal(r.sideEffectPossible, true);
  assert.match(r.error, /нет активности/);
  await sleep(1200);
  assert.ok(!events.some(event => event.type === 'result'));
  assert.ok(!idle.some(event => event.type === 'text'));
  const next = await run('progress').turn.done;
  assert.equal(next.promptSent, undefined);
  assert.match(next.error, /требуется сверка/);
});

test('a silent ordinary prompt expires even without a single progress event', async t => {
  const { run } = fixture(t);
  const r = await run('silent').turn.done;
  assert.equal(r.promptActivity, undefined);
  assert.equal(r.promptIdleTimeout, true);
  assert.equal(r.rpcTimedOut, true);
  assert.equal(r.sawResult, false);
});

test('a provider question via ACP request_permission pauses the deadline until the user answers', async t => {
  const { run, acp } = fixture(t);
  const { turn, events } = run('permission');
  const card = await waitFor(() => events.find(event => event.type === 'permission'));
  assert.equal(card.input.questions[0].question, 'Continue?');
  await sleep(1200);
  assert.equal(acp.answer('owner', card.id, 'allow'), true);
  assert.equal((await turn.done).sawResult, true);
});

test('ACP resumes the timeout after the user answers a provider question', async t => {
  const { run, acp } = fixture(t);
  const { turn, events } = run('question-silent');
  const card = await waitFor(() => events.find(event => event.type === 'permission'));
  await sleep(1200);
  assert.equal(acp.answer('owner', card.id, 'allow'), true);
  const r = await turn.done;
  assert.equal(r.promptIdleTimeout, true);
  assert.equal(r.sawResult, false);
});

for (const mode of ['/compress', '/context', 'recovery']) test(`ACP ${mode} keeps a fixed deadline despite progress`, async t => {
  const { run } = fixture(t);
  const r = await run(mode === 'recovery' ? 'progress' : mode, mode === 'recovery').turn.done;
  assert.equal(r.sawResult, false);
  assert.equal(r.rpcTimedOut, true);
  assert.equal(r.promptIdleTimeout, undefined);
  assert.match(r.error, /нет ответа/);
});

test('Stop uses its own grace period when a working prompt becomes silent', async t => {
  const { run } = fixture(t);
  const { turn, events } = run('stop');
  await waitFor(() => events.find(event => event.type === 'text'));
  turn.stop();
  const waiting = Symbol('waiting');
  assert.equal(await Promise.race([turn.done, sleep(1300, waiting)]), waiting);
  const r = await turn.done;
  assert.equal(r.stopped, true);
  assert.equal(r.cancelUnsettled, true);
  assert.equal(r.promptIdleTimeout, undefined);
});

test('an ACP idle timeout keeps a UI delivery unresolved even after a late success', async t => {
  let warmed = false;
  shortenDeadlines(t, () => warmed);
  const cwd = tmpDir();
  const h = await startTestServer({ agents: { fixture: { launcher: 'mock', transport: 'acp', command: [process.execPath, peer] } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
  assert.equal(opened.status, 200);
  const base = '/api/sessions/' + opened.body.id;
  assert.equal((await h.api('POST', base + '/messages', { text: '#idle-ready', clientMessageId: 'idle-warmup' })).status, 200);
  await waitFor(async () => (await h.api('GET', base + '/delivery/idle-warmup')).body.receipt?.state === 'completed');
  warmed = true;
  const input = { text: '#idle-noise', clientMessageId: 'idle-receipt', deliveryMode: 'queue' };
  assert.equal((await h.api('POST', base + '/messages', input)).status, 200);
  const receipt = () => h.api('GET', base + '/delivery/' + input.clientMessageId).then(response => response.body.receipt);
  await waitFor(async () => (await receipt())?.state === 'unknown_delivery');
  await sleep(1200);
  assert.equal((await receipt()).state, 'unknown_delivery');
  const replay = await h.api('POST', base + '/messages', input);
  assert.equal(replay.body.receipt.state, 'unknown_delivery');
  const history = (await h.api('GET', base + '/messages')).body;
  assert.equal(history.filter(message => message.clientMessageId === input.clientMessageId).length, 1);
  assert.ok(!history.some(message => message.text?.includes('late result text')));
});

async function mcpQuestionFixture(t) {
  let warmed = false;
  shortenDeadlines(t, () => warmed);
  const cwd = tmpDir();
  const h = await startTestServer({ orchestration: { askWaitMin: 1 },
    agents: { fixture: { launcher: 'mock', transport: 'acp', command: [process.execPath, peer] } } });
  t.after(async () => { await h.close(); rmrf(cwd); });
  const { status, body: session } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd });
  assert.equal(status, 200);
  const base = '/api/sessions/' + session.id;
  const send = (text, clientMessageId) => h.api('POST', base + '/messages', { text, clientMessageId });
  const current = async () => (await h.api('GET', '/api/state')).body.sessions.find(row => row.id === session.id);
  const receipt = id => h.api('GET', base + '/delivery/' + id).then(({ body }) => body.receipt);
  assert.equal((await send('#idle-ready', 'idle-mcp-warmup')).status, 200);
  await waitFor(async () => (await receipt('idle-mcp-warmup')).state === 'completed');
  warmed = true;
  const start = async id => {
    const previousTurn = (await current()).turnCount;
    assert.equal((await send('#idle-mcp-ask', id)).status, 200);
    await waitFor(async () => (await h.api('GET', base + '/messages')).body.some(message =>
      message.kind === 'tool' && message.tool?.name === 'mcp__harness__ask' && message.turn > previousTurn));
    const { env } = JSON.parse(fs.readFileSync(session.settingsPath, 'utf8')).mcpServers.harness;
    const headers = { 'x-harness-token': env.HARNESS_TOKEN, 'x-harness-session': session.id };
    const credential = await h.api('POST', '/api/agent/credential', {}, headers);
    assert.equal(credential.status, 200);
    return { ...headers, 'x-harness-token': credential.body.token };
  };
  const ask = async headers => {
    const response = await h.api('POST', '/api/agent/ask', { question: 'Which fixture?', answer_authority: 'user' }, headers);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.ok(response.body.waitMs > promptLimit);
    return response.body;
  };
  const poll = (question, headers, timeout = 10000) => h.api('GET',
    '/api/agent/ask_wait?questionId=' + question.questionId + '&timeoutMs=' + timeout, undefined, headers);
  const answer = question => h.api('POST', base + '/answer',
    { questionId: question.questionId, expectedTurn: question.expectedTurn, answer: 'First fixture' });
  return { h, base, current, receipt, start, ask, poll, answer };
}

for (const mode of ['answer', 'poll timeout', 'Stop']) test('blocking MCP ask has a scoped ACP pause until ' + mode, async t => {
  const f = await mcpQuestionFixture(t);
  const id = 'first-idle-question';
  const auth = await f.start(id);
  const question = await f.ask(auth);
  const polling = f.poll(question, auth, mode === 'poll timeout' ? 1500 : undefined);
  await sleep(1200);
  assert.equal((await f.current()).waitingFor, 'answer');
  assert.ok(!(await f.current()).acpRecovery);
  if (mode === 'Stop') {
    assert.equal((await f.h.api('POST', f.base + '/stop')).status, 200);
    assert.equal((await polling).status, 401);
    await waitFor(async () => (await f.current()).status === 'stopped');
    assert.ok(!(await f.current()).acpRecovery);
    return;
  }
  if (mode === 'answer') assert.equal((await f.answer(question)).status, 200);
  const response = await polling;
  assert.equal(response.status, 200, JSON.stringify(response.body));
  if (mode === 'answer') assert.equal(response.body.answer, 'First fixture');
  else assert.equal(response.body.done, false);
  await waitFor(async () => (await f.receipt(id)).state === 'unknown_delivery');
});

test('a later ACP attempt cannot pause its timer by polling a question from the previous lease', async t => {
  const f = await mcpQuestionFixture(t);
  const auth = await f.start('first-idle-question');
  const old = await f.ask(auth);
  assert.equal((await f.h.api('POST', f.base + '/stop')).status, 200);
  await waitFor(async () => (await f.current()).status === 'stopped');
  const current = await f.start('second-idle-question');
  const stale = await f.poll(old, current);
  assert.equal(stale.body.done, true);
  await waitFor(async () => (await f.receipt('second-idle-question')).state === 'unknown_delivery');
});
