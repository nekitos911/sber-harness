type Mention = { kind: '@' | '/' | '$'; query: string; start: number; parent?: string }
const providerName = /^[\w-][\w.-]*(?:[: ][\w-][\w.-]*)*$/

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
  if (before.startsWith('/')) {
    const start = Math.max(before.lastIndexOf(' '), before.lastIndexOf('\t')) + 1
    const query = before.slice(start)
    if (start > 1 && /^[\w.:-]*$/.test(query)) {
      // Only normalize the lookup key. Positions refer to the unmodified draft.
      const parent = before.slice(1, start).replace(/[ \t]+/g, ' ').slice(0, -1)
      if (parent.length + query.length < 160 && providerName.test(parent)) return { kind: '/', parent, query, start }
    }
  }
  const match = /(?:^|\s)(@"([^"\r\n]*)|@([^\s@"]*)|\$([\w.:-]*))$/.exec(before)
  if (!match || inCode(before)) return null
  return { kind: match[4] != null ? '$' : '@', query: match[2] ?? match[3] ?? match[4], start: caret - match[1].length }
}

/** Replace the complete token, including the part to the right of the caret. */
export function mentionInsertion(text: string, caret: number, token: Mention, name: string) {
  const quoted = token.kind === '@' && /^@"(?:[^"\\\r\n]|\\.)*"/.exec(text.slice(token.start))
  const suffix = token.kind === '@' ? /^[^\s@"(),;!?]*/ : /^[\w.:-]*/
  const end = quoted ? token.start + quoted[0].length : caret + (suffix.exec(text.slice(caret))?.[0].length ?? 0)
  const value = token.kind === '@' ? fileMention(name) : token.parent ? name : token.kind + name
  if (/^[,;!?)\r\n]/.test(text.slice(end))) return { start: token.start, end, value }
  const spaces = /^[ \t]+/.exec(text.slice(end))?.[0] ?? ''
  return { start: token.start, end: end + spaces.length, value: value + (spaces || ' ') }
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

/** Command names already known to this profile and chat. No skills or cross-chat history. */
export function quickCommands(profile?: { compressCommand?: string | null; contextCommand?: string | null; tasksCommand?: string | null }, names?: string[]): ComposerCatalog {
  const commands: ComposerEntry[] = []
  for (const raw of [profile?.compressCommand, profile?.contextCommand, profile?.tasksCommand, ...(Array.isArray(names) ? names : [])]) {
    if (typeof raw !== 'string') continue
    const name = raw.replace(/^\//, '')
    if (name.length <= 160 && providerName.test(name)) commands.push({ name, source: 'provider' })
  }
  return { commands, skills: [] }
}

export function catalogEntries(catalog: ComposerCatalog, kind: '/' | '$', query: string, parent?: string) {
  const needle = query.toLowerCase()
  const path = parent ? parent.toLowerCase() + ' ' : ''
  const opsx = !path && kind === '/' && needle.startsWith('opsx:') ? needle.replace(':', '-') : ''
  const prefixMatch = path + needle
  const rows = new Map<string, ComposerEntry & { kind: '/' | '$'; more?: boolean }>()
  function add(list: ComposerEntry[], prefix: '/' | '$') {
    if (!Array.isArray(list)) return
    for (const entry of list) {
      const name = entry?.name
      const valid = prefix === '/' && entry?.source === 'provider' ? providerName : /^[\w.-]+(?::[\w.-]+)*$/
      if (typeof name !== 'string' || name.length > 160 || !valid.test(name)) continue
      if (path) {
        if (!name.toLowerCase().startsWith(prefixMatch)) continue
        const rest = name.slice(path.length)
        const word = rest.split(' ', 1)[0]
        const row = rows.get(word) ?? { name: word, source: entry.source, kind: prefix }
        if (word !== rest) row.more = true
        else row.description ??= entry.description
        rows.set(word, row)
      } else if ((name.toLowerCase().includes(needle) || opsx && prefix === '/' && name.startsWith(opsx)) && !rows.has(prefix + name)) {
        rows.set(prefix + name, { name, description: entry.description, source: entry.source, kind: prefix })
      }
    }
  }
  if (kind === '/') add(catalog.commands, '/')
  if (!path) {
    // Keep a full multi-word command searchable when its root isn't a matching entry.
    for (const [key, row] of rows) {
      if (key.startsWith('/opsx:') && rows.has(key.replace(':', '-'))) { rows.delete(key); continue }
      const space = row.name.indexOf(' ')
      if (space < 0) continue
      const root = rows.get('/' + row.name.slice(0, space))
      if (root) { root.more = true; rows.delete(key) }
    }
    add(catalog.skills, '$')
  }
  return Array.from(rows.values())
}

export const PROJECT_FILE = 'application/x-harness-project-file'

export function projectFileDrop(transfer: DataTransfer, cwd: string) {
  try {
    const file = JSON.parse(transfer.getData(PROJECT_FILE))
    if (file.cwd !== cwd || typeof file.path !== 'string' || /[\r\n\0]/.test(file.path)) return null
    return fileMention(file.path) + ' '
  } catch { return null }
}
