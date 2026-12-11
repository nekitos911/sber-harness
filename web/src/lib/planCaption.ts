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
