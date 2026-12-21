import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { Check, Copy, GitBranch, GitBranchPlus } from 'lucide-react'
import { api, ApiError, errorText, qs } from '../../api'
import { toast, useFeature } from '../../store'
import { gitActionKey } from '../../lib/agentGit'
import { runAction, useActionJob } from '../../lib/jobs'
import { copy } from '../WorktreeMenu'
import { refreshGit } from '../../lib/git'
import { relTime } from '../../lib/format'
import { workspaceFor } from '../../lib/actions'
import { loadWorktrees } from '../../ws'
import type { GitBranches, WorktreeMeta } from '../../types'
import { Popover, type ComboItem, type Placement } from '../ui'
import { BranchList } from './BranchList'
import type { BranchItem } from './branchWindow'
import { Skeleton } from '../bits'

type Load = GitBranches | 'loading' | { error: string }

/** Turn a checkout refusal into a sentence: what blocked it and what to do. */
function explain(e: unknown) {
  if (e instanceof ApiError && e.status === 404) return 'Этот сервер ещё не умеет переключать ветки.'
  const msg = errorText(e)
  if (e instanceof ApiError && e.status === 409) {
    if (/run/i.test(msg)) return 'В этом дереве сейчас работает агент. Дождитесь конца хода или остановите его.'
    if (/worktree/i.test(msg)) return 'Эта ветка открыта в другом рабочем дереве.'
  }
  if (e instanceof ApiError && e.status === 400) return `Git не дал переключиться: ${msg}`
  return msg
}

/**
 * The server can switch to local refs and track origin. Other cached remote refs are read-only.
 */
