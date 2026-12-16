import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { historyMessages, parseHistoryFile } from '../../../../server/history.js'
import { buildItems } from './turnItems.ts'
import type { Message } from '../../types'

const file = fileURLToPath(new URL('../../../../test/fixtures/history/HASH/chats/session-2026-11-17T09-12-3f2a.json', import.meta.url))
const history = historyMessages(parseHistoryFile(file, readFileSync(file, 'utf8')), 'mock')

test('CLI history without turn ends at the recorded ReadFile call', () => {
  const last = history.at(-1)
  assert.equal(last.turn, undefined)
  assert.equal(last.tool.name, 'ReadFile')
  const row = buildItems(history, null, null).at(-1)
  assert.equal(row?.kind, 'tools')
  assert.deepEqual(row.msgs, [last])
})

test('a trailing technical group without turn stops at the end of the page', () => {
  const note = { id: 'mcp', kind: 'system', text: 'MCP: mock' }
  const row = buildItems([...history, note], null, null, 0, undefined, undefined, 'detailed').at(-1)
  assert.equal(row?.kind, 'technical')
  assert.deepEqual(row.msgs, [note])
})

test('inter-chat mail stays visible between grouped calls and outside technical messages', () => {
  const call = history.at(-1)
  const mail = { ...call, id: 'send', tool: { ...call.tool, name: 'mcp__harness__send_message' } }
  const system = { id: 'out', kind: 'system', text: 'MCP: mock', outgoingMessage: { to: 'peer', targets: ['peer'], subtype: 'info' } }
  assert.deepEqual(buildItems([call, mail, system], null, null).map(row => row.kind), ['tools', 'msg', 'msg'])
})

test('auto permissions do not split adjacent calls, hide errors or repeat their shields', () => {
  const name = 'mcp__harness__inspect_context'
  const approval = { kind: 'system', id: 'notice', systemInfo: 'auto-permission', turn: 1, at: 20,
    text: 'Разрешено автоматически: ' + name + ' {"include_git":true}' }
  const first = { ...history.at(-1), id: 'a', at: 10, turn: 1, tool: { id: 'one', name, autoApproved: true, status: 'error' } }
  const next = { ...first, id: 'b', at: 30, tool: { ...first.tool, id: 'two', status: 'running' } }
  for (const mode of ['normal', 'detailed', 'diagnostic'] as const) {
    const rows = buildItems([first, approval, next, { ...approval, id: 'second', at: 31 }], 1, null, 0, undefined, undefined, mode)
    assert.deepEqual(rows.map(row => row.kind), ['tools'])
    assert.deepEqual(rows[0].msgs, [first, next])
  }
  const question = { ...approval, id: 'ask', kind: 'permission', systemInfo: undefined }
  assert.deepEqual(buildItems([first, approval, question, next], 1, null).map(row => row.kind), ['tools', 'msg', 'tools'])
  assert.deepEqual(buildItems([approval, { ...next, turn: 2 }], 2, null).map(row => row.kind), ['msg', 'tools'])
  const other = { ...approval, autoPermissionToolId: 'other' }
  assert.deepEqual(buildItems([other, next], 1, null).map(row => row.kind), ['msg', 'tools'])
  assert.deepEqual(buildItems([{ ...other, text: 'Другой формат', autoPermissionToolId: 'two' }, next], 1, null).map(row => row.kind), ['tools'])
})

const request: Message = { id: 'cmd', kind: 'user', from: 'user', text: '/compress', at: 1, turn: 3, sessionId: 'demo', tool: null }

test('a linked clarification continues the same file summary, a new request starts a new one', () => {
  const change = (turn: number) => ({ ...request, kind: 'tool' as const, turn, id: 't' + turn, from: null,
    tool: { id: 'e' + turn, name: 'write_file', input: { file_path: 'test.txt' }, output: 'ok', status: 'ok' as const } })
  const first = { ...request, turn: 1, text: 'Собери отчёты' }
  const list = [first, change(1), { ...first, kind: 'question' as const, id: 'q' },
    { ...first, id: 'answer', turn: 2, answerTo: 'q' }, change(2),
    { ...first, id: 'new', text: 'Другое задание', turn: 3 }, change(3)]
  const summaries = (mode: 'normal' | 'diagnostic') => buildItems(list, null, null, 0, undefined, undefined, mode)
    .filter(it => it.kind === 'files').map(it => it.msgs.map(m => m.id))
  assert.deepEqual(summaries('normal'), [['t1', 't2'], ['t3']])
  assert.deepEqual(summaries('diagnostic'), [['t1'], ['t2'], ['t3']])
})
const output: Message = { ...request, id: 'result', kind: 'assistant', from: null, text: 'Compressing context...Context compressed (~64224 -> ~207).' }

const auto = { ...output, id: 'auto', text: 'IMPORTANT: This conversation approached the input token limit for Example-1. A compressed context will be sent for future messages (compressed from: 45000 to 12000 tokens).' }

