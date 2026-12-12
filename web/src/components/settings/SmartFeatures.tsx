import { useContext } from 'react'
import { ChartNoAxesColumn, TrendingUp } from 'lucide-react'
import type { SmartFeatures } from '../../types'
import { Button, Checkbox, Disclosure } from '../ui'
import { SaveError, SaveErrors } from './Row'
import './smartFeatures.css'

const features = [
  { key: 'context', label: 'Контекст запроса', cost: 'Небольшой расход',
    hint: 'Краткая сводка и поиск по текущему чату помогают продолжить начатую работу.' },
  { key: 'skills', label: 'Подбор навыков', cost: 'Зависит от длины инструкций',
    hint: 'Агент автоматически подбирает навыки для задачи и читает их инструкции.' },
  { key: 'followThrough', label: 'Дополнительный ход', cost: 'Расход может быть высоким',
    hint: 'Если план не завершён, Harness может автоматически дать агенту ещё один ход.' },
  { key: 'advice', label: 'Подсказки агенту', cost: 'Небольшой расход',
    hint: 'Короткие советы помогают разобрать повторную ошибку или разделить изменения на коммиты.' },
] as const

type Props = { value: SmartFeatures; onChange: (patch: SmartFeatures) => void; compact?: boolean }

export function SmartFeatureOptions({ value, onChange, compact }: Props) {
  const errors = useContext(SaveErrors)
  const enabled = features.filter(({ key }) => value[key] !== false).length
  const all = (checked: boolean) => onChange(Object.fromEntries(features.map(({ key }) => [key, checked])))
  const warning = <span className="smart-token-note"><ChartNoAxesColumn aria-hidden />Расход токенов может вырасти.</span>
  const choices = <div className={compact ? 'smart-options' : 'smart-options set-rows'} role="group" aria-label="Умные функции">
    {features.map(({ key, label, cost, hint }) => {
      const error = errors.find(edit => edit.path.join('.') === 'orchestration.smartFeatures.' + key)
      return <div key={key} className="smart-option" aria-label={label} role="group">
        <Checkbox checked={value[key] !== false} onChange={checked => onChange({ [key]: checked })}>
          <span className="smart-option-name">{label}
            <span className="smart-cost" data-extra-turn={key === 'followThrough' || undefined}>
              {key === 'followThrough' && <TrendingUp aria-hidden />}{cost}
            </span>
          </span>
          <span className="smart-option-hint">{hint}</span>
        </Checkbox>
        {error && <SaveError edit={error} />}
      </div>
    })}
  </div>
  const actions = <div className="smart-actions" role="group" aria-label="Все умные функции">
    <Button size="sm" variant="ghost" disabled={enabled === features.length} onClick={() => all(true)}>Включить все</Button>
    <Button size="sm" variant="ghost" disabled={!enabled} onClick={() => all(false)}>Отключить все</Button>
  </div>

  if (compact) return <Disclosure className="smart-setup" actions={actions} summary={<>
    <span className="smart-summary"><strong>Умные функции</strong>{warning}</span>
    <span className="smart-count">Включено {enabled} из {features.length}</span>
  </>}>
    {choices}
  </Disclosure>

  return <section className="settings-section smart-settings" id="set-smart-features"
    data-search="умные функции токены расход затраты контекст навыки автоматическое продолжение дополнительный ход напоминать о незавершённых шагах подсказки">
    <h2>Умные функции</h2>
    {actions}
    <p className="settings-section-note">{warning}</p>
    {choices}
    <p className="settings-section-note">Команды и навыки доступны вручную. Права, обязательные проверки и приёмка не меняются.</p>
  </section>
}
