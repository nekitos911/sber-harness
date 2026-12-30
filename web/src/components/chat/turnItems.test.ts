import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { historyMessages, parseHistoryFile } from '../../../../server/history.js'
import { buildItems, groupRecordedTurnFiles, indexTurnEdits, liveTurnEdits, pendingActivity, transcriptRunningTurn, turnFilesKey } from './turnItems.ts'
import { mcpFailure, toolRunHeader, toolStatus } from '../../lib/toolRun.ts'
import { mailDestination } from '../../lib/toolcall.ts'
import { beforeTranscriptTail, type TranscriptMeta } from '../../lib/transcriptPages.ts'
import type { Message } from '../../types'

const file = fileURLToPath(new URL('../../../../test/fixtures/history/HASH/chats/session-2026-11-17T09-12-3f2a.json', import.meta.url))
const history = historyMessages(parseHistoryFile(file, readFileSync(file, 'utf8')), 'mock')

test('only attach a delivery check to the recipient of an accepted direct message', () => {
  const receiptId = 'agent-' + 'a'.repeat(40)
  const output = JSON.stringify({ accepted: true, target: 's_reader', receipt: { clientMessageId: receiptId } })
  assert.deepEqual(mailDestination('s_reader', output), { target: 's_reader', receiptId })
  assert.deepEqual(mailDestination('parent', output), { target: 's_reader', receiptId })
  assert.deepEqual(mailDestination('s_other', output), { target: 's_other' })
  assert.equal(mailDestination('s_reader', output.replace('true', 'false')).receiptId, undefined)
  assert.equal(mailDestination('s_reader', output.replace(receiptId, 'unexpected')).receiptId, undefined)
  assert.equal(mailDestination('s_reader', 'legacy response').receiptId, undefined)
})

test('два запроса рабочей области и три ошибки опроса исполнителей остаются только в диагностике', () => {
  const call = (id: string, name: string, status: 'ok' | 'error' | 'running', input: unknown = null): Message => ({
    id, sessionId: 'owner', turn: 4, at: 1, kind: 'tool', text: '',
    tool: { id, name, input, status, output: status === 'error' ? 'params must NOT have additional properties' : null },
  })
  const batch = [call('1', 'mcp__harness__workspace_ops', 'ok'), call('2', 'harness.workspace_ops', 'ok', { action: 'read' }),
    ...['3', '4', '5'].map(id => call(id, 'mcp__harness__worker_inspect', 'error'))]
  const rows = (items: Message[], mode: 'normal' | 'detailed' | 'diagnostic', live = false) =>
    buildItems(items, live ? 4 : null, null, 0, undefined, undefined, mode)
  const pending = call('6', 'tool', 'running')
  pending.tool!.mcpCall = 'mcp__harness__worker_inspect'
  const approval: Message = { id: 'notice', sessionId: 'owner', turn: 4, at: 1, kind: 'system', tool: null,
    systemInfo: 'auto-permission', autoPermissionToolId: '3', text: 'Разрешено автоматически: mcp__harness__worker_inspect' }
  const other = call('7', 'mcp__other__worker_inspect', 'error')
  const mismatch = call('8', 'harness.worker_inspect', 'error')
  mismatch.tool!.mcpCall = 'mcp__other__worker_inspect'
  const conflict = call('9', 'harness.worker_inspect', 'error')
  conflict.tool!.mcpIdentityConflict = true
  const externalCase = call('case', 'mcp__Harness__worker_inspect', 'error')
  externalCase.tool!.mcpCall = externalCase.tool!.name
  const unknown = call('unknown', 'harness.worker_inspect', 'error')
  unknown.tool!.output = 'Ход закончился без результата этого вызова.'
  const keep = [other, mismatch, conflict, call('10', 'harness.workspace_ops', 'error', { action: 'write' }),
    call('11', 'mcp__harness_test__worker_inspect', 'ok'), call('12', 'mcp__harness__worker_inspect_more', 'error'),
    call('13', 'run_shell_command', 'error'), call('14', 'mcp__other__workflow_skill', 'ok'),
    externalCase, unknown, call('case2', 'Harness.workspace_ops', 'ok'), call('case3', 'harness.WORKER_INSPECT', 'error')]
  for (const mode of ['normal', 'detailed'] as const) {
    assert.deepEqual(rows(batch, mode), [])
    assert.deepEqual(rows([approval], mode), [])
    assert.deepEqual(rows([approval, ...batch], mode), [])
    assert.deepEqual(rows([...batch, pending], mode, true), [])
    assert.ok(rows([call('wait', 'harness.workspace_ops', 'error', { action: 'check_wait' })], mode).length)
    assert.ok(rows([call('late', 'harness.workspace_ops', 'running')], mode).length)
    const [group] = rows([...batch, ...keep], mode)
    assert.ok(group.kind === 'tools')
    assert.deepEqual(group.msgs, keep)
    assert.equal(group.anchor, '7')
  }
  const [all] = rows(batch, 'diagnostic')
  assert.ok(all.kind === 'tools')
  assert.deepEqual(all.msgs, batch)
  assert.equal(all.msgs.filter(m => m.tool?.status === 'error').length, 3)
  assert.ok(rows([approval], 'diagnostic').length)
})

test('служебные опросы видны в диагностике, загрузки навыка в деталях, внешние вызовы во всех режимах', () => {
  const entries = [
    ['mcp__harness__check_in', 'ok'], ['harness.plan_status', 'ok'], ['mcp__harness__inspect_context', 'ok'],
    ['mcp__harness__check_in', 'error'], ['harness.plan_status', 'running'], ['mcp__other__plan_status', 'ok'],
    ['mcp__harness__workflow_skill', 'ok'], ['mcp__harness__workspace_ops', 'ok'],
  ].map(([name, status], i) => ({ id: String(i), sessionId: 'owner', turn: 1, at: i, kind: 'tool', text: '',
    tool: { id: String(i), name, status } } as Message))
  const list = (mode: 'normal' | 'detailed' | 'diagnostic') => buildItems(entries, 1, null, 0, undefined, undefined, mode)
    .flatMap(row => row.kind === 'tools' ? row.msgs : []).map(m => m.id)
  assert.deepEqual(list('normal'), ['5'])
  assert.deepEqual(list('detailed'), ['5', '6'])
  assert.deepEqual(list('diagnostic'), entries.map(m => m.id))
})

