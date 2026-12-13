import { ChevronDown, Minimize2 } from 'lucide-react'
import { compactionSummary, readContextCompaction, type ContextCommandResult } from './contextCompaction'

const exact = new Intl.NumberFormat('ru-RU')

export function ContextCommandStatus({ id, result }: { id: string; result: ContextCommandResult }) {
  const tokens = typeof result === 'object' ? result : null
  return <div className="chat-compacted" data-mid={id} data-bubble role="note">
    {result === 'no-report' ? 'CLI не вернул данные о контексте' : <>
      <Minimize2 aria-hidden />
      {tokens ? <span>Контекст сокращён · <span className="num">{compactionSummary(tokens.before, tokens.after)}</span></span>
        : <span>Команда сжатия завершена</span>}
    </>}
  </div>
}

export function ContextDivider({ model, before, after }: NonNullable<ReturnType<typeof readContextCompaction>>) {
  return (
    <details className="msg-compaction">
      <summary>
        <span className="msg-compaction-label">
          <span>Контекст сокращён</span>
          <span className="msg-compaction-value">
            <span className="msg-compaction-tokens num">{compactionSummary(before, after)}</span>
            <ChevronDown aria-hidden />
          </span>
        </span>
      </summary>
      <dl>
        <div><dt>Модель</dt><dd>{model}</dd></div>
        <div><dt>Токенов до сжатия</dt><dd className="num">{exact.format(before)}</dd></div>
        <div><dt>Токенов после сжатия</dt><dd className="num">{exact.format(after)}</dd></div>
      </dl>
    </details>
  )
}
