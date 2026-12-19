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
  const receipt = (id) => h.api('GET', '/api/sessions/' + worker.id + '/delivery/' + id);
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
  const pendingAt = Date.now();
  const pending = { text: 'Queued immediately before acceptance', clientMessageId: 'queue-before-acceptance', deliveryMode: 'queue' };
  assert.equal((await post(pending)).body.receipt.state, 'queued');
  const mail = await call(owner.id, 'send_message', { to: worker.id, subtype: 'info',
    body: 'Review final files', expected_turn: (await chat(worker.id)).turnCount, plan_revision: 1 });
  assert.equal(mail.body.receipt?.state, 'queued', JSON.stringify(mail.body));
  const reported = await call(worker.id, 'worker_done', { status: 'done', summary: 'Read evidence',
    attemptId: worker.plan.attemptId, criteria: ['read evidence'] });
  assert.equal(reported.body.state, 'accepted', JSON.stringify(reported.body));
  const accepted = await chat(worker.id);
  assert.equal(accepted.queued, 0);
  const unread = (await history(worker.id)).find(m => m.text === 'Review final files');
  assert.equal(unread.from, owner.id);
  assert.equal(unread.deliveryState, 'not_received');
  assert.equal((await receipt(unread.clientMessageId)).body.receipt.state, 'not_received');
  const preserved = await waitFor(async () => (await history(worker.id)).find((message) => message.text === pending.text));
  assert.equal(preserved.deliveryState, 'not_received');
  assert.equal(preserved.planDelivery, 'not_received');
  assert.equal(preserved.coordinatorSessionId, owner.id);
  assert.equal((await receipt(pending.clientMessageId)).body.receipt.state, 'not_received');
  assert.equal((await chat(worker.id)).turnCount, accepted.turnCount);
  const note = { text: 'Thanks for the evidence', clientMessageId: 'accepted-worker-info' };
  const stored = await post(note);
  assert.equal(stored.status, 200);
  assert.equal(stored.body.receipt.state, 'completed');
  assert.equal(stored.body.receipt.planDelivery, 'note');
  assert.equal((await post(note)).body.receipt.id, stored.body.receipt.id);
  assert.equal((await chat(worker.id)).turnCount, accepted.turnCount);
  assert.equal((await history(worker.id)).filter((message) => message.text === note.text).length, 1);
  assert.equal((await post({ ...note, intent: 'clarification' })).status, 409);
  assert.equal((await call(owner.id, 'plan_status', {})).body.revision, plan.body.revision);
  await waitFor(async () => (await chat(worker.id)).finishedAt >= pendingAt, { timeout: 15000 });
  const settled = await chat(worker.id);
  assert.equal(settled.workerKeepOpen, false);
  assert.ok(settled.workerClosesAt > settled.finishedAt);
  const follow = { text: 'Explain the evidence again', clientMessageId: 'follow-after-acceptance', intent: 'conversation' };
  const next = await post(follow);
  assert.equal(next.status, 200, JSON.stringify(next.body));
  await waitFor(async () => (await receipt(follow.clientMessageId)).body.receipt?.state === 'completed');
  assert.equal((await post(follow)).status, 200);
  assert.equal((await chat(worker.id)).turnCount, accepted.turnCount + 1);
  assert.equal((await call(owner.id, 'plan_status', {})).body.nodes[0].state, 'accepted');
  const later = await call(owner.id, 'send_message', { to: worker.id, subtype: 'info', body: 'One more detail' });
  assert.equal(later.status, 200, JSON.stringify(later.body));
  await waitFor(async () => (await chat(worker.id)).turnCount === accepted.turnCount + 2 && !(await chat(worker.id)).queued);
  const revised = { text: 'Уточнение исходного требования', clientMessageId: 'accepted-worker-clarification', intent: 'clarification' };
  const rename = fs.renameSync;
  const dbPath = path.join(h.dataDir, 'db.json');
  const transcript = path.join(h.dataDir, 'transcripts', worker.id + '.json');
  const lateNote = { text: 'Note awaiting transcript storage', clientMessageId: 'late-note-storage' };
  fs.renameSync = (from, to) => {
    if (to === transcript) throw Object.assign(new Error('simulated unavailable transcript'), { code: 'EPERM' });
    return rename(from, to);
  };
  try {
    assert.equal((await post(lateNote)).status, 503);
    assert.equal((await receipt(lateNote.clientMessageId)).body.receipt.state, 'queued');
  } finally { fs.renameSync = rename; }
  assert.equal((await post(lateNote)).body.receipt.state, 'completed');
  assert.equal((await history(worker.id)).filter((message) => message.text === lateNote.text).length, 1);
  fs.renameSync = (from, to) => {
    if (to === dbPath && Object.values(JSON.parse(fs.readFileSync(from, 'utf8')).orchestrationPlans)
      .some((record) => record.revision > plan.body.revision)) {
      throw Object.assign(new Error('simulated unavailable acceptance checkpoint'), { code: 'EPERM' });
    }
    return rename(from, to);
  };
  try {
    assert.equal((await post(revised)).status, 503);
    assert.equal((await receipt(revised.clientMessageId)).status, 404);
    assert.equal((await call(owner.id, 'plan_status', {})).body.revision, plan.body.revision);
    assert.ok(!(await history(worker.id)).some((message) => message.text === revised.text));
  } finally { fs.renameSync = rename; }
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
  assert.equal((await chat(worker.id)).turnCount, accepted.turnCount + 2);
  await h.srv.close();
  reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: {
    defaultAgent: 'mock', workspaces: { repos: [repo] }, history: { adopt: false }, mcpServersFrom: null,
    agents: { mock: { modelsDiscovery: null } },
  } });
  const response = (method, endpoint, body, headers = {}) => fetch(reopened.url + endpoint, { method, headers: {
    'x-harness-token': reopened.token, 'content-type': 'application/json',
    ...headers,
  }, body: body && JSON.stringify(body) });
  const request = (...args) => response(...args).then((response) => response.json());
  const restored = () => request('GET', '/api/sessions/' + owner.id + '/messages');
  const relayed = await waitFor(async () => (await restored()).find((message) => message.text.includes(revised.text)));
  assert.equal(relayed.from, 'harness');
  assert.match(relayed.text, /Уточнение пользователя/);
  assert.ok(relayed.text.includes(changed.body.receipt.id));
  assert.equal((await request('POST', '/api/sessions/' + worker.id + '/messages', revised)).receipt.id, changed.body.receipt.id);
  assert.equal((await restored()).filter((message) => message.text.includes(revised.text)).length, 1);
  const replacement = await response('POST', '/api/agent/revise_plan', { revision: after.revision, nodes: [
    { id: 'read', goal: '#hang 8000\nRead a different requirement', access: 'read', workspaceId, acceptance: ['read evidence'] },
  ] }, { 'x-harness-session': owner.id });
  assert.equal(replacement.status, 200, await replacement.text());
  const oldChat = '/api/sessions/' + worker.id + '/messages';
  assert.deepEqual((await request('POST', oldChat, revised)).receipt, changed.body.receipt);
  assert.equal((await response('POST', oldChat, { ...revised, text: 'Different content' })).status, 409);
  assert.equal((await response('POST', oldChat, { ...revised, clientMessageId: 'old-attempt-new-message' })).status, 409);
  assert.equal((await restored()).filter((message) => message.text.includes(revised.text)).length, 1);
});

