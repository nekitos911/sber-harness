import test from 'node:test'
import assert from 'node:assert/strict'
import type { Message, ToolCall } from '../types'
import { describeSkillActivity, mergeSkillActivity as merge, skillActivity as project, type SkillActivityPage } from './skillActivity.ts'

const skillActivity = (...args: Parameters<typeof project>) => project(...args).items
const mergeSkillActivity = (history: SkillActivityPage | undefined, items: SkillActivityPage['items']) =>
  merge(history, { items, total: items.length })

const tool = (id: string, name: string, input: unknown, status: ToolCall['status'] = 'ok') =>
  ({ id, turn: 4, kind: 'tool', tool: { id, name, input, status, output: 'Private text' } } as Message)

test('distinguishes launch instructions, explicit selection and observed tool calls without copying inputs', () => {
  const events = [
    { name: 'first', source: 'profile', state: 'inline' },
    { name: 'manual', source: 'profile', state: 'manual' },
    { name: 'large', source: 'profile', state: 'partial' },
    { name: 'requested', source: 'selection', state: 'native' },
  ]
  const rows = skillActivity([
    { kind: 'user', turn: 1, id: 'm1', runInfo: { cliMode: 'auto', skillEvents: events } } as Message,
    { kind: 'user', turn: 2, id: 'm2', runInfo: { cliMode: 'default' } } as Message,
    { kind: 'user', turn: 3, id: 'm3', runInfo: { cliMode: 'auto', skillEvents: [
      { name: 'large', source: 'workflow', state: 'inline' },
    ] } } as Message,
    tool('m4', 'skill', { skill: 'requested' }, 'error'),
    tool('m5', 'harness.workflow_skill', { name: 'other' }, 'running'),
  ])
  const details = rows.map(describeSkillActivity)
  assert.equal(rows.length, 7)
  assert.deepEqual(rows.map(r => r.name), ['first', 'manual', 'large', 'requested', 'large', 'requested', 'other'])
  assert.match(details[0], /профил.*в запросе/i)
  assert.match(details[1], /вручную/)
  assert.match(details[2], /частично/)
  assert.match(details[3], /предложен/)
  assert.match(details[4], /workflow_skill.*в ответе/)
  assert.match(details[5], /ошибка/)
  assert.match(details[6], /ожидает результата/)
  assert.doesNotMatch(JSON.stringify(rows), /Private|sensitive|3200/)
})

test('old transcripts, imported history, unknown MCPs and unsafe names never create fake skill entries', () => {
  assert.deepEqual(skillActivity(undefined), [])
  assert.deepEqual(skillActivity([
    { id: 'old', kind: 'user', runInfo: { cliMode: 'default' } } as Message,
    tool('a', 'mcp__unrelated__workflow_skill', { name: 'other' }),
    { ...tool('b', 'skill', { skill: 'other' }), imported: true },
    tool('c', 'skill', { skill: 'C:/private' }),
    tool('d', 'skill', { skill: { id: 'x' } }),
  ]), [])
})

test('own workflow responses and confirmed automatic delivery keep distinct statuses across turns', () => {
  const rows = skillActivity([
    { id: 'carrier', kind: 'user', turn: 3, runInfo: { cliMode: 'auto', skillEvents: [
      { name: 'blocked', source: 'workflow', state: 'unavailable', turn: 4 },
      { name: 'suggested', source: 'workflow', state: 'native', turn: 4 },
      { name: 'chunk', source: 'workflow', state: 'partial', turn: 4 },
      { name: 'method', source: 'automatic', state: 'inline', turn: 5 },
      { name: 'method', source: 'automatic', state: 'partial', turn: 6 },
    ] } } as Message,
    tool('completed', 'mcp__harness__workflow_skill', { name: 'blocked', reason: 'private' }),
  ])
  assert.deepEqual(rows.map(({ name, turn }) => [name, turn]), [
    ['blocked', 4], ['suggested', 4], ['chunk', 4], ['method', 5], ['method', 6], ['blocked', 4],
  ])
  const details = rows.map(describeSkillActivity)
  assert.match(details[0], /недоступна/)
  assert.match(details[1], /предложен вызов skill/)
  assert.match(details[2], /часть инструкции в ответе/)
  assert.match(details[3], /Автоподбор.*в запросе/)
  assert.match(details[4], /Автоподбор.*частично/)
  assert.equal(details[5], 'workflow_skill · вызов завершён')
  assert.doesNotMatch(JSON.stringify(rows), /private|Private text|завершён/)
})

test('a historical workflow_skill completion confirms the call only', () => {
  const [row] = skillActivity([tool('old', 'mcp__harness__workflow_skill', { name: 'legacy' })])
  assert.equal(row?.kind, 'workflow_skill')
  assert.equal(row?.state, 'ok')
  assert.equal(describeSkillActivity(row), 'workflow_skill · вызов завершён')
})

test('snapshot and live order keep the historical call and avoid double records on a tracked turn', () => {
  const legacy = { ...tool('legacy', 'workflow_skill', { name: 'same-name' }), turn: 3 }
  const completed = tool('current', 'workflow_skill', { name: 'same-name' })
  const pending = { ...completed, tool: { ...completed.tool!, status: 'running' as const } }
  const confirmed = { id: 'm', kind: 'user', turn: 4, runInfo: {
    cliMode: 'auto', workflowReceiptTurns: [4], skillEvents: [{ name: 'same-name', source: 'workflow', state: 'inline', turn: 4 }],
  } } as Message
  const raw = project([legacy, pending, completed], 10)
  const receipt = project([confirmed], 9)
  for (const result of [merge(raw, receipt), merge(receipt, raw)]) {
    assert.deepEqual(result.items.map(row => [row.turn, row.kind, row.state]), [
      [4, 'delivery', 'inline'], [3, 'workflow_skill', 'ok'],
      [4, 'workflow_skill', 'running'], [4, 'workflow_skill', 'ok'],
    ])
    assert.equal(result.total, 4)
  }
  const trackedOnly = project([{ ...confirmed, runInfo: { cliMode: 'auto', workflowReceiptTurns: [4] } }])
  assert.deepEqual(merge(trackedOnly, raw).items.map(row => row.turn), [3, 4, 4])
  const oldPending = project([{ ...legacy, tool: { ...legacy.tool!, status: 'running' } }], 10)
  assert.equal(merge(project([legacy], 10), oldPending).items[0].state, 'ok')
  assert.equal(merge(oldPending, project([legacy], 10)).items[0].state, 'ok')
})

