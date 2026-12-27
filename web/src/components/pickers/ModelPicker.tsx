import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, LoaderCircle, RefreshCw } from 'lucide-react'
import { openScreen, useFeature, useStore } from '../../store'
import { ago } from '../../lib/format'
import { GRADES, gradeLabel, modelLabel, modelRefreshKey, refreshModels, useAgentMeta, useSettings } from '../../lib/agents'
import { useActionJob } from '../../lib/jobs'
import { catalogModel, compactModelName, modelChoices, modelWindowLabel, pickerModels, pickerSelection, type ChatModelTurn } from '../../lib/models'
import { useElapsed } from '../../lib/live'
import { ComboList, Popover, type ComboItem, type Placement } from '../ui'
import { ModelLoadDot, useModelLoadTime } from './ModelLoadDot'
import { modelLoad, modelLoadNotice } from '../../lib/modelLoad'
import type { ModelEntry } from '../../types'
import '../model-context.css'

interface Props {
  agentId: string
  /** null uses the chat default or clears a grade assignment. */
  value: string | null
  onChange: (id: string | null) => void
  /** The model the session really runs when `value` is null (what the CLI reported); null = unknown. */
  current?: string | null
  turn?: ChatModelTurn
  /** 'inline' = quiet label in the composer bar, 'field' = select-like trigger (settings). */
  variant?: 'inline' | 'field'
  label: string
  placement?: Placement
  grade?: boolean
  /** Text for the empty/default state of the trigger. */
  emptyText?: string
  /** Opens when a 'harness:pick-model' event carries this key (the chat's session id). */
  openKey?: string
  disabled?: boolean
}