test('в старой истории остановка остаётся в своём ходе, а служебный вызов не раскрывается в ленте', () => {
  const m = { sessionId: 's', turn: 1, at: 1, text: '' }
  const entries = [
    { ...m, kind: 'tool', id: 'hidden', tool: { id: 't', name: 'mcp__harness__check_in', status: 'error', output: 'Access denied' } },
    { ...m, kind: 'system', id: 'notice', text: 'После ошибки инструмента нет итогового ответа. Проверьте последние действия перед продолжением.' },
    { ...m, kind: 'user', id: 'next', turn: 2, text: 'Продолжай' },
    { ...m, kind: 'tool', id: 'later', turn: 2, tool: { id: 't', name: 'mcp__harness__check_in', status: 'error', output: 'Timeout' } },
  ] as Message[]
  const items = buildItems(entries, null, null)
  assert.deepEqual(items.map(i => i.key), ['notice', 'next'])
  assert.equal(items[0].kind === 'msg' && items[0].stopDetails, 'check_in\nAccess denied')
})

test('повторный показ истории не разбирает тот же ответ опроса и сразу замечает ошибку', t => {
  const output = JSON.stringify({ ok: true, value: 'x'.repeat(8192) })
  const tool = { name: 'mcp__harness__assess_work', status: 'ok' as const, id: 'check', output }
  const step = { kind: 'tool', tool, sessionId: 'live', at: 1, turn: 1, id: 'check', text: '' } as Message
  const parse = t.mock.method(JSON, 'parse')
  const showsTool = () => buildItems([step], 1, null).some(row => row.kind === 'tools')
  assert.equal(showsTool(), false)
  assert.equal(showsTool(), false)
  assert.equal(parse.mock.calls.filter(call => call.arguments[0] === output).length, 1)
  tool.output = '{"warnings":["проверить"]}'
  assert.equal(showsTool(), true)
  tool.output = output
  step.tool!.unconfirmed = true
  assert.equal(showsTool(), true)
})

test('служебный вызов не мигает в ленте активного чата при уточнении имени и завершении', () => {
  const notice: Message = { id: 'notice', kind: 'system', systemInfo: 'auto-permission', autoPermissionToolId: 'call',
    sessionId: 'active', turn: 8, at: 1, text: 'Разрешено автоматически: tool_search', tool: null }
  const poll: Message = { id: 'card', sessionId: 'active', turn: 8, at: 2, kind: 'tool', text: '',
    tool: { id: 'call', name: 'tool_search', input: {}, status: 'running', output: null } }
  const items = (rows: Message[], mode: 'normal' | 'detailed' | 'diagnostic' = 'normal', live = 'active', now = 5) =>
    buildItems(rows, 8, null, 0, undefined, undefined, mode, undefined, pendingActivity(rows, live, 8, now).held)
  const variant = (patch: Partial<NonNullable<Message['tool']>>) => ({ ...poll, tool: { ...poll.tool!, ...patch } })
  for (const step of [[], [variant({ name: 'tool', input: null })], [variant({ name: 'tool_search' })], [poll],
    [variant({ name: 'tool', input: null, status: 'ok', output: '{"nodes":[]}' })],
    [variant({ name: 'harness.send_message', input: { to: 'user', body: 'Готово' } })],
    [variant({ status: 'ok', output: '{"nodes":[]}' })]]) {
    assert.deepEqual(items([notice, ...step]), [])
    for (const mode of ['detailed', 'diagnostic'] as const) assert.ok(items([notice, ...step], mode).length)
  }
  for (const visible of [variant({ status: 'error' }), variant({ status: 'ok', output: '{"warning":"retry"}' }),
    variant({ status: 'ok', unconfirmed: true }), variant({ name: 'tool', input: null, status: 'error' }),
    variant({ name: 'harness.send_message', input: null, displayInput: { to: 'peer', body: 'Сверь' } }),
    variant({ mcpIdentityConflict: true }), variant({ liveOutput: 'waiting' }), variant({ execution: true }),
    variant({ name: 'mcp__harness__worker_start' }), variant({ name: 'mcp__other__plan_status' }),
    variant({ name: 'harness.workspace_ops', input: { action: 'write' } }), variant({ name: 'run_shell_command' }),
    { ...poll, turn: 7 }, { ...poll, deliveryState: 'unknown_delivery' as const },
    { ...poll, kind: 'permission' as const }, { ...poll, kind: 'question' as const }]) {
    assert.ok(items([visible]).length, JSON.stringify(visible))
  }
  assert.ok(items([poll], 'normal', 'other').length)
  const due = pendingActivity([poll], 'active', 8, 5).releaseAt!
  assert.ok(due > 5 && due < 5000)
  assert.ok(items([poll], 'normal', 'active', due).length)
  assert.ok(items([notice], 'normal', 'active', 300000).length)
  assert.equal(pendingActivity([poll], 'active', 8, due).releaseAt, undefined)
  for (const name of ['harness.workspace_ops', 'mcp__harness__plan_status', 'harness.worker_inspect']) {
    const internal = variant({ name, input: null })
    for (const mode of ['normal', 'detailed'] as const) {
      assert.deepEqual(items([notice, internal], mode, 'active', due), [])
      assert.deepEqual(items([internal], mode, 'other'), [])
      assert.ok(buildItems([internal], null, null, 0, undefined, undefined, mode).length)
      for (const action of [{ ...internal, kind: 'permission' as const }, { ...internal, kind: 'question' as const },
        { ...internal, deliveryState: 'unknown_delivery' as const }, variant({ name, unconfirmed: true })]) {
        assert.ok(items([action], mode).length)
      }
    }
    assert.ok(items([notice, internal], 'diagnostic').length)
  }
  const toParent = variant({ name: 'harness.send_message', input: { to: 'parent', body: 'Сверено' } })
  assert.equal(pendingActivity([toParent], 'active', 8, 5, true).held.has(toParent), true)
  assert.equal(pendingActivity([toParent], 'active', 8, 5, false).held.size, 0)
  const worker = variant({ name: 'harness.worker_run', status: 'ok', input: { prompt: 'Сверь' } })
  assert.equal(buildItems([notice, worker], null, null).length, 1)
  assert.ok(buildItems([poll], null, null).length)
  assert.ok(buildItems([notice], null, null).length)
  const mailed = variant({ name: 'harness.send_message', input: { to: 'user', body: 'Готово' }, status: 'ok',
    output: '{"accepted":true,"target":"user","receipt":{"state":"published"}}' })
  assert.deepEqual(buildItems([notice, mailed], null, null).map(row => row.kind === 'msg' && row.m.kind), ['assistant'])
  for (const m of [{ ...mailed, deliveryState: 'unknown_delivery' as const },
    { ...mailed, deliveryState: 'cancelled' as const }, { ...mailed, deliveryState: 'not_received' as const },
    { ...mailed, tool: { ...mailed.tool!, unconfirmed: true } },
    { ...mailed, tool: { ...mailed.tool!, outputTruncated: true } }]) {
    assert.ok(items([m]).some(row => row.kind === 'msg' && row.m.kind === 'tool'))
  }
  assert.ok(items([variant({ name: 'harness.send_message', input: { to: 'peer', body: 'Готово' } })]).length)
})

