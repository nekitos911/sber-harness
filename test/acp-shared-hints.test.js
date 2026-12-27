import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../server/config.js';
import { notePlan } from '../server/agent-plan.js';
import { createSessions } from '../server/sessions.js';
import { createStore } from '../server/store.js';
import { rmrf, tmpDir, waitFor } from './helpers.js';

const stock = fileURLToPath(new URL('../harness.config.json', import.meta.url));
const peer = fileURLToPath(new URL('./fixtures/acp-external-permission.mjs', import.meta.url));
const areas = /Текущая самостоятельность: [^\n]+/u;
const output = /Полный доступ\. Самостоятельно выбирай способ выполнения\.[^\n]+/u;

async function fixture(t) {
  const root = tmpDir('acp-hints-synthetic-');
  const cwd = path.join(root, 'workspace');
  const log = path.join(root, 'prompts.jsonl');
  const configFile = path.join(root, 'harness.config.json');
  fs.mkdirSync(cwd);
  fs.copyFileSync(stock, configFile);
  const store = createStore(path.join(root, 'data'));
  const config = loadConfig({ root, configFile, dataDir: store.dataDir, overrides: {
    defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false },
    agents: { mock: { approvalMode: 'auto', userHooks: false, modelsDiscovery: null,
      transport: 'acp', command: [process.execPath, peer],
      env: { MOCK_PERMISSION_LOG: log, MOCK_PERMISSION_MODEL: 'fixture-model' } } },
  } });
  const sessions = createSessions({ store, config, bus: { send() {} }, getUrl: () => '', issueAgentToken: () => 'fixture' });
  t.after(async () => { await sessions.close(); store.close(); rmrf(root); });
  const chat = await sessions.create({ cwd, role: 'coordinator', atRoot: true,
    model: 'fixture-model', userModelOverride: 'fixture-model' });
  // Only the prompt builder sees this synthetic permission. The peer never calls MCP.
  let workspaceOps = true;
  sessions.hooks.workspaceToolAllowed = (actor, name) => workspaceOps && actor === chat && name === 'workspace_ops';
  Object.assign(chat, { readOnly: true, routingId: 'fixture-route', delegatedApprovalMode: 'auto',
    workRoute: { state: 'ready', executionMode: 'solo' } });
  return { chat, store, sessions, log, setWorkspaceOps: allowed => { workspaceOps = allowed; } };
}

test('a queued answer reaches the lead with checklist advice, and plain prose never closes the plan', async t => {
  const { chat, sessions, log } = await fixture(t);
  sessions.deliver(chat.id, { from: 'user', text: 'Сверь два отчёта' });
  await waitFor(() => chat.turnCount === 1 && !sessions.isRunning(chat.id));
  notePlan(chat, [{ content: 'Дождаться обоих отчётов', status: 'in_progress' }, { content: 'Подвести итоги', status: 'pending' }]);
  const q = sessions.openQuestion(chat.id, 'Ждать оба отчёта?', []);
  chat.orchestrationPlan = { id: 'team', revision: 1, owner: chat.id, settledAt: Date.now(),
    nodes: ['a', 'b'].map(id => ({ id, state: 'accepted' })) };
  sessions.answerQuestion(chat.id, { questionId: q.id, expectedTurn: 1, answer: 'Заверши по двум отчётам.' });
  await waitFor(() => chat.turnCount >= 2 && !sessions.isRunning(chat.id) && !chat.queue.length);
  const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line).text);
  assert.equal(prompts.length, 3);
  assert.match(prompts[1], /todo_write[\s\S]*Заверши по двум отчётам/);
  assert.match(prompts[2], /todo_write/);
  assert.doesNotMatch(prompts[2], /Дождаться обоих отчётов|Подвести итоги/);
  assert.equal(chat.incompleteReason, 'plan_review');
  assert.equal(chat.planProgress.needsReview, true);
  assert.equal(chat.planOpen.length, 2);
});

