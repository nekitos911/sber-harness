import { useEffect, useRef, useState } from 'react'
import { Check, CircleAlert, RefreshCw, X } from 'lucide-react'
import { api, errorText, qs, tryApi } from '../api'
import { openScreen, setState, useFeature } from '../store'
import { loadSettings } from '../lib/agents'
import { loadDraft, saveDraft } from '../lib/draft'
import { openPrSettings } from '../lib/pr'
import { settingsTimeoutMs } from '../lib/settingsAutosave'
import { Button, IconButton, Select } from './ui'

interface One { server: string | null; found: boolean; ok: boolean; missing: string[]; checked?: boolean; checkedAt?: number; error?: string }
interface Check { tasks: One; pr: One; servers: string[] }

// A live probe may need to start MCP and then enumerate its tools.
const catalogueTimeoutMs = 60_000

export function useIntegrationsCheck() {
  const on = useFeature('integrations-check')
  const [r, setR] = useState<Check | null | undefined>(undefined)
  const [pending, setPending] = useState<'tasks' | 'pr' | null>(null)
  const request = useRef<AbortController | null>(null)
  const reload = async (kind?: 'tasks' | 'pr') => {
    if (!on) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setPending(kind ?? null)
    try {
      const result = await api<Check>('GET', '/integrations/check?' + (kind ? 'kind=' + kind : 'passive=1'),
        undefined, { signal: controller.signal, timeoutMs: kind ? catalogueTimeoutMs : settingsTimeoutMs })
      if (controller.signal.aborted) return
      setR((previous) => kind && previous ? { ...previous, [kind]: result[kind], servers: result.servers } : result)
    } catch (error) {
      if (controller.signal.aborted) return
      setR(previous => kind && previous ? {
        ...previous,
        [kind]: { ...previous[kind], checked: false, checkedAt: undefined, ok: false, missing: [], error: errorText(error) },
      } : null)
    }
    finally { if (!controller.signal.aborted) setPending(null) }
  }
  useEffect(() => {
    if (!on) return
    void reload()
    return () => request.current?.abort()
  }, [on])
  return { r: on ? r : null, pending, refresh: () => reload(), recheck: (kind: 'tasks' | 'pr') => reload(kind) }
}

const LABEL = { tasks: 'трекера задач', pr: 'пулл-реквестов' }

/** Choosing a candidate only reads its tool catalogue. Saving is a separate, explicit action. */
export function IntegrationSource({ kind, current, options, disabled, onApply }: {
  kind: 'tasks' | 'pr'
  current: string
  options: { value: string; label: string; disabled?: boolean }[]
  disabled?: boolean
  onApply: (name: string) => void
}) {
  const [candidate, setCandidate] = useState('')
  const [result, setResult] = useState<One>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!candidate) return
    const controller = new AbortController()
    api<{ candidate: One }>('GET', '/integrations/check' + qs({ kind, candidate }), undefined,
      { signal: controller.signal, timeoutMs: catalogueTimeoutMs })
      .then(({ candidate: checked }) => {
        if (checked?.server !== candidate) throw new Error('Обновите сервер Harness для проверки перед сменой подключения.')
        if (!controller.signal.aborted) setResult(checked)
      }).catch(e => {
        if (!controller.signal.aborted) setResult({ server: candidate, checked: false, ok: false, found: false, missing: [], error: errorText(e) })
      })
    return () => controller.abort()
  }, [candidate, kind, attempt])
  const choose = (name: string) => { setResult(undefined); setCandidate(name === current ? '' : name) }
  const approved = result?.ok && result.checked && result.server === candidate && options.some(o => o.value === candidate && !o.disabled)
  const label = kind === 'tasks' ? 'трекера задач' : 'пулл-реквестов'
  return <>
    <Select size="sm" label={'Сервер для ' + label} placeholder="Выбрать сервер" value={candidate || current}
      disabled={disabled || !options.length} onChange={choose} options={options} />
    {candidate && <div className="integration-preview">
      <div role="status">{!result ? 'Проверяем список инструментов…'
        : approved ? 'Нужные инструменты найдены. Права и формат данных проверятся при работе.'
        : result.missing.length ? `Нет нужных инструментов для ${label}. Подключение не изменено.`
        : 'Не удалось проверить сервер. Подключение не изменено.'}</div>
      {!!(result?.error || result?.missing.length) && <details><summary>Подробности</summary>
        <code>{result.error || result.missing.join(', ')}</code></details>}
      <div className="row">
        <Button size="sm" disabled={disabled} onClick={() => choose('')}>Отмена</Button>
        {approved ? <Button size="sm" variant="primary" busy={disabled} onClick={() => onApply(candidate)}>Применить</Button>
          : result && <Button size="sm" disabled={disabled} onClick={() => { setResult(undefined); setAttempt(n => n + 1) }}>Проверить снова</Button>}
      </div>
    </div>}
  </>
}

