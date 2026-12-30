import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, FileText } from 'lucide-react'
import { api, errorText, qs } from '../api'
import { activeTabOfView, getState, openTab, tabKey, useStore, wtKey, type Tab } from '../store'
import { loadPr, PR_STATE, usePr } from '../lib/pr'
import { parseDiff, type DiffFile, type DiffLine } from '../lib/diff'
import type { PrFileChange } from '../lib/pr-diff'
import { fullTime, plural } from '../lib/format'
import { chatDiff } from '../lib/chatDiff'
import type { Message } from '../types'
import { Skeleton } from '../components/bits'
import { DiffLines } from '../components/DiffLines'
import { Disclosure, IconButton, RefreshButton, Segmented, Select } from '../components/ui'
import { openChatFile, splitPath, useBranchCheck, useGit } from '../lib/git'
import { FileComparison } from './FileComparison'
import './DiffView.css'

const FILE_LINES = 1500 // render cap per file until the user asks for the rest
const FIRST_FILE_LINES = 400
const OPEN_FILES = 25 // further files start collapsed

const STATUS: Record<DiffFile['status'], string> = { modified: 'изменён', added: 'новый', deleted: 'удалён', renamed: 'переименован', binary: 'двоичный' }

export function DiffMode({ split, onSplit }: { split: boolean; onSplit: (split: boolean) => void }) {
  return <Segmented label="Вид diff" size="sm" value={split ? 'split' : 'unified'} onChange={v => onSplit(v === 'split')}
    options={[
      { value: 'unified', label: 'Единый diff' },
      { value: 'split', label: <><span className="diff-wide-label">Две колонки</span><span className="diff-narrow-label">Было / стало</span></>, hint: 'Исходный и изменённый текст' },
    ]} />
}

