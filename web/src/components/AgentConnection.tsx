import { useState } from 'react'
import { CircleCheck, CircleX, LogIn, RefreshCw, TriangleAlert } from 'lucide-react'
import { api, errorText } from '../api'
import { adoptSession } from '../lib/actions'
import { applyAgentCatalog, useAgentMeta } from '../lib/agents'
import { ago } from '../lib/format'
import { useNow } from '../lib/useNow'
import { useStore } from '../store'
import type { AgentMeta, AgentTransportObservation, AgentVersionProbe, Session } from '../types'
import { Skeleton } from './bits'
import { Button, Disclosure, Input } from './ui'

type ConnectionCheck = { resolved: AgentMeta['resolved']; probe: AgentVersionProbe | null; saved: boolean; info?: AgentMeta }

function observedTransport(result?: AgentTransportObservation) {
  if (!result) return 'Нет наблюдений'
  if (result.state === 'working') return 'Ход завершился'
  if (result.state === 'observed') return 'CLI ответил при запуске'
  if (result.reason === 'managed-credentials') return 'ACP запросил вход через GigaCode Desktop'
  if (result.reason === 'timeout') return 'Истекло время ожидания'
  return 'Последняя попытка завершилась ошибкой'
}

function probeFailure(probe: AgentVersionProbe | null | undefined) {
  return probe?.state === 'failed' && (probe.reason === 'timeout'
    ? 'Проверка запуска не ответила за 8 секунд' : 'Проверка запуска завершилась ошибкой')
}

