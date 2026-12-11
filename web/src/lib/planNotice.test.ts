import test from 'node:test'
import assert from 'node:assert/strict'
import { planNotice } from './planNotice.ts'

test('summarizes a persisted plan without inflating acceptance or repeating an identical reason', () => {
  const original = 'План: принято 0 из 2.\n- step0: blocked · Нет подтверждения\n- step1: blocked · Нет подтверждения'
  assert.deepEqual(planNotice(original), { accepted: 0, total: 2, groups: [
    { state: 'blocked', label: 'Заблокированы', reason: 'Нет подтверждения', ids: ['step0', 'step1'] },
  ] })
  assert.equal(planNotice(original.replace('0 из', '2 из')), null)
  assert.equal(planNotice(original + '\nСвободный текст'), null)
  assert.equal(planNotice(original.replace('step1: blocked', 'step1: cancelled')).groups.length, 2)
})
