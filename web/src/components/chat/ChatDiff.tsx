import { useEffect, useRef, type CSSProperties } from 'react'
import { DiffLines } from '../DiffLines'
import type { DiffLine } from '../../lib/diff'
import './ChatDiff.css'

const PREVIEW = 180

// Paint syntax over DiffLines' text and inline marks without replacing its selectable DOM.
function highlight(root: HTMLElement, file: string, lines: DiffLine[], segments: typeof import('../../lib/codeSyntax').codeSegments) {
  const language = file.split('.').at(-1) ?? ''
  const cells = root.querySelectorAll<HTMLElement>('.dr .dc')
  const painted: [string, Range][] = []
  for (const side of ['old', 'new']) {
    const texts: string[] = []
    const nodes: { node: Node; offset: number }[] = []
    let offset = 0
    lines.forEach((line, i) => {
      if (side === 'old' ? line.kind === 'add' : line.kind === 'del') return
      const code = line.kind !== 'hunk' && line.kind !== 'note' ? line.text : ''
      texts.push(code)
      if (code && cells[i] && (side === 'new' || line.kind === 'del')) {
        const walk = document.createTreeWalker(cells[i], NodeFilter.SHOW_TEXT)
        let at = offset
        for (let node = walk.nextNode(); node; node = walk.nextNode()) {
          nodes.push({ node, offset: at })
          at += node.nodeValue!.length
        }
      }
      offset += code.length + 1
    })
    if (!nodes.length) continue
    let i = 0
    for (const { from, to, className } of segments(texts.join('\n'), language)) {
      if (!className) continue
      while (i < nodes.length && nodes[i].offset + nodes[i].node.nodeValue!.length <= from) i++
      for (let j = i; j < nodes.length && nodes[j].offset < to; j++) {
        const { node, offset } = nodes[j]
        const range = document.createRange()
        range.setStart(node, Math.max(0, from - offset))
        range.setEnd(node, Math.min(to - offset, node.nodeValue!.length))
        painted.push(['chat-diff-' + className, range])
      }
    }
  }
  // Publish only after both sides have been parsed. A failed parse must not retain
  // ranges referring to the first side after the chat is closed.
  for (const [name, range] of painted) {
    if (!CSS.highlights.has(name)) CSS.highlights.set(name, new Highlight())
    CSS.highlights.get(name)!.add(range)
  }
  return () => {
    for (const [name, range] of painted) {
      const group = CSS.highlights.get(name)
      group?.delete(range)
      if (!group?.size) CSS.highlights.delete(name)
    }
  }
}

export function ChatDiff({ file, lines }: { file: string; lines: DiffLine[] }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const root = ref.current
    if (!root || typeof Highlight === 'undefined' || !CSS.highlights || lines.length > PREVIEW ||
        lines.reduce((n, l) => n + l.text.length, 0) > 24_000) return
    let active = true
    let clear: (() => void) | undefined
    void import('../../lib/codeSyntax').then(({ codeSegments }) => {
      if (active) clear = highlight(root, file, lines, codeSegments)
    }).catch(() => {}) // The plain diff remains readable if the optional language chunk fails.
    return () => { active = false; clear?.() }
  }, [file, lines])
  const max = lines.reduce((n, l) => Math.max(n, l.old ?? 0, l.new ?? 0), 0)
  const style = max >= 10000 ? { '--chat-line-digits': String(max).length + 'ch' } as CSSProperties : undefined
  return <div ref={ref} className="chat-diff" style={style}>
    <DiffLines lines={lines} numbers={max > 0} label={'Изменения ' + file} limit={PREVIEW} />
  </div>
}
