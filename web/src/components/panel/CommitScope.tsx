import { useEffect, useRef, useState } from 'react'
import { FileDiff, GitBranch, MessageSquare, RefreshCw } from 'lucide-react'
import { api, ApiError, qs } from '../../api'
import { gitActionKey } from '../../lib/agentGit'
import { useActionJob } from '../../lib/jobs'
import { refreshGit } from '../../lib/git'
import type { GitCommit } from '../../types'
import { parseDiff } from '../../lib/diff'
import { workerName, workerPlan } from '../../lib/workerName'
import { worktreeCaption } from '../../lib/workContext'
import { openSession, openTab, useStore, wtKey } from '../../store'
import { DiffLines } from '../DiffLines'
import { IconButton, Segmented } from '../ui'
import { Modal } from '../ui/Dialog'
import { useCommitAdvice } from '../GenerateMessage'
import { multipleTasks } from '../../lib/commitAdvice'

const GROUPS = {
  available: 'Доступны для коммита', unknown: 'Источник не подтверждён', reserved: 'Зарезервированы',
  artifact: 'Служебные и исключённые', conflict: 'Требуют проверки Git',
} as const
const STATUS: Record<string, string> = { '?': 'Новый', A: 'Добавлен', M: 'Изменён', D: 'Удалён', T: 'Изменён тип', U: 'Конфликт', R: 'Переименован' }
type Stat = { added: number; removed: number } | null
type Candidate = {
  path: string; source: string; blocked: string | null; staged: boolean; worktree: boolean
  group: keyof typeof GROUPS; ownerIds: string[]; x: string; y: string; indexStat: Stat; worktreeStat: Stat
}
export type CommitPreview = {
  snapshot: string; repository: string; worktreeLabel: string; branch: string | null
  requiresSelection: boolean; files: Candidate[]
}

function CandidateDiff({ cwd, snapshot, path, staged, invalidate }: {
  cwd: string; snapshot: string; path: string; staged: boolean; invalidate: (message: string) => void
}) {
  const [detail, setDetail] = useState<{ diff?: string; error?: string }>({})
  useEffect(() => {
    let live = true
    api<{ diff: string }>('POST', '/git/commit-preview/diff', { cwd, snapshot, path, staged })
      .then(result => { if (live) setDetail(result) }, error => {
        if (!live) return
        if (error instanceof ApiError && error.status === 409) invalidate(error.message)
        else setDetail({ error: error instanceof Error ? error.message : 'Не удалось прочитать изменения' })
      })
    return () => { live = false }
  }, [cwd, snapshot, path, staged, invalidate])
  if (detail.diff === undefined) return <p role="status">{detail.error || 'Читаем изменения…'}</p>
  const lines = parseDiff(detail.diff)[0]?.lines
  return <div className="scope-diff">{lines?.length ? <DiffLines lines={lines} label={path} limit={120} /> :
    <pre>{detail.diff || 'Содержимое совпадает'}</pre>}</div>
}

// The global acknowledgement is outside the native dialog and therefore inert while it is open.
// Inspect HEAD without re-submitting the selection or treating the latest commit as proof of success.
function CheckCommit({ cwd, error, close }: { cwd: string; error: string; close: () => void }) {
  const [last, setLast] = useState<GitCommit | null>()
  useEffect(() => {
    const request = new AbortController()
    api<GitCommit[]>('GET', '/git/log' + qs({ cwd, n: 1 }), undefined, { signal: request.signal })
      .then(rows => setLast(rows[0] ?? null), () => { if (!request.signal.aborted) setLast(null) })
    return () => request.abort()
  }, [cwd])
  const back = () => { close(); void refreshGit(cwd, true) }
  return <Modal title="Проверьте результат коммита" submitLabel="К изменениям" cancelLabel={null} onSubmit={back} onClose={back}
    extraAction={last && <button type="button" className="btn" onClick={() => {
      back()
      openTab({ kind: 'diff', cwd, path: null, rev: last.hash })
    }}>Открыть коммит</button>}>
    <div role="alert" className="scope-error">{error}</div>
    {last ? <p className="scope-path">Последний коммит · {last.hash.slice(0, 8)} · {last.subject}</p>
      : <p role="status">{last === null ? 'Не удалось найти последний коммит.' : 'Читаем историю Git…'}</p>}
    <p>Сверьте историю Git и оставшиеся изменения. Затем нажмите «Проверил результат» в уведомлении.</p>
  </Modal>
}

