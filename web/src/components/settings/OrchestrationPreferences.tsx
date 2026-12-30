import type { Settings } from '../../types'
import { useState } from 'react'
import { useStore } from '../../store'
import { Button, Select } from '../ui'
import { Row } from './Row'
import { WorkAreaEditor, workAreaHelp } from './WorkAreaEditor'
import { useSbPrefs } from '../WorkspaceParams'
import { ScopePicker } from './ScopePicker'
import { settingsProjects } from './projectSettings'

type Preferences = NonNullable<Settings['orchestration']>
type Props = { form: Settings; update: (next: Settings) => void }

export function WorkArea({ form, update, workspaceId }: Props & { workspaceId?: string }) {
  const projects = settingsProjects(useStore(s => s.workspaces))
  const { projectNames } = useSbPrefs()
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
  return <Row label="Моя зона работы" hint={workAreaHelp} wide
    field={project ? ['orchestration', 'workAreaByWorkspace', project.id] : ['orchestration', 'workAreaDefault']}>
    {!workspaceId && projects.length > 0 && <ScopePicker label="Проект для зоны работы" value={project?.id ?? ''} onChange={select}
      options={[{ value: '', label: common !== undefined ? 'По умолчанию для всех проектов' : 'Выберите проект' },
        ...projects.map(w => ({ value: w.id, label: projectNames[w.id] || w.name, detail: w.path }))]} />}
    {!workspaceId && !projects.length && common === undefined && <span className="set-hint">Нет открытых проектов</span>}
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
  </section>
}
