import type { Settings } from '../../types'
import { Select } from '../ui'
import { Row } from './Row'

type Preferences = NonNullable<Settings['orchestration']>
type Props = { form: Settings; update: (next: Settings) => void }

const choices = (current: number) => [...new Set([1, 2, 3, 4, 6, 8, 12, 20, 50, current])].sort((a, b) => a - b)
  .map((value) => ({ value: String(value), label: String(value) }))

export function OrchestrationPreferences({ form, update }: Props) {
  const value = form.orchestration ?? {}
  const set = (patch: Partial<Preferences>) => update({ ...form, orchestration: { ...value, ...patch } })
  const solo = value.strategy === 'solo'
  return <section className="settings-section">
    <h2>Оркестрация</h2>
    <div className="set-rows">
      <Row label="Стратегия выполнения" hint="Один агент ограничивает параллельность задачи. Командная работа предпочитает независимые узлы плана, когда это полезно.">
        <Select label="Стратегия выполнения" value={value.strategy ?? 'adaptive'} onChange={(strategy) => set({ strategy })} options={[
          { value: 'adaptive', label: 'Адаптивная' }, { value: 'solo', label: 'Один агент' }, { value: 'team', label: 'Командная работа' },
        ]} />
      </Row>
      <Row label="Глубина выполнения" hint="Риск задачи и обязательные проверки могут повысить глубину.">
        <Select label="Глубина выполнения" value={value.depthPreference ?? 'auto'} onChange={(depthPreference) => set({ depthPreference })} options={[
          { value: 'auto', label: 'Автоматически' }, { value: 'fast', label: 'Быстрая' }, { value: 'standard', label: 'Стандартная' }, { value: 'thorough', label: 'Тщательная' },
        ]} />
      </Row>
      <Row label="Независимое ревью" hint="Обязательное ревью задачи или проекта сохраняется во всех режимах.">
        <Select label="Независимое ревью" value={value.reviewPreference ?? 'auto'} onChange={(reviewPreference) => set({ reviewPreference })} options={[
          { value: 'auto', label: 'По сложности и риску' }, { value: 'substantial', label: 'Существенные изменения' }, { value: 'requested', label: 'По запросу, если допустимо' },
        ]} />
      </Row>
      <Row label="Активных исполнителей одновременно" hint="Общий предел рабочих ходов Harness, включая проверяющих. Прогретые процессы в простое свободны.">
        <Select label="Активных исполнителей одновременно" value={String(value.maxActiveWorkers ?? 4)} options={choices(value.maxActiveWorkers ?? 4)}
          onChange={(n) => set({ maxActiveWorkers: Number(n) })} />
      </Row>
      <Row label="Исполнителей на одну задачу" hint={solo ? 'В режиме одного агента выполняется один рабочий ход задачи за раз.' : 'Общий предел также применяется.'}>
        <Select label="Исполнителей на одну задачу" value={String(solo ? 1 : value.maxWorkersPerTask ?? 3)} options={choices(value.maxWorkersPerTask ?? 3)}
          onChange={(n) => set({ maxWorkersPerTask: Number(n) })} disabled={solo} />
      </Row>
    </div>
  </section>
}
