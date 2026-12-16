import { test } from 'node:test'
import assert from 'node:assert/strict'
import ReactMarkdown from 'react-markdown'
import type { Root } from 'hast'
import type { Message } from '../../types'
import { compactionText, compactionView, compactionSummary, compressionActivity, compressionDetail, isContextCompacting, markContextCompactions, previewAnswer, quietCompactionTurns, readContextCompaction } from './contextCompaction.ts'

const cli = 'IMPORTANT: This conversation approached the input token limit for DeepSeek-V4.1-Flash-1017. A compressed context will be sent for future messages (compressed from: 186462 to 60376 tokens).'

function tags(text: string, opts = true) {
  const result: string[] = []
  const capture = () => (root: Root) => {
    for (const node of root.children) if (node.type === 'element') result.push(node.tagName)
  }
  ReactMarkdown({ children: text, rehypePlugins: opts ? [markContextCompactions, capture] : [capture] })
  return result
}

test('the exact CLI success paragraph becomes a quiet event without consuming adjacent Markdown', () => {
  assert.deepEqual(readContextCompaction(cli), { model: 'DeepSeek-V4.1-Flash-1017', before: 186462, after: 60376 })
  assert.equal(compactionSummary(186462, 60376), '186,5 тыс. → 60,4 тыс. токенов')
  assert.deepEqual(tags(cli), ['aside'])
  assert.deepEqual(tags(`До сжатия.\n\n${cli}\n\nПосле сжатия.`), ['p', 'aside', 'p'])
  assert.deepEqual(tags(cli, false), ['p'])
})

test('quotes, examples and unfinished or impossible compaction stay as Markdown', () => {
  assert.deepEqual(tags(`> ${cli}`), ['blockquote'])
  assert.deepEqual(tags('```text\n' + cli + '\n```'), ['pre'])
  assert.deepEqual(tags('    ' + cli), ['pre'])
  assert.deepEqual(tags('`' + cli + '`'), ['p'])
  assert.deepEqual(tags('«' + cli + '»'), ['p'])
  assert.deepEqual(tags('- ' + cli), ['ul'])
  assert.deepEqual(tags('Например: ' + cli), ['p'])
  assert.deepEqual(tags(cli.split(' (compressed')[0]), ['p'])
  assert.equal(readContextCompaction(cli.replace('60376', '186462')), null)
  assert.equal(readContextCompaction(cli.replace('60376', '0')), null)
})

test('only an active server-declared phase shows compaction progress', () => {
  assert.equal(isContextCompacting({ status: 'running', phase: 'compacting' }), true)
  assert.equal(isContextCompacting({ status: 'running', phase: 'streaming' }), false)
  assert.equal(isContextCompacting({ status: 'error', phase: 'compacting' }), false)
})

test('only actual system compaction paragraphs bypass the information icon', () => {
  assert.deepEqual(compactionText(cli)?.notice, readContextCompaction(cli))
  const mixed = cli + '\n\nИзменения проверены.'
  assert.equal(compactionText(mixed)?.text, mixed)
  for (const text of ['Обычная заметка', 'Пример: ' + cli, '> ' + cli, '~~~\n\n' + cli + '\n\n~~~', cli.slice(0, 100)]) {
    assert.equal(compactionText(text), null)
  }
})

const msg = (turn: number, kind: Message['kind'], text: string, from?: string): Message =>
  ({ id: kind + turn, sessionId: 'test', at: turn, kind, text, from, turn }) as Message

test('only exact compaction paragraphs leave a preview, with real replies and code preserved', () => {
  const preview = (text: string) => previewAnswer(msg(4, 'assistant', text))
  assert.equal(preview(cli + '\r\n'), '')
  assert.equal(preview(cli + '\r\n\r\nОтвет.'), 'Ответ.')
  assert.equal(preview('\n' + cli + '\n\n**Ответ.**'), '**Ответ.**')
  assert.equal(preview('До.\n\n' + cli + '\n\nПосле.').replace(/\s+/g, ' '), 'До. После.')
  assert.equal(preview('Ответ.\n\n' + cli), 'Ответ.')
  for (const text of ['> ' + cli, '    ' + cli, '~~~text\n\n' + cli + '\n\n~~~', cli.slice(0, 100),
    cli.replace('60376', '0'), 'Пример: ' + cli]) assert.equal(preview(text), text)
  for (const message of [msg(4, 'user', cli), msg(4, 'system', cli, 'worker'),
    { ...msg(4, 'assistant', cli), link: 'https://example.invalid' }]) assert.equal(compactionView(message), null)
  assert.equal(previewAnswer({ ...msg(4, 'assistant', cli), displayText: 'Ответ.' }), 'Ответ.')
})

