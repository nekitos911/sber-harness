import { useId, useRef, useState } from 'react'
import { ChevronDown, ListPlus } from 'lucide-react'
import { Button, Checkbox, Popover, Textarea } from '../ui'
import { toggleWorkArea } from './projectSettings'
import './workArea.css'

export const workAreaHelp = 'Агент учитывает вашу роль, если вы не уточнили задачу. Прямая просьба важнее. Например, даже если вы выбрали аналитику, по просьбе «Напиши автотест» агент займётся тестом. Сама настройка не изменится.'

const examples = [
  ['Аналитика', 'Требования, сценарии и критерии приёмки'],
  ['Тестирование', 'Проверка сценариев, автотесты и поиск дефектов'],
  ['Бэкенд', 'API, логика сервисов, данные и серверные тесты'],
  ['Фронтенд', 'Интерфейс, работа с API и клиентские тесты'],
  ['Мобильная разработка', 'Экраны приложений, навигация и работа на устройствах'],
  ['Данные', 'SQL, качество данных, отчёты и метрики'],
  ['Дизайн', 'Пользовательские сценарии, макеты и доступность'],
  ['Инфраструктура', 'Сборка, конфигурация и развёртывание'],
  ['Документация', 'Инструкции, примеры и описание изменений'],
  ['Управление продуктом', 'Цели, приоритеты и обратная связь пользователей'],
]

export function WorkAreaEditor({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const hint = useId()
  const lines = value.split('\n')
  return <div className="work-area-editor">
    <p id={hint}>Необязательно. Опишите свою роль или выберите одно или несколько направлений.</p>
    <Textarea rows={3} maxLength={1000} aria-label="Моя зона работы" aria-describedby={hint}
      placeholder="Например, я системный аналитик. Описываю требования и проверяю договорённости по API."
      value={value} onChange={event => onChange(event.target.value)} />
    <div className="work-area-tools">
      <Button ref={button} size="sm" icon={<ListPlus />} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen(!open)}>Выбрать направления <ChevronDown aria-hidden /></Button>
      <span className="num">{value.length} / 1000</span>
    </div>
    <Popover anchor={button} open={open} onClose={() => setOpen(false)} label="Направления работы" className="work-area-examples">
      {examples.map(([label, hint]) => {
        const example = label + ' — ' + hint.replace(/^[А-Я]/, first => first.toLowerCase()) + '.'
        const next = toggleWorkArea(value, example)
        return <Checkbox key={label} checked={lines.includes(example)} disabled={next === value} onChange={() => onChange(next)}>
          {label}<small aria-hidden>{hint}</small>
        </Checkbox>
      })}
      <div className="work-area-done">
        <span className="num">{value.length} / 1000</span>
        <Button size="sm" onClick={() => { setOpen(false); button.current?.focus() }}>Готово</Button>
      </div>
    </Popover>
  </div>
}