test('automatic compaction keeps the original position, identity and replies across a hidden optional answer', () => {
  const first = { ...request, id: 'first', turn: 1, text: 'Первый запрос' }
  const reply = { ...output, id: 'first-reply', turn: 1, text: 'Первый ответ' }
  const hidden = { ...request, id: 'hidden', text: 'Ответ на вопрос', answerTo: 'q' }
  const provider = { ...auto, id: 'provider', kind: 'system', systemInfo: 'provider' } as Message
  const after = { ...output, id: 'next', text: 'Результат проверки' }
  const list = [first, reply, hidden, provider, auto, after]
  for (const mode of ['normal', 'detailed'] as const) {
    const items = buildItems(list, 3, null, 0, undefined, undefined, mode)
    assert.deepEqual(items.map(i => i.kind === 'msg' ? i.m.id : i.kind), ['first', 'first-reply', 'compacted', 'next'])
    assert.deepEqual(items[2], { kind: 'compacted', id: 'provider', key: 'compacted-provider',
      result: { model: 'Example-1', before: 45000, after: 12000 } })
  }
  const diagnostic = buildItems(list, null, null, 0, undefined, undefined, 'diagnostic')
  assert.ok(diagnostic.some(i => i.kind === 'msg' && i.m === auto))
  assert.ok(diagnostic.some(i => i.kind === 'technical' && i.msgs.includes(provider)))
  assert.ok(!diagnostic.some(i => i.kind === 'msg' && i.m === hidden))
})

test('different reports and other turns stay distinct, even on a partial page', () => {
  const next = { ...auto, id: 'next', turn: 4 }
  const changed = { ...auto, id: 'changed', text: auto.text.replace('12000', '10000') }
  const mixed = { ...output, id: 'reply', text: auto.text + '\n\nТекст ответа' }
  const items = buildItems([auto, changed, mixed, next], null, null)
  assert.deepEqual(items.flatMap(i => i.kind === 'compacted' ? [i.id] : []), ['auto', 'changed', 'next'])
  assert.ok(items.some(i => i.kind === 'msg' && i.m.id === mixed.id && i.m.text.trim() === 'Текст ответа'))
  assert.ok(mixed.text.startsWith('IMPORTANT:'), 'diagnostic source stays intact')
  const embeddedFirst = buildItems([mixed, auto], null, null)
  assert.equal(embeddedFirst.length, 1)
  assert.ok(embeddedFirst[0].kind === 'msg' && embeddedFirst[0].m === mixed)
  const tagged = { ...mixed, kind: 'system', systemInfo: 'provider' } as Message
  const provider = buildItems([tagged, auto], null, null)
  assert.equal(provider.length, 1)
  assert.ok(provider[0].kind === 'msg' && provider[0].m.text === mixed.text)
  assert.equal(tagged.systemInfo, 'provider')
})

test('a finished compression replaces both chat bubbles, preserving the original in diagnostic mode', () => {
  const pair = [request, output]
  assert.deepEqual(buildItems(pair, null, null), [
    { kind: 'compacted', key: 'compacted-cmd', id: 'cmd', result: { before: 64224, after: 207 } },
  ])
  for (const mode of ['diagnostic', 'detailed'] as const) {
    const items = buildItems(pair, null, null, 0, undefined, undefined, mode)
    assert.deepEqual(items.flatMap(item => item.kind === 'msg' ? [item.m] : []), pair)
  }
  assert.deepEqual(buildItems(pair, 3, null).map(row => row.kind), ['msg', 'msg'])
  for (const state of ['running', 'failed', 'stopped'] as const) {
    const items = buildItems(pair, null, null, 0, undefined, { state, turn: 3 })
    assert.deepEqual(items.map(row => row.kind), ['msg', 'msg'])
  }
  for (const deliveryState of ['queued', 'dispatching', 'cli_activity', 'cancelled', 'unknown_delivery'] as const) {
    assert.deepEqual(buildItems([{ ...request, deliveryState }, output], null, null).map(row => row.kind), ['msg', 'msg'])
  }
})

test('an empty command needs a completion receipt and never invents token counts', () => {
  const empty = { ...output, text: '' }
  assert.deepEqual(buildItems([request, empty], null, null).map(row => row.kind), ['msg'])
  const completed = buildItems([request, empty], null, null, 0, undefined, { state: 'completed', turn: 3 })
  assert.deepEqual(completed, [{ kind: 'compacted', key: 'compacted-cmd', id: 'cmd', result: 'completed' }])
  assert.deepEqual(buildItems([{ ...request, deliveryState: 'completed' }], null, null), completed)
})

test('a context detail placeholder is quiet only for the exact command and exact empty response', () => {
  const command = { ...request, text: '/context detail' }
  const response = { ...output, text: 'Command executed successfully.' }
  assert.deepEqual(buildItems([command, response], null, null), [
    { kind: 'compacted', key: 'compacted-cmd', id: 'cmd', result: 'no-report' },
  ])
  for (const pair of [[{ ...command, text: '/context' }, response], [request, response], [command, output],
    [command, { ...response, text: response.text + '\nContext window: 128000 tokens' }], [command, { ...response, from: 'worker' }]]) {
    assert.deepEqual(buildItems(pair, null, null).map(row => row.kind), ['msg', 'msg'])
  }
})