test('only the isolated explicit compaction turn loses metadata', () => {
  const request = msg(2, 'user', '/compress', 'user')
  const model = msg(2, 'system', 'Модель: DeepSeek-V4.1-Flash-1017')
  const quiet = quietCompactionTurns([
    msg(1, 'assistant', 'Предыдущий ответ'),
    request, model, msg(2, 'assistant', cli),
    msg(3, 'user', 'Уточнение', 'user'), msg(3, 'assistant', 'Следующий ответ'),
  ])
  assert.deepEqual([...quiet.keys()], [2])
  assert.equal(quiet.get(2)?.hasOutcome, true)
  assert.equal(quietCompactionTurns([request, model]).get(2)?.hasOutcome, false)
  assert.equal(quietCompactionTurns([request, msg(2, 'error', 'Сбой')]).get(2)?.hasOutcome, true)
  for (const content of [msg(2, 'assistant', 'Содержательный ответ'), msg(2, 'tool', ''), msg(2, 'assistant', '    ' + cli),
    msg(2, 'system', 'Модель: child', 'worker'), msg(2, 'user', 'От дочернего агента', 'worker')]) {
    assert.equal(quietCompactionTurns([request, model, content]).size, 0)
  }
  assert.equal(quietCompactionTurns([msg(2, 'user', '/compress', 'harness'), model]).size, 0)
})

test('the durable server compaction state governs the progress line', () => {
  assert.equal(isContextCompacting({ status: 'running', phase: 'streaming', compression: { state: 'running', turn: 2 } }), true)
  assert.equal(isContextCompacting({ status: 'running', phase: 'compacting', compression: { state: 'completed', turn: 2 } }), false)
})

test('retry label names the attempt and shows only a real delay', () => {
  const running = { state: 'running' as const, turn: 1, retryAttempt: 1, retryLimit: 2, retryAt: 5500 }
  assert.equal(compressionActivity(null), 'Сжимает контекст')
  assert.equal(compressionActivity({ ...running, freshContext: true }), 'Переносит задачу в новый контекст')
  assert.equal(compressionActivity(running, 3200), 'Сжатие контекста · повтор 1 из 2 через 3 с')
  assert.equal(compressionActivity({ ...running, retryAttempt: 2 }, 6000), 'Сжимает контекст · повтор 2 из 2')
})

test('compression details retain real failure reasons, count and status without guessing the cause', () => {
  assert.equal(compressionDetail(null), null)
  const result = { state: 'failed' as const, turn: 1, at: 1, attempts: 2 }
  assert.equal(compressionDetail({ ...result, reason: 'exhausted', httpStatus: 503 }), 'Повторы исчерпаны · 2 из 2 · HTTP 503')
  assert.equal(compressionDetail({ ...result, attempts: 0, reason: 'interrupted' }), 'Повтор пропущен · требуется сверка')
  assert.equal(compressionDetail({ ...result, attempts: 0, reason: 'interrupted', blocker: 'pending_tool' }),
    'Нет результата вызова инструмента')
  assert.equal(compressionDetail({ ...result, attempts: 0, reason: 'interrupted', blocker: 'tool_failed', httpStatus: 503 }),
    'Инструмент завершился с ошибкой. Нужно сверить результат · HTTP 503')
  assert.equal(compressionDetail({ ...result, attempts: 1, reason: 'interrupted', blocker: 'session_changed' }),
    'Сеанс изменился или остановлен · 1 из 2')
  assert.equal(compressionDetail({ ...result, freshContext: true }), 'Повторов сжатия: 2 · работа продолжена в новом контексте')
  assert.equal(compressionDetail({ ...result, state: 'completed', before: 600, after: 120 }), '600 → 120 токенов · повторов 2')
})