export function CommitScope({ preview, cwd, initialStaged, andPush, onChoose, close }: {
  preview: CommitPreview; cwd: string; initialStaged: boolean; andPush: boolean
  onChoose: (paths: string[], staged: boolean, snapshot: string) => Promise<void>; close: () => void
}) {
  const [current, setCurrent] = useState(preview)
  const [staged, setStaged] = useState(initialStaged)
  const [paths, setPaths] = useState<string[]>([])
  const [diff, setDiff] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  const job = useActionJob(gitActionKey(cwd))
  const sessions = useStore(st => st.sessions)
  const showAdvice = useCommitAdvice(cwd)
  const visible = current.files.filter(f => staged ? f.staged : f.worktree)
  const tree = useStore(st => Object.values(st.worktrees).flat().find(w => w && wtKey(w.path) === wtKey(cwd)))
  const caption = tree?.main ? 'Основная копия' : tree ? worktreeCaption(tree) : current.worktreeLabel
  const worktree = caption !== current.repository && caption !== current.branch ? caption : null
  const reset = () => { setPaths([]); setDiff(null) }
  const run = async (refresh: boolean) => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    try {
      if (refresh) {
        const updated = await api<CommitPreview>('POST', '/git/commit-preview', { cwd })
        setCurrent(updated)
        reset()
        setError('')
      } else {
        await onChoose(paths, staged, current.snapshot)
        close()
      }
    } catch (e) {
      reset()
      setError(e instanceof Error ? e.message : 'Проверьте актуальный список файлов')
    } finally { pending.current = false; setBusy(false) }
  }
  const action = andPush ? 'Закоммитить и отправить' : 'Закоммитить выбранные'
  if (job?.error && job.acknowledge) return <CheckCommit cwd={cwd} error={job.error} close={close} />
  return <Modal title="Выберите файлы для коммита" wide submitLabel={paths.length ? action + ' · ' + paths.length : action}
    disabled={!paths.length || !!error} busy={busy} lockWhileBusy onClose={close} onSubmit={() => void run(false)}>
    <details className="scope-location"><summary><strong>{current.repository}</strong>{worktree && <span>{worktree}</span>}
      <span><GitBranch aria-hidden />{current.branch || 'HEAD без ветки'}</span></summary><code>{cwd}</code></details>
    <div className="scope-toolbar">
      <Segmented size="sm" label="Версия файлов" value={staged ? 'index' : 'working'} disabled={busy}
        options={[{ value: 'index', label: 'Из индекса' }, { value: 'working', label: 'Из рабочей копии' }]}
        onChange={v => { setStaged(v === 'index'); reset() }} />
      <IconButton icon={<RefreshCw />} label="Обновить список файлов" disabled={busy} onClick={() => void run(true)} />
    </div>
    {showAdvice && !error && multipleTasks(visible, paths, sessions) && <p className="commit-advice" role="status">
      Выбраны файлы из разных задач. Если изменения независимы, их удобнее проверить в отдельных коммитах.
    </p>}
    {error && <div role="alert" className="scope-error">{error}
      <button type="button" className="link-btn" disabled={busy} onClick={() => void run(true)}>Обновить и проверить снова</button></div>}
    <div className="scope-list">{!visible.length && <p className="muted">{staged ? 'В индексе нет изменений.' : 'В рабочей копии нет неиндексированных изменений.'}</p>}
      {(Object.keys(GROUPS) as (keyof typeof GROUPS)[]).map(group => {
        const files = visible.filter(f => f.group === group)
        if (!files.length) return null
        return <section key={group}><h3>{GROUPS[group]} <span className="muted num">{files.length}</span></h3>
          <ul>{files.map(f => {
            const partial = f.staged && f.worktree
            const stat = staged ? f.indexStat : f.worktreeStat
            const status = staged ? f.x : f.y
            const owners = f.ownerIds.map(id => sessions.find(s => s.id === id)).filter(s => !!s)
            const note = partial ? staged ? 'Правки после индексации останутся в рабочей копии' : 'Часть правок в индексе. Доступна версия из индекса.'
              : group === 'artifact' || group === 'available' ? f.source : group === 'conflict' ? f.blocked : null
            return <li key={f.path}><div className="scope-file">
              <label><input type="checkbox" checked={paths.includes(f.path)} disabled={busy || !!error || !!f.blocked || !staged && partial}
                onChange={e => { const checked = e.currentTarget.checked; setPaths(previous => checked ? [...previous, f.path] : previous.filter(p => p !== f.path)) }} />
                <span className="scope-path">{f.path}</span></label>
              <span className="scope-file-status" data-tip={STATUS[status] || status}>{STATUS[status] || status}</span>
              {stat && <span className="diff-stat num" aria-label={`Добавлено ${stat.added}, удалено ${stat.removed}`}>
                {!!stat.added && <span className="add">+{stat.added}</span>}{!!stat.removed && <span className="del">−{stat.removed}</span>}</span>}
              {!f.blocked && <IconButton size="sm" label={`Изменения файла ${f.path}`} aria-expanded={diff === f.path}
                icon={<FileDiff />} onClick={() => setDiff(diff === f.path ? null : f.path)} />}
            </div>
              {note && <small className="scope-note">{note}</small>}
              {owners.map(owner => <button key={owner.id} type="button" className="scope-owner link-btn" disabled={busy}
                onClick={() => { close(); openSession(owner.id) }}><MessageSquare aria-hidden />{workerName(owner, workerPlan(owner, sessions)).primary || 'Исполнитель'}</button>)}
              {diff === f.path && !error && <CandidateDiff key={current.snapshot + staged + f.path} cwd={cwd} snapshot={current.snapshot} path={f.path} staged={staged} invalidate={setError} />}
            </li>
          })}</ul></section>
      })}
    </div>
    <small className="muted num" role="status">Выбрано файлов · {paths.length}</small>
  </Modal>
}
