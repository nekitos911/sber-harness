import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { deriveMcpToken } from '../server/mcp-lease.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

async function setup(t) {
  const root = tmpDir();
  const a = makeRepo(path.join(root, 'alpha'));
  const b = makeRepo(path.join(root, 'beta'));
  const h = await startTestServer({
    workspaces: { root, repos: [a, b] },
    orchestration: { strategy: 'adaptive' },
    agents: { mock: { userHooks: false, spawnGapMs: 0 } },
  });
  t.after(async () => { await h.close(); rmrf(root); });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { workspaces } = await state();
  const projects = ['alpha', 'beta'].map(name => workspaces.find(ws => ws.name === name));
  const live = id => waitFor(async () => {
    const current = (await state()).sessions.find(s => s.id === id);
    return current.pid && current.mcpLease && current;
  });
  const children = async id => (await state()).sessions.filter(s => s.parentId === id);
  const tool = (s, name, args) => h.api('POST', '/api/agent/' + name, args, {
    'x-harness-token': deriveMcpToken(h.srv.token, s.id, s.mcpLease.id), 'x-harness-session': s.id,
  });
  return { h, projects, live, children, tool };
}

function readNode(id, workspaceId, teamRole) {
  return { id, workspaceId, access: 'read', goal: '#done ' + id, acceptance: ['checked'], ...(teamRole && { teamRole }) };
}

for (const large of [true, false]) test('assess the full pinned ' + (large ? 'large' : 'small') + ' card through the live API', async t => {
  const { h, projects: [project, outside], live, children, tool } = await setup(t);
  const description = large ? 'Implement an API, a screen, and a migration.' : 'Update the README heading.';
  const task = await h.api('POST', '/api/tasks', { title: 'Pinned card', description, workspaceId: project.id });
  assert.equal(task.status, 200);
  const opened = await h.api('POST', '/api/tasks/' + task.body.id + '/start', { agent: 'mock', notes: '#hang 15000' });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const owner = await live(opened.body.id);
  assert.equal(owner.workRoute.assessmentPending, true);
  assert.deepEqual(await children(owner.id), []);
  const context = await tool(owner, 'inspect_context', { include_work: true });
  assert.equal(context.status, 200, JSON.stringify(context.body));
  const { taskId, workspaceIds, sourceMessageId } = context.body.workAssessment;
  assert.equal(taskId, task.body.id);
  assert.deepEqual(workspaceIds, [project.id]);
  const messages = (await h.api('GET', '/api/sessions/' + owner.id + '/messages')).body;
  assert.ok(messages.find(m => m.id === sourceMessageId)?.text.includes(description));
  const finding = large ? 'independent_parts' : 'local_edit';
  assert.equal((await tool(owner, 'assess_work', { finding, source_message_id: 'invented' })).status, 409);
  const assessment = await tool(owner, 'assess_work', { finding, source_message_id: sourceMessageId });
  assert.equal(assessment.status, 200, JSON.stringify(assessment.body));
  assert.equal(assessment.body.executionMode, large ? 'team' : 'solo');
  if (large) {
    const foreign = await tool(owner, 'submit_plan', { nodes: [readNode('foreign', outside.id)] });
    assert.equal(foreign.status, 403, JSON.stringify(foreign.body));
    const nodes = ['api', 'screen'].map(id => readNode(id, project.id));
    const plan = await tool(owner, 'submit_plan', { nodes });
    assert.equal(plan.status, 200, JSON.stringify(plan.body));
    await waitFor(async () => (await children(owner.id)).filter(s => s.turnCount > 0 && s.workspaceId === project.id).length === 2);
  } else {
    assert.deepEqual(await children(owner.id), []);
  }
});

test('explicit solo assessment keeps both workspace IDs and admits checks only', async t => {
  const { h, projects, live, children, tool } = await setup(t);
  const workspaceIds = projects.map(ws => ws.id);
  const opened = await h.api('POST', '/api/handoff', {
    input: 'Update the notes in both projects. Work alone.\n#hang 15000', workspaceIds, agent: 'mock',
    approvalMode: 'default', manualSend: true, requestId: 'explicit-solo-card-choice',
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const owner = await live(opened.body.session.id);
  assert.equal(owner.workRoute.executionMode, 'team');
  assert.equal(owner.workRoute.assessmentPending, true);
  assert.deepEqual(await children(owner.id), []);
  const context = await tool(owner, 'inspect_context', { include_work: true });
  assert.equal(context.status, 200, JSON.stringify(context.body));
  assert.deepEqual(context.body.workAssessment.workspaceIds, workspaceIds);
  const args = { finding: 'local_edit', delegation: 'solo', source_message_id: context.body.workAssessment.sourceMessageId };
  assert.equal((await tool(owner, 'assess_work', { ...args, finding: 'independent_parts' })).status, 400);
  const assessed = await tool(owner, 'assess_work', args);
  assert.equal(assessed.status, 200, JSON.stringify(assessed.body));
  assert.deepEqual(assessed.body.workspaceIds, workspaceIds);
  assert.equal(assessed.body.executionMode, 'solo');
  assert.deepEqual(await tool(owner, 'assess_work', args), assessed);
  const delegated = await tool(owner, 'submit_plan', { nodes: [readNode('delegated', workspaceIds[0])] });
  assert.equal(delegated.status, 409, JSON.stringify(delegated.body));
  assert.match(delegated.body.error, /просит работать одному/);
  assert.deepEqual(await children(owner.id), []);
  const reviewNode = readNode('review', workspaceIds[1], 'reviewer');
  const review = await tool(owner, 'submit_plan', { nodes: [reviewNode] });
  assert.equal(review.status, 200, JSON.stringify(review.body));
  await waitFor(async () => (await children(owner.id)).some(s => s.turnCount > 0 && s.workspaceId === workspaceIds[1]));
  const revision = await tool(owner, 'revise_plan', { revision: review.body.revision,
    nodes: [reviewNode, readNode('delegated', workspaceIds[0])] });
  assert.equal(revision.status, 409, JSON.stringify(revision.body));
  assert.match(revision.body.error, /просит работать одному/);
});
