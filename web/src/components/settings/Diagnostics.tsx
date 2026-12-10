import { useEffect, useState } from 'react'
import { api } from '../../api'
import { Button } from '../ui'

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
    let active = true
    void api<Report>('GET', '/diagnostics').then((value) => {
      if (active) { setReport(value); setStatus('ready') }
    }, () => {
      if (active) setStatus('error')
    })
    return () => { active = false }
  }, [version])

  const copy = async () => {
    if (!report) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2))
      setCopyStatus('Отчёт скопирован')
    } catch { setCopyStatus('Не удалось скопировать отчёт') }
  }
  return <section className="settings-section" id="set-diagnostics" aria-labelledby="diagnostics-title">
    <h2 id="diagnostics-title">Диагностика</h2>
    {status === 'loading' && <p className="set-note" role="status">Загружаем состояние…</p>}
    {status === 'error' && <p className="field-error" role="alert">Диагностика недоступна.</p>}
    {report && <dl className="status-grid">
      <dt>Harness</dt><dd>{report.version ?? 'Не определена'}</dd>
      <dt>GigaCode</dt><dd>{report.gigacode.version ?? 'Версия не определена'} · {transportLabel[report.gigacode.transport]}</dd>
      <dt>Авторизация</dt><dd>{authLabel[report.gigacode.auth]}</dd>
      <dt>MCP</dt><dd>Интеграции доступны: {report.mcp.integrations.ready}. Недоступны: {report.mcp.integrations.unavailable}. Серверы агентов в конфигурации: {report.mcp.agentOnly}. Последнее наблюдение агента: подключены {report.mcp.agentObserved.ready}, недоступны {report.mcp.agentObserved.unavailable}.</dd>
      <dt>Расширения</dt><dd>Обнаружено профилей: {report.extensions.observedProfiles}. Команд: {report.extensions.observedCommands}. Тестовых профилей: {report.extensions.mockProfiles}.{report.extensions.demo && ' Деморежим.'}</dd>
      <dt>Источники настроек</dt><dd>{configLabels[report.sources.configuration]}. Ключи: {credentialLabels[report.sources.credentials]}.
        {report.sources.localOverrides && ' Есть локальные настройки.'}{report.sources.agentSettings && ' Используются настройки агента.'}
        {report.sources.projectPreferences && ' Есть настройки проектов.'}</dd>
      <dt>Процессы и очередь</dt><dd>Процессов: {report.processes}. Сообщений: {report.queue.messages}. Ждут запуска: {report.queue.waitingForSlot}. Ждут ответа: {report.queue.waitingForAnswer}.</dd>
      <dt>Ошибки запуска</dt><dd>Таймаут: {report.errors.startup.timeout}. Вход: {report.errors.startup.authorization}. Процесс: {report.errors.startup.process}.</dd>
      <dt>Восстановление</dt><dd>Прерванных чатов: {report.errors.interrupted}. Требуют восстановления: {report.errors.recoveryRequired}. Прерванных проверок: {report.errors.interruptedChecks}. Неизвестный исход внешних действий: {report.errors.unknownExternalResults ?? 'нет данных'}.</dd>
    </dl>}
    <div className="connection-buttons">
      {report && <Button size="sm" onClick={() => void copy()}>Копировать отчёт</Button>}
      <Button size="sm" disabled={status === 'loading'} onClick={() => { setCopyStatus(''); setStatus('loading'); refresh((value) => value + 1) }}>
        {status === 'error' ? 'Повторить' : 'Обновить'}
      </Button>
    </div>
    <p className="set-note" role="status">{copyStatus}</p>
  </section>
}
