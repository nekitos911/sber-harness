import { useEffect, useRef, useState } from 'react'
import { ConnectionState } from './ConnectionState'
import { Coffee, ListChecks, GitPullRequest, Unplug, SlidersHorizontal, RefreshCw, Settings2, TriangleAlert, X } from 'lucide-react'
import { api } from '../api'
import { openScreen, setState, useFeature, useStore, type KeepAwakeState } from '../store'
import { runAction } from '../lib/jobs'
import { Button, Popover } from './ui'
import { WorkflowTools } from './WorkflowTools'
import { ResourceMonitor } from './ResourceMonitor'
import { TokenUsage } from './TokenUsage'

type Role = 'tasks' | 'pr'
interface McpServer { name: string; enabled: boolean; ok: boolean | null; checked?: boolean; roles?: Role[] }
interface ServiceCheck { server: string | null; ok: boolean; missing: string[]; error?: string }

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

export function StatusBar() {
  const conn = useStore((s) => s.conn)
  const version = useStore((s) => s.version)
  const [mcp, setMcp] = useState<McpServer[] | null>(null)
  const [open, setOpen] = useState(false)
  const mcpBtn = useRef<HTMLButtonElement>(null)
  const configRevision = useRef(0)

  const [results, setResults] = useState<Partial<Record<Role, ServiceCheck>>>({})
  const [errors, setErrors] = useState<Partial<Record<Role, string>>>({})
  const canCheck = useFeature('integrations-check')
  const canReconnect = useFeature('mcp-connections')
  const checkingTasks = useStore((s) => s.jobs.some((j) => j.actionKey === 'probe:tasks'))
  const checkingPr = useStore((s) => s.jobs.some((j) => j.actionKey === 'probe:pr'))
  useEffect(() => {
    if (conn !== 'open') return
    let version = 0
    const refresh = () => {
      const ticket = ++version
      api<McpServer[]>('GET', '/mcp/servers?passive=1').then(
        (rows) => { if (ticket === version) setMcp(rows) },
        () => { if (ticket === version) setMcp(null) },
      )
    }
    const invalidate = () => {
      ++configRevision.current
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
      if (revision === configRevision.current) setErrors((previous) => ({ ...previous, [role]: reason }))
    } })
  }

  const services = conn === 'open' && mcp ? ROLES.flatMap((role) => {
    const server = mcp.find((row) => row.roles?.includes(role))
    if (!server) return []
    const result = results[role]?.server === server.name ? results[role] : undefined
    const error = errors[role] || result?.error || (result?.missing.length ? 'Недоступны инструменты: ' + result.missing.join(', ') : undefined)
    const bad = server.enabled && (!!error || server.checked && !server.ok)
    const ready = server.enabled && !bad && !!result?.ok
    const state = !server.enabled ? 'Выключено'
      : error ? 'Проверка не прошла'
      : bad ? 'Нет связи'
      : ready ? 'Подключено'
      : server.ok ? 'Инструменты не проверены'
      : 'Не проверено'
    return [{ role, server, error, bad, ready, state }]
  }) : []
  const needsCheck = services.some((service) => service.bad)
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
      {version && <span className="sb-version mono muted" title={version.builtAt ? `Сборка от ${new Date(version.builtAt).toLocaleString('ru-RU')}` : 'Версия Harness'}>v{version.version}</span>}
      <button type="button" className="sb-mcp sb-setup" data-tip="Мастер настройки" aria-label="Мастер настройки" onClick={() => openScreen('setup')}>
        <SlidersHorizontal size={13} aria-hidden /><span>Мастер настройки</span>
      </button>
      <WorkflowTools />
      <KeepAwake />
      <ResourceMonitor />
      <TokenUsage />
      <button ref={mcpBtn} type="button" className="sb-mcp" data-bad={needsCheck || undefined}
        aria-expanded={open} aria-haspopup="dialog" data-tip="Подключения приложения для задач и PR" onClick={() => setOpen(!open)}>
        {needsCheck ? <TriangleAlert className="sb-service-warning" aria-hidden /> : <Unplug size={13} aria-hidden />}
        <span className="sb-service-text">{needsCheck ? 'Сбой интеграции' : 'Интеграции'}</span>
      </button>
      <span className="conn" data-state={reconnecting ? 'connecting' : conn} title={connection} role="status"><span>{connection}</span></span>
      <Popover anchor={mcpBtn} open={open} onClose={() => setOpen(false)} placement="top-end" label="Интеграции приложения" role="dialog" className="sb-mcp-pop">
        <div className="sb-mcp-head">
          <strong>Интеграции приложения</strong>
          <button type="button" className="icon-btn icon-btn-sm" aria-label="Закрыть" onClick={() => { setOpen(false); mcpBtn.current?.focus() }}><X /></button>
        </div>
        {mcp && conn === 'open' ? <>
          {services.length === 0 && <p className="muted">Подключения для задач и PR не настроены.</p>}
          {services.map(({ role, server, error, bad, ready, state }) => {
            const Icon = role === 'tasks' ? ListChecks : GitPullRequest
            const busy = role === 'tasks' ? checkingTasks : checkingPr
            const reconnect = canReconnect && server.checked && !server.ok
            const action = reconnect ? 'Переподключить' : 'Проверить'
            return <div key={role} className="sb-mcp-row" data-state={bad ? 'error' : ready ? 'ready' : 'unknown'}>
              <Icon aria-hidden />
              <div className="sb-mcp-name">
                <div><strong>{PURPOSE[role]}</strong> <span className="mono">{server.name}</span></div>
                <div role="status"><ConnectionState label={busy ? 'Проверяем…' : state} state={busy ? 'pending' : bad ? 'error' : ready ? 'ready' : !server.enabled ? 'off' : 'unknown'} /></div>
              </div>
              {canCheck && server.enabled ? <Button size="sm" busy={busy} icon={<RefreshCw />}
                disabled={checkingTasks || checkingPr} aria-label={action + ' подключение: ' + PURPOSE[role]}
                onClick={() => void probe(role, reconnect ? server.name : undefined)}>{action}</Button> : <Button size="sm" onClick={() => openSettings(role)}>Настроить</Button>}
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
