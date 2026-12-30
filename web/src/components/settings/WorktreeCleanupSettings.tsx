import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, ApiError, errorText } from '../../api'
import { openDialog } from '../../store'
import { loadWorktrees } from '../../ws'
import { settingsTimeoutMs } from '../../lib/settingsAutosave'
import { Button, Input, Switch } from '../ui'
import { Modal } from '../ui/Dialog'
import { Row } from './Row'
import './WorktreeCleanupSettings.css'

type Rules = { enabled: boolean; merged: boolean; unchanged: boolean; inactive: boolean; days: number; includeAgentTrees: boolean }
type Policy = Rules & {
  lastRunAt: number | null; nextRunAt: number | null; lastRemoved: number; lastSkipped: number; running: boolean
}
type CleanupRow = { workspaceId: string; project: string; path: string; branch: string | null; reasons: string[] }
type Candidate = CleanupRow & { lastActivityAt: number | null; rule?: string }
type Preview = { id: string | null; rows: Candidate[]; scanned: number; truncated: boolean }
type Outcome = 'removed' | 'hidden' | 'skipped' | 'failed'
type ResultRow = CleanupRow & { outcome: Outcome }

const endpoint = '/worktrees/cleanup'
const rulesFrom = ({ enabled, merged, unchanged, inactive, days, includeAgentTrees }: Rules): Rules =>
  ({ enabled, merged, unchanged, inactive, days, includeAgentTrees })
const scheduleTime = (at: number | null) => at == null ? '—' :
  new Intl.DateTimeFormat('ru', { dateStyle: 'short', timeStyle: 'short' }).format(at)
const rules = [
  { key: 'merged', label: 'После слияния', hint: 'Ветка уже слита в базовую ветку проекта.' },
  { key: 'unchanged', label: 'Без изменений', hint: 'Дерево осталось на исходном коммите.' },
  { key: 'inactive', label: 'Неактивные', hint: 'В дереве не было работы дольше указанного срока.' },
] as const
const outcomes: Record<Outcome, string> = { removed: 'Удалено', hidden: 'Скрыто', skipped: 'Пропущено', failed: 'Ошибка' }

