import { useEffect, useState } from 'react'
import { api } from '../../api'
import { settingsTimeoutMs } from '../../lib/settingsAutosave'
import { Activity, Copy, RefreshCw, TriangleAlert } from 'lucide-react'
import { Button, Disclosure } from '../ui'

interface Report {
  version: string | null
  gigacode: { version: string | null; auth: 'ok' | 'required' | 'unknown'; transport: 'acp' | 'headless' | 'unknown' }
  mcp: { integrations: { ready: number; unavailable: number; unknown: number }; agentOnly: number; agentObserved: { ready: number; unavailable: number; unknown: number } }
  extensions: { observedProfiles: number; observedCommands: number; mockProfiles: number; demo: boolean }
  sources: { configuration: 'bundled' | 'explicit-file' | 'environment'; localOverrides: boolean; agentSettings: boolean; credentials: 'environment' | 'configured-file' | 'default-file'; projectPreferences: boolean }
  processes: number
  queue: { messages: number; waitingForSlot: number; waitingForAnswer: number }
  errors: { startup: { timeout: number; authorization: number; process: number }; interrupted: number; recoveryRequired: number; interruptedChecks: number; unknownExternalResults: number | null }
}

const configLabels = { bundled: 'Встроенный файл', 'explicit-file': 'Указанный файл', environment: 'Переменная окружения' }
const credentialLabels = { environment: 'переменная окружения', 'configured-file': 'указанный файл', 'default-file': 'файл по умолчанию' }
const authLabel = { ok: 'Подтверждена', required: 'Требуется вход', unknown: 'Не проверена' }
const transportLabel = { acp: 'ACP', headless: 'Headless', unknown: 'Нет наблюдений' }

export function Diagnostics() {
  const [report, setReport] = useState<Report | null>(null)
  const [version, refresh] = useState(0)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [copyStatus, setCopyStatus] = useState('')
  useEffect(() => {
    const request = new AbortController()
    void api<Report>('GET', '/diagnostics', undefined, { signal: request.signal, timeoutMs: settingsTimeoutMs }).then((value) => {
      if (!request.signal.aborted) { setReport(value); setStatus('ready') }
    }, () => {
      if (!request.signal.aborted) setStatus('error')
    })
    return () => request.abort()
  }, [version])

  const copy = async () => {
    if (!report) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2))
      setCopyStatus('Отчёт скопирован')
    } catch { setCopyStatus('Не удалось скопировать отчёт') }
  }
  const failures = report && Object.values(report.errors.startup).reduce((a, b) => a + b, 0)
  const serviceLabel = (v: Report['mcp']['integrations']) => [
    v.ready ? 'Доступно ' + v.ready : '', v.unavailable ? 'Нет связи ' + v.unavailable : '',
    v.unknown ? 'Не проверено ' + v.unknown : '',
  ].filter(Boolean).join(' · ') || 'Нет данных'
  return <section className="settings-section" id="set-diagnostics" data-search="диагностика отчёт состояние системы сбои и восстановление" aria-labelledby="diagnostics-title">
    <div className="diag-header">
      <h2 id="diagnostics-title">Состояние системы</h2>
      {report && <Button size="sm" icon={<Copy />} onClick={() => void copy()}>Копировать отчёт</Button>}
      <Button size="sm" icon={<RefreshCw />} busy={status === 'loading'} onClick={() => { setCopyStatus(''); setStatus('loading'); refresh(v => v + 1) }}>
        {status === 'error' ? 'Повторить' : 'Обновить'}
      </Button>
    </div>
    {status === 'error' && <p className="field-error" role="alert">Диагностика недоступна.</p>}
    {copyStatus && <p className="set-note" role="status">{copyStatus}</p>}
    {report && <>
      <div className="diag-panel">
        <div className="diag-title"><Activity aria-hidden />Harness {report.version}{report.extensions.demo && ' · Демо'}</div>
        <dl className="diag-table">
          <dt>Агент GigaCode</dt><dd>{report.gigacode.version || 'Версия не определена'}{report.gigacode.transport !== 'unknown' && ' · ' + transportLabel[report.gigacode.transport]}</dd>
          <dt>Авторизация</dt><dd>{authLabel[report.gigacode.auth]}</dd>
          <dt>Интеграции</dt><dd>{serviceLabel(report.mcp.integrations)}</dd>
          <dt>MCP агента</dt><dd>{serviceLabel(report.mcp.agentObserved)}</dd>
        </dl>
      </div>
      <div className="diag-panel">
        <div className="diag-title">Сейчас в работе</div>
        <dl className="diag-table">
          <dt>Процессы</dt><dd>{report.processes}</dd>
          <dt>Сообщения в очереди</dt><dd>{report.queue.messages}</dd>
          <dt>Ждут запуска</dt><dd>{report.queue.waitingForSlot}</dd>
          <dt>Ждут ответа</dt><dd>{report.queue.waitingForAnswer}</dd>
        </dl>
        <Disclosure summary={<>{!!(failures || report.errors.interrupted || report.errors.unknownExternalResults) && <TriangleAlert aria-hidden />}Сбои и восстановление</>}>
          <dl className="diag-table">
            <dt>Ошибки запуска</dt><dd>Ожидание {report.errors.startup.timeout} · Вход {report.errors.startup.authorization} · Процесс {report.errors.startup.process}</dd>
            <dt>Прерванные чаты</dt><dd>{report.errors.interrupted}</dd>
            <dt>Нужно восстановить</dt><dd>{report.errors.recoveryRequired}</dd>
            <dt>Прерванные проверки</dt><dd>{report.errors.interruptedChecks}</dd>
            <dt>Результат не подтверждён</dt><dd>{report.errors.unknownExternalResults ?? 'Нет данных'}</dd>
          </dl>
        </Disclosure>
      </div>
      <Disclosure summary="Файлы настроек и обнаруженные инструменты">
        <dl className="diag-table">
          <dt>Основной файл</dt><dd>{configLabels[report.sources.configuration]}</dd>
          <dt>Дополнения</dt><dd>{[report.sources.localOverrides && 'Локальные',report.sources.agentSettings && 'Агент',report.sources.projectPreferences && 'Проект'].filter(Boolean).join(' · ') || 'Нет'}</dd>
          <dt>Ключи доступа</dt><dd>{credentialLabels[report.sources.credentials]}</dd>
          <dt>Профили агентов</dt><dd>{report.extensions.observedProfiles} · Тестовые {report.extensions.mockProfiles}</dd>
          <dt>Команды</dt><dd>{report.extensions.observedCommands}</dd>
          <dt>Серверы MCP агента</dt><dd>{report.mcp.agentOnly}</dd>
        </dl>
      </Disclosure>
    </>}
  </section>
}
