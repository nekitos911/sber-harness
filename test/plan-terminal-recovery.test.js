import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('losing a current reviewer closes its plan attempt and only reports one plan outcome', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'project'));
  const h = await startTestServer({
    workspaces: { root, repos: [] },
    orchestration: { reviewMode: 'harness', review: { promptTemplate: '#hang 30000' } },
  });
  t.after(async () => { await h.close(); rmrf(root); });
  const workspaceId = (await h.api('POST', '/api/workspaces', { path: repo })).body.id;
  assert.equal((await h.api('PUT', '/api/settings', { checks: { byWorkspace: { [workspaceId]: 'node -v' } } })).status, 200);
  const owner = (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd: repo })).body.id;
  const tool = (name, args = {}) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': owner });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const plan = async () => (await tool('plan_status')).body;
  const nodes = [
    { id: 'author', workspaceId, access: 'write', goal: 'Prepare result\n#done ready', acceptance: ['checks'] },
    { id: 'reader', workspaceId, access: 'read', goal: 'Read final result', dependencies: ['author'], acceptance: ['checks'] },
  ];
  const submitted = await tool('submit_plan', { nodes });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const activeReview = async () => waitFor(async () => {
    const { sessions } = await state();
    const worker = sessions.find(item => item.assignmentReview?.state === 'reviewing');
    return worker && sessions.some(s => s.id === worker.assignmentReview.reviewerSessionId && s.pid) &&
      { id: worker.assignmentId, review: worker.assignmentReview };
  }, { what: 'a running reviewer' });
  const first = await activeReview();
  assert.deepEqual((await plan()).nodes.map(n => n.state), ['verifying', 'pending']);
  const remove = id => h.api('DELETE', '/api/sessions/' + id + '?force=1');
  assert.equal((await remove(first.review.reviewerSessionId)).status, 200);
  const finished = await waitFor(async () => {
    const current = await plan();
    return current.nodes.every(n => n.state === 'blocked') && current;
  }, { timeout: 3000, what: 'the blocked author and its blocked dependent' });
  assert.equal(finished.nodes[1].sessionId, undefined);
  const card = async () => ({ review: (await state()).sessions.find(item => item.assignmentId === first.id && item.assignmentReview)?.assignmentReview });
  assert.equal((await card()).review.state, 'review_stopped');
  const outcomes = async () => (await h.api('GET', '/api/sessions/' + owner + '/messages')).body
    .filter(m => m.clientMessageId === `plan-summary-${submitted.body.id}-1`);
  await waitFor(async () => (await outcomes()).length === 1, { timeout: 3000, what: 'one owner plan summary' });

  const review = () => h.api('POST', '/api/tasks/' + first.id + '/review', {});
  assert.equal((await review()).status, 200);
  const previous = await activeReview();
  assert.equal((await h.api('PATCH', '/api/sessions/' + previous.review.reviewerSessionId, { archived: true, stop: true })).status, 200);
  assert.equal((await review()).status, 200);
  const replacement = await activeReview();
  assert.notEqual(replacement.review.attempt, previous.review.attempt);
  assert.notEqual(replacement.review.reviewerSessionId, previous.review.reviewerSessionId);
  const stale = await h.api('POST', '/api/agent/worker_done', {
    status: 'done', summary: 'VERDICT: APPROVED', reviewAttempt: previous.review.attempt,
  }, { 'x-harness-session': replacement.review.reviewerSessionId });
  assert.equal(stale.status, 409);
  assert.equal((await remove(previous.review.reviewerSessionId)).status, 200);
  assert.equal((await card()).review.reviewerSessionId, replacement.review.reviewerSessionId);
  assert.equal((await card()).review.state, 'reviewing');
  assert.equal((await remove(replacement.review.reviewerSessionId)).status, 200);
  assert.equal((await tool('submit_plan', { nodes })).status, 200);
  assert.equal((await outcomes()).length, 1);
});