test('after acceptance a user can ask one worker to contact a second and receive a reply without reopening the plan', async t => {
  const tmp = tmpDir();
  const repo = makeRepo(path.join(tmp, 'repo'));
  const calls = path.join(tmp, 'calls.jsonl');
  const h = await startTestServer({ workspaces: { repos: [repo] }, agents: { mock: { exitGraceMs: 2000, env: { MOCK_AGENT_ARGV_FILE: calls } } } });
  t.after(async () => { await h.close(); rmrf(tmp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const call = async (id, name, args) => {
    const r = await h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  const workspaceId = (await state()).workspaces.find(w => w.path === repo).id;
  await call(owner.id, 'submit_plan', { nodes: ['author', 'review'].map(id =>
    ({ id, goal: '#hang 1800' + (id === 'review' ? ' #linger' : ''), access: 'read', workspaceId, acceptance: ['checked'] })) });
  const child = async name => (await state()).sessions.find(s => s.parentId === owner.id && s.plan?.nodeId === name);
  for (const name of ['author', 'review']) {
    const s = await waitFor(async () => { const w = await child(name); return w?.pid && w; });
    await call(s.id, 'worker_done', { status: 'done', summary: 'OK', attemptId: s.plan.attemptId, criteria: ['checked'] });
  }
  const a = await waitFor(async () => { const w = await child('author'); return w.finishedAt && w; });
  const b = await waitFor(async () => { const w = await child('review'); return w.finishedAt && w; });
  const post = (id, text) => h.api('POST', '/api/sessions/' + id + '/messages', { intent: 'conversation', text, clientMessageId: 'direct-' + id });
  const received = (id, from, text) => waitFor(async () =>
    (await h.api('GET', '/api/sessions/' + id + '/messages')).body.some(m => m.from === from && m.text === text && m.deliveryState !== 'not_received'));
  assert.equal((await post(a.id, 'Спроси ревьюера')).status, 200);
  await received(a.id, 'user', 'Спроси ревьюера');
  const { contacts } = await call(a.id, 'worker_list', { scope: 'contacts' });
  assert.equal(contacts.find(c => c.nodeId === 'review')?.sessionId, b.id);
  assert.equal((await child('review')).turnClosing, true, 'the result is in while the provider still exits');
  await call(a.id, 'send_message', { to: b.id, body: 'Что проверено?' });
  await received(b.id, a.id, 'Что проверено?');
  await call(b.id, 'send_message', { to: a.id, body: 'Проверены оба файла' });
  await received(a.id, b.id, 'Проверены оба файла');
  assert.equal((await post(b.id, 'Покажи вывод')).status, 200);
  await received(b.id, 'user', 'Покажи вывод');
  assert.ok((await call(owner.id, 'plan_status', {})).nodes.every(n => n.state === 'accepted'));
  const prompts = id => fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse)
    .filter(row => row.env.HARNESS_SESSION_ID === id && row.argv.includes('--resume'))
    .map(row => row.argv[row.argv.indexOf('-p') + 1]);
  for (const id of [a.id, b.id]) {
    const turns = await waitFor(() => prompts(id).length >= 2 && prompts(id));
    assert.match(turns[0], /План принят.*worker_done/);
    assert.doesNotMatch(turns[1], /План принят.*worker_done/);
  }
  const again = (text, clientMessageId) => h.api('POST', '/api/sessions/' + a.id + '/messages',
    { intent: 'conversation', text, clientMessageId });
  assert.equal((await again('#hang 15000', 'pause-conversation')).status, 200);
  await waitFor(() => prompts(a.id).some(text => text.includes('#hang 15000')));
  const stop = await h.api('POST', '/api/sessions/' + a.id + '/stop', {});
  assert.equal(stop.status, 200);
  await waitFor(async () => (await child('author')).status === 'stopped');
  const mail = await h.api('POST', '/api/agent/send_message', { to: a.id, body: 'Do not wake' }, { 'x-harness-session': owner.id });
  assert.equal(mail.status, 409);
  const resume = await again('Explain the final result', 'manual-resume');
  assert.equal(resume.status, 200, JSON.stringify(resume.body));
  await received(a.id, 'user', 'Explain the final result');
  assert.ok((await call(owner.id, 'plan_status', {})).nodes.every(n => n.state === 'accepted'));
});

test('cancellation preserves an active clarification already accepted for the coordinator', async (t) => {
  const tmp = tmpDir();
  const repo = makeRepo(path.join(tmp, 'repo'));
  const h = await startTestServer({ workspaces: { repos: [repo] } });
  t.after(async () => { await h.close(); rmrf(tmp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  const workspaceId = (await state()).workspaces.find((workspace) => workspace.path === repo).id;
  const plan = await call(owner.id, 'submit_plan', { nodes: [
    { id: 'read', goal: '#hang 8000', access: 'read', workspaceId, acceptance: ['read evidence'] },
  ] });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const worker = await waitFor(async () => (await state()).sessions.find((session) => session.parentId === owner.id && session.plan && session.pid));
  const correction = { text: 'Read the revised criterion', clientMessageId: 'active-correction', intent: 'clarification', deliveryMode: 'queue' };
  const messages = '/api/sessions/' + worker.id + '/messages';
  const posted = await h.api('POST', messages, correction);
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  assert.equal(posted.body.receipt.state, 'queued');
  assert.equal(posted.body.receipt.coordinatorAccepted, true);
  assert.equal(posted.body.receipt.coordinatorSessionId, owner.id);
  const url = '/api/sessions/' + worker.id + '/delivery/' + correction.clientMessageId;
  const cancelled = await h.api('DELETE', url);
  assert.equal(cancelled.status, 409);
  assert.match(cancelled.body.error, /отдельную поправку/);
  assert.deepEqual((await h.api('GET', url)).body.receipt, posted.body.receipt);
  assert.deepEqual((await h.api('POST', messages, correction)).body.receipt, posted.body.receipt);
  assert.equal((await call(owner.id, 'plan_status', {})).body.revision, plan.body.revision + 1);
  const ownerHistory = async () => (await h.api('GET', '/api/sessions/' + owner.id + '/messages')).body
    .filter((message) => message.text.includes(correction.text));
  assert.equal((await waitFor(async () => { const rows = await ownerHistory(); return rows.length && rows; })).length, 1);
  const done = await call(worker.id, 'worker_done', { status: 'done', summary: 'Read evidence',
    attemptId: worker.plan.attemptId, criteria: ['read evidence'] });
  assert.equal(done.status, 409);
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
