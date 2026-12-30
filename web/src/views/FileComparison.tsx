import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { ArrowDown, ArrowUp, Check, ClipboardCopy, Columns2, Ellipsis, FileText, Files, FolderOpen, MessageSquarePlus, Pilcrow, Rows2, WrapText } from 'lucide-react'
import { IconButton, MenuButton, RefreshButton } from '../components/ui'
import { copy, openFile, REVEAL } from '../components/WorktreeMenu'
import { AgentComment } from '../components/AgentComment'
import { openTab, useFeature } from '../store'
import { changeAt, compareRows, type ChangeBlock } from '../lib/comparison'
import { emphasis, type DiffFile } from '../lib/diff'
import { compareEditor } from './compareEditor'
import './FileComparison.css'

type Scope = 'tree' | 'staged' | 'base'
interface Props {
  cwd: string
  path: string
  file: DiffFile
  scope: Scope
  source?: string
  onScope?: (scope: Scope) => void
  onAll?: () => void
  openSource?: boolean
  fragments?: boolean
  target?: { line?: number | null } | null
  split: boolean
  onSplit: (split: boolean) => void
  refresh?: () => void
  busy: boolean
  error: string | null
}

const scopeNames = { tree: 'Рабочее дерево', staged: 'Индекс Git', base: 'От базовой ветки' }
function lane(changes: ChangeBlock[], kind: 'added' | 'removed') {
  const x = kind === 'added' ? 1 : 0
  return changes.filter(c => c[kind]).map(c => 'M' + x + ' ' + c.from + 'h1V' + (c.to + 1) + 'H' + x + 'Z').join('')
}

