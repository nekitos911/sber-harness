import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chatDetailCommand, contextBlocked, contextBusy, contextCommandBlock, contextPresentation, contextWindowRequest, displayWindow, estimateChatContext, profileBusy } from './chatContextEstimate.ts'
import type { Message, Session } from '../types.ts'

test('an open chat reads the profile fallback without waiting for another turn or a catalogue revision', () => {
  const exact = { limit: 32768, source: 'context-command', precision: 'exact' } as const
  const old = { ...exact, stale: true }
  const fallback = { limit: 262144, source: 'global-fallback', precision: 'approximate' } as const
  assert.deepEqual(displayWindow(null, undefined, 262144), fallback)
  assert.deepEqual(displayWindow(old, undefined, 262144), fallback)
  assert.equal(displayWindow(old, exact, 262144), exact)
  assert.equal(displayWindow(fallback, exact, 262144), exact)
  assert.equal(displayWindow(exact, null, 262144), exact)
  assert.equal(displayWindow(fallback, null, 8192)?.limit, 8192)
  assert.equal(displayWindow(fallback, null, null), null)
  assert.equal(displayWindow(null, null, -1), null)
  assert.equal(displayWindow(null, fallback, undefined), fallback)
  assert.equal(displayWindow(old, undefined, null), old)
  const named = { ...fallback, source: 'catalogue-label' } as const
  assert.equal(displayWindow(old, named, null), named)
  assert.equal(displayWindow({ ...exact, limit: 0 }, named, null), named)
  assert.equal(displayWindow({ ...exact, limit: NaN }, undefined, null), null)
})

const message = (id: string, extra: Partial<Message> = {}): Message => ({
  id, sessionId: 's1', at: 1, turn: 1, kind: 'user', text: 'тест', from: 'user', tool: null, ...extra,
})

test('fresh session rows take precedence, previous or helper rows stay separate from a live estimate', () => {
  const active = { at: 100, scope: 'active' as const, detail: true, items: [{ label: 'Messages', tokens: 80 }] }
  assert.deepEqual(contextPresentation(active, 100, true), { stale: false, local: false, reuse: true })
  assert.deepEqual(contextPresentation(active, 101, true), { stale: true, local: true, reuse: false })
  assert.equal(contextPresentation({ ...active, stale: true }, 99, false).local, true)
  assert.equal(contextPresentation(active, 99, false, 300099).stale, false)
  assert.equal(contextPresentation(active, 99, false, 300100).stale, true)
  const helper = { ...active, scope: 'estimate' as const }
  assert.equal(contextPresentation(helper, 99, true).local, true)
  assert.equal(contextPresentation(helper, 99, false).local, false)
  assert.equal(contextPresentation({ ...helper, detail: false }, 99, false).reuse, false)
  assert.equal(contextPresentation({ ...helper, items: [] }, 99, true).local, true)
  assert.equal(contextPresentation(null, undefined, true).local, true)
})

test('local context counts visible UTF-8 text and only the active conversation', () => {
  const rows = [message('1'), message('2', { kind: 'assistant', text: 'abcd' }),
    message('3', { sessionId: 's2' }), message('4', { deliveryState: 'queued' }),
    message('5', { deliveryState: 'cancelled' }), message('6', { kind: 'system' }),
    message('7', { kind: 'permission' }), message('8', { kind: 'thought' })]
  const local = estimateChatContext(rows, 's1')
  assert.equal(local.total, 3)
  assert.deepEqual(local.rows.map(row => row.tokens), [2, 1])
  assert.equal(estimateChatContext(rows, 's1', 1).total, 0)
  assert.equal(estimateChatContext([...rows, message('9', { turn: 2 })], 's1', 1).total, 2)
})

test('streamed messages replace previous counts and tool details expose no arguments or output', () => {
  const tool = { id: 'a', name: 'read_file', input: { path: 'privateFile.md' }, output: 'secret output',
    outputTruncated: true, status: 'ok' as const }
  const calls = [message('1', { kind: 'tool', tool }), message('2', { kind: 'tool', tool: { ...tool, id: 'b' } })]
  const first = estimateChatContext(calls, 's1')
  assert.ok(first.truncated)
  assert.equal(first.rows.length, 2)
  assert.equal(first.rows[1].children?.length, 1)
  assert.equal(first.rows[1].children?.[0].label, 'read_file')
  assert.equal(first.rows[1].tokens, Math.ceil(2 * tool.output.length / 4))
  assert.doesNotMatch(JSON.stringify(first), /privateFile|secret output/)
  const next = estimateChatContext([calls[0], { ...calls[1], tool: { ...tool, output: 'a'.repeat(80) } }], 's1')
  assert.equal(next.rows[1].tokens, Math.ceil((tool.output.length + 80) / 4))
  const preview = message('3', { kind: 'tool', tool: { ...tool, input: {}, outputTruncated: false, inputDeferred: true } })
  assert.equal(estimateChatContext([preview], 's1').truncated, true)
})

