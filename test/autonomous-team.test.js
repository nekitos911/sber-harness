import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function run(t, scenario, prompt, acpMaxWarm) {
  const temp = tmpDir();
  const root = path.join(temp, 'projects');
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  const count = ['batch', 'lost', 'unknown'].includes(scenario) ? 8 : 1;
  const repos = Array.from({ length: count }, (_, i) => makeRepo(path.join(root, 'project' + i)));
  const shim = path.join(temp, 'provider.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const log = path.join(temp, 'evidence.jsonl');
  const events = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const h = await startTestServer({ workspaces: { root, repos }, defaultAgent: 'synthetic',
    orchestration: { strategy: 'adaptive', maxActiveWorkers: 3, maxWorkersPerTask: 2 },
    agents: { synthetic: { launcher: 'gigacode', command: shim, node: process.execPath, isolatedHome: true,
      cliEntry: fileURLToPath(new URL('./fixtures/acp-scratch-flow.mjs', import.meta.url)), modelsDiscovery: null,
      transport: 'acp', approvalMode: 'auto', approvalModes: ['auto', 'default', 'plan'], spawnGapMs: 0,
      ...(acpMaxWarm != null && { acpMaxWarm }),
      userHooks: false, userSettingsPath: path.join(temp, 'fixture.json'),
      settings: { agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } } },
      env: { MOCK_FLOW_LOG: log, MOCK_TEAM_CASE: scenario,
        ...(acpMaxWarm === 0 && { MOCK_CHECKPOINT_GATE: log + '.release' }) } } } });
  t.after(async () => { await h.close(); rmrf(temp); });
  const { status, body } = await h.api('POST', '/api/sessions', {
    kind: 'chat', agent: 'synthetic', cwd: root, approvalMode: 'auto', prompt,
  });
  assert.equal(status, 200, JSON.stringify(body.error));
  if (acpMaxWarm === 0) {
    const event = await waitFor(() => events().find(e => e.event === 'checkpoint'), { what: 'first checkpoint' });
    const { instanceId } = (await h.api('GET', '/api/runtime/status')).body;
    assert.equal((await h.api('POST', '/api/runtime/pause', { instanceId })).status, 200);
    fs.writeFileSync(log + '.release', '');
    await waitFor(async () => (await h.api('GET', '/api/state')).body.sessions.some(s =>
      s.externalSessionId === event.sessionId && !s.warm && s.queued), { what: 'unloaded worker with queued progress' });
    assert.equal((await h.api('POST', '/api/runtime/resume', { instanceId })).status, 200);
  }
  const history = async id => (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  let latest;
  try {
    await waitFor(async () => {
      latest = (await h.api('GET', '/api/state')).body.sessions;
      const lead = latest.find(s => s.id === body.id);
      const current = events();
      if (latest.some(s => s.openQuestionCount || s.waitingFor === 'permission' ||
          s.status === 'error' && !(current.some(e => e.event === 'lost' && s.plan?.attemptId === e.attempt) &&
            !s.pid && !s.report))) throw Error('unexpected stop');
      if (current.some(e => e.event === 'error')) throw Error('bridge rejected the request');
      if (!lead.orchestrationPlan) return false;
      const plan = lead.orchestrationPlan;
      if (scenario === 'unknown' && current.filter(e => e.event === 'lost').length === 2) {
        const held = plan.nodes.filter(n => n.id === 'service0' || n.id === 'service3');
        if (held.every(n => latest.find(s => s.id === n.sessionId)?.acpRecovery)) {
          assert.ok(held.every(n => n.state === 'recovering' && n.recovery === 'unknown'));
          return plan.nodes.filter(n => n.state === 'accepted').length === 6;
        }
      }
      if (plan.nodes.every(n => n.state === 'blocked')) throw Error('all nodes blocked');
      if (scenario !== 'stalled' && plan.nodes.some(n => n.id === 'api' && ['failed', 'blocked'].includes(n.state))) throw Error('lost checkpoint');
      return plan.nodes.every(n => n.state === 'accepted') && lead.status !== 'running' && !lead.queued &&
        (await history(lead.id)).some(m => m.kind === 'assistant' && m.text.includes('Результаты сверены'));
    }, { what: 'autonomous ' + scenario, timeout: 50000 });
  } catch (error) {
    const states = latest.map(s => [s.plan?.nodeId ?? s.role, s.status, s.turnCount]);
    const issues = [];
    for (const s of latest.filter(s => s.status === 'error')) {
      const row = (await history(s.id)).findLast(m => m.kind === 'error');
      issues.push(row?.text?.slice(0, 170));
    }
    const plan = latest.find(s => s.id === body.id)?.orchestrationPlan;
    assert.fail(JSON.stringify({ problem: error.message, issues, states,
      nodes: plan?.nodes.map(n => [n.id, n.state, n.waitReason, n.reason]), events: events().slice(-15) }));
  }
  if (process.env.MEASURE_TEAM_PROMPTS) console.log('fixture sizes', scenario, events().filter(e => e.event === 'prompt'));
  const lead = latest.find(s => s.id === body.id);
  const humans = (await history(body.id)).filter(m => m.kind === 'user' && m.from === 'user');
  assert.equal(humans.length, 1);
  assert.equal(humans[0].text, prompt);
  assert.equal(lead.workRoute.executionMode, 'team');
  assert.equal(events().filter(e => e.event === 'accepted-plan').length, 1);
  assert.ok(latest.every(s => !s.waitingFor && !s.openQuestionCount));
  return { root, lead, events: events(), sessions: latest, api: h.api };
}

