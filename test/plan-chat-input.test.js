import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { makeRepo, reportGate, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

function fixtureConfig(tmp) {
  const file = path.join(tmp, 'harness.config.json');
  fs.copyFileSync(new URL('../harness.config.json', import.meta.url), file);
  return file;
}

test('a human can talk to an accepted worker before its sibling finishes, and to the stopped sibling', async t => {
  const tmp = tmpDir();
  const repo = makeRepo(path.join(tmp, 'repo'));
  const gate = reportGate(t);
  const calls = path.join(tmp, 'calls.jsonl');
  const h = await startTestServer({ workspaces: { repos: [repo] },
    agents: { mock: { command: gate.command, env: { MOCK_AGENT_ARGV_FILE: calls } } } });
  t.after(async () => { await h.close(); rmrf(tmp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const call = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  const workspaceId = (await state()).workspaces.find(w => w.path === repo).id;
  const nodes = ['read', 'wait'].map(id => ({ id, goal: id === 'read' ? '#await-local-report' : '#hang 30000',
    access: 'read', workspaceId, acceptance: ['checked'] }));
  const submitted = await call(owner.id, 'submit_plan', { nodes });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const child = async id => (await state()).sessions.find(s => s.plan?.nodeId === id);
  const ready = id => waitFor(async () => { const s = await child(id); return s?.pid && s; });
  const a = await ready('read');
  const b = await ready('wait');
  assert.equal((await call(a.id, 'whoami', {})).body.role, 'worker');
  const status = async () => (await call(owner.id, 'plan_status', {})).body;
  const pending = { text: '#say Из очереди', clientMessageId: 'queue-at-acceptance', deliveryMode: 'queue' };
  const messages = '/api/sessions/' + a.id + '/messages';
  assert.equal((await h.api('POST', messages, pending)).body.receipt.state, 'queued');
  const report = { status: 'done', summary: 'OK', attemptId: a.plan.attemptId, criteria: ['checked'] };
  assert.equal((await call(a.id, 'worker_done', report)).body.state, 'accepted');
  gate.release();
  await waitFor(async () => (await h.api('GET', '/api/sessions/' + a.id + '/delivery/' + pending.clientMessageId)).body.receipt.state === 'completed');
  assert.ok((await h.api('GET', messages)).body.some(m => m.kind === 'assistant' && m.text.includes('Из очереди')));
  const replay = await h.api('POST', messages, pending);
  assert.equal(replay.body.receipt.state, 'completed');
  assert.equal(replay.body.receipt.planDelivery, undefined);
  const send = async (s, intent) => {
    const url = '/api/sessions/' + s.id;
    const body = { text: '#say Ответ для ' + s.id, clientMessageId: 'direct-' + s.id, intent };
    const posted = await h.api('POST', url + '/messages', body);
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    assert.equal(posted.body.receipt.planDelivery, undefined);
    await waitFor(async () => (await h.api('GET', url + '/delivery/' + body.clientMessageId)).body.receipt.state === 'completed');
    assert.equal((await h.api('POST', url + '/messages', body)).body.receipt.id, posted.body.receipt.id);
    const rows = (await h.api('GET', url + '/messages')).body;
    assert.equal(rows.filter(m => m.text === body.text && m.from === 'user').length, 1);
    assert.ok(rows.some(m => m.kind === 'assistant' && m.turn > s.turnCount && m.text.includes('Ответ для ' + s.id)));
    const [run] = fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse)
      .filter(row => row.env.HARNESS_SESSION_ID === s.id && row.argv.some(arg => arg.includes(body.text)));
    assert.equal(run.argv[run.argv.indexOf('--approval-mode') + 1], 'plan');
    assert.doesNotMatch(run.argv[run.argv.indexOf('-p') + 1], /План принят|#await-local-report|#hang 30000/);
    assert.equal((await call(s.id, 'worker_done', { ...report, attemptId: s.plan.attemptId })).status, 403);
  };
  const accepted = await child('read');
  await send(accepted);
  assert.deepEqual((await child('read')).report, accepted.report);
  assert.deepEqual((await status()).nodes.map(n => n.state), ['accepted', 'running']);
  assert.equal((await call(a.id, 'send_message', { to: b.id, body: 'old assignment' })).status, 403);
  assert.equal((await h.api('POST', '/api/sessions/' + b.id + '/stop', {})).status, 200);
  await waitFor(async () => (await status()).nodes[1].state === 'cancelled');
  await send(b, 'conversation');
  const after = await status();
  assert.deepEqual(after.nodes.map(n => n.state), ['accepted', 'cancelled']);
  assert.equal(after.revision, submitted.body.revision);
});

test('team stop retires queued conversation mail, but a fresh message after restart gets its own reply', async t => {
  const tmp = tmpDir();
  const repo = makeRepo(path.join(tmp, 'repo'));
  const config = { defaultAgent: 'mock', workspaces: { repos: [repo] }, recovery: { autoResume: true },
    history: { adopt: false }, mcpServersFrom: null, agents: { mock: { modelsDiscovery: null } } };
  const h = await startTestServer(config);
  let reopened;
  t.after(async () => { await reopened?.close(); await h.close(); rmrf(tmp); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
  const workspaceId = (await state()).workspaces.find(w => w.path === repo).id;
  const submitted = await h.api('POST', '/api/agent/submit_plan', { nodes: [
    { id: 'check', goal: '#hang 30000', access: 'read', workspaceId, acceptance: ['checked'] },
  ] }, { 'x-harness-session': owner.id });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const child = async () => (await state()).sessions.find(s => s.parentId === owner.id && s.plan);
  const worker = await waitFor(async () => { const s = await child(); return s?.externalSessionId && s.pid && s; });
  const url = '/api/sessions/' + worker.id;
  const late = { text: 'Withdrawn before admission', clientMessageId: 'withdraw-before-post', deliveryMode: 'steer' };
  const withdrawn = await h.api('DELETE', url + '/delivery/' + late.clientMessageId);
  assert.equal(withdrawn.body.receipt.state, 'cancelled');
  const delayed = await h.api('POST', url + '/messages', late);
  assert.equal(delayed.status, 200, JSON.stringify(delayed.body));
  assert.deepEqual(delayed.body.receipt, withdrawn.body.receipt);
  const pending = { text: '#say Старый запрос', clientMessageId: 'before-stop', intent: 'conversation', deliveryMode: 'queue' };
  const queued = await h.api('POST', url + '/messages', pending);
  assert.equal(queued.body.receipt.state, 'queued');
  const stopTeam = revision => h.api('POST', '/api/sessions/' + owner.id + '/stop-team', { planId: submitted.body.id, revision });
  assert.equal((await stopTeam(submitted.body.revision + 1)).status, 409);
  assert.equal((await h.api('GET', url + '/delivery/before-stop')).body.receipt.state, 'queued');
  const stop = await stopTeam(submitted.body.revision);
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  await waitFor(async () => { const s = await child(); return s.status === 'stopped' && !s.stopping; });
  await h.srv.close();
  reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: config });
  const request = async (path, body) => {
    const r = await fetch(reopened.url + path, { method: body ? 'POST' : 'GET', headers: {
      'x-harness-token': reopened.token, 'content-type': 'application/json',
    }, body: body && JSON.stringify(body) });
    const value = await r.json();
    assert.equal(r.status, 200, JSON.stringify(value));
    return value;
  };
  const replay = await request(url + '/messages', pending);
  assert.deepEqual((await request(url + '/messages', late)).receipt, withdrawn.body.receipt);
  assert.equal(replay.receipt.id, queued.body.receipt.id);
  assert.equal(replay.receipt.state, 'not_received');
  const restored = (await request('/api/state')).sessions.find(s => s.id === worker.id);
  assert.deepEqual([restored.status, restored.queued, restored.turnCount], ['stopped', 0, worker.turnCount]);
  await request(url + '/messages', { text: '#say Новый ответ', clientMessageId: 'after-stop' });
  await waitFor(async () => (await request(url + '/delivery/after-stop')).receipt.state === 'completed');
  const rows = await request(url + '/messages');
  assert.ok(!rows.some(m => m.clientMessageId === late.clientMessageId));
  assert.deepEqual(rows.filter(m => m.text === pending.text).map(m => m.deliveryState), ['not_received']);
  assert.ok(!rows.some(m => m.kind === 'assistant' && m.text.includes('Старый запрос')));
  assert.ok(rows.some(m => m.kind === 'assistant' && m.turn === worker.turnCount + 1 && m.text.includes('Новый ответ')));
  const { sessions } = await request('/api/state');
  assert.equal(sessions.find(s => s.id === worker.id).externalSessionId, worker.externalSessionId);
  assert.equal(sessions.find(s => s.id === owner.id).orchestrationPlan.nodes[0].state, 'cancelled');

  // An older Runtime could inspect a completed, read-only follow-up as if
  // the worker still had the assignment, saving a false obsolete lease.
  await waitFor(async () => {
    const after = (await request('/api/state')).sessions.find(s => s.id === worker.id);
    return after.status === 'idle' && !after.pid && !after.turnClosing;
  });
  await reopened.close();
  const file = path.join(h.dataDir, 'db.json');
  const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
  const saved = prev.sessions.find(s => s.id === worker.id);
  assert.equal(saved.turnFlags.conversation, true);
  saved.workerLiveness = { state: 'unverifiable', reason: 'obsolete_lease', attemptId: 'earlier-attempt' };
  fs.writeFileSync(file, JSON.stringify(prev));
  reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: config });
  const unrelated = (await request('/api/state')).sessions.find(s => s.id === worker.id);
  assert.equal(unrelated.workerLiveness?.state, 'unverifiable');
  await reopened.close();
  saved.workerLiveness.attemptId = saved.plan.attemptId;
  fs.writeFileSync(file, JSON.stringify(prev));
  reopened = await startServer({ port: 0, dataDir: h.dataDir, configFile: h.configFile, configOverrides: config });
  const inspected = (await request('/api/state')).sessions.find(s => s.id === worker.id);
  assert.equal(inspected.turnCount, saved.turnCount);
  assert.equal(inspected.workerLiveness?.state, 'settled');
  await request(url + '/messages', { text: '#say Ещё одно уточнение', clientMessageId: 'legacy-followup' });
  await waitFor(async () => (await request(url + '/delivery/legacy-followup')).receipt.state === 'completed');
  const final = await request('/api/state');
  assert.equal(final.sessions.find(s => s.id === worker.id).turnCount, saved.turnCount + 1);
  assert.equal(final.sessions.find(s => s.id === owner.id).orchestrationPlan.nodes[0].state, 'cancelled');
});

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
  const priority = await post({ text: 'Уточни статус чтения', clientMessageId: 'running-worker-steer', deliveryMode: 'steer', intent: 'conversation' });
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
  const pending = { text: 'Queued immediately before acceptance', clientMessageId: 'queue-before-acceptance', deliveryMode: 'queue', intent: 'info' };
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
  const note = { text: 'Thanks for the evidence', clientMessageId: 'accepted-worker-info', intent: 'info' };
  const stored = await post(note);
  assert.equal(stored.status, 200);
  assert.equal(stored.body.receipt.state, 'completed');
  assert.equal(stored.body.receipt.planDelivery, 'note');
  assert.equal((await post(note)).body.receipt.id, stored.body.receipt.id);
  assert.equal((await post({ ...note, intent: undefined })).body.receipt.id, stored.body.receipt.id);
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
  const context = await waitFor(async () => {
    const { entries } = (await call(worker.id, 'read_chat_history', {})).body;
    return entries.some(m => m.text === follow.text) && entries;
  });
  assert.ok(!context.some(m => m.text === note.text || m.text === pending.text));
  assert.equal((await call(owner.id, 'plan_status', {})).body.nodes[0].state, 'accepted');
  const later = await call(owner.id, 'send_message', { to: worker.id, subtype: 'info', body: 'One more detail' });
  assert.equal(later.status, 200, JSON.stringify(later.body));
  await waitFor(async () => (await chat(worker.id)).turnCount === accepted.turnCount + 2 && !(await chat(worker.id)).queued);
  const revised = { text: 'Уточнение исходного требования', clientMessageId: 'accepted-worker-clarification', intent: 'clarification' };
  const rename = fs.renameSync;
  const dbPath = path.join(h.dataDir, 'db.json');
  const transcript = path.join(h.dataDir, 'transcripts', worker.id + '.json');
  const lateNote = { text: 'Note awaiting transcript storage', clientMessageId: 'late-note-storage', intent: 'info' };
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
  const direct = { text: '#say Ответ из старого чата', clientMessageId: 'direct-old-attempt' };
  const sent = await response('POST', oldChat, direct);
  assert.equal(sent.status, 200, await sent.text());
  await waitFor(async () => (await request('GET', oldChat)).some(m => m.kind === 'assistant' && m.text.includes('Ответ из старого чата')));
  const current = await request('POST', '/api/agent/plan_status', {}, { 'x-harness-session': owner.id });
  assert.notEqual(current.nodes[0].sessionId, worker.id);
  assert.equal(current.nodes[0].state, 'running');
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
  const sent = await call(a.id, 'send_message', { to: b.id, body: 'Что проверено?' });
  await received(b.id, a.id, 'Что проверено?');
  await call(b.id, 'send_message', { to: a.id, body: 'Проверены оба файла' });
  await received(a.id, b.id, 'Проверены оба файла');
  assert.equal((await post(b.id, 'Покажи вывод')).status, 200);
  await received(b.id, 'user', 'Покажи вывод');
  assert.ok((await call(owner.id, 'plan_status', {})).nodes.every(n => n.state === 'accepted'));
  const receipt = sent.receipt.clientMessageId;
  const transcript = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const locate = (id, peer, key = receipt) => h.api('GET', '/api/sessions/' + id + '/peer-message?peer=' + peer + '&receipt=' + key);
  const outgoing = (await transcript(a.id)).find(m => m.outgoingMessage?.receiptId === receipt);
  const incoming = (await transcript(b.id)).find(m => m.clientMessageId === receipt);
  assert.ok(outgoing && incoming);
  assert.deepEqual((await locate(b.id, a.id)).body, { messageId: incoming.id });
  assert.deepEqual((await locate(a.id, b.id)).body, { messageId: outgoing.id });
  assert.equal((await locate(b.id, owner.id)).status, 404);
  assert.equal((await locate(owner.id, b.id)).status, 404);
  assert.equal((await locate(a.id, b.id, 'agent-' + '0'.repeat(40))).status, 404);
  assert.doesNotMatch(JSON.stringify(await transcript(owner.id)), /Что проверено|Проверены оба файла/);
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
  // A liveness sample can race the first event or Stop. An independent
  // conversation has a real process but no rights over the old assignment.
  const live = await call(owner.id, 'worker_inspect', { session_id: a.id });
  assert.equal(live.liveness?.state, 'verified_running', JSON.stringify(live.liveness));
  const stop = await h.api('POST', '/api/sessions/' + a.id + '/stop', {});
  assert.equal(stop.status, 200);
  await waitFor(async () => (await child('author')).status === 'stopped');
  const mail = await h.api('POST', '/api/agent/send_message', { to: a.id, body: 'Do not wake' }, { 'x-harness-session': owner.id });
  assert.equal(mail.status, 409);
  const resume = await again('Explain the final result', 'manual-resume');
  assert.equal(resume.status, 200, JSON.stringify(resume.body));
  await received(a.id, 'user', 'Explain the final result');
  await waitFor(async () => { const w = await child('author'); return !w.pid && !w.turnClosing && w.status === 'idle'; });
  const finished = await call(owner.id, 'worker_inspect', { session_id: a.id });
  assert.equal(finished.liveness?.state, 'settled', JSON.stringify(finished.liveness));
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

test('after restart a retired plan, helper and ordinary reviewer answer only in their own chats', async t => {
  const tmp = tmpDir();
  const cwd = makeRepo(path.join(tmp, 'project'));
  const workspaceId = 'w_test';
  const row = { kind: 'chat', agent: 'mock', launcherId: 'mock', status: 'done', cwd, workspaceId, queue: [],
    turnCount: 1, lastActivityAt: Date.now(), createdAt: Date.now(), parentId: 's_parent', role: 'worker',
    report: { status: 'done', turn: 1, summary: 'old result' } };
  const node = { id: 'read', sessionId: 's_old', attemptId: 'old', attemptRevision: 1, access: 'read', workspaceId, state: 'failed' };
  const plan = { planId: 'prior', nodeId: node.id, attemptId: node.attemptId, revision: 1, access: 'read' };
  const closedTeamPlans = { prior: { plan: { id: 'prior', revision: 1, owner: 's_parent', settledAt: Date.now(),
    nodes: [node, { ...node, id: 'unsafe', sessionId: 's_unsafe', attemptId: 'unsafe', unknown: true }] } } };
  const file = path.join(tmp, 'db.json');
  fs.writeFileSync(file, JSON.stringify({ closedTeamPlans, workspaces: [{ id: workspaceId, path: cwd, isGit: true }], sessions: [
    { ...row, id: 's_parent', role: 'solo', parentId: null, report: null },
    { ...row, id: 's_old', plan, status: 'stopped' },
    { ...row, id: 's_helper', ephemeral: true },
    { ...row, id: 's_reviewer', role: 'reviewer', parentId: 's_old', readOnly: true },
    { ...row, id: 's_unsafe', plan: { ...plan, nodeId: 'unsafe', attemptId: 'unsafe' } },
    { ...row, id: 's_foreign', plan },
    { ...row, id: 's_missing', plan: { ...plan, planId: 'missing' } },
    { ...row, id: 's_archived', archived: true },
    { ...row, id: 's_cli', origin: 'cli', externalSessionId: 'external' },
  ].map(s => ({ ...s, settingsPath: path.join(tmp, 'runs', s.id, 'settings.json') })) }));
  const srv = await startServer({ port: 0, dataDir: tmp, configFile: fixtureConfig(tmp), configOverrides: {
    defaultAgent: 'mock', mcpServersFrom: null, history: { adopt: false }, workspaces: { repos: [cwd] },
    agents: { mock: { modelsDiscovery: null, env: { MOCK_AGENT_STATE_DIR: tmp } } },
  } });
  t.after(async () => { await srv.close(); rmrf(tmp); });
  const api = (path, body, id) => fetch(srv.url + '/api/' + path, { method: body ? 'POST' : 'GET', headers: {
    'x-harness-token': srv.token, 'content-type': 'application/json', ...(id && { 'x-harness-session': id }),
  }, body: body && JSON.stringify(body) });
  const post = id => api('sessions/' + id + '/messages', { text: '#say Ответ для ' + id, clientMessageId: 'msg-' + id });
  for (const id of ['s_old', 's_helper', 's_reviewer']) {
    const sent = await post(id);
    assert.equal(sent.status, 200, await sent.text());
    await waitFor(async () => (await (await api('sessions/' + id + '/messages')).json()).some(m =>
      m.kind === 'assistant' && m.turn === 2 && m.text.includes('Ответ для ' + id)), { what: 'reply in ' + id });
    assert.equal((await (await api('agent/whoami', {}, id)).json()).role, 'solo');
    assert.equal((await api('agent/worker_done', { status: 'done', summary: 'replacement' }, id)).status, 403);
  }
  for (const id of ['s_unsafe', 's_foreign', 's_missing', 's_archived']) assert.equal((await post(id)).status, 409, id);
  assert.equal((await (await post('s_cli')).json()).wait, 'cli_ownership');
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(snapshot.closedTeamPlans, closedTeamPlans);
  for (const s of snapshot.sessions) {
    if (s.parentId) assert.deepEqual(s.report, row.report);
    assert.equal(s.turnCount, ['s_old', 's_helper', 's_reviewer'].includes(s.id) ? 2 : 1, s.id);
  }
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
  const srv = await startServer({ port: 0, dataDir: tmp, configFile: fixtureConfig(tmp), configOverrides: {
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
