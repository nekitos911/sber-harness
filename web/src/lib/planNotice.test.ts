import test from 'node:test'
import assert from 'node:assert/strict'
import { planNotice } from './planNotice.ts'
import { stepCaption } from './planCaption.ts'

test('result captions describe the step without echoing the working path', () => {
  assert.equal(stepCaption('Verification only, in worktree C:\\Users\\demo\\worktree. Do not edit'), 'Проверка результата')
  assert.equal(stepCaption('Independent read-only review in worktree /home/u/worktree'), 'Независимое ревью')
  assert.equal(stepCaption('Проверить даты в рабочем дереве /tmp/project'), 'Проверить даты')
  assert.equal(stepCaption('Исправить импорт в api.yml'), 'Исправить импорт в api.yml')
})

test('summarizes a persisted plan without inflating acceptance or repeating an identical reason', () => {
  const original = 'План: принято 0 из 2.\n- step0: blocked · Нет подтверждения\n- step1: blocked · Нет подтверждения'
  assert.deepEqual(planNotice(original), { accepted: 0, total: 2, groups: [
    { state: 'blocked', label: 'Заблокированы', reason: 'Нет подтверждения', ids: ['step0', 'step1'] },
  ] })
  assert.equal(planNotice(original.replace('0 из', '2 из')), null)
  assert.equal(planNotice(original + '\nСвободный текст'), null)
  assert.equal(planNotice(original.replace('step1: blocked', 'step1: cancelled')).groups.length, 2)
})
