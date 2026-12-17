// Display only. Never infer the exit status or open a path from tool output.
export function commandPreview(text: string, failed: boolean): string | null {
  if (!text.startsWith('Tool output was too large and has been truncated.')) return null
  const marker = 'Truncated part of the output:'
  const at = text.indexOf(marker)
  const body = at < 0 ? '' : text.slice(at + marker.length).trimStart()
  const start = /^Command:/.test(body) ? /^Output:[ \t]*/m.exec(body) : null
  const visible = start ? body.slice(start.index + start[0].length) : /^Command:/.test(body) ? '' : body
  const lines = visible.split(/\r?\n/).filter(line => line.trim() && !/^(?:Error|Signal|Process Group PGID): \(none\)$/.test(line))
  const errors = failed ? lines.filter(line => /^\s*(?:\[ERROR\]|error:|Caused by:|Exception in thread|BUILD FAILURE)/i.test(line)) : []
  const excerpt = (errors.length ? errors.slice(0, 10) : lines.slice(-12)).map(line => line.slice(0, 480)).join('\n')
  return excerpt || (failed ? 'В доступной части нет подробностей ошибки.' : 'В доступной части нет строк вывода.')
}
