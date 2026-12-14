import assert from 'node:assert/strict';
import test from 'node:test';
import { projectBatchHint } from '../server/project-batch.js';

const route = { id: 'run', state: 'ready', strategy: 'inspect', preference: 'adaptive',
  executionMode: 'solo', assessmentPending: true, workspaceIds: [] };
const lead = { id: 'lead', role: 'coordinator', kind: 'chat', readOnly: true, atRoot: true, routingId: 'run',
  status: 'running', turnCount: 1, mcpLease: { id: 'live' }, workRoute: route };
const a = { workspaceId: 'a', repo: '/first/.git', access: 'write' };
const b = { workspaceId: 'b', repo: 'plain:abc', access: 'write' };
const options = { strategy: 'adaptive', attemptId: 'live', adviceEnabled: true, canPlan: true, targets: [a, b] };

test('one bounded suggestion in the current attempt, no paths or route mutation', () => {
  const state = {};
  const source = structuredClone(lead);
  const hint = projectBatchHint(state, lead, options);
  assert.match(hint, /independent_parts.*assess_work/);
  assert.match(hint, /одном submit_plan/);
  assert.doesNotMatch(hint, /first|plain:|worker_start|worker_run/);
  assert.ok(Buffer.byteLength(hint) < 640);
  assert.deepEqual(lead, source);
  assert.equal(projectBatchHint(state, lead, { ...options, targets: [b, a, b] }), null);
  assert.equal(projectBatchHint(state, lead, { ...options, attemptId: 'old' }), null);
  const next = { ...lead, turnCount: 2, mcpLease: { id: 'next' } };
  assert.equal(projectBatchHint({}, next, options), null);
  assert.equal(projectBatchHint({}, next, { ...options, attemptId: 'next' }), hint);
});

test('discovery, incidental reads, aliases and unconfirmed identities never establish independent work', () => {
  const state = {};
  const hint = targets => projectBatchHint(state, lead, { ...options, targets });
  const reading = { ...b, access: 'read' };
  for (const targets of [[], [a], [b], Array(500).fill(a), [a, reading], [{ ...a, access: 'read' }, reading],
    [a, { ...reading, independent: 'true' }], [a, { ...b, repo: a.repo }], [a, { ...b, workspaceId: a.workspaceId }],
    [a, { ...b, repo: '' }], [a, { ...b, workspaceId: undefined }], [a, { ...b, access: 'unknown', independent: true }]]) {
    assert.equal(hint(targets), null);
  }
  assert.deepEqual(state, {});
  assert.ok(hint([a, { ...reading, independent: true }]));
  const checks = [a, b].map(row => ({ ...row, access: 'read', independent: true }));
  assert.ok(projectBatchHint({}, lead, { ...options, targets: checks }));
});

test('advice respects explicit strategy, project boundaries, role, existing work and waiting states', () => {
  for (const patch of [{ strategy: 'team' }, { strategy: 'plan' }, { strategy: 'solo' }, { adviceEnabled: false },
    { canPlan: false }, { attemptId: null }]) assert.equal(projectBatchHint({}, lead, { ...options, ...patch }), null);
  for (const patch of [{ id: 'other' }, { preference: 'solo' }, { strategy: 'direct' }, { state: 'selection_required' },
    { executionMode: 'team' }, { workspaceIds: ['a'] }, { planId: 'accepted' }]) {
    assert.equal(projectBatchHint({}, { ...lead, workRoute: { ...route, ...patch } }, options), null);
  }
  for (const patch of [{ atRoot: false }, { readOnly: false }, { approvalMode: 'plan' }, { role: 'worker' }, { parentId: 'parent' },
    { plan: {} }, { orchestrationPlan: {} }, { interrupted: {} }, { investigationOnly: true }, { archived: true },
    { status: 'idle' }, { turnClosing: true }, { stopping: true }, { openQuestionCount: 1 }, { queue: [{}] },
    { workAssessment: { turn: 1, result: { state: 'unresolved' } } }]) {
    assert.equal(projectBatchHint({}, { ...lead, ...patch }, options), null);
  }
});

test('a later discovery after local_edit suggests a plan without reassessing the same message', () => {
  const local = { ...lead, workRoute: { ...route, assessmentPending: false },
    workAssessment: { turn: 1, finding: 'local_edit', result: { state: 'ready' } } };
  const text = projectBatchHint({}, local, options);
  assert.match(text, /submit_plan/);
  assert.doesNotMatch(text, /assess_work/);
});