/** The working tree's changes, or with `rev` one commit's (opened from the commits list). */
export function DiffView({ cwd, path, rev, scope: fixed }: { cwd: string; path: string | null; rev?: string; scope?: 'base' }) {
  type Result = { diff: string; base?: string; branch?: string; baseRef?: string }
  const [result, setResult] = useState<Result & { scope: string } | null>(null)
  const [scope, setScope] = useState<'tree' | 'staged' | 'base'>(fixed ?? 'tree')
  const [split, setSplit] = useState(false)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const scroll = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const [loading, setLoading] = useState(true)
  const prEnabled = useStore((s) => s.integrations.pr)
  const key = tabKey({ kind: 'diff', cwd, path, rev, scope: fixed })
  const active = useStore((s) => s.view.kind === 'wt' && wtKey(s.view.cwd) === wtKey(cwd) && activeTabOfView(s) === key)
  const git = useGit(active && !rev ? cwd : null)
  // The paths and their line counts can arrive separately for one Git scan.
  const gitRead = git?.scanId ?? git
  const check = useBranchCheck(cwd, git?.status?.branch)
  const tip = scope === 'base' ? check?.data?.base : null
  const origin = tip?.state === 'verified' ? tip.branch : undefined
  const checking = scope === 'base' && check?.busy
  const policy = useStore(s => scope === 'base' ? s.settings?.git : null)

  useEffect(() => {
    if (!active || checking) return
    const request = new AbortController()
    // Let the cleanup of a superseded mount run before issuing a large request.
    queueMicrotask(async () => {
      if (request.signal.aborted) return
      setLoading(true)
      setError(null)
      // Start the local editor bundle alongside Git, only for a file the
      // user has opened. FileComparison handles a failed import on mount.
      if (path) void import('./compareEditor').catch(() => {})
      try {
        const query = qs({ cwd, path, rev, scope: rev || scope === 'tree' ? undefined : scope, origin, context: path ? 'full' : undefined })
        const r = await api<Result>('GET', `/git/diff${query}`, undefined, { signal: request.signal })
        if (scope === 'base' && !r.base) throw new Error('Сравнение с базой недоступно')
        if (!request.signal.aborted) setResult({ ...r, scope })
      } catch (e) {
        if (!request.signal.aborted) setError(errorText(e))
      } finally {
        if (!request.signal.aborted) setLoading(false)
      }
    })
    return () => request.abort()
  }, [active, cwd, path, rev, scope, tick, gitRead, origin, tip?.head, policy, checking])

  const diff = result?.scope === scope && !(scope === 'base' && (loading || checking || error)) ? result.diff : null
  const base = result?.baseRef?.startsWith('refs/remotes/origin/') ? 'origin/' + result.base : result?.base
  const title = rev ? `Коммит ${rev.slice(0, 7)}` : scope === 'base'
    ? diff === null ? 'Дифф с базой' : `${result?.branch || 'HEAD'} → ${base}`
    : path ?? 'Изменения Git'
  const { files, keys } = useMemo(() => {
    const files = diff === null ? [] : parseDiff(diff)
    const occurrences = new Map<string, number>()
    const keys = new Map(files.map((file) => {
      const occurrence = occurrences.get(file.path) ?? 0
      occurrences.set(file.path, occurrence + 1)
      return [file, `${file.path}:${occurrence}`] as const
    }))
    return { files, keys }
  }, [diff])
  const added = files.reduce((n, f) => n + f.added, 0)
  const removed = files.reduce((n, f) => n + f.removed, 0)
  const prCwd = active && prEnabled && !rev && scope !== 'base' && diff !== null && files.length === 0 && !error ? cwd : null
  const pr = usePr(prCwd)
  const search = query.trim().toLowerCase()
  const matches = files.filter((f) => !search || f.path.toLowerCase().includes(search) || f.oldPath?.toLowerCase().includes(search))
  const fileIndex = matches.findIndex((f) => f.path === selected)
  const shown = fileIndex >= 0 ? [matches[fileIndex]] : matches
  const selectFile = (name: string) => {
    setSelected(name)
    if (scroll.current) scroll.current.scrollTop = 0
  }

  const allFiles = () => openTab({ kind: 'diff', cwd, path: null, rev, scope: scope === 'base' ? scope : undefined })
  const single = path && files.length === 1 ? files[0] : null
  if (single && path && single.status !== 'binary' && (single.added || single.removed)) {
    return <FileComparison key={scope + ':' + path} cwd={cwd} path={path} file={single}
      source={rev || scope === 'base' ? title : undefined} scope={scope} onScope={rev || fixed ? undefined : setScope}
      onAll={allFiles} split={split} onSplit={setSplit} busy={loading} error={error} refresh={() => setTick(tick + 1)} />
  }

  return (
    <div className="diff-view git-diff-view">
      <div className="file-bar git-diff-bar">
        <span className="mono ellipsis" data-tip={title + '\n' + cwd}>{title}{(rev || scope === 'base') && path ? ` · ${path}` : ''}</span>
        {diff !== null && (
          <span className="diff-stat num">
            {!path && `${files.length} ${plural(files.length, 'файл', 'файла', 'файлов')} `}<span className="add">+{added}</span> <span className="del">−{removed}</span>
          </span>
        )}
        <span className="grow" />
        {path && <button type="button" className="btn btn-ghost btn-sm" onClick={allFiles}>Все файлы</button>}
        {!rev && !fixed && <Select<typeof scope> size="sm" label="Источник изменений" value={scope} onChange={(next) => {
          if (next === 'base' && !path) return openTab({ kind: 'diff', cwd, path: null, scope: next })
          setScope(next)
          selectFile(selected)
        }} options={[
          { value: 'tree', label: 'Рабочее дерево', hint: 'Текущие файлы относительно HEAD' },
          { value: 'staged', label: 'Индекс Git', hint: 'Подготовленные к коммиту изменения' },
          { value: 'base', label: scope === 'base' && result?.base ? `От ${result.base}` : 'От базовой ветки' },
        ]} />}
        <DiffMode split={split} onSplit={setSplit} />
        <RefreshButton busy={loading} tip="Обновить изменения" onClick={() => { setTick(tick + 1); if (prCwd) loadPr(prCwd, true) }} />
      </div>
      {!path && files.length > 1 && <div className="git-diff-files" role="group" aria-label="Изменённые файлы">
        <input type="search" className="input" aria-label="Поиск по изменённым файлам" placeholder="Имя или путь файла"
          value={query} onChange={(e) => setQuery(e.target.value)} />
        <IconButton size="sm" label="Предыдущий файл" icon={<ChevronLeft />} disabled={fileIndex <= 0}
          onClick={() => selectFile(matches[fileIndex - 1].path)} />
        <Select className="git-diff-select" label="Изменённый файл" value={fileIndex >= 0 ? selected : ''} onChange={selectFile}
          options={[{ value: '', label: `Все файлы (${matches.length})` }, ...matches.map(f => ({ value: f.path, label: f.path }))]} />
        <IconButton size="sm" label="Следующий файл" icon={<ChevronRight />} disabled={fileIndex >= matches.length - 1}
          onClick={() => selectFile(matches[fileIndex + 1].path)} />
      </div>}
      <div className="diff-scroll" ref={scroll} role="region" aria-label="Строки diff" tabIndex={0}>
        {error && diff !== null && <p className="muted" role="status">Не удалось обновить diff. Показана предыдущая версия. {error}</p>}
        {error && diff === null ? (
          <div className="empty"><h2>Не удалось получить diff</h2><p className="mono">{error}</p></div>
        ) : diff === null ? (
          <Skeleton rows={8} label="Загрузка diff…" />
        ) : files.length === 0 ? (
          <div className="empty">
            <p>{rev ? 'В этом коммите нет изменений для выбранного пути.' : scope === 'staged' ? 'В индексе нет изменений.' : scope === 'base' ? 'В ветке нет изменений от общей истории с базой.' : 'Сейчас нет незакоммиченных изменений для выбранного пути.'}</p>
            {/* after a PR the work is not gone — it is there */}
            {pr && typeof pr === 'object' && 'url' in pr && <p>PR текущей ветки: <a href={pr.url} target="_blank" rel="noreferrer noopener">PR #{pr.index}</a> · {PR_STATE[pr.state]}.</p>}
          </div>
        ) : shown.length === 0 ? <p className="muted">Файлы не найдены.</p> : (
          shown.map((f, i) => <FileDiff key={`${fileIndex >= 0 ? 'selected' : 'all'}:${keys.get(f)}`} cwd={cwd} f={f}
            open={i < OPEN_FILES} defer={i > 0 && i < OPEN_FILES} split={split} limit={path ? FIRST_FILE_LINES : FILE_LINES} />)
        )}
      </div>
    </div>
  )
}

/** A transcript-backed diff keeps only the message references in the worktree tab. */
export function RecordedDiffView({ tab, active }: { tab: Extract<Tab, { kind: 'recorded-diff' }>; active: boolean }) {
  const { cwd, path, refs } = tab
  const loaded = useStore((s) => s.loaded)
  const [record, setRecord] = useState<{ lines: DiffLine[]; count: number; missing: number } | null>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const position = useRef(0)
  useEffect(() => {
    if (!loaded || !active) return
    const controller = new AbortController()
    const { signal } = controller
    const state = getState()
    void (async () => {
      const transcripts = new Map<string, Map<string, Message>>()
      const titles = new Map(state.sessions.map((session) => [session.id, session.title]))
      const lines: DiffLine[] = []
      let missing = 0
      for (const ref of refs) {
        if (signal.aborted) return
        const base = '/sessions/' + encodeURIComponent(ref.sessionId)
        if (!transcripts.has(ref.sessionId)) {
          transcripts.set(ref.sessionId, new Map(state.messages[ref.sessionId]?.map(m => [m.id, m])))
        }
        let m = transcripts.get(ref.sessionId)?.get(ref.messageId)
        let diff: DiffLine[] | undefined | null
        if (ref.file) {
          // A single call can modify several files. Bind the read to both the original ID and path.
          const item = await api<{ lines: DiffLine[] | null }>('GET',
            base + '/turn-edits' + qs({ message: ref.messageId, file: ref.file }), undefined, { signal }).catch(() => null)
          diff = item?.lines
        } else {
          if (!m) {
            const page = await api<{ items: Message[] }>('GET', base + '/messages' + qs({
              view: 'page', around: ref.messageId, limit: 1,
            }), undefined, { signal }).catch(() => null)
            m = page?.items?.find(row => row.sessionId === ref.sessionId && row.id === ref.messageId)
          }
          diff = m?.kind === 'tool' && m.tool ? chatDiff(m.tool)?.lines : null
        }
        if (!diff?.length) { missing++; continue }
        const title = titles.get(ref.sessionId) ?? ref.sessionId
        lines.push({ kind: 'hunk', text: m ? `${title} · ${fullTime(m.at)}` : title, old: null, new: null })
        for (const line of diff) lines.push(line)
      }
      if (!signal.aborted) setRecord({ lines, count: lines.length - (refs.length - missing), missing })
    })()
    return () => controller.abort()
  }, [refs, loaded, active])
  useLayoutEffect(() => {
    if (active && scroll.current) scroll.current.scrollTop = position.current
  }, [active, record])

  if (!active) return null
  return <div className="diff-view recorded-diff">
    <div className="file-bar">
      <strong>Дифф на момент правки</strong>
      {record && record.count > 0 && <span className="muted num">{record.count} {plural(record.count, 'строка', 'строки', 'строк')}</span>}
      <span className="mono ellipsis recorded-diff-path" tabIndex={0} data-tip={path}>{path}</span>
      <button type="button" className="btn btn-sm" onClick={() => void openChatFile(cwd, path)}><FileText />Открыть файл</button>
    </div>
    <div className="diff-scroll" ref={scroll} tabIndex={0} role="region" aria-label="Записанный дифф"
      onScroll={(e) => { position.current = e.currentTarget.scrollTop }}>
      {!record ? <Skeleton rows={5} label="Загрузка записанной правки…" />
        : record.lines.length ? <>
          {record.missing > 0 && <p className="muted">Недоступно записей: {record.missing}.</p>}
          <DiffLines lines={record.lines} limit={FILE_LINES} numbers={record.lines.some(l => l.old != null || l.new != null)} label={path} review />
        </> : <p className="muted">Запись правки недоступна.</p>}
    </div>
  </div>
}

// Leave offscreen file headers in the tab order and keep mounted comments when scrolling back.
function DeferredLines({ rows, children }: { rows: number; children: ReactNode }) {
  const [ready, setReady] = useState(typeof IntersectionObserver === 'undefined')
  const space = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = space.current
    if (!el) return
    const show = () => setReady(true)
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) show()
    }, { rootMargin: '600px 0px' })
    observer.observe(el)
    const file = el.closest('.diff-file')
    file?.addEventListener('focusin', show)
    return () => {
      observer.disconnect()
      file?.removeEventListener('focusin', show)
    }
  }, [ready])
  // Estimate with .diff-table's line height until wrapping and hunk controls are measured.
  return ready ? children : <div ref={space} aria-hidden style={{ height: 36 + rows * 20 }} />
}

