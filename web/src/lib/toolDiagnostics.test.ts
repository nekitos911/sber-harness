import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Message, ToolCall } from '../types'
import { buildItems } from '../components/chat/turnItems.ts'
import { stepDiagnostic } from './toolDiagnostics.ts'
import { toolRunHeader } from './toolRun.ts'

function call(id: string, name: string, output: string, patch: Partial<ToolCall> = {}): Message {
  return { id, sessionId: 'owner', turn: 1, at: 1, text: '', kind: 'tool',
    tool: { id, name, input: {}, output, status: 'error', ...patch } }
}

function rows(messages: Message[], mode: 'normal' | 'detailed' | 'diagnostic' = 'normal') {
  return buildItems(messages, null, null, 0, undefined, undefined, mode).flatMap(row => row.kind === 'tools' ? row.msgs : [])
}

function first(messages: Message[]) {
  return stepDiagnostic(rows(messages)[0])
}

const question = 'Подтвердить PRIVATE?'

test('a successful MCP transport does not mark a deferred worker report as sent', () => {
  for (const state of ['input_pending', 'waiting_reply', 'reply_required', 'reply_unavailable', 'waiting_command']) {
    const msg = call(state, 'mcp__harness__worker_done', JSON.stringify({ ok: false, state, next: 'PRIVATE' }), { status: 'ok' })
    const view = stepDiagnostic(msg)
    assert.equal(view?.label, 'Сдача отложена')
    assert.equal(view?.waiting, true)
    assert.doesNotMatch(JSON.stringify(view), /PRIVATE/)
  }
  assert.equal(stepDiagnostic(call('ok', 'mcp__harness__worker_done', '{"ok":true,"state":"accepted"}', { status: 'ok' })), undefined)
})
const ask = call('a', 'mcp__harness__ask', 'Request timed out', { input: { question } })
const card: Message = { id: 'm1', sessionId: 'owner', turn: 1, at: 2, kind: 'question', text: '', tool: null,
  question: { id: 'm1', source: 'harness', text: question, options: [] } }
const answer = { ...card, question: { ...card.question!, answered: true, answer: 'PRIVATE' } }

test('старый тайм-аут сопоставляется только с одной исходной карточкой этого чата и хода', () => {
  assert.equal(first([ask, card])?.label, 'Ждёт ответа')
  assert.equal(first([ask, answer])?.label, 'Ответ сохранён')
  assert.equal(toolRunHeader(rows([ask, answer]), false, false).failed, 0)
  assert.doesNotMatch(JSON.stringify(first([ask, answer])), /PRIVATE|Request timed out/)
  for (const other of [[], [answer, card], [answer, { ...ask, id: 'second' }], [{ ...answer, turn: 2 }],
    [{ ...answer, sessionId: 'other' }], [{ ...answer, question: { ...answer.question, text: question + '!' } }],
    [{ ...answer, question: { ...answer.question, source: 'routing' } }],
    [{ ...answer, question: { ...answer.question, originSessionId: 'other' } }],
    [{ ...answer, question: { ...answer.question, answerDelivery: 'not_received' as const } }],
    [{ ...answer, question: { ...answer.question, resolved: 'cancelled' } }],
    [{ ...card, question: { ...card.question!, answered: true } }]]) {
    assert.equal(first([ask, ...other])?.label, 'Тайм-аут')
    assert.ok(toolRunHeader(rows([ask, ...other]), false, false).failed)
  }
  assert.equal(ask.tool?.status, 'error')
  assert.equal(first([{ ...ask, tool: { ...ask.tool!, output: 'Access denied' } }, card]), undefined)
})

