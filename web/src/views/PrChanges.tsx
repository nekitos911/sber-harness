import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, File, Folder, FolderTree, Search } from 'lucide-react'
import { IconButton, Input, Segmented } from '../components/ui'
import type { DiffFile } from '../lib/diff'
import { splitPath } from '../lib/git'
import { FileDiff } from './DiffView'

type FolderNode = { name: string; entries: (FolderNode | DiffFile)[] }
export type PrTarget = { path: string; line?: number | null }

function fileTree(files: DiffFile[], query: string) {
  const root: FolderNode = { name: '', entries: [] }
  const folders = new Map<string, FolderNode>()
  const needle = query.trim().replaceAll('\\', '/').toLowerCase()
  for (const file of files) {
    if (needle && ![file.path, file.oldPath].some(p => p?.toLowerCase().includes(needle))) continue
    let node = root
    let prefix = ''
    const { dir } = splitPath(file.path)
    for (const name of dir.split('/').filter(Boolean)) {
      prefix += name + '/'
      let folder = folders.get(prefix)
      if (!folder) {
        folder = { name, entries: [] }
        folders.set(prefix, folder)
        node.entries.push(folder)
      }
      node = folder
    }
    node.entries.push(file)
  }
  const ordered: DiffFile[] = []
  function visit(node: FolderNode) {
    for (const entry of node.entries) {
      if ('entries' in entry) visit(entry)
      else ordered.push(entry)
    }
  }
  visit(root)
  return { root, ordered }
}

function ChangedFiles({ root, active, onSelect }: {
  root: FolderNode; active: DiffFile; onSelect: (file: DiffFile) => void
}) {
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const scroller = list.current
    const row = scroller?.querySelector<HTMLElement>('[aria-current]')
    if (!row || !scroller) return
    for (let folder = row.closest('details'); folder && scroller.contains(folder); folder = folder.parentElement?.closest('details') ?? null) {
      folder.open = true
    }
    const bounds = scroller.getBoundingClientRect()
    const item = row.getBoundingClientRect()
    if (item.top < bounds.top) scroller.scrollTop += item.top - bounds.top
    else if (item.bottom > bounds.bottom) scroller.scrollTop += item.bottom - bounds.bottom
  }, [root, active])

  function branch(node: FolderNode): ReactNode {
    return node.entries.map((entry, i) => {
      if ('entries' in entry) return (
        <details key={'dir:' + entry.name} open>
          <summary className="file-row"><ChevronRight className="chev" aria-hidden /><Folder aria-hidden />
            <span className="ellipsis">{entry.name}</span>
          </summary>
          <div className="pr-tree-branch">{branch(entry)}</div>
        </details>
      )
      return (
        <button type="button" className="dp-file" key={entry.path + ':' + i} aria-label={entry.path} data-tip={entry.path}
          aria-current={entry === active ? 'location' : undefined} onClick={() => onSelect(entry)}>
          <File aria-hidden /><span className="ellipsis">{splitPath(entry.path).name}</span>
        </button>
      )
    })
  }

  return <div ref={list} className="pr-tree-scroll">{branch(root)}</div>
}

// The service does not identify a side. Prefer the new line, then a deleted line.
function commentRow(file: DiffFile, line: number) {
  const index = file.lines.findIndex(row => row.new === line)
  return index < 0 ? file.lines.findIndex(row => row.old === line) : index
}

