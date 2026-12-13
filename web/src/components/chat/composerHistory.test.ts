import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ComposerHistory, historyShortcut, type DraftSnapshot } from './composerHistory.ts'

function draft(text: string, start = text.length, end = start): DraftSnapshot {
  return { text, start, end, direction: start === end ? 'none' : 'backward', files: [] }
}

test('one burst of typing or repeated backspaces is one reversible edit, separated by a pause or caret move', () => {
  const h = new ComposerHistory()
  h.record(draft(''), draft('а'), 'insertText', 1)
  h.record(draft('а'), draft('аб'), 'insertText', 90)
  h.record(draft('аб'), draft('абв'), 'insertText', 2000)
  h.record(draft('абв', 0), draft('1абв', 1), 'insertText', 2001)
  h.record(draft('1абв'), draft('1аб'), 'deleteContentBackward', 2002)
  h.record(draft('1аб'), draft('1а'), 'deleteContentBackward', 2003)
  assert.deepEqual(h.undo(), draft('1абв'))
  assert.deepEqual(h.undo(), draft('абв', 0))
  assert.deepEqual(h.undo(), draft('аб'))
  assert.deepEqual(h.undo(), draft(''))
  assert.equal(h.undo(), undefined)
  assert.deepEqual(h.redo(), draft('аб'))
  assert.deepEqual(h.redo(), draft('абв'))
  assert.deepEqual(h.redo(), draft('1абв', 1))
  assert.deepEqual(h.redo(), draft('1а'))
})

test('a selection replacement retains direction, and a new edit after undo discards redo', () => {
  const h = new ComposerHistory()
  h.record(draft(''), draft('abc'), 'insertText', 0)
  h.record(draft('abc', 1, 3), draft('ax'), 'insertText', 10)
  h.record(draft('ax'), draft('axy'), 'insertText', 20)
  assert.deepEqual(h.undo(), draft('abc', 1, 3))
  assert.deepEqual(h.redo(), draft('axy'))
  h.undo()
  h.record(draft('abc', 1), draft('a!bc', 2), 'insertText', 30)
  assert.equal(h.redo(), undefined)
  assert.deepEqual(h.undo(), draft('abc', 1))
  assert.deepEqual(h.undo(), draft(''))
})

test('programmatic edits preserve attachment identity and do not coalesce with normal input', () => {
  const h = new ComposerHistory()
  const file = { name: 'a.txt', path: 'a', image: false }
  const image = { name: 'b.png', path: 'b', image: true }
  const first = { ...draft('[Файл №1]'), files: [file] }
  const both = { ...draft('[Файл №2] [Изображение №1]'), files: [image, file] }
  h.record(draft(''), first)
  h.record(first, both)
  h.record(both, { ...draft(both.text + '!'), files: both.files }, 'insertText')
  assert.deepEqual(h.undo(), both)
  assert.deepEqual(h.undo(), first)
  assert.deepEqual(h.redo(), both)
  h.clear()
  assert.equal(h.redo(), undefined)
  assert.equal(h.undo(), undefined)
})

test('bounded history evicts old edits and cannot jump across oversized or sent drafts', () => {
  const h = new ComposerHistory()
  for (let i = 0; i < 200; i++) h.record(draft(String(i)), draft(String(i + 1)))
  let retained = 0
  while (h.undo()) retained++
  assert.ok(retained > 1 && retained <= 64)
  h.clear()
  h.record(draft(''), draft('abc'))
  h.record(draft('abc'), draft('x'.repeat(1_000_000)))
  assert.equal(h.undo(), undefined)
  h.record(draft(''), draft('again'))
  h.undo()
  h.clear()
  assert.equal(h.redo(), undefined)
})

test('physical shortcuts include Cyrillic layouts without intercepting IME, AltGr or unrelated keys', () => {
  const key = { code: 'KeyZ', key: 'я', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false,
    isComposing: false, defaultPrevented: false, keyCode: 90 }
  assert.equal(historyShortcut(key), 'undo')
  assert.equal(historyShortcut({ ...key, shiftKey: true, key: 'Я' }), 'redo')
  assert.equal(historyShortcut({ ...key, code: 'KeyY', key: 'н' }), 'redo')
  assert.equal(historyShortcut({ ...key, ctrlKey: false, metaKey: true }), 'undo')
  for (const change of [{ isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }, { altKey: true },
    { ctrlKey: false }, { code: 'KeyA', key: 'z' }, { code: 'KeyY', shiftKey: true }]) {
    assert.equal(historyShortcut({ ...key, ...change }), undefined)
  }
})
