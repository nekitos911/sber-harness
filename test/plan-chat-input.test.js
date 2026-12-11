import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('a standalone plan chat receives user input and records accepted notes without restarting', async (t) => {
  const tmp = tmpDir();
  const repo = makeRepo(path.join(tmp, 'repo'));
  const h = await startTestServer({ workspaces: { repos: [repo] } });
  let reopened;
  t.after(async () => { await reopened?.close(); await h.close(); rmrf(tmp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const chat = (id) => state().then(({ sessions }) => sessions.find((session) => session.id === id));
  const history = (id) => h.api('GET', '/api/sessions/' + id + '/messages').then(({ body }) => body);
  const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  const workspaceId = (await state()).workspaces.find((workspace) => workspace.path === repo).id;
  const plan = await call(owner.id, 'submit_plan', { nodes: [
    { id: 'read', goal: '#hang 8000', access: 'read', workspaceId, acceptance: ['read evidence'] },
  ] });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const worker = await waitFor(async () => (await state()).sessions.find((session) => session.parentId === owner.id && session.plan && session.pid));
  const post = (body) => h.api('POST', '/api/sessions/' + worker.id + '/messages', body);
  const queuedText = 'Informational note during the turn\n#hang 5000';
  const queued = await post({ text: queuedText, clientMessageId: 'running-worker-info', deliveryMode: 'queue' });
  assert.equal(queued.status, 200, JSON.stringify(queued.body));
  assert.equal(queued.body.receipt.state, 'queued');
  assert.equal((await chat(worker.id)).plan.attemptId, worker.plan.attemptId);
  const priority = await post({ text: 'Уточни статус чтения', clientMessageId: 'running-worker-steer', deliveryMode: 'steer' });
  assert.equal(priority.status, 200);
  const cut = await h.api('POST', '/api/sessions/' + worker.id + '/queue/send', {
    interrupt: true, targetId: priority.body.receipt.id, expectedTurn: worker.turnCount,
  });
  assert.equal(cut.status, 200, JSON.stringify(cut.body));
  const updated = await waitFor(async () => {
    const rows = await history(worker.id);
    return rows.some((message) => message.text === queuedText) && rows;
  });
  assert.ok(updated.some((message) => message.text === 'Уточни статус чтения' && message.turn > worker.turnCount));
  const pending = { text: 'Queued immediately before acceptance', clientMessageId: 'queue-before-acceptance', deliveryMode: 'queue' };
  assert.equal((await post(pending)).body.receipt.state, 'queued');
  const reported = await call(worker.id, 'worker_done', { status: 'done', summary: 'Read evidence',
    attemptId: worker.plan.attemptId, criteria: ['read evidence'] });
  assert.equal(reported.body.state, 'accepted', JSON.stringify(reported.body));
  const accepted = await chat(worker.id);
  const preserved = await waitFor(async () => (await history(worker.id)).find((message) => message.text === pending.text));
  assert.equal(preserved.deliveryState, 'completed');
  assert.equal((await chat(worker.id)).turnCount, accepted.turnCount);
  const note = { text: 'Thanks for the evidence', clientMessageId: 'accepted-worker-info' };
  const stored = await post(note);
  assert.equal(stored.status, 200);
  assert.equal(stored.body.receipt.state, 'completed');
  assert.equal((await post(note)).body.receipt.id, stored.body.receipt.id);
  assert.equal((await chat(worker.id)).turnCount, accepted.turnCount);
  assert.equal((await history(worker.id)).filter((message) => message.text === note.text).length, 1);
  assert.equal((await post({ ...note, intent: 'clarification' })).status, 409);
  assert.equal((await call(owner.id, 'plan_status', {})).body.revision, plan.body.revision);
  const revised = { text: 'Уточнение исходного требования', clientMessageId: 'accepted-worker-clarification', intent: 'clarification' };
  const rename = fs.renameSync;
  const dbPath = path.join(h.dataDir, 'db.json');
  let rejectedRelay = false;
  fs.renameSync = (from, to) => {
    if (to === dbPath && JSON.parse(fs.readFileSync(from, 'utf8')).sessions.find((s) => s.id === owner.id)?.queue
      ?.some((item) => item.text.includes(revised.text))) {
      rejectedRelay = true;
      throw Object.assign(new Error('simulated unavailable coordinator queue'), { code: 'EPERM' });
    }
    return rename(from, to);
  };
  let changed;
  try { changed = await post(revised); }
  finally { fs.renameSync = rename; }
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(rejectedRelay, true);
  assert.ok(!(await history(owner.id)).some((message) => message.text.includes(revised.text)));
  const after = (await call(owner.id, 'plan_status', {})).body;
  assert.equal(after.revision, plan.body.revision + 1);
  assert.equal(after.nodes[0].state, 'blocked');
  assert.equal((await chat(worker.id)).turnCount, accepted.turnCount);
  await h.srv.close();
  reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: {
    defaultAgent: 'mock', workspaces: { repos: [repo] }, history: { adopt: false }, mcpServersFrom: null,
    agents: { mock: { modelsDiscovery: null } },
  } });
  const request = (method, endpoint, body) => fetch(reopened.url + endpoint, { method, headers: {
    'x-harness-token': reopened.token, 'content-type': 'application/json',
  }, body: body && JSON.stringify(body) }).then((response) => response.json());
  const restored = () => request('GET', '/api/sessions/' + owner.id + '/messages');
  const relayed = await waitFor(async () => (await restored()).find((message) => message.text.includes(revised.text)));
  assert.equal(relayed.from, 'harness');
  assert.match(relayed.text, /Уточнение пользователя/);
  assert.ok(relayed.text.includes(changed.body.receipt.id));
  assert.equal((await request('POST', '/api/sessions/' + worker.id + '/messages', revised)).receipt.id, changed.body.receipt.id);
  assert.equal((await restored()).filter((message) => message.text.includes(revised.text)).length, 1);
});

test('virtual and independent review chats cannot receive input or have their queues restarted', async (t) => {
  const tmp = tmpDir();
  const row = { kind: 'chat', agent: 'mock', launcherId: 'mock', status: 'idle', cwd: tmp, queue: [],
    lastActivityAt: Date.now(), createdAt: Date.now() };
  fs.writeFileSync(path.join(tmp, 'db.json'), JSON.stringify({ sessions: [
    { ...row, id: 's_parent', role: 'solo' },
    { ...row, id: 's_virtual', role: 'subagent', parentId: 's_parent', virtual: true },
    { ...row, id: 's_blind', role: 'reviewer', parentId: 's_parent', blindReview: true, readOnly: true },
    { ...row, id: 's_verify', role: 'reviewer', parentId: 's_parent', workflowVerifier: { owner: 's_parent' }, readOnly: true },
  ] }));
  const srv = await startServer({ port: 0, dataDir: tmp, configOverrides: {
    defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, agents: { mock: { modelsDiscovery: null } },
  } });
  t.after(async () => { await srv.close(); rmrf(tmp); });
  const post = (route, body) => fetch(srv.url + route, { method: 'POST', headers: {
    'x-harness-token': srv.token, 'content-type': 'application/json',
  }, body: JSON.stringify(body) });
  for (const [id, reason] of [['s_virtual', /Внутренний субагент/], ['s_blind', /Слепое ревью/], ['s_verify', /Независимая проверка/]]) {
    for (const [route, body] of [['/messages', { text: 'Write now', cut: true, force: true }], ['/queue/send', { interrupt: true }]]) {
      const response = await post('/api/sessions/' + id + route, body);
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, reason);
    }
  }
});
