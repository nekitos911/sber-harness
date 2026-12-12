import { EditorSelection, type EditorState, type TransactionSpec } from '@codemirror/state'

const marks = { bold: '**', italic: '_', strike: '~~' }
const prefixes = { h1: '# ', h2: '## ', h3: '### ', bullet: '- ', task: '- [ ] ', quote: '> ' }
export type MarkdownAction = keyof typeof marks | keyof typeof prefixes | 'ordered' | 'link' | 'image'

/** One editor transaction per button, including multi-line selections. */
export function markdownEdit(state: EditorState, action: MarkdownAction): TransactionSpec {
  if (action === 'bold' || action === 'italic' || action === 'strike') {
    const mark = marks[action]
    return state.changeByRange(range => {
      const { from, to } = range
      const wrapped = from >= mark.length && state.sliceDoc(from - mark.length, from) === mark &&
        state.sliceDoc(to, to + mark.length) === mark
      const shift = wrapped ? -mark.length : mark.length
      return {
        changes: wrapped
          ? [{ from: from + shift, to: from }, { from: to, to: to - shift }]
          : [{ from, insert: mark }, { from: to, insert: mark }],
        range: EditorSelection.range(range.anchor + shift, range.head + shift),
      }
    })
  }
  if (action === 'link' || action === 'image') {
    return state.changeByRange(({ from, to }) => {
      const image = action === 'image'
      const label = state.sliceDoc(from, to) || (image ? 'Описание' : 'Ссылка')
      const start = (image ? '![' : '[') + label + ']('
      const url = 'https://'
      const pos = from + start.length
      return {
        changes: { from, to, insert: start + url + ')' },
        range: EditorSelection.range(pos, pos + url.length),
      }
    })
  }

  // A selection ending at column zero does not include that next line.
  const lines = new Set<number>()
  for (const { from, to } of state.selection.ranges) {
    const last = state.doc.lineAt(Math.max(from, to - 1)).number
    for (let n = state.doc.lineAt(from).number; n <= last; n++) lines.add(n)
  }
  const edits = Array.from(lines, (number, index) => {
    const line = state.doc.line(number)
    const text = line.text.trimStart()
    const from = line.from + line.length - text.length
    const prefix = action === 'ordered' ? `${index + 1}. ` : prefixes[action]
    const alternatives = action === 'quote' ? [prefix] : action.startsWith('h')
      ? [prefixes.h1, prefixes.h2, prefixes.h3]
      : [prefixes.task, prefixes.bullet, `${index + 1}. `]
    return { from, prefix, previous: alternatives.find(p => text.startsWith(p)) ?? '' }
  })
  const remove = edits.every(edit => edit.previous === edit.prefix)
  const changes = state.changes(edits.map(({ from, prefix, previous }) => ({
    from, to: from + previous.length, insert: remove ? '' : prefix,
  })))
  return { changes, selection: state.selection.map(changes, 1) }
}
