import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ConnectionState } from './ConnectionState'
import { ArrowRight, ArrowUpCircle, Coffee, ListChecks, GitPullRequest, Unplug, SlidersHorizontal, RefreshCw, Settings2, TriangleAlert, X, AppWindow } from 'lucide-react'
import { api } from '../api'
import { getState, openScreen, openSession, setState, useFeature, useStore, type AppVersion, type KeepAwakeState } from '../store'
import { runAction } from '../lib/jobs'
import { Button, Popover } from './ui'
import { WorkflowTools } from './WorkflowTools'
import { ResourceMonitor } from './ResourceMonitor'
import { TokenUsage } from './TokenUsage'
import { healthMaxAge, integrationHealth, overallHealth, type Health } from '../lib/statusHealth'
import { getOutbox, reloadReceiptChat, verifyReloadReceipts, type ReloadReceipts } from '../lib/outbox'
import { useSettingsEdits } from '../lib/settingsAutosave'
import { availableUiVersion, hasUiInput, loadedUiVersion, nextUiVersion, reloadBlock, subscribeUiVersion } from '../lib/uiVersion'

type Role = 'tasks' | 'pr'
interface ServiceCheck { server: string | null; ok: boolean; missing: string[]; error?: string; checkedAt?: number }
interface PassiveCheck { server: string | null; found: boolean; health?: { state: 'unknown' | 'ready' | 'unavailable'; checkedAt: number | null } }

const PURPOSE = { tasks: 'Трекер задач', pr: 'Пулл-реквесты' }
const ROLES = ['tasks', 'pr'] as const

const sleepOptions = [
  ['always', 'Включено', 'Пока открыто окно Harness или приложение свёрнуто в трей'],
  ['agent', 'Агент', 'Только пока работает хотя бы один агент'],
  ['off', 'Выключено', 'Разрешить обычный режим сна системы'],
] as const

function KeepAwake() {
  const desktop = useStore(s => s.desktop)
  const [state, setStatus] = useState<KeepAwakeState>()
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const anchor = useRef<HTMLButtonElement>(null)
  const checked = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!desktop?.keepAwake) return
    let live = true
    const unsubscribe = desktop.onKeepAwake?.(setStatus)
    desktop.keepAwake().then(s => { if (live) setStatus(s) }, () => { if (live) setError('Не удалось прочитать режим сна.') })
    return () => { live = false; unsubscribe?.() }
  }, [desktop])
  if (!desktop?.keepAwake) return null
  const choose = async (mode: KeepAwakeState['mode']) => {
    if (saving) return
    setSaving(true)
    setError('')
    try { setStatus(await desktop.keepAwake!(mode)) }
    catch { setError('Не удалось сохранить режим сна. Проверьте доступ к папке данных Harness.') }
    finally { setSaving(false) }
  }
  const warning = error || state?.warning
  const mode = sleepOptions.find(([key]) => key === state?.mode)?.[1]
  const status = warning ? 'Ошибка' : state?.active ? 'Активно' : state?.mode === 'agent' ? 'Ожидание' : ''
  const title = 'Не давать компьютеру спать'
  const detail = [mode, status].filter(Boolean).join(' · ')
  return <>
    <button ref={anchor} type="button" className="sb-mcp end sleep-trigger" data-active={state?.active || undefined}
      aria-haspopup="dialog" aria-expanded={open} aria-label="Режим сна" aria-description={[title, detail].filter(Boolean).join(' · ')} data-bad={warning || undefined}
      data-tip={open ? undefined : [title, detail].filter(Boolean).join(' · ')} onClick={() => setOpen(!open)}>
      {warning ? <TriangleAlert size={14} aria-hidden /> : <Coffee size={14} aria-hidden />}<span>Режим сна</span>
    </button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} initialFocus={checked}
      placement="top-end" label={title} className="sleep-pop">
      <div className="sleep-head"><strong>{title}</strong><span role="status">{status || mode}</span></div>
      {warning && <p role="alert" className="field-error">{warning}</p>}
      <div role="radiogroup" aria-label="Режим сна" aria-busy={saving}>
        {sleepOptions.map(([value, name, hint]) => <label key={value}>
          <input type="radio" name="keep-awake" ref={value === state?.mode ? checked : undefined}
            checked={value === state?.mode} value={value} onChange={() => void choose(value)} />
          <span><strong>{name}</strong><small>{hint}</small></span>
        </label>)}
      </div>
    </Popover>
  </>
}