test('a late poll and its permission do not own the following tool group or its scroll position', () => {
  const search: Message = { id: 'search', sessionId: 'owner', turn: 1, at: 2, kind: 'tool', text: '',
    tool: { id: 's', name: 'grep_search', status: 'ok', input: { pattern: 'total' }, output: 'found' } }
  const poll: Message = { ...search, id: 'poll', tool: { id: 'p', name: 'harness.plan_status',
    status: 'running', input: {}, output: null } }
  const note: Message = { ...search, id: 'permission', kind: 'system', tool: null, systemInfo: 'auto-permission',
    autoPermissionToolId: 'p', text: 'Разрешено автоматически: harness.plan_status' }
  for (const prefix of [[], [note, poll], [note, { ...poll, tool: { ...poll.tool!, status: 'ok' as const, output: '{}' } }]]) {
    const [item] = buildItems([...prefix, search], 1, null)
    assert.ok(item.kind === 'tools')
    assert.equal(item.anchor, 'search')
    assert.equal(item.key, 'tools-search')
    assert.ok(item.msgs.some(m => m.id === search.id))
  }
})

test('a growing group keeps its anchor, current command and all rows through the final summary', () => {
  const shell = (id: string, command: string, status: 'running' | 'ok' = 'ok') => ({
    id, sessionId: 'owner', turn: 1, at: 1, kind: 'tool', text: '',
    tool: { id, name: 'shell', status, input: { command }, output: null },
  } as Message)
  const first = shell('1', 'git status')
  const next = shell('2', 'node check.js --token private-value', 'running')
  const last = shell('3', 'git diff')
  const done = shell('2', 'node check.js')
  for (const [messages, turn, label, command] of [
    [[first], 1, 'Выполняет 1 команду', 'git status'],
    [[first, next, last], 1, 'Выполняет 3 команды', 'node check.js --token [скрыто]'],
    [[first, done, last], 1, 'Выполняет 3 команды', 'git diff'],
    [[first, done, last], null, 'Выполнено 3 команды', 'git diff'],
  ] as const) {
    const [item] = buildItems([...messages], turn, null)
    assert.ok(item.kind === 'tools')
    assert.equal(item.anchor, '1')
    assert.equal(item.key, 'tools-1')
    const header = toolRunHeader(item.msgs, !!turn, item.growing)
    assert.equal(header.summary, label)
    assert.equal(header.preview, command)
    assert.equal(header.kind, 'shell')
    assert.deepEqual(item.msgs, messages)
  }
})

test('only the final normal run stays live between calls and retains all its steps on completion', () => {
  const search: Message = { id: 's', sessionId: 'owner', turn: 1, at: 1, kind: 'tool', text: '',
    tool: { id: 's', name: 'grep_search', status: 'ok', input: { pattern: 'total' }, output: 'found' } }
  const command: Message = { ...search, id: 'c', tool: { id: 'c', name: 'run_shell_command',
    status: 'running', input: { command: 'node check.js' }, output: null } }
  const error: Message = { ...command, tool: { ...command.tool!, status: 'error', output: 'failed' } }
  const answer: Message = { ...search, id: 'a', kind: 'assistant', tool: null, text: 'Продолжаю' }
  for (const list of [[search], [search, command], [search, error]]) {
    const [item] = buildItems(list, 1, null)
    assert.ok(item.kind === 'tools' && item.growing)
    assert.equal(item.anchor, search.id)
    assert.equal(item.key, 'tools-s')
    assert.deepEqual(item.msgs, list)
  }
  const list = [search, error, answer, command]
  const runs = buildItems(list, 1, null).filter(item => item.kind === 'tools')
  assert.deepEqual(runs.map(item => [item.anchor, item.growing]), [['s', false], ['c', true]])
  for (const mode of ['normal', 'detailed', 'diagnostic'] as const) {
    const [item] = buildItems([search, error], mode === 'normal' ? null : 1, null, 0, undefined, undefined, mode)
    assert.ok(item.kind === 'tools' && !item.growing)
    assert.deepEqual(item.msgs, [search, error])
  }
})

test('обычная лента скрывает подтверждённый резерв и опрос соседей, сохраняя конфликты и предупреждения', () => {
  const tool = (id: string, output: string, name = 'mcp__harness__worktree_claim'): Message => ({
    id, sessionId: 'owner', turn: 1, at: 1, kind: 'tool', text: '', tool: { id, name, status: 'ok', output },
  })
  const conflict = tool('collision', '{"ok":false,"kind":"physical_collision","file":"package.json"}')
  const entries = [
    tool('claimed', '{"ok":true}'), tool('neighbors', '{"peers":[]}', 'harness.worktree_peers'), conflict,
    tool('overlap', '{"ok":true,"warnings":[{"kind":"path_overlap"}]}'), tool('cut', '{"ok":tr'),
    tool('missing', ''), tool('another', '{"ok":true}', 'mcp__other__worktree_claim'),
    tool('unknown', '{"ok":false}'), tool('bad-peer', '{"error":"failed"}', 'harness.worktree_peers'),
  ]
  const list = (mode: 'normal' | 'detailed' | 'diagnostic') => buildItems(entries, 1, null, 0, undefined, undefined, mode)
    .flatMap(row => row.kind === 'tools' ? row.msgs : []).map(m => m.id)
  assert.deepEqual(list('normal'), entries.slice(2).map(m => m.id))
  assert.deepEqual(list('detailed'), entries.map(m => m.id))
  assert.deepEqual(list('diagnostic'), entries.map(m => m.id))
  assert.equal(toolStatus(conflict.tool!), 'error')
  assert.match(mcpFailure(conflict.tool!)?.reason ?? '', /package\.json/)
  assert.equal(toolStatus(entries[3].tool!), 'ok')
})

