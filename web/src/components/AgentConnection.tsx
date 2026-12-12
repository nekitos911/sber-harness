import { useState } from 'react'
import { CircleCheck, CircleX, FolderOpen, LogIn, RefreshCw, TriangleAlert } from 'lucide-react'
import { api, errorText, qs } from '../api'
import { adoptSession } from '../lib/actions'
import { applyAgentCatalog, useAgentMeta } from '../lib/agents'
import { ago, folderCrumbs, isAbsolutePath } from '../lib/format'
import { useNow } from '../lib/useNow'
import { useFeature, useStore } from '../store'
import type { AgentMeta, AgentTransportObservation, AgentVersionProbe, FsEntry, Session } from '../types'
import { Skeleton } from './bits'
import { Button, Disclosure, Input, Select } from './ui'
import { FolderPicker } from './FolderPicker'
import '../styles/agent-connection.css'

type ConnectionCheck = { resolved: AgentMeta['resolved']; probe: AgentVersionProbe | null; saved: boolean; info?: AgentMeta }

function observedTransport(result?: AgentTransportObservation) {
  if (!result) return 'Пока не запускали'
  if (result.state === 'working') return 'Агент ответил'
  if (result.state === 'observed') return 'Программа запустилась'
  if (result.reason === 'managed-credentials') return 'Нужно войти через GigaCode Desktop'
  if (result.reason === 'timeout') return 'Истекло время ожидания'
  return 'Последняя попытка завершилась ошибкой'
}

function probeFailure(probe: AgentVersionProbe | null | undefined) {
  return probe?.state === 'failed' && (probe.reason === 'timeout'
    ? 'Проверка запуска не ответила за 8 секунд' : 'Проверка запуска завершилась ошибкой')
}