test('a late receipt appended to the first partially shown message retains the page boundary', () => {
  const carrier = (count: number) => ({ id: 'm', kind: 'user', turn: 1, runInfo: {
    cliMode: 'auto', skillEvents: Array.from({ length: count }, (_, n) =>
      ({ name: 'check-' + n, source: 'workflow', state: 'inline', turn: n + 1 })),
  } } as Message)
  const previous = project([carrier(101)], 10)
  const result = merge({ items: previous.items.slice(-100), total: previous.total }, project([carrier(102)], 10))
  assert.equal(result.total, 102)
  assert.equal(result.items.length, 100)
  assert.equal(result.items[0].name, 'check-2')
  assert.equal(result.items.at(-1)?.name, 'check-101')
})

test('keeps new live activity and terminal outcomes when the history read races the live window', () => {
  const historical = skillActivity([tool('old', 'skill', { skill: 'old' })], 10)
  const running = tool('running', 'skill', { skill: 'active' }, 'running')
  const finished = tool('finished', 'skill', { skill: 'failed' }, 'error')
  const snapshot = [...historical, ...skillActivity([running, finished], 200)]
  const live = skillActivity([
    tool('running', 'skill', { skill: 'active' }),
    tool('finished', 'skill', { skill: 'failed' }, 'running'),
    tool('new', 'skill', { skill: 'new' }),
  ], 200)
  const result = mergeSkillActivity({ items: snapshot, total: 3 }, live)
  assert.equal(result.total, 4)
  assert.deepEqual(result.items.map(row => [row.name, row.state]),
    [['old', 'ok'], ['active', 'ok'], ['failed', 'error'], ['new', 'ok']])
})

test('retains the snapshot count without counting omitted records again', () => {
  const history = skillActivity([tool('tail', 'skill', { skill: 'tail' })], 200)
  const live = [
    ...skillActivity([tool('older', 'skill', { skill: 'older' })], 5),
    ...skillActivity([tool('tail', 'skill', { skill: 'tail' }), tool('new', 'skill', { skill: 'new' })], 200),
  ]
  const result = mergeSkillActivity({ items: history, total: 101 }, live)
  assert.deepEqual(result.items.map(row => row.name), ['tail', 'new'])
  assert.equal(result.total, 102)
})

test('shows a structured refusal on the call row even when the permission card has left the live window', () => {
  const call = tool('denied', 'skill', { skill: 'example' }, 'error')
  const permission = { kind: 'permission', turn: call.turn, permission: {
    toolId: call.tool!.id, transport: 'headless', reason: 'private details',
  } } as unknown as Message
  const snapshot = skillActivity([call, permission])
  const result = mergeSkillActivity({ items: snapshot, total: 1 }, skillActivity([call]))
  assert.equal(result.items.length, 1)
  assert.match(describeSkillActivity(result.items[0]), /отказано/)
  assert.doesNotMatch(JSON.stringify(result), /private/)
})

test('permission decisions are scoped to observed calls in the same chat', () => {
  const call = { ...tool('same-id', 'skill', { skill: 'local' }, 'error'), sessionId: 'local' }
  const permission: Message = {
    ...call, kind: 'permission', tool: null,
    permission: { id: 'perm', tool: 'skill', input: null, transport: 'acp', options: [] },
  }
  const card = (extra: object) => ({ ...permission, permission: { ...permission.permission!, toolId: 'same-id', ...extra } })
  const reject = card({ resolved: 'custom', options: [{ id: 'custom', kind: 'reject_once' }] })
  const allow = card({ resolved: 'reject', options: [{ id: 'reject', kind: 'allow_once' }] })
  const auto = { ...call, tool: { ...call.tool!, autoApproved: true } }
  assert.equal(skillActivity([call, reject])[0].state, 'denied')
  assert.equal(skillActivity([call, allow])[0].state, 'error')
  assert.equal(skillActivity([auto, reject])[0].state, 'error')
  assert.equal(skillActivity([call, card({ transport: 'headless', fromSubSessionId: 'child' })])[0].state, 'error')
  assert.equal(skillActivity([call, { ...reject, sessionId: 'other' }])[0].state, 'error')
  const other = { ...tool('same-id', 'skill', { skill: 'foreign' }), sessionId: 'other' }
  const fakeDelivery: Message = { ...call, kind: 'assistant', tool: null,
    runInfo: { cliMode: 'auto', skillEvents: [{ name: 'fabricated', source: 'profile', state: 'inline' }] } }
  const rows = skillActivity([other, call, fakeDelivery, { ...reject, sessionId: 'other' }], 100, 'local')
  assert.deepEqual(rows.map(({ position, name, state }) => [position, name, state]), [[101, 'local', 'error']])
})

test('a late refusal frame does not replace a confirmed successful result', () => {
  const [done] = skillActivity([tool('success', 'skill', { skill: 'example' })])
  assert.deepEqual(mergeSkillActivity({ items: [done], total: 181 }, [{ ...done, state: 'denied' }]),
    { items: [done], total: 181 })
})