test('a busy profile, queued work and recovery prevent a helper request', () => {
  const idle = { id: 's1', status: 'idle', agent: 'mock', queued: 0 } as Session
  assert.equal(contextBusy(idle), false)
  assert.equal(contextBlocked(idle), false)
  assert.equal(contextBusy({ ...idle, queued: 1 }), true)
  assert.equal(contextBusy({ ...idle, bgShells: ['tool'] }), true)
  assert.equal(contextBusy({ ...idle, turnClosing: true }), true)
  assert.equal(contextBlocked({ ...idle, archived: true }), true)
  assert.equal(contextBlocked({ ...idle, compression: { state: 'failed', turn: 1 } }), true)
  const other = { ...idle, id: 'other', status: 'running' as const }
  assert.equal(profileBusy([idle, other], 'mock'), true)
  assert.equal(profileBusy([other], 'another'), false)
})

test('a command can improve a missing, stale or fallback window', () => {
  assert.equal(contextWindowRequest(undefined, undefined), 'missing')
  assert.equal(contextWindowRequest(null, 262144), null)
  for (const source of ['global-fallback', 'catalogue-label'] as const) {
    assert.equal(contextWindowRequest({ source }, 262000), 'fallback')
    assert.equal(contextWindowRequest({ source, stale: true }, 262000), 'stale')
  }
  for (const source of ['catalogue', 'context-command'] as const) {
    assert.equal(contextWindowRequest({ source }, 262144), null)
    assert.equal(contextWindowRequest({ source, stale: true }, 262144), 'stale')
  }
  assert.equal(contextWindowRequest({ source: 'configured' }, 262144), null)
  assert.equal(contextWindowRequest({ source: 'configured', stale: true }, 262144), null)
})

test('only an existing live ACP chat can offer the advertised detail command', () => {
  const chat = { kind: 'chat', agent: 'giga', transport: 'acp', cliModel: 'GigaCode', warm: true, role: 'solo', externalSessionId: 'live' } as Session
  const profile = { launcher: 'gigacode', contextCommand: '/context', contextDetailCommand: '/context -d' }
  assert.equal(chatDetailCommand(chat, profile), '/context -d')
  for (const change of [{ warm: false }, { externalSessionId: null }, { transport: 'headless' }, { cliModel: null },
    { parentId: 'lead' }, { taskId: 't' }, { archived: true }, { virtual: true }]) {
    assert.equal(chatDetailCommand({ ...chat, ...change } as Session, profile), null)
  }
  assert.equal(chatDetailCommand(chat, { ...profile, contextDetailCommand: '/other' }), null)
  assert.equal(chatDetailCommand(chat, { ...profile, contextCommand: '/custom' }), null)
  assert.equal(chatDetailCommand(chat, { launcher: 'gigacode' }), null)
})

test('requesting the context window requires an available completed chat and delivery channel', () => {
  const chat = { kind: 'chat', id: 's1', agent: 'mock', role: 'solo', status: 'done', turnCount: 1 } as Session
  const options = { connected: true, allowed: true, profileRunning: false, pendingDelivery: false, pendingStop: false, executionWaiting: false }
  assert.equal(contextCommandBlock(chat, options), null)
  assert.equal(contextCommandBlock({ ...chat, status: 'idle' }, options), null)
  for (const delta of [
    { connected: false }, { allowed: false }, { profileRunning: true }, { pendingDelivery: true }, { pendingStop: true }, { executionWaiting: true },
  ]) assert.ok(contextCommandBlock(chat, { ...options, ...delta }), JSON.stringify(delta))
  const changes: Partial<Session>[] = [
    { turnCount: 0 }, { status: 'running' }, { status: 'stopped' }, { stopping: true }, { turnClosing: true }, { archived: true },
    { virtual: true }, { role: 'worker' }, { role: 'reviewer' }, { role: 'subagent' }, { parentId: 'p' }, { continuedTo: 'next' },
    { userInputRestriction: 'blocked' }, { readOnly: true }, { startBlocked: 'reconciliation' }, { sandboxBlocked: true },
    { acpRecovery: { state: 'required', reason: 'unknown_delivery', turn: 1 } },
    { interrupted: { at: 1, reason: 'reboot', lastActivity: null } },
    { queued: 1 }, { executionQueued: true }, { waitingFor: 'permission' }, { openQuestionCount: 1 },
    { waitingForCoordinator: true }, { startWait: 1 }, { origin: 'cli', externalSessionId: 'external' },
  ]
  for (const delta of changes) assert.ok(contextCommandBlock({ ...chat, ...delta }, options), JSON.stringify(delta))
})
