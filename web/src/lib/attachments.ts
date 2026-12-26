// Files attached in the composer travel to the agent as a list of paths at the end of the message; the chat shows them
// as thumbnails / chips again instead of the raw paths.
import type { Element, ElementContent, Root } from 'hast'

const HEAD = 'Вложения:'

export const isClipboardDirectory = (cwd: string) => /[\\/]attachments[\\/]clipboard[\\/][a-f0-9-]{36}$/.test(cwd)

/** «текст\n\nВложения:\n1. C:\…\a.png\n2. …» — the agent reads one path per line (no quoting needed). */
export function withAttachments(text: string, paths: string[]): string {
  if (!paths.length) return text
  return [text, `${HEAD}\n${paths.map((p, i) => `${i + 1}. ${p}`).join('\n')}`].filter(Boolean).join('\n\n')
}

/** The reverse: the message's own text and the attached paths (none when the message has no such block at its end). */
export function splitAttachments(text: string): { text: string; paths: string[] } {
  const m = /(?:^|\n\n)Вложения:\n((?:\d+\. [^\n]+(?:\n|$))+)$/.exec(text)
  if (!m) return { text, paths: [] }
  return { text: text.slice(0, m.index).trimEnd(), paths: m[1].trim().split('\n').map((l) => l.replace(/^\d+\. /, '')) }
}

export const isImagePath = (p: string) => /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(p)

/** Strip the upload timestamp only inside a chat's attachment folder. */
export function attachmentName(path: string) {
  const parts = path.split(/[\\/]/)
  const name = parts.at(-1) || path
  return parts.at(-4) === 'runs' && parts.at(-2) === 'attachments' ? name.replace(/^\d{8}-\d{6}-/, '') : name
}

/** The mention of the n-th attachment in the text, where it was attached (like «Изображение №1» in Orca): the number is its line in the list. */
export const attRef = (n: number, image: boolean) => `[${image ? 'Изображение' : 'Файл'} №${n}]`
export const ATT_REF = /\[(Изображение|Файл)[ \u00a0]№(\d+)\u00a0*\]/
const refs = new RegExp(ATT_REF.source, 'g')
type DraftFiles = readonly { image: boolean }[]
const boundRef = (files: DraftFiles, kind: string, n: string) =>
  String(Number(n)) === n && files[Number(n) - 1]?.image === (kind === 'Изображение')

// The numbers belong to a single message. Copying its prose must not
// transfer references, server paths or capabilities to another composer.
export function copyMessageBody(text: string, paths: readonly string[]) {
  if (!paths.length) return text
  const files = paths.map(path => ({ image: isImagePath(path) }))
  const lines: string[] = []
  for (const line of text.split('\n')) {
    let removed = false
    const body = line.replace(new RegExp(' ?' + ATT_REF.source, 'g'), (match, kind, n, index) => {
      if (!boundRef(files, kind, n)) return match
      removed = true
      const after = line[index + match.length]
      return match.startsWith(' ') && after && !/[\s.,!?;:)\]]/u.test(after) ? ' ' : ''
    })
    if (!removed || body.trim()) lines.push(removed ? body.trimEnd() : body)
  }
  return lines.join('\n').trim()
}

// Old clipboard text may still contain numbered placeholders. Preserve its
// readable labels, without giving them a slot in the destination draft.
export function detachedRefs(text: string, files: DraftFiles = []) {
  return text.replace(refs, (tag, kind, n) => boundRef(files, kind, n) ? tag : `«${kind} №${n}»`)
}

/** Неразрывная подпись задаёт место для кнопки в зеркале textarea. В черновике и запросе остаётся исходная ссылка. */
export function displayRefs(text: string, attachments: { name: string; image: boolean }[]) {
  if (!attachments.length) return text
  return text.replace(refs, (tag, kind, n) => {
    if (!boundRef(attachments, kind, n)) return tag
    const file = attachments[Number(n) - 1]
    // У имён с точками, пробелами и иероглифами разные правила переноса. Место под подпись всегда одно слово.
    const spaces = file.image ? 2 : Math.max(0, Math.min(15, file.name.length * 2 - 9))
    return `[${kind}\u00a0№${n}${'\u00a0'.repeat(Math.max(0, spaces - (n.length - 1) * 2))}]`
  })
}

export function plainRefs(text: string) {
  return text.replace(refs, (tag, kind, n) => tag.includes('\u00a0') ? `[${kind} №${n}]` : tag)
}