test('a warm peer list is reused only while its content, access and provider context match', async t => {
  const { chat, sessions, log } = await fixture(t);
  let claims;
  sessions.hooks.peerContext = () => claims;
  sessions.hooks.workspaceToolAllowed = (_actor, name) => name === 'worktree_peers';
  const paths = Array.from({ length: 128 }, (_, i) => 'reports/' + i + '-long-report-name.md');
  for (const [i, name] of ['first', 'a', 'a', 'b', 'b', 'b', 'b'].entries()) {
    claims = '[harness] ' + name + ' ' + paths.join(' ');
    if (i === 4) chat.lastCompression = { turn: 4, state: 'completed' };
    if (i === 6) sessions.hooks.workspaceToolAllowed = () => false;
    sessions.deliver(chat.id, { from: 'user', text: 'Уточнение ' + i });
    await waitFor(() => chat.turnCount === i + 1 && !sessions.isRunning(chat.id), { what: 'peer list turn' });
  }
  const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(prompts.map(p => p.text.includes(paths[127])), [false, true, false, true, true, false, true]);
  assert.match(prompts[2].text, /worktree_peers/);
  assert.ok(Buffer.byteLength(prompts[1].text) - Buffer.byteLength(prompts[2].text) > 2500);
});

test('revoking workspace_ops removes output advice from a warm ACP prompt', async t => {
  const { chat, sessions, log, setWorkspaceOps } = await fixture(t);
  for (const [i, allowed] of [true, false, true].entries()) {
    setWorkspaceOps(allowed);
    sessions.deliver(chat.id, { from: 'harness', report: true, text: 'Синтетическое уточнение ' + i });
    await waitFor(() => chat.turnCount === i + 1 && !sessions.isRunning(chat.id), { what: 'synthetic ACP access change' });
  }
  const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(prompts.length, 3);
  assert.equal(new Set(prompts.map(p => p.sessionId)).size, 1);
  assert.equal(new Set(prompts.map(p => p.pid)).size, 1);
  assert.deepEqual(prompts.map(p => output.test(p.text)), [true, false, true]);
  assert.match(prompts[1].text, areas);
});

for (const internal of [true, false]) {
  test('ACP retains areas and output without proof of model context retention, internal=' + internal, async t => {
    const { chat, store, sessions, log } = await fixture(t);
    const inputs = ['Синтетическое исходное сообщение', ...Array.from({ length: 4 }, (_, i) => 'Синтетическое продолжение ' + i)];
    for (const [i, text] of inputs.entries()) {
      sessions.deliver(chat.id, { text, ...(internal && i ? { from: 'harness', report: true } : {}) });
      await waitFor(() => chat.turnCount === i + 1 && !sessions.isRunning(chat.id), { what: 'synthetic ACP turn ' + (i + 1) });
      assert.equal(chat.lastAcpTurn?.stopReason, 'end_turn',
        JSON.stringify(store.messages(chat.id).map(m => m.text)));
    }

    const prompts = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(prompts.length, inputs.length);
    assert.equal(new Set(prompts.map(p => p.sessionId)).size, 1);
    assert.equal(new Set(prompts.map(p => p.pid)).size, 1);
    assert.deepEqual(store.messages(chat.id).filter(m => m.kind === 'assistant').map(m => m.text),
      inputs.map(() => 'Mock response'));
    const counts = pattern => prompts.filter(p => pattern.test(p.text)).length;
    t.diagnostic(JSON.stringify({ synthetic: true, internal, turns: prompts.length,
      promptBytes: prompts.reduce((sum, p) => sum + Buffer.byteLength(p.text), 0),
      areas: counts(areas), output: counts(output) }));
    for (const [i, p] of prompts.entries()) {
      assert.equal(p.text.split(inputs[i]).length, 2);
      assert.equal(p.text.match(areas)?.[0], prompts[0].text.match(areas)?.[0], 'areas on turn ' + (i + 1));
      assert.equal(p.text.match(output)?.[0], prompts[0].text.match(output)?.[0], 'output on turn ' + (i + 1));
    }
    assert.match(prompts[0].text, areas);
    assert.match(prompts[0].text, output);
    assert.equal(chat.lastAcpPayload.omittedHintBytes, 0);
  });
}