function VersionNotice({ loaded, offered, server }: { loaded: string | null; offered: string | null; server?: string }) {
  const [dialogVersion, setDialogVersion] = useState<string | null>(null)
  const [reason, setReason] = useState<string | null>(null)
  const [receipts, setReceipts] = useState<ReloadReceipts>()
  const [checking, setChecking] = useState(false)
  const request = useRef(0)
  const anchor = useRef<HTMLButtonElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const composing = useRef(false)
  const settings = useSettingsEdits()
  useEffect(() => {
    const start = () => { composing.current = true }
    const end = () => { composing.current = false }
    document.addEventListener('compositionstart', start)
    document.addEventListener('compositionend', end)
    return () => {
      request.current++
      document.removeEventListener('compositionstart', start)
      document.removeEventListener('compositionend', end)
    }
  }, [])
  const check = (proof?: ReloadReceipts) => {
    const count = getOutbox().length
    const pending = proof && !proof.current() ? 'Соединение или список сообщений изменились. Проверьте снова.'
      : proof?.reason ? proof.reason
      : count && !proof ? 'Проверьте доставку сообщений перед обновлением.'
      : settings.saving ? 'Сохраняются настройки.' : settings.edits.length ? 'Сохраните изменения в настройках.' : false
    return reloadBlock(getState(), navigator.onLine, pending, composing.current || hasUiInput(document))
  }
  const recheck = async () => {
    const id = ++request.current
    if (!getOutbox().length || !navigator.onLine || getState().conn !== 'open') {
      setChecking(false)
      setReceipts(undefined)
      setReason(check())
      return
    }
    setChecking(true)
    const proof = await verifyReloadReceipts()
    if (id !== request.current) return
    setChecking(false)
    setReceipts(proof)
    setReason(check(proof))
  }
  const openNew = async () => {
    if (nextUiVersion(loaded, availableUiVersion()) !== offered) { close(); return }
    const create = getState().desktop?.newWindow
    if (!create) { window.open('/', '_blank', 'noopener'); close(); return }
    try { if (await create()) { close(); return } } catch { /* keep this window */ }
    setReason('Не удалось открыть второе окно. Повторите попытку.')
  }
  const close = () => {
    request.current++
    setChecking(false)
    setReceipts(undefined)
    setDialogVersion(null)
  }
  const open = !!offered && offered === dialogVersion
  const mismatch = loaded && server && loaded !== server
  const chat = !checking && receipts?.sessionId && receipts.current() && reloadReceiptChat(receipts.sessionId)

  const detail = mismatch ? 'Интерфейс ' + loaded + ' · Сервер ' + server + '. Активные задачи продолжаются.' : ''
  return <div className="sb-ui-versions">
    {mismatch && <span role="status" className="sb-update-detail">
      Интерфейс {loaded} · Сервер {server}<small>Активные задачи продолжаются</small></span>}
    {!offered && <span className="mono" data-tip={detail} tabIndex={0}>v{loaded}</span>}
    {offered && <button ref={anchor} type="button" className="sb-mcp mono" aria-haspopup="dialog" aria-expanded={open}
      aria-label={'Обновить до ' + offered} data-tip={'Обновить до ' + offered}
      onClick={() => { if (open) close(); else { setReason(check()); setDialogVersion(offered); void recheck() } }}>
      v{loaded}<ArrowUpCircle size={14} aria-hidden />
    </button>}
    <Popover anchor={anchor} open={open} onClose={close} initialFocus={cancel}
      placement="top-end" label="Обновление окна" className="sb-ui-update">
      <header>
        <ArrowUpCircle size={21} aria-hidden />
        <strong>Обновление Harness</strong>
        <span className="num">{loaded}<ArrowRight size={13} aria-label="до" /><b>{offered}</b></span>
      </header>
      {checking ? <p role="status"><RefreshCw size={14} className="spinner" aria-hidden /> Проверяем доставку сообщений…</p>
        : reason ? <>
        <p role="status" className="sb-update-block"><TriangleAlert size={16} aria-hidden />{reason}</p>
        {chat && <Button size="sm" className="sb-update-chat" onClick={() => {
          if (!receipts.current() || !reloadReceiptChat(chat.id)) { setReason(check()); return }
          close()
          openSession(chat.id)
        }}><span className="ellipsis">Открыть чат «{chat.title || chat.id}»</span></Button>}
        <p>Можно открыть новое окно с версией {offered} и продолжить работу здесь.</p>
      </>
        : <p role="status">{receipts?.count ? 'Доставка сообщений подтверждена. ' : ''}Окно перезагрузится без остановки задач.{server && server !== offered
          ? ' Сервер обновится после их завершения.' : ''}</p>}
      <footer>
        <Button ref={cancel} size="sm" variant="ghost" onClick={() => { close(); anchor.current?.focus() }}>Позже</Button>
        {!checking && (reason ? <>
          <Button size="sm" variant="ghost" onClick={() => void recheck()}>
            {getOutbox().length ? 'Проверить доставку' : 'Проверить снова'}
          </Button>
          <Button size="sm" variant="primary" icon={<AppWindow />} onClick={() => void openNew()}>Открыть обновлённое окно</Button>
        </> : <Button size="sm" variant="primary" icon={<RefreshCw />} onClick={() => {
          if (nextUiVersion(loaded, availableUiVersion()) !== offered) { close(); return }
          const blocked = check(receipts)
          if (blocked) setReason(blocked)
          else window.location.reload()
        }}>Обновить это окно</Button>)}
      </footer>
    </Popover>
  </div>
}

