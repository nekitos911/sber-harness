import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorSelection, EditorState } from '@codemirror/state'
import { markdownEdit, type MarkdownAction } from './markdownCommands.ts'

const editor = (doc: string, anchor = 0, head = doc.length) =>
  EditorState.create({ doc, selection: { anchor, head } })
const apply = (state: EditorState, action: MarkdownAction) => state.update(markdownEdit(state, action)).state

test('empty Markdown accepts typing inside marks and after headings', () => {
  for (const [action, expected] of [
    ['bold', '**текст**'], ['italic', '_текст_'], ['strike', '~~текст~~'],
    ['h1', '# текст'], ['h2', '## текст'], ['h3', '### текст'],
    ['task', '- [ ] текст'], ['ordered', '1. текст'], ['bullet', '- текст'], ['quote', '> текст'],
  ] as const) {
    const state = apply(editor(''), action)
    assert.equal(state.update(state.replaceSelection('текст')).newDoc.toString(), expected)
  }
})

test('inline formatting preserves reverse selection and toggles off', () => {
  const initial = editor('до слово после', 8, 3)
  const bold = apply(initial, 'bold')
  assert.equal(bold.doc.toString(), 'до **слово** после')
  assert.equal(bold.selection.main.anchor, 10)
  assert.equal(bold.selection.main.head, 5)
  const plain = apply(bold, 'bold')
  assert.ok(plain.doc.eq(initial.doc))
  assert.ok(plain.selection.eq(initial.selection))
})

test('lists retain indentation and exclude a trailing line selected only at column zero', () => {
  const original = '  one\n  two\nend'
  const state = editor(original, 0, original.indexOf('end'))
  const ordered = apply(state, 'ordered')
  assert.equal(ordered.doc.toString(), '  1. one\n  2. two\nend')
  const tasks = apply(ordered, 'task')
  assert.equal(tasks.doc.toString(), '  - [ ] one\n  - [ ] two\nend')
  assert.equal(apply(tasks, 'task').doc.toString(), original)
  assert.equal(apply(apply(editor('title'), 'h1'), 'h3').doc.toString(), '### title')
})

test('link and image commands select the destination for immediate replacement', () => {
  for (const action of ['link', 'image'] as const) {
    const state = apply(editor('пример'), action)
    const { from, to } = state.selection.main
    assert.equal(state.sliceDoc(from, to), 'https://')
    assert.equal(state.update(state.replaceSelection('img.png')).newDoc.toString(),
      (action === 'image' ? '!' : '') + '[пример](img.png)')
  }
})

test('multiple cursors on the same line produce only one list marker', () => {
  const state = EditorState.create({
    doc: 'first second',
    selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(8)]),
    extensions: [EditorState.allowMultipleSelections.of(true)],
  })
  const result = apply(state, 'bullet')
  assert.equal(result.doc.toString(), '- first second')
  assert.deepEqual(result.selection.ranges.map(r => r.head), [3, 10])
})
