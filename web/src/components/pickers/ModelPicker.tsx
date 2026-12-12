import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, LoaderCircle, RefreshCw } from 'lucide-react'
import { openScreen, useFeature, useStore } from '../../store'
import { ago } from '../../lib/format'
import { GRADES, modelLabel, modelRefreshKey, refreshModels, useAgentMeta, useSettings } from '../../lib/agents'
import { useActionJob } from '../../lib/jobs'
import { catalogModel, compactModelName, pickerModels, pickerSelection } from '../../lib/models'
import { useElapsed } from '../../lib/live'
import { ComboList, Popover, type ComboItem, type Placement } from '../ui'
import { ModelLoadDot } from './ModelLoadDot'
import { modelLoad } from '../../lib/modelLoad'
import { useNow } from '../../lib/useNow'
import '../model-context.css'

interface Props {
  agentId: string
  /** Selected model id; null = the agent's default. */
  value: string | null
  onChange: (id: string | null) => void
  /** The model the session really runs when `value` is null (what the CLI reported); null = unknown. */
  current?: string | null
  /** 'inline' = quiet label in the composer bar, 'field' = select-like trigger (settings). */
  variant?: 'inline' | 'field'
  label: string
  placement?: Placement
  /** Offer «По умолчанию агента» (null). */
  allowDefault?: boolean
  /** Text for the empty/default state of the trigger. */
  emptyText?: string
  /** Opens when a 'harness:pick-model' event carries this key (the chat's session id). */
  openKey?: string
  disabled?: boolean
}

/**
 * Orca-style model picker: search, every model of the agent's catalogue (label, context, grade, availability),
 * models seen in past sessions, «Использовать "…"» when nothing matches, and the catalogue refresh. The approval mode
 * has its own chip in the composer.
 */
