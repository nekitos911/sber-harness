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

/** A gap between observations is not a terminal result, even if the last log line looks final. */
export function shellObservation(shell: BackgroundShell, connected: boolean, now: number) {
  if (shell.state !== 'running') return null
  if (!connected) return { live: false, label: 'Нет связи', check: 'Нет связи с Harness' }
  if (shell.goneAt != null) return { live: false, label: 'Ждём итог', check: 'Процесс не найден. Ждём итог команды.' }
  const verifiedAt = shell.verifiedAt ?? null
  if (verifiedAt === null || !backgroundActivityRunning({ verifiedAt }, now)) {
    return { live: false, label: 'Уточняем статус', check: 'Выполнение пока не подтверждено. Проверим снова автоматически.' }
  }
  const check = shell.canStop === false ? 'Процесс активен · проверено ' : 'Процесс подтверждён '
  return { live: true, label: 'В фоне', check: check + clock(now - verifiedAt) + ' назад' }
}

export function pendingShellSummary(shells: BackgroundShell[], connected: boolean, now: number) {
  let verified = 0, waiting = 0, waitingLabel = ''
  for (const shell of shells) {
    const observation = shellObservation(shell, connected, now)
    if (!observation) continue
    if (observation.live) verified++
    else {
      waiting++
      waitingLabel = waitingLabel && waitingLabel !== observation.label ? 'Уточняем статус' : observation.label
    }
  }
  return { verified, waiting, waitingLabel }
}

export function commandOutput(shell: BackgroundShell, connected: boolean, now: number) {
  const active = shell.state === 'running'
  const since = (time: number) => clock(now - time) + ' назад'
  const check = shellObservation(shell, connected, now)?.check ?? ''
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
