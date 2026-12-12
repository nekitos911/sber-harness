import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, Clock, CornerLeftUp, Folder, HardDrive } from 'lucide-react'
import { api, ApiError, errorText, isSystemFailure, qs } from '../api'
import { useFeature, useStore } from '../store'
import { basename, folderCrumbs, isAbsolutePath } from '../lib/format'
import { Modal } from './ui/Dialog'

interface Dirs { path: string; parent: string | null; entries: { name: string; path: string }[]; roots: string[] }

/**
 * Pick a folder on the server's machine: roots (drives, / and ~), breadcrumbs, the folders here with a filter and
 * arrow keys, recent folders, and a path field for pasting. Needs the server's `folders` API.
 */
type PickerProps = { title?: string; initial?: string | null; submitLabel?: string; onPick: (path: string) => void; onClose: () => void }

/** Use the desktop window's own picker when its preload supports it. */
export function FolderPicker(props: PickerProps) {
  const native = useStore((s) => s.desktop?.pickFolder)
  const localPicker = useFeature('pick-folder') && ['127.0.0.1', 'localhost', '[::1]'].includes(window.location.hostname)
  const [fallback, setFallback] = useState<string>()
  const request = useRef<Promise<string | null> | null>(null)
  useEffect(() => {
    if ((!native && !localPicker) || fallback !== undefined) return
    let mounted = true

    const initial = props.initial && isAbsolutePath(props.initial) ? props.initial.trim() : undefined
    request.current ??= Promise.resolve().then(() => native ? native(initial)
      : api<{ path: string | null }>('POST', '/fs/pick-folder', { initial, title: props.title }).then(r => r.path))
    request.current.then((path) => {
      if (!mounted) return
      if (path) props.onPick(path)
      else props.onClose()
    }, error => { if (mounted) setFallback(isSystemFailure(error) ? errorText(error) : '') })
    return () => { mounted = false }
  }, [native, localPicker, fallback]) // eslint-disable-line react-hooks/exhaustive-deps
  return (!native && !localPicker) || fallback !== undefined ? <FolderBrowser {...props} notice={fallback} /> : null
}