test('one user prompt dispatches eight projects, retries only a failed attempt and finishes the dependent review', async t => {
  const { root, lead, events } = await run(t, 'batch', 'Выполни одинаковую задачу во всех сервисах и собери общий отчёт.');
  assert.equal(lead.orchestrationPlan.nodes.length, 9);
  assert.equal(lead.orchestrationPlan.revision, 2);
  assert.equal(events.filter(e => e.event === 'saved').length, 8);
  assert.deepEqual(events.filter(e => e.event === 'retry').map(e => e.retried), [['service3']]);
  assert.equal(events.find(e => e.event === 'reviewed').sources.length, 8);
  for (let i = 0; i < 8; i++) {
    assert.equal(fs.readFileSync(path.join(root, 'reports/service' + i + '/result.txt'), 'utf8'), 'checked service' + i);
  }
});

test('one request survives a lost ACP worker after reads, keeping the other seven services and their progress', async t => {
  const { root, lead, events, sessions, api } = await run(t, 'lost', 'Распредели восемь сервисов между исполнителями и проверь общий результат.');
  const lost = events.filter(e => e.event === 'lost');
  assert.equal(lost.length, 1);
  assert.deepEqual(events.filter(e => e.event === 'retry').map(e => e.retried), [['service3']]);
  assert.equal(lead.orchestrationPlan.revision, 2);
  assert.equal(lead.orchestrationPlan.nodes.length, 9);
  const member = key => sessions.find(s => s.id === lead.orchestrationPlan.nodes.find(n => n.id === key).sessionId);
  const replacement = member('service3');
  assert.notEqual(replacement.plan.attemptId, lost[0].attempt);
  const previous = sessions.find(s => s.plan?.attemptId === lost[0].attempt);
  assert.equal(previous.turnCount, 1);
  assert.notEqual(replacement.id, previous.id);
  assert.equal(previous.workerLiveness.attemptId, lost[0].attempt);
  assert.ok(['owned_process_exited', 'obsolete_lease'].includes(previous.workerLiveness.reason));
  const stale = await api('POST', '/api/agent/worker_done', { status: 'done', summary: 'Запоздалый отчёт',
    attemptId: lost[0].attempt, criteria: ['Готов результат service3'] }, { 'x-harness-session': previous.id });
  assert.equal(stale.status, 409, JSON.stringify(stale.body));
  const current = (await api('GET', '/api/state')).body.sessions.find(s => s.id === lead.id).orchestrationPlan;
  assert.deepEqual(current.nodes, lead.orchestrationPlan.nodes);
  const keys = Array.from({ length: 8 }, (_, i) => 'service' + i);
  assert.deepEqual(events.filter(e => e.event === 'reviewed').map(e => e.sources), [keys]);
  assert.deepEqual(events.filter(e => e.event === 'saved').map(e => e.key).sort(), keys);
  for (const key of keys) {
    const parts = events.filter(e => e.event === 'checkpoint' && e.key === key);
    assert.deepEqual(parts.map(e => e.part), [1, 2, 3]);
    assert.ok(parts.every(e => e.attempt === member(key).plan.attemptId));
    assert.equal(fs.readFileSync(path.join(root, 'reports', key, 'result.txt'), 'utf8'), 'checked ' + key);
  }
});

