// Run: node --test web/src/lib/attachments.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Element, Root } from 'hast'
import { attachmentName, copyMessageBody, deleteRefs, detachedRefs, displayRefs, isImagePath, markMessageFiles, numberImagesFirst, plainRefs, refSpans, splitAttachments, withAttachments } from './attachments.ts'

test('файл на месте метки, картинка с миниатюрой, примеры кода и посторонние ссылки не изменяются', () => {
  const element = (tagName: string, value: string): Element => ({
    type: 'element', tagName, properties: {}, children: [{ type: 'text', value }],
  })
  const paragraph = element('p', 'Сравни [Файл №2] и [Изображение №1].')
  const sample = element('code', '[Файл №3]')
  const link = element('a', '[Файл №2]')
  const text = element('p', '[Файл №1] [Файл №5]')
  const tree: Root = { type: 'root', children: [paragraph, sample, link, text] }
  const placed = new Set<number>()
  markMessageFiles(['пример.png', 'Отчёт [за май].md', 'данные.txt'], placed)(tree)
  assert.deepEqual(paragraph.children.map(node => node.type === 'element' ? node.properties.attachment : node.value),
    ['Сравни ', 2, ' и ', 1, '.'])
  assert.deepEqual([...placed], [2])
  assert.deepEqual(sample, element('code', '[Файл №3]'))
  assert.deepEqual(link, element('a', '[Файл №2]'))
  assert.deepEqual(text, element('p', '[Файл №1] [Файл №5]'))
})

test('подписи вложений не меняют запрос, положение ссылок и нумерацию после удаления', () => {
  const files = [{ name: 'отчёт [за май].md', image: false }, { name: 'Снимок.png', image: true },
    { name: 'длинное название документа о подтверждении перевода.pdf', image: false }]
  const draft = 'Сравни [Файл №1] с [Изображение №2]\nи [Файл №3] @src'
  const display = displayRefs(draft, files)
  assert.ok(!display.includes('отчёт'), 'отображаемое имя не участвует в переносах текста')
  assert.equal(plainRefs(display), draft)
  const [first, image, last] = refSpans(display)
  assert.deepEqual([first.n, image.n, last.n], [1, 2, 3])
  const removed = deleteRefs(display, first.end, first.end, true)!
  assert.deepEqual(removed.refs, [1])
  assert.equal(plainRefs(removed.text), 'Сравни с [Изображение №1]\nи [Файл №2] @src')
  assert.equal(displayRefs('Текст [Файл №4]', files), 'Текст [Файл №4]')
  const duplicate = '[Файл №1] [Файл №1]'
  assert.deepEqual(deleteRefs(duplicate + ' [Файл №2]', 0, duplicate.length, false),
    { refs: [1], caret: 0, text: '[Файл №1]' })
})

test('копирование сообщения не переносит позиции вложений в другой чат', () => {
  const paths = ['runs/source/attachments/screen.png', 'runs/source/attachments/archive.zip']
  const old = 'Сверь тут [Файл №2] для отчёта.\n[Изображение №1]\n\nНужен результат.'
  const copied = copyMessageBody(old, paths)
  assert.equal(copied, 'Сверь тут для отчёта.\n\nНужен результат.')
  assert.deepEqual(refSpans(copied), [])
  assert.equal(copyMessageBody('[Файл №2]\n[Изображение №1]', paths), '')
  assert.equal(copyMessageBody('Пример [Изображение №3]', paths), 'Пример [Изображение №3]')
  const unrelated = detachedRefs(old)
  const actual = [{ name: 'other.png', image: true }, { name: 'new.txt', image: false }]
  const draft = displayRefs(unrelated + ' [Изображение №1] [Файл №2]', actual)
  const spans = refSpans(draft, actual)
  assert.equal(spans.length, 2)
  assert.equal(deleteRefs(old, old.indexOf('№1'), old.indexOf('№1'), true, []), null)
  assert.equal(deleteRefs('[Файл №1]', 4, 4, true, actual), null)
  const erased = deleteRefs(draft, spans[0].end, spans[0].end, true, actual)!
  assert.deepEqual(erased.refs, [1])
  assert.equal(plainRefs(erased.text), unrelated + ' [Файл №1]')
})

test('картинки нумеруются с единицы независимо от порядка загрузки документов', () => {
  const files = ['plan.md', 'a.png', 'table.csv', 'b.jpg'].map(name => ({ name, image: isImagePath(name) }))
  const text = 'Сравни [Файл №1] [Изображение №2] с [Файл №3] [Изображение №4]'
  const ordered = numberImagesFirst(displayRefs(text, files), files)
  assert.equal(ordered.text, 'Сравни [Файл №3] [Изображение №1] с [Файл №4] [Изображение №2]')
  assert.deepEqual(ordered.files.map(f => f.name), ['a.png', 'b.jpg', 'plan.md', 'table.csv'])
  assert.deepEqual(numberImagesFirst(ordered.text, ordered.files), ordered)
})