function FolderBrowser({ title = 'Выбор папки', initial, submitLabel = 'Выбрать эту папку', onPick, onClose, notice }: PickerProps & { notice?: string }) {
  const recent = useStore((s) => s.recentFolders)
  const folders = useFeature('folders')
  const [at, setAt] = useState(() => ({ path: initial ?? '' }))
  const [result, setResult] = useState<{ at: typeof at; dirs?: Dirs; error?: string; manual?: boolean }>()
  const [typed, setTyped] = useState(initial ?? '')
  const [filter, setFilter] = useState('')
  const [active, setActive] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const filterInput = useRef<HTMLInputElement>(null)
  const current = result?.at === at ? result : undefined
  const dirs = current?.dirs
  const valid = isAbsolutePath(typed)
  const selected = !!dirs && typed.trim() === dirs.path
  const navigate = (path: string, fromList = false) => {
    setTyped(path)
    setAt({ path })
    setFilter('')
    setActive(0)
    if (fromList) filterInput.current?.focus()
  }

  useEffect(() => {
    let live = true
    api<Dirs>('GET', `/fs/dirs${qs({ path: at.path || undefined })}`).then((dirs) => {
      if (!live) return
      setResult({ at, dirs })
      setTyped((value) => value === at.path ? dirs.path : value)
    }, (e) => {
      if (!live) return
      const manual = !folders && e instanceof ApiError && (e.status === 404 || e.status === 405)
      setResult({ at, manual, error: manual ? undefined : errorText(e) })
    })
    return () => { live = false }
  }, [at, folders])

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return (dirs?.entries ?? []).filter((e) => !q || e.name.toLowerCase().includes(q))
  }, [dirs, filter])

  const onListKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const from = (e.target as HTMLElement).closest('.fp-up') ? -1 : active
      const next = Math.max(0, Math.min(shown.length - 1, from + (e.key === 'ArrowDown' ? 1 : -1)))
      setActive(next)
      list.current?.querySelectorAll<HTMLButtonElement>('.fp-entry')[next]?.focus()
    } else if (e.key === 'Backspace' && dirs?.parent) {
      e.preventDefault()
      navigate(dirs.parent, true)
    }
  }

  // A portal: the picker is often opened from another dialog and must not nest its <form> inside that one.
  return createPortal(
    <Modal title={title} submitLabel={selected || current?.manual ? submitLabel : 'Открыть папку'} wide
      disabled={!valid || (!current && typed.trim() === at.path)} onClose={onClose}
      onSubmit={() => selected || current?.manual ? onPick(typed.trim()) : navigate(typed.trim())}>
      {notice && <p className="field-hint" role="status">Системное окно недоступно. {notice} Выберите папку здесь.</p>}
      <div className="fp-path">
        <input className="input mono" data-initial-focus aria-label="Путь к папке" placeholder="Вставьте путь и нажмите Enter" value={typed} aria-invalid={!!typed.trim() && !valid}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); e.stopPropagation(); if (valid) { if (current?.manual) onPick(typed.trim()); else navigate(typed.trim()) } } }} />
      </div>
      {dirs && (
        <div className="fp-roots" role="group" aria-label="Диски и корни">
          {dirs.roots.map((r) => <button key={r} type="button" className="chip" aria-pressed={dirs.path.toLowerCase().startsWith(r.toLowerCase())} onClick={() => navigate(r)}><HardDrive aria-hidden />{r}</button>)}
        </div>
      )}
      {dirs && (
        <nav className="fp-crumbs" aria-label="Путь">
          {folderCrumbs(dirs.path).map((c, i, all) => (
            <span key={c.path} className="fp-crumb">
              <button type="button" className="link" aria-current={i === all.length - 1 ? 'location' : undefined} onClick={() => navigate(c.path)}>{c.name}</button>
              {i < all.length - 1 && <ChevronRight aria-hidden />}
            </span>
          ))}
        </nav>
      )}
      {current?.error && <p className="field-error" role="alert">{current.error}</p>}
      {current?.manual && <p className="field-hint">Укажите абсолютный путь к папке.</p>}
      {!current?.manual &&
      <div className="fp-body">
        <div className="fp-main">
          <input ref={filterInput} className="input" type="search" aria-label="Фильтр папок" placeholder="Фильтр" value={filter}
            onChange={(e) => { setFilter(e.target.value); setActive(0) }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); list.current?.querySelector<HTMLButtonElement>('.fp-entry')?.focus() }
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); e.stopPropagation(); if (shown[0]) navigate(shown[0].path, true) }
            }} />
          <div className="fp-list" ref={list} role="group" aria-label="Папки" onKeyDown={onListKey}>
            {dirs?.parent && (
              <button type="button" className="fp-item fp-up" onClick={() => navigate(dirs.parent!, true)}><CornerLeftUp aria-hidden />На уровень выше</button>
            )}
            {shown.map((e, i) => (
              <button key={e.path} type="button" className="fp-item fp-entry" tabIndex={i === active ? 0 : -1}
                onFocus={() => setActive(i)}
                onClick={() => navigate(e.path, true)}
                onKeyDown={(k) => { if (k.key === 'Enter') { k.preventDefault(); k.stopPropagation(); navigate(e.path, true) } }}>
                <Folder aria-hidden />
                <span className="ellipsis">{e.name}</span>
              </button>
            ))}
            {!current && <p className="muted fp-empty" role="status">Читаем папки…</p>}
            {dirs && !shown.length && <p className="muted fp-empty">{filter ? 'Нет папок по фильтру' : 'Вложенных папок нет'}</p>}
          </div>
        </div>
        {recent.length > 0 && (
          <div className="fp-recent">
            <h3><Clock aria-hidden />Недавние</h3>
            {recent.map((r) => (
              <button key={r} type="button" className="fp-item" data-tip={r} onClick={() => navigate(r)}>
                <Folder aria-hidden />
                <span className="ellipsis">{basename(r)}</span>
              </button>
            ))}
          </div>
        )}
      </div>}
    </Modal>,
    document.body,
  )
}
