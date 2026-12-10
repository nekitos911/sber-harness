import type { Message } from '../types'

const timeout = 'Request timed out waiting for hook-execution-response'
const events = ['UserPromptSubmit', 'SessionStart', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd']
const annotation = /^Хук [^\r\n]{1,120} не ответил вовремя \(hook-execution-response\)(?:: (.+?))?\. Хуки задаются в ~\/\.gigacode\/settings\.json \(ключ hooks\) — проверьте тот, что срабатывает на каждый промпт \(UserPromptSubmit\) или на старте \(SessionStart\)\.$/mu

export interface HookDiagnostic {
  retrying: boolean
  source: string | null
  details: string
}

function rpcTimeout(text: string) {
  if (!text.startsWith('{') || text.length > 16_384) return null
  try {
    const value = JSON.parse(text)
    const error = value?.jsonrpc === '2.0' ? value.error : value
    if (error?.code !== -32603 || error.message !== 'Internal error' || error.data?.details !== timeout) return null
    return { event: events.find((name) => name === error.data.hookEvent) }
  } catch { return null }
}

export function hookDiagnostic(message: Pick<Message, 'kind' | 'from' | 'imported' | 'text'>, launcherId?: string | null): HookDiagnostic | null {
  if ((message.kind !== 'error' && message.kind !== 'system') || message.from != null || message.imported) return null
  const retrying = message.kind === 'system'
  const [head, stderr = ''] = message.text.split(/\r?\n\r?\nstderr:\r?\n/u, 2)
  const note = annotation.exec(retrying ? head.replace(/^⚠️? /u, '').replace(/ Повторяю ход на новом процессе агента\.$/u, '') :
    head.replace(/ Если он мешает только запускам из харнесса — agents\.[^\r\n]+\.userHooks: false отключит хуки в них\.$/u, ''))
  if (retrying && (!head.startsWith('⚠') || note?.index !== 0 || !head.endsWith(' Повторяю ход на новом процессе агента.'))) return null
  const first = head.split(/\r?\n/u, 1)[0].trim()
  const structured = retrying ? null : rpcTimeout(head.trim()) || (note ? rpcTimeout(stderr.trim()) || rpcTimeout(first) : null)
  if (!note && !structured && (retrying || first !== 'Internal error: ' + timeout)) return null

  // The stderr excerpt may contain arbitrary commands and credentials. Project only known diagnostic fields.
  const event = structured?.event ?? events.find((name) =>
    new RegExp('(?:^|\\W)hook(?:Event)?[\\s:=]+[\"\\x27]?' + name + '(?:\\W|$)', 'iu').test(note?.[1] ?? ''))
  const source = [launcherId === 'gigacode' ? 'GigaCode' : null, event].filter(Boolean).join(' · ') || null
  const details = structured
    ? JSON.stringify({ code: -32603, message: 'Internal error', data: { details: timeout, ...(event ? { hookEvent: event } : {}) } }, null, 2)
    : ['Событие: hook-execution-response', 'Причина: превышено время ожидания', event && 'Хук: ' + event].filter(Boolean).join('\n')
  return { retrying, source, details }
}
