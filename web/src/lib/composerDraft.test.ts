import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sameComposerDraft, sameDraftBody, separateQueueDraft } from './composerDraft.ts'

const draft = { text: 'Уточнение [Вставленный текст №1]', files: [], reply: null }
const reply = { id: 'm1', turn: 1, author: 'assistant' as const, text: 'Первый ответ' }

test('при возврате из очереди разные цитаты требуют отдельных черновиков, даже если на диске выбрана вторая', () => {
  const local = { ...draft, text: 'К первому', reply }
  const other = { ...draft, text: 'Ко второму', reply: { ...reply, id: 'm2', text: 'Второй ответ' } }
  const reloaded = { ...local, reply: other.reply }
  assert.equal(separateQueueDraft(local, other), true)
  assert.equal(separateQueueDraft(local, draft), true)
  assert.equal(separateQueueDraft({ ...draft, text: '' }, other), false)
  assert.equal(separateQueueDraft(local, { ...other, reply }), false)
  assert.equal(sameDraftBody(local, reloaded), true)
  assert.equal(sameDraftBody(local, other), false)
})

test('после загрузки вставки нельзя отправлять прежнюю версию ответа с добавленной, снятой или изменённой цитатой', () => {
  const quoted = { ...draft, reply }
  assert.equal(sameComposerDraft(draft, quoted), false)
  assert.equal(sameComposerDraft(quoted, draft), false)
  for (const change of [{ id: 'm2' }, { excerpt: true }, { text: 'Другой фрагмент' }]) {
    assert.equal(sameComposerDraft(quoted, { ...draft, reply: { ...reply, ...change } }), false)
  }
  assert.equal(sameComposerDraft(quoted, { ...draft, reply: { ...reply } }), true)
})

test('проверка учитывает текст и порядок файлов, даже когда подписи в поле остались прежними', () => {
  const files = [{ path: 'a.txt' }, { path: 'b.txt' }]
  const before = { ...draft, files }
  assert.equal(sameComposerDraft(before, { ...before, text: 'Новый текст' }), false)
  assert.equal(sameComposerDraft(before, draft), false)
  assert.equal(sameComposerDraft(before, { ...draft, files: [...files].reverse() }), false)
  assert.equal(sameComposerDraft(before, { ...draft, files: files.map(file => ({ ...file })) }), true)
})
