import { ChevronDown } from 'lucide-react'
import { compactionSummary, readContextCompaction } from './contextCompaction'

const exact = new Intl.NumberFormat('ru-RU')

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