test('новая квитанция ask привязана к ID, ожидание команды не выдаётся за ответ', () => {
  const pending = call('a', 'harness.ask', JSON.stringify({ state: 'pending', questionId: 'm1', expectedTurn: 1, waitMs: 0 }), { status: 'ok' })
  const other = { ...card, id: 'm2' }
  assert.equal(stepDiagnostic(rows([pending, other, answer], 'detailed')[0])?.label, 'Ответ сохранён')
  assert.equal(first([pending, other])?.label, 'Вопрос отправлен')
  assert.equal(stepDiagnostic(rows([pending, card], 'diagnostic')[0])?.label, 'Ждёт ответа')
  for (const q of [card, answer]) {
    assert.deepEqual(buildItems([pending, q], null, null).map(row => row.key), [q.id])
    const group = rows([call('n', 'read_file', 'no'), pending, q])
    assert.deepEqual(group.map(r => r.id), ['n'])
    assert.equal(toolRunHeader(group, false, false).failed, 1)
  }
  const wait = call('wait', 'harness.ask', '{"state":"waiting_workers","waitMs":0}', { status: 'ok' })
  assert.equal(first([wait])?.title, 'Ожидание исполнителей')
  assert.equal(first([wait])?.question, undefined)
})

const refusal = '[tool_call bridge refused] Deferred tool "mcp__harness__plan_status" is not registered in this session. Run tool_search again to inspect the available tools.'
const bridge = call('bridge', 'tool', refusal)
const status = call('status', 'harness.plan_status', '{"hasPlan":false}', { status: 'ok' })

test('отказ моста снимается только после подтверждённого чтения плана, даже если опрос скрыт', () => {
  for (const name of ['tool', 'ToolCall', 'tool_call', 'mcp__harness__plan_status']) {
    const failed = call('bridge', name, refusal)
    assert.equal(first([failed])?.title, 'Проверка плана')
    assert.equal(first([failed, status])?.label, 'Проверено повторно')
    assert.equal(toolRunHeader(rows([failed, status]), false, false).failed, 0)
  }
  assert.equal(first([call('read', 'read_file', refusal)]), undefined)
  assert.equal(first([call('bad', 'tool', refusal + ' extra')]), undefined)
  assert.equal(first([call('ok', 'tool', refusal, { status: 'ok' })]), undefined)
  for (const later of [{ ...status, turn: 2 }, { ...status, sessionId: 'other' },
    ...[{ name: 'tool_search' }, { name: 'mcp__other__plan_status' }, { output: '{}' }, { outputTruncated: true },
      { unconfirmed: true }, { mcpIdentityConflict: true }, { status: 'error' as const }]
      .map(patch => ({ ...status, tool: { ...status.tool!, ...patch } }))]) {
    assert.equal(first([bridge, later])?.label, 'Недоступно')
  }
  assert.equal(first([status, bridge])?.label, 'Недоступно')
})

test('только адресная автоматическая проверка из следующего хода снимает отказ моста', () => {
  const original = { ...bridge, id: 'm-original' }
  const next = { ...status, turn: 2, tool: { ...status.tool!, planLookupFor: original.id } }
  assert.equal(first([original, next])?.label, 'Проверено повторно')
  const group = rows([original, bridge, next])
  assert.equal(toolRunHeader(group, false, false).failed, 1)
  assert.equal(stepDiagnostic(group[1])?.label, 'Недоступно')
  for (const later of [{ ...next, turn: 3 }, { ...next, turn: 1 }, { ...next, sessionId: 'other' },
    ...[{ planLookupFor: bridge.tool!.id }, { planLookupFor: undefined }, { unconfirmed: true }, { outputTruncated: true },
      { mcpIdentityConflict: true }, { name: 'tool_search' }, { name: 'mcp__other__plan_status' },
      { output: '{"hasPlan":false,"error":"denied"}' }, { output: '{}' }, { status: 'error' as const }]
      .map(patch => ({ ...next, tool: { ...next.tool, ...patch } }))]) {
    assert.equal(first([original, later])?.label, 'Недоступно')
  }
})