export function ModelPicker({ agentId, value, current: live, onChange, variant = 'inline', label, placement = 'top-end', allowDefault = true, emptyText = 'Модель не определена', disabled, openKey }: Props) {
  const [open, setOpen] = useState(false)
  const now = useNow()
  useEffect(() => {
    if (!openKey) return
    const on = (e: Event) => { if ((e as CustomEvent<string>).detail === openKey) setOpen(true) }
    window.addEventListener('harness:pick-model', on)
    return () => window.removeEventListener('harness:pick-model', on)
  }, [openKey])
  const btn = useRef<HTMLButtonElement>(null)
  const agent = useStore((s) => s.agents.find((a) => a.id === agentId))
  const settings = useSettings()
  const meta = useAgentMeta(open ? agentId : null)
  const conf = settings?.agents[agentId]
  // The live catalogue (/api/state) is the list; settings only add labels. A short settings list must not hide models.
  const catalog = useMemo(() => pickerModels(agent?.models, conf?.models), [conf?.models, agent?.models])
  const grades = conf?.modelGrades ?? {}
  // a grade («default») is the harness's own name, not a model id: it names the default only if it is a real model
  const configured = catalogModel(conf?.model || grades.default, catalog)
  const fallback = configured && configured.available !== false ? configured.id : null
  const selected = catalogModel(value, catalog)
  // what the chat really runs: the CLI reported it. Guessing from the settings would name a model the chat may not run.
  const providerDefault = agent?.defaultModel?.trim()
  const nextDefault = providerDefault && catalogModel(providerDefault, catalog)?.available !== false ? providerDefault : fallback

  const pick = (id: string | null) => {
    setOpen(false)
    btn.current?.focus({ preventScroll: true })
    if (id !== value) onChange(id)
  }

  const items = useMemo<ComboItem[]>(() => {
    if (!open) return []
    const observedAt = Math.max(now, Date.now())
    const gradeOf = (id: string) => GRADES.filter((g) => catalogModel(grades[g], catalog)?.id === id)
    const row = (title: string, sub: string, selected: boolean, mono = false) => (
      <>
        <span className="option-main">
          <span className="option-label model-name" data-mono={mono || undefined}>{title}</span>
          {sub && <span className="option-hint">{sub}</span>}
        </span>
        {selected && <><span className="sr-only">Выбрано</span><Check className="option-check" aria-hidden /></>}
      </>
    )
    const out: ComboItem[] = []
    if (allowDefault) {
      out.push({
        key: '__default', text: 'по умолчанию агента', group: undefined,
        node: row('По умолчанию агента', nextDefault ? modelLabel(nextDefault, catalog) : 'Выбирает CLI', value === null),
        onSelect: () => pick(null),
      })
    }
    // Keep retired entries visible so an existing explicit choice can be identified and replaced.
    for (const m of catalog) {
      const g = gradeOf(m.id)
      const off = m.available === false
      const window = m.contextWindow
      const size = window ? window.displays?.nominal ?? window.limit.toLocaleString('ru-RU') : m.context
      const sub = [
        m.label && m.label !== m.id && m.id,
        off ? 'нет в последнем списке CLI' : m.available == null && 'доступность не проверена',
        size && `окно ${window?.precision === 'approximate' ? '≈' : ''}${size}${window?.stale ? ' (устарело)' : ''}`,
        g.length && `уровень: ${g.join(', ')}`, m.description,
      ].filter(Boolean).join(' · ')
      const load = modelLoad(m, observedAt)
      const expired = m.load?.expiresAt != null && m.load.expiresAt <= observedAt
      out.push({ key: m.id, text: `${m.label ?? ''} ${m.id}`, group: off ? 'Нет в последнем каталоге' : 'Модели', disabled: off,
        node: <span className="model-row" data-off={off || undefined}>
          <span className="model-load-status">
            <ModelLoadDot entry={m} showLabel />
            {load.level === 'unknown' && (expired ? 'Устарело' : 'Нет данных')}
          </span>
          {row(m.label ?? m.id, sub, selected?.id === m.id)}
        </span>, onSelect: () => pick(m.id) })
    }
    for (const id of meta?.seen?.models ?? []) {
      if (catalogModel(id, catalog)) continue
      out.push({ key: `seen:${id}`, text: id, group: 'Встречались в сессиях', node: row(id, '', value === id, true), onSelect: () => pick(id) })
    }
    if (value && !selected && !out.some((i) => i.key === `seen:${value}`)) {
      out.push({ key: `cur:${value}`, text: value, group: 'Сейчас', node: row(value, 'указана вручную', true, true), onSelect: () => pick(value) })
    }
    return out
  }, [catalog, conf, meta, value, selected, allowDefault, nextDefault, now, open])

  const extra = (q: string, matched: ComboItem[]): ComboItem[] =>
    q && !matched.some((m) => m.text.toLowerCase().split(' ').includes(q.toLowerCase()))
      ? [{ key: `use:${q}`, text: q, node: <span className="option-main"><span className="option-label">Использовать «<span className="mono">{q}</span>»</span></span>, onSelect: () => pick(q) }]
      : []

  // a chat on the agent's default names the model that really runs, and says it is the default
  const actual = variant !== 'field' ? live?.trim() : null
  const { id, entry: shownEntry } = pickerSelection(catalog, actual, value, allowDefault ? nextDefault : null)
  const current = shownEntry?.label ?? id ?? emptyText
  const visibleName = variant !== 'field' && !shownEntry?.label && id ? compactModelName(current, catalog) : current
  const choiceHint = actual && value && (selected?.id ?? value) !== (shownEntry?.id ?? actual) ? `Запрошена: ${value}. CLI: ${actual}.` : ''
  const isDefault = !value
  const details = [choiceHint || (id && id !== visibleName && id), id && modelLoad(shownEntry, Math.max(now, Date.now())).text].filter(Boolean).join(' · ')

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={variant === 'field' ? 'select-trigger model-trigger' : 'model-chip'}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${label}: ${visibleName}`}
        aria-description={details}
        data-tip={open || variant === 'field' ? undefined : [`${label}: ${visibleName}`, isDefault && id && (actual ? 'сообщила CLI' : 'по умолчанию'), details].filter(Boolean).join(' · ')}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {id && <ModelLoadDot entry={shownEntry} />}
        <span className="select-value" data-default={isDefault || undefined}>
          {visibleName}
        </span>
        <ChevronDown className="select-chev" aria-hidden />
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} placement={placement} className="picker model-picker" role="presentation">
        <ComboList
          items={items}
          extra={extra}
          placeholder="Найти модель…"
          label="Модели"
          empty="Нет моделей в каталоге агента"
          notice={<div className="model-load-heading">{meta?.catalog?.at && !catalog.some(m => m.available !== false && m.load?.source)
            ? 'Список моделей получен. В каталоге нет данных об их загрузке.'
            : 'Загрузка модели · серая точка означает, что свежих данных нет.'}</div>}
          footer={<CatalogRefresh agentId={agentId} />}
        />
      </Popover>
    </>
  )
}

/**
 * The catalogue refresh, with a state you can read: idle «Обновить список · обновлено 5 мин назад»; running «Спрашиваем
 * GigaCode… 12 с»; failed «Не удалось получить список: …» + «Повторить»; a CLI that cannot start points to Settings.
 */
function CatalogRefresh({ agentId }: { agentId: string }) {
  const meta = useStore((s) => s.agentMeta[agentId])
  const label = useStore((s) => s.agents.find((a) => a.id === agentId)?.label ?? agentId)
  const job = useActionJob(modelRefreshKey(agentId))
  const [err, setErr] = useState<string | null>(null)
  const on = useFeature('models-refresh')
  const running = !!job
  const [since, setSince] = useState(0)
  if (running && !since) setSince(Date.now())
  if (!running && since) setSince(0)
  const elapsed = useElapsed(since, running)
  if (!on || !meta || meta.catalog === undefined) return null // this server does not discover models
  if (!meta.resolved.ok) {
    return (
      <div className="picker-refresh" data-state="broken">
        <span>CLI не запускается — см. <button type="button" className="link" onClick={() => openScreen('settings')}>Настройки → {label}</button></span>
      </div>
    )
  }
  const refresh = () => {
    setErr(null)
    return refreshModels(agentId, setErr)
  }
  const error = err ?? meta.catalog?.error ?? null
  const at = meta.catalog?.at
  const listed = (meta.models?.length ?? 0) > 0
  if (running) {
    return (
      <div className="picker-refresh" data-state="running" role="status" aria-busy="true">
        <LoaderCircle className="spinner" aria-hidden />
        <span>Спрашиваем {label}…{elapsed > 0 && <span className="num"> {elapsed} с</span>}</span>
      </div>
    )
  }
  if (error) {
    return (
      // a list from before or from the settings is still there: not an alarm, just «not refreshed» (the reason on hover)
      <div className="picker-refresh" data-state={at || listed ? undefined : 'error'} role={at || listed ? 'status' : 'alert'}>
        {at ? <span className="muted" data-tip={error}>Список не обновился — показан прошлый</span>
          : listed ? <span className="muted" data-tip={error}>Список из настроек — {meta.catalog?.timedOut ? 'CLI не ответил' : 'CLI не отдал список'}, повторю позже</span>
            : <span className="picker-refresh-error">Не удалось получить список: {error}</span>}
        <button type="button" className="btn btn-sm" onClick={() => void refresh()}><RefreshCw />Повторить</button>
      </div>
    )
  }
  return (
    <div className="picker-refresh">
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refresh()}>
        <RefreshCw />
        Обновить список
      </button>
      <span className="muted">{meta.catalog?.running ? 'Есть запрос к CLI' : !at ? 'ещё не обновлялся' : `обновлено ${ago(at)}`}</span>
    </div>
  )
}