function VersionStatus({ version }: { version: AppVersion | null }) {
  const [loaded] = useState(() => loadedUiVersion(document))
  const available = useSyncExternalStore(subscribeUiVersion, availableUiVersion)
  const offered = nextUiVersion(loaded, available)
  const mismatch = loaded && version && loaded !== version.version
  return <>
    {!mismatch && !offered && version && <span className="sb-version mono muted" title={version.builtAt ? `Сборка от ${new Date(version.builtAt).toLocaleString('ru-RU')}` : 'Версия Harness'}>v{version.version}</span>}
    {(mismatch || offered) && <VersionNotice key={offered} loaded={loaded} offered={offered} server={version?.version} />}
  </>
}

export function StatusBar() {
  const conn = useStore((s) => s.conn)
  const version = useStore((s) => s.version)
  const [mcp, setMcp] = useState<Record<Role, PassiveCheck> | null>(null)
  const [open, setOpen] = useState(false)
  const mcpBtn = useRef<HTMLButtonElement>(null)
  const configRevision = useRef(0)

  const [results, setResults] = useState<Partial<Record<Role, ServiceCheck>>>({})
  const [errors, setErrors] = useState<Partial<Record<Role, { text: string; at: number }>>>({})
  const [now, setNow] = useState(Date.now)
  const tracker = useStore(s => s.integrations)
  const integrationSettings = useStore(s => s.settings?.integrations)
  const nextExpiry = conn === 'open' && mcp ? Math.min(...[
    mcp.tasks.health?.checkedAt, mcp.pr.health?.checkedAt,
    results.tasks?.checkedAt, results.pr?.checkedAt, errors.tasks?.at, errors.pr?.at, tracker.tasksProblem?.at,
  ].flatMap(at => at && at + healthMaxAge > now ? [at + healthMaxAge] : [])) : Infinity
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, nextExpiry - Date.now()))
    return () => window.clearTimeout(timer)
  }, [nextExpiry])
  const canCheck = useFeature('integrations-check')
  const canReconnect = useFeature('mcp-connections')
  const checkingTasks = useStore((s) => s.jobs.some((j) => j.actionKey === 'probe:tasks'))
  const checkingPr = useStore((s) => s.jobs.some((j) => j.actionKey === 'probe:pr'))
  useEffect(() => {
    if (conn !== 'open') return
    let version = 0
    const refresh = () => {
      const ticket = ++version
      api<Record<Role, PassiveCheck>>('GET', '/integrations/check?passive=1').then(
        (rows) => { if (ticket === version) setMcp(rows) },
        () => { if (ticket === version) setMcp(null) },
      )
    }
    const invalidate = () => {
      ++configRevision.current
      setMcp(null)
      setResults({})
      setErrors({})
      refresh()
    }
    invalidate()
    window.addEventListener('mcp-changed', invalidate)
    window.addEventListener('mcp-status-changed', refresh)
    return () => {
      ++version
      ++configRevision.current
      window.removeEventListener('mcp-changed', invalidate)
      window.removeEventListener('mcp-status-changed', refresh)
    }
  }, [conn])

  const probe = (role: Role, reconnect?: string) => {
    const revision = configRevision.current
    return runAction('probe:' + role, 'Проверяем подключение', async () => {
      setErrors((previous) => ({ ...previous, [role]: undefined }))
      try {
        if (reconnect) {
          const result = await api<{ ok: boolean; error?: string }>('POST', '/mcp/servers/' + encodeURIComponent(reconnect) + '/reconnect')
          if (!result.ok) throw new Error(result.error || 'Транспорт не отвечает')
        }
        if (revision !== configRevision.current) return
        const check = (await api<Record<Role, ServiceCheck>>('GET', '/integrations/check?kind=' + role))[role]
        if (revision === configRevision.current) setResults((previous) => ({ ...previous, [role]: check }))
      } finally {
        if (revision === configRevision.current) window.dispatchEvent(new Event('mcp-status-changed'))
      }
    }, { inline: true, onError: (reason) => {
      if (revision === configRevision.current) setErrors((previous) => ({ ...previous, [role]: { text: reason, at: Date.now() } }))
    } })
  }

  const services = conn === 'open' && mcp ? ROLES.flatMap(role => {
    const passive = mcp[role]
    const enabledBySettings = role === 'tasks' ? integrationSettings?.tasks?.enabled ?? tracker.tasks
      : integrationSettings?.pr?.enabled ?? tracker.pr
    const name = passive.server
    if (!name && enabledBySettings !== true) return []
    const enabled = enabledBySettings !== false && (!passive.found || !!passive.health)
    const result = results[role]?.server === name ? results[role] : undefined
    const error = result?.error || (result?.missing.length ? 'Недоступны инструменты: ' + result.missing.join(', ') : undefined)
    const actionError = errors[role]
    const syncing = role === 'tasks' && tracker.tasksSyncing
    const manualCheck = role === 'tasks' ? checkingTasks : checkingPr
    const checkedAt = passive.health?.checkedAt
    const health = integrationHealth({ enabled, found: passive.found, checking: !!(manualCheck || syncing),
      now: Math.max(now, Date.now()), observations: [
        actionError && { at: actionError.at, kind: 'failure', text: actionError.text },
        result?.checkedAt ? { at: result.checkedAt, kind: result.ok ? 'verified' : 'failure', text: error } : null,
        role === 'tasks' && tracker.tasksProblem ? { at: tracker.tasksProblem.at, kind: 'failure', text: tracker.tasksProblem.error } : null,
        checkedAt && passive.health?.state !== 'unknown'
          ? { at: checkedAt, kind: passive.health?.state === 'ready' ? 'transport' : 'failure' } : null,
      ],
    })
    return [{ role, name, enabled, found: passive.found, manualCheck, health }]
  }) : []
  const integrationStatus: Health = conn !== 'open' || !mcp
    ? { tone: 'warning', text: 'Сводка подключений пока недоступна' }
    : overallHealth(services.map(({ role, health }) => ({ ...health, text: PURPOSE[role] + ' — ' + health.text })),
      { tone: 'off', text: 'Подключения не настроены' })
  const attempt = useStore(s => s.connectionAttempt ?? 0)
  const reconnecting = conn !== 'open' && attempt > 0 && attempt < 5
  const connection = conn === 'open' ? 'Harness подключён' : reconnecting ? `Восстанавливаем связь · попытка ${attempt}`
    : conn === 'connecting' ? 'Подключение к Harness…' : 'Нет связи с Harness'
  const openSettings = (role?: Role) => {
    setOpen(false)
    setState({ settingsCategory: role === 'pr' ? 'pr-connection' : 'tasks-connection' })
    openScreen('settings')
  }

  return (
    <footer className="statusbar">
      <button type="button" className="sb-mcp sb-setup" data-tip="Мастер настройки" aria-label="Мастер настройки" onClick={() => openScreen('setup')}>
        <SlidersHorizontal size={13} aria-hidden /><span>Мастер настройки</span>
      </button>
      <WorkflowTools />
      <KeepAwake />
      <ResourceMonitor />
      <TokenUsage />
      <button ref={mcpBtn} type="button" className="sb-mcp" data-health={integrationStatus.tone}
        aria-expanded={open} aria-haspopup="dialog" aria-description={integrationStatus.text}
        data-tip={integrationStatus.text} onClick={() => setOpen(!open)}>
        <Unplug size={13} aria-hidden />
        <span className="sb-service-text">Интеграции</span>
      </button>
      <VersionStatus version={version} />
      <span className="conn" data-state={reconnecting ? 'connecting' : conn} title={connection} role="status"><span>{connection}</span></span>
      <Popover anchor={mcpBtn} open={open} onClose={() => setOpen(false)} placement="top-end" label="Интеграции приложения" role="dialog" className="sb-mcp-pop">
        <div className="sb-mcp-head">
          <strong>Интеграции приложения</strong>
          <button type="button" className="icon-btn icon-btn-sm" aria-label="Закрыть" onClick={() => { setOpen(false); mcpBtn.current?.focus() }}><X /></button>
        </div>
        {mcp && conn === 'open' ? <>
          {services.length === 0 && <p className="muted">Подключения для задач и PR не настроены.</p>}
          {services.map(({ role, name, enabled, found, manualCheck: busy, health }) => {
            const Icon = role === 'tasks' ? ListChecks : GitPullRequest
            const bad = health.tone === 'error'
            const ready = health.tone === 'ready'
            const error = bad ? health.text : undefined
            const reconnect = canReconnect && found && bad && mcp[role].health?.state === 'unavailable'
            const action = reconnect ? 'Переподключить' : 'Проверить'
            return <div key={role} className="sb-mcp-row" data-state={bad ? 'error' : ready ? 'ready' : 'unknown'}>
              <Icon aria-hidden />
              <div className="sb-mcp-name">
                <div><strong>{PURPOSE[role]}</strong> <span className="mono">{name}</span></div>
                <div role="status"><ConnectionState label={health.text} state={bad ? 'error' : ready ? 'ready' : health.tone === 'off' ? 'off' : 'pending'} /></div>
              </div>
              {canCheck && enabled && found ? <Button size="sm" busy={busy} icon={<RefreshCw />}
                disabled={checkingTasks || checkingPr} aria-label={action + ' подключение: ' + PURPOSE[role]}
                onClick={() => void probe(role, reconnect && name ? name : undefined)}>{action}</Button> : <Button size="sm" onClick={() => openSettings(role)}>Настроить</Button>}
              {bad && <div className="sb-mcp-err">
                {error && <p>{error}</p>}
                {error && /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|CERT_UNTRUSTED/i.test(error) &&
                  <p>Проверьте корневой сертификат в хранилище Windows. Если узел требует отдельный доверенный сертификат, задайте путь к PEM через <code>mcpCaFile</code> в локальном конфиге и перезапустите Harness.</p>}
                <Button size="sm" variant="ghost" onClick={() => openSettings(role)}>Открыть настройки</Button>
              </div>}
            </div>
          })}
        </> : <p className="muted">{conn === 'open' ? 'Состояние сервисов пока недоступно.' : 'Сервисы проверяются после подключения.'}</p>}
        <div className="sb-status-actions">
          <Button size="sm" variant="ghost" icon={<Settings2 />} onClick={() => openSettings()}>Настройки интеграций</Button>
        </div>
      </Popover>
    </footer>
  )
}
