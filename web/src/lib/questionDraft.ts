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

/** Match whole option labels, including commas. Ambiguous prefixes keep the original answer visible. */
export function selectedAnswers(part: QuestionPart, answer: string): Set<number> | null {
  const selected = new Set<number>()
  let rest = answer
  while (rest) {
    let match = -1
    let length = 0
    for (const [i, option] of part.options.entries()) {
      for (const text of new Set([option.label, option.value])) {
        if (!text || !(rest === text || (part.multiSelect && rest.startsWith(text + ', ')))) continue
        if (match !== -1 || selected.has(i)) return null
        match = i
        length = text.length
      }
    }
    if (match === -1) return null
    selected.add(match)
    if (length === rest.length) return selected
    rest = rest.slice(length + 2)
  }
  return null
}

const SKIPPED = 'пропущен: ответа нет, реши сам (или спроси ещё раз, если без ответа нельзя)'

const partPrefix = (part: QuestionPart, index: number) => (index + 1) + '. «' + part.text.split('\n')[0].slice(0, 200) + '» — '

export function formatQuestionAnswers(parts: readonly QuestionPart[], answers: readonly string[]) {
  if (parts.length === 1) return answers[0]
  return parts.map((part, i) => partPrefix(part, i) + (answers[i] || SKIPPED)).join('\n')
}

/** Only split the exact stored format when each delimiter occurs once. */
export function readQuestionAnswers(parts: readonly QuestionPart[], answer: string): string[] | null {
  if (parts.length === 1) return [answer]
  const breaks = parts.map((part, i) => (i === 0 ? '' : '\n') + partPrefix(part, i))
  const positions = breaks.map((separator) => answer.indexOf(separator))
  if (positions[0] !== 0 || positions.some((position, i) => position < 0 ||
    position !== answer.lastIndexOf(breaks[i]) || (i > 0 && position <= positions[i - 1]))) return null
  return positions.map((position, i) => answer.slice(position + breaks[i].length, positions[i + 1]))
}
