import type { Settings } from '../../types'
import { useState } from 'react'
import { useStore } from '../../store'
import { Select, Textarea } from '../ui'
import { MemoryBudgetPicker, budgetHint } from '../MemoryBudgetPicker'
import { Row } from './Row'

type Preferences = NonNullable<Settings['orchestration']>
type Props = { form: Settings; update: (next: Settings) => void }

const choices = (current: number) => [...new Set([1, 2, 3, 4, 6, 8, 12, 20, 50, current])].sort((a, b) => a - b)
  .map((value) => ({ value: String(value), label: String(value) }))

export function WorkArea({ form, update, workspaceId }: Props & { workspaceId?: string }) {
  const projects = useStore(s => s.workspaces).filter(w => !w.kind)
  const [selected, select] = useState('')
  const project = projects.find(w => w.id === (workspaceId ?? selected))
  const areas = form.orchestration?.workAreaByWorkspace
  if (!areas) return null
  return <Row label="Моя зона работы" wide hint="Подсказка для выбранного проекта. Уточнения и требования текущей задачи важнее. Очистите поле, чтобы убрать подсказку.">
    {!workspaceId && <Select label="Проект для зоны работы" value={project?.id ?? ''} disabled={!projects.length}
      placeholder={projects.length ? 'Выберите проект' : 'Нет открытых проектов'} onChange={select}
      options={projects.map(w => ({ value: w.id, label: w.name, hint: w.path }))} />}
    {project && <Textarea key={project.id} rows={3} maxLength={1000} aria-label="Моя зона работы"
      placeholder="Что вы обычно меняете сами, а что поручено другим?"
      value={areas[project.id] ?? ''}
      onChange={e => update({ ...form, orchestration: { ...form.orchestration,
        workAreaByWorkspace: { ...areas, [project.id]: e.target.value } } })} />}
  </Row>
}

export function OrchestrationPreferences({ form, update }: Props) {
  const value = form.orchestration ?? {}
  const set = (patch: Partial<Preferences>) => update({ ...form, orchestration: { ...value, ...patch } })
  const solo = value.strategy === 'solo'
  return <section className="settings-section">
    <h2>Как выполнять задачи</h2>
    <div className="set-rows">
      <WorkArea form={form} update={update} />
      <Row label="Стратегия выполнения" hint="В режиме «Авто» агент сам решает, когда разделить работу. «Только план» запрещает правки.">
        <Select label="Стратегия выполнения" value={value.strategy ?? 'adaptive'} onChange={(strategy) => set({ strategy })} options={[
          { value: 'adaptive', label: 'Авто' }, { value: 'solo', label: 'Один агент' }, { value: 'team', label: 'Командная работа' }, { value: 'plan', label: 'Только план' },
        ]} />
      </Row>
      <Row label="Глубина выполнения" hint="Риск задачи и обязательные проверки могут повысить глубину.">
        <Select label="Глубина выполнения" value={value.depthPreference ?? 'auto'} onChange={(depthPreference) => set({ depthPreference })} options={[
          { value: 'auto', label: 'Автоматически' }, { value: 'fast', label: 'Быстрая' }, { value: 'standard', label: 'Стандартная' }, { value: 'thorough', label: 'Тщательная' },
        ]} />
      </Row>
      <Row label="Независимое ревью" hint="Отдельный агент по возможности использует другую модель. Расход токенов может быть высоким. Обязательное ревью сохраняется во всех режимах.">
        <Select label="Независимое ревью" value={value.reviewPreference ?? 'auto'} onChange={(reviewPreference) => set({ reviewPreference })} options={[
          { value: 'auto', label: 'По сложности и риску' }, { value: 'substantial', label: 'Существенные изменения' }, { value: 'requested', label: 'По запросу, если допустимо' },
        ]} />
      </Row>
    </div>
    <h3>Нагрузка на компьютер</h3>
    <div className="set-rows">
      <Row label="Агентов одновременно" hint="Общий лимит рабочих ходов координаторов, исполнителей и проверок. Во время ожидания ответа исполнителя место освобождается.">
        <Select label="Активных исполнителей одновременно" value={String(value.maxActiveWorkers ?? 4)} options={choices(value.maxActiveWorkers ?? 4)}
          onChange={(n) => set({ maxActiveWorkers: Number(n) })} />
      </Row>
      <Row label="Параллельные проверки" hint="Сколько сборок и тестов можно запустить одновременно.">
        <Select label="Параллельные проверки" value={String(value.maxConcurrentChecks ?? 1)} options={choices(value.maxConcurrentChecks ?? 1)}
          onChange={n => set({ maxConcurrentChecks: Number(n) })} />
      </Row>
      {value.memoryBudgetMiB != null && <Row label="Бюджет памяти Harness" hint={budgetHint}>
        <MemoryBudgetPicker value={value.memoryBudgetMiB} onChange={memoryBudgetMiB => set({ memoryBudgetMiB })} />
      </Row>}
      <Row label="Резерв для остальных программ" hint="Сколько памяти оставить свободной на компьютере. Если её меньше, новые запуски ждут.">
        <Select label="Дополнительный резерв памяти" value={String(value.minFreeMemoryMiB ?? 0)}
          options={[...new Set([0, 512, 1024, 2048, 4096, value.minFreeMemoryMiB ?? 0])].sort((a, b) => a - b)
            .map(n => ({ value: String(n), label: n ? `${n} МиБ` : 'Только системный минимум' }))}
          onChange={n => set({ minFreeMemoryMiB: Number(n) })} />
      </Row>
      <Row label="Исполнителей на одну задачу" hint={solo ? 'В режиме одного агента выполняется один рабочий ход задачи за раз.' : 'Не больше общего лимита.'}>
        <Select label="Исполнителей на одну задачу" value={String(solo ? 1 : value.maxWorkersPerTask ?? 3)} options={choices(value.maxWorkersPerTask ?? 3)}
          onChange={(n) => set({ maxWorkersPerTask: Number(n) })} disabled={solo} />
      </Row>
    </div>
  </section>
}
