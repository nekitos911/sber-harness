type Source = { kind?: string; path?: string; label?: string; ticket?: string }
type Related = { key: string; kind?: string; title?: string; status?: string; sources?: Source[] }
type Link = { type: string; from: string; to: string }
type Snapshot = {
  related?: Related[]
  referenceLinks?: { name?: string; url: string }[]
  status?: string
}
export type TrackerCard = Snapshot & {
  fields?: Record<string, unknown>
  description?: string
  links?: Link[]
  linksStatus?: string
  externalLinks?: Snapshot['referenceLinks']
  attachments?: { name: string; url?: string }[]
  documentSources?: Source[]
  sourceSnapshot?: Snapshot
}

export function materialUrl(value: unknown) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\]/.test(value)) return null
  try {
    const url = new URL(value)
    if (url.username || url.password || [...url.searchParams.keys()].some(k => /token|password|credential|secret|^api[_-]?key$/i.test(k))) return null
    return url.href
  } catch { return null }
}

// Only explicit tracker labels identify documents. A wiki mention alone has no known type.
const kind = (value?: string) => {
  if (typeof value !== 'string') return ''
  const label = value.trim().replace(/^(?:материалы|документ)\s+/iu, '')
  if (/^(?:СА|SA|системный анализ)$/iu.test(label)) return 'СА'
  if (/^(?:SDD|технический дизайн|спецификация проектирования)$/iu.test(label)) return 'SDD'
  return ''
}

const list = <T>(value?: T[]) => Array.isArray(value) ? value : []
const text = (value?: string) => typeof value === 'string' ? value.trim() : ''

export function taskMaterials(task: TrackerCard & { externalId?: string | null }, card?: TrackerCard) {
  const key = task.externalId
  const snapshot = task.sourceSnapshot
  const docs = new Map<string, { label: string; path: string; href: string | null; ticket: string }>()
  const attachments = new Map<string, { name: string; href: string | null }>()
  for (const file of list(card?.attachments ?? task.attachments)) {
    const name = text(file?.name)
    if (!name) continue
    const href = materialUrl(file.url)
    const id = href ?? name
    if (!attachments.has(id)) attachments.set(id, { name, href })
  }
  const related = new Map<string, { key: string; label: string; title: string; unavailable: boolean }>()
  function add(source: Source, ticket?: string) {
    const path = text(source?.path)
    const href = materialUrl(path)
    const label = kind(source?.kind)
    if (!label || (!href && (!/\.(md|txt)$/i.test(path) || /^(?:[a-z]+:|[/\\]{2})/i.test(path)))) return
    const id = href ?? path
    if (!docs.has(id) && !(href && attachments.has(href))) docs.set(id, { label, path, href, ticket: text(source.ticket) || text(ticket) })
  }
  for (const source of list(card?.documentSources ?? task.documentSources)) add(source)
  for (const item of list(card?.related ?? snapshot?.related)) {
    const id = text(item?.key)
    if (!id || id === key) continue
    for (const source of list(item.sources)) add(source, id)
    related.set(id, { key: id, label: kind(item.kind), title: text(item.title), unavailable: item.status === 'unavailable' })
  }
  const links: Link[] = []
  for (const link of list(card?.links)) {
    if (!key || !text(link?.from) || !text(link?.to) || !text(link?.type)) continue
    const id = link.from === key ? link.to : link.to === key ? link.from : ''
    if (!id || id === key) continue
    const label = kind(link.type)
    if (!label) { links.push(link); continue }
    const item = related.get(id)
    if (item) item.label ||= label
    else related.set(id, { key: id, label, title: '', unavailable: false })
  }
  for (const link of [...list(card?.externalLinks ?? task.externalLinks), ...list(card?.referenceLinks ?? snapshot?.referenceLinks)]) {
    const href = materialUrl(link?.url)
    if (!href || docs.has(href) || attachments.has(href)) continue
    docs.set(href, { label: kind(link.name) || text(link.name) || 'Ссылка', path: link.url, href, ticket: '' })
  }
  return { docs: [...docs.values()], attachments: [...attachments.values()], related: [...related.values()], links }
}
