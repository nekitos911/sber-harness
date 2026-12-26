import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Check, ChevronRight, File, Folder, FolderOpen, FolderTree, ListFilter, Search, TextSearch, X } from 'lucide-react'
import { IconButton, MenuButton } from '../ui'
import { PanelRows } from './PanelRows'
import { PROJECT_FILE } from '../../lib/mention'
import { ApiError, api, errorText, qs } from '../../api'
import { activeTabOfView, batch, desktopPanel, getState, openTab, selectPanelTab, setState, togglePanel, useFeature, useStore, wtKey } from '../../store'
import { useCompact } from '../../lib/useMedia'
import './RightDock.css'
import { gsLetter } from '../../lib/git'
import type { FsEntry, GitStatus, SddPlan } from '../../types'

type Dir = FsEntry[] | 'loading' | { error: string }
type Hit = { path: string; line?: number }
type SearchResult = { matches: Hit[]; truncated?: boolean } | { error: string } | 'legacy'

const SEARCH_LIMIT = 100
const groups = [
  ['all', 'Все файлы'], ['source', 'Файлы проекта'], ['artifacts', 'Артефакты планов'],
  ['temp', 'Временные файлы CLI'], ['service', 'Прочие исключённые Git'],
] as const
const slash = (p: string) => p.replace(/\\/g, '/')

// The shared folder and compact overlay remount the tree when a file takes focus.
// Retain paths and the clicked row's viewport offset, never directory contents.
type FilePosition = Hit & { open: string[]; filter: string; group: typeof groups[number][0]; offset: number }
const positions = new Map<string, FilePosition>()

export function filePosition(cwd: string) {
  const saved = positions.get(wtKey(cwd))
  return saved && activeTabOfView(getState()) === 'f:' + saved.path ? saved : undefined
}

function parentFolders(files: Set<string>) {
  const folders = new Set<string>()
  for (const file of files) {
    for (let i = file.lastIndexOf('/'); i > 0; i = file.lastIndexOf('/', i - 1)) {
      const dir = file.slice(0, i)
      if (folders.has(dir)) break
      folders.add(dir)
    }
  }
  return folders
}

