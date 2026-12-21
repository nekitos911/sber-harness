import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, ChevronRight, ExternalLink, FileDiff, GitCompare, RefreshCw } from 'lucide-react'
import { api, errorText, qs } from '../../api'
import { openDialog, openTab, setState, toast, useStore } from '../../store'
import { fastForwardTarget, tipStatus, type BranchCheck } from '../../lib/branchFreshness'
import { checkBranches, refreshGit, useBranchCheck, useGit } from '../../lib/git'
import { plural, shortHash } from '../../lib/format'
import type { GitStatus } from '../../types'
import { Button } from '../ui'

type Comparison = BranchCheck & {
  same?: string[]
  localOnly?: string[]
  different?: string[]
  incoming?: string[]
  canAlign?: boolean
  runningHere?: boolean
}

function PathList({ label, files, tone }: { label: string; files?: string[]; tone?: string }) {
  const [open, setOpen] = useState(false)
  if (!files?.length) return null
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{tone && <i className={tone} aria-hidden />}{label} <strong className="num">{files.length}</strong><ChevronRight aria-hidden /></summary>
    {open && <ul>{files.map(file => <li key={file}><code>{file}</code></li>)}</ul>}
  </details>
}

export function CompareOrigin({ cwd, status, blocked, enabled, base, onAlign, afterPush }: {
  cwd: string; status: GitStatus; blocked: boolean; enabled: boolean; base?: string | null
  afterPush: () => boolean
  onAlign: (available: boolean) => void
}) {
  const { branch, upstream, files } = status
  const check = useBranchCheck(cwd, branch)
  const [report, setData] = useState<Comparison>()
  const [updating, setBusy] = useState(false)
  const busy = updating || !!check?.busy
  const failure = check?.error
  const git = useGit(cwd)
  const read = git?.scanId ?? git
  const policy = useStore(s => s.settings?.git)
  const [range, setRange] = useState<{
    branch: string; head: string; base: string; baseHead: string; baseRef: string; ahead: number; behind: number
  }>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const origin = check?.data?.base?.state === 'verified' ? check.data.base.branch : undefined
  useEffect(() => {
    setRange(undefined)
    if (!branch || busy) return
    const request = new AbortController()
    setError('')
    const timer = setTimeout(async () => {
      try {
        const result = await api<NonNullable<typeof range>>('GET', '/git/base-summary' + qs({ cwd, origin }), undefined, { signal: request.signal })
        if (request.signal.aborted) return
        if (result.branch !== branch) throw new Error('Ветка изменилась. Обновите Git.')
        setRange(result)
      } catch (e) {
        if (!request.signal.aborted) setError(errorText(e))
      }
    }, 75)
    return () => { clearTimeout(timer); request.abort() }
  }, [cwd, branch, read, policy, retry, busy, check, origin])
  const snapshot = !busy && range && range.head === check?.data?.head ? check.data : undefined
  const data = snapshot && report && report.current === snapshot.current ? report : undefined
  const tip = snapshot?.current
  const baseTip = snapshot?.base?.branch === range?.base ? snapshot?.base : undefined
  const verifiedBase = baseTip?.state === 'verified' && baseTip.head === range?.baseHead && range?.baseRef === 'refs/remotes/origin/' + baseTip.branch
  const name = range?.base || base
  const ref = range?.baseRef.startsWith('refs/remotes/origin/') ? 'origin/' + name : name
  const at = baseTip?.checkedAt ?? tip?.checkedAt
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const verified = tip?.state === 'verified'
  const ahead = verified ? tip.ahead : status.ahead
  const behind = verified ? tip.behind : status.behind
  const target = data && fastForwardTarget(data)
  const canUpdate = target && (files.length ? data?.canAlign : !data?.runningHere)

  async function compare(automatic = false) {
    if (!branch) return
    setData(undefined)
    onAlign(false)
    const result = await checkBranches<Comparison>(cwd, branch, automatic, base, true)
    if (!mounted.current || !result) return
    setData(result)
    onAlign(!!result.canAlign && !!fastForwardTarget(result))
  }

  function confirm() {
    if (!data || !target || !canUpdate || blocked || busy) return
    const alignOnly = !!files.length
    const count = data.incoming?.length ?? 0
    openDialog({
      kind: 'confirm', wait: true, ok: 'Обновить ветку',
      title: 'Обновить ' + branch + ' до ' + shortHash(target) + '?',
      text: alignOnly
        ? 'Содержимое уже совпадает по всем входящим путям. Обновятся только ветка и индекс Git. Файлы на диске останутся без изменений.'
        : 'Git применит входящие изменения (' + count + ' ' + plural(count, 'путь', 'пути', 'путей') + ') без создания коммита слияния. При появлении локальных правок обновление остановится.',
      onConfirm: async () => {
        setBusy(true)
        try {
          await api('POST', '/git/fast-forward', { cwd, branch, head: data.head, target, alignOnly })
          setData(undefined)
          onAlign(false)
          toast('Ветка обновлена до ' + shortHash(target), 'ok')
        } finally {
          setBusy(false)
          refreshGit(cwd, true)
        }
        return true
      },
    })
  }

  const local = files.length
  const compareOn = enabled && branch
  useEffect(() => {
    if (afterPush() && compareOn) void compare(true)
  }, []) // The parent remounts this view for each push and file selection.
  const groups = [
    { label: 'Уже на сервере', tone: 'match', files: data?.same },
    { label: 'Отличаются', tone: 'mismatch', files: data?.different },
    { label: 'Только здесь', tone: 'unique', files: data?.localOnly },
  ]
  const source = verifiedBase ? 'Проверено на сервере' : 'Локальная копия'
  const time = at ? ' · ' + new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) : ''
  const hint = branch + ' → ' + (ref || 'база') + '\n' + (busy ? 'Проверка…' : source + time)
  const distance = range?.ahead ? range.ahead + ' ' + plural(range.ahead, 'коммит', 'коммита', 'коммитов')
    : range?.behind ? 'Отстаёт на ' + range.behind : 'Совпадает'
  return <section className="scm-compare" aria-label="Сравнение веток">
    {branch && <div className="scm-base" role="group" aria-label="Сравнение с базой">
      <div className="scm-pair">
        <GitCompare aria-hidden />
        <span>База</span>
        <span className="mono ellipsis" data-tip={hint}>{name || '…'}</span>
        <span role="status" className="num" aria-label={hint}>{busy ? 'Проверка…' : error ? 'Недоступна' : range ? distance : 'Сравнение…'}</span>
        {compareOn && <button className="icon-btn icon-btn-sm" type="button" disabled={busy}
          data-tip={'Проверить ветку и базу на сервере\n' + hint} aria-label="Проверить ветку и базу на сервере"
          aria-description={hint} onClick={() => compare()}><RefreshCw className={busy ? 'spinner' : undefined} /></button>}
      </div>
      {error && !busy && <p role="alert">{error} <button type="button" className="scm-show-commit" onClick={() => setRetry(retry + 1)}>Повторить</button></p>}
      {range && !busy && (!!range.ahead || !!range.behind) && <button type="button" className="scm-diff-row"
        data-tip={'Изменения от общей истории · ' + hint} onClick={() => {
          openTab({ kind: 'diff', cwd, path: null, scope: 'base' })
          setState({ panelOverlay: false })
        }}>
        <FileDiff aria-hidden />Дифф с базой
        {!!range.ahead && !!range.behind && <span className="muted">В базе ещё {range.behind}</span>}
        <ChevronRight aria-hidden />
      </button>}
      {baseTip && !verifiedBase && <p className="muted">{baseTip.state === 'verified' ? 'База изменилась' : tipStatus(baseTip)} · локальные данные</p>}
    </div>}
    {verified && data && local > 0 && <div className="scm-breakdown">
      <div className="scm-ratio" aria-hidden>{groups.map(({ files, tone }) => files?.length
        ? <i key={tone} className={tone} style={{ flexGrow: files.length }} /> : null)}</div>
      {groups.map(group => <PathList key={group.tone} {...group} />)}
    </div>}
    {tip?.state === 'missing' && <p className="muted">Ветки нет на сервере{time}</p>}
    {(upstream || verified) && <>
      <div className="scm-distance">
        <span className="mono ellipsis" title={upstream ?? undefined}>{upstream || 'origin/' + tip?.branch}</span>
        {status.webUrl && <a className="icon-btn icon-btn-sm" href={status.webUrl} target="_blank" rel="noreferrer noopener" aria-label="Открыть в репозитории"><ExternalLink /></a>}
        {!verified && <span data-tip="Неотправленные коммиты"><ArrowUp aria-hidden />{ahead} <span className="sr-only">не отправлено</span></span>}
        {!verified && <span data-tip="Входящие коммиты"><ArrowDown aria-hidden />{behind} <span className="sr-only">входящих</span></span>}
        {verified && <span className="scm-tip-state">{tipStatus(tip)}{time}</span>}
      </div>
      {!verified && <p className="muted">Коммиты по локальным данным</p>}
    </>}
    {compareOn && !verified && !!behind && !!local && <p className="muted">Ветка отстаёт. Часть файлов уже может совпадать с сервером.</p>}
    {failure && <div role="alert">{failure}</div>}
    {verified && data && <>
      <details className="scm-compare-more">
        <summary><span><ArrowUp aria-hidden />Не отправлено {ahead}</span><span><ArrowDown aria-hidden />Входящих {behind}</span><ChevronRight aria-hidden /></summary>
        <p>HEAD <code>{shortHash(data.head)}</code> · origin/{tip.branch} <code>{shortHash(tip.head!)}</code></p>
        <PathList label="Разница между коммитами" files={data.incoming} />
      </details>
      {canUpdate ? <>
        <Button size="sm" variant="primary" disabled={blocked || busy} onClick={confirm}>Обновить ветку…</Button>
        {local > 0 && <p className="scm-keep">Файлы на диске не изменятся</p>}
      </> : !!behind && <p className="muted">{ahead ? 'Ветки разошлись. Требуется ручное объединение.'
        : tip.branch !== branch ? 'Для обновления нужна одноимённая ветка origin.'
        : files.some(f => f.staged) ? 'Сначала завершите работу с индексом.'
        : data.runningHere ? 'Из этой копии запущен Harness. Обновление файлов недоступно.'
        : 'Обновление может затронуть локальные файлы. Сверьте отличия вручную.'}</p>}
    </>}
  </section>
}
