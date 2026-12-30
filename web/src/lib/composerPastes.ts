// Номер в поле нужен для отображения. Настоящая ссылка на вставку — её ID
// в черновике этого окна. Другой редактор может заново занять тот же номер.
export const pasteLabel = /\[Вставленный текст №(\d+)\]/g
export type PasteIds = Record<string, string>
export interface DraftPaste { id: string; text: string }
const slotKey = (owner: string) => 'harness.pasted.' + owner
const bindings = new Map<string, PasteIds>()

function read(owner: string): Record<string, DraftPaste> {
  return JSON.parse(localStorage.getItem(slotKey(owner)) ?? '{}') ?? {}
}

export function pasteIds(owner: string, text: string) {
  const known = bindings.get(owner)
  const ids: PasteIds = {}
  for (const [, slot] of text.matchAll(pasteLabel)) {
    if (known?.[slot]) ids[slot] = known[slot]
  }
  return ids
}

export function restorePasteIds(owner: string, text: string, ids?: PasteIds) {
  if (!text.includes('[Вставленный текст №')) return
  const known: PasteIds = {}
  // В старых профилях ID лежал только рядом с содержимым вставки.
  try {
    const legacy = ids ? null : read(owner)
    for (const [, slot] of text.matchAll(pasteLabel)) {
      const id = ids?.[slot] ?? legacy?.[slot]?.id
      if (id) known[slot] = id
    }
  } catch { /* Хранилище недоступно. */ }
  bindings.set(owner, known)
}

export function savePastes(owner: string, clips: DraftPaste[]) {
  const saved = read(owner)
  const known = { ...bindings.get(owner) }
  let slot = Math.max(0, ...Object.keys(saved).map(Number), ...Object.keys(known).map(Number))
  const slots = clips.map(clip => {
    const key = String(++slot)
    saved[key] = clip
    known[key] = clip.id
    return key
  })
  localStorage.setItem(slotKey(owner), JSON.stringify(saved))
  bindings.set(owner, known)
  return slots
}

export function saveDraftPaste(owner: string, text: string) {
  return savePastes(owner, [{ id: crypto.randomUUID(), text }])[0]
}

export function draftPastes(owner: string, text: string) {
  if (!text.includes('[Вставленный текст №')) return []
  if (!bindings.has(owner)) {
    // У главной свой идентификатор черновика и отдельное хранилище текста.
    try {
      if (JSON.parse(localStorage.getItem('harness.draft.home:file-draft') ?? 'null') === owner) restorePasteIds(owner, text)
    } catch { /* unavailable */ }
  }
  const ids = bindings.get(owner)
  if (!ids) return []
  let saved: Record<string, DraftPaste> = {}
  try { saved = read(owner) } catch { /* checked before send */ }
  // Порядок в тексте важен для проверки команды со слешем в первой вставке.
  return [...new Set([...text.matchAll(pasteLabel)].map(match => match[1]))].flatMap(slot => {
    const clip = saved[slot]
    return ids[slot] && clip?.id === ids[slot] && typeof clip.text === 'string' ? [{ slot, ...clip }] : []
  })
}

export function completeDraftPastes(owner: string, text: string) {
  const clips = draftPastes(owner, text)
  return clips.length === Object.keys(pasteIds(owner, text)).length ? clips : null
}

export function clearDraftPastes(owner: string) {
  const known = bindings.get(owner)
  if (!known) return
  bindings.delete(owner)
  try {
    const saved = read(owner)
    const shared = JSON.parse(localStorage.getItem('harness.ui.v2') ?? 'null')?.drafts?.[owner] ?? ''
    for (const [slot, id] of Object.entries(known)) {
      if (saved[slot]?.id === id && !shared.includes(`[Вставленный текст №${slot}]`)) delete saved[slot]
    }
    if (Object.keys(saved).length) localStorage.setItem(slotKey(owner), JSON.stringify(saved))
    else localStorage.removeItem(slotKey(owner))
  } catch { /* Не удаляем непрочитанные вставки. */ }
}
