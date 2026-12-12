type Mention = { kind: '@' | '/' | '$'; query: string; start: number }

function inCode(before: string) {
  const line = before.slice(before.lastIndexOf('\n') + 1)
  if (/^\s*>/.test(line)) return true
  let fence = ''
  for (const match of before.matchAll(/^ {0,3}(\x60{3,}|~{3,})/gm)) {
    if (!fence) fence = match[1]
    else if (match[1].startsWith(fence)) fence = ''
  }
  if (fence) return true
  let inline = ''
  for (const [mark] of line.matchAll(/(?<!\\)\x60+/g)) {
    if (!inline || inline === mark) inline = inline ? '' : mark
  }
  return !!inline
}

/** Slash is a command only at the beginning. File and skill names start a word. */
export function tokenAt(text: string, caret: number): Mention | null {
  if (caret < 1 || caret > text.length) return null
  const before = text.slice(0, caret)
  if (/^\/[\w.:-]*$/.test(before)) return { kind: '/', query: before.slice(1), start: 0 }
  const match = /(?:^|\s)(@"([^"\r\n]*)|@([^\s@"]*)|\$([\w.:-]*))$/.exec(before)
  if (!match || inCode(before)) return null
  return { kind: match[4] != null ? '$' : '@', query: match[2] ?? match[3] ?? match[4], start: caret - match[1].length }
}

/** Replace the complete token, including the part to the right of the caret. */
export function mentionInsertion(text: string, caret: number, token: Mention, name: string) {
  const quoted = token.kind === '@' && /^@"(?:[^"\\\r\n]|\\.)*"/.exec(text.slice(token.start))
  const suffix = token.kind === '@' ? /^[^\s@"(),;!?]*/ : /^[\w.:-]*/
  let end = quoted ? token.start + quoted[0].length : caret + (suffix.exec(text.slice(caret))?.[0].length ?? 0)
  const value = token.kind === '@' ? fileMention(name) : token.kind + name
  if (/^[,;!?)\r\n]/.test(text.slice(end))) return { start: token.start, end, value }
  if (text[end] === ' ') end++
  return { start: token.start, end, value: value + ' ' }
}

export function fileMention(path: string) {
  return '@' + (/[\s"@]/.test(path) ? JSON.stringify(path) : path)
}

export interface ComposerEntry {
  name: string
  description?: string
  source: 'provider' | 'project' | 'profile' | 'user' | 'plugin'
}

export type ComposerCatalog = { commands: ComposerEntry[]; skills: ComposerEntry[] }

export function catalogEntries(catalog: ComposerCatalog, kind: '/' | '$', query: string) {
  const needle = query.toLowerCase()
  const seen = new Set<string>()
  const rows: (ComposerEntry & { kind: '/' | '$' })[] = []
  function add(list: ComposerEntry[], prefix: '/' | '$') {
    if (!Array.isArray(list)) return
    for (const entry of list) {
      const name = entry?.name
      const valid = prefix === '/' && entry?.source === 'provider' ? /^[\w-][\w.-]*(?:[: ][\w-][\w.-]*)*$/ : /^[\w.-]+(?::[\w.-]+)*$/
      if (typeof name !== 'string' || name.length > 160 || !valid.test(name) ||
          !name.toLowerCase().includes(needle) || seen.has(prefix + name)) continue
      seen.add(prefix + name)
      rows.push({ name, description: entry.description, source: entry.source, kind: prefix })
    }
  }
  if (kind === '/') add(catalog.commands, '/')
  add(catalog.skills, '$')
  return rows
}

export const PROJECT_FILE = 'application/x-harness-project-file'

export function projectFileDrop(transfer: DataTransfer, cwd: string) {
  try {
    const file = JSON.parse(transfer.getData(PROJECT_FILE))
    if (file.cwd !== cwd || typeof file.path !== 'string' || /[\r\n\0]/.test(file.path)) return null
    return fileMention(file.path) + ' '
  } catch { return null }
}