test('routine worker checkpoints stay in details, warnings stay visible', () => {
  const rows = ['step', 'repeat', 'stall'].map(status => ({ id: status, sessionId: 'owner', turn: 1, at: 1,
    kind: 'user', text: 'progress', from: 'worker', agentMessage: { subtype: 'worker_checkpoint', status } } as Message))
  const ids = (mode: 'normal' | 'detailed') => buildItems(rows, 1, null, 0, undefined, undefined, mode)
    .flatMap(row => row.kind === 'msg' ? [row.m.id] : [])
  assert.deepEqual(ids('normal'), ['repeat', 'stall'])
  assert.deepEqual(ids('detailed'), ['step', 'repeat', 'stall'])
})

test('a recovered connection needs no extra event outside diagnostics', () => {
  const m: Message = { id: 'recovery', sessionId: 'demo', turn: 1, at: 2, kind: 'system', text: 'Контекст восстановлен',
    recoveryInfo: { status: 'completed', continued: true, confirmationRequired: false, cause: 'connection' } }
  for (const mode of ['normal', 'detailed', 'diagnostic'] as const) {
    const items = buildItems([m], null, null, 0, undefined, undefined, mode)
    assert.deepEqual(items.map(item => item.kind), mode === 'diagnostic' ? ['recovery'] : [])
  }
})

test('a structured recovery completion has its own row between calls and preserves the edit footer', () => {
  const tool = { id: 'tool', sessionId: 'demo', turn: 1, at: 1, kind: 'tool', text: '',
    tool: { id: 'read', name: 'read', status: 'ok' } } as Message
  const edit = { id: 'file-edit', sessionId: 'demo', turn: 1, sourceTurn: 1, file: 'sample.txt', added: 1, removed: 0 }
  const rows = new Map([[turnFilesKey('demo', 1), [edit]]])
  const recovery: Message = { id: 'recovery', sessionId: 'demo', turn: 1, at: 2, kind: 'system', text: 'Контекст восстановлен',
    recoveryInfo: { status: 'completed', confirmationRequired: true, cause: 'compression' } }
  const plain = { ...recovery, id: 'plain', recoveryInfo: undefined }
  const after = { ...tool, id: 'after', at: 3 }
  for (const mode of ['normal', 'detailed', 'diagnostic'] as const) {
    const items = buildItems([tool, recovery, after, plain], null, null, 0, undefined, undefined, mode, rows)
    assert.deepEqual(items.map(item => item.kind), ['tools', 'recovery', 'tools', 'msg', 'recorded-files'])
    assert.deepEqual(items[1], { kind: 'recovery', key: recovery.id, m: recovery })
  }
})

test('recorded edit footer can attach to a page with no tool calls', () => {
  const owner = 'sample'
  const a = { sessionId: owner, turn: 8, sourceTurn: 7, id: 'early-edit', file: 'src/a.js', added: 1, removed: 1 }
  const b = { ...a, id: 'later-edit', sourceTurn: 8, file: 'c:\\sample\\repo\\SRC\\a.js', added: null, removed: null }
  const rows = new Map([[turnFilesKey(owner, 8), [a, b]]])
  const messages = [
    { id: 'same-turn-other-chat', sessionId: 'other', kind: 'assistant', text: 'synthetic', at: 1, turn: 8 },
    { id: 'late-answer', sessionId: owner, kind: 'assistant', text: 'synthetic', at: 2, turn: 8 },
  ] as Message[]
  const items = buildItems(messages, null, null, 0, undefined, undefined, 'normal', rows)
  assert.deepEqual(items.map(item => item.kind), ['msg', 'msg', 'recorded-files'])
  const footer = items.at(-1)
  assert.equal(footer?.kind, 'recorded-files')
  if (footer?.kind === 'recorded-files') {
    assert.deepEqual(groupRecordedTurnFiles(footer.rows, 'C:/sample/repo'), [[a, b]])
  }
  assert.deepEqual(messages.map(message => message.id), ['same-turn-other-chat', 'late-answer'])
})

test('a late empty HTTP page does not hide a successful live edit or duplicate a linked step', () => {
  const live = { sessionId: 'owner', kind: 'tool', id: 'm1', turn: 1, at: 1, text: '',
    tool: { id: 'tool1', name: 'edit', status: 'ok', input: { file_path: 'one.txt', old_string: 'a', new_string: 'b' } } } as Message
  for (const turn of [1, null]) {
    const items = buildItems([live], turn, null, 0, undefined, undefined, 'normal', new Map())
    assert.deepEqual(items.map(i => i.kind), ['msg', 'files'])
  }
  const reply = { ...live, id: 'm2', turn: 2, kind: 'assistant', tool: undefined, text: 'result' } as Message
  const rows = new Map([[turnFilesKey('owner', 2), [
    { sessionId: 'owner', turn: 2, sourceTurn: 1, id: 'm1', file: 'one.txt', added: 1, removed: 1 },
  ]]])
  const grouped = buildItems([live, reply], null, null, 0, undefined, undefined, 'normal', rows)
  assert.deepEqual(grouped.map(item => item.kind), ['msg', 'msg', 'recorded-files'])
})

test('a saved page and a newer socket edit share one footer without losing files or counting an edit twice', () => {
  const edits = ['a', 'b'].map(id => ({ id, sessionId: 'owner', turn: 1, at: 1, kind: 'tool', text: '',
    tool: { id, name: 'edit', status: 'ok', input: { file_path: id + '.txt' } } } as Message))
  const saved = { id: 'a', sessionId: 'owner', turn: 1, sourceTurn: 1, file: 'a.txt', added: 1, removed: 0 }
  const rows = new Map([[turnFilesKey('owner', 1), [saved]]])
  const items = buildItems(edits, null, null, 0, undefined, undefined, 'normal', rows)
  const footer = items.at(-1)
  assert.ok(footer?.kind === 'recorded-files')
  assert.deepEqual(footer.rows.map(r => r.file), ['a.txt', 'b.txt'])
  assert.deepEqual(groupRecordedTurnFiles([saved, saved, { ...saved, file: 'b.txt' }], ''), [[saved], [{ ...saved, file: 'b.txt' }]])
})