const node = { id: 'review', workspaceId: 'w', goal: 'PRIVATE', access: 'read' }
const args = { nodes: [{ ...node, requiredMcp: [{ server: 'harness' }] }], token: 'PRIVATE', path: 'D:/PRIVATE' }
const name = 'submit_plan'
function rejected(reason: string, code: string, input: unknown = args) {
  const error = { isError: true, content: [{ type: 'text', text: JSON.stringify({ tool: name, code, error: reason }) }] }
  const output = "MCP tool 'submit_plan' reported tool error for function call: " + JSON.stringify({ name, args: input }) +
    ' with response: ' + JSON.stringify([{ functionResponse: { name, response: { error } } }])
  return call('failed', 'mcp__harness__submit_plan', output, { input })
}
const failed = rejected('Неверный requiredMcp', 'TOOL_ERROR')
const admission = { id: 'p', owner: 'owner', revision: 1, hasPlan: true, nodes: [node] }
const accepted = call('passed', 'harness.submit_plan', JSON.stringify(admission), { status: 'ok', input: { nodes: [node] } })

test('первая попытка остаётся в группе, в счётчик входит только неисправленная ошибка', () => {
  const other = { ...rejected('Неверный requiredMcp', 'ACCESS_DENIED'), id: 'other' }
  const current = rejected('Ошибка в nodes[0].requiredMcp[0].server.', 'ADMISSION_REJECTED')
  for (const m of [failed, current]) for (const mode of ['normal', 'detailed', 'diagnostic'] as const) {
    const group = rows([m, other, accepted], mode)
    assert.deepEqual(group.map(r => r.id), ['failed', 'other', 'passed'])
    assert.equal(toolRunHeader(group, false, false).failed, 1)
    assert.equal(stepDiagnostic(group[0])?.label, 'Исправлено')
    assert.match(stepDiagnostic(group[0])?.details ?? '', /requiredMcp/)
    assert.equal(stepDiagnostic(group[1])?.label, 'Нет доступа')
    assert.doesNotMatch(JSON.stringify(group.map(stepDiagnostic)), /PRIVATE|D:|with response|TOOL_ERROR/)
    assert.equal(group[0].tool, m.tool)
    assert.equal(m.tool?.status, 'error')
  }
  assert.equal(first([failed])?.label, 'План отклонён')
  assert.match(first([current])?.description ?? '', /Шаг 1/)
})

test('чужой, неподтверждённый или более ранний план не исправляет отказ', () => {
  for (const later of [{ ...accepted, sessionId: 'other' }, { ...accepted, turn: 2 },
    ...[{ input: { nodes: [{ ...node, goal: 'other' }] } }, { output: '{}' }, { outputTruncated: true },
      { output: JSON.stringify({ ...admission, owner: 'other' }) }, { output: JSON.stringify({ ...admission, error: 'failed' }) },
      { unconfirmed: true }, { mcpIdentityConflict: true }, { name: 'harness.plan_status' }, { exitCode: 1 }]
      .map(patch => ({ ...accepted, tool: { ...accepted.tool!, ...patch } }))]) {
    assert.equal(first([failed, later])?.label, 'План отклонён')
  }
  assert.equal(toolRunHeader(rows([accepted, failed]), false, false).failed, 1)
})