/** Keep the accepted selection visible even if a refresh removed it from the menu. */
export function ModelPicker({ agentId, value, current: live, turn, onChange, variant = 'inline', label, placement = 'top-end', grade = false, emptyText = 'Модель не определена', disabled, openKey }: Props) {
  const [open, setOpen] = useState(false)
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
  const catalog = useMemo(() => pickerModels(agent?.models, conf?.models), [conf?.models, agent?.models])
  const choices = useMemo(() => modelChoices(catalog, meta?.seen?.models), [catalog, meta?.seen?.models])
  const grades = conf?.modelGrades ?? {}
  // a grade («default») is the harness's own name, not a model id: it names the default only if it is a real model
  const fallback = catalogModel(conf?.model || grades.default, choices.models)?.id
  const selected = catalogModel(value, choices.models)
  // what the chat really runs: the CLI reported it. Guessing from the settings would name a model the chat may not run.
  const providerDefault = agent?.defaultModel?.trim()
  const nextDefault = turn && conf?.model && fallback ? fallback
    : providerDefault && !choices.unavailable(providerDefault) ? providerDefault : fallback

  const actual = variant !== 'field' ? live?.trim() : null
  const { id, entry: shownEntry, hint, next } = pickerSelection(catalog, actual, value, grade ? null : nextDefault, turn)
  const missingChoice = choices.unavailable(value)
  const missingLive = turn?.running && turn.confirmed && choices.unavailable(actual)
  const warning = [
    missingLive && `Сейчас работает ${actual}. Этой модели нет в каталоге.`,
    missingChoice && (!missingLive || value !== actual) && `Выбранной модели ${value} нет в каталоге.`,
    missingChoice && 'Выберите другую модель.',
  ].filter(Boolean).join(' ')

  const observedAt = useModelLoadTime(shownEntry, open ? choices.models : [])

  const pick = (id: string | null) => {
    setOpen(false)
    btn.current?.focus({ preventScroll: true })
    if (id !== value) onChange(id)
  }

  const items = useMemo<ComboItem[]>(() => {
    if (!open) return []
    const gradeOf = (id: string) => GRADES.filter((g) => catalogModel(grades[g], catalog)?.id === id)
    const row = (title: string, sub: string, selected: boolean, mono = false, entry?: typeof catalog[number]) => (
      <>
        {entry && <ModelLoadDot entry={entry} now={observedAt} />}
        <span className="option-main">
          <span className="option-label model-name" data-mono={mono || undefined}>{title}</span>
          {sub && <span className="option-hint">{sub}</span>}
        </span>
        {entry && <ModelWindow entry={entry} />}
        {selected && <><span className="sr-only">Выбрано</span><Check className="option-check" aria-hidden /></>}
      </>
    )
    const reset = grade ? 'Не назначать' : 'По умолчанию агента'
    const out: ComboItem[] = [{
      key: '__default', text: reset,
      node: row(reset, grade ? '' : nextDefault ? modelLabel(nextDefault, catalog) : 'Выбирает CLI', value === null),
      onSelect: () => pick(null),
    }]
    for (const m of choices.models) {
      const g = gradeOf(m.id)
      const sub = [
        m.label && m.label !== m.id && m.id,
        m.available == null && 'доступность не проверена',
        g.map(key => gradeLabel[key]).join(', '), m.description,
      ].filter(Boolean).join(' · ')
      out.push({ key: m.id, text: `${m.label ?? ''} ${m.id}`, group: 'Модели',
        node: <span className="model-row">
          {row(m.label ?? m.id, sub, selected?.id === m.id, false, m)}
        </span>, onSelect: () => pick(m.id) })
    }
    const remembered = catalogModel(value, choices.history)
    for (const { id } of choices.history) {
      out.push({ key: `seen:${id}`, text: id, group: 'Встречались в сессиях', node: row(id, '', remembered?.id === id, true), onSelect: () => pick(id) })
    }
    if (value && !selected && !remembered && choices.canEnter(value)) {
      out.push({ key: `cur:${value}`, text: value, group: 'Сейчас', node: row(value, 'указана вручную', true, true), onSelect: () => pick(value) })
    }
    return out
  }, [catalog, conf, choices, value, selected, grade, nextDefault, open, observedAt])

  const extra = (q: string, matched: ComboItem[]): ComboItem[] =>
    choices.canEnter(q) && !matched.some((m) => m.text.toLowerCase().split(' ').includes(q.toLowerCase()))
      ? [{ key: `use:${q}`, text: q, node: <span className="option-main"><span className="option-label">Использовать «<span className="mono">{q}</span>»</span></span>, onSelect: () => pick(q) }]
      : []

  const current = shownEntry?.label ?? id ?? emptyText
  const caption = variant !== 'field' && !shownEntry?.label && id ? compactModelName(current, catalog) : current
  const revision = turn && id?.match(/[-_](\d{4,8})(?:-\d+[km])?$/i)?.[1]
  const visibleName = revision && !caption.includes(revision) ? `${caption} ${revision}` : caption
  const isDefault = !value
  const load = modelLoad(shownEntry, observedAt)
  const hasLoad = load.stale || load.level !== 'unknown'
  const details = [turn?.saving && 'Сохраняем выбор', warning, hint || (id && id !== visibleName && id),
    shownEntry && modelWindowLabel(shownEntry).details, shownEntry && load.text].filter(Boolean).join(' · ')

  return (
    <>
      <button
        ref={btn}
        type="button"
        className={variant === 'field' ? 'select-trigger model-trigger' : 'model-chip'}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${next ? 'Модель следующего хода' : label}: ${visibleName}`}
        aria-busy={turn?.saving || undefined}
        aria-description={details}
        data-tip={open || variant === 'field' ? undefined : [`${label}: ${visibleName}`, isDefault && id && !hint && 'по умолчанию', details].filter(Boolean).join(' · ')}
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {turn?.saving ? <LoaderCircle className="spinner" aria-hidden /> : hasLoad && <ModelLoadDot entry={shownEntry} now={observedAt} />}
        <span className="select-value" data-default={isDefault || undefined}>
          {next && 'Далее '}{choices.unavailable(id) && 'Вне каталога · '}{visibleName}
        </span>
        <ChevronDown className="select-chev" aria-hidden />
      </button>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} placement={placement} className="picker model-picker" role="presentation">
        <ComboList
          items={items}
          extra={extra}
          placeholder="Найти модель…"
          label="Модели"
          empty="Совпадений нет. Измените запрос или обновите список."
          notice={<>
            {warning && <div className="model-unlisted" role="status">{warning}</div>}
            {!!choices.models.length && <ModelKey models={choices.models} now={observedAt} />}
          </>}
          footer={<CatalogRefresh agentId={agentId} />}
        />
      </Popover>
    </>
  )
}

const loadLabels = [
  ['low', 'Низкая'], ['elevated', 'Повышенная'], ['high', 'Высокая'], ['unknown', 'Нет данных'], ['stale', 'Устарело'],
] as const
function ModelKey({ models, now }: { models: ModelEntry[]; now: number }) {
  const levels = new Set(models.map(m => {
    const reading = modelLoad(m, now)
    return reading.stale ? 'stale' : reading.level
  }))
  return <div className="model-load-heading">
    <span>{modelLoadNotice(models, now)}</span>
    <span>Окно в токенах</span>
    {(levels.size > 1 || !levels.has('unknown') && !levels.has('stale')) && <div className="model-load-key">
      {loadLabels.map(([level, label]) => levels.has(level) && <span key={level}>
        <span className="model-load-hit" aria-hidden><i data-load={level === 'stale' ? 'unknown' : level} data-stale={level === 'stale' || undefined} /></span>
        {label}
      </span>)}
    </div>}
  </div>
}

function ModelWindow({ entry }: { entry: ModelEntry }) {
  const { label, details } = modelWindowLabel(entry)
  return <span className="model-window num" data-tip={details}>
    <span aria-hidden>{label}{entry.contextWindow?.stale && ' (ранее)'}</span>
    <span className="sr-only">{details}</span>
  </span>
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