test('the queue explanation supersedes only an equivalent compression error', () => {
  const turn = quietCompactionTurns([
    msg(2, 'user', '/compress', 'user'),
    { ...msg(2, 'error', 'Сбой сжатия'), id: 'plain' },
    { ...msg(2, 'error', 'Другая ошибка'), id: 'distinct' },
    { ...msg(2, 'error', 'Сбой сжатия. Очередь сохранена и ждёт вашего решения.'), id: 'summary' },
  ]).get(2)
  assert.equal(turn?.repeats.get('plain')?.id, 'summary')
  assert.equal(turn?.repeats.has('distinct'), false)
})

test('a summary without diagnostics never replaces the original compression stderr', () => {
  const original = { ...msg(2, 'error', 'Сбой.\n\nstderr:\nПервый подробный вывод'), id: 'original' }
  const other = { ...msg(2, 'error', 'Сбой.\n\nstderr:\nДругая причина'), id: 'other' }
  const summary = { ...msg(2, 'error', 'Сбой.. Очередь сохранена и ждёт вашего решения.'), id: 'summary' }
  const turns = quietCompactionTurns([msg(2, 'user', '/compress', 'user'), original, other, summary])
  assert.equal(turns.get(2)?.repeats.get('summary'), original)
  assert.equal(turns.get(2)?.repeats.has('other'), false)
})

const command = msg(3, 'user', '/compress', 'user')
const compressed = 'Compressing context...Context compressed (~64224 -> ~207).'

test('a command result keeps the original token estimates and uses Russian compact notation', () => {
  const expected = { before: 64224, after: 207 }
  const note = msg(3, 'system', 'Модель: demo')
  for (const raw of [compressed, compressed.replace('...Context', '...\nContext'), 'Context compressed (~64224 -> ~207).\n']) {
    assert.deepEqual(quietCompactionTurns([command, note, msg(3, 'assistant', raw)]).get(3)?.result, expected)
    assert.deepEqual(tags(raw), ['p'])
  }
  const split = [command, msg(3, 'assistant', 'Compressing context...'), msg(3, 'assistant', 'Context compressed (~64224 -> ~207).')]
  assert.deepEqual(quietCompactionTurns(split).get(3)?.result, expected)
  assert.equal(compactionSummary(64224, 207), '64,2 тыс. → 207 токенов')
  assert.equal(compactionSummary(784400, 68400), '784,4 тыс. → 68,4 тыс. токенов')
  assert.equal(compactionSummary(1001, 1000).replace(/\s/g, ' '), '1 001 → 1 000 токенов')
})

test('context commands with instructions, quotes, agent mail, unsafe numbers or mixed output stay intact', () => {
  const answer = msg(3, 'assistant', compressed)
  for (const request of [{ ...command, text: '/compress ещё' }, { ...command, text: '    /compress' },
    { ...command, displayText: 'Вопрос' }, { ...command, imported: true }, { ...command, from: 'worker' },
    { ...command, reply: { id: 'm', text: 'Что это?', author: 'user' as const, turn: 1 } },
    { ...command, command: { name: 'compress', text: 'Инструкция', file: 'compress.md' } }]) {
    assert.equal(quietCompactionTurns([request, answer]).size, 0)
  }
  for (const raw of ['Compressing context...', '    ' + compressed, '> ' + compressed, compressed + '\nДополнение',
    '`' + compressed + '`', compressed.replace('207', '0'), compressed.replace('207', '64224'),
    compressed.replace('64224', '9007199254740992')]) {
    assert.equal(quietCompactionTurns([command, { ...answer, text: raw }]).size, 0, raw)
  }
  for (const other of [answer, msg(3, 'error', 'Сбой'), msg(3, 'tool', ''), msg(3, 'assistant', 'Результаты'),
    msg(3, 'user', 'Уточнение'), msg(3, 'system', 'Модель: demo', 'other')]) {
    assert.equal(quietCompactionTurns([command, answer, other]).size, 0)
  }
  assert.equal(quietCompactionTurns([command, { ...answer, from: 'agent' }]).size, 0)
  assert.equal(quietCompactionTurns([command, { ...answer, link: 'https://example.invalid' }]).size, 0)
  assert.equal(quietCompactionTurns([{ ...command, deliveryState: 'unknown_delivery' }, answer]).size, 0)
  assert.equal(quietCompactionTurns([command, msg(3, 'system', 'Модель: demo · MCP: cli ✗'), answer]).size, 0)
  assert.equal(quietCompactionTurns([command, msg(3, 'assistant', 'Compressing context...'), answer]).size, 0)
})
