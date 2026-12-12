import { Compass, Hand, ListChecks, MessageCircleOff, MessagesSquare, Pencil, ShieldCheck } from 'lucide-react'
import { FULL_ACCESS, modeShort, modeHint } from '../lib/agents'
import type { Session } from '../types'

type Autonomy = NonNullable<Session['autonomy']>

export function agentModeTone(value: string) {
  return FULL_ACCESS.has(value) || value === 'no_questions' ? 'access' as const : undefined
}

export const questionModes: Record<Autonomy, { label: string; hint: string; Icon: typeof Compass }> = {
  consult: { label: 'Согласование', Icon: MessagesSquare, hint: 'Агент согласует важные решения, если вы не указали, как поступить.' },
  independent: { label: 'Самостоятельно', Icon: Compass, hint: 'Технические решения агент принимает сам. Обратится к вам, если без ответа нельзя продолжить.' },
  no_questions: { label: 'Без вопросов', Icon: MessageCircleOff, hint: 'Агент выполнит всё, что можно сделать без вас. Если данных не хватит, он сохранит вопрос и остановится на зависимом шаге.' },
}

export const questionOptions = (Object.keys(questionModes) as Autonomy[]).map(value => {
  const { Icon, label, hint } = questionModes[value]
  return { value, label, hint, icon: <Icon aria-hidden />, tone: agentModeTone(value) }
})

export function approvalOption(mode: string, labels?: Record<string, string>) {
  const tone = agentModeTone(mode)
  const Icon = tone === 'access' ? ShieldCheck : mode === 'plan' ? ListChecks :
    mode === 'auto-edit' || mode === 'acceptEdits' ? Pencil : Hand
  return { value: mode, label: modeShort(mode), hint: modeHint(mode, labels), icon: <Icon aria-hidden />, tone }
}
