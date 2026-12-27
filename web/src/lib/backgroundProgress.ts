import type { BackgroundShell } from '../types'
import { plural } from './format.ts'
import { backgroundActivityRunning, clock } from './overview.ts'
import { mavenFileLog, mavenSetup, projectLogName, shellResultNotice } from '../../../server/command-tools.js'

// Display only. These provider notices are prose, not process receipts.
export function shellNotices(text: string) {
  if (!text.startsWith('Background shell "') || /(?:^|\n)\s*(?:```|~~~)/.test(text)) return null
  const headers = [...text.matchAll(/(?:^|(?<=[.!?…\s]))Background shell "([^\r\n]{1,512}?)" (failed|completed)\./g)]
  if (headers[0]?.index !== 0) return null
  return headers.map((header, i) => ({
    command: header[1],
    status: header[2] === 'failed' ? 'failed' as const
      : shellResultNotice({ command: header[1], state: 'completed' }) ? 'unknown' as const : 'completed' as const,
    text: text.slice(header.index + header[0].length, headers[i + 1]?.index).trim(),
  }))
}

/** Process checks come from the watcher. Log activity alone cannot prove liveness or success. */
export function commandOutput(shell: BackgroundShell, connected: boolean, now: number) {
  const active = shell.state === 'running'
  const verifiedAt = shell.verifiedAt ?? null
  const live = connected && !shell.goneAt && backgroundActivityRunning({ verifiedAt }, now)
  const since = (time: number) => clock(now - time) + ' назад'
  const check = !active ? '' : !connected ? 'Нет связи с Harness'
    : live && verifiedAt ? (shell.canStop === false ? 'Процесс активен · проверено ' : 'Процесс подтверждён ') + since(verifiedAt)
      : 'Выполнение не подтверждено'
  const build = shell.buildProgress
  const lines = [build?.lines?.join('\n'), shell.tail?.trim()].filter(Boolean).join('\n').slice(-4000)
  const at = Math.max(build?.lines?.length ? build.updatedAt : 0, shell.outputAt ?? 0)
  const maven = mavenSetup(shell.command)?.command
  const redirect = !lines && (maven ?? shell.command)?.match(/^[^|&<>\r\n]+\s+>\s*(?:"([^"]+)"|(\S+))(?:\s+2>&1)?\s*$/)
  const file = redirect && (redirect[1] ?? redirect[2])
  const log = file ? projectLogName(maven ? file.split(/[\\/]/).at(-1) : file) : mavenFileLog(maven)?.name
  const note = !active ? '' : log ? 'Вывод перенаправлен в ' + log
    : !lines ? 'Вывода пока нет' : at ? 'Вывод обновлён ' + since(at) : 'Последний вывод'
  const n = (value: number, a: string, b: string, c: string) => value + ' ' + plural(value, a, b, c)
  const count = !build ? '' : build.partial ? 'Фрагмент журнала' : [
    build.tests != null && n(build.tests, 'тест', 'теста', 'тестов'),
    build.failed && n(build.failed, 'падение', 'падения', 'падений'),
    build.errors && n(build.errors, 'ошибка', 'ошибки', 'ошибок'),
    build.skipped && n(build.skipped, 'пропуск', 'пропуска', 'пропусков'),
  ].filter(Boolean).join(' · ')
  return { lines, check, note, count }
}