export function FilesTab({ cwd, status, plans = [] }: { cwd: string; status: GitStatus | null; plans?: SddPlan[] }) {
  const compact = useCompact()
  const active = useStore(activeTabOfView)
  const [saved] = useState(() => filePosition(cwd))
  const restoring = useRef(saved)
  const root = useRef<HTMLDivElement>(null)
  const [group, setGroup] = useState<typeof groups[number][0]>(saved?.group ?? 'all')
  const groupName = groups.find(([value]) => value === group)![1]
  const artifacts = useMemo(() => new Set(plans.flatMap((p) => [
    ...(p.progress.raw ? [slash(p.dir) + '/progress.md'] : []),
    ...(p.requirements ? [slash(p.dir) + '/requirements.md'] : []),
    ...p.verdicts.map((v) => slash(v.file)),
  ])), [plans])
  const excluded = useMemo(() => new Set(status?.files.filter((f) => f.service).map((f) => slash(f.path))), [status])
  const groupFolders = useMemo(() => group === 'service' ? parentFolders(excluded)
    : group === 'artifacts' ? parentFolders(artifacts) : null, [group, excluded, artifacts])
  const category = (path: string) => artifacts.has(slash(cwd).replace(/\/$/, '') + '/' + slash(path)) ? 'artifacts'
    : /^(?:\.gigacode\/tmp)(?:\/|$)/i.test(slash(path)) ? 'temp' : excluded.has(slash(path)) ? 'service' : 'source'
  const [dirs, setDirs] = useState<Record<string, Dir>>({})
  const [open, setOpen] = useState<Set<string>>(() => new Set(saved?.open))
  const [filter, setFilter] = useState(saved?.filter ?? '')
  const [byText, setByText] = useState(!!saved?.line)
  const selectedLine = useStore(() => filePosition(cwd)?.line)
  const [search, setSearch] = useState<{ query: string; result: SearchResult } | null>(null)
  const [revealed, setRevealed] = useState(saved && !saved.filter.trim() ? saved.path : '')
  const [revealError, setRevealError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const revealedRow = useRef<HTMLButtonElement>(null)
  const pendingReveal = useRef('')
  const searchOn = useFeature('fs-search')
  const content = searchOn && byText
  const needle = content && filter.trim() ? filter : filter.trim()
  const label = content ? 'Найти текст в файлах' : 'Найти файлы'

  const load = (path: string) => {
    setDirs((d) => ({ ...d, [path]: 'loading' }))
    api<FsEntry[]>('GET', `/fs/list${qs({ cwd, path })}`).then(
      (list) => setDirs((d) => ({ ...d, [path]: list })),
      (e) => setDirs((d) => ({ ...d, [path]: { error: errorText(e) } })),
    )
  }

  // The component is keyed by cwd, so this runs once per folder.
  useEffect(() => {
    let live = true
    queueMicrotask(() => {
      if (!live) return
      load('')
      saved?.open.forEach(load)
    })
    return () => { live = false }
  }, [saved])

  useLayoutEffect(() => {
    const position = restoring.current
    if (!position || Object.values(dirs).includes('loading')) return
    const row = root.current?.querySelector<HTMLElement>('[aria-current="true"]')
    const panel = row?.closest<HTMLElement>('.wpanel-body')
    if (!row || !panel) return
    panel.scrollTop += row.getBoundingClientRect().top - panel.getBoundingClientRect().top - position.offset
    restoring.current = undefined
  }, [dirs, search, active])

  useEffect(() => {
    if (!needle || !searchOn) return
    const controller = new AbortController()
    const { signal } = controller
    const timeout = window.setTimeout(async () => {
      try {
        const result = content
          ? await api<{ matches: Hit[]; truncated: boolean }>('GET', '/fs/search-content' + qs({ cwd, q: needle, limit: SEARCH_LIMIT }), undefined, { signal })
          : { matches: await api<Hit[]>('GET', '/fs/search' + qs({ cwd, q: slash(needle), limit: SEARCH_LIMIT }), undefined, { signal }) }
        if (!signal.aborted) setSearch({ query: needle, result })
      } catch (e) {
        if (signal.aborted) return
        const missing = e instanceof ApiError && [404, 501].includes(e.status)
        const result = missing ? content ? { error: 'Сервер не поддерживает поиск по содержимому' } : 'legacy' : { error: errorText(e) }
        setSearch({ query: needle, result })
      }
    }, content ? 350 : 180)
    return () => { controller.abort(); window.clearTimeout(timeout) }
  }, [cwd, needle, searchOn, content])

  const changes = useMemo(() => {
    const map = new Map<string, string>()
    for (const f of status?.files ?? []) {
      const p = slash(f.path)
      map.set(p, f.status)
      for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) {
        const dir = p.slice(0, i)
        const previous = map.get(dir)
        map.set(dir, previous && previous !== f.status ? 'M' : f.status)
      }
    }
    return map
  }, [status])

  const toggle = (e: FsEntry) => {
    const next = new Set(open)
    if (next.has(e.path)) next.delete(e.path)
    else {
      next.add(e.path)
      if (dirs[e.path] !== 'loading' && !Array.isArray(dirs[e.path])) load(e.path)
    }
    setOpen(next)
  }

  const changeFilter = (value: string) => {
    restoring.current = undefined
    if (content ? value !== needle : value.trim() !== needle) setSearch(null)
    pendingReveal.current = ''
    setRevealed('')
    setRevealError('')
    setFilter(value)
  }

  const clearFilter = () => {
    changeFilter('')
    inputRef.current?.focus()
  }

  const reveal = (path: string) => {
    changeFilter('')
    setRevealed(path)
    pendingReveal.current = path
    const parents = path.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))
    setOpen((prev) => new Set([...prev, ...parents]))
    let parent = ''
    for (const child of [...parents, path]) {
      const entries = dirs[parent]
      if (entries !== 'loading' && (!Array.isArray(entries) || !entries.some((entry) => entry.path === child))) load(parent)
      parent = child
    }
    inputRef.current?.focus()
  }

  useEffect(() => {
    if (!pendingReveal.current) return
    const target = revealedRow.current
    if (target) {
      pendingReveal.current = ''
      if (document.activeElement === inputRef.current) {
        target.focus({ preventScroll: true })
        target.scrollIntoView({ block: 'nearest' })
      }
      return
    }
    const parts = pendingReveal.current.split('/')
    const parents = parts.map((_, i) => parts.slice(0, i).join('/'))
    if (parents.every((parent) => dirs[parent] !== undefined && dirs[parent] !== 'loading')) {
      pendingReveal.current = ''
      setRevealError('Файл недоступен в дереве')
    }
  }, [dirs, revealed])

  const result = search?.query === needle ? search.result : null
  const legacy = !searchOn || result === 'legacy'
  const matches: Hit[] = !needle ? [] : legacy
    ? Object.values(dirs).flatMap((d) => Array.isArray(d) ? d : [])
      .filter((e) => !e.dir && slash(e.path).toLowerCase().includes(slash(needle).toLowerCase()))
    : result && 'matches' in result ? result.matches : []
  const visible = matches.filter(({ path }) => group === 'all' || category(path) === group)
  const searchStatus = () => {
    if (result && result !== 'legacy' && 'matches' in result && result.truncated) {
      return `Показано: ${visible.length}. Поиск выполнен не полностью.`
    }
    if (matches.length && !visible.length) return 'В этой группе совпадений нет'
    if (legacy) return matches.length ? 'Поиск по загруженным папкам' : 'В загруженных папках ничего не найдено'
    if (!result) return content ? 'Ищем текст…' : 'Ищем файлы…'
    if ('error' in result) return content ? `Ошибка поиска: ${result.error}` : `Не удалось найти файлы: ${result.error}`
    if (!content && matches.length === SEARCH_LIMIT) return `Первые ${SEARCH_LIMIT} результатов. Уточните запрос.`
    if (matches.length) return `Найдено: ${visible.length}`
    return content ? 'Текст не найден' : 'Файлы не найдены'
  }

  const draggableFile = (path: string) => ({
    draggable: true,
    onDragStart: (event: React.DragEvent) => {
      event.dataTransfer.effectAllowed = 'copy'
      event.dataTransfer.setData(PROJECT_FILE, JSON.stringify({ cwd, path }))
    },
  })
  const openFile = (path: string, button: HTMLButtonElement, line?: number) => {
    const panel = button.closest('.wpanel-body')
    const offset = button.getBoundingClientRect().top - (panel?.getBoundingClientRect().top ?? 0)
    positions.delete(wtKey(cwd))
    positions.set(wtKey(cwd), { path, line, open: [...open], filter, group, offset })
    if (positions.size > 20) positions.delete(positions.keys().next().value!)
    batch(() => {
      openTab({ kind: 'file', cwd, path })
      // Files and chats have different panel preferences. Keep the tree visible.
      selectPanelTab('files')
      if (!compact && !desktopPanel(getState())) togglePanel(false, true)
      setState({ panelOverlay: false, fileJump: line ? { view: getState().view, line } : undefined })
    })
  }

  const row = (e: FsEntry, depth: number) => {
    const st = changes.get(slash(e.path))
    const style = { '--depth': depth } as CSSProperties
    if (e.dir) {
      const isOpen = open.has(e.path)
      return (
        <button type="button" className="file-row" style={style} aria-expanded={isOpen} onClick={() => toggle(e)} data-git={st}>
          <ChevronRight className="chev" aria-hidden />
          {isOpen ? <FolderOpen aria-hidden /> : <Folder aria-hidden />}
          <span className="ellipsis grow">{e.name}</span>
          {st && <span className="gs-dot" aria-label="есть изменения" />}
        </button>
      )
    }
    return (
      <button type="button" ref={revealed === e.path ? revealedRow : undefined} data-revealed={revealed === e.path || undefined}
        className="file-row" style={style} data-git={st} data-tip={e.path} aria-current={active === 'f:' + e.path || undefined}
        {...draggableFile(e.path)} onClick={event => openFile(e.path, event.currentTarget)}>
        <span className="chev" aria-hidden />
        <File aria-hidden />
        <span className="ellipsis grow">{e.name}</span>
        {st && <span className="gs" data-s={st}>{gsLetter(st)}</span>}
      </button>
    )
  }

  const tree = (path: string, depth: number): ReactNode => {
    const d = dirs[path]
    if (d === undefined || d === 'loading') return <div className="tree-note" style={{ '--depth': depth } as CSSProperties}>Загрузка…</div>
    if (!Array.isArray(d)) return <div className="tree-note" role="status" style={{ '--depth': depth, color: 'var(--lamp-fail)' } as CSSProperties}>
      {d.error}<button type="button" className="link-btn" onClick={() => load(path)}>Повторить</button>
    </div>
    if (!d.length) return <div className="tree-note" style={{ '--depth': depth } as CSSProperties}>В папке нет файлов</div>
    const target = revealed && (!path || revealed.startsWith(path + '/'))
      ? revealed.split('/').slice(0, depth + 1).join('/') : ''
    const visibleEntries = group === 'all' ? d : d.filter((e) => {
      if (e.path === target) return true
      if (!e.dir || group === 'source') return category(e.path) === group
      if (group === 'temp') return e.path === '.gigacode' || category(e.path) === 'temp'
      return groupFolders?.has(group === 'service' ? slash(e.path) : slash(cwd).replace(/\/$/, '') + '/' + slash(e.path))
    })
    if (!visibleEntries.length) return <div className="tree-note" style={{ '--depth': depth } as CSSProperties}>
      Нет файлов этой группы<button type="button" className="link-btn" onClick={() => setGroup('all')}>Показать все</button>
    </div>
    const revealIndex = target ? visibleEntries.findIndex(e => e.path === target) : -1
    return <PanelRows key={group} items={visibleEntries} revealIndex={revealIndex}>{(e) => (
      <div key={e.path}>
        {row(e, depth)}
        {e.dir && open.has(e.path) && tree(e.path, depth + 1)}
      </div>
    )}</PanelRows>
  }

  return (
    <div className="files-tab" ref={root}>
      <div className="files-tools">
        <div className="search files-search">
          <Search aria-hidden />
          <input ref={inputRef} className="input" type="search" placeholder={label} aria-label={label} value={filter}
            onChange={(e) => changeFilter(e.target.value)} onKeyDown={(e) => {
              if (e.key === 'Escape' && filter) { e.preventDefault(); e.stopPropagation(); clearFilter() }
            }} />
          {filter && <button type="button" className="icon-btn icon-btn-sm files-clear" aria-label="Очистить поиск" onClick={clearFilter}><X aria-hidden /></button>}
        </div>
        {searchOn && <IconButton label="Поиск по содержимому" icon={<TextSearch />} aria-pressed={content}
          className={content ? 'files-filter-active' : ''} onClick={() => {
            setSearch(null)
            setByText(!content)
            inputRef.current?.focus()
          }} />}
        <MenuButton label={`Показать файлы: ${groupName}`} icon={<ListFilter />} placement="bottom-end"
          className={group === 'all' ? '' : 'files-filter-active'} items={groups.map(([value, label]) => ({
            label, icon: value === group ? <Check aria-label="Выбрано" /> : undefined,
            onSelect: () => { changeFilter(filter); setGroup(value) },
          }))} />
      </div>
      <div className="files-list">
        {needle ? (
          <>
            <div className="files-search-note" role="status">{searchStatus()}</div>
            <PanelRows key={needle + ':' + group} items={visible}
              revealIndex={saved?.filter === filter ? visible.findIndex(hit => hit.path === saved.path && hit.line === saved.line) : -1}>{({ path, line }) => {
              const cut = path.lastIndexOf('/')
              const name = path.slice(cut + 1)
              const dir = path.slice(0, cut + 1)
              const st = changes.get(path)
              const location = line ? path + ':' + line : path
              return (
                <div className="file-hit" key={location}>
                  <button type="button" className="file-row file-hit-open" data-tip={location} data-git={st}
                    aria-current={active === 'f:' + path && (!line || line === selectedLine) || undefined}
                    {...draggableFile(path)} onClick={event => openFile(path, event.currentTarget, line)}>
                    <File aria-hidden />
                    <span className="file-hit-text grow">
                      <span className="ellipsis">{name}</span>
                      {dir && <span className="ellipsis file-hit-dir" dir="auto">{dir}</span>}
                    </span>
                    {line && <span className="num" aria-label={`Строка ${line}`}>стр. {line}</span>}
                    {st && <span className="gs" data-s={st}>{gsLetter(st)}</span>}
                  </button>
                  <button type="button" className="icon-btn icon-btn-sm file-hit-reveal" data-tip="Показать в дереве" aria-label={`Показать в дереве: ${path}`} onClick={() => reveal(path)}>
                    <FolderTree aria-hidden />
                  </button>
                </div>
              )
            }}</PanelRows>
          </>
        ) : <>{revealError && <div className="files-search-note" role="status">{revealError}</div>}{tree('', 0)}</>}
      </div>
    </div>
  )
}
