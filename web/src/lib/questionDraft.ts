import type { Message } from '../types'

export type QuestionPart = Pick<NonNullable<Message['question']>, 'text' | 'options' | 'multiSelect'> & { header?: string }
export interface QuestionAnswer { text: string; selected: string[] }
export interface QuestionDraft { step: number; answers: QuestionAnswer[] }

export function questionAddress(m: Message) {
  const { originSessionId, originQuestionId, originTurn } = m.question ?? {}
  return { sessionId: originSessionId ?? m.sessionId, questionId: originQuestionId ?? m.id, turn: originTurn ?? m.turn }
}

export function questionDraftKey({ sessionId, questionId, turn }: ReturnType<typeof questionAddress>) {
  return 'question:' + JSON.stringify([sessionId, questionId, turn])
}

export function restoreQuestionDraft(value: unknown, parts: readonly QuestionPart[]): QuestionDraft {
  const saved = value && typeof value === 'object' ? value as Partial<QuestionDraft> : {}
  const answers = Array.isArray(saved.answers) ? saved.answers : []
  return {
    step: typeof saved.step === 'number' && Number.isInteger(saved.step) ? Math.min(Math.max(0, saved.step), Math.max(0, parts.length - 1)) : 0,
    answers: parts.map((part, i) => {
      const row = answers[i]
      const selected = Array.isArray(row?.selected) ? row.selected.filter((label) => part.options.some((option) => option.label === label)) : []
      return { text: typeof row?.text === 'string' ? row.text : '', selected: part.multiSelect ? [...new Set(selected)] : selected.slice(0, 1) }
    }),
  }
}

export const questionAnswerText = ({ text, selected }: QuestionAnswer) => text.trim() || selected.join(', ')

const SKIPPED = 'пропущен: ответа нет, реши сам (или спроси ещё раз, если без ответа нельзя)'

export function formatQuestionAnswers(parts: readonly QuestionPart[], answers: readonly string[]) {
  if (parts.length === 1) return answers[0]
  return parts.map((part, i) => (i + 1) + '. «' + part.text.split('\n')[0].slice(0, 200) + '» — ' + (answers[i] || SKIPPED)).join('\n')
}
