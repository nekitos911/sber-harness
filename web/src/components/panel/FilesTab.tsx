import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ChevronRight, File, Folder, FolderOpen, FolderTree, Search, X } from 'lucide-react'
import { ApiError, api, errorText, qs } from '../../api'
import { openTab, setState, useFeature } from '../../store'
import { gsLetter } from '../../lib/git'
import type { FsEntry, GitStatus, SddPlan } from '../../types'

type Dir = FsEntry[] | 'loading' | { error: string }
type SearchResult = { paths: string[] } | { error: string } | 'legacy'

const SEARCH_LIMIT = 100
const slash = (p: string) => p.replace(/\\/g, '/')

export function FilesTab({ cwd, status, plans = [] }: { cwd: string; status: GitStatus | null; plans?: SddPlan[] }) {
  const [group, setGroup] = useState<'all' | 'source' | 'artifacts' | 'temp' | 'service'>('all')
  const artifacts = useMemo(() => new Set(plans.flatMap((p) => [
    ...(p.progress.raw ? [slash(p.dir) + '/progress.md'] : []),
    ...(p.requirements ? [slash(p.dir) + '/requirements.md'] : []),
    ...p.verdicts.map((v) => slash(v.file)),
  ])), [plans])
  const excluded = useMemo(() => new Set(status?.files.filter((f) => f.service).map((f) => slash(f.path))), [status])
  const category = (path: string) => artifacts.has(slash(cwd).replace(/\/$/, '') + '/' + slash(path)) ? 'artifacts'
    : /^(?:\.gigacode\/tmp)(?:\/|$)/i.test(slash(path)) ? 'temp' : excluded.has(slash(path)) ? 'service' : 'source'
  const [dirs, setDirs] = useState<Record<string, Dir>>({})
  const [open, setOpen] = useState<Set<string>>(() => new Set())
  const [filter, setFilter] = useState('')
  const [search, setSearch] = useState<{ query: string; result: SearchResult } | null>(null)
  const [revealed, setRevealed] = useState('')
  const [revealError, setRevealError] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const revealedRow = useRef<HTMLButtonElement>(null)
  const pendingReveal = useRef('')
  const searchOn = useFeature('fs-search')
  const needle = filter.trim()

  const load = (path: string) => {
    setDirs((d) => ({ ...d, [path]: 'loading' }))
    api<FsEntry[]>('GET', `/fs/list${qs({ cwd, path })}`).then(
      (list) => setDirs((d) => ({ ...d, [path]: list })),
      (e) => setDirs((d) => ({ ...d, [path]: { error: errorText(e) } })),
    )
  }

  // The component is keyed by cwd, so this runs once per folder.
  useEffect(() => { load('') }, [])

  useEffect(() => {
    if (!needle || !searchOn) return
    let current = true
    const timeout = window.setTimeout(async () => {
      try {
        const hits = await api<{ path: string }[]>('GET', `/fs/search${qs({ cwd, q: slash(needle), limit: SEARCH_LIMIT })}`)
        if (current) setSearch({ query: needle, result: { paths: hits.map((hit) => hit.path) } })
      } catch (e) {
        if (current) {
          const result = e instanceof ApiError && [404, 501].includes(e.status) ? 'legacy' : { error: errorText(e) }
          setSearch({ query: needle, result })
        }
      }
    }, 180)
    return () => { current = false; window.clearTimeout(timeout) }
  }, [cwd, needle, searchOn])

  const changes = useMemo(() => {
    const map = new Map<string, string>()
    for (const f of status?.files ?? []) {
      const p = slash(f.path)
      map.set(p, f.status)
      for (let i = p.indexOf('/'); i > 0; i = p.indexOf('/', i + 1)) if (!map.has(p.slice(0, i))) map.set(p.slice(0, i), 'dir')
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
    if (value.trim() !== needle) setSearch(null)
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
  const matches = !needle ? [] : legacy
    ? Object.values(dirs).flatMap((d) => Array.isArray(d) ? d : [])
      .filter((e) => !e.dir && slash(e.path).toLowerCase().includes(slash(needle).toLowerCase())).map((e) => e.path)
    : result && 'paths' in result ? result.paths : []
  const visible = matches.filter((p) => group === 'all' || category(p) === group)
  const searchStatus = legacy
    ? (matches.length ? 'Поиск по загруженным папкам' : 'В загруженных папках ничего не найдено')
    : !result ? 'Ищем файлы…'
      : 'error' in result ? `Не удалось найти файлы: ${result.error}`
        : matches.length === SEARCH_LIMIT ? `Первые ${SEARCH_LIMIT} результатов. Уточните запрос.`
          : matches.length ? `Найдено: ${visible.length}` : 'Файлы не найдены'

  const openFile = (path: string) => {
    openTab({ kind: 'file', cwd, path })
    setState({ panelOverlay: false })
  }

  const row = (e: FsEntry, depth: number) => {
    const st = changes.get(slash(e.path))
    const style = { '--depth': depth } as CSSProperties
    if (e.dir) {
      const isOpen = open.has(e.path)
      return (
        <button type="button" className="file-row" style={style} aria-expanded={isOpen} onClick={() => toggle(e)} data-git={st ? 'dir' : undefined}>
          <ChevronRight className="chev" aria-hidden />
          {isOpen ? <FolderOpen aria-hidden /> : <Folder aria-hidden />}
          <span className="ellipsis grow">{e.name}</span>
          {st && <span className="gs-dot" aria-label="есть изменения" />}
        </button>
      )
    }
    return (
      <button type="button" ref={revealed === e.path ? revealedRow : undefined} data-revealed={revealed === e.path || undefined}
        className="file-row" style={style} data-git={st} data-tip={e.path} onClick={() => openFile(e.path)}>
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
    if (!Array.isArray(d)) return <div className="tree-note" style={{ '--depth': depth, color: 'var(--lamp-fail)' } as CSSProperties}>{d.error}</div>
    if (!d.length) return <div className="tree-note" style={{ '--depth': depth } as CSSProperties}>Пусто</div>
    const visibleEntries = d.filter((e) => {
      if (group === 'all') return true
      if (!e.dir || group === 'source') return category(e.path) === group
      if (group === 'temp') return e.path === '.gigacode' || category(e.path) === 'temp'
      if (group === 'service') return [...excluded].some((file) => file.startsWith(slash(e.path) + '/'))
      return [...artifacts].some((file) => file.startsWith(slash(cwd) + '/' + slash(e.path) + '/'))
    })
    if (!visibleEntries.length) return <p className="tree-note">Нет файлов этой группы</p>
    return visibleEntries.map((e) => (
      <div key={e.path}>
        {row(e, depth)}
        {e.dir && open.has(e.path) && tree(e.path, depth + 1)}
      </div>
    ))
  }

  return (
    <div className="files-tab">
      <label className="files-group">Показать <select value={group} onChange={(e) => setGroup(e.target.value as typeof group)}>
        <option value="all">Все файлы</option><option value="source">Файлы проекта</option>
        <option value="artifacts">Артефакты планов</option><option value="temp">Временные файлы CLI</option><option value="service">Прочие исключённые Git</option>
      </select></label>
      <div className="search files-search">
        <Search aria-hidden />
        <input ref={inputRef} className="input" type="search" placeholder="Найти файлы" aria-label="Найти файлы" value={filter}
          onChange={(e) => changeFilter(e.target.value)} onKeyDown={(e) => {
            if (e.key === 'Escape' && filter) { e.preventDefault(); e.stopPropagation(); clearFilter() }
          }} />
        {filter && <button type="button" className="icon-btn icon-btn-sm files-clear" aria-label="Очистить поиск" onClick={clearFilter}><X aria-hidden /></button>}
      </div>
      <div className="files-list">
        {needle ? (
          <>
            <div className="files-search-note" role="status">{searchStatus}</div>
            {visible.map((path) => {
              const cut = path.lastIndexOf('/')
              const name = path.slice(cut + 1)
              const dir = path.slice(0, cut + 1)
              const st = changes.get(path)
              return (
                <div className="file-hit" key={path}>
                  <button type="button" className="file-row file-hit-open" data-tip={path} data-git={st} onClick={() => openFile(path)}>
                    <File aria-hidden />
                    <span className="file-hit-text grow">
                      <span className="ellipsis">{name}</span>
                      {dir && <span className="ellipsis file-hit-dir" dir="auto">{dir}</span>}
                    </span>
                    {st && <span className="gs" data-s={st}>{gsLetter(st)}</span>}
                  </button>
                  <button type="button" className="icon-btn icon-btn-sm file-hit-reveal" data-tip="Показать в дереве" aria-label={`Показать в дереве: ${path}`} onClick={() => reveal(path)}>
                    <FolderTree aria-hidden />
                  </button>
                </div>
              )
            })}
          </>
        ) : <>{revealError && <div className="files-search-note" role="status">{revealError}</div>}{tree('', 0)}</>}
      </div>
    </div>
  )
}