export function AgentStatus({ id }: { id: string }) {
  const meta = useAgentMeta(id)
  const now = useNow()
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)
  const agent = useStore((s) => s.agents.find((entry) => entry.id === id))
  const mode = useStore((s) => s.settings?.agents[id]?.transport) ?? 'headless'
  const login = async () => {
    try {
      adoptSession(await api<Session>('POST', '/sessions', { kind: 'terminal', agent: id, title: 'Вход в ' + (agent?.label ?? id) }))
    } catch (error) { setCheckError(errorText(error)) }
  }
  const recheck = async () => {
    setChecking(true)
    setCheckError(null)
    try {
      const { info } = await api<ConnectionCheck>('POST', `/agents/${encodeURIComponent(id)}/connection`, {})
      const result = info ?? await api<AgentMeta>('GET', `/agents/${encodeURIComponent(id)}/info`)
      applyAgentCatalog(id, result, result)
    } catch (error) { setCheckError(errorText(error)) }
    finally { setChecking(false) }
  }
  if (meta === undefined) return <div className="status-card"><Skeleton rows={2} label="Ищем CLI…" /></div>
  if (meta === null) return <p className="set-note">Состояние CLI недоступно.</p>
  const r = meta.resolved
  const found = r.found ?? r.ok
  const { probe, transports = {} } = meta.connection ?? {}
  const observed = transports[mode]
  const auth = meta.connection ? observed?.auth : meta.auth
  const version = (probe?.state === 'ok' && probe.version) || observed?.version || transports.headless?.version
  const launched = probe?.state === 'ok' || Object.values(transports).some((state) => state.state !== 'error')
  const launch = !r.ok ? 'Лаунчер недоступен' : probeFailure(probe) || (launched ? 'Подтверждён' : 'Ещё не проверен')
  const seen = meta.seen
  return (
    <div className="status-card" data-bad={!r.ok || probe?.state === 'failed' || undefined}>
      <div className="status-head status-auth">
        {found ? <CircleCheck className="ok" aria-hidden /> : <CircleX className="bad" aria-hidden />}
        <strong>{found ? 'CLI найден' : 'CLI не найден'}</strong>
        <span className="grow" />
        <Button size="sm" variant="ghost" icon={<RefreshCw />} onClick={() => void recheck()} busy={checking}>
          {agent?.launcher === 'gigacode' ? 'Проверить подключение' : 'Обновить статус'}
        </Button>
        {r.ok && auth !== 'ok' && <Button size="sm" variant={auth === 'required' ? undefined : 'ghost'} icon={<LogIn />}
          onClick={() => void login()}>Войти в CLI</Button>}
      </div>
      {r.ok && <dl className="status-grid" aria-live="polite">
        <dt>Запуск CLI</dt><dd>{launch}</dd>
        <dt>Версия</dt><dd className={version ? 'mono' : undefined}>{version || 'Не обнаружена'}</dd>
        <dt>Авторизация</dt><dd>{auth === 'ok' ? 'Подтверждена ответом модели' : auth === 'required' ? 'CLI запросил вход' : 'Ещё не подтверждена'}</dd>
        <dt>Режим новых чатов</dt><dd>{mode === 'acp' ? 'ACP' : 'Headless'}</dd>
        <dt>Headless</dt><dd>{observedTransport(transports.headless)}</dd>
        <dt>ACP</dt><dd>{observedTransport(transports.acp)}
          {transports.acp?.state === 'error' && <span> · Для нового чата можно выбрать Headless.</span>}</dd>
      </dl>}
      {checkError && <p className="field-error" role="status">{checkError}</p>}
      <Disclosure summary={r.ok ? 'Подробнее' : 'Указать путь к CLI'} defaultOpen={!r.ok}>
        <CliPathFix key={r.command ?? id} id={id} error={r.error ?? ''} initial={r.command} onChecked={() => setCheckError(null)} />
        <dl className="status-grid">
          {r.node && <><dt>Node</dt><dd className="mono">{r.node}</dd></>}
          {r.entry && <><dt>Точка входа</dt><dd className="mono">{r.entry}</dd></>}
          {seen && <><dt>Команды</dt><dd>{seen.slashCommands.length ? `${seen.slashCommands.length} slash-команд` : 'Не сообщались'}</dd></>}
          {!!meta.modelRefs?.length && <>
            <dt>Модели в агентах и командах</dt>
            <dd className="model-refs">{meta.modelRefs.map((entry) => (
              <span key={`${entry.file}:${entry.model}`} className="model-ref" data-bad={entry.available === false || undefined}>
                {entry.available === false ? <TriangleAlert className="warn" aria-hidden /> : <CircleCheck className="ok" aria-hidden />}
                <span className="mono">{entry.model}</span>
                <span className="muted mono ellipsis" data-tip={entry.file}>{entry.file}</span>
                {entry.available === false && <span className="field-warn">Недоступна</span>}
              </span>
            ))}</dd>
          </>}
        </dl>
        {seen && <p className="set-note">Данные последней сессии, {ago(seen.at, now)}.</p>}
      </Disclosure>
    </div>
  )
}

export function CliPathFix({ id, error, onChecked, initial }: { id: string; error: string; onChecked: () => void; initial?: string }) {
  const [path, setPath] = useState(initial ?? '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const check = async (command: string | null) => {
    setBusy(true)
    setErr(null)
    try {
      const result = await api<ConnectionCheck>('POST', `/agents/${encodeURIComponent(id)}/connection`, { command, save: true })
      if (!result.saved) {
        setErr(result.resolved.error || (probeFailure(result.probe) || 'Путь не проверен') + '. Путь не сохранён.')
        return
      }
      if (result.info) applyAgentCatalog(id, result.info, result.info)
      setPath(result.resolved.command ?? '')
      onChecked()
    } catch (error) { setErr(errorText(error)) }
    finally { setBusy(false) }
  }
  return (
    <div className="cli-fix">
      {error && <p className="status-error">{error}</p>}
      <div className="cli-fix-row">
        <Input mono aria-label="Путь к CLI" value={path} placeholder="Полный путь к исполняемому файлу" onChange={(e) => setPath(e.target.value)} />
        <Button disabled={busy || !path.trim()} onClick={() => void check(path.trim())}>{busy ? 'Проверяем…' : 'Проверить и сохранить'}</Button>
      </div>
      <div><Button size="sm" variant="ghost" disabled={busy} onClick={() => void check(null)}>Автоопределение пути</Button></div>
      {err && <p className="field-error" role="status">{err}</p>}
    </div>
  )
}
