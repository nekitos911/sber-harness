import { useRef, useState } from 'react'
import { Check, ChevronDown, Folder, GitBranch, Globe } from 'lucide-react'
import { ComboList, Popover } from '../ui'

type Option = { value: string; label: string; detail?: string }

export function ScopePicker({ label, value, options, onChange }: {
  label: string; value: string; options: Option[]; onChange: (value: string) => void
}) {
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const current = options.find(o => o.value === value) ?? options[0]
  const Icon = label === 'Рабочее дерево' ? GitBranch : value ? Folder : Globe
  const close = () => setOpen(false)
  return <>
    <button ref={button} className="select-trigger scope-picker" type="button" aria-label={label}
      aria-haspopup="dialog" aria-expanded={open} aria-description={current.label} data-tip={current.detail || label}
      onClick={() => setOpen(v => !v)} onKeyDown={e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true) }
      }}>
      <Icon aria-hidden /><span className="select-value">{current.label}</span><ChevronDown className="select-chev" aria-hidden />
    </button>
    <Popover anchor={button} open={open} onClose={close} label={label} className="git-project-menu" matchWidth="exact">
      {open && <ComboList label={label} placeholder="Название или путь" items={options.map(o => ({
        key: o.value || 'root', text: o.label + ' ' + (o.detail || ''),
        node: <><span className="option-main" data-tip={o.detail}>
          <span className="option-label">{o.label}</span>
          {o.detail && <span className="git-path mono" dir="rtl"><bdi dir="ltr">{o.detail}</bdi></span>}
        </span>{value === o.value && <Check className="option-check" aria-label="Выбрано" />}</>,
        onSelect: () => { onChange(o.value); close(); button.current?.focus({ preventScroll: true }) },
      }))} />}
    </Popover>
  </>
}