/**
 * On the board and the PR screen: the harness ITSELF talks to the tracker and the code host through their MCP servers
 * (an agent having them is not enough). Shown only while that server is missing or not answering, with the fix at hand;
 * «Скрыть» for someone who does not use that integration.
 */
export function IntegrationBanner({ kind }: { kind: 'tasks' | 'pr' }) {
  const check = useIntegrationsCheck()
  const key = `hint:integ-${kind}`
  const [hidden, setHidden] = useState(() => !!loadDraft<boolean>(key))
  if (hidden || !check.r || check.r[kind].ok || (check.r[kind].found && !check.r[kind].checked && !check.r[kind].error)) return null
  return (
    <div className="integ-banner" role="status">
      <div className="integ-banner-head">
        <strong>{kind === 'tasks' ? 'Задачи из трекера не загружаются' : 'Пулл-реквесты недоступны'}</strong>
        <IconButton size="sm" label="Скрыть" icon={<X />} onClick={() => { saveDraft(key, true); setHidden(true) }} />
      </div>
      <IntegrationStatus kind={kind} check={check} />
      <Button size="sm" onClick={() => {
        if (kind === 'pr') openPrSettings()
        else { setState({ settingsCategory: 'tasks-connection' }); openScreen('settings') }
      }}>Открыть подключения</Button>
    </div>
  )
}

/**
 * Is the tracker's / the code host's MCP server there and answering — in words, with what to do when it is not: the
 * servers come from the agent's own GigaCode settings, so usually there is nothing to add; a differently named one is
 * picked here.
 */
export function IntegrationStatus({ kind, check }: { kind: 'tasks' | 'pr'; check: ReturnType<typeof useIntegrationsCheck> }) {
  const { r, recheck, pending, refresh } = check
  if (r === null) return null
  if (r === undefined) return <p className="integ muted" role="status">Загружаем настройки {LABEL[kind]}…</p>
  const c = r[kind]
  const others = r.servers.filter((s) => s !== c.server)
  const pick = async (server: string) => {
    if ((await tryApi('PUT', '/settings', { integrations: { [kind]: { server } } })) === undefined) return
    await loadSettings(true)
    window.dispatchEvent(new Event('mcp-changed'))
    await refresh()
  }
  return (
    <div className="integ" data-ok={c.ok || undefined}>
      <p className="integ-line">
        {c.ok ? <Check aria-hidden /> : <CircleAlert aria-hidden />}
        <span>
          {c.ok ? <>Подключено: <span className="mono">{c.server}</span> отвечает.</>
            : c.found && !c.checked && !c.error ? <>Настроено: <span className="mono">{c.server}</span>. Проверка по запросу.</>
            : !c.found ? <>Сервер {LABEL[kind]}{c.server && <> <span className="mono">{c.server}</span></>} не найден.</>
              : c.error ? <><span className="mono">{c.server}</span> не отвечает: {c.error}</>
                : <><span className="mono">{c.server}</span> отвечает, но это не сервер {LABEL[kind]}: у него нет {c.missing.join(', ')}.</>}
        </span>
      </p>
      <div className="integ-actions">
          {others.length > 0 && (
            <IntegrationSource key={c.server} current={c.server || ''} kind={kind} onApply={v => void pick(v)}
              options={others.map((s) => ({ value: s, label: s }))} />
          )}
          <Button size="sm" icon={<RefreshCw />} busy={pending === kind} disabled={pending !== null} onClick={() => void recheck(kind)}>Проверить</Button>
      </div>
    </div>
  )
}