test('two interrupted uncertain workers keep their claims but leave slots for six independent projects', async t => {
  const { root, lead, events, api } = await run(t, 'unknown', 'Проверь все сервисы и собери общий отчёт.');
  assert.equal(lead.orchestrationPlan.revision, 1);
  assert.deepEqual(events.filter(e => e.event === 'lost').map(e => e.key).sort(), ['service0', 'service3']);
  assert.equal(events.filter(e => ['reviewed', 'retry'].includes(e.event)).length, 0);
  const status = (await api('POST', '/api/agent/plan_status', {}, { 'x-harness-session': lead.id })).body;
  assert.equal(status.nodes.find(n => n.id === 'verify').state, 'pending');
  for (const id of ['service0', 'service3']) {
    const node = status.nodes.find(n => n.id === id);
    assert.equal(node.recovery, 'unknown');
    assert.equal(node.retryable, false);
  }
  assert.equal(fs.readFileSync(path.join(root, 'reports/service3/part-1.txt'), 'utf8'), 'partial');
});

test('rereading an old checkpoint does not renew a worker indefinitely or discard independent work', async t => {
  const { lead, events } = await run(t, 'stalled', 'Подготовь проект решения по импорту. Разработай API и интерфейс.');
  const stops = events.filter(e => e.event === 'stalled');
  assert.equal(stops.length, 2);
  assert.equal(stops[0].version, stops[1].version);
  assert.equal(events.find(e => e.event === 'resumed').version, stops[0].version);
  assert.deepEqual(events.filter(e => e.event === 'retry').map(e => e.retried), [['api']]);
  assert.equal(lead.orchestrationPlan.revision, 2);
  for (const id of ['api', 'ui', 'data', 'assemble']) assert.equal(events.filter(e => e.event === 'saved' && e.key === id).length, 1);
});

for (const cold of [false, true]) test('one large request keeps a worker making measured progress across limits and joins its dependencies' +
    (cold ? ' after unloading' : ' on a warm session'), async t => {
  const { lead, events, sessions } = await run(t, 'feature',
    'Подготовь проект решения по импорту.\n1. Разработай API загрузки.\n2. Разработай интерфейс статусов.\n3. Проверь интеграцию.', cold ? 0 : 6);
  assert.equal(lead.orchestrationPlan.nodes.length, 5);
  assert.equal(lead.orchestrationPlan.revision, 1);
  const checkpoints = events.filter(e => e.event === 'checkpoint');
  assert.deepEqual(checkpoints.map(e => e.part), [1, 2, 3]);
  assert.equal(new Set(checkpoints.map(e => e.attempt)).size, 1);
  const prompts = events.filter(e => e.event === 'prompt' && e.sessionId === checkpoints[0].sessionId);
  assert.equal(prompts.length, 4);
  assert.ok(prompts[0].fullHelp && prompts[0].workspaceHelp);
  if (cold) {
    assert.ok(new Set(prompts.map(p => p.pid)).size > 1, 'exercise session/load in a new process');
    assert.ok(events.some(e => e.event === 'restored' && e.attempt === checkpoints[0].attempt));
  } else {
    assert.equal(new Set(prompts.map(p => p.pid)).size, 1);
    assert.ok(prompts.slice(1).every(row => !row.fullHelp && !row.workspaceHelp && row.bytes < 1500),
      JSON.stringify(prompts));
  }
  assert.equal(sessions.filter(s => s.plan?.nodeId === 'api').length, 1);
  assert.deepEqual(events.filter(e => e.event === 'reviewed').map(e => e.sources), [['api', 'ui', 'data'], ['assemble']]);
});
