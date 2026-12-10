import { RefreshCw } from 'lucide-react'
import { Button } from './controls'

export function RefreshButton({ busy, onClick, tip, compact = false }: { busy: boolean; onClick: () => void; tip: string; compact?: boolean }) {
  return (
    <Button size="sm" variant="ghost" busy={busy} icon={<RefreshCw />} tip={tip} onClick={onClick} aria-label={compact ? tip : undefined}>
      {!compact && (busy ? 'Обновление…' : 'Обновить')}
    </Button>
  )
}