export function AgentStatus({ id, searching, transport }: { id: string; searching?: boolean; transport?: 'headless' | 'acp' }) {
  const meta = useAgentMeta(id)
  const now = useNow()
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)
  const agent = useStore((s) => s.agents.find((entry) => entry.id === id))
  const configured = useStore((s) => s.settings?.agents[id]?.transport)
  const mode = transport ?? configured ?? 'headless'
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
  const name = agent?.label ?? 'GigaCode'
  if (meta === undefined) return <div className="status-card"><Skeleton rows={2} label="Ищем программу…" /></div>
  if (meta === null) return <p className="set-note">Не удалось получить сведения о программе.</p>
  const r = meta.resolved
  const found = r.found ?? r.ok
  const { probe, transports = {} } = meta.connection ?? {}
  const observed = transports[mode]
  const auth = meta.connection ? observed?.auth : meta.auth
  const version = (probe?.state === 'ok' && probe.version) || observed?.version || transports.headless?.version
  const launched = probe?.state === 'ok' || Object.values(transports).some((state) => state.state !== 'error')
  const launch = !r.ok ? 'Запуск недоступен' : probeFailure(probe) || (launched ? 'Подтверждён' : 'Ещё не проверен')
  const seen = meta.seen
  const failed = !r.ok || probe?.state === 'failed'
  const pathEditor = <CliPathFix key={r.command ?? id} id={id} error="" initial={r.command}
    settings onChecked={() => setCheckError(null)} />
  return (
    <div className="status-card agent-connection">
      <div className="status-head status-auth">
        {failed ? <CircleX className="bad" aria-hidden /> : <CircleCheck className="ok" aria-hidden />}
        <strong role="status">{!found ? `Не удалось найти ${name}`
          : failed ? `Не удалось запустить ${name}`
          : auth === 'required' ? `Войдите в ${name}` : `${name} найден`}</strong>
        <span className="grow" />
        <Button size="sm" variant="ghost" icon={<RefreshCw />} onClick={() => void recheck()} busy={checking}>
          Проверить подключение
        </Button>
        {r.ok && auth !== 'ok' && <Button size="sm" variant={auth === 'required' ? undefined : 'ghost'} icon={<LogIn />}
          onClick={() => void login()}>Войти в терминале</Button>}
      </div>
      {failed ? <>
        <p className="agent-help">{!found
          ? `Укажите файл запуска ${name}. Если программа ещё не установлена, сначала установите её.`
          : probeFailure(probe) || 'Файл найден, но программа не запускается. Проверьте путь и сведения об ошибке.'}</p>
        {pathEditor}
      </> : <p className="agent-help">
        {version && `Версия ${version}. `}
        {auth === 'ok' ? 'Вход подтверждён ответом модели.' : auth === 'required'
          ? 'Завершите вход в открывшемся терминале, затем отправьте сообщение в чате.'
          : 'Первый ответ модели подтвердит вход в аккаунт.'}
      </p>}
      {checkError && <ConnectionError label="Действие не выполнено" detail={checkError} />}
      {!failed && <Disclosure summary="Изменить путь к программе" open={searching || undefined}>{pathEditor}</Disclosure>}
      <Disclosure summary={failed ? 'Технические сведения об ошибке' : 'Технические сведения'}>
        {r.error && <pre className="agent-diagnostic">{r.error}</pre>}
        <dl className="status-grid">
          {r.command && <><dt>Команда запуска</dt><dd className="mono">{r.command}</dd></>}
          <dt>Запуск</dt><dd>{launch}</dd>
          <dt>Новые чаты</dt><dd>{mode === 'acp' ? 'ACP' : 'Headless'}</dd>
          <dt>Headless</dt><dd>{observedTransport(transports.headless)}</dd>
          <dt>ACP</dt><dd>{observedTransport(transports.acp)}</dd>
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

function ConnectionError({ label, detail }: { label: string; detail: string }) {
  return <div className="agent-problem" role="status">
    <span>{label}</span>
    <details><summary>Подробности</summary><pre className="agent-diagnostic">{detail}</pre></details>
  </div>
}

export function CliPathFix({ id, error, onChecked, initial, settings }: { settings?: boolean; id: string; error: string; onChecked: () => void; initial?: string }) {
  const [path, setPath] = useState(initial ?? '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const folders = useFeature('folders')
  const [picking, setPicking] = useState(false)
  const [directory, setDirectory] = useState<{ path: string; files: string[] } | null>(null)
  const [listing, setListing] = useState(false)
  const [saved, setSaved] = useState(false)
  const browse = async (dir: string) => {
    setPicking(false)
    setDirectory(null)
    setSaved(false)
    setErr(null)
    setListing(true)
    try {
      const entries = await api<FsEntry[]>('GET', `/fs/list${qs({ cwd: dir })}`)
      const files = entries.filter(f => !f.dir).map(f => f.name)
      files.sort((a, b) => Number(/gigacode/i.test(b)) - Number(/gigacode/i.test(a)))
      setDirectory({ path: dir, files })
    } catch (error) { setErr(errorText(error)) }
    finally { setListing(false) }
  }
  const check = async (command: string | null) => {
    setBusy(true)
    setSaved(false)
    setDirectory(null)
    setErr(null)
    try {
      const result = await api<ConnectionCheck>('POST', `/agents/${encodeURIComponent(id)}/connection`, { command, save: true })
      if (!result.saved) {
        setErr(result.resolved.error || (probeFailure(result.probe) || 'Путь не проверен') + '. Путь не сохранён.')
        return
      }
      if (result.info) applyAgentCatalog(id, result.info, result.info)
      setPath(result.resolved.command ?? '')
      setSaved(true)
      onChecked()
    } catch (error) { setErr(errorText(error)) }
    finally { setBusy(false) }
  }
  if (settings) return <div className="agent-path">
    <label className="field">
      <span>Путь к программе</span>
      <Input mono disabled={busy || listing} aria-label="Путь к программе" value={path} placeholder="Вставьте полный путь к файлу"
        onChange={e => { setPath(e.target.value); setDirectory(null); setSaved(false); setErr(null) }} />
    </label>
    {directory && (directory.files.length
      ? <Select label="Файл запуска" autoFocus placeholder="Выберите файл запуска" value=""
          options={directory.files.map(file => ({ value: file, label: file }))}
          onChange={file => {
            const dir = directory.path
            const separator = dir.includes('\\') ? '\\' : '/'
            setPath(dir.replace(/[\\/]$/, '') + separator + file)
            setDirectory(null)
          }} />
      : <p className="agent-help">В этой папке нет файлов. Выберите другую папку.</p>)}
    <div className="agent-path-actions">
      {folders && <Button size="sm" icon={<FolderOpen />} disabled={busy} busy={listing}
        onClick={() => setPicking(true)}>Выбрать файл…</Button>}
      <Button size="sm" disabled={busy || listing || !path.trim()} onClick={() => void check(path.trim())}>
        {busy ? 'Проверяем…' : 'Проверить и сохранить'}
      </Button>
      <Button size="sm" variant="ghost" disabled={busy || listing} onClick={() => void check(null)}>Найти и сохранить автоматически</Button>
    </div>
    {picking && <FolderPicker title="Выберите папку с программой" submitLabel="Показать файлы"
      initial={isAbsolutePath(path) ? folderCrumbs(path.trim()).at(-2)?.path : undefined}
      onClose={() => setPicking(false)} onPick={dir => void browse(dir)} />}
    {saved && <p role="status">Путь проверен и сохранён.</p>}
    {err && <ConnectionError label="Путь не сохранён. Проверьте папку и файл запуска." detail={err} />}
  </div>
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