/** Номер картинки совпадает с номером пути для агента. Порядок ссылок в самом тексте не меняется. */
export function numberImagesFirst<T extends { image: boolean }>(text: string, files: T[]) {
  const order = files.map((_, i) => i).sort((a, b) => Number(files[b].image) - Number(files[a].image))
  const indices: number[] = []
  order.forEach((previous, i) => { indices[previous] = i + 1 })
  return {
    files: order.map(i => files[i]),
    text: text.replace(refs, (tag, kind, n) => boundRef(files, kind, n) ? `[${kind} №${indices[n - 1]}]` : tag),
  }
}

/** `tag` put at the caret, a space on each side when the text needs one → the new text and the caret after the tag. */
export function insertRef(text: string, at: number, tag: string): { text: string; caret: number } {
  const before = text.slice(0, at)
  const after = text.slice(at)
  const head = before + (before && !/\s$/.test(before) ? ' ' : '') + tag + (/^\s/.test(after) ? '' : ' ')
  return { text: head + after, caret: head.length }
}

/** The n-th attachment removed: its mention goes, the later ones move down by one (their line in the list moved too). */
export function dropRefs(text: string, removed: readonly number[], files?: DraftFiles): string {
  return text.replace(new RegExp(' ?' + ATT_REF.source, 'g'), (m, kind, d: string) => {
    if (files && !boundRef(files, kind, d)) return m
    if (removed.includes(+d)) return ''
    const shift = removed.filter(n => n < +d).length
    return shift ? m.replace('№' + d, '№' + (+d - shift)) : m
  })
}
export const dropRef = (text: string, n: number) => dropRefs(text, [n])

/** Where each mention lies in the text: [start, end) and its number. */
export const refSpans = (text: string, files?: DraftFiles) =>
  [...text.matchAll(refs)].filter(m => !files || boundRef(files, m[1], m[2]))
    .map((m) => ({ start: m.index, end: m.index + m[0].length, n: +m[2] }))

/** Заменяем только метки в обычном тексте. Имя файла не должно интерпретироваться как Markdown. */
export function markMessageFiles(paths: string[], placed: Set<number>) {
  const visit = (node: Element) => {
    if (['code', 'pre', 'a', 'kbd'].includes(node.tagName)) return
    node.children = node.children.flatMap((child): ElementContent[] => {
      if (child.type === 'element') visit(child)
      if (child.type !== 'text' || !ATT_REF.test(child.value)) return [child]
      const parts: ElementContent[] = []
      let start = 0
      for (const ref of refSpans(child.value)) {
        const path = paths[ref.n - 1]
        if (!path || child.value.slice(ref.start, ref.end) !== attRef(ref.n, isImagePath(path))) continue
        if (start < ref.start) parts.push({ type: 'text', value: child.value.slice(start, ref.start) })
        parts.push({ type: 'element', tagName: 'span', properties: { attachment: ref.n }, children: [] })
        if (!isImagePath(path)) placed.add(ref.n)
        start = ref.end
      }
      if (start < child.value.length) parts.push({ type: 'text', value: child.value.slice(start) })
      return parts
    })
  }
  return (root: Root) => {
    for (const child of root.children) if (child.type === 'element') visit(child)
  }
}

/** A caret inside a mention moves out of it (a mention is one token): to the side it moved toward (`dir` < 0: left), else the nearer one. */
export function snapCaret(text: string, pos: number, dir = 0, files?: DraftFiles): number {
  const s = refSpans(text, files).find((r) => pos > r.start && pos < r.end)
  if (!s) return pos
  return (dir ? dir < 0 : pos - s.start < s.end - pos) ? s.start : s.end
}

/**
 * Backspace (`back`) / Delete over the selection [start, end): null when it touches no mention (the input deletes as
 * usual). Else a mention goes whole — a caret right after it (Backspace) or before it (Delete) takes all of it, a
 * selection that cuts into one widens to it — with one of the spaces around it, the later mentions renumbered;
 * `refs`: the numbers removed, their files leave the message too.
 */
export function deleteRefs(text: string, start: number, end: number, back: boolean, files?: DraftFiles): { text: string; caret: number; refs: number[] } | null {
  let a = start === end && back ? start - 1 : start
  let b = start === end && !back ? end + 1 : end
  const hit = refSpans(text, files).filter((r) => a < r.end && b > r.start)
  if (!hit.length) return null
  a = Math.min(a, hit[0].start)
  b = Math.max(b, hit[hit.length - 1].end)
  if (text[a - 1] === ' ' && (b === text.length || /\s/.test(text[b]))) a--
  else if (a === 0 && text[b] === ' ') b++
  const refs = [...new Set(hit.map((r) => r.n))].sort((x, y) => y - x)
  return { text: dropRefs(text.slice(0, a) + text.slice(b), refs, files), caret: a, refs }
}
