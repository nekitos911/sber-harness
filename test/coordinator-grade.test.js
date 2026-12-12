import test from 'node:test';
import assert from 'node:assert/strict';
import { coordinatorGrade } from '../server/models.js';

test('adaptive selection respects catalogue, role, manual choice and assessment', () => {
  const cfg = { settings: { agents: { modelGrades: { explore: 'search', fast: 'small', strong: 'deep' } } } };
  const known = new Set(['small', 'search', 'deep']);
  const choose = (route, overrides, available = known) => coordinatorGrade({
    workRoute: { state: 'ready', preference: 'adaptive', executionMode: 'solo', ...route }, ...overrides,
  }, cfg, available);
  assert.equal(choose({ strategy: 'direct' }), 'fast');
  assert.equal(choose({}, { investigationOnly: true }), 'explore');
  assert.equal(choose({}, { investigationOnly: true }, new Set(['small'])), 'fast');
  assert.equal(choose({ executionMode: 'team' }), 'strong');
  assert.equal(choose({ executionMode: 'team' }, {}, new Set(['small'])), null);
  assert.equal(choose({ executionMode: 'team', assessmentPending: true }), null);
  assert.equal(choose({ strategy: 'direct', preference: 'solo' }), null);
  for (const overrides of [{ model: 'fixed' }, { userModelOverride: 'fixed' }, { modelGrade: 'review' }, { parentId: 'owner' }]) {
    assert.equal(choose({ strategy: 'direct' }, overrides), null);
  }
});
