import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FileText } from 'lucide-react'
import { api, errorText, qs } from '../api'
import { getState, openTab, useStore, type Tab } from '../store'
import { loadPr, PR_STATE, usePr } from '../lib/pr'
import { parseDiff, type DiffFile, type DiffLine } from '../lib/diff'
import { fullTime, plural } from '../lib/format'
import { fileEdit } from '../lib/toolcall'
import type { Message } from '../types'
import { editLines } from '../components/chat/Turn'
import { Skeleton } from '../components/bits'
import { DiffLines } from '../components/DiffLines'
import { Disclosure, RefreshButton } from '../components/ui'
import { openChatFile, splitPath, useGit } from '../lib/git'

const FILE_LINES = 1500 // render cap per file until the user asks for the rest
const OPEN_FILES = 25 // further files start collapsed

const STATUS: Record<DiffFile['status'], string> = { modified: 'изменён', added: 'новый', deleted: 'удалён', renamed: 'переименован', binary: 'двоичный' }

/** The working tree's changes, or with `rev` one commit's (opened from the commits list). */
export function DiffView({ cwd, path, rev }: { cwd: string; path: string | null; rev?: string }) {
  const [diff, setDiff] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const [loading, setLoading] = useState(true)
  const prEnabled = useStore((s) => s.integrations.pr)
  const pr = usePr(prEnabled && !rev ? cwd : null)
  const git = useGit(cwd) // a fresh git read (a turn ended, a commit) re-reads this diff too

  useEffect(() => {
    let live = true
    setLoading(true)
    setError(null)
    api<{ diff: string }>('GET', `/git/diff${qs({ cwd, path, rev })}`).then(
      (r) => { if (live) setDiff(r.diff) },
      (e) => { if (live) setError(errorText(e)) },
    ).finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [cwd, path, rev, tick, rev ? null : git]) // a commit does not change with the working tree

  const files = useMemo(() => (diff === null ? [] : parseDiff(diff)), [diff])
  const added = files.reduce((n, f) => n + f.added, 0)
  const removed = files.reduce((n, f) => n + f.removed, 0)

  return (
    <div className="diff-view">
      <div className="file-bar">
        <span className="mono ellipsis" data-tip={cwd}>{rev && <span className="muted">коммит {rev.slice(0, 7)} · </span>}{path ?? (rev ? 'все его изменения' : 'Все изменения')}</span>
        {diff !== null && (
          <span className="diff-stat num">
            {!path && `${files.length} ${plural(files.length, 'файл', 'файла', 'файлов')} `}<span className="add">+{added}</span> <span className="del">−{removed}</span>
          </span>
        )}
        <span className="grow" />
        {path && (
          <button type="button" className="btn btn-sm" onClick={() => openTab({ kind: 'file', cwd, path })}>
            <FileText />
            Открыть файл
          </button>
        )}
        <RefreshButton busy={loading} tip="Обновить изменения" onClick={() => { setTick(tick + 1); if (prEnabled && !rev) loadPr(cwd, true) }} />
      </div>
      <div className="diff-scroll">
        {error ? (
          <div className="empty"><h2>Не удалось получить diff</h2><p className="mono">{error}</p></div>
        ) : diff === null ? (
          <Skeleton rows={8} label="Загрузка diff…" />
        ) : files.length === 0 ? (
          <div className="empty">
            <p>{rev ? 'В этом коммите нет диффа для выбранного пути.' : 'Сейчас нет незакоммиченных изменений для выбранного пути.'}</p>
            {/* after a PR the work is not gone — it is there */}
            {pr && typeof pr === 'object' && 'url' in pr && <p>PR текущей ветки: <a href={pr.url} target="_blank" rel="noreferrer noopener">PR #{pr.index}</a> · {PR_STATE[pr.state]}.</p>}
          </div>
        ) : (
          files.map((f, i) => <FileDiff key={`${f.path}:${i}`} cwd={cwd} f={f} open={i < OPEN_FILES} />)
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
    let live = true
    if (!loaded) return
    const state = getState()
    const ids = [...new Set(refs.map((ref) => ref.sessionId))]
    void Promise.all(ids.map(async (id) => {
      const cached = new Map(state.messages[id]?.map((m) => [m.id, m]))
      if (refs.every((r) => r.sessionId !== id || cached.has(r.messageId))) return [id, cached] as const
      const messages = await api<Message[]>('GET', `/sessions/${encodeURIComponent(id)}/messages`).catch(() => [])
      return [id, new Map(messages.map((m) => [m.id, m]))] as const
    })).then((entries) => {
      if (!live) return
      const transcripts = new Map(entries)
      const titles = new Map(state.sessions.map((session) => [session.id, session.title]))
      const lines: DiffLine[] = []
      let missing = 0
      for (const ref of refs) {
        const m = transcripts.get(ref.sessionId)?.get(ref.messageId)
        const edit = m?.kind === 'tool' && m.tool?.status !== 'error' ? fileEdit(m.tool?.input) : null
        if (!m || !edit) { missing++; continue }
        lines.push({ kind: 'hunk', text: `${titles.get(ref.sessionId) ?? ref.sessionId} · ${fullTime(m.at)}`, old: null, new: null })
        for (const line of editLines(edit.lines)) lines.push(line)
      }
      setRecord({ lines, count: lines.length - (refs.length - missing), missing })
    })
    return () => { live = false }
  }, [refs, loaded])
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
          <DiffLines lines={record.lines} limit={record.lines.length} numbers={false} label={path} />
        </> : <p className="muted">Запись правки недоступна.</p>}
    </div>
  </div>
}

export function FileDiff({ cwd, f, open, hideZeroCounts = false }: { cwd: string; f: DiffFile; open: boolean; hideZeroCounts?: boolean }) {
  const { dir, name } = splitPath(f.path)
  return (
    <Disclosure
      className="diff-file"
      defaultOpen={open}
      summary={<>
        <span className="ellipsis" data-tip={f.oldPath && f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path}>
          {f.status === 'renamed' && f.oldPath ? <span className="mono">{f.oldPath} → {f.path}</span> : <><strong>{name}</strong>{dir && <span className="muted"> {dir}</span>}</>}
        </span>
        {f.status !== 'modified' && <span className="chip">{STATUS[f.status]}</span>}
        <span className="grow" />
        <span className="diff-stat num">
          {(!hideZeroCounts || f.added > 0) && <span className="add">+{f.added}</span>}
          {' '}
          {(!hideZeroCounts || f.removed > 0) && <span className="del">−{f.removed}</span>}
        </span>
      </>}
    >
      {f.status === 'binary'
        ? <p className="muted diff-note">Двоичный файл, содержимое не показывается.</p>
        : <DiffLines lines={f.lines} limit={FILE_LINES} label={`Изменения ${f.path}`} comment={f.status === 'deleted' ? undefined : { cwd, path: f.path }} />}
    </Disclosure>
  )
}
