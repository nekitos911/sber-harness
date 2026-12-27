import type { Message, Session, SessionPlan } from '../types'
import { groupPlanNodes } from './planProgress.ts'
import { incompleteState, isSettledTeamPlan, sessionVisualState } from './sessionState.ts'
import { plural } from './format.ts'
import { safeToolText } from './toolRun.ts'

export const safePlanText = (text: string) => safeToolText(text).replace(/\b(?:gh[pousr]_|github_pat_)[\w-]+/g, '[скрыто]')

// Older sessions report remaining text only. Position does not imply execution or completion.
export function openPlanItems(entries?: string[]) {
  return (entries ?? []).flatMap((entry, index) => {
    const text = typeof entry === 'string' ? entry.trim() : ''
    return text ? [{ index, text: safePlanText(text) }] : []
  })
}

type NativeStatus = NonNullable<Session['planProgress']>['steps'][number]['status'] | 'open'

function requestsClarification(text: string) {
  return text.trimEnd().endsWith('?') ||
    /(?:^|[.!?\n]\s*)(?:пожалуйста,?\s+)?(?:уточни(?:те)?|подтверди(?:те)?|(?:жду|ожидаю) (?:(?:вашего|твоего) )?(?:уточнения|подтверждения|решения|ответа))(?!\p{L})/iu.test(text)
}

// Older sessions have no reconciliation turn. Preserve the recorded steps,
// but put the accepted team result first if the lead replied after the answer.
function repliedAfterTeam(owner: Session, team: SessionPlan, messages: Message[]) {
  const { planProgress: plan, lastAcpTurn: acp, turnCount } = owner
  if (!plan?.needsReview || plan.legacy || !team.settledAt ||
      team.owner !== owner.id || owner.parentId || owner.plan || owner.status !== 'idle' || owner.queued ||
      owner.waitingFor || owner.openQuestionCount || owner.deferredQuestionCount || owner.turnClosing || owner.stopping ||
      owner.executionQueued || owner.startWait || owner.interrupted || owner.acpRecovery || owner.startBlocked || owner.errorKind ||
      owner.incompleteTurn === turnCount && owner.incompleteReason !== 'plan_review' ||
      !acp || acp.turn !== turnCount || acp.stopReason !== 'end_turn' || acp.httpStatus ||
      team.nodes.some(n => n.recovery || n.mcpRequirements?.some(f => f.verdict === 'failed') ||
        n.integrationOutcome?.kind === 'checks_failed' || n.integrationOutcome?.kind === 'text_conflict')) return false
  const reply = messages.findLast(m => m.turn === turnCount && m.kind !== 'system' && m.kind !== 'thought')
  if (reply?.kind !== 'assistant' || !reply.text.trim() || requestsClarification(reply.text) || reply.at < team.settledAt ||
      messages.some(m => m.turn === turnCount && m.kind === 'error')) return false
  const answer = messages.findLast(m => m.kind === 'user' && m.from === 'user')
  if (!answer?.answerTo || answer.agentMessage || answer.at > reply.at || answer.at < plan.updatedAt) return false
  const prompt = messages.find(m => m.kind === 'question' && m.id === answer.answerTo)
  if (!prompt || prompt.at > answer.at) return false
  // ACP can publish the last checklist while its own question is waiting for an answer.
  const duringWait = prompt.turn === plan.turn && prompt.at <= team.settledAt && plan.turn < answer.turn &&
    prompt.question?.source === 'harness' && prompt.question.answerDelivery === 'completed'
  if (!duringWait && (plan.updatedAt > team.settledAt || prompt.at < plan.updatedAt)) return false
  const question = prompt.question
  return !!question?.answered && question.answeredBy === 'user' && !question.originSessionId && question.source !== 'routing' &&
    question.resolved !== 'skipped' && (!question.answerDelivery || question.answerDelivery === 'completed') &&
    !requestsClarification(question.answer ?? answer.text)
}

/** Counts come from one snapshot. The legacy remainder is neither a denominator nor a list of active steps. */
export function nativePlan(owner: Session | undefined, connected: boolean, messages: Message[] = []) {
  const plan = owner?.planProgress
  const full = plan && !plan.legacy
  const live = connected && !plan?.needsReview && owner?.status === 'running' && !owner.turnClosing &&
    !owner.stopping && !owner.interrupted && !owner.stalled && !owner.waitingFor && !owner.executionQueued
  const items = openPlanItems(plan ? plan.steps.map(step => step.text) : owner?.planOpen).map(item => {
    let status: NativeStatus = full ? plan.steps[item.index].status : 'open'
    if (status === 'in_progress' && !live) status = 'open'
    return { ...item, status }
  })
  const completed = items.filter(item => item.status === 'completed').length
  const remaining = items.length - completed - items.filter(item => item.status === 'cancelled').length
  if (!remaining) return null
  const active = items.filter(item => item.status === 'in_progress')
  const team = owner?.orchestrationPlan
  const accepted = !!team && isSettledTeamPlan(team) && team.nodes.every(n => n.state === 'accepted')
  const historical = accepted && connected && repliedAfterTeam(owner, team, messages)
  const alongsideTeam = accepted && (historical || incompleteState(sessionVisualState(owner)))
  const count = full && !alongsideTeam ? `${completed} из ${items.length}` : `Осталось ${remaining}`
  const review = full && plan.needsReview
  const previous = review && owner?.incompleteReason === 'plan_review' && owner.incompleteTurn === owner.turnCount
  return {
    items, remaining, alongsideTeam, historical, count: historical ? 'Нет обновления' : previous ? count : review ? 'Нужна сверка' : count,
    progress: historical ? 'Последние отметки' : review && !alongsideTeam ? `Было готово ${count}` : full && !alongsideTeam ? `Готово ${count}` : count,
    current: active.length === 1 ? active[0].text : undefined,
    revision: full && plan.revision > 1 ? plan.revision : undefined,
    notice: historical ? `После ответа GigaCode не обновил план. Без подтверждения ${remaining} ${plural(remaining, 'шаг', 'шага', 'шагов')}.`
      : plan?.needsReview ? 'План ещё не обновлён после уточнения' : !connected ? 'Нет связи' : '',
  }
}

type Groups = ReturnType<typeof groupPlanNodes>

export function planAlert(key: Groups[number]['key']) {
  if (key === 'attention') return 'ask'
  if (key === 'unknown') return 'unknown'
  if (key === 'blocked' || key === 'failed' || key === 'interrupted' || key === 'stopped') return 'error'
}

export function findingNotice(groups: Groups) {
  const count = groups.find(g => g.key === 'accepted')?.rows.reduce((n, row) =>
    n + (row.node.mcpRequirements?.filter(f => f.state === 'reported' && f.verdict === 'failed').length ?? 0), 0) ?? 0
  if (!count) return ''
  return count === 1 ? 'Не пройдена одна проверка' : 'Не пройдены проверки · ' + count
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
    findingNotice(groups),
    !attention && !running && groups.find(g => g.key !== 'accepted')?.label,
  ].filter(Boolean).join(' · ')
  const goal = running?.rows[0].node.goal.trim().split('\n', 1)[0]
  return { progress, status, remaining, current: goal ? safeToolText(goal).slice(0, 160) : undefined }
}
