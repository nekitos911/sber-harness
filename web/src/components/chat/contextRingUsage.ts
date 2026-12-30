import type { ContextGauge, ContextWindow, Message, ModelEntry, Session } from '../../types.ts'
import { displayWindow, expiredContextReport } from '../../lib/chatContextEstimate.ts'
import { catalogModel, pickerSelection } from '../../lib/models.ts'
import { compactionModelNote, quietCompactionTurns } from './contextCompaction.ts'

// A PATCH changes the next model. The CLI and the server gauge can still describe the previous turn.
export function ringModel(session: Session, catalog: ModelEntry[], selected: string | null, fallback: string | null,
  { saving, fallbackTokens, now = Date.now() }: { saving?: boolean; fallbackTokens?: number | null; now?: number } = {}) {
  const choice = pickerSelection(catalog, session.cliModel, selected, fallback, {
    running: session.status === 'running', confirmed: session.cliModelTurn === session.turnCount,
    requested: session.modelSelection?.requested, saving,
  })
  const modelId = choice.id ?? session.contextWindow?.model ?? null
  const model = choice.entry ?? catalogModel(modelId, catalog)
  const sameModel = (id?: string | null) => !id ||
    (catalogModel(id, catalog)?.id ?? id).toLowerCase() === (model?.id ?? modelId)?.toLowerCase()
  const matches = sameModel(session.cliModel) && sameModel(session.contextWindow?.model)
  const sessionWindow = matches ? session.contextWindow ?? null : null
  const window = model?.available === false ? null : displayWindow(sessionWindow, model?.contextWindow, fallbackTokens)
  // A native /context report can have a gauge and no step at all (contextMatchesWindow then means false).
  const compatible = matches && (!session.context || session.contextMatchesWindow !== false && sameModel(session.context.model))
  const ctx = compatible ? session.context : null
  const expired = sessionWindow?.policyScope === 'estimate' && sessionWindow.policyAt != null &&
    expiredContextReport(sessionWindow.policyAt, now)
  const gauge = compatible && !expired && model?.available !== false ? session.contextGauge ?? null : null
  return { modelId, model, sameModel, matches, window, ctx, gauge }
}

const levels = { hard: 'critical', auto: 'high', warn: 'mid', safe: 'low', unknown: 'unknown' } as const
const percent = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })
const smallPercent = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 })

export function usagePercent(value: number) {
  if (value > 0 && value < 0.01) return '<0,01%'
  if (value >= 99.95 && value < 100) return '>99,9%'
  if (value > 100 && value < 100.05) return '>100%'
  return (value < 1 ? smallPercent : percent).format(value) + '%'
}

// Compute both values from the counts. The wire percent is rounded and a helper measures startup in a separate process.
export function contextReading(window: ContextWindow | null, gauge: ContextGauge | null, used: number | null,
  compressed = false, legacyLimit?: number | null) {
  const active = !window?.policyStale && gauge?.basis && gauge.limit && gauge.limit > 0 && Number.isSafeInteger(gauge.limit)
    ? gauge : null
  const basis = active?.basis ?? 'nominal'
  const limit = active?.limit ?? window?.limit ?? legacyLimit
  const estimated = compressed || !!gauge?.estimated || (active
    ? window?.policyPrecision === 'approximate' || window?.policyScope === 'estimate'
    : window?.precision === 'approximate' || window?.source === 'acp')
  if (window?.stale || gauge?.estimated || !limit || limit < 0 || !Number.isSafeInteger(limit) ||
      used == null || used < 0 || !Number.isSafeInteger(used)) {
    return { percent: null, remaining: null, level: 'unknown', basis, limit, estimated }
  }
  return { percent: 100 * used / limit, remaining: limit - used, level: active && active.level !== 'unknown' ? levels[active.level] : 'nominal',
    basis, limit, estimated }
}

/** Only the complete last turn can stand in for missing usage. This is display data, never a new context gauge. */
export function lastCompression(session: Session, messages: Message[], partial: boolean, command = '/compress') {
  const { compression, turnCount } = session
  if ((session.status !== 'idle' && session.status !== 'done') || session.turnClosing || session.virtual ||
      (compression && compression.state !== 'completed')) return null
  const turn = messages.at(-1)?.turn
  if (!turn || (turnCount && turnCount !== turn) || (compression && compression.turn !== turn) ||
      (partial && messages[0]?.turn === turn)) return null
  const current = messages.filter(m => m.turn === turn)
  const entry = quietCompactionTurns(current, command).get(turn)
  if (!entry || entry.request.sessionId !== session.id || typeof entry.result !== 'object' ||
      (entry.request.deliveryState && entry.request.deliveryState !== 'completed')) return null
  // The transcript can arrive before the first session summary. Require a completed receipt in that case.
  if (!turnCount && !compression && entry.request.deliveryState !== 'completed') return null
  const note = current.find(compactionModelNote)
  const model = note?.text.slice('Модель: '.length).split(' · ')[0] ?? null
  return { ...entry.result, turn, requestId: entry.request.id, model }
}