export const FileDiff = memo(function FileDiff({ cwd, f, change, open, defer = false, hideZeroCounts = false, split = false, openSource = true, limit = FILE_LINES }: {
  cwd: string; f: DiffFile; change?: PrFileChange; open: boolean; defer?: boolean; hideZeroCounts?: boolean; split?: boolean; openSource?: boolean; limit?: number
}) {
  const { dir, name } = splitPath(f.path)
  // Filtering can move a file to index zero without discarding its line selection.
  const [lazy] = useState(defer)
  const lines = <DiffLines lines={f.lines} limit={limit} label={`Изменения ${f.path}`} comment={!cwd || f.status === 'deleted' ? undefined : { cwd, path: f.path }} review split={split} />
  return (
    <Disclosure
      className="diff-file"
      defaultOpen={open}
      actions={openSource && cwd && f.status !== 'deleted' && <IconButton size="sm" icon={<FileText />} label={`Открыть файл ${f.path}`}
        onClick={() => openTab({ kind: 'file', cwd, path: f.path })} />}
      summary={<>
        <span className="ellipsis" data-tip={f.oldPath && f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path}>
          {(f.status === 'renamed' || change?.status === 'copied') && f.oldPath ? <span className="mono">{f.oldPath} → {f.path}</span> : <><strong>{name}</strong>{dir && <span className="muted"> {dir}</span>}</>}
        </span>
        {!change && f.status !== 'modified' && <span className="chip">{STATUS[f.status]}</span>}
        <span className="grow" />
        {(!change || change.counts) && <span className="diff-stat num">
          {(!hideZeroCounts || f.added > 0) && <span className="add">+{f.added}</span>}
          {' '}
          {(!hideZeroCounts || f.removed > 0) && <span className="del">−{f.removed}</span>}
        </span>}
      </>}
    >
      {change?.binary || f.status === 'binary'
        ? <p className="muted diff-note">Двоичный файл, содержимое не показывается.</p>
        : change && !f.lines.length ? <p className="muted diff-note">{change.counts || change.previousPath ? 'Нет изменений строк.' : 'Сведения об изменённых строках отсутствуют.'}</p>
        : lazy ? <DeferredLines rows={Math.min(f.lines.length, limit)}>{lines}</DeferredLines> : lines}
    </Disclosure>
  )
})
