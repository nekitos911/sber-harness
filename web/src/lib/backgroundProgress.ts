import type { BackgroundShell } from '../types'
import { plural } from './format.ts'
import { backgroundActivityRunning, clock } from './overview.ts'
import { projectLogName } from '../../../server/command-tools.js'

/** Process checks come from the watcher. Log activity alone cannot prove liveness or success. */
export function commandOutput(shell: BackgroundShell, connected: boolean, now: number) {
  const active = shell.state === 'running'
  const verifiedAt = shell.verifiedAt ?? null
  const live = connected && !shell.goneAt && backgroundActivityRunning({ verifiedAt }, now)
  const since = (time: number) => clock(now - time) + ' назад'
  const check = !active ? '' : !connected ? 'Нет связи с Harness'
    : live && verifiedAt ? 'Процесс подтверждён ' + since(verifiedAt) : 'Выполнение не подтверждено'
  const build = shell.buildProgress
  const lines = [build?.lines?.join('\n'), shell.tail?.trim()].filter(Boolean).join('\n').slice(-4000)
  const at = Math.max(build?.lines?.length ? build.updatedAt : 0, shell.outputAt ?? 0)
  const redirect = !lines && shell.command?.match(/^[^|&<>\r\n]+\s+>\s*(?:"([^"]+)"|(\S+))(?:\s+2>&1)?\s*$/)
  const log = redirect && projectLogName(redirect[1] ?? redirect[2])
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
