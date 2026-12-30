import { useState } from 'react'
import { useFeature, useStore } from '../../store'
import type { AgentSettings, Settings } from '../../types'
import { MemoryBudgetPicker, budgetHint } from '../MemoryBudgetPicker'
import { Select } from '../ui'
import { Row } from './Row'

type Props = { form: Settings; update: (next: Settings) => void }

// The setup wizard and the settings API both allow any integer from 1 through 50.
export const workerCounts = Array.from({ length: 50 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))
const startCounts = [{ value: '0', label: 'Без ограничения' }, ...workerCounts]
const idleCounts = [{ value: '0', label: 'Не держать в памяти' }, ...workerCounts]

export function ResourcePreferences({ form, update }: Props) {
  const limits = form.orchestration
  const set = (patch: Partial<NonNullable<Settings['orchestration']>>) =>
    update({ ...form, orchestration: { ...limits, ...patch } })
  const reserve = limits?.minFreeMemoryMiB ?? 0
  const solo = limits?.strategy === 'solo'
  return <>
    {limits && <section className="settings-section" id="set-resources" data-search="ресурсы нагрузка лимиты оперативной памяти ОЗУ RAM memory">
      <h2>Память</h2>
      <div className="set-rows">
        {limits.memoryBudgetMiB != null && <Row label="Бюджет памяти Harness" hint={budgetHint}>
          <MemoryBudgetPicker value={limits.memoryBudgetMiB} onChange={memoryBudgetMiB => set({ memoryBudgetMiB })} />
        </Row>}
        <Row label="Резерв для остальных программ" hint="Сколько памяти оставить свободной на компьютере. Если её меньше, новые запуски ждут.">
          <Select label="Дополнительный резерв памяти" value={String(reserve)}
            options={[...new Set([0, 512, 1024, 2048, 4096, 8192, reserve])].sort((a, b) => a - b)
              .map(n => ({ value: String(n), label: n ? `${n} МиБ` : 'Только системный минимум' }))}
            onChange={n => set({ minFreeMemoryMiB: Number(n) })} />
        </Row>
      </div>
      <p className="settings-section-note">Если памяти не хватает, новые запуски ждут. Текущая работа продолжится.</p>
    </section>}
    {limits && <section className="settings-section" data-search="ресурсы нагрузка параллельность лимит исполнителей">
      <h2>Параллельная работа</h2>
      <div className="set-rows">
        <Row label="Агентов одновременно" hint="Общий лимит активных ходов. Пока координатор ждёт ответа исполнителя, место освобождается.">
          <Select label="Лимит исполнителей" value={String(limits.maxActiveWorkers ?? 4)} options={workerCounts}
            onChange={n => set({ maxActiveWorkers: Number(n) })} />
        </Row>
        <Row label="Исполнителей на одну задачу" hint={solo ? 'В режиме одного агента выполняется один рабочий ход задачи за раз.' : 'Общий лимит агентов действует и для отдельной задачи.'}>
          <Select label="Исполнителей на одну задачу" value={String(solo ? 1 : limits.maxWorkersPerTask ?? 3)}
            options={workerCounts} disabled={solo} onChange={n => set({ maxWorkersPerTask: Number(n) })} />
        </Row>
        <Row label="Параллельные проверки" hint="Сколько сборок и тестов можно запустить одновременно.">
          <Select label="Параллельные проверки" value={String(limits.maxConcurrentChecks ?? 1)} options={workerCounts}
            onChange={n => set({ maxConcurrentChecks: Number(n) })} />
        </Row>
      </div>
    </section>}
    <ConnectionLimits form={form} update={update} />
  </>
}

function ConnectionLimits({ form, update }: Props) {
  const agents = useStore(s => s.agents)
  const acpOn = useFeature('acp')
  const [picked, setPicked] = useState('')
  const ids = Object.keys(form.agents).filter(id => form.agents[id].maxStarting !== undefined ||
    (acpOn && form.agents[id].transport === 'acp'))
  const id = [picked, form.defaultAgent, ...ids].find(id => ids.includes(id))
  if (!id) return null
  const profile = form.agents[id]
  const set = (patch: Partial<AgentSettings>) =>
    update({ ...form, agents: { ...form.agents, [id]: { ...profile, ...patch } } })
  const acp = acpOn && profile.transport === 'acp'
  const idle = profile.acpIdleMin ?? 0
  return <section className="settings-section" data-search="ресурсы нагрузка профиль чаты в памяти таймер простой ACP CLI запуск процессов">
    <h2>Подключения агентов</h2>
    <div className="set-rows">
      <Row label="Профиль" scope hint="Выберите, для какого агента изменить лимиты. Агент по умолчанию останется прежним.">
        <Select label="Профиль для настройки ресурсов" value={id} onChange={setPicked} disabled={ids.length === 1}
          options={ids.map(key => ({ value: key, label: agents.find(a => a.id === key)?.label ?? key }))} />
      </Row>
      {profile.maxStarting !== undefined && <Row label="Одновременных запусков" field={['agents', id, 'maxStarting']} hint="Сколько новых процессов могут подключаться одновременно. Уже работающие агенты сюда не входят.">
        <Select label="Одновременных запусков" value={String(profile.maxStarting)} options={startCounts}
          onChange={v => set({ maxStarting: Number(v) })} />
      </Row>}
      {acp && <>
        <Row label="Чатов в памяти" hint="Максимальное число подключений ACP для профиля, включая активные чаты.">
          <Select label="Чатов в памяти" value={String(profile.acpMaxLoaded ?? 8)} options={workerCounts}
            onChange={v => set({ acpMaxLoaded: Number(v) })} />
        </Row>
        <Row label="Из них без активности" hint="Сколько свободных подключений сохранить для быстрого ответа на следующее сообщение.">
          <Select label="Из них без активности" value={String(profile.acpMaxWarm ?? 2)} options={idleCounts}
            onChange={v => set({ acpMaxWarm: Number(v) })} />
        </Row>
        <Row label="Отключать после простоя" hint="При нехватке памяти или свободных подключений чат может выгрузиться раньше.">
          <Select label="Отключать после простоя" value={String(idle)} onChange={v => set({ acpIdleMin: Number(v) })}
            options={[...new Set([1, 5, 10, 15, 30, 60, 120, idle])].filter(Boolean).sort((a, b) => a - b)
              .map(n => ({ value: String(n), label: `${n} мин` })).concat({ value: '0', label: 'Без таймера' })} />
        </Row>
      </>}
    </div>
    <p className="settings-section-note">{acp
      ? 'Если новому чату нужно место, Harness выгрузит подключение, которое простаивает дольше других. Это возможно только для чата с поддержкой восстановления.'
      : 'Этот профиль запускает процесс для каждого сообщения. Между ответами подключение не сохраняется.'}</p>
  </section>
}
