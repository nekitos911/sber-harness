import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { historyMessages, parseHistoryFile } from '../../../../server/history.js'
import { buildItems } from './turnItems.ts'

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