test('live requests follow confirmed edits and page boundaries, not streamed text', () => {
  const edit = (id: string, input: unknown = { file_path: id }): Message => ({
    id, sessionId: 'owner', turn: 2, kind: 'tool', text: '', at: 1,
    tool: { id, name: 'edit', status: 'ok', input, output: null },
  })
  const cursor = (tail: Message[], clipped = false, diagnostic = false) => liveTurnEdits(tail, 'owner', 2, clipped, diagnostic).cursor
  const a = edit('a'), b = edit('b')
  const linked: Message = { ...a, id: 'reply', kind: 'user', from: 'user', answerTo: 'q', tool: undefined }
  assert.equal(cursor([a]), '')
  assert.ok(cursor([a], true))
  assert.ok(cursor([linked, a]))
  assert.equal(cursor([linked, a], false, true), '')
  const steer = { ...linked, answerTo: undefined, deliveryVia: 'mcp' as const }
  assert.ok(cursor([steer, a], true))
  const page: TranscriptMeta & { items: Message[] } = { offset: 10, before: steer.id, first: null, refs: [], items: [steer, a] }
  const current = () => liveTurnEdits(page.items, 'owner', 2, true, false, page.editRevision).cursor
  const prior = current()
  assert.equal(beforeTranscriptTail(page, { ...b, kind: 'assistant', tool: undefined }, 5), true)
  assert.equal(current(), prior)
  assert.equal(beforeTranscriptTail(page, b, 5), true)
  assert.notEqual(current(), prior)
  assert.ok(cursor([edit('batch', { file_path: 'a', files: ['a', 'b'] })]))
  assert.equal(cursor([a, b], true), cursor([a, b, { ...linked, kind: 'assistant', text: 'delta' }], true))
  assert.notEqual(cursor([a, b], true), cursor([edit('other'), b], true))
  assert.equal(cursor([a, { ...b, tool: { ...b.tool!, stillRunning: true } }], true), cursor([a], true))
})

test('the live answer replaces the linked footer only for its own session', () => {
  const a = { id: 'a', sessionId: 'owner', turn: 1, sourceTurn: 1, file: 'a', added: 1, removed: 0 }
  const other = { ...a, sessionId: 'other' }
  const live = [{ ...a, turn: 2 }, { ...a, id: 'b', turn: 2, sourceTurn: 2, file: 'b' }]
  const indexed = indexTurnEdits([other, a], live, 2)
  assert.equal(indexed.size, 2)
  assert.deepEqual(indexed.get(turnFilesKey('other', 1)), [other])
  assert.deepEqual(indexed.get(turnFilesKey('owner', 2)), live)
  // A disconnect brings back the loading note after the final history has already arrived.
  const final = [...live, { ...live[1], id: 'c', file: 'c' }]
  assert.deepEqual(indexTurnEdits(final, live, null).get(turnFilesKey('owner', 2)), final)
  assert.deepEqual(indexTurnEdits([a], live, null).get(turnFilesKey('owner', 2)), live)
})

test('CLI history without turn ends at the recorded ReadFile call', () => {
  const last = history.at(-1)
  assert.equal(last.turn, undefined)
  assert.equal(last.tool.name, 'ReadFile')
  const row = buildItems(history, null, null).at(-1)
  assert.equal(row?.kind, 'tools')
  assert.deepEqual(row.msgs, [last])
})

test('a saved operation warning stays visible outside technical messages', () => {
  const warning = { id: 'notice', kind: 'system', systemInfo: 'operation-review', turn: 1, at: 20,
    text: 'Ход прервался во время работы инструмента. Сверьте результат перед продолжением.' } as Message
  assert.deepEqual(buildItems([warning], null, null).map(row => row.kind), ['msg'])
})

test('a trailing technical group without turn stops at the end of the page', () => {
  const note = { id: 'mcp', kind: 'system', text: 'MCP: mock' }
  const row = buildItems([...history, note], null, null, 0, undefined, undefined, 'detailed').at(-1)
  assert.equal(row?.kind, 'technical')
  assert.deepEqual(row.msgs, [note])
})

test('only consecutive confirmed notes to the same worker fold together, with every original retained', () => {
  const note = (id: string, to = 's_reader', extra = {}): Message => ({
    id, sessionId: 'owner', turn: 1, at: Number(id), kind: 'tool', text: '',
    tool: { id, name: 'mcp__harness__send_message', status: 'ok', input: { to, body: 'Note ' + id, ...extra },
      output: JSON.stringify({ accepted: true, target: to, receipt: { state: 'completed', clientMessageId: 'agent-' + id.repeat(40) } }) },
  })
  const pair = [note('1'), note('2')]
  const [group] = buildItems(pair, null, null)
  assert.ok(group.kind === 'mail')
  assert.deepEqual(group.msgs, pair)
  assert.equal(group.target, 's_reader')
  const third = note('3')
  for (const boundary of [note('3', 's_other'), { ...third, turn: 2 }, { ...third, sessionId: 'other' },
    note('3', 's_reader', { expect_reply: true }), note('3', 's_reader', { reply_to: 'id' }),
    note('3', 's_reader', { subtype: 'blocking_finding' }),
    { ...third, tool: { ...third.tool!, status: 'error' as const } },
    { ...third, tool: { ...third.tool!, unconfirmed: true } }]) {
    assert.deepEqual(buildItems([...pair, boundary], null, null).map(row => row.kind), ['mail', 'msg'])
  }
  assert.deepEqual(buildItems(pair, null, null, 0, undefined, undefined, 'detailed').map(row => row.key), ['1', '2'])
  assert.deepEqual(buildItems(pair, null, 1).map(row => row.kind), ['msg', 'new', 'msg'])
});

