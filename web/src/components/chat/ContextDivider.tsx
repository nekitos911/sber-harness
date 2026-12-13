import { Minimize2 } from 'lucide-react'
import { compactionSummary, readContextCompaction, type ContextCommandResult } from './contextCompaction'

export function ContextCommandStatus({ id, result }: { id?: string; result: ContextCommandResult }) {
  const tokens = typeof result === 'object' ? result : null
  const automatic = !!tokens?.model
  return <div className={automatic ? 'chat-compacted msg-compaction' : 'chat-compacted'} data-mid={id}
    data-bubble={automatic ? undefined : true} role="note">
    {result === 'no-report' ? 'CLI не вернул данные о контексте' : <>
      <Minimize2 aria-hidden />
      {tokens ? <span>Контекст сокращён · <span className="num">{compactionSummary(tokens.before, tokens.after)}</span></span>
        : <span>Команда сжатия завершена</span>}
    </>}
  </div>
}

export function ContextDivider(result: NonNullable<ReturnType<typeof readContextCompaction>>) {
  return <ContextCommandStatus result={result} />
}
