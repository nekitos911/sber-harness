import type { Message } from '../types'

export type QuestionPart = Pick<NonNullable<Message['question']>, 'text' | 'options' | 'multiSelect'> & { header?: string }
export interface QuestionAnswer { text: string; selected: string[] }
export interface QuestionDraft { step: number; answers: QuestionAnswer[] }
type Question = NonNullable<Message['question']>
interface QuestionLayout { parts: QuestionPart[]; introduction?: string; numbered?: boolean }

/** Some optional asks carry a list in the prompt instead of structured parts.
 * Keep the original question intact and prefer a single field for ambiguous lists. */
export function questionLayout(q: Question, saved?: QuestionDraft | null): QuestionLayout {
  if (q.parts?.length) return { parts: q.parts }
  const single = { parts: [q] }
  if (q.source !== 'harness' || !q.optional || q.options.length || q.multiSelect || q.authority || q.deferredUser ||
      'attemptId' in q || 'revision' in q || saved?.answers?.length === 1 || (q.answered && !q.answer)) return single

  // An explicit question list can mention service paths and filenames. Code
  // fences and quoted lists never create steps, even under a question heading.
  const first = q.text.search(/^ {0,3}1[.)][ \t]+/m)
  if (first < 0 || /^(?:\s*>|\s*\x60{3}|\s*~{3})/m.test(q.text)) return single
  const announced = /(?:вопросы|уточнения|\bquestions\b)/iu.test(q.text.slice(0, first))
  if (!announced && /[\x60~|$@<>=\[\]{}\\/]|\w\.\w|\w\(|\(\d+\)|(?:^|\s)--\S/u.test(q.text)) return single
  const intro: string[] = []
  const groups: string[][] = []
  for (const line of q.text.split(/\r\n?|\n/)) {
    if (/^(?: {4}|\t)/.test(line)) return single
    const item = /^ {0,3}(\d+)[.)][ \t]+(.+)/.exec(line)
    if (!item) {
      if (/^\s*(?:\d+[.)]|[-+*#])/.test(line) || line.includes('?')) return single
      const paragraph = groups.at(-1) ?? intro
      paragraph.push(line)
      continue
    }
    const prompt = item[2].trim()
    const prose = prompt.replace(/\x60[^\x60]+\x60/g, '…').replace(/\*\*/g, '')
    if (item[1] !== String(groups.length + 1) || !/^[«“"']?\p{L}[^?]*\?(?:\s|$)/u.test(prose) ||
        /^[a-z][\w.-]*(?:\s+[\w.-]+)+\?$/.test(prose) || /[\x60|{}]|\]\(|https?:\/\//i.test(prose)) return single
    groups.push([prompt])
  }
  const introduction = intro.join('\n').trim()
  if (groups.length < 2 || /(?:вариант|выберите|альтернатив|\b(?:options?|choose)\b)/iu.test(introduction)) return single
  const parts = groups.map(lines => ({ text: lines.join('\n').trim(), options: [] }))
  // A legacy free-form reply belongs to the whole ask, not to the first numbered prompt.
  if (q.answer && !readQuestionAnswers(parts, q.answer)) return single
  return { parts, introduction, numbered: true }
}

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