test('a parent receipt addressed to the user becomes ordinary chat text once per turn', () => {
  const text = 'Проверка завершена'
  const sent: Message = { id: 'm1', sessionId: 'lead', turn: 1, at: 1, kind: 'tool', text: '',
    tool: { id: 't', name: 'mcp__harness__send_message', input: { to: 'parent', body: text }, status: 'ok',
      output: JSON.stringify({ accepted: true, target: 'user', receipt: { state: 'published' } }) } }
  const answer: Message = { id: 'm2', sessionId: 'lead', turn: 1, at: 2, kind: 'assistant', text }
  const recorded: Message = { ...answer, kind: 'system', id: 'saved', outgoingMessage: { to: 'parent', targets: ['user'], subtype: 'info' } }
  for (const msg of [sent, recorded, { ...sent, tool: { ...sent.tool!, input: { to: 'user', body: text }, output: undefined } }]) {
    const [item] = buildItems([msg], null, null)
    assert.ok(item.kind === 'msg' && item.m.kind === 'assistant' && item.m.text === text && !item.m.outgoingMessage)
    assert.deepEqual(buildItems([msg, answer], null, null).map(row => row.key), ['m2'])
    assert.equal(buildItems([msg, { ...answer, turn: 2 }], null, null).length, 2)
    assert.equal(buildItems([msg, { ...answer, sessionId: 'other' }], null, null).length, 2)
    assert.equal(buildItems([msg, { ...answer, text: 'Другой ответ' }], null, null).length, 2)
  }
  assert.equal(buildItems([sent, recorded], null, null).length, 1)
  const [detail] = buildItems([sent], null, null, 0, undefined, undefined, 'detailed')
  assert.ok(detail.kind === 'msg' && detail.m.tool?.output === sent.tool?.output)
  assert.equal(buildItems([sent, answer], null, null, 0, undefined, undefined, 'diagnostic').length, 2)
  for (const tool of [{ ...sent.tool!, status: 'error' as const }, { ...sent.tool!, output: 'invalid' },
    { ...sent.tool!, output: '{"accepted":true,"target":"lead"}' }, { ...sent.tool!, output: '{"accepted":false,"target":"user"}' }]) {
    const [item] = buildItems([{ ...sent, tool }], null, null)
    assert.ok(item.kind === 'msg' && item.m.kind === 'tool')
  }
})

test('inter-chat mail stays visible between grouped calls and outside technical messages', () => {
  const call = history.at(-1)
  const mail = { ...call, id: 'send', tool: { ...call.tool, name: 'mcp__harness__send_message' } }
  const system = { id: 'out', kind: 'system', text: 'MCP: mock', outgoingMessage: { to: 'peer', targets: ['peer'], subtype: 'info' } }
  assert.deepEqual(buildItems([call, mail, system], null, null).map(row => row.kind), ['tools', 'msg', 'msg'])
})

test('protocol residue stays in diagnostics while ordinary examples remain visible', () => {
  const fragment = { ...history.at(-1)!, kind: 'assistant' as const, text: '<｜DSML｜tool_calls>', tool: null, toolSyntaxError: true }
  const visible = buildItems([fragment], null, null)
  assert.doesNotMatch(JSON.stringify(visible), /DSML/)
  assert.match(JSON.stringify(visible), /не запускался/)
  assert.match(JSON.stringify(buildItems([fragment], null, null, 0, undefined, undefined, 'diagnostic')), /DSML/)
  assert.match(JSON.stringify(buildItems([{ ...fragment, toolSyntaxError: false }], null, null)), /DSML/)
})

test('настройка и поиск остаются в подробной ленте, служебные опросы только в диагностике', () => {
  const tool = (id: string, name: string, output = '{"ok":true}', input = {}): Message => ({
    id, sessionId: 'owner', turn: 1, at: 1, kind: 'tool', text: '',
    tool: { id, name, status: 'ok', output, input },
  })
  const hidden = [
    tool('lookup', 'tool_search'), tool('cli', 'list_agents'),
    tool('policy', 'harness.set_test_policy'), tool('assess', 'mcp__harness__assess_work'),
    tool('meta', 'mcp__harness__workspace_ops', '{}', { action: 'areas' }),
    tool('tools', 'mcp__harness__mcp_describe'), tool('tasks', 'harness.task_list'),
  ]
  const visible = [
    tool('warn', 'harness.assess_work', '{"warnings":["missing"]}'),
    tool('bad', 'harness.assess_work', '{"ok":false}'),
    tool('write', 'mcp__harness__workspace_ops', '{}', { action: 'write' }),
    tool('external', 'mcp__other__assess_work'), tool('shell', 'run_shell_command'),
    tool('call', 'harness.mcp_call'), tool('edit', 'harness.task_update'),
    tool('failure', 'harness.assess_work'), tool('running', 'tool_search'),
  ]
  visible[7].tool!.status = 'error'
  visible[8].tool!.status = 'running'
  const rows = [...hidden, ...visible]
  for (const mode of ['normal', 'detailed', 'diagnostic'] as const) {
    const ids = buildItems(rows, 1, null, 0, undefined, undefined, mode)
      .flatMap(row => row.kind === 'tools' ? row.msgs.map(m => m.id) : [row.key])
    const expected = mode === 'normal' ? visible : mode === 'detailed' ? [...hidden.slice(0, 4), ...visible] : rows
    assert.deepEqual(ids, expected.map(m => m.id))
  }
})

test('страницы навыка и квитанции видны в деталях, отказ остаётся в обычной ленте', () => {
  const skill = (id: string, patch: object, phase = 'implementation'): Message => ({
    id, sessionId: 'owner', turn: 1, at: 5, text: '', kind: 'tool',
    tool: { id, name: 'mcp__harness__workflow_skill', input: { name: 'tdd', phase }, status: 'ok',
      output: JSON.stringify({ available: true, name: 'tdd', source: 'plugin', digest: 'a'.repeat(64), ...patch }) },
  })
  const start = skill('start', { offset: 0, text: 'one', nextOffset: 3 })
  const end = skill('end', { offset: 3, text: 'two', nextOffset: null, state: 'full' })
  const duplicate = skill('again', { alreadyDelivered: true, state: 'full' })
  const different = skill('different', { alreadyDelivered: true, state: 'full', digest: 'b'.repeat(64) })
  const list = [start, { ...start, id: 'repeat' }, end, duplicate, different, skill('missing', { available: false })]
  const shown = (rows: Message[], mode: 'diagnostic' | 'normal' | 'detailed') =>
    buildItems(rows, null, null, 0, undefined, undefined, mode).flatMap(row => row.kind === 'tools' ? row.msgs.map(m => m.id) : row.kind === 'msg' ? [row.m.id] : [])
  assert.deepEqual(shown(list, 'normal'), ['missing'])
  assert.deepEqual(shown(list, 'detailed'), ['start', 'end', 'different', 'missing'])
  assert.deepEqual(shown(list, 'diagnostic'), list.map(m => m.id))
  assert.deepEqual(shown([duplicate], 'detailed'), ['again'])
  assert.deepEqual(shown([end, { ...duplicate, turn: 2 }], 'detailed'), ['end', 'again'])
})

