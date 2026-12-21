import type { Settings } from '../types'

export function publishedCopies(previous: Record<string, number>, git: Record<string, { status: { originId?: string | null } | null }>, source: string, originId: string | null) {
  const next = { ...previous, [source]: (previous[source] ?? 0) + 1 }
  if (originId) for (const [key, info] of Object.entries(git)) {
    if (key !== source && info.status?.originId === originId) next[key] = (previous[key] ?? 0) + 1
  }
  return next
}

export type FetchMode = NonNullable<Settings['git']['autoFetch']>

export const fetchModes = [
  { value: 'off', label: 'Вручную' },
  { value: 'create', label: 'Перед созданием ветки' },
  { value: 'active', label: 'При создании и каждые 5 минут' },
] as const

export const fetchHint = 'Для новой рабочей копии Harness проверит базу выбранного проекта в origin, в том числе из общей папки. Периодическая проверка действует в открытом чате. Без связи работа продолжится с сохранённой базой. Файлы не меняются.'

export interface BranchTip {
  state: 'verified' | 'local' | 'auth' | 'offline' | 'missing' | 'changed'
  branch: string
  head: string | null
  ahead?: number
  behind?: number
  checkedAt: number
}
export interface BranchCheck { branch: string; head: string; current: BranchTip | null; base: BranchTip | null }

export function fastForwardTarget(data: BranchCheck) {
  const tip = data.current
  return tip?.state === 'verified' && tip.branch === data.branch && tip.ahead === 0 && tip.behind && tip.head !== data.head
    ? tip.head : null
}

export function tipStatus(tip: BranchTip) {
  switch (tip.state) {
    case 'auth': return 'Нужен вход в Git'
    case 'local': return 'Без origin'
    case 'missing': return 'Нет на сервере'
    case 'changed': return 'Нужна повторная проверка'
    case 'offline': return 'Нет связи'
    case 'verified': return tip.ahead && tip.behind ? 'Ветки разошлись ↑' + tip.ahead + ' ↓' + tip.behind
      : tip.behind ? 'Отстаёт на ' + tip.behind : tip.ahead ? 'Впереди на ' + tip.ahead : 'Актуальна'
  }
}

export function branchSummary({ current, base }: BranchCheck) {
  if (current && !['verified', 'missing'].includes(current.state))
    return { label: tipStatus(current), warning: current.state !== 'local' }
  if (current?.state === 'verified' && current.behind) return { label: tipStatus(current), warning: true }
  if (base?.state === 'verified' && base.behind) return { label: 'База впереди на ' + base.behind, warning: true }
  if (base && base.state !== 'verified' && base.branch !== current?.branch)
    return { label: 'База · ' + tipStatus(base), warning: base.state !== 'local' }
  return { label: current ? tipStatus(current) : 'Нет сравнения', warning: false }
}
