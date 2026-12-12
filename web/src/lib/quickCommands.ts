import { containingWorktree, wtKey } from './workContext.ts'

export interface QuickCommand {
  id: string
  label: string
  action: 'terminal' | 'agent'
  text: string
  immediate: boolean
  projectId: string | null
}

export function quickProject(cwd: string, projects: { id: string; path: string }[],
  trees: Record<string, { path: string; orphan?: boolean }[]>, fallback: string | null) {
  const roots = projects.flatMap(p => [
    ...(trees[p.id] ?? []).filter(tree => !tree.orphan).map(tree => ({ path: tree.path, id: p.id })),
    p,
  ])
  const root = containingWorktree(cwd, roots.map(r => r.path))
  if (root) return roots.find(r => wtKey(r.path) === wtKey(root))?.id ?? null
  return projects.some(p => p.id === fallback) ? fallback : null
}

export function visibleCommands(commands: QuickCommand[], projectId: string | null) {
  return commands.filter(c => c.projectId === null || c.projectId === projectId)
}

export function commandIssue(c: QuickCommand) {
  if (!c.label.trim() || !c.text.trim()) return 'Заполните метку и текст.'
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(c.label)) return 'Метка должна занимать одну строку.'
  if (/[\u202a-\u202e\u2066-\u2069]/u.test(c.label + c.text)) return 'Удалите скрытые символы направления текста.'
  if (c.action === 'terminal') {
    // PTY receives keystrokes, including Enter, Ctrl+C and escape sequences.
    if (/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/u.test(c.text))
      return 'Уберите табуляцию и управляющие символы из команды.'
    if (!c.immediate && /[\r\n]/u.test(c.text))
      return 'Для вставки без запуска оставьте одну строку без переноса в конце.'
  }
  return null
}

export function terminalInput(c: QuickCommand) {
  if (c.action !== 'terminal' || commandIssue(c)) throw new Error('Недопустимый ввод терминала')
  return c.immediate ? c.text.replace(/\r\n?|\n/g, '\r').replace(/\r+$/, '') + '\r' : c.text
}

export function readQuickCommands(raw: string | null): QuickCommand[] {
  const entries: unknown = JSON.parse(raw ?? '[]')
  const ids = new Set<string>()
  if (!Array.isArray(entries)) throw new Error('Некорректный список команд')
  for (const c of entries) {
    if (!c || typeof c.id !== 'string' || !c.id || ids.has(c.id) || typeof c.label !== 'string' ||
      typeof c.text !== 'string' || typeof c.immediate !== 'boolean' || !['terminal', 'agent'].includes(c.action) ||
      !(c.projectId === null || (typeof c.projectId === 'string' && c.projectId)) || commandIssue(c))
      throw new Error('Некорректная быстрая команда')
    ids.add(c.id)
  }
  return entries
}
