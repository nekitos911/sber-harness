import { Copy } from 'lucide-react'
import { toast } from '../../store'
import { Button } from '../ui'

export function ErrorDetails({ text, metadata }: { text: string | null; metadata?: string }) {
  if (!text) return null
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      toast('Подробности скопированы', 'ok')
    } catch { toast('Буфер обмена недоступен', 'error') }
  }
  return <details className="error-details chat-failure-details">
    <summary>Подробности</summary>
    {metadata && <div className="error-details-meta">{metadata}</div>}
    <pre tabIndex={0} aria-label="Подробности ошибки">{text}</pre>
    <Button size="sm" variant="ghost" icon={<Copy />} onClick={() => void copy()}>Копировать подробности</Button>
  </details>
}
