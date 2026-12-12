import { useRef, useState } from 'react'
import { Minimize2, Terminal, X } from 'lucide-react'
import { useStore } from '../../store'
import { catalogModel } from '../../lib/models'
import { modelLoad } from '../../lib/modelLoad'
import { useNow } from '../../lib/useNow'
import { deliver } from '../../lib/outbox'
import { tokens } from '../../lib/format'
import { normModels, useSettings } from '../../lib/agents'
import type { Session } from '../../types'
import { Button, Popover } from '../ui'
import { ContextAnalysis } from './ContextAnalysis'
import '../model-context.css'

const R = 7
const C = 2 * Math.PI * R
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const windowSources = {
  'context-command': 'Команда CLI', catalogue: 'Каталог CLI',
  'catalogue-label': 'Имя в каталоге CLI', configured: 'Настройки модели', 'global-fallback': 'Общие настройки',
}

export function ContextRing({ session, running }: { session: Session; running: boolean }) {
  const agent = useStore((s) => s.agents.find((a) => a.id === session.agent))
  const [open, setOpen] = useState(false)
  const agentBusy = useStore(s => open && s.sessions.some(other => other.agent === session.agent &&
    (other.status === 'running' || other.turnClosing || other.stopping)))
  const waiting = !!(running || agentBusy || session.queued || session.executionQueued || session.waitingFor || session.compression?.state === 'running')
  const blocked = !!(session.archived || session.interrupted || session.acpRecovery || session.virtual || session.startBlocked ||
    session.compression?.state === 'stopped' || session.compression?.state === 'failed')
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const grades = useSettings()?.agents?.[session.agent]?.modelGrades ?? {}
  const compress = agent?.compressCommand
  const detail = agent?.contextCommand ? agent.contextCommand + ' detail' : null
  const cannotSend = blocked || running || !!session.queued || !!session.executionQueued || !!session.waitingFor || !!session.stopping || !!session.turnClosing
  const inChat = async (command: string) => {
    if (busy || cannotSend) return
    setBusy(true)
    setOpen(false)
    try { await deliver(session.id, command, 'queue') } finally { setBusy(false) }
  }
  // Prefer the model reported by the CLI over the requested model.
  const modelId = session.cliModel || session.model || agent?.defaultModel || (grades.default && agent?.models?.some((m) => (typeof m === 'string' ? m : m.id) === grades.default) ? grades.default : null)
  const model = catalogModel(modelId, normModels(agent?.models))
  const now = useNow()
  const ctx = session.contextMatchesWindow === false || (session.context?.model && modelId && session.context.model !== modelId)
    ? null : session.context
  const used = ctx?.tokens
  const sessionWindow = session.contextWindow?.model === (model?.id ?? modelId) ? session.contextWindow : null
  const window = model?.available !== false ? sessionWindow ?? model?.contextWindow : null
  const shownWindow = window ? window.displays?.nominal ?? number.format(window.limit) : null
  const gauge = session.contextGauge
  const gaugeUsed = gauge ? gauge.used : used
  const nominal = gauge?.percent == null && window && !window.stale && window.limit > 0 && gaugeUsed != null && gaugeUsed >= 0
    ? 100 * gaugeUsed / window.limit : null
  const percent = gauge?.percent ?? nominal
  const limitLabel = nominal != null ? shownWindow : gauge?.limitDisplay ?? (gauge?.limit ? number.format(gauge.limit) : null)
  const share = percent == null ? null : Math.max(0, Math.min(1, percent / 100))
  const pct = percent == null ? null : Math.round(percent * 10) / 10
  const estimated = gauge?.estimated || (pct != null && (nominal != null ? window?.precision === 'approximate'
    : sessionWindow?.policyPrecision === 'approximate' || sessionWindow?.policyScope === 'estimate'))
  const pctLabel = pct == null ? null : `${estimated ? '≈' : ''}${number.format(pct)}%`
  const basis = nominal != null ? 'Полное окно' : gauge?.basis === 'auto' ? 'Порог автосжатия' : 'Эффективное окно'
  const remaining = gauge?.basis === 'auto' && gauge.limit && gaugeUsed != null && gaugeUsed > gauge.limit
    ? 'Порог автосжатия превышен на ' + number.format(gaugeUsed - gauge.limit)
    : gauge?.remaining == null ? null : (gauge.basis === 'auto' ? 'До автосжатия' : 'Свободно') + ' · ' + number.format(gauge.remaining)
  const level = nominal != null ? 'nominal' : ({ hard: 'critical', auto: 'high', warn: 'mid', safe: 'low', unknown: 'unknown' } as const)[gauge?.level ?? 'unknown']
  const usage = gaugeUsed == null ? 'Нет данных о расходе' : `${number.format(gaugeUsed)}${limitLabel ? ' из ' + limitLabel : ''} токенов`
  const hint = ['Контекст', estimated && 'оценка', pctLabel, usage, pctLabel && basis, remaining,
    window?.stale && 'Размер окна устарел'].filter(Boolean).join(' · ')
  const turn = { input: ctx?.lastTurn?.input ?? ctx?.input, output: ctx?.lastTurn?.output ?? ctx?.output, cached: ctx?.lastTurn?.cacheRead ?? ctx?.cached }
  const summary = <>
    <div className="ctx-head">
      <strong>Контекст{estimated ? ' · оценка' : ''}</strong>
      {pctLabel && <span className="num">{pctLabel}</span>}
      {open && <button className="icon-btn icon-btn-sm" type="button" aria-label="Закрыть сведения о контексте"
        onClick={() => { setOpen(false); btn.current?.focus({ preventScroll: true }) }}><X aria-hidden /></button>}
    </div>
    {pct != null && <div className="ctx-bar" data-level={level} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100,pct)} aria-label={basis} aria-valuetext={hint}>
      <span style={{ width: `${Math.min(100,pct)}%` }} />
    </div>}
    <div className="ctx-usage"><span className="num">{usage}</span>{limitLabel && <small className="muted">{basis}{pct == null && ' · ' + limitLabel}</small>}</div>
    {remaining && <small className="muted num">{remaining} токенов</small>}
    {window?.stale && <small className="ctx-stale">Размер номинального окна устарел</small>}
    {session.context && !ctx && <small className="muted">Расход другой модели или профиля не учитывается.</small>}
  </>
  return (
    <>
      <div className="ctx-anchor" onMouseEnter={() => setPreview(!open)} onMouseLeave={() => setPreview(false)}
        onFocus={() => setPreview(!open)} onBlur={() => setPreview(false)} onKeyDown={e => { if (e.key === 'Escape') setPreview(false) }}>
      <button ref={btn} type="button" className="ctx-ring" data-level={level} aria-label={hint} aria-expanded={open} aria-haspopup="dialog"
        onClick={() => { setPreview(false); setOpen(!open) }}>
        <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden>
          <circle cx="9" cy="9" r={R} className="ctx-track" />
          {share != null && share > 0 && <circle cx="9" cy="9" r={R} className="ctx-fill" strokeDasharray={C} strokeDashoffset={C * (1 - share)} transform="rotate(-90 9 9)" />}
        </svg>
        {pctLabel && <span className="num">{pctLabel}</span>}
      </button>
      {preview && !open && <div className="ctx-preview" aria-hidden="true">{summary}
        {pct == null && <small>{window ? `Окно ${shownWindow}` : 'Размер окна неизвестен'}</small>}
      </div>}
      </div>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} placement="top-end" label="Контекст" className="ctx-pop">
        {summary}
        <small className="muted">Сколько информации агент учитывает сейчас</small>
        <details className="ctx-info">
          <summary>Модель и полное окно</summary>
        <dl className="ctx-rows">
          <dt>Полное окно</dt><dd className="num">{window ? `${window.precision === 'approximate' ? '≈' : ''}${shownWindow} · ${windowSources[window.source]}`
            : 'CLI пока не сообщил размер'}</dd>
          <dt>{session.cliModel ? 'Модель CLI' : session.model ? 'Выбрана' : 'По умолчанию'}</dt>
          <dd>{model?.label && model.label !== modelId ? `${model.label} (${modelId})` : modelId ?? 'Не определена'}</dd>
            {(turn.input != null || turn.output != null) && (
              <><dt>Последний ход</dt><dd className="num">
                {[turn.input != null && `вход ${tokens(turn.input)}`, turn.output != null && `выход ${tokens(turn.output)}`, turn.cached && `из кэша ${tokens(turn.cached)}`].filter(Boolean).join(' · ')}
              </dd></>
            )}
            {session.cliModel && session.model && session.model !== session.cliModel && <><dt>Запрошена</dt><dd>{session.model}</dd></>}
          </dl>
          {open && modelId && <small className="muted">{modelLoad(model, Math.max(now, Date.now())).text}</small>}
        </details>
        {open && agent?.contextCommand && !session.virtual && <ContextAnalysis key={[session.id, modelId, session.turnCount, session.compression?.state].join('/')}
          sessionId={session.id} model={modelId} liveUsed={used} liveAt={ctx?.at} running={waiting} blocked={blocked}
          limit={gauge?.limit ?? window?.limit} basis={basis} />}
        {!session.virtual && (detail || compress) && <footer className="ctx-actions">
          <div>
            {detail && <Button size="sm" variant="primary" icon={<Terminal />} disabled={cannotSend || busy}
              onClick={() => void inChat(detail)}>Запросить отчёт этого чата</Button>}
            {compress && <Button size="sm" icon={<Minimize2 />} disabled={cannotSend || busy}
              onClick={() => void inChat(compress)}>Сжать контекст</Button>}
          </div>
          {cannotSend ? <small className="muted">{blocked ? 'Команды в этом состоянии чата недоступны.' : 'Команды станут доступны после ответа агента.'}</small>
            : detail && <small className="muted">Агент получит <code>{detail}</code> и покажет ответ в переписке.</small>}
        </footer>}
      </Popover>
    </>
  )
}
