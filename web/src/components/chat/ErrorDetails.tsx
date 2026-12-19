import { Copy } from 'lucide-react'
import { toast } from '../../store'
import { Button } from '../ui'

export function ErrorDetails({ text, metadata, source, warning, label = 'Подробности' }: { text: string | null; metadata?: string; source?: string | null; warning?: boolean; label?: string }) {
  if (!text) return null
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      toast('Подробности скопированы', 'ok')
    } catch { toast('Буфер обмена недоступен', 'error') }
  }
  return <details className="error-details chat-failure-details">
    <summary>{source && <b>{source}</b>}{' '}{label}</summary>
    <pre tabIndex={0} aria-label={warning ? 'Подробности предупреждения' : 'Подробности ошибки'}>{text}</pre>
    <div className="error-details-footer">
      {metadata && <span>{metadata}</span>}
      <Button size="sm" variant="ghost" icon={<Copy />} onClick={() => void copy()}>Копировать подробности</Button>
    </div>
  </details>
}
