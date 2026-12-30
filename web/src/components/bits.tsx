import { useState, useEffect } from 'react'
import { Activity, ClipboardCheck, GitMerge, GitPullRequest, SearchCheck, Circle, CircleCheck, CircleDashed, CircleDot, CircleHelp, CircleSlash, CircleX, Clock, GitBranch, KeyRound, Lock, LoaderCircle, MessageCircle, RotateCw, ShieldAlert, Square, SquareTerminal, TriangleAlert, type LucideIcon } from 'lucide-react'
import { answerWaitLabel, missingReply, needsPullReview, sessionIndicatorState, STATE_LABEL, type IndicatorState, type VisualState } from '../lib/sessionState'
import type { Session, SubAgentState } from '../types'

// CSS restarts an animation after display:none. Anchor each new instance to
// the same document time while leaving timing and motion preferences in CSS.
if (typeof document !== 'undefined') {
  document.addEventListener('animationstart', (event) => {
    if (event.animationName !== 'activity-spin' || !(event.target instanceof Element)) return
    const animations = event.target.getAnimations({ subtree: !!event.pseudoElement })
    for (const animation of animations) {
      if (animation instanceof CSSAnimation && animation.animationName === event.animationName && animation.timeline === document.timeline) {
        animation.startTime = 0
      }
    }
  })
}

type StatusLike = Pick<Session, 'status' | 'kind'> & Partial<Pick<Session, 'report' | 'deferredQuestionCount' | 'phase' | 'waitingFor' | 'waitingForCoordinator' | 'stalled' | 'interrupted' | 'finishedAt' | 'preview' | 'externalSessionId' | 'bgShells' | 'workerLiveness' | 'executionQueued' | 'startWait' | 'openQuestionCount' | 'turnCount' | 'queued' | 'origin' | 'cliPending' | 'branchedFrom'>>

function indicator(s: StatusLike, kidsWorking: number, hasMessages = false) {
  if (s.cliPending) return { state: 'unknown' as const, label: 'В журнале CLI ещё нет результата' }
  const shells = s.bgShells?.length ?? 0
  const state = sessionIndicatorState(s, kidsWorking > 0 || shells > 0)
  if (s.waitingFor === 'answer') return { state, label: answerWaitLabel(s) }
  if (state === 'done' && s.report?.verdict === 'INCONCLUSIVE') {
    return { state: 'reported' as const, label: s.report.reason || 'Отчёт получен. Требуется повторное ревью.' }
  }
  if (state === 'error' && missingReply(s)) return { state, label: 'Нет итогового ответа' }
  if (s.deferredQuestionCount && state === 'waiting_answer' && !s.waitingFor) return { state, label: s.status === 'running' ? 'Работает · нужно уточнение' : 'Нужно уточнение' }
  if (state === 'kids') return { state, label: [
    kidsWorking && `Исполнители: ${kidsWorking}`, shells && `В фоне: ${shells}`,
  ].filter(Boolean).join(' · ') }
  if (state === 'error' && s.workerLiveness?.state === 'unverifiable') return { state: 'unknown' as const, label: 'Процесс не подтверждён' }
  if (state === 'interrupted' && s.workerLiveness?.state === 'lost') return { state, label: 'Попытка прервана' }
  if (state === 'interrupted' && needsPullReview(s)) return { state, label: 'Нужно сверить PR', icon: GitPullRequest }
  if (state === 'interrupted' && s.interrupted?.noticeOnly) return { state, label: 'Есть предупреждение', icon: TriangleAlert }
  if (state === 'idle' && !s.turnCount && !s.queued && s.branchedFrom && !s.externalSessionId) {
    return { state, label: 'Контекст готов' }
  }
  if (state === 'idle' && !s.turnCount && !hasMessages && !s.queued && s.origin !== 'cli' && !s.preview && !s.finishedAt && !s.externalSessionId) {
    return { state, label: 'Ждёт первого сообщения' }
  }
  return { state, label: STATE_LABEL[state] }
}

export const statusText = (s: StatusLike, kidsWorking = 0, hasMessages = false) => indicator(s, kidsWorking, hasMessages).label