export function FileComparison({ cwd, path, file, scope, source, onScope, onAll, split, onSplit, refresh, busy, error,
  openSource = true, target, fragments = false }: Props) {
  const [wrap, setWrap] = useState(false)
  const [whitespace, setWhitespace] = useState(false)
  const [folded, setFolded] = useState(false)
  const [selected, setSelected] = useState<{ lines: DiffFile['lines']; from: number; to: number } | null>(null)
  const [active, setActive] = useState(0)
  const [narrow, setNarrow] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const first = useRef<HTMLDivElement>(null)
  const second = useRef<HTMLDivElement>(null)
  const thumb = useRef<HTMLSpanElement>(null)
  const anchor = useRef<{ before: number | null; after: number | null } | null>(null)
  const move = useRef<(row: number, align?: 'center' | 'start') => void>(() => {})
  const drag = useRef<{ id: number; offset: number } | null>(null)
  const activeBlock = useRef(0)
  const sideBySide = split && !narrow
  const writable = file.status !== 'deleted'
  const reveal = useFeature('open-file')
  const sep = cwd.includes('\\') ? '\\' : '/'
  const absolute = openSource && cwd ? cwd.replace(/[\\/]+$/, '') + sep + path.replaceAll('/', sep) : path
  const basenameAt = Math.max(absolute.lastIndexOf('\\'), absolute.lastIndexOf('/')) + 1
  const lines = file.lines
  const { rows, changes } = useMemo(() => compareRows(lines, sideBySide, folded, fragments), [lines, sideBySide, folded, fragments])
  const marks = useMemo(() => emphasis(lines), [lines])
  const rails = useMemo(() => ({ add: lane(changes, 'added'), del: lane(changes, 'removed') }), [changes])
  const current = Math.min(active, changes.length - 1)
  const activate = (index: number) => {
    if (activeBlock.current === index) return
    activeBlock.current = index
    setActive(index)
  }
  const pick = (index: number, extend: boolean) => setSelected(prev => ({
    lines, from: extend && prev?.lines === lines ? prev.from : index, to: index,
  }))
  const go = (n: number) => {
    if (!changes.length) return
    const index = (n + changes.length) % changes.length
    activate(index)
    move.current(changes[index].from)
  }

  useLayoutEffect(() => {
    const target = root.current!
    const resize = () => { if (target.clientWidth) setNarrow(target.clientWidth < 550) }
    const observer = new ResizeObserver(resize)
    resize()
    observer.observe(target)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (!first.current || !rows.length) return
    let frame = 0, reset = false, disposed = false, driver = 0
    const synced = new Map<HTMLElement, number>()
    const panes: ReturnType<typeof compareEditor>[] = []
    function measure() {
      if (!frame && !disposed) frame = requestAnimationFrame(paint)
    }
    function paint() {
      frame = 0
      const view = panes[driver].view
      const scroller = view.scrollDOM
      if (!scroller.clientHeight) return
      const top = scroller.scrollTop
      const firstBlock = view.lineBlockAtHeight(top)
      const firstRow = view.state.doc.lineAt(firstBlock.from).number - 1
      const lastRow = view.state.doc.lineAt(view.lineBlockAtHeight(top + scroller.clientHeight).from).number - 1
      const selectedBlock = changes[activeBlock.current]
      const mid = view.lineBlockAtHeight(top + scroller.clientHeight / 2)
      const center = rows[(fragments && selectedBlock ? selectedBlock.from : view.state.doc.lineAt(mid.from).number - 1)]
      anchor.current = { before: center?.old != null ? lines[center.old].old : null, after: center?.next != null ? lines[center.next].new : null }
      if (!selectedBlock || selectedBlock.to < firstRow || selectedBlock.from > lastRow) {
        activate(changeAt(changes, Math.round((firstRow + lastRow) / 2)))
      }
      const frac = Math.min(1, (lastRow + 1 - firstRow) / rows.length)
      const ratio = firstRow / Math.max(1, rows.length - (lastRow + 1 - firstRow))
      if (thumb.current) {
        const track = thumb.current.parentElement!.clientHeight
        const size = Math.min(track, Math.max(14, track * frac))
        thumb.current.style.height = size + 'px'
        thumb.current.style.transform = 'translateY(' + Math.max(0, ratio * (track - size)) + 'px)'
      }
      if (!sideBySide) return
      // Wrapped offscreen lines have estimated heights. Align the same
      // logical row, even when the editors estimate different scroll ranges.
      const other = panes[1 - driver].view
      const peer = other.scrollDOM
      const target = other.lineBlockAt(other.state.doc.line(firstRow + 1).from).top + top - firstBlock.top
      const pending: [number, number][] = []
      if (wrap) for (const block of view.viewportLineBlocks) {
        const number = view.state.doc.lineAt(block.from).number
        const otherLine = other.state.doc.line(number)
        if (otherLine.from < other.viewport.from || otherLine.from > other.viewport.to) continue
        const opposite = other.lineBlockAt(otherLine.from)
        if (Math.abs(opposite.height - block.height) > 0.5) pending.push([number, Math.max(block.height, opposite.height)])
      }
      if (Math.abs(peer.scrollTop - target) > 0.5) {
        peer.scrollTop = target
        synced.set(peer, peer.scrollTop)
      }
      if (!wrap) return
      for (const pane of panes) pane.align(reset ? [] : pending, reset)
      if (reset) { reset = false; measure() }
    }
    const shared = { file: path, lines, marks, whitespace, wrap, pick: writable && cwd ? pick : undefined, measure }
    panes.push(compareEditor({ ...shared, parent: first.current, side: sideBySide ? 'old' : 'both', indices: rows.map(row => row.old) }))
    if (sideBySide) panes.push(compareEditor({ ...shared, parent: second.current!, side: 'next', indices: rows.map(row => row.next) }))
    const stop = new AbortController()
    const resize = new ResizeObserver(() => { reset = true; measure() })
    for (const [index, { view }] of panes.entries()) {
      resize.observe(view.scrollDOM)
      const el = view.scrollDOM
      el.addEventListener('scroll', () => {
        if (!el.clientHeight) return
        if (synced.get(el) !== el.scrollTop) driver = index
        synced.delete(el)
        measure()
      }, { passive: true, signal: stop.signal })
    }
    let jumping = 0
    move.current = (row, align = 'center') => {
      const index = Math.min(rows.length - 1, Math.max(0, row))
      // Only scroll the code. EditorView.scrollIntoView can move the outer
      // PR page as well and hide the toolbar under its sticky file tree.
      cancelAnimationFrame(jumping)
      jumping = requestAnimationFrame(() => {
        const view = panes[driver].view
        const block = view.lineBlockAt(view.state.doc.line(index + 1).from)
        const offset = align === 'center' ? Math.max(0, (view.scrollDOM.clientHeight - block.height) / 2) : 0
        view.scrollDOM.scrollTop = Math.max(0, block.top + view.documentPadding.top - offset)
        measure()
      })
    }
    const saved = anchor.current
    const restore = saved == null ? -1 : rows.findIndex(row =>
      (saved.after != null && row.next != null && lines[row.next].new === saved.after) ||
      (saved.before != null && row.old != null && lines[row.old].old === saved.before))
    const start = restore >= 0 ? restore : changes[activeBlock.current]?.from ?? changes[0]?.from ?? 0
    activate(changeAt(changes, start))
    move.current(start)
    return () => {
      disposed = true
      resize.disconnect()
      stop.abort()
      cancelAnimationFrame(frame)
      cancelAnimationFrame(jumping)
      for (const { view } of panes) view.destroy()
    }
  }, [rows, changes, lines, sideBySide, marks, whitespace, wrap, path, writable, cwd, fragments])

  useLayoutEffect(() => {
    if (!target?.line) return
    const added = lines.findIndex(l => l.new === target.line)
    const sourceRow = added < 0 ? lines.findIndex(l => l.old === target.line) : added
    const row = rows.findIndex(pair => pair.old === sourceRow || pair.next === sourceRow)
    if (row < 0) return
    activate(changeAt(changes, row))
    move.current(row)
    const pane = sideBySide && added >= 0 ? second : first
    pane.current?.querySelector<HTMLElement>('.cm-content')?.focus({ preventScroll: true })
  }, [target, lines])

  const scrollAt = (event: PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const fraction = Math.min(1, Math.max(0, (event.clientY - bounds.top - (drag.current?.offset ?? 0)) / bounds.height))
    const row = Math.min(rows.length - 1, Math.floor(fraction * rows.length))
    const index = changeAt(changes, row)
    activate(index)
    const change = changes[index]
    const margin = Math.ceil(3 * rows.length / bounds.height)
    if (change && event.type === 'pointerdown' && row >= change.from - margin && row <= change.to + margin) go(index)
    else move.current(row)
  }
  const picked = selected && selected.lines.slice(Math.min(selected.from, selected.to), Math.max(selected.from, selected.to) + 1)
    .filter(l => l.kind !== 'hunk' && l.kind !== 'note')
  const firstLine = picked?.[0], lastLine = picked?.at(-1)
  const detail = source ?? scopeNames[scope]
  return <div ref={root} className="diff-view git-diff-view file-comparison"
    onKeyDown={e => {
      if (e.key === 'F7' && !e.altKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); go(current + (e.shiftKey ? -1 : 1)) }
    }}>
    <div className="file-bar comparison-bar">
      <span className="mono comparison-path" data-tip={absolute + '\n' + detail}>
        <span className="comparison-directory ellipsis">{absolute.slice(0, basenameAt)}</span>
        <span className="ellipsis">{absolute.slice(basenameAt)}</span>
        <span className="comparison-suffix"> (сравнение)</span>
      </span>
      <span className="diff-stat num"><span className="add">+{file.added}</span> <span className="del">−{file.removed}</span></span>
      {detail !== scopeNames.tree && <span className="comparison-source ellipsis">{detail}</span>}
      <span className="grow" />
      {refresh && <RefreshButton compact busy={busy} tip="Обновить изменения" onClick={refresh} />}
      {writable && openSource && <IconButton size="sm" label="Открыть вкладку файла" icon={<FileText />} onClick={() => openTab({ kind: 'file', cwd, path })} />}
      {!narrow && <IconButton size="sm" label={split ? 'Сравнивать в одной колонке' : 'Сравнивать рядом'} icon={split ? <Rows2 /> : <Columns2 />}
        aria-pressed={split} onClick={() => onSplit(!split)} />}
      <IconButton size="sm" label="Предыдущее изменение" aria-keyshortcuts="Shift+F7" icon={<ArrowUp />} onClick={() => go(current - 1)} />
      <IconButton size="sm" label="Следующее изменение" aria-keyshortcuts="F7" icon={<ArrowDown />} onClick={() => go(current + 1)} />
      <MenuButton label="Действия со сравнением" icon={<Ellipsis />} placement="bottom-end" className="icon-btn-sm" items={[
        ...(openSource && reveal && writable ? [{ label: REVEAL, icon: <FolderOpen />, onSelect: () => openFile(path, 'reveal', cwd) }] : []),
        ...(openSource ? [{ label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => copy(absolute, 'путь') }] : []),
        { label: 'Копировать относительный путь', icon: <ClipboardCopy />, onSelect: () => copy(path, 'относительный путь') },
        { label: 'Перенос строк', icon: wrap ? <Check /> : <WrapText />, divider: true, hint: wrap ? 'Вкл.' : 'Выкл.', onSelect: () => setWrap(!wrap) },
        { label: 'Показывать пробельные символы', icon: whitespace ? <Check /> : <Pilcrow />, hint: whitespace ? 'Вкл.' : 'Выкл.', onSelect: () => setWhitespace(!whitespace) },
        { label: folded ? 'Показать контекст' : 'Свернуть контекст', icon: <Rows2 />, onSelect: () => setFolded(!folded) },
        ...(writable && cwd ? [{ label: 'Комментарий к изменению', icon: <MessageSquarePlus />, onSelect: () => {
          const pair = rows[changes[current]?.from]
          if (pair) pick(pair.next ?? pair.old!, false)
        } }] : []),
        ...(onAll ? [{ label: 'Все файлы', divider: true, icon: <Files />, onSelect: onAll }] : []),
        ...(onScope ? (Object.keys(scopeNames) as Scope[]).map(s => ({ label: scopeNames[s], icon: s === scope ? <Check /> : undefined, onSelect: () => onScope(s) })) : []),
      ]} />
    </div>
    {error && <p role="alert" className="error">Показана предыдущая версия. {error}</p>}
    <div className="comparison-body">
      <div className="diff-table comparison-pane" ref={first} data-comments={writable || undefined} />
      {sideBySide && <div className="diff-table comparison-pane" ref={second} data-comments={writable || undefined} />}
      <div className="comparison-map" role="slider" aria-orientation="vertical" aria-label="Обзор изменений" tabIndex={0}
        aria-valuemin={1} aria-valuemax={changes.length} aria-valuenow={current + 1}
        aria-valuetext={`Изменение ${current + 1} из ${changes.length}`}
        onKeyDown={e => {
          const target = ({ Home: 0, End: changes.length - 1, ArrowUp: current - 1, ArrowDown: current + 1 } as Record<string, number>)[e.key]
          if (target != null) { e.preventDefault(); go(target) }
        }}
        onPointerDown={e => {
          if (e.button !== 0) return
          const box = thumb.current!.getBoundingClientRect()
          const inside = e.clientY >= box.top && e.clientY <= box.bottom
          drag.current = { id: e.pointerId, offset: inside ? e.clientY - box.top - box.height / 2 : 0 }
          e.currentTarget.setPointerCapture(e.pointerId)
          if (!inside) scrollAt(e)
        }}
        onPointerMove={e => { if (drag.current?.id === e.pointerId) scrollAt(e) }}
        onWheel={e => { if (first.current) first.current.querySelector('.cm-scroller')?.scrollBy(0, e.deltaY) }}
        onLostPointerCapture={() => { drag.current = null }}>
        <span ref={thumb} className="comparison-window" />
        <svg aria-hidden viewBox={`0 0 2 ${rows.length}`} preserveAspectRatio="none">
          <path className="comparison-del" d={rails.del} vectorEffect="non-scaling-stroke" />
          <path className="comparison-add" d={rails.add} vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
    </div>
    {picked && firstLine && lastLine && <AgentComment cwd={cwd} path={path} from={firstLine.new ?? firstLine.old} to={lastLine.new ?? lastLine.old}
      snippet={picked.map(line => (line.kind === 'del' ? '-' : line.kind === 'add' ? '+' : ' ') + line.text).join('\n')} onDone={() => setSelected(null)} />}
  </div>
}
