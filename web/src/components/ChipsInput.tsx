import { useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'

/** Short string list as removable chips; Enter, comma or blur adds what was typed. */
export function ChipsInput({ values, onChange, label, example }: {
  values: string[]; onChange: (v: string[]) => void; label: string; example?: string
}) {
  const [v, setV] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const submit = useRef<HTMLButtonElement>(null)
  const add = () => {
    const next = [...new Set(v.split(',').map((x) => x.trim()).filter((x) => x && !values.includes(x)))]
    if (next.length) onChange([...values, ...next])
    setV('')
  }
  return (
    <div className={example ? 'chips chips-entry' : 'chips'}>
      {values.map((x) => (
        <span key={x} className="chip">
          <span>{x}</span>
          <button type="button" className="chip-x" aria-label={`Убрать ${x}`} onClick={() => onChange(values.filter((y) => y !== x))}><X /></button>
        </span>
      ))}
      <input
        ref={field}
        className={example ? 'input' : 'input input-inline'}
        placeholder={example ?? `+ ${label}`}
        aria-label={`Добавить ${label}`}
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => { if (!e.nativeEvent.isComposing && (e.key === 'Enter' || e.key === ',')) { e.preventDefault(); add() } }}
        onBlur={e => { if (!submit.current || e.relatedTarget !== submit.current) add() }}
      />
      {example && <button type="button" className="btn btn-sm" ref={submit} disabled={!v.trim()}
        aria-label={`Добавить ${label} в список`}
        onBlur={e => { if (e.relatedTarget !== field.current) add() }}
        onClick={() => { add(); field.current?.focus() }}><Plus aria-hidden />Добавить</button>}
    </div>
  )
}
