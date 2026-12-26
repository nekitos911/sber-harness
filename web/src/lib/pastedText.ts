import { api, tryApi, qs } from '../api'

const TAG = /\[Вставленный текст №(\d+)\]/g
const WIRE = /\[\[harness-paste:([\w-]+):([a-f0-9-]{36}):([a-f0-9]{64})\]\]/g
const slotKey = (sessionId: string) => `harness.pasted.${sessionId}`
export const MAX_PASTED_BYTES = 10 * 1024 * 1024

export interface DraftPaste { id: string; text: string }
export interface PasteRef { owner: string; id: string; sha: string }

export const isLargePaste = (text: string) => text.length >= 4000 || text.split(/\r\n|\r|\n/).length >= 40
export const pasteTag = (slot: string) => `[Вставленный текст №${slot}]`
export const isPasteTag = (value: string) => /^\[Вставленный текст №\d+\]$/.test(value)

function drafts(owner: string): Record<string, DraftPaste> {
  try { return JSON.parse(localStorage.getItem(slotKey(owner)) ?? '{}') }
  catch { return {} }
}

export function saveDraftPaste(owner: string, text: string): string {
  const saved = drafts(owner)
  const slot = String(Math.max(0, ...Object.keys(saved).map(Number)) + 1)
  saved[slot] = { id: crypto.randomUUID(), text }
  localStorage.setItem(slotKey(owner), JSON.stringify(saved))
  return slot
}

export function clearDraftPastes(owner: string) {
  try { localStorage.removeItem(slotKey(owner)) } catch {}
}

export function draftPasteSpans(text: string) {
  return [...text.matchAll(TAG)].map((m) => ({ slot: m[1], start: m.index, end: m.index + m[0].length }))
}

// Removed clips remain available for undo. Typing their labels must not attach them again.
export function detachPasteLabels(text: string, previous: string) {
  return text.replace(TAG, (tag, slot) => previous.includes(tag) ? tag : `«Вставленный текст №${slot}»`)
}

export function draftPastes(owner: string, text: string) {
  const saved = drafts(owner)
  return [...new Set(draftPasteSpans(text).map(({ slot }) => slot))]
    .flatMap((slot) => saved[slot] ? [{ slot, ...saved[slot] }] : [])
}

export async function uploadPaste(owner: string, clip: DraftPaste, url = `/sessions/${encodeURIComponent(owner)}/attachments`) {
  const result = await tryApi<{ sha: string; path?: string }>('POST', url + qs({ clipboard: clip.id }),
    new Blob([clip.text], { type: 'text/plain;charset=utf-8' }), { timeoutMs: 15000 })
  return result ? { owner, id: clip.id, ...result } : undefined
}

const pasteUrl = (ref: PasteRef) => `/sessions/${encodeURIComponent(ref.owner)}/clipboard/${encodeURIComponent(ref.id)}${qs({ sha: ref.sha })}`

export function pasteFile(ref: PasteRef) {
  return tryApi<{ path: string; text: string }>('GET', pasteUrl(ref))
}

export function encodePasteDraft(text: string, uploaded: Map<string, PasteRef>) {
  return text.replace(TAG, (token, slot: string) => {
    const ref = uploaded.get(slot)
    return ref ? `[[harness-paste:${ref.owner}:${ref.id}:${ref.sha}]]` : token
  })
}

export async function restorePasteDraft(owner: string, wire: string) {
  const files = new Map<string, DraftPaste>()
  for (const [token, source, id, sha] of wire.matchAll(WIRE)) {
    if (files.has(token)) continue
    // The queue reports failure in place and keeps the original message.
    const file = await api<{ text: string }>('GET', pasteUrl({ owner: source, id, sha })).catch(() => undefined)
    if (typeof file?.text !== 'string') return undefined
    files.set(token, { id: source === owner ? id : crypto.randomUUID(), text: file.text })
  }
  const saved = drafts(owner)
  let slot = Math.max(0, ...Object.keys(saved).map(Number))
  const slots = new Map<string, string>()
  for (const [token, file] of files) {
    const tag = String(++slot)
    saved[tag] = file
    slots.set(token, tag)
  }
  try { localStorage.setItem(slotKey(owner), JSON.stringify(saved)) }
  catch { return undefined }
  return wire.replace(WIRE, (token) => pasteTag(slots.get(token)!))
}

export function showPastes(wire: string) {
  const refs = new Map<string, PasteRef>()
  for (const [token, owner, id, sha] of wire.matchAll(WIRE)) refs.set(token, { owner, id, sha })
  const numbers = new Map([...refs.keys()].map((token, i) => [token, i + 1]))
  const text = wire.replace(WIRE, (token) => refs.size > 1 ? `«Вставленный текст №${numbers.get(token)}»` : '«Вставленный текст»')
  return { text, refs: [...refs.values()] }
}

export function pasteDeleteSpan(text: string, start: number, end: number, back: boolean) {
  const a = start === end && back ? start - 1 : start
  const b = start === end && !back ? end + 1 : end
  const hits = draftPasteSpans(text).filter((range) => a < range.end && b > range.start)
  return hits.length ? { start: Math.min(start, hits[0].start), end: Math.max(end, hits.at(-1)!.end) } : null
}
