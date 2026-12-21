import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowDownToLine, CircleAlert, GitBranch, RefreshCw } from 'lucide-react'
import { api, errorText } from '../../api'
import { getState, useStore, wtKey } from '../../store'
import { TabVisible } from '../../lib/live'
import { refreshGit } from '../../lib/git'
import { branchSummary, fastForwardTarget, tipStatus, type BranchCheck, type BranchTip } from '../../lib/branchFreshness'
import { Button, IconButton, Popover } from '../ui'

const period = 5 * 60_000
const recent = new Map<string, { at: number; data: Promise<BranchCheck> }>()

function check(cwd: string, branch: string, base: string, automatic: boolean, pushes: number) {
  const key = JSON.stringify([cwd, branch, base, pushes])
  const now = Date.now()
  for (const [k, item] of recent) if (now - item.at >= period) recent.delete(k)
  const previous = recent.get(key)
  if (automatic && previous) return previous.data
  const data = api<BranchCheck>('POST', '/git/freshness', { cwd, branch, automatic })
  recent.set(key, { at: now, data })
  data.catch(() => { if (recent.get(key)?.data === data) recent.delete(key) })
  return data
}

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
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [data, setData] = useState<BranchCheck>()
  const inFlight = useRef(false)
  const update = useCallback(async (automatic: boolean, target?: string, head?: string) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFailure('')
    try {
      if (target && head) {
        await api('POST', '/git/fast-forward', { cwd, branch, head, target })
        refreshGit(cwd, true)
      }
      const result = await check(cwd, branch, base, automatic, pushes)
      setData(result)
      const local = getState().git[wtKey(cwd)]?.status
      const tip = result.current
      if (tip?.state === 'verified' && local?.upstream === 'origin/' + tip.branch &&
          (local.ahead !== tip.ahead || local.behind !== tip.behind)) refreshGit(cwd)
    } catch (error) {
      setFailure(errorText(error))
      setData(undefined)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }, [cwd, branch, base, pushes])
  useEffect(() => {
    if (mode !== 'active' || !active) return
    const poll = () => { if (!document.hidden) void update(true) }
    const first = setTimeout(poll, 350)
    const timer = setInterval(poll, period)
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