test('загрузки не образуют пустую группу и не увеличивают число интеграций рядом с ошибкой плана', () => {
  const call = (id: string, name: string, status: 'ok' | 'error' | 'running' = 'ok'): Message => ({
    id, sessionId: 'owner', turn: 2, at: 5, text: '', kind: 'tool', tool: { id, name, input: null, status, output: null },
  })
  const pages = Array.from({ length: 12 }, (_, i) => call(String(i), 'mcp__harness__workflow_skill'))
  const approval: Message = { ...pages[0], kind: 'system', id: 'notice', tool: null, autoPermissionToolId: '0',
    systemInfo: 'auto-permission', text: 'Разрешено автоматически: mcp__harness__workflow_skill' }
  const pending = call('pending', 'tool', 'running')
  pending.tool!.mcpCall = 'mcp__harness__workflow_skill'
  assert.deepEqual(buildItems([approval, ...pages, pending], 2, 0), [])
  const plan = [call('fail', 'harness.submit_plan', 'error'), call('retry', 'harness.submit_plan')]
  const [group] = buildItems([...pages.slice(0, 3), ...plan, ...pages.slice(3)], null, null)
  assert.ok(group.kind === 'tools')
  assert.deepEqual(group.msgs, plan)
  assert.equal(group.anchor, 'fail')
  const header = toolRunHeader(group.msgs, false, false)
  assert.equal(header.failed, 1)
  assert.doesNotMatch(header.summary, /интеграц/)
  const external = call('lookup', 'mcp__docs__workflow_skill')
  assert.match(toolRunHeader([...group.msgs, external], false, false).summary, /1 интеграция/)
})

test('нативный вызов навыка отделён от предложений, загрузок и технической оркестрации', () => {
  const [use, result] = readFileSync(new URL('../../../../test/fixtures/gigacode.slash.ndjson', import.meta.url), 'utf8')
    .split('\n').slice(1, 3).map(line => JSON.parse(line).message.content[0])
  const native: Message = { sessionId: 'owner', turn: 1, at: 1, id: use.id, text: '', kind: 'tool',
    tool: { id: use.id, name: use.name, input: use.input, output: result.content, status: 'ok' } }
  const skill = (id: string, patch: Partial<NonNullable<Message['tool']>>): Message =>
    ({ ...native, id, tool: { ...native.tool!, id, ...patch } })
  const hidden = [
    skill('offer', { name: 'harness.workflow_skill', input: { name: 'full-task' },
      output: JSON.stringify({ available: true, invocation: { tool: 'skill', args: use.input } }) }),
    skill('technical', { input: { skill: 'harness-orchestration' }, output: 'Skill harness-orchestration loaded' }),
    skill('invalid', { input: { skill: 'C:/secret' } }),
    skill('early', { input: null, displayInput: use.input }),
    skill('deferred', { inputDeferred: true }),
    skill('legacy', { name: 'workflow_skill', input: { name: 'full-task' } }),
  ]
  const failures = [
    skill('error', { name: 'harness.workflow_skill', status: 'error' }),
    skill('denied', { name: 'harness.workflow_skill', output: '{"available":false}' }),
    skill('warning', { name: 'harness.workflow_skill', output: '{"warnings":["check"]}' }),
    skill('technical-error', { input: { skill: 'harness-orchestration' }, status: 'error' }),
    skill('lost', { name: 'harness.workflow_skill', unconfirmed: true }),
    skill('truncated', { name: 'harness.workflow_skill', outputTruncated: true }),
    skill('interrupted', { name: 'harness.workflow_skill', status: 'running' }),
    skill('skipped', { status: 'skipped' }),
  ]
  const namesakes = [
    skill('foreign', { name: 'skill', mcpCall: 'mcp__other__skill' }),
    skill('ambiguous', { name: 'harness.workflow_skill', mcpIdentityConflict: true }),
    skill('mismatch', { name: 'harness.workflow_skill', mcpCall: 'mcp__other__workflow_skill' }),
    skill('shell', { name: 'run_shell_command', input: { command: 'echo workflow_skill' } }),
  ]
  const ids = (rows: Message[]) => buildItems(rows, null, null).flatMap(r => r.kind === 'tools' ? r.msgs.map(m => m.id) : r.kind === 'msg' ? [r.m.id] : [])
  assert.deepEqual(ids(hidden), [])
  assert.deepEqual(ids([...hidden, native, skill('again', {}), ...failures, ...namesakes]),
    [native.id, ...failures.map(m => m.id), ...namesakes.map(m => m.id)])
  assert.deepEqual(ids([native, { ...native, id: 'next', turn: 2 }, { ...native, id: 'peer', sessionId: 'other' }]),
    [native.id, 'next', 'peer'])
  assert.equal(toolStatus(failures[1].tool!), 'error')
  const changed = skill('changed', { name: 'harness.workflow_skill', output: '{"available":true}' })
  assert.deepEqual(ids([changed]), [])
  changed.tool!.output = '{"available":false}'
  assert.deepEqual(ids([changed]), ['changed'])
})

