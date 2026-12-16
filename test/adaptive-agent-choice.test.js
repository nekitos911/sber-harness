import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { executionChoice } from '../server/workflow-intent.js';
import { rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('adaptive admission does not derive team delegation from prose', () => {
  for (const text of ['хочу команду агентво', 'раздели между ребятами', 'Распредели задачи между исполнителями',
    'Не создавай команду', 'Пример: «Запусти по агенту на проект»']) {
    const choice = executionChoice(text, { workspaceCount: 1 });
    assert.equal(choice.executionMode, 'solo', text);
    assert.equal(choice.assessmentPending, true, text);
  }
});

for (const existing of [false, true]) test('agent can choose a team in the same ' + (existing ? 'open chat' : 'Home turn'), async t => {
  const root = tmpDir();
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const h = await startTestServer({ workspaces: { root, repos: [] }, agents: { mock: { userHooks: false, spawnGapMs: 0 } } });
  t.after(async () => { await h.close(); rmrf(root); });
  const project = (await h.api('POST', '/api/workspaces', { path: cwd })).body;
  assert.ok(project.id);
  const request = 'хочу команду агентво\n#hang 9000';
  const handoff = {
    input: existing ? 'Что значит «распредели между ребятами»? Не запускай команду.' : request,
    agent: 'mock', approvalMode: 'default', manualSend: true,
    requestId: 'home-assessment-001',
  };
  const opened = await h.api('POST', '/api/handoff', handoff);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const id = opened.body.session.id;
  assert.equal((await h.api('POST', '/api/handoff', handoff)).body.session.id, id);
  const row = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
  if (existing) {
    await waitFor(async () => { const s = await row(); return s.turnCount === 1 && s.status === 'idle' && !s.turnClosing; });
    assert.equal((await row()).workRoute.executionMode, 'solo');
    assert.ok(!(await h.api('GET', '/api/state')).body.sessions.some(s => s.parentId === id));
    assert.equal((await h.api('POST', '/api/sessions/' + id + '/messages', {
      text: request, clientMessageId: 'adaptive-next-001', deliveryMode: 'queue',
    })).status, 200);
  }
  const s = await waitFor(async () => { const current = await row(); return current.turnCount === (existing ? 2 : 1) && current.pid && current.mcpLease && current; });
  assert.equal(s.workRoute.assessmentPending, true);
  const messages = (await h.api('GET', '/api/sessions/' + id + '/messages')).body;
  const source = messages.find(m => m.kind === 'user' && m.text === request);
  assert.ok(source);
  const headers = { 'x-harness-token': deriveMcpToken(h.srv.token, id, s.mcpLease.id), 'x-harness-session': id };
  const tool = (name, args) => h.api('POST', '/api/agent/' + name, args, headers);
  const inspected = await tool('inspect_context', { include_work: true });
  assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
  assert.equal(inspected.body.workAssessment.sourceMessageId, source.id);
  const args = { finding: 'independent_parts', action: 'new', source_message_id: source.id };
  const picked = await tool('assess_work', args);
  assert.equal(picked.status, 200, JSON.stringify(picked.body));
  assert.equal(picked.body.executionMode, 'team');
  assert.deepEqual(await tool('assess_work', args), picked);
  const nodes = ['alpha', 'beta'].map(id => ({
    id, goal: '#done ' + id, workspaceId: project.id, access: 'read', acceptance: ['checked'],
  }));
  const plan = await tool('submit_plan', { nodes });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal((await row()).turnCount, s.turnCount);
  assert.equal((await tool('submit_plan', { nodes })).body.id, plan.body.id);
});
