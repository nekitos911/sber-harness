import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

if (process.env.SYNTHETIC_WAKE_LOG) {
  const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  createInterface({ input: process.stdin }).on('line', async line => {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    if (method === 'session/new' || method === 'session/load') return send({ id, result: { sessionId: params.sessionId ?? randomUUID() } });
    if (method !== 'session/prompt') return;
    const text = params.prompt[0].text;
    const initial = text.includes('Initial synthetic wake request');
    fs.appendFileSync(process.env.SYNTHETIC_WAKE_LOG, JSON.stringify({
      sessionId: params.sessionId, initial, bytes: Buffer.byteLength(text), nudge: text.includes('Ты закончил ход тем, что ждёшь'),
    }) + '\n');
    if (initial) {
      while (!fs.existsSync(process.env.SYNTHETIC_WAKE_LOG + '.release')) await delay(20);
    }
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting for CI.' },
    } } });
    send({ id, result: { stopReason: 'end_turn' } });
  });
} else {
  const { makeRepo, rmrf, startTestServer, tmpDir, waitFor } = await import('./helpers.js');

  test('synthetic ACP wait nudge respects current completion, unfinished work and Stop', async t => {
    const root = tmpDir();
    const log = path.join(root, 'prompts.jsonl');
    const shim = path.join(root, 'provider.cmd');
    fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
    const h = await startTestServer({ chat: { waitNudgeMin: 0.012 }, agents: { synthetic: {
      launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: fileURLToPath(import.meta.url),
      isolatedHome: true, transport: 'acp', spawnGapMs: 0, modelsDiscovery: null, userHooks: false,
      userSettingsPath: path.join(root, 'absent-settings.json'), env: { SYNTHETIC_WAKE_LOG: log },
    } } });
    t.after(async () => { fs.closeSync(fs.openSync(log + '.release', 'a')); await h.close(); rmrf(root); });
    const events = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    const state = async id => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
    const start = async label => {
      const { status, body } = await h.api('POST', '/api/sessions', {
        kind: 'chat', agent: 'synthetic', cwd: root, prompt: 'Initial synthetic wake request ' + label,
      });
      assert.equal(status, 200, JSON.stringify(body));
      return body.id;
    };
    const finished = await start('finished');
    const unfinished = await start('unfinished');
    const stopped = await start('stop');
    const promptId = async id => waitFor(async () => {
      const s = await state(id);
      return events().find(e => e.initial && e.sessionId === s.externalSessionId)?.sessionId;
    }, { what: 'initial ACP prompt for ' + id });
    const [finishedAcp, unfinishedAcp, stoppedAcp] = await Promise.all([finished, unfinished, stopped].map(promptId));
    const report = await h.api('POST', '/api/agent/worker_done', { status: 'done', summary: 'Synthetic result verified' },
      { 'x-harness-session': finished });
    assert.equal(report.status, 200, JSON.stringify(report.body));
    assert.equal(report.body.ok, true);
    assert.equal((await h.api('POST', '/api/sessions/' + stopped + '/stop', {})).status, 200);
    fs.writeFileSync(log + '.release', '');
    await waitFor(() => events().filter(e => e.sessionId === unfinishedAcp && e.nudge).length === 3);
    await delay(900);
    const metrics = Object.fromEntries(Object.entries({ finishedAcp, unfinishedAcp, stoppedAcp }).map(([label, id]) =>
      [label, events().filter(e => e.sessionId === id && e.nudge).map(e => e.bytes)]));
    t.diagnostic('Synthetic ACP nudge prompt bytes ' + JSON.stringify(metrics));
    assert.equal((await state(finished)).report.summary, 'Synthetic result verified');
    assert.equal((await state(finished)).status, 'done');
    assert.equal((await state(stopped)).status, 'stopped');
    assert.deepEqual(metrics, { finishedAcp: [], unfinishedAcp: [613, 613, 613], stoppedAcp: [] });

    const later = await h.api('POST', '/api/sessions/' + finished + '/messages', {
      text: 'New synthetic request', clientMessageId: 'new-synthetic-request',
    });
    assert.equal(later.status, 200);
    await waitFor(() => events().some(e => e.sessionId === finishedAcp && e.nudge),
      { what: 'normal wait nudge after a new request' });
    assert.equal((await state(finished)).report?.turn, 1, 'old receipt stays in history');
  });

  test('synthetic final read node gives the coordinator distinct receipts for report and plan outcome', async t => {
    const root = tmpDir();
    const repo = makeRepo(path.join(root, 'project'));
    const calls = path.join(root, 'calls.jsonl');
    const h = await startTestServer({ workspaces: { root, repos: [] }, agents: { mock: { spawnGapMs: 0, env: { MOCK_AGENT_ARGV_FILE: calls } } } });
    t.after(async () => { await h.close(); rmrf(root); });
    const workspaceId = (await h.api('POST', '/api/workspaces', { path: repo })).body.id;
    for (const [mode, directive, expected, count] of [
      ['success', '#done synthetic evidence', 'accepted', 1],
      ['failure', '#fail', 'failed', 2],
      ['no-report', '#say synthetic output only', 'blocked', 2],
    ]) {
      const { body: owner } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo });
      const submit = await h.api('POST', '/api/agent/submit_plan', {
        nodes: [{ id: 'reader', workspaceId, access: 'read', goal: 'Read evidence\n' + directive, acceptance: ['checked'] }],
      }, { 'x-harness-session': owner.id });
      assert.equal(submit.status, 200, JSON.stringify(submit.body));
      const state = id => h.api('GET', '/api/state').then(({ body }) => body.sessions.find(s => s.id === id));
      const messages = () => h.api('GET', '/api/sessions/' + owner.id + '/messages').then(({ body }) => body);
      const summaryId = 'plan-summary-' + submit.body.id + '-1';
      const result = await waitFor(async () => {
        const chat = await state(owner.id);
        const node = chat.orchestrationPlan?.nodes[0];
        const rows = (await messages()).filter(m => m.clientMessageId === summaryId ||
          m.clientMessageId && m.from === node?.sessionId);
        if (node?.state === expected && rows.length === count && !chat.queued && !chat.turnClosing && chat.status === 'idle') {
          return { rows, node };
        }
      }, { what: mode + ' coordinator receipts' });
      assert.equal(new Set(result.rows.map(m => m.clientMessageId)).size, count);
      const summary = result.rows.find(m => m.clientMessageId === summaryId);
      assert.match(summary.text, new RegExp('reader: ' + expected));
      if (mode === 'success') {
        const prompts = fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
          .filter(row => row.env.HARNESS_SESSION_ID === owner.id).map(row => row.argv[row.argv.indexOf('-p') + 1]);
        assert.equal(prompts.length, 1);
        assert.match(prompts[0], /synthetic evidence/);
        assert.match(prompts[0], /уже приняты/);
        assert.equal(summary.planTasks[0].summary, 'synthetic evidence');
      }
      if (mode === 'failure') assert.match(result.rows.find(m => m.from === result.node.sessionId).text, /mock failure/);
      if (mode === 'no-report') assert.match(result.rows.find(m => m.from === result.node.sessionId).text, /без worker_done/);
      const turns = new Set(result.rows.map(m => m.turn));
      assert.ok(turns.size >= 1 && turns.size <= count);
      t.diagnostic('Synthetic plan ' + mode + ' coordinator turns: ' + turns.size +
        ', transcript receipt bytes: ' + result.rows.map(m => Buffer.byteLength(m.text)).join(', '));
    }
  });

  test('synthetic restart between worker failure mail and plan summary preserves both receipts', async t => {
    const { createStore } = await import('../server/store.js');
    const { createSessions } = await import('../server/sessions.js');
    const { createTasks } = await import('../server/tasks.js');
    const { createOrchestration } = await import('../server/orchestration.js');
    const { mailId } = await import('../server/orchestration-mail.js');
    const root = tmpDir();
    const reportId = mailId('reader', 1, 'report', 'owner');
    const summaryId = 'plan-summary-synthetic-plan-1';
    const config = { root, agents: { mock: { launcher: 'mock' } }, orchestration: {}, git: {} };
    const open = () => {
      const store = createStore(root);
      const bus = { send() {} };
      const sessions = createSessions({ store, config, bus });
      sessions.pauseExecution(true);
      const tasks = createTasks({ store, bus });
      const orch = createOrchestration({ config, store, sessions, tasks, bus });
      return { store, sessions, orch, async close() { orch.closeWaits(); await sessions.close(); store.close(); } };
    };
    let runtime = open();
    t.after(async () => { await runtime.close(); rmrf(root); });
    await runtime.sessions.hooks.reconcilePlanRecovery();
    const fields = { kind: 'chat', agent: 'mock', cwd: root, status: 'idle', turnCount: 1 };
    const node = { id: 'read', goal: 'Read evidence', access: 'read', acceptance: ['checked'], dependencies: [],
      sessionId: 'reader', attemptId: 'synthetic-attempt', attemptRevision: 1, state: 'running' };
    const plan = { id: 'synthetic-plan', revision: 1, owner: 'owner', nodes: [node] };
    runtime.store.db.orchestrationPlans[plan.id] = plan;
    runtime.store.db.sessions.push(
      { ...fields, id: 'owner', title: 'Owner', role: 'coordinator', queue: [] },
      { ...fields, id: 'reader', title: 'Reader', role: 'worker', queue: [], parentId: 'owner',
        plan: { planId: plan.id, nodeId: node.id, revision: 1, attemptId: node.attemptId, access: 'read' } },
    );
    const deliver = runtime.sessions.deliver;
    runtime.sessions.deliver = (id, args) => {
      if (args.internalDeliveryId === summaryId) throw Error('Synthetic loss before accepting plan summary');
      return deliver(id, args);
    };
    const result = await runtime.orch.call('worker_done', {
      status: 'failed', summary: 'Synthetic read was refused', attemptId: node.attemptId,
    }, 'reader');
    assert.equal(result.ok, true);
    await waitFor(() => plan.settledAt);
    const receipt = id => runtime.sessions.readDelivery('owner', id)?.receipt;
    const first = receipt(reportId);
    assert.equal(first?.state, 'queued');
    assert.equal(receipt(summaryId), undefined);
    await runtime.close();
    runtime = open();
    await runtime.sessions.hooks.reconcilePlanRecovery();
    assert.deepEqual(receipt(reportId), first);
    assert.equal(receipt(summaryId)?.state, 'queued');
    assert.deepEqual(runtime.sessions.find('owner').queue.map(item => item.clientMessageId), [reportId, summaryId]);
    assert.ok(runtime.sessions.find('owner').queue.every(item => item.text.includes('Synthetic read was refused')));
    const recovered = receipt(summaryId);
    await runtime.close();
    runtime = open();
    await runtime.sessions.hooks.reconcilePlanRecovery();
    assert.deepEqual(receipt(summaryId), recovered);
    assert.deepEqual(runtime.sessions.find('owner').queue.map(item => item.clientMessageId), [reportId, summaryId]);
  });
}
