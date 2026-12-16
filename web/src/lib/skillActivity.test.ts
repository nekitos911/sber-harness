import test from 'node:test'
import assert from 'node:assert/strict'
import type { Message, ToolCall } from '../types'
import { skillActivity } from './skillActivity.ts'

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
    tool('m3', 'mcp__harness__workflow_skill', { name: 'large', offset: 3200, reason: 'sensitive' }),
    tool('m4', 'skill', { skill: 'requested' }, 'error'),
    tool('m5', 'harness.workflow_skill', { name: 'other' }, 'running'),
  ])
  assert.equal(rows.length, 7)
  assert.deepEqual(rows.map(r => r.name), ['first', 'manual', 'large', 'requested', 'large', 'requested', 'other'])
  assert.match(rows[0].detail, /профил.*в запросе/i)
  assert.match(rows[1].detail, /вручную/)
  assert.match(rows[2].detail, /частично/)
  assert.match(rows[3].detail, /запрошен/)
  assert.match(rows[4].detail, /workflow_skill.*завершён/)
  assert.match(rows[5].detail, /ошибка/)
  assert.match(rows[6].detail, /выполняется/)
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