export function WorktreeCleanupSettings() {
  const [policy, setPolicy] = useState<Policy | null>(null)
  const [draft, setDraft] = useState<Rules | null>(null)
  const [days, setDays] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmEnable, setConfirmEnable] = useState(false)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [results, setResults] = useState<ResultRow[] | null>(null)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void api<Policy>('GET', endpoint + '/policy', undefined, { signal: controller.signal, timeoutMs: settingsTimeoutMs }).then(value => {
      if (controller.signal.aborted) return
      setPolicy(value)
      setDraft(rulesFrom(value))
      setDays(String(value.days))
    }).catch(e => { if (!controller.signal.aborted) setError(errorText(e)) })
    return () => controller.abort()
  }, [reload])

  const enabled = policy?.enabled
  useEffect(() => {
    if (!enabled || busy) return
    const controller = new AbortController()
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void api<Policy>('GET', endpoint + '/policy', undefined, { signal: controller.signal, timeoutMs: settingsTimeoutMs }).then(value => {
        if (!controller.signal.aborted) setPolicy(value)
      }).catch(() => {}) // Keep the last known schedule until the next successful read.
    }, 60_000)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [enabled, busy])

  const age = Number(days)
  const valid = /^\d+$/.test(days) && Number.isInteger(age) && age >= 1 && age <= 3650
  const edited = draft && rulesFrom({ ...draft, days: age })
  const dirty = edited && policy && (!valid || JSON.stringify(edited) !== JSON.stringify(rulesFrom(policy)))
  const eligible = preview?.id ? preview.rows.filter(row => row.reasons.length === 0).length : 0
  const change = (patch: Partial<Rules>) => {
    setDraft(value => value && { ...value, ...patch })
    setNotice('')
  }

  const save = async () => {
    if (!edited || !valid || !dirty || busy) return
    setBusy('Сохраняем правила…')
    setError('')
    try {
      const value = await api<Policy>('PUT', endpoint + '/policy', edited, { timeoutMs: settingsTimeoutMs })
      setPolicy(value)
      setDraft(rulesFrom(value))
      setDays(String(value.days))
      setNotice('Правила сохранены.')
      setConfirmEnable(false)
    } catch (e) {
      if (e instanceof ApiError && e.responseLost) {
        setPolicy(null)
        setError('Сервер не подтвердил запись. Загрузите правила, чтобы проверить расписание.')
      } else setError(errorText(e))
      setConfirmEnable(false)
    } finally { setBusy('') }
  }

  const inspect = async () => {
    if (busy || dirty) return
    setBusy('Проверяем рабочие деревья…')
    setError('')
    setNotice('')
    setResults(null)
    try {
      setPreview(await api<Preview>('POST', endpoint + '/candidates', {}))
    } catch (e) { setError(errorText(e)) }
    finally { setBusy('') }
  }

  const apply = async () => {
    if (!preview?.id || !eligible || busy) return
    setBusy('Сверяем и удаляем деревья…')
    setError('')
    try {
      const result = await api<{ rows: ResultRow[] }>('POST', endpoint + '/apply', { id: preview.id })
      setResults(result.rows)
      for (const id of new Set(result.rows.filter(row => row.outcome === 'removed').map(row => row.workspaceId))) void loadWorktrees(id)
    } catch (e) { setError(`${errorText(e)} Выполните предварительный просмотр снова.`) }
    finally { setPreview(null); setBusy('') }
  }

  return <section className="settings-section worktree-cleanup-settings" id="set-worktree-cleanup"
    data-search="очистка рабочие пространства дерево деревья worktree удаление расписание неактивные слившиеся">
    <h2>Очистка рабочих пространств</h2>
    <div className="set-rows">
      <Row label="Ручная очистка" hint={<>Выберите рабочие деревья и проверьте, какие из них можно удалить. Скрытие оставляет папки на диске.</>}>
        <Button size="sm" disabled={!!busy} onClick={() => openDialog({ kind: 'wt-cleanup' })}>Просмотреть деревья…</Button>
      </Row>
    </div>
    <h3>Автоматическая очистка</h3>
    {!policy || !draft ? <>
      {error ? <Button size="sm" onClick={() => { setError(''); setReload(value => value + 1) }}>Повторить загрузку</Button>
        : <p className="settings-section-note" role="status">Загружаем правила…</p>}
    </> : <>
      <div className="set-rows">
        <Row label="Автоматически удалять подходящие деревья" hint={<>Первый запуск через 60 минут после подтверждения включения.</>}>
          <Switch label="Автоматическая очистка" checked={draft.enabled} disabled={!!busy} onChange={enabled => change({ enabled })} />
        </Row>
        <dl className="worktree-cleanup-schedule">
          <div><dt>Последний запуск</dt><dd>{scheduleTime(policy.lastRunAt)}</dd></div>
          <div><dt>Следующий запуск</dt><dd>{policy.running ? 'Выполняется…' : policy.enabled ? scheduleTime(policy.nextRunAt) : 'Выключено'}</dd></div>
          {policy.lastRunAt != null && <div><dt>Итог</dt><dd>Удалено {policy.lastRemoved} · пропущено {policy.lastSkipped}</dd></div>}
        </dl>
        {rules.map(({ key, label, hint }) => <Row key={key} label={label} hint={<>{hint}</>}>
          <Switch label={label} checked={draft[key]} disabled={!!busy} onChange={checked => change({ [key]: checked })} />
        </Row>)}
        <Row label="Минимальный срок, дней" hint={<>Применяется ко всем правилам. От 1 до 3650.</>}>
          <Input className="worktree-cleanup-days" type="number" min={1} max={3650} step={1} value={days}
            aria-label="Минимальный срок, дней" aria-invalid={!valid || undefined} aria-describedby={!valid ? 'worktree-cleanup-days-error' : undefined}
            disabled={!!busy} onChange={e => { setDays(e.target.value); setNotice('') }} />
          {!valid && <span id="worktree-cleanup-days-error" className="field-error" role="alert">Введите целое число от 1 до 3650.</span>}
        </Row>
        <Row label="Включать деревья исполнителей" hint={<>Для них действуют те же правила и проверки защиты.</>}>
          <Switch label="Включать деревья исполнителей" checked={draft.includeAgentTrees} disabled={!!busy}
            onChange={includeAgentTrees => change({ includeAgentTrees })} />
        </Row>
      </div>
      <p className="settings-section-note">Очистка сохраняет ветки и историю чатов. Основные папки и ветки проектов,
        активная работа и деревья с незакрытыми задачами, PR или планами защищены. Деревья с локальными изменениями,
        неслитыми или неотправленными коммитами, закреплённые и заблокированные деревья пропускаются.</p>
      <div className="worktree-cleanup-controls">
        <Button size="sm" variant="primary" disabled={!dirty || !valid || !!busy}
          onClick={() => draft.enabled && !policy.enabled ? setConfirmEnable(true) : void save()}>Сохранить правила</Button>
        <Button size="sm" disabled={!!dirty || !!busy} onClick={() => void inspect()}>Предварительный просмотр…</Button>
      </div>
      {dirty && <p className="settings-section-note">Сохраните правила перед предварительным просмотром.</p>}
    </>}
    {error && <p className="field-error" role="alert">{error}</p>}
    {!confirmEnable && !preview && (busy || notice) && <p className="settings-section-note" role="status">{busy || notice}</p>}
    {results && <div className="worktree-cleanup-results" role="region" aria-label="Результаты очистки" aria-live="polite">
      <h3>Результаты очистки</h3>
      <CleanupRows rows={results} />
    </div>}
    {confirmEnable && createPortal(<Modal title="Включить автоматическую очистку?" submitLabel="Включить и сохранить"
      busy={!!busy} progress={busy} lockWhileBusy onClose={() => setConfirmEnable(false)} onSubmit={() => void save()}>
      <p>Первый запуск состоится через 60 минут. При каждом запуске рабочие деревья проверяются перед удалением.</p>
    </Modal>, document.body)}
    {preview && createPortal(<Modal title="Предварительный просмотр очистки" wide danger
      submitLabel={`Удалить деревья (${eligible})`} disabled={!eligible} cancelLabel="Закрыть"
      busy={!!busy} progress={busy} lockWhileBusy onClose={() => setPreview(null)} onSubmit={() => void apply()}>
      <p>Проверено {preview.scanned}. Можно удалить {eligible}. Перед удалением проверки выполняются ещё раз.</p>
      {preview.truncated && <p>Показана часть проверенных деревьев.</p>}
      {preview.rows.length ? <CleanupRows rows={preview.rows} canApply={!!preview.id} /> : <p>Подходящих деревьев нет.</p>}
    </Modal>, document.body)}
  </section>
}

function CleanupRows({ rows, canApply }: { rows: (Candidate | ResultRow)[]; canApply?: boolean }) {
  return <ul className="worktree-cleanup-review">
    {rows.map(row => {
      const verdict = 'outcome' in row ? outcomes[row.outcome] : row.reasons.length ? 'Недоступно' : canApply ? 'Можно удалить' : 'Удаление недоступно'
      const rule = 'rule' in row ? rules.find(rule => rule.key === row.rule)?.label : undefined
      return <li key={JSON.stringify([row.workspaceId, row.path])}>
        <div><strong>{row.project}</strong>{row.branch && <> · <span className="mono">{row.branch}</span></>}</div>
        <div className="muted mono">{row.path}</div>
        <div>{verdict}{rule && <> · {rule}</>}</div>
        {'lastActivityAt' in row && row.lastActivityAt != null &&
          <div className="muted">Последняя активность · {scheduleTime(row.lastActivityAt)}</div>}
        {row.reasons.length > 0 && <ul>{row.reasons.map((reason, i) => <li key={i}>{reason}</li>)}</ul>}
      </li>
    })}
  </ul>
}
