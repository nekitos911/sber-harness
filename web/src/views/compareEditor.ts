import { Compartment, EditorState, Text } from '@codemirror/state'
import { Decoration, EditorView, highlightWhitespace, keymap, lineNumbers } from '@codemirror/view'
import { syntaxHighlighting } from '@codemirror/language'
import { searchKeymap } from '@codemirror/search'
import { minimalSetup } from 'codemirror'
import type { DiffLine } from '../lib/diff'
import { codeLanguage, codeHighlight } from '../lib/codeSyntax'

interface Pane {
  parent: HTMLElement
  file: string
  side: 'old' | 'next' | 'both'
  lines: DiffLine[]
  indices: (number | null)[]
  marks: Map<number, [number, number]>
  wrap: boolean
  whitespace: boolean
  pick?: (index: number, extend: boolean) => void
  measure: () => void
}

export function compareEditor({ parent, file, side, lines, indices, marks, wrap, whitespace, pick, measure }: Pane) {
  const at = (row: number) => {
    const index = indices[row - 1]
    return index == null ? null : lines[index]
  }
  const doc = Text.of(indices.map(i => i == null ? '' : lines[i].text))
  const width = String(lines.length).length
  const digits = (value?: number | null) => String(value ?? '').padStart(width)
  const numbers = lineNumbers({
    formatNumber(row) {
      const line = at(row)
      const before = side === 'next' ? '' : digits(line?.old) + ' '
      const after = side === 'old' ? '' : digits(line?.new) + ' '
      return before + after + (line?.kind === 'add' ? '+' : line?.kind === 'del' ? '−' : ' ')
    },
    domEventHandlers: pick ? {
      mousedown(view, block, event) {
        const index = indices[view.state.doc.lineAt(block.from).number - 1]
        if (index == null || lines[index].kind === 'note' || lines[index].kind === 'hunk' || (event as MouseEvent).button !== 0) return false
        pick(index, (event as MouseEvent).shiftKey)
        return true
      },
    } : undefined,
  })
  const paints = indices.flatMap((index, row) => {
    const line = doc.line(row + 1)
    const kind = index == null ? 'gap' : lines[index].kind
    const stripe = Decoration.line({ attributes: { 'data-k': kind, 'data-row': String(row) } }).range(line.from)
    const mark = index != null && marks.get(index)
    return mark && mark[0] < mark[1]
      ? [stripe, Decoration.mark({ class: 'compare-word' }).range(line.from + mark[0], line.from + mark[1])]
      : [stripe]
  })
  const title = side === 'old' ? 'До' : side === 'next' ? 'После' : 'Изменения'
  const alignment = new Compartment()
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        minimalSetup, EditorState.readOnly.of(true), EditorView.editable.of(false),
        EditorView.contentAttributes.of({ tabindex: '0', 'aria-readonly': 'true', 'aria-label': title + ' · ' + file }),
        keymap.of(searchKeymap), numbers, wrap ? EditorView.lineWrapping : [],
        whitespace ? highlightWhitespace() : [], codeLanguage(file.split('.').at(-1) ?? '') ?? [],
        syntaxHighlighting(codeHighlight), EditorView.decorations.of(Decoration.set(paints, true)),
        alignment.of([]), EditorView.updateListener.of(update => {
          if (update.viewportChanged || update.geometryChanged) measure()
        }),
      ],
    }),
  })
  // Only the shorter side of a wrapped pair needs extra space. Never
  // insert padding characters into the user's source or selected text.
  const heights = new Map<number, number>()
  const align = (pairs: [number, number][], reset: boolean) => {
    let changed = reset && heights.size > 0
    if (reset) heights.clear()
    for (const [row, height] of pairs) {
      if ((heights.get(row) ?? 0) + 0.5 < height) { heights.set(row, height); changed = true }
    }
    if (!changed) return
    const sizes = [...heights].map(([row, height]) =>
      Decoration.line({ attributes: { style: 'min-height:' + height + 'px' } }).range(doc.line(row).from))
    view.dispatch({ effects: alignment.reconfigure(EditorView.decorations.of(Decoration.set(sizes, true))) })
  }
  return { view, align }
}
