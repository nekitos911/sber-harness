import type { SessionPlan } from '../types'
import { groupPlanNodes } from './planProgress.ts'
import { plural } from './format.ts'
import { safeToolText } from './toolRun.ts'

// GigaCode reports remaining text only. Position does not imply execution or completion.
export function openPlanItems(entries?: string[]) {
  return (entries ?? []).flatMap((entry, index) => {
    const text = typeof entry === 'string' ? entry.trim() : ''
    return text ? [{ index, text: safeToolText(text).replace(/\b(?:gh[pousr]_|github_pat_)[\w-]+/g, '[скрыто]') }] : []
  })
}

type Groups = ReturnType<typeof groupPlanNodes>

export function planAlert(key: Groups[number]['key']) {
  if (key === 'attention') return 'ask'
  if (key === 'unknown') return 'unknown'
  if (key === 'blocked' || key === 'failed' || key === 'interrupted' || key === 'stopped') return 'error'
}

export function planSummary(groups: Groups, nativeCount: number, connected: boolean, settled: SessionPlan['settledAt']) {
  const total = groups.reduce((n, group) => n + group.rows.length, 0)
  const count = (key: Groups[number]['key']) => groups.find(group => group.key === key)?.rows.length ?? 0
  const accepted = count('accepted')
  const remaining = total - accepted - count('cancelled')
  const running = groups.find(group => group.key === 'running')
  const attention = groups.reduce((n, group) => n + (planAlert(group.key) ? group.rows.length : 0), 0)
  const progress = total ? `Принято ${accepted} из ${total}` : `Осталось ${nativeCount}`
  const status = [
    !connected && (nativeCount || (!settled && remaining)) ? 'Нет связи' : '',
    attention && `${plural(attention, 'Требует', 'Требуют', 'Требуют')} внимания ${attention}`,
    running && `В работе ${running.rows.length}`,
    !attention && !running && groups.find(g => g.key !== 'accepted')?.label,
  ].filter(Boolean).join(' · ')
  const goal = running?.rows[0].node.goal.trim().split('\n', 1)[0]
  return { progress, status, remaining, current: goal ? safeToolText(goal).slice(0, 160) : undefined }
}
