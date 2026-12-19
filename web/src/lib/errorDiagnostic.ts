import type { Message } from '../types'
import { obj, safeToolInput, safeToolText } from './toolRun.ts'

// Strip OSC links and CSI styling before redacting or classifying text.
const plain = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
const startupNotice = (s: string) => /^(?:⚠\s*)?Warning:\s*--experimental-acp is deprecated\b|^(?:\[perf\]\s*)?(?:acp agent\s+)?event loop stall\b/i.test(s.trim())

const LIMIT = 20_000
const sources: Record<string, string> = { gigacode: 'GigaCode', qwen: 'Qwen', claude: 'Claude', codex: 'Codex' }

const redactHeaders = (raw: string) => raw.replace(/(^|\r?\n)([\t ]*(?:proxy-authorization|authorization|set-cookie|cookie|x-api-key)[\t ]*:[\t ]*)[^\r\n]*/giu, '$1$2[скрыто]')
const bounded = (clean: string) => clean.length <= LIMIT ? clean : clean.slice(0, LIMIT) + '\n… вывод сокращён'

export function diagnosticText(raw: string): string {
  return bounded(safeToolText(redactHeaders(plain(raw))))
}

function safeJson(value: Record<string, unknown>) {
  const clean: unknown = JSON.parse(safeToolInput(value))
  return JSON.stringify(clean, (_key, field) => typeof field === 'string' ? safeToolText(redactHeaders(plain(field))) : field, 2)
}

function jsonObject(raw: string) {
  if (!raw.trimStart().startsWith('{') || raw.length > LIMIT) return null
  try {
    const value = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? obj(value) : null
  } catch { return null }
}

const missingLauncher = /^(?:Не удалось запустить агента:\s*)?Лаунчер GigaCode не найден:/iu

// Only coalesce identical adjacent records. A timestamp or a turn alone is not an attempt ID.
export function groupLauncherErrors(list: Message[], reviewSince: number | null = null): Message[] {
  let grouped: Message[] | undefined
  for (let i = 0; i < list.length; i++) {
    const first = list[i]
    // Keep the original warning in diagnostics without presenting an old turn
    // as a new failure after the user has completed reconciliation.
    if (first.kind === 'system' && first.systemInfo === 'operation-review' && !first.text.startsWith('⚠') &&
        (reviewSince === null || first.at < reviewSince) && !first.action && !first.link && !first.options?.length) {
      grouped ??= list.slice(0, i)
      continue
    }
    if (first.kind === 'error' && !first.action && !first.link && missingLauncher.test(first.text)) {
      const start = i
      while (i + 1 < list.length) {
        const next = list[i + 1]
        if (next.kind !== 'error' || next.action || next.link || next.sessionId !== first.sessionId || next.text !== first.text) break
        i++
      }
      if (i > start) {
        grouped ??= list.slice(0, start)
        const records = list.slice(start, i + 1)
        const log = records.map(m => `${new Date(m.at).toLocaleString('ru-RU')} · ${m.id}`).join('\n')
        grouped.push({ ...list[i], text: first.text + '\n\nЗаписей об ошибке: ' + records.length + '\n' + log })
        continue
      }
    }
    grouped?.push(first)
  }
  return grouped ?? list
}

export function errorDiagnostic(message: Pick<Message, 'text' | 'at'>, launcherId?: string | null, warning = false) {
  const [head, ...stderrParts] = plain(message.text).split(/\r?\n\r?\nstderr:\r?\n/u)
  const stderr = stderrParts.join('\n\nstderr:\n').trim()
  const parsed = jsonObject(head)
  const parsedStderr = jsonObject(stderr)
  const [first, ...rest] = head.trim().split(/\r?\n/u)
  const firstFailure = !warning && startupNotice(first) ? [...rest, ...stderr.split(/\r?\n/u)].find(line => line.trim() && !startupNotice(line)) : first
  const reported = obj(parsed?.error).message ?? parsed?.message
  const missing = missingLauncher.test(first)
  const fallback = warning ? 'Предупреждение агента' : parsed ? 'Агент сообщил об ошибке' : 'Причина сбоя не указана в логе'
  const reason = typeof reported === 'string' && reported.trim() ? reported : !parsed && firstFailure
  const summary = missing ? 'GigaCode не найден' : diagnosticText(reason || fallback)
  const details = missing || parsed || stderr || startupNotice(first) || rest.some((line) => line.trim())
    ? bounded([
      parsed ? safeJson(parsed) : diagnosticText(head.trim()),
      stderr && ('stderr:\n' + (parsedStderr ? safeJson(parsedStderr) : diagnosticText(stderr))),
    ].filter(Boolean).join('\n\n'))
    : null
  const source = launcherId && Object.hasOwn(sources, launcherId) ? sources[launcherId] : null
  const at = Number.isFinite(message.at) && message.at > 0 ? new Date(message.at) : null
  const metadata = at && !Number.isNaN(at.valueOf()) ? at.toLocaleString('ru-RU') : undefined
  return { summary, details, metadata, source }
}
