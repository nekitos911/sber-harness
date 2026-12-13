import type { Settings } from '../../types'
import { useState } from 'react'
import { useStore } from '../../store'
import { Button, Select } from '../ui'
import { MemoryBudgetPicker, budgetHint } from '../MemoryBudgetPicker'
import { Row } from './Row'
import { WorkAreaEditor, workAreaHelp } from './WorkAreaEditor'

type Preferences = NonNullable<Settings['orchestration']>
type Props = { form: Settings; update: (next: Settings) => void }

const choices = (current: number) => [...new Set([1, 2, 3, 4, 6, 8, 12, 20, 50, current])].sort((a, b) => a - b)
  .map((value) => ({ value: String(value), label: String(value) }))

export function WorkArea({ form, update, workspaceId }: Props & { workspaceId?: string }) {
  const projects = useStore(s => s.workspaces).filter(w => !w.kind)
  const [selected, select] = useState('')
  const project = projects.find(w => w.id === (workspaceId ?? selected))
  const areas = form.orchestration?.workAreaByWorkspace
  const common = form.orchestration?.workAreaDefault
  if (!areas || workspaceId && !project) return null
  const local = project ? areas[project.id] : undefined
  const change = (text: string | null) => {
    const patch = project ? { workAreaByWorkspace: { ...areas, [project.id]: text } }
      : { workAreaDefault: text ?? '' }
    update({ ...form, orchestration: { ...form.orchestration, ...patch } })
  }
  return <Row label="Моя зона работы" hint={workAreaHelp} wide>
    {!workspaceId && <Select label="Проект для зоны работы" value={project?.id ?? ''} disabled={!projects.length}
      placeholder={projects.length ? 'Выберите проект' : 'Нет открытых проектов'} onChange={select}
      options={[...(common !== undefined ? [{ value: '', label: 'По умолчанию для всех проектов' }] : []),
        ...projects.map(w => ({ value: w.id, label: w.name, hint: w.path }))]} />}
    {project && common !== undefined && <div className="work-area-source">
      <span>{local === null ? 'Зона работы отключена для этого проекта' : local ? 'Своя зона работы для этого проекта'
        : 'Общая настройка. Правки сохранятся только в этом проекте.'}</span>
      {local !== undefined && <Button size="sm" variant="ghost" onClick={() => change('')}>Вернуть общую настройку</Button>}
      {local !== null && <Button size="sm" variant="ghost" onClick={() => change(null)}>Отключить для проекта</Button>}
    </div>}
    {(project || common !== undefined) && <WorkAreaEditor key={project?.id ?? ''} onChange={text => change(project && common && !text.trim() ? null : text)}
      value={local === undefined ? common ?? '' : local ?? ''} />}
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
