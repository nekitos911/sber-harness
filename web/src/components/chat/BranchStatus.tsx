import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowDownToLine, CircleAlert, GitBranch, RefreshCw } from 'lucide-react'
import { api, errorText } from '../../api'
import { useStore } from '../../store'
import { TabVisible } from '../../lib/live'
import { branchCheckPeriod, checkBranches, refreshGit, useBranchCheck } from '../../lib/git'
import { branchSummary, fastForwardTarget, tipStatus, type BranchTip } from '../../lib/branchFreshness'
import { Button, IconButton, Popover } from '../ui'

function RefRow({ name, hash, tip }: { name: string; hash?: string | null; tip?: BranchTip }) {
  const head = hash ?? (tip?.state === 'verified' && tip.head)
  return <div className="branch-ref">
    <span className="ellipsis" data-tip={name} data-tip-trunc>{name}</span>
    {head ? <code data-tip={head}>{head.slice(0, 8)}</code> : tip && <small>{tipStatus(tip)}</small>}
  </div>
}

const commits = (n: number) => n % 100 >= 11 && n % 100 <= 14 ? 'коммитов'
  : n % 10 === 1 ? 'коммит' : n % 10 >= 2 && n % 10 <= 4 ? 'коммита' : 'коммитов'

export function BranchStatus({ cwd, branch, base, pushes }: { cwd: string; branch: string; base: string; pushes: number }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const active = useContext(TabVisible)
  const mode = useStore(st => st.settings?.git.autoFetch)
  const [open, setOpen] = useState(false)
  const check = useBranchCheck(cwd, branch)
  const [updating, setUpdating] = useState(false)
  const [updateError, setUpdateError] = useState('')
  const busy = updating || !!check?.busy
  const failure = updateError || check?.error
  const data = !busy && !failure && check?.data?.base?.branch === base ? check.data : undefined
  const update = useCallback(async (automatic: boolean, target?: string, head?: string) => {
    setUpdateError('')
    if (target && head) {
      setUpdating(true)
      try {
        await api('POST', '/git/fast-forward', { cwd, branch, head, target })
        refreshGit(cwd, true)
      } catch (error) {
        setUpdateError(errorText(error))
        return
      } finally { setUpdating(false) }
    }
    await checkBranches(cwd, branch, automatic, base)
  }, [cwd, branch, base, pushes])
  useEffect(() => {
    if (mode !== 'active' || !active) return
    const poll = () => { if (!document.hidden) void update(true) }
    const first = setTimeout(poll, 350)
    const timer = setInterval(poll, branchCheckPeriod)
    document.addEventListener('visibilitychange', poll)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [active, mode, update])
  if (!mode) return <GitBranch aria-hidden />
  const summary = data && branchSummary(data)
  const remote = data?.current
  const behind = remote?.state === 'verified' ? remote.behind : 0
  const label = busy ? 'Сверяем с origin' : failure ? 'Не удалось проверить ветку' : behind && !remote?.ahead
    ? 'Ветка отстаёт на ' + behind + ' ' + commits(behind) : summary?.label ?? 'Проверить ветку'
  const changed = !!(behind || data?.base?.behind)
  const target = data && fastForwardTarget(data)
  const at = data?.current?.checkedAt ?? data?.base?.checkedAt
  return <>
    <button className="chat-branch-status" type="button" ref={anchor} aria-haspopup="dialog" aria-expanded={open}
      aria-label={'Состояние Git · ' + label} data-changed={changed || undefined}
      data-tip={label} onClick={() => { setOpen(!open); if (!open && !data && !busy) void update(false) }}>
      <GitBranch aria-hidden />
      {changed ? <ArrowDown className="branch-mark" aria-hidden /> : (failure || summary?.warning) && <CircleAlert className="branch-mark" aria-hidden />}
    </button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="top-start" label="Состояние ветки" className="branch-status-panel">
      <header>
        <strong role="status">{label}</strong>
        <IconButton size="sm" label="Проверить ветку" disabled={busy} icon={<RefreshCw className={busy ? 'spin' : undefined} />} onClick={() => void update(false)} />
      </header>
      {data && <div className="branch-refs">
        <RefRow name={branch} hash={data.head} />
        {remote && remote.state !== 'local' && <RefRow name={'origin/' + remote.branch} tip={remote} />}
        {data.base && data.base.state !== 'local' && data.base.branch !== remote?.branch && <RefRow name={'origin/' + data.base.branch} tip={data.base} />}
      </div>}
      {failure && <p role="alert">{failure}</p>}
      {remote?.state === 'offline' || remote?.state === 'auth'
        ? <p>Актуальность не подтверждена. Можно продолжать локально.</p>
        : !!data?.base?.behind && data.base.branch !== branch && <p>В базе есть новые коммиты. Объединение вручную.</p>}
      {at && <footer>
        <small>Проверено в {new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</small>
        {target && <Button variant="primary" size="sm" disabled={busy} icon={<ArrowDownToLine />} tip="Только для чистой ветки без расхождений" onClick={() => void update(false, target, data.head)}>Обновить ветку</Button>}
      </footer>}
    </Popover>
  </>
}
