import test from 'node:test'
import assert from 'node:assert/strict'
import type { Session, Workspace, Worktree } from '../types.ts'
import { tokenBreakdown, tokenThreshold, tokenTotals } from './tokenUsage.ts'

const chat = (id: string, extra: Partial<Session> = {}) => ({
  id, kind: 'chat', cwd: '/repo', tokensIn: 100, tokensOut: 25, ...extra,
} as Session)

test('Сумма включает архив и служебные чаты, исключает терминалы, виртуальные чаты и размер контекста', () => {
  const usage = tokenTotals([
    chat('a', { context: { tokens: 9000 } }), chat('b', { archived: true }), chat('c', { system: true }),
    chat('d', { virtual: true }), chat('e', { kind: 'terminal' }),
  ])
  assert.deepEqual(usage, {
    count: 3, input: { value: 300, partial: false }, output: { value: 75, partial: false }, total: { value: 375, partial: false },
  })
})

test('Нет статистики и частичная статистика различаются по каждому счётчику', () => {
  assert.equal(tokenTotals([]).total.value, null)
  const unknown = chat('a', { tokensIn: 0, tokensOut: 0 })
  assert.equal(tokenTotals([unknown]).total.value, null)
  const partial = tokenTotals([chat('b', { tokensOut: undefined })])
  assert.deepEqual(partial.input, { value: 100, partial: false })
  assert.equal(partial.output.value, null)
  assert.deepEqual(partial.total, { value: 100, partial: true })
  const mixed = tokenTotals([unknown, chat('c'), chat('d', { tokensIn: -1, tokensOut: NaN })])
  assert.deepEqual(mixed.input, { value: 100, partial: true })
  assert.deepEqual(mixed.output, { value: 25, partial: true })
  assert.deepEqual(mixed.total, { value: 125, partial: true })
})

test('Команда одинакова из чата исполнителя и виртуального чата, включает вложенные и связанные по маршруту сессии', () => {
  const rows = [
    chat('a', { role: 'coordinator', routingId: 'run' }), chat('b', { parentId: 'a' }),
    chat('c', { parentId: 'b' }), chat('d', { routingId: 'run' }), chat('v', { parentId: 'c', virtual: true }), chat('other'),
  ]
  for (const id of ['a', 'b', 'v']) {
    const { team } = tokenBreakdown(rows, id, null, [], {})
    assert.deepEqual(team.map(s => s.id), ['a', 'b', 'c', 'd'])
    assert.equal(tokenTotals(team).total.value, 500)
  }
  const loop = [chat('a', { parentId: 'b' }), chat('b', { parentId: 'a' })]
  assert.equal(tokenBreakdown(loop, 'b', null, [], {}).team.length, 2)
})

test('Проект учитывает все рабочие копии, отделяет чужого исполнителя и доступен без активного чата', () => {
  const spaces = [{ id: 'one', name: 'Основной', path: '/repo' }, { id: 'two', name: 'Другой', path: '/repo/nested' }] as Workspace[]
  const trees = { one: [{ path: 'D:/tree' } as Worktree] }
  const rows = [chat('a'), chat('b', { cwd: 'd:/TREE/src', workspaceId: 'two' }),
    chat('c', { parentId: 'a', cwd: '/repo/nested/src' }), chat('d', { cwd: '/loose' }), chat('v', { virtual: true })]
  const result = tokenBreakdown(rows, 'a', null, spaces, trees)
  assert.equal(result.project?.usage.total.value, 250)
  assert.deepEqual(result.team.map(s => s.id), ['a', 'c'])
  assert.deepEqual(result.projects.map(p => [p.id, p.usage.count]), [['one', 2], ['two', 1], [null, 1]])
  assert.equal(tokenBreakdown(rows, null, '/repo/nested', spaces, trees).project?.id, 'two')
  assert.equal(tokenBreakdown([], null, '/repo', spaces, trees).project?.usage.total.value, null)
  assert.equal(tokenBreakdown(rows, null, null, spaces, trees).project, undefined)
})

test('Порог принимает только положительное безопасное целое', () => {
  assert.equal(tokenThreshold('1000000'), 1000000)
  for (const value of ['', '0', '-1', '1.5', 'Infinity', '1e4', '9007199254740992']) assert.equal(tokenThreshold(value), null)
})