const ICONS: Record<IndicatorState, LucideIcon> = {
  plan_incomplete: TriangleAlert, turn_incomplete: TriangleAlert,
  unknown: CircleHelp, verifying: SearchCheck, reported: ClipboardCheck, dependency: GitMerge, blocked: TriangleAlert,
  waiting_answer: CircleHelp,
  waiting_permission: ShieldAlert,
  stalled: TriangleAlert,
  auth: KeyRound,
  queued: Clock,
  starting: CircleDashed,
  running: LoaderCircle,
  interrupted: RotateCw,
  error: CircleX,
  stopped: Square,
  done: CircleCheck,
  exited: SquareTerminal,
  terminal: SquareTerminal,
  idle: Circle,
  kids: Activity,
}

/** The session's state as an icon whose colour and shape differ per state; the words are in aria-label. */
export function StatusIcon({ session, kidsWorking = 0, hasMessages = false, tip }: { session: StatusLike; kidsWorking?: number; hasMessages?: boolean; tip?: string }) {
  const { state: v, label, icon } = indicator(session, kidsWorking, hasMessages)
  return <StateIcon state={v} label={label} icon={icon} tip={tip} />
}

export function StateIcon({ state, label, tip, icon }: { state: IndicatorState; label: string; tip?: string; icon?: LucideIcon }) {
  const Icon = icon ?? (state === 'idle' && label === STATE_LABEL.idle ? MessageCircle : ICONS[state])
  return <Icon className="st" data-s={state} role="img" aria-label={label} data-tip={tip ?? label} />
}

const LEGEND: VisualState[] = ['running', 'starting', 'waiting_answer', 'waiting_permission', 'stalled', 'auth', 'idle', 'done', 'error', 'stopped']

/** One line explaining the state icons (agents screen header). */
export function StateLegend() {
  return (
    <ul className="state-legend" aria-label="Обозначения состояний">
      {LEGEND.map((v) => {
        const Icon = ICONS[v]
        return <li key={v}><Icon className="st" data-s={v} aria-hidden />{STATE_LABEL[v]}</li>
      })}
    </ul>
  )
}

/** Branch names like feature/JIRA-1234-release-1.54.0: mono, truncated, full name in the tooltip. */
export function Branch({ name }: { name: string | null | undefined }) {
  if (!name) return null
  return (
    <span className="branch" data-tip={name}>
      <GitBranch aria-hidden />
      <span>{name}</span>
    </span>
  )
}

function useLoadingDelay() {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 500)
    return () => window.clearTimeout(timer)
  }, [])
  return visible
}

export function Loading({ label = 'Загрузка…' }: { label?: string }) {
  if (!useLoadingDelay()) return null
  return (
    <div className="empty" role="status">
      <LoaderCircle className="spinner empty-icon" aria-hidden />
      <p>{label}</p>
    </div>
  )
}

const SUB: Record<SubAgentState, { icon: LucideIcon; tone: string; label: string }> = {
  queued: { icon: Clock, tone: 'off', label: 'в очереди' },
  working: { icon: LoaderCircle, tone: 'running', label: 'работает' },
  restarting: { icon: RotateCw, tone: 'running', label: 'перезапуск' },
  compacting: { icon: LoaderCircle, tone: 'running', label: 'сжатие контекста' },
  waiting: { icon: CircleDot, tone: 'idle', label: 'ждёт' },
  blocked: { icon: Lock, tone: 'failed', label: 'заблокирован' },
  idle: { icon: CircleDot, tone: 'idle', label: 'простаивает' },
  done: { icon: CircleCheck, tone: 'done', label: 'готово' },
  failed: { icon: TriangleAlert, tone: 'failed', label: 'провал' },
  interrupted: { icon: CircleSlash, tone: 'off', label: 'прерван' },
  unverifiable: { icon: CircleDashed, tone: 'off', label: 'нет сигнала' },
}

export const subStateLabel = (s: SubAgentState) => SUB[s]?.label ?? s

/** State of an agent-internal sub-agent; "unverifiable" is a grey dashed circle. */
export function SubStateIcon({ state }: { state: SubAgentState }) {
  const { icon: Icon, tone } = SUB[state] ?? SUB.unverifiable
  return <Icon className="st" data-s={tone} role="img" aria-label={subStateLabel(state)} />
}

/** Placeholder rows shaped like the content that is loading (no spinner in the middle of a list). */
export function Skeleton({ rows = 3, label = 'Загрузка…' }: { rows?: number; label?: string }) {
  if (!useLoadingDelay()) return null
  return (
    <div className="skeleton" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => <span key={i} style={{ width: `${88 - ((i * 23) % 40)}%` }} />)}
    </div>
  )
}