test('вложения показывают имя без серверной даты, файлы проекта сохраняют исходное имя', () => {
  assert.equal(attachmentName('C:\\data\\runs\\s_1\\attachments\\20261212-120001-отчёт.md'), 'отчёт.md')
  assert.equal(attachmentName('/data/runs/s_1/attachments/20261212-120001-2-result.csv'), '2-result.csv')
  assert.equal(attachmentName('docs/20261212-120001-review.md'), '20261212-120001-review.md')
})

test('attachments go as a numbered list of paths at the end and come back out of the text', () => {
  const paths = ['C:\\data\\runs\\s_1\\attachments\\shot 1.png', 'C:\\data\\runs\\s_1\\attachments\\log.txt']
  const msg = withAttachments('Картинку видишь?', paths)
  assert.equal(msg, 'Картинку видишь?\n\nВложения:\n1. C:\\data\\runs\\s_1\\attachments\\shot 1.png\n2. C:\\data\\runs\\s_1\\attachments\\log.txt')
  assert.deepEqual(splitAttachments(msg), { text: 'Картинку видишь?', paths })
  assert.deepEqual(splitAttachments(withAttachments('', paths)), { text: '', paths }, 'only files, no text')
  assert.equal(withAttachments('просто текст', []), 'просто текст')
  assert.deepEqual(splitAttachments('Вложения: в середине\nне список'), { text: 'Вложения: в середине\nне список', paths: [] })
  assert.deepEqual([isImagePath('a.JPEG'), isImagePath('a.txt')], [true, false])
})

test('a file attached where the caret is gets its mention there; removing it renumbers the later ones', async () => {
  const { attRef, insertRef, dropRef } = await import('./attachments.ts')
  let r = insertRef('Почему тут ошибка', 'Почему тут'.length, attRef(1, true))
  assert.deepEqual(r, { text: 'Почему тут [Изображение №1] ошибка', caret: 'Почему тут [Изображение №1]'.length })
  r = insertRef(r.text, r.text.length, attRef(2, false))
  assert.equal(r.text, 'Почему тут [Изображение №1] ошибка [Файл №2] ')
  assert.equal(insertRef('', 0, attRef(1, true)).text, '[Изображение №1] ')
  assert.equal(dropRef('a [Изображение №1] b [Файл №2] c [Изображение №3]', 1), 'a b [Файл №1] c [Изображение №2]')
  assert.equal(dropRef('a [Изображение №1] b [Файл №2]', 2), 'a [Изображение №1] b')
})

test('a mention is one token: Backspace / Delete next to it removes it whole, the caret never stops inside', async () => {
  const { deleteRefs, snapCaret } = await import('./attachments.ts')
  const t = 'a [Изображение №1] b [Файл №2] c'
  const end1 = 'a [Изображение №1]'.length
  assert.deepEqual(deleteRefs(t, end1, end1, true), { text: 'a b [Файл №1] c', caret: 1, refs: [1] }, 'Backspace right after it')
  assert.deepEqual(deleteRefs(t, 2, 2, false), { text: 'a b [Файл №1] c', caret: 1, refs: [1] }, 'Delete right before it')
  assert.deepEqual(deleteRefs(t, 5, 5, true), { text: 'a b [Файл №1] c', caret: 1, refs: [1] }, 'from inside')
  assert.equal(deleteRefs(t, 1, 1, true), null, 'plain text deletes as usual')
  assert.equal(deleteRefs(t, end1 + 1, end1 + 1, true), null, 'the space after it is plain text')
  // a selection that cuts into both: both go, their numbers come back for the files
  assert.deepEqual(deleteRefs(t, 6, t.indexOf('№2'), true), { text: 'a c', caret: 1, refs: [2, 1] })
  assert.deepEqual(deleteRefs('[Файл №1] x', 0, 0, false), { text: 'x', caret: 0, refs: [1] })
  assert.deepEqual(deleteRefs('x [Файл №1] ', 'x [Файл №1]'.length, 'x [Файл №1]'.length, true), { text: 'x ', caret: 1, refs: [1] })
  assert.equal(snapCaret(t, 5, -1), 2)
  assert.equal(snapCaret(t, 5, 1), end1)
  assert.equal(snapCaret(t, end1 - 1), end1, 'nearer edge')
  assert.equal(snapCaret(t, 1), 1)
})
