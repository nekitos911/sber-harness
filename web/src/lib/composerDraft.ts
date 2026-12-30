import type { MessageReply } from '../types'

export function sameReply(a: MessageReply | null, b: MessageReply | null) {
  if (!a || !b) return a === b
  return a.id === b.id && a.author === b.author && a.turn === b.turn && a.text === b.text && !!a.excerpt === !!b.excerpt
}

type Draft = { text: string; files: readonly { path: string }[]; reply: MessageReply | null }

export function sameDraftBody(before: Draft, after: Draft) {
  return before.text === after.text && before.files.length === after.files.length &&
    before.files.every((file, i) => file.path === after.files[i].path)
}

export function separateQueueDraft(current: Draft, incoming: Draft) {
  return !!(current.text || current.files.length || current.reply) && !sameReply(current.reply, incoming.reply)
}

// Пока сохраняется большая вставка, можно поменять цитату или файл, не меняя текст поля.
export function sameComposerDraft(before: Draft, after: Draft) {
  return sameDraftBody(before, after) && sameReply(before.reply, after.reply)
}