test('only proven recovered protocol errors disappear outside diagnostics', () => {
  const mail = { to: 's_worker', subtype: 'requirements_clarification', body: 'Use assigned folder', plan_revision: 1 }
  const attempt = (id: string, input: unknown, output: object, ok = false): Message => ({
    id, sessionId: 'owner', turn: 1, at: Number(id), text: '', kind: 'tool',
    tool: { id, name: 'mcp__harness__send_message', input, output: JSON.stringify(output), status: ok ? 'ok' : 'error' },
  })
  const stale = { code: 'STATE_CONFLICT', error: 'Поручение изменилось. Сверьте ход и план исполнителя.' }
  const failed = attempt('1', { ...mail, expected_turn: 0 }, stale)
  const receipt = { accepted: true, target: mail.to, receipt: { state: 'completed' } }
  const fixed = attempt('2', { ...mail, expected_turn: 1 }, receipt, true)
  for (const mode of ['normal', 'detailed', 'diagnostic'] as const) {
    const show = (rows: Message[]) => buildItems(rows, null, null, 0, undefined, undefined, mode)
      .flatMap(i => i.kind === 'tools' ? i.msgs.map(m => m.id) : [i.key])
    assert.deepEqual(show([failed, fixed]), mode === 'diagnostic' ? ['1', '2'] : ['2'])
    assert.deepEqual(show([failed]), ['1'])
    for (const row of [attempt('2', { ...mail, body: 'Different' }, receipt, true),
      attempt('2', mail, { ...receipt, target: 'other' }, true),
      attempt('2', mail, { ...receipt, receipt: { state: 'unknown_delivery' } }, true),
      attempt('2', { ...mail, plan_revision: 2 }, receipt, true), { ...fixed, turn: 2 }]) {
      assert.deepEqual(show([failed, row]), ['1', '2'])
    }
    assert.deepEqual(show([attempt('1', mail, { code: 'ACCESS_DENIED' }), fixed]), ['1', '2'])
    const report = (id: string, attemptId: string, response: object, ok: boolean) => {
      const m = attempt(id, { status: 'done', attemptId }, response, ok)
      m.tool!.name = 'mcp__harness__worker_done'
      return m
    }
    const incomplete = report('1', 'a', { code: 'STATE_CONFLICT', error: 'В отчёте отсутствуют обязательные критерии' }, false)
    const review = { ok: true, review: 'started' }
    assert.deepEqual(show([incomplete, report('2', 'a', review, true)]), mode === 'diagnostic' ? ['1', '2'] : ['2'])
    assert.deepEqual(show([incomplete, report('2', 'b', review, true)]), ['1', '2'])
    assert.deepEqual(show([incomplete, report('2', 'a', { ...review, state: 'blocked' }, true)]), ['1', '2'])
  }
})

test('auto permissions do not split adjacent calls, hide errors or repeat their shields', () => {
  const name = 'mcp__external__inspect_context'
  const approval = { kind: 'system', id: 'notice', sessionId: history.at(-1)!.sessionId, systemInfo: 'auto-permission', turn: 1, at: 20,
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
  const grouped = buildItems([other, next], 1, null)
  assert.deepEqual(grouped.map(row => row.kind), ['tools'])
  assert.deepEqual(grouped[0].msgs, [other, next])
  const pending = { ...next, tool: { ...next.tool, name: 'write_file', autoApproved: undefined } }
  const notice = { ...approval, autoPermissionToolId: 'two', text: 'Разрешено автоматически: write_file' }
  const result = buildItems([notice, pending, first], 1, null)
  assert.deepEqual(result.map(row => row.kind), ['tools'])
  assert.equal(result[0].msgs.length, 2)
  assert.equal(result[0].msgs[0].tool?.autoApproved, true)
  assert.equal(pending.tool.autoApproved, undefined)
  assert.deepEqual(buildItems([notice], 1, null).map(row => row.kind), ['msg'])
  assert.deepEqual(buildItems([{ ...other, text: 'Другой формат', autoPermissionToolId: 'two' }, next], 1, null).map(row => row.kind), ['tools'])
})

const request: Message = { id: 'cmd', kind: 'user', from: 'user', text: '/compress', at: 1, turn: 3, sessionId: 'demo', tool: null }

test('active turn comes from the session even when queued or late rows end the page', () => {
  const session = { status: 'running' as const, turnCount: 2 }
  const pending: Message = { ...request, kind: 'tool', id: 'new-edit', turn: 2,
    tool: { id: 'edit', name: 'write_file', input: {}, output: null, status: 'running' } }
  const old = { ...pending, id: 'old-edit', turn: 1 }
  const other = { ...pending, id: 'foreign-edit', sessionId: 'other' }
  const grouped = { ...pending, id: 'read', tool: { ...pending.tool!, id: 'read', name: 'read_file' } }
  const runningTurn = transcriptRunningTurn(session)
  assert.equal(runningTurn, 2)
  const rows = buildItems([old, other, pending, grouped, { ...request, turn: 1 }], runningTurn, null)
  assert.deepEqual(rows.map(row => row.kind), ['msg', 'msg', 'tools', 'msg'])
  assert.deepEqual(rows[2].msgs.map(m => m.id), ['new-edit', 'read'])
  assert.equal(transcriptRunningTurn({ ...session, turnClosing: true }), null)
  assert.equal(transcriptRunningTurn({ status: 'running' }), null)
  assert.equal(transcriptRunningTurn({ status: 'idle', turnCount: 2 }), null)
  assert.equal(transcriptRunningTurn({ ...session, compression: { state: 'running', turn: 3 } }), 3)
})

test('failed edits with empty arguments do not enter the changed files summary', () => {
  const message: Message = { ...request, kind: 'tool', id: 'edit',
    tool: { id: 'edit', name: 'write_file', input: {}, output: 'Synthetic refusal', status: 'ok', exitCode: 1 } }
  assert.deepEqual(buildItems([message], null, null).map(row => row.kind), ['msg'])
  const pending = { ...message, tool: { ...message.tool!, exitCode: undefined, unconfirmed: true, input: { file_path: 'file.txt' } } }
  assert.deepEqual(buildItems([pending], null, null).map(row => row.kind), ['msg'])
})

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
test('confirmed Git results stay in technical details while unresolved warnings and agent replies are visible', () => {
  const saved = { id: 'notice', kind: 'system', turn: 1, at: 20,
    text: 'Коммит 1234abcd1234 подтверждён в origin/release/main. Проверка после коммита вернула код 1.' } as Message
  for (const note of [saved, { ...saved, systemInfo: 'git-confirmed' as const, text: 'Git подтвердил отправку.' },
    { ...saved, text: 'Git подтвердил локальный коммит 1234abcd1234. Рабочее дерево чистое. Повторный запуск не потребовался.' }]) {
    assert.deepEqual(buildItems([note], null, null), [])
    for (const mode of ['detailed', 'diagnostic'] as const) {
      const row = buildItems([note], null, null, 0, undefined, undefined, mode)[0]
      assert.equal(row.kind, 'technical')
      assert.deepEqual(row.msgs, [note])
    }
  }
  for (const m of [{ ...saved, systemInfo: 'operation-review' as const }, { ...saved, kind: 'assistant' as const },
    { ...saved, text: 'Не удалось подтвердить отправку Git.' }]) {
    assert.equal(buildItems([m], null, null)[0].kind, 'msg')
  }
})