test('история .108 без input сверяет все узлы из обёртки с квитанцией, включая границу UTF-8', () => {
  const short = { id: 'a', workspaceId: 'w1', goal: 'Прочитать файл' }
  const common = 'я'.repeat(238) // 476 байт, очередной символ займёт два
  const long = { ...node, goal: common + 'яяя PRIVATE with response: [не ответ]' }
  const old = rejected('Неверный requiredMcp', 'TOOL_ERROR', { nodes: [short, long] })
  old.tool!.input = null
  const ok = (nodes: unknown[]) => call('new', 'harness.submit_plan', JSON.stringify({ ...admission, nodes }),
    { status: 'ok', input: null })
  const preview = { ...long, goal: common + '…' }
  const success = ok([short, preview])
  assert.equal(first([old, success])?.label, 'Позже план принят')
  assert.match(first([old, success])?.description ?? '', /сокращены/)
  assert.match(first([old, success])?.details ?? '', /отклонили/)
  assert.equal(toolRunHeader(rows([old, success]), false, false).failed, 0)
  assert.equal(first([old, ok([short, long])])?.label, 'Исправлено')
  const withInput = (goal: string) => ({ ...success, tool: { ...success.tool!, input: { nodes: [short, { ...long, goal }] } } })
  assert.equal(first([old, withInput(long.goal)])?.label, 'Исправлено')
  assert.equal(first([old, withInput(long.goal + ' другая цель')])?.label, 'План отклонён')
  for (const other of [[preview], [short, { ...preview, goal: common.slice(1) + '…' }],
    [{ ...short, id: 'bad' }, preview], [{ ...short, workspaceId: 'other' }, preview], [short, short]]) {
    assert.equal(first([old, ok(other)])?.label, 'План отклонён')
  }
  assert.equal(toolRunHeader(rows([{ ...old, tool: { ...old.tool!, output: old.tool!.output!.slice(0, -1) } }, success]), false, false).failed, 1)
})

test('внутренняя переписка как внешняя зависимость объясняется только по полям отклонённого вызова', () => {
  const reject = (server: string, tool: string) => {
    const m = rejected('Неверный requiredMcp', 'TOOL_ERROR', { nodes: [{ ...node, requiredMcp: [{ server, tool }] }] })
    return { ...m, tool: { ...m.tool!, input: null } }
  }
  const internal = reject('harness', 'send_message')
  for (const list of [[internal], [internal, accepted]]) {
    assert.match(first(list)?.details ?? '', /переписку/)
    assert.doesNotMatch(JSON.stringify(first(list)), /PRIVATE|send_message|harness|with response/)
  }
  for (const other of [reject('other', 'send_message'), reject('harness', 'plan_status')]) {
    assert.doesNotMatch(first([other, accepted])?.details ?? '', /переписку/)
  }
})

test('подробности остановки не повторяют сырую ошибку и учитывают статус карточки', () => {
  const stop = (failed: Message, extra: Message[] = []) => {
    const notice: Message = { id: 'notice', kind: 'system', systemInfo: 'tool-stop', tool: null, at: 3,
      text: 'Агент остановился после ошибки инструмента. Нет итогового ответа.',
      turn: 1, sessionId: 'owner', stoppedToolMessageId: failed.id }
    const row = buildItems([failed, ...extra, notice], null, null).find(m => m.key === notice.id)
    return row?.kind === 'msg' ? row.stopDetails ?? '' : ''
  }
  assert.match(stop(ask, [answer]), /ответ сохранён/)
  assert.match(stop(bridge), /Проверка плана/)
  assert.doesNotMatch(stop(bridge), /tool_call|plan_status/)
  const direct = call('plan', 'harness.submit_plan', '{"code":"TOOL_ERROR","error":"D:/PRIVATE","token":"PRIVATE"}')
  assert.match(stop(direct), /Передача плана/)
  assert.doesNotMatch(stop(direct), /PRIVATE|D:|TOOL_ERROR/)
})

test('остановка после одного поиска видна независимо от слов в уведомлении', () => {
  const search = call('search', 'tool_search', 'mcp__harness__plan_status', { status: 'ok' })
  const stop: Message = { id: 'notice', kind: 'system', systemInfo: 'tool-stop', tool: null, at: 3,
    text: 'Агент не сообщил состояние плана. Проверьте, вернул ли plan_status результат.',
    turn: 2, sessionId: 'owner', stoppedToolMessageId: null }
  const list = [bridge, { ...search, turn: 2 }, stop]
  assert.equal(first(list)?.label, 'Недоступно')
  assert.ok(buildItems(list, null, null).some(row => row.kind === 'msg' && row.m === stop && !!row.stopDetails))
})
