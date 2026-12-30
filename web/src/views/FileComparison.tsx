import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Check, ClipboardCopy, Columns2, Ellipsis, FileText, Files, FolderOpen, MessageSquarePlus, Pilcrow, Rows2, WrapText } from 'lucide-react'
import { IconButton, MenuButton, RefreshButton } from '../components/ui'
import { copy, openFile, REVEAL } from '../components/WorktreeMenu'
import { AgentComment } from '../components/AgentComment'
import { openTab, useFeature, useStore } from '../store'
import type { DiffFile } from '../lib/diff'
import type { compareEditor } from './compareEditor'
import { DiffLines } from '../components/DiffLines'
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

export function FileComparison({ cwd, path, file, scope, source, onScope, onAll, split, onSplit, refresh, busy, error,
  openSource = true, target, fragments = false }: Props) {
  const [wrap, setWrap] = useState(false)
  const [whitespace, setWhitespace] = useState(false)
  const [folded, setFolded] = useState(false)
  const [selected, setSelected] = useState<{ lines: DiffFile['lines']; from: number; to: number } | null>(null)
  const [count, setCount] = useState<number | null>(null)
  const [failed, setFailed] = useState(false)
  const [narrow, setNarrow] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const instance = useRef<ReturnType<typeof compareEditor> | null>(null)
  const dark = useStore(s => s.scheme === 'dark')
  const writable = file.status !== 'deleted'
  const reveal = useFeature('open-file')
  const sep = cwd.includes('\\') ? '\\' : '/'
  const absolute = openSource && cwd ? cwd.replace(/[\\/]+$/, '') + sep + path.replaceAll('/', sep) : path
  const basenameAt = Math.max(absolute.lastIndexOf('\\'), absolute.lastIndexOf('/')) + 1
  const lines = file.lines
  const settings = { split, wrap, folded, whitespace, dark }
  const current = useRef({ settings, line: target?.line })
  useLayoutEffect(() => {
    current.current.settings = settings
    instance.current?.update(settings)
  }, [split, wrap, folded, whitespace, dark])
  useLayoutEffect(() => {
    current.current.line = target?.line
    if (target?.line) instance.current?.reveal(target.line)
  }, [target])
  useLayoutEffect(() => {
    const container = host.current!
    const resize = () => { if (container.clientWidth) setNarrow(container.clientWidth < 550) }
    const observer = new ResizeObserver(resize)
    observer.observe(container)
    resize()
    let alive = true
    setFailed(false)
    setCount(null)
    const pick = (index: number, extend: boolean) => setSelected(prev => ({
      lines, from: extend && prev?.lines === lines ? prev.from : index, to: index,
    }))
    void import('./compareEditor').then(({ compareEditor }) => {
      if (!alive) return
      const view = compareEditor(container, path, lines, fragments, current.current.settings,
        writable && cwd ? pick : undefined, setCount)
      instance.current = view
      if (current.current.line) view.reveal(current.current.line)
    }).catch(() => { if (alive) setFailed(true) })
    return () => {
      alive = false
      observer.disconnect()
      instance.current?.dispose()
      instance.current = null
    }
  }, [lines, path, fragments, writable, cwd])

  const picked = selected && selected.lines.slice(Math.min(selected.from, selected.to), Math.max(selected.from, selected.to) + 1)
    .filter(l => l.kind !== 'hunk' && l.kind !== 'note')
  const firstLine = picked?.[0], lastLine = picked?.at(-1)
  const detail = source ?? scopeNames[scope]
  return <div className="diff-view git-diff-view file-comparison"
    onKeyDownCapture={e => {
      if (e.key === 'F7' && !e.altKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); e.stopPropagation(); instance.current?.go(e.shiftKey ? 'previous' : 'next') }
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
      <IconButton size="sm" label="Предыдущее изменение" aria-keyshortcuts="Shift+F7" icon={<ArrowUp />} disabled={!count} onClick={() => instance.current?.go('previous')} />
      <IconButton size="sm" label="Следующее изменение" aria-keyshortcuts="F7" icon={<ArrowDown />} disabled={!count} onClick={() => instance.current?.go('next')} />
      <MenuButton label="Действия со сравнением" icon={<Ellipsis />} placement="bottom-end" className="icon-btn-sm" items={[
        ...(openSource && reveal && writable ? [{ label: REVEAL, icon: <FolderOpen />, onSelect: () => openFile(path, 'reveal', cwd) }] : []),
        ...(openSource ? [{ label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => copy(absolute, 'путь') }] : []),
        { label: 'Копировать относительный путь', icon: <ClipboardCopy />, onSelect: () => copy(path, 'относительный путь') },
        { label: 'Перенос строк', icon: wrap ? <Check /> : <WrapText />, divider: true, hint: wrap ? 'Вкл.' : 'Выкл.', onSelect: () => setWrap(!wrap) },
        { label: 'Показывать пробельные символы', icon: whitespace ? <Check /> : <Pilcrow />, hint: whitespace ? 'Вкл.' : 'Выкл.', onSelect: () => setWhitespace(!whitespace) },
        { label: folded ? 'Показать контекст' : 'Свернуть контекст', icon: <Rows2 />, onSelect: () => setFolded(!folded) },
        ...(writable && cwd ? [{ label: 'Комментарий к изменению', icon: <MessageSquarePlus />, onSelect: () => instance.current?.comment() }] : []),
        ...(onAll ? [{ label: 'Все файлы', divider: true, icon: <Files />, onSelect: onAll }] : []),
        ...(onScope ? (Object.keys(scopeNames) as Scope[]).map(s => ({ label: scopeNames[s], icon: s === scope ? <Check /> : undefined, onSelect: () => onScope(s) })) : []),
      ]} />
    </div>
    {error && <p role="alert" className="error">Показана предыдущая версия. {error}</p>}
    <div className="comparison-body" aria-label="Строки diff" role="region">
      <div className="comparison-monaco" ref={host} hidden={failed} data-changes={count ?? undefined}
        aria-busy={count === null && !failed} />
      {count === null && !failed && <div className="comparison-loading" role="status">Открываем сравнение…</div>}
      {failed && <div className="comparison-fallback">
        <p role="status">Редактор недоступен. Показаны строки из Git.</p>
        <DiffLines lines={lines} label={path} review split={split} comment={writable && cwd ? { cwd, path } : undefined} />
      </div>}
    </div>
    {picked && firstLine && lastLine && <AgentComment cwd={cwd} path={path} from={firstLine.new ?? firstLine.old} to={lastLine.new ?? lastLine.old}
      snippet={picked.map(line => (line.kind === 'del' ? '-' : line.kind === 'add' ? '+' : ' ') + line.text).join('\n')} onDone={() => setSelected(null)} />}
  </div>
}
