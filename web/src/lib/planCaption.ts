/** First complete sentence or a short line. Dots within paths and versions stay intact. */
export function planHeadline(text: string) {
  const line = text.trim().split(/\r?\n/, 1)[0].replace(/\s+/g, ' ')
  const title = line.split(/(?<=[.!?])\s+|\s+(?:in worktree|в рабочем дереве)\s+plan-[\da-f]{6}-/i, 1)[0] || line
  if (title.length <= 90) return title
  const cut = title.lastIndexOf(' ', 89)
  return title.slice(0, cut > 40 ? cut : 89).trimEnd() + '…'
}

/** A short activity title for the result. The original assignment remains available in the disclosure. */
export function stepCaption(title: string, role?: string) {
  const text = title.trim()
  if (/^(?:independent\s+)?(?:read[- ]only\s+)?(?:code\s+)?review\b/i.test(text)) return 'Независимое ревью'
  if (/^(?:verification only|verify only|run (?:the )?tests)\b/i.test(text)) return 'Проверка результата'
  const short = text.split(/(?:[,\s]+(?:in (?:the )?worktree|в рабочем дереве)(?=\s|$)|[a-z]:[\\/]|(?:^|\s)\/(?:home|Users|tmp|var)\/)/i, 1)[0].trim()
  return short && short.length <= 78 ? planHeadline(short) : role || planHeadline(short || text)
}

/** The repository is already the primary label. Preserve other identifiers, filenames and paths. */
export function planCaption(text: string, primary: string, repository?: string) {
  if (!repository || primary !== repository || !text) return text
  const escaped = repository.replace(/[.*+?^${}()[\]\\]/g, '\\$&')
  const identifier = String.raw`[\p{L}\p{M}\p{N}_.\\/%-]`
  const name = new RegExp('(?<!' + identifier + ')' + escaped + '(?!' + identifier + ')', 'giu')
  const trailing = new RegExp('\\s+(?:для|из|в|на)\\s+' + escaped + '$', 'iu')
  const cleaned = text.replace(trailing, '').replace(name, '')
  if (cleaned === text) return text
  return cleaned.replace(/([·—–:;,])\s*[·—–:;,]\s*/gu, '$1 ').replace(/\s+([,;:])/gu, '$1').replace(/^[\s:;,·—–-]+|[\s:;,·—–-]+$/gu, '').replace(/\s{2,}/gu, ' ').trim()
}
