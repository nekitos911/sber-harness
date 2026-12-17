import { commandOutput } from '../../lib/backgroundProgress'
import { useStore } from '../../store'
import { useElapsed } from '../../lib/live'
import { safeToolText } from '../../lib/toolRun'
import type { BackgroundShell } from '../../types'

/** Separate the last output and the last process check, even while the log is quiet. */
export function BackgroundOutput({ shell }: { shell: BackgroundShell }) {
  const connected = useStore(st => st.conn === 'open')
  useElapsed(shell.startedAt, shell.state === 'running')
  const { count, lines, check, note } = commandOutput(shell, connected, Date.now())
  if (!lines && !check && !count) return null
  return <section className="build-log" aria-label="Вывод фоновой команды">
    <div className="build-log-meta">
      {count && <strong className="num">{count}</strong>}
      {note && <span>{note}</span>}
      {check && <span>{check}</span>}
    </div>
    {lines && <pre tabIndex={0} className="chat-command-output" aria-label="Последние строки вывода">{safeToolText(lines)}</pre>}
  </section>
}
