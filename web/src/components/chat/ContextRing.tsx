import { useRef, useState } from 'react'
import { useStore } from '../../store'
import { catalogModel } from '../../lib/models'
import { deliver } from '../../lib/outbox'
import { tokens } from '../../lib/format'
import { normModels, useSettings } from '../../lib/agents'
import type { Session } from '../../types'
import { Button, Popover } from '../ui'
import { ContextAnalysis } from './ContextAnalysis'

const R = 7
const C = 2 * Math.PI * R
const whole = new Intl.NumberFormat('ru-RU')
const windowSources = {
  'context-command': 'Команда CLI', catalogue: 'Каталог CLI',
  'catalogue-label': 'Имя в каталоге CLI', configured: 'Резерв модели', 'global-fallback': 'Общий резерв',
}

/**
 * How full the model's context window is: a small ring left of «Отправить» (neutral < 60 %, amber to 85 %, red above),
 * The popover also works before the CLI reports usage.
 */
export function ContextRing({ session, running }: { session: Session; running: boolean }) {
  const agent = useStore((s) => s.agents.find((a) => a.id === session.agent))
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const grades = useSettings()?.agents?.[session.agent]?.modelGrades ?? {}
  const compress = agent?.compressCommand
  const ctx = session.context
  const used = session.cliModel && ctx?.model && ctx.model !== session.cliModel ? undefined : ctx?.tokens
  // the chat's model, else what the CLI reported it runs, else the agent's default (a grade is not a model id)
  const modelId = session.cliModel || session.model || agent?.defaultModel || (grades.default && agent?.models?.some((m) => (typeof m === 'string' ? m : m.id) === grades.default) ? grades.default : null)
  const model = catalogModel(modelId, normModels(agent?.models))
  const sessionWindow = session.contextWindow?.model === (model?.id ?? modelId) ? session.contextWindow : null
  const window = model?.available !== false ? sessionWindow ?? model?.contextWindow : null
  const shownWindow = window ? window.displays?.nominal ?? (window.precision === 'approximate' ? tokens(window.limit) : whole.format(window.limit)) : null
  const gauge = session.contextGauge
  const gaugeUsed = gauge?.used ?? used
  const usedLabel = gaugeUsed == null ? '—' : tokens(gaugeUsed)
  const nominal = gauge?.percent == null && window && !window.stale && window.limit > 0 && gaugeUsed != null && gaugeUsed >= 0
    ? 100 * gaugeUsed / window.limit : null
  const percent = gauge?.percent ?? nominal
  const limitLabel = nominal != null ? shownWindow : gauge?.limitDisplay ?? (gauge?.limit ? tokens(gauge.limit) : null)
  const share = percent == null ? null : Math.max(0, Math.min(1, percent / 100))
  const pct = percent == null ? null : Math.round(percent * 10) / 10
  const basis = nominal != null ? 'Номинальное окно' : gauge?.basis === 'auto' ? 'Порог автосжатия' : 'Эффективное окно'
  const remaining = gauge?.remaining == null ? null : (gauge.basis === 'auto' ? 'До автосжатия' : 'Свободно в эффективном окне') + ' · ' + tokens(gauge.remaining)
  const level = nominal != null ? 'nominal' : ({ hard: 'critical', auto: 'high', warn: 'mid', safe: 'low', unknown: 'unknown' } as const)[gauge?.level ?? 'unknown']
  const hint = pct != null && limitLabel ? `Контекст${gauge?.estimated ? ' · оценка' : ''}: ${pct}% (${usedLabel}/${limitLabel}). ${basis}. ${remaining ?? ''}`
    : `Контекст: ${usedLabel} токенов${shownWindow ? ', номинальное окно ' + shownWindow : ''}`
  const turn = { input: ctx?.lastTurn?.input ?? ctx?.input, output: ctx?.lastTurn?.output ?? ctx?.output, cached: ctx?.lastTurn?.cacheRead ?? ctx?.cached }
  const sendCompress = async () => {
    if (!compress) return
    setBusy(true)
    setOpen(false)
    try { await deliver(session.id, compress, 'queue') } finally { setBusy(false) }
  }
  const summary = <>
    <div className="ctx-head"><strong>Контекст{gauge?.estimated ? ' · оценка' : ''}</strong><span className="num">{pct != null ? `${usedLabel}/${limitLabel} · ${pct}%` : usedLabel}</span></div>
    {pct != null && <div className="ctx-bar" data-level={level} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100,pct)} aria-label={basis} aria-valuetext={hint}>
      <span style={{ width: `${Math.min(100,pct)}%` }} />
    </div>}
    {nominal != null && <small className="muted">Доля номинального окна модели</small>}
    {remaining && <small className="muted">{remaining} токенов</small>}
  </>
  return (
    <>
      <div className="ctx-anchor" onMouseEnter={() => setPreview(true)} onMouseLeave={() => setPreview(false)}
        onFocus={() => setPreview(true)} onBlur={() => setPreview(false)} onKeyDown={e => { if (e.key === 'Escape') setPreview(false) }}>
      <button ref={btn} type="button" className="ctx-ring" data-level={level} aria-label={hint} aria-expanded={open}
        onClick={() => { setPreview(false); setOpen(!open) }}>
        <svg viewBox="0 0 18 18" width="18" height="18" aria-hidden>
          <circle cx="9" cy="9" r={R} className="ctx-track" />
          {share != null && share > 0 && <circle cx="9" cy="9" r={R} className="ctx-fill" strokeDasharray={C} strokeDashoffset={C * (1 - share)} transform="rotate(-90 9 9)" />}
        </svg>
      </button>
      {preview && !open && <div className="ctx-preview" aria-hidden="true">{summary}
        {pct == null && <small>{window ? `Окно ${shownWindow}${window.stale ? ' · устарело' : ''}` : 'Размер окна неизвестен'}</small>}
      </div>}
      </div>
      <Popover anchor={btn} open={open} onClose={() => setOpen(false)} placement="top-end" label="Контекст" className="ctx-pop">
        {summary}
        {used == null && <span className="muted">{gauge?.estimated ? 'До первого ответа API показана оценка CLI.' : 'Агент пока не сообщил расход токенов.'}</span>}
        <dl className="ctx-rows">
          {(turn.input !== undefined || turn.output !== undefined) && (
            <><dt>Последний ход</dt><dd className="num">
              {[turn.input !== undefined && `вход ${tokens(turn.input)}`, turn.output !== undefined && `выход ${tokens(turn.output)}`, turn.cached && `из кэша ${tokens(turn.cached)}`].filter(Boolean).join(' · ')}
            </dd></>
          )}
          {session.tokensIn + session.tokensOut > 0 && <><dt>Всего в сессии</dt><dd className="num">вход {tokens(session.tokensIn)}, выход {tokens(session.tokensOut)}</dd></>}
          <dt>{session.cliModel ? 'Модель' : 'Выбрана'}</dt>
          <dd>{model?.label && model.label !== modelId ? `${model.label} (${modelId})` : modelId ?? 'Не определена'}</dd>
          <dt>Окно</dt><dd>{window ? `${shownWindow} · ${windowSources[window.source]}${window.stale ? ' · устарело' : ''}`
            : 'CLI пока не сообщил размер'}</dd>
        </dl>
        {compress && (
          <Button size="sm" busy={busy} disabled={running || busy} onClick={() => void sendCompress()} tip={running ? 'Дождитесь конца хода' : `Отправить агенту ${compress}`}>Сжать контекст</Button>
        )}
        {open && agent?.contextCommand && <ContextAnalysis key={[session.id, modelId, session.turnCount, session.compression?.state].join('/')}
          sessionId={session.id} model={modelId} liveUsed={used} liveAt={ctx?.at} running={!!(running || session.stopping || session.archived || session.waitingFor || session.queued || session.interrupted || session.acpRecovery)}
          requestInChat={() => { setOpen(false); void deliver(session.id, agent.contextCommand + ' detail', 'queue') }} />}
      </Popover>
    </>
  )
}
