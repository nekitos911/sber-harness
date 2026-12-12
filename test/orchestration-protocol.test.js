import test from 'node:test';
import assert from 'node:assert/strict';
import { truncateBytes } from '../server/orchestration.js';
import { createDelegatedApprovals } from '../server/orchestration-approvals.js';

test('UTF-8 prefill respects limits smaller than an ellipsis without splitting code points', () => {
  assert.equal(truncateBytes('я', 2), 'я');
  assert.equal(truncateBytes('язык', 1), '');
  assert.equal(truncateBytes('язык', 2), '');
  assert.equal(truncateBytes('язык', 3), '…');
  assert.equal(truncateBytes('язык', 5), 'я…');
  assert.equal(truncateBytes('😀abcd', 7), '😀…');
});

function delegatedRead({ commitDb, permission }) {
  const owner = { id: 'owner', delegateReadApprovals: true };
  const worker = { id: 'worker', turnCount: 2, plan: { attemptId: 'attempt', revision: 1 } };
  const request = { id: 'read', sessionId: worker.id, target: owner.id, turn: worker.turnCount,
    ...worker.plan, state: 'pending' };
  const store = { db: { orchestrationApprovals: { read: request } }, save() {}, commitDb };
  const sessions = {
    hooks: {}, find: id => [owner, worker].find(s => s.id === id), isRunning: () => true,
    messages: () => [{ permission: { id: 'read', options: [{ id: 'once', kind: 'allow_once' }] } }],
    permission,
  };
  const scheduler = { assert: () => ({ node: { state: 'running' } }) };
  const { approvalTools } = createDelegatedApprovals({ store, sessions, scheduler });
  const resolve = approvalTools.find(tool => tool.name === 'resolve_approval');
  return {
    read: () => store.db.orchestrationApprovals.read,
    allow: () => resolve.run({ approval_id: 'read', decision: 'allow_once' }, owner),
  };
}

test('a failed decision write leaves a delegated read pending and retry sends it exactly once', () => {
  const calls = [];
  let writes = 0;
  const { read, allow } = delegatedRead({
    commitDb() { if (++writes === 1) throw new Error('disk full'); },
    permission(...args) { calls.push(args); },
  });
  const before = { ...read() };
  assert.throws(allow, /disk full/);
  assert.deepEqual(read(), before);
  assert.deepEqual(calls, []);
  assert.equal(allow().state, 'selected');
  assert.equal(allow().duplicate, true);
  assert.deepEqual(calls, [['worker', { permissionId: 'read', optionId: 'once' }]]);
});

test('an uncertain provider response keeps the recorded decision and prevents a second send', () => {
  let sends = 0;
  const { read, allow } = delegatedRead({
    commitDb() {},
    permission() { sends++; throw new Error('lost response'); },
  });
  assert.throws(allow, /lost response/);
  assert.equal(read().state, 'unknown');
  assert.equal(allow().duplicate, true);
  assert.equal(sends, 1);
});
