import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, ChevronRight, ExternalLink, GitCompare, RefreshCw } from 'lucide-react'
import { api, errorText } from '../../api'
import { openDialog, toast } from '../../store'
import { fastForwardTarget, tipStatus, type BranchCheck } from '../../lib/branchFreshness'
import { refreshGit } from '../../lib/git'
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

export function CompareOrigin({ cwd, status, blocked, enabled, onAlign, afterPush }: {
  cwd: string; status: GitStatus; blocked: boolean; enabled: boolean
  afterPush: () => boolean
  onAlign: (available: boolean) => void
}) {
  const [data, setData] = useState<Comparison>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const { branch, upstream, files } = status
  const tip = data?.current
  const verified = tip?.state === 'verified'
  const ahead = verified ? tip.ahead : status.ahead
  const behind = verified ? tip.behind : status.behind
  const target = data && fastForwardTarget(data)
  const canUpdate = target && (files.length ? data?.canAlign : !data?.runningHere)

  async function compare(automatic = false) {
    setBusy(true)
    setFailure('')
    try {
      const report = await api<Comparison>('POST', '/git/compare', { cwd, branch, automatic })
      setData(report)
      onAlign(!!report.canAlign && !!fastForwardTarget(report))
      refreshGit(cwd, true)
    } catch (e) {
      setData(undefined)
      onAlign(false)
      setFailure(errorText(e))
    } finally { setBusy(false) }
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
  const compareOn = enabled && branch && (!upstream || upstream.startsWith('origin/'))
  useEffect(() => {
    if (afterPush() && compareOn) void compare(true)
  }, []) // The parent remounts this view for each push and file selection.
  const groups = [
    { label: 'Уже на сервере', tone: 'match', files: data?.same },
    { label: 'Отличаются', tone: 'mismatch', files: data?.different },
    { label: 'Только здесь', tone: 'unique', files: data?.localOnly },
  ]
  return <section className="scm-compare" aria-label="Сравнение с сервером">
    <div className="scm-upstream">
      <strong>{local ? local + ' ' + plural(local, 'локальное изменение', 'локальных изменения', 'локальных изменений') : 'Локальных изменений нет'}</strong>
      {verified && <span className="muted num" data-tip="Последняя сверка с сервером">
        {new Date(tip.checkedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}
      </span>}
      {verified && <button className="icon-btn icon-btn-sm" type="button" disabled={busy} onClick={() => compare()}
        data-tip="Сравнить снова" aria-label="Сравнить снова"><RefreshCw className={busy ? 'spinner' : undefined} /></button>}
    </div>
    {verified && data && local > 0 && <div className="scm-breakdown">
      <div className="scm-ratio" aria-hidden>{groups.map(({ files, tone }) => files?.length
        ? <i key={tone} className={tone} style={{ flexGrow: files.length }} /> : null)}</div>
      {groups.map(group => <PathList key={group.tone} {...group} />)}
    </div>}
    {(upstream || verified) && <>
      <div className="scm-distance">
        <span className="mono ellipsis" title={upstream ?? undefined}>{upstream || 'origin/' + tip?.branch}</span>
        {status.webUrl && <a className="icon-btn icon-btn-sm" href={status.webUrl} target="_blank" rel="noreferrer noopener" aria-label="Открыть в репозитории"><ExternalLink /></a>}
        {!verified && <span data-tip="Неотправленные коммиты"><ArrowUp aria-hidden />{ahead} <span className="sr-only">не отправлено</span></span>}
        {!verified && <span data-tip="Входящие коммиты"><ArrowDown aria-hidden />{behind} <span className="sr-only">входящих</span></span>}
        {verified && <span className="scm-tip-state">{tipStatus(tip)}</span>}
      </div>
      {!verified && <p className="muted">Коммиты по локальным данным</p>}
    </>}
    {compareOn && !verified && !!behind && !!local && <p className="muted">Ветка отстаёт. Часть файлов уже может совпадать с сервером.</p>}
    {compareOn && !verified && <Button size="sm" icon={<GitCompare />} busy={busy} onClick={() => compare()}>Сравнить с сервером</Button>}
    {failure && <div role="alert">{failure}</div>}
    {data && !verified && <p role="status">{tip ? tipStatus(tip) : 'Ветка отслеживает другой сервер'}. Сравнение недоступно.</p>}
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
