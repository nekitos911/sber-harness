import { Minimize2 } from 'lucide-react'
import type { Session } from '../../types'
import { useCountdown } from '../../lib/live'
import { compressionActivity, compactionSummary, readContextCompaction, type ContextCommandResult } from './contextCompaction'

export function CompressionActivity({ session }: { session: Session }) {
  useCountdown(session.compression?.retryAt)
  return <span>{compressionActivity(session.compression)}</span>
}

export function ContextCommandStatus({ id, result }: { id?: string; result: ContextCommandResult }) {
  const tokens = typeof result === 'object' ? result : null
  const automatic = !!tokens?.model
  return <div className={automatic ? 'chat-compacted msg-compaction' : 'chat-compacted'} data-mid={id}
    data-bubble={automatic ? undefined : true} role="note">
    {result === 'no-report' ? 'CLI не вернул данные о контексте' : <>
      <Minimize2 aria-hidden />
      {tokens ? <span>Контекст сокращён · <span className="num">{compactionSummary(tokens.before, tokens.after)}</span>
        {tokens.attempts ? ` · повторов ${tokens.attempts}` : null}</span>
        : <span>Команда сжатия завершена</span>}
    </>}
  </div>
}

export function ContextDivider(result: NonNullable<ReturnType<typeof readContextCompaction>>) {
  return <ContextCommandStatus result={result} />
}
