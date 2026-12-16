import type { ExecutionBudget, RuntimeResources } from '../types'
import { admissionLabel } from './admission.ts'

type Tone = 'off' | 'ready' | 'warning' | 'error'
export type Health = { tone: Tone; text: string }

const priority: Record<Tone, number> = { off: 0, ready: 1, warning: 2, error: 3 }

export function overallHealth(states: Health[], fallback: Health): Health {
  if (!states.length) return fallback
  const highest = Math.max(...states.map(({ tone }) => priority[tone]))
  const current = states.filter(({ tone }) => priority[tone] === highest)
  return { tone: current[0].tone, text: current.map(({ text }) => text).join(' · ') }
}

export const memorySignalMaxAge = 30_000
export type MemorySignal = { tone: 'ready' | 'warning' | 'error'; at: number }

export function readMemorySignal(sample: Pick<RuntimeResources,
  'memoryBudgetBytes' | 'memoryUsedBytes' | 'memoryBudgetExceeded'> & { accessError?: unknown }, at: number): MemorySignal | null {
  const { memoryUsedBytes: used, memoryBudgetBytes: limit } = sample
  if (sample.accessError || used == null || !Number.isFinite(used) || used < 0 ||
      !limit || !Number.isFinite(limit) || limit < 0) return null
  return { tone: sample.memoryBudgetExceeded || used >= limit ? 'error' : used / limit >= 0.85 ? 'warning' : 'ready', at }
}

export function resourceHealth(connected: boolean, budget?: ExecutionBudget, limits?: {
  maxActiveWorkers?: number; maxConcurrentChecks?: number
}, sample?: RuntimeResources, memory?: MemorySignal | null, now = Date.now(), memoryLimitShown = false): Health {
  if (!connected) return { tone: 'warning', text: 'Нет свежей сводки Harness' }
  const findings: Health[] = []
  const waits = Object.values(budget?.waitReasons ?? {})
  if (waits.includes('paused')) findings.push({ tone: 'error', text: 'Фоновые запуски на паузе' })
  if (waits.includes('provider')) findings.push({ tone: 'error', text: 'Запуск ждёт подключения ACP' })
  if (waits.includes('slot')) findings.push({ tone: 'error', text: 'Запуски ждут свободного слота' })
  if (waits.includes('build') || budget?.waitingForBuild) findings.push({ tone: 'error', text: 'Сборки ждут свободного слота' })
  if (waits.includes('memory') || budget?.waitingForMemory) findings.push({ tone: 'error', text: 'Запуски ждут свободной памяти' })
  const check = (label: string, used?: number | null, limit?: number) => {
    if (used == null || !limit || limit < 0) return
    if (used > limit) findings.push({ tone: 'error', text: `${label} — превышен предел (${used} из ${limit})` })
    else if (used / limit >= 0.85) findings.push({ tone: 'warning', text: `${label} — близко к пределу (${used} из ${limit})` })
  }
  check('Слоты запуска', budget?.usedSlots ?? sample?.workers.used, limits?.maxActiveWorkers ?? sample?.workers.limit)
  check('Сборки и тесты', budget?.activeBuilds ?? sample?.checks.used, limits?.maxConcurrentChecks ?? sample?.checks.limit)
  const sampling = waits.includes('memory_sample')
  if (!memory || now - memory.at >= memorySignalMaxAge) {
    if (!sampling) findings.push({ tone: 'warning', text: 'Нет свежего замера памяти' })
  } else if (memory.tone === 'error' && !memoryLimitShown) {
    findings.push({ tone: 'error', text: 'Бюджет памяти исчерпан' })
  } else if (memory.tone === 'warning') {
    findings.push({ tone: 'warning', text: 'Память близка к пределу бюджета' })
  }
  if (sampling && !findings.length) return { tone: 'ready', text: admissionLabel('memory_sample') }
  return overallHealth(findings, budget && limits?.maxActiveWorkers && limits.maxConcurrentChecks
    ? { tone: 'ready', text: 'Очереди и лимиты запусков в норме' }
    : { tone: 'warning', text: 'Лимиты запусков пока неизвестны' })
}

export const healthMaxAge = 5 * 60_000
export type IntegrationObservation = { kind: 'verified' | 'failure' | 'transport'; at: number; text?: string }

export function integrationHealth({ enabled, found, checking, observations, now }: {
  enabled: boolean; found: boolean; checking: boolean
  observations: (IntegrationObservation | null | undefined)[]
  now: number
}): Health {
  if (!enabled) return { tone: 'off', text: 'Выключено' }
  if (!found) return { tone: 'error', text: 'Настроенный сервер не найден' }
  if (checking) return { tone: 'warning', text: 'Проверяем подключение' }
  let definitive: IntegrationObservation | undefined
  let transport = false
  let checked = false
  for (const observation of observations) {
    if (!observation || observation.at <= 0 || observation.at > now) continue
    checked = true
    if (now - observation.at >= healthMaxAge) continue
    if (observation.kind === 'transport') transport = true
    else if (!definitive || observation.at > definitive.at ||
      observation.at === definitive.at && observation.kind === 'failure' && definitive.kind !== 'failure') definitive = observation
  }
  if (definitive?.kind === 'verified') return { tone: 'ready', text: 'Подключено' }
  if (definitive?.kind === 'failure') return { tone: 'error', text: definitive.text || 'Нет связи' }
  return { tone: 'warning', text: transport ? 'Транспорт доступен · инструменты не проверены'
    : checked ? 'Результат проверки устарел' : 'Подключение не проверено' }
}