export function PrChanges({ files, cwd, openSource, target, onTarget, split, onSplit }: {
  files: DiffFile[]; cwd: string; openSource: boolean
  target: PrTarget | null; onTarget: (target: PrTarget) => void
  split: boolean; onSplit: (split: boolean) => void
}) {
  const [query, setQuery] = useState('')
  const [drafts, setDrafts] = useState(() => new Map<DiffFile, number>())
  const [treeOpen, setTreeOpen] = useState(true)
  const { root, ordered } = useMemo(() => fileTree(files, query), [files, query])
  const file = files.find(f => f.path === target?.path) ?? files[0]
  const index = ordered.indexOf(file)
  const multiple = files.length > 1
  const tree = multiple && treeOpen
  const destination = useRef<HTMLDivElement>(null)
  const line = file.path === target?.path ? target.line : undefined
  const row = useMemo(() => line ? commentRow(file, line) : -1, [file, line])
  const select = (f: DiffFile) => {
    // Keep an unfinished inline comment mounted when stepping through other files.
    const editing = destination.current?.querySelector<HTMLTextAreaElement>('.agent-comment textarea')?.value
    if (editing || drafts.has(file)) {
      const next = new Map(drafts)
      if (editing) next.set(file, Math.max(row, drafts.get(file) ?? -1))
      else next.delete(file)
      setDrafts(next)
    }
    onTarget({ path: f.path })
  }

  useLayoutEffect(() => {
    const panel = destination.current
    if (!target || !panel) return
    const toggle = panel.querySelector<HTMLButtonElement>('.diff-file > .disclosure-head > .disclosure-toggle')
    if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click()
    // Split rows pair additions and deletions. Match the displayed number on the correct side.
    if (row >= 0) {
      const side = file.lines[row].new === line ? 2 : 1
      const selector = split ? '.diff-split-cell:nth-child(' + side + ') .dn' : '.dr > .dn:nth-child(' + side + ')'
      const number = Array.from(panel.querySelectorAll(selector)).find(n => n.textContent === String(line))
      const code = number?.closest<HTMLElement>('.dr')
      if (code) {
        code.tabIndex = -1
        code.focus({ preventScroll: true })
        code.scrollIntoView({ block: 'center', inline: 'nearest' })
        return
      }
    }
    if (line !== undefined) toggle?.focus({ preventScroll: true })
    toggle?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [target, file, line, row, split])

  return <div className="pr-changes">
    <div className="pr-diff-toolbar">
      {multiple && <>
        <IconButton size="sm" label={tree ? 'Скрыть дерево файлов' : 'Показать дерево файлов'} icon={<FolderTree />}
          aria-pressed={tree} onClick={() => { setTreeOpen(!tree); setQuery('') }} />
        <IconButton size="sm" label="Предыдущий файл" icon={<ChevronLeft />} disabled={index <= 0}
          onClick={() => select(ordered[index - 1])} />
        <span className="muted num" aria-live="polite">{index < 0 ? '—' : index + 1} из {ordered.length}</span>
        <IconButton size="sm" label="Следующий файл" icon={<ChevronRight />} disabled={index + 1 >= ordered.length}
          onClick={() => select(ordered[index + 1])} />
      </>}
      <Segmented label="Вид diff" size="sm" value={split ? 'split' : 'unified'} onChange={v => onSplit(v === 'split')}
        options={[{ value: 'unified', label: 'Единый diff' }, { value: 'split', label: 'Две колонки' }]} />
    </div>
    <div className="pr-diff-layout" data-tree={tree || undefined}>
      {tree && <nav className="dp-files" aria-label="Изменённые файлы">
        <label className="search"><Search aria-hidden />
          <Input type="search" aria-label="Поиск по изменённым файлам" placeholder="Найти файл" value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && ordered.length) { e.preventDefault(); select(ordered[0]) }
              if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery('') }
            }} />
        </label>
        {ordered.length ? <ChangedFiles key={query.trim() ? 'search' : 'all'} root={root} active={file} onSelect={select} />
          : <p className="muted" role="status">Файлы не найдены.</p>}
      </nav>}
      {files.map((f, i) => {
        if (f !== file && !drafts.has(f)) return null
        const reveal = Math.max(f === file ? row : -1, drafts.get(f) ?? -1)
        return <div key={f.path + ':' + i} className="dp-file-diff" hidden={f !== file}
          id={'prf-' + i} ref={f === file ? destination : null}>
          <FileDiff cwd={cwd} openSource={openSource} f={f} open split={split}
            limit={reveal >= 1500 ? reveal + 20 : undefined} hideZeroCounts />
        </div>
      })}
    </div>
  </div>
}
