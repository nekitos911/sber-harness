import { test } from 'node:test'
import assert from 'node:assert/strict'
import ReactMarkdown from 'react-markdown'
import type { Root } from 'hast'
import type { Message } from '../../types'
import { compactionSummary, isContextCompacting, markContextCompactions, quietCompactionTurns, readContextCompaction } from './contextCompaction.ts'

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

const msg = (turn: number, kind: Message['kind'], text: string, from?: string): Message =>
  ({ id: kind + turn, sessionId: 'test', at: turn, kind, text, from, turn }) as Message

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
