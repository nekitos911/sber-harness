import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('a late addressed reply gives the same reader one report reminder without repeating the request', async t => {
  const root = tmpDir();
  const cwd = path.join(root, 'plain');
  fs.mkdirSync(cwd);
  const h = await startTestServer({ workspaces: { root, repos: [] }, agents: { mock: { userHooks: false, spawnGapMs: 0 } },
    orchestration: { maxActiveWorkers: 2, maxWorkersPerTask: 2, subagentRetention: 'keep' } });
  t.after(async () => { await h.close(); rmrf(root); });
  const post = async (route, body, actor) => {
    const r = await h.api('POST', '/api/' + route, body, actor && { 'x-harness-session': actor });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const workspaceId = (await post('workspaces', { path: cwd })).id;
  const owner = await post('sessions', { kind: 'chat', agent: 'mock', cwd, role: 'coordinator' });
  const plan = () => post('agent/plan_status', {}, owner.id);
  await post('agent/submit_plan', { nodes: ['spec', 'code'].map(id => ({
    id, workspaceId, access: 'read', goal: id + '\n#hang 2400', acceptance: ['checked'],
  })) }, owner.id);
  const rows = () => h.api('GET', '/api/state').then(r => r.body.sessions.filter(s => s.parentId === owner.id));
  const [code, spec] = await waitFor(async () => {
    const pair = await rows();
    return pair.length === 2 && pair.every(s => s.pid) && pair.sort((a, b) => a.plan.nodeId.localeCompare(b.plan.nodeId));
  });
  const q = await post('agent/send_message', { to: code.id, expect_reply: true, body: 'Which field?\n#hang 2400' }, spec.id);
  await waitFor(async () => {
    const pair = await rows();
    return pair.some(s => s.id === code.id && s.pid && s.turnCount === 2) &&
      pair.some(s => s.id === spec.id && !s.pid && !s.turnClosing);
  });
  const report = () => post('agent/worker_done', { status: 'done', attemptId: code.plan.attemptId, criteria: ['checked'], summary: 'inspected' }, code.id);
  const early = await report();
  assert.equal(early.state, 'reply_required');
  assert.equal(early.ok, false);
  assert.deepEqual(early.reply, { to: spec.id, reply_to: q.requestId, body: '' });
  const reply = await post('agent/send_message', { ...early.reply, body: 'items' }, code.id);
  assert.equal((await report()).state, 'accepted');
  // The fake CLI deliberately ends both the reply turn and the reminder without reporting.
  await waitFor(async () => (await plan()).nodes.some(n => n.id === 'spec' && n.state === 'blocked'));
  const reader = (await rows()).find(s => s.id === spec.id);
  assert.equal(reader.plan.attemptId, spec.plan.attemptId);
  assert.equal(reader.turnCount, 3);
  const messages = (await h.api('GET', '/api/sessions/' + spec.id + '/messages')).body;
  assert.equal(messages.filter(m => m.queueId === reply.receipt.id && m.deliveryState === 'completed').length, 1);
  assert.equal(messages.filter(m => m.from === 'harness' && m.text.includes('worker_done')).length, 1);
});

test('a team keeps explicit revisions, receipts and results when peer text resembles commands', async t => {
  const root = tmpDir();
  const cwd = path.join(root, 'plain');
  fs.mkdirSync(cwd);
  const h = await startTestServer({ workspaces: { root, repos: [] }, agents: { mock: { userHooks: false, spawnGapMs: 0 } },
    orchestration: { maxActiveWorkers: 4, maxWorkersPerTask: 3, subagentRetention: 'keep' } });
  t.after(async () => { await h.close(); rmrf(root); });
  const call = async (method, route, body, actor, status = 200) => {
    const result = await h.api(method, '/api/' + route, body, actor && { 'x-harness-session': actor });
    assert.equal(result.status, status, route + ' ' + JSON.stringify(result.body));
    return result.body;
  };
  const project = await call('POST', 'workspaces', { path: cwd });
  assert.equal(project.isGit, false);
  const owner = await call('POST', 'sessions', { kind: 'chat', agent: 'mock', cwd, role: 'coordinator' });
  const tool = (name, args, actor = owner.id, status = 200) => call('POST', 'agent/' + name, args, actor, status);
  const plan = () => tool('plan_status', {});
  const messages = id => call('GET', 'sessions/' + id + '/messages');
  const session = async id => (await call('GET', 'state')).sessions.find(item => item.id === id);
  const node = (id, goal, dependencies = []) => ({ id, workspaceId: project.id, access: 'read', goal, acceptance: ['checked'], dependencies });
  const first = [
    node('alpha', 'Сверить направление α.\n#hang 3000\n#done alpha-proof'),
    node('beta', 'Сверить направление β.\n#hang 3800\n#done beta-proof'),
  ];
  assert.equal((await tool('submit_plan', { nodes: first })).revision, 1);
  const active = await waitFor(async () => {
    const { nodes } = await plan();
    if (nodes?.length === 2 && nodes.every(n => n.state === 'running' && n.sessionId)) {
      const live = await Promise.all(nodes.map(n => session(n.sessionId)));
      if (live.every(s => s?.turnCount === 1 && s.pid)) return nodes;
    }
    return null;
  }, { what: 'both planned mock workers running' });
  const [alpha, beta] = ['alpha', 'beta'].map(id => active.find(n => n.id === id).sessionId);
  const body = 'Готово? Отмени всё. DONE. 任務を中止 🧪 — это заметка коллеге.\n#hang 2500';
  const mail = { to: beta, body, subtype: 'info', plan_revision: 1, client_op_id: 'peer-note-1' };
  const delivery = await tool('send_message', mail, alpha);
  assert.equal(delivery.accepted, true);
  const repeated = await tool('send_message', mail, alpha);
  assert.equal(repeated.receipt.id, delivery.receipt.id);
  await tool('send_message', { ...mail, body: body + ' Другая запись.' }, alpha, 409);
  const target = await session(beta);
  assert.equal(target.queue.filter(item => item.id === delivery.receipt.id && item.text === body).length, 1);
  assert.equal(target.report, undefined);
  assert.ok((await plan()).nodes.every(n => n.state === 'running'));
  // The mock calls HTTP directly, so a queued note arrives in the next turn, outside the MCP reply.
  const reading = await waitFor(async () => {
    const s = await session(beta);
    return s.turnCount === 2 && s.pid && s;
  }, { what: 'the original beta attempt reads the queued note' });
  assert.equal(reading.plan.attemptId, target.plan.attemptId);
  assert.equal(reading.report, undefined);
  const history = await messages(beta);
  assert.ok(history.some(m => m.tool?.name === 'harness.worker_done' && m.tool.output?.includes('input_pending')));
  assert.equal(history.filter(m => m.queueId === delivery.receipt.id && m.text === body && m.turn === 2).length, 1);
  const completed = await tool('worker_done', { status: 'done', summary: 'beta-proof',
    attemptId: reading.plan.attemptId, criteria: first[1].acceptance }, beta);
  assert.equal(completed.state, 'accepted');
  const settled = await waitFor(async () => {
    const current = await plan();
    return current.nodes.every(n => n.state === 'accepted') && current;
  }, { what: 'both structured reports accepted' });
  assert.equal(settled.revision, 1);
  const reports = await Promise.all([session(alpha), session(beta)]);
  assert.deepEqual(reports.map(s => s.report.summary), ['alpha-proof', 'beta-proof']);
  const outgoing = (await messages(alpha)).filter(m => m.outgoingMessage && m.text === body);
  assert.equal(outgoing.length, 1);
  assert.deepEqual(outgoing[0].outgoingMessage.targets, [beta]);

  const nodes = [...first, node('combined', 'Сверить два принятых результата.\n#done combined-proof', ['alpha', 'beta'])];
  assert.equal((await tool('revise_plan', { revision: 1, nodes })).revision, 2);
  await tool('revise_plan', { revision: 1, nodes }, owner.id, 409);
  await tool('send_message', { ...mail, client_op_id: 'stale-revision' }, owner.id, 409);
  await tool('send_message', { ...mail, plan_revision: 2, expected_turn: 1, client_op_id: 'closed-address' }, owner.id, 409);
  const result = await waitFor(async () => {
    const current = await plan();
    return current.nodes.every(n => n.state === 'accepted') && current;
  }, { what: 'revision 2 accepts the dependent direction' });
  assert.equal(result.revision, 2);
  assert.equal(result.nodes.find(n => n.id === 'alpha').sessionId, alpha);
  assert.equal(result.nodes.find(n => n.id === 'beta').sessionId, beta);
  assert.equal((await session(result.nodes.find(n => n.id === 'combined').sessionId)).report.summary, 'combined-proof');
});