export function BranchPicker({ cwd, branch, placement = 'top-start', children, className = 'branch-btn', label = 'Сменить ветку', origin }: {
  cwd: string
  branch: string | null | undefined
  placement?: Placement
  children: ReactNode
  className?: string
  label?: string
  origin?: WorktreeMeta['createdFrom'] | null
}) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<Load>('loading')
  const [err, setErr] = useState<string | null>(null)
  const job = useActionJob(gitActionKey(cwd))
  const busy = !!job && !job.error
  const btn = useRef<HTMLButtonElement>(null)
  const supported = useFeature('branches')

  useEffect(() => {
    if (!open) return
    let live = true
    setErr(null)
    setData('loading')
    api<GitBranches>('GET', `/git/branches${qs({ cwd, allRemotes: '1' })}`).then(
      (r) => { if (live) setData({ current: r?.current ?? null, branches: Array.isArray(r?.branches) ? r.branches : [] }) },
      (e) => { if (live) setData({ error: explain(e) }) },
    )
    return () => { live = false }
  }, [open, cwd])

  const checkout = async (name: string, create = false) => {
    return runAction(gitActionKey(cwd), create ? 'Создаём ветку' : 'Переключаем ветку', async () => {
      setErr(null)
      const from = typeof data === 'object' && 'branches' in data ? data.current ?? undefined : undefined
      await api('POST', '/git/checkout', create ? { cwd, branch: name, create: true, from } : { cwd, branch: name }).catch((e) => { setErr(explain(e)); throw e })
      setOpen(false)
      toast(create ? `Создана ветка ${name}` : `Ветка: ${name}`, 'ok')
      refreshGit(cwd)
      const ws = workspaceFor(cwd)
      if (ws) void loadWorktrees(ws)
    }, { inline: true, confirmOutcome: true, onError: (message) => setErr((shown) => shown ?? message) })
  }

  const items = useMemo<BranchItem[]>(() => {
    if (typeof data !== 'object' || !('branches' in data)) return []
    const locals = new Set(data.branches.filter(b => !b.remote).map(b => b.name))
    const list = data.branches.filter(b => !b.remote || !b.name.startsWith('origin/') || !locals.has(b.name.slice(7))).sort((a, b) =>
      Number(b.current) - Number(a.current) || Number(a.remote) - Number(b.remote) || b.lastCommitAt - a.lastCommitAt)
    return list.map((b) => {
      const elsewhere = !b.current && !!b.worktree
      const readOnly = b.remote && !!b.upstream && !b.upstream.startsWith('origin/')
      const name = b.remote && b.name.startsWith('origin/') ? b.name.slice(7) : b.name
      const copyName = (e: MouseEvent) => {
        e.stopPropagation()
        void copy(b.name, 'имя ветки')
      }
      return {
        key: `${b.remote ? 'r' : 'l'}:${b.name}`,
        text: b.name,
        group: b.current ? 'Текущая' : b.remote ? 'Удалённые' : 'Локальные',
        disabled: elsewhere || readOnly || !!job && !b.current,
        onSelect: () => (b.current ? setOpen(false) : void checkout(name)),
        render: () => (
          <>
            <GitBranch aria-hidden />
            <span className="option-main">
              <span className="option-label" data-mono>{name}</span>
              <span className="option-hint">
                {elsewhere ? 'Открыта в другом дереве' : readOnly ? 'Переключите через Git' : b.lastCommitAt ? relTime(b.lastCommitAt) : ''}
              </span>
            </span>
            {b.remote && !readOnly && <span className="tag-muted">origin</span>}
            {b.current && (
              <>
                <button type="button" className="icon-btn icon-btn-sm option-action" aria-label={`Скопировать имя ${b.name}`} data-tip="Скопировать имя" onClick={copyName}><Copy /></button>
                <Check className="option-check" aria-hidden />
              </>
            )}
          </>
        ),
      }
    })
  }, [data, job])

  const unborn = typeof data === 'object' && 'branches' in data && data.current &&
    !data.branches.some(b => !b.remote && b.name === data.current) ? data.current : null
  const extra = (q: string): ComboItem[] => {
    const name = q.trim().replace(/\s+/g, '-')
    if (unborn || !name || items.some(m => m.text === name || m.key === 'r:origin/' + name) || typeof data !== 'object' || !('branches' in data)) return []
    return [{
      key: `new:${name}`,
      text: name,
      disabled: !!job,
      onSelect: () => void checkout(name, true),
      node: (
        <>
          <GitBranchPlus aria-hidden />
          <span className="option-main">
            <span className="option-label">Создать ветку <span className="mono">{name}</span></span>
            <span className="option-hint">из {data.current ?? 'HEAD'}</span>
          </span>
        </>
      ),
    }]
  }

  if (!supported) return className.includes('icon-btn') ? null : <span className="branch-static">{children}</span>
  return (
    <>
      <button ref={btn} type="button" className={className} aria-haspopup="listbox" aria-expanded={open} aria-label={`${label}: ${branch ?? 'HEAD без ветки'}`} data-tip={open ? undefined : label} onClick={() => setOpen(!open)}>
        {children}
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} placement={placement} className="picker" role="presentation">
        {origin !== undefined && <div className="picker-tree-origin">
          {origin ? <>Дерево создано от <strong>{origin.ref.replace(/^refs\/(?:heads|remotes|tags)\//, '')}</strong>
            {' · '}<abbr title={origin.commit}>{origin.commit.slice(0, 7)}</abbr></> : 'Исходная ветка дерева не записана'}
        </div>}
        {data === 'loading' ? (
          <div className="picker-loading"><Skeleton rows={5} label="Загрузка веток…" /></div>
        ) : 'error' in data ? (
          <p className="combo-notice">{data.error}</p>
        ) : unborn && !items.length ? (
          <p className="option-empty" role="status">Ветка «{unborn}» появится в списке после первого коммита.</p>
        ) : (
          <BranchList
            items={items}
            extra={extra}
            placeholder={unborn ? 'Найти ветку…' : 'Найти или создать ветку…'}
            label="Ветки"
            notice={err || job ? <p className={err ? 'combo-notice' : 'combo-progress'} role={err || job?.error ? 'alert' : 'status'} aria-busy={busy || undefined}>{job?.error || err || `${job?.label}…`}</p>
              : unborn ? <p className="option-empty">В ветке «{unborn}» ещё нет коммитов.</p>
              : !data.current && <p className="option-empty">Открыт отдельный коммит, без привязки к ветке.</p>}
          />
        )}
      </Popover>
    </>
  )
}
