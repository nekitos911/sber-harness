import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

const provider = fileURLToPath(new URL('./fixtures/steer-provider.mjs', import.meta.url));

for (const variant of ['confirmed', 'reply', 'missing echo', 'new work', 'two active mock children']) test(`ask_chat with steer: ${variant}`, async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const agentsDir = path.join(root, 'profiles');
  fs.mkdirSync(agentsDir);
  fs.writeFileSync(path.join(agentsDir, 'Explore.md'), '---\napprovalMode: plan\n---\nRead only.\n');
  const h = await startTestServer({
    workspaces: { root, repos: [repo] },
    agents: {
      mock: { userHooks: false, spawnGapMs: 0 },
      peerSteer: { launcher: 'mock', transport: 'headless', userHooks: false, agentsDir,
        command: [process.execPath, provider], modelsDiscovery: null },
    },
    recovery: { autoResume: false },
  });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const session = async id => (await state()).sessions.find(s => s.id === id);
  const workspaceId = (await state()).workspaces.find(w => w.path === repo).id;
  async function open(agent, title, prompt) {
    const result = await h.api('POST', '/api/sessions', { kind: 'chat', agent, title, prompt, cwd: repo, workspaceId });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.id;
  }
  const peer = await open('mock', 'Сводка', 'Проверь таблицу');
  await waitFor(async () => (await session(peer)).turnCount === 1 && (await session(peer)).status === 'idle');
  const lead = await open('peerSteer', 'Текущая проверка', 'Спроси у ' + peer + ': что проверено сначала?\n#steer-flow');
  const route = '/api/sessions/' + lead;
  const messages = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const runningTool = id => waitFor(async () => (await messages(lead)).some(m => m.tool?.id === id && m.tool.status === 'running'));
  const gate = name => fs.writeFileSync(path.join(repo, name), '');
  const send = async (text, clientMessageId, deliveryMode, replyTo) => {
    const result = await h.api('POST', route + '/messages', { text, clientMessageId, deliveryMode, replyTo });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.receipt;
  };
  const receipt = async id => (await h.api('GET', route + '/delivery/' + id)).body.receipt;
  await runningTool('first');
  const lease = (await session(lead)).mcpLease.id;
  const headers = { 'x-harness-session': lead, 'x-harness-token': deriveMcpToken(h.srv.token, lead, lease) };
  const ask = (id = peer) => h.api('POST', '/api/agent/ask_chat', { session_id: id }, headers);
  const early = await ask();
  assert.equal(early.status, 200, JSON.stringify(early.body));
  assert.equal(early.body.state, 'answered');
  const childIds = [];
  if (variant === 'two active mock children') {
    for (const spec of ['Inspect A #linger-child', 'Inspect B #linger-child']) {
      const child = await h.api('POST', '/api/agent/worker_run', { spec, profile: 'Explore', background: true }, headers);
      assert.equal(child.status, 200, JSON.stringify(child.body));
      childIds.push(child.body.sessionId);
    }
    await waitFor(async () => (await state()).sessions.filter(s => childIds.includes(s.id) && s.status === 'running' && s.pid).length === 2);
  }
  const text = variant === 'new work' ? 'Проверь новую таблицу.' : 'Спроси у ' + peer + ': что проверено после уточнения?';
  const replyTo = variant === 'reply' ? (await messages(lead)).find(m => m.kind === 'user').id : undefined;
  await send(text, 'peer-steer-followup', undefined, replyTo);
  assert.equal((await ask()).status, 403, 'a newer queued request supersedes the first');
  gate('first.open');
  await waitFor(async () => (await receipt('peer-steer-followup'))?.state === 'dispatching');
  assert.equal((await ask()).status, 403, 'the block has not been echoed');
  if (variant === 'missing echo') gate('first.drop');
  gate('first.publish');
  await runningTool('second');
  if (variant === 'reply' || variant === 'missing echo' || variant === 'new work') {
    const delivery = variant === 'missing echo' ? 'dispatching' : 'completed';
    assert.equal((await receipt('peer-steer-followup')).state, delivery);
    assert.equal((await ask()).status, 403);
    assert.equal((await messages(peer)).filter(m => m.agentMessage?.subtype === 'peer_question').length, 1);
    return;
  }
  assert.equal((await receipt('peer-steer-followup')).state, 'completed');
  assert.equal((await ask(lead)).status, 403);
  const confirmed = await ask();
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.state, 'answered');
  assert.notEqual(confirmed.body.requestId, early.body.requestId);
  assert.equal((await ask()).body.requestId, confirmed.body.requestId);
  assert.deepEqual((await messages(peer)).filter(m => m.agentMessage?.subtype === 'peer_question').map(m => m.text),
    ['что проверено сначала?\n#steer-flow', 'что проверено после уточнения?']);
  if (childIds.length) {
    assert.equal((await state()).sessions.filter(s => childIds.includes(s.id) && s.status === 'running' && s.pid).length, 2);
    gate('child.finish');
  }

  await send('Продолжай новый расчёт.', 'peer-steer-new-work', 'queue');
  assert.equal((await ask()).status, 403, 'new queued work blocks the old question');
  assert.equal((await h.api('POST', route + '/stop')).status, 200);
  assert.ok([401, 403].includes((await ask()).status), 'Stop revokes the active request');
  assert.equal((await messages(peer)).filter(m => m.agentMessage?.subtype === 'peer_question').length, 2);
});
