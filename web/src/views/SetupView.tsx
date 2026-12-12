import { useEffect, useState, type ReactNode } from 'react'
import { Check, ChevronRight, FolderOpen, FolderPlus, ArrowLeft, ArrowRight, TriangleAlert } from 'lucide-react'
import { api, errorText } from '../api'
import { getState, openDialog, openScreen, setState, toast, useStore } from '../store'
import { loadAgentMeta, modeShort, modeHint, useAgentMeta, useSettings } from '../lib/agents'
import type { Settings } from '../types'
import { FolderPicker } from '../components/FolderPicker'
import { Button, Select, Switch } from '../components/ui'
import { HarnessSkillInstall } from '../components/HarnessSkillInstall'
import { approvalOption, questionModes, questionOptions } from '../components/AgentModes'
import { AgentStatus } from '../components/AgentConnection'

import { ModelPicker } from '../components/pickers/ModelPicker'
import { basename } from '../lib/format'
import './setup.css'

/** The agent the setup is about: the default one if enabled, else the first enabled. */
function useSetupAgent() {
  const agents = useStore((s) => s.agents)
  const defaultAgent = useStore((s) => s.defaultAgent)
  return agents.find((a) => a.id === defaultAgent && a.enabled) ?? agents.find((a) => a.enabled)
}

/** A prepared demo opens Home. A fresh profile gets setup even when GigaCode is already on PATH. */
export function useSetupNeeded(): boolean | null {
  const settings = useSettings()
  const demo = useStore(s => s.demo)
  const existing = useStore(s => s.sessions.some(x => !x.system && !x.virtual))
  if (demo || settings?.user?.setupDone) return false
  if (!settings) return null
  return !existing
}


const steps = ['Агент и папка', 'Порядок работы', 'Подключения']

type Options = NonNullable<Settings['orchestration']>
type Profile = Pick<Partial<Settings['agents'][string]>, 'approvalMode' | 'model' | 'transport'>

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <div className="setup-field"><div><strong>{label}</strong>{hint && <p>{hint}</p>}</div>{children}</div>
}

function SpecAvailability({ id }: { id: string }) {
  const [result, setResult] = useState('Проверяем наличие команд…')
  useEffect(() => {
    const controller = new AbortController()
    api<{resources: Record<string, unknown>}>('GET', '/agents/' + encodeURIComponent(id) + '/workflow-tools', undefined, { signal: controller.signal })
      .then(({ resources }) => {
        if (!controller.signal.aborted) setResult(resources.validate && resources.verify
          ? 'Найдены процедуры проверки спецификации и реализации.'
          : 'Часть проверок недоступна. Для задач с SDD проверьте установку OPSX в проекте.')
      }, () => { if (!controller.signal.aborted) setResult('Не удалось проверить команды OPSX.') })
    return () => controller.abort()
  }, [id])
  return <p>{result}</p>
}

export function SetupView() {
  const agents = useStore(s => s.agents)
  const workspaces = useStore(s => s.workspaces)
  const hasSettings = useStore(s => s.view.kind === 'screen' && s.view.screen === 'setup')
  const view = useStore(s => s.view)
  const settings = useSettings()
  const first = useSetupAgent()
  const [step, setStep] = useState(0)
  const [choice, setChoice] = useState('')
  const id = choice || first?.id || ''
  const agent = agents.find(a => a.id === id && a.enabled)
  const meta = useAgentMeta(id || null)
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [profile, setProfile] = useState<Profile>({})
  const [options, setOptions] = useState<Options>({})
  const [resume, setResume] = useState<boolean>()
  const a = settings?.agents[id]
  const transport = profile.transport ?? a?.transport ?? 'headless'
  const auth = meta?.connection?.transports?.[transport]?.auth ?? meta?.auth
  const mode = profile.approvalMode ?? a?.approvalMode ?? agent?.approvalMode ?? ''
  const autonomy = options.defaultAutonomy ?? settings?.orchestration?.defaultAutonomy ?? 'independent'
  const strategy = options.strategy ?? settings?.orchestration?.strategy ?? 'adaptive'
  const root = workspaces.find(w => w.kind === 'root')
  const folders = workspaces.filter(w => w.kind !== 'root')
  const ready = !!(agent && meta?.resolved?.ok && meta?.connection?.probe?.state !== 'failed' && (root || folders.length) && settings)
  const configured = meta?.mcpServers?.filter(m => !m.excluded).map(m => m.name)
  const save = async (action: 'finish' | 'skip' | 'settings', category?: 'MCP' | 'tasks-connection' | 'Агенты' | 'Субагенты') => {
    if (busy) return
    setBusy(true)
    try {
      const patch = {
        ...(action !== 'settings' && { user: { setupDone: true } }),
        ...(action !== 'skip' && agent && {
          defaultAgent: id,
          ...(Object.keys(profile).length > 0 && { agents: { [id]: profile } }),
          ...(Object.keys(options).length > 0 && { orchestration: options }),
          ...(resume != null && { recovery: { autoResume: resume } }),
        }),
      }
      const saved = Object.keys(patch).length ? await api<Settings>('PUT', '/settings', patch) : settings
      if (saved) setState({ settings: saved, defaultAgent: saved.defaultAgent })
      if (category) {
        setState({ settingsCategory: category, settingsModelAgent: id || null })
        openScreen('settings')
      } else if (getState().view === view) openScreen('home')
    } catch (e) { toast(errorText(e), 'error') } finally { setBusy(false) }
  }
  const chooseRoot = async (path: string) => {
    setPicking(false)
    setBusy(true)
    try {
      const saved = await api<Settings>('PUT', '/settings', { workspaces: { root: path } })
      setState({ settings: saved })
    } catch (e) { toast(errorText(e), 'error') } finally { setBusy(false) }
  }
  const changeStep = (n: number) => {
    setStep(n)
    document.querySelector('.home-view:has(.firstrun)')?.scrollTo(0, 0)
  }
  const link = (label: string, page: Parameters<typeof save>[1]) => <Button size="sm" onClick={() => void save('settings', page)}>{label}<ChevronRight aria-hidden /></Button>
  const access = mode === 'auto' ? 'Агент может менять файлы и выполнять разрешённые команды. Если у исполнителя более строгие настройки, он запросит разрешение.'
    : mode === 'auto-edit' ? 'Файлы можно менять сразу. Для части команд потребуется ваше разрешение.' : modeHint(mode, a?.approvalModeLabels)
  return <section className="firstrun" aria-label="Первый запуск">
    <header><h1>Настройка Harness</h1>
      <nav aria-label="Шаги настройки">{steps.map((label, index) => <button key={label} type="button" aria-current={step === index ? 'step' : undefined}
        onClick={() => changeStep(index)}><span>{index + 1}</span>{label}</button>)}</nav>
    </header>
    <div className="setup-page" key={step}>
      {step === 0 && <>
        <h2>Где будет работать агент</h2>
        <div className="setup-block">
          <Field label="Общая папка" hint={root ? 'Новые общие чаты начнутся здесь.' : 'Можно выбрать папку с несколькими сервисами без Git.'}>
            <Button icon={<FolderOpen />} tip={root?.path} onClick={() => setPicking(true)}><span className="ellipsis">{root ? basename(root.path) || root.path : 'Выбрать папку'}</span></Button>
          </Field>
          <Field label="Отдельные проекты" hint={folders.length ? 'Открыто проектов · ' + folders.length : 'Достаточно одного проекта или общей папки.'}>
            <Button icon={<FolderPlus />} onClick={() => openDialog({ kind: 'workspace', stay: true })}>Добавить проект</Button>
          </Field>
        </div>
        <h2>Агент по умолчанию</h2>
        <div className="setup-block">
          <Field label="Новые чаты" hint={agent?.launcher === 'mock' ? 'Демо имитирует ответы. Для работы с кодом выберите GigaCode.' : 'Можно изменить для отдельного чата.'}>
            {agent ? <Select label="Агент" value={id} onChange={v => { setChoice(v); setProfile({}) }}
              options={agents.filter(a => a.enabled).map(a => ({ value: a.id, label: a.label }))} /> : link('Включить агента', 'Агенты')}
          </Field>
          {agent && a && <Field label="Модель"><ModelPicker variant="field" agentId={id} label="Модель по умолчанию"
            value={profile.model === undefined ? a.model : profile.model} onChange={model => setProfile({ ...profile, model })} emptyText="Выбирает агент" /></Field>}
          {agent?.launcher === 'gigacode' && a?.transport && <Field label="Запуск GigaCode"
            hint={transport === 'acp' ? 'Сохраняет процесс между сообщениями. Ответы начинаются быстрее.' : 'Запускает процесс заново на каждый запрос. Экономит память в простое.'}>
            <Select label="Запуск GigaCode" value={transport} onChange={transport => setProfile({ ...profile, transport })}
              options={[{ value: 'acp', label: 'Держать подключение' }, { value: 'headless', label: 'На каждое сообщение' }]} />
          </Field>}
          {agent && agent.launcher !== 'mock' && <AgentStatus key={id} id={id} />}
          {agent && meta === undefined && <Button size="sm" onClick={() => loadAgentMeta(id, true)}>Проверить ещё раз</Button>}
        </div>
      </>}
      {step === 1 && <>
        <h2>По умолчанию для новых чатов</h2>
        <div className="setup-block">
          {!!agent?.approvalModes.length && <Field label="Режим подтверждений" hint={access}>
            <Select compactHints label="Режим подтверждений" value={mode} onChange={approvalMode => setProfile({ ...profile, approvalMode })}
              options={agent.approvalModes.map(m => approvalOption(m, a?.approvalModeLabels))} />
          </Field>}
          <Field label="Когда задавать вопросы" hint={questionModes[autonomy].hint}>
            <Select compactHints label="Когда задавать вопросы" value={autonomy} options={questionOptions}
              onChange={defaultAutonomy => setOptions({ ...options, defaultAutonomy })} />
          </Field>
        </div>
        <h2>Распределение работы и восстановление</h2>
        <div className="setup-block">
          <Field label="Как распределять задачи" hint={strategy === 'adaptive' ? 'Простые запросы выполняет один агент. Независимые части можно поручить команде.' :
            strategy === 'plan' ? 'Работа остановится после составления плана.' : strategy === 'team' ? 'Для независимых частей агент соберёт команду.' : 'Один исполнитель, кроме обязательных проверок.'}>
            <Select label="Стратегия выполнения" value={strategy} onChange={strategy => setOptions({ ...options, strategy })}
              options={[{ value: 'adaptive', label: 'По сложности задачи' }, { value: 'solo', label: 'Один агент' }, { value: 'team', label: 'Команда' }, { value: 'plan', label: 'Только план' }]} />
          </Field>
          <Field label="Отдельный чат для каждого исполнителя" hint="Harness распределяет задания. В чате исполнителя видны его действия, вопросы и результат.">
            <Switch label="Делегировать через Harness" checked={(options.subagents ?? settings?.orchestration?.subagents) !== 'builtin'} onChange={v => setOptions({ ...options, subagents: v ? 'harness' : 'builtin' })} />
          </Field>
          <Field label="Продолжать после сбоя" hint="После перезапуска агент вернётся к задаче. Если неизвестно, выполнена ли запись, он попросит проверить результат.">
            <Switch label="Продолжать после сбоя" checked={resume ?? !!settings?.recovery?.autoResume} onChange={setResume} />
          </Field>
        </div>
        <h2>Нагрузка на компьютер</h2>
        <div className="setup-block">
          <Field label="Агентов одновременно" hint="Остальные дождутся свободного места.">
            <Select label="Лимит исполнителей" value={String(options.maxActiveWorkers ?? settings?.orchestration?.maxActiveWorkers ?? 4)}
              onChange={v => setOptions({ ...options, maxActiveWorkers: Number(v) })}
              options={Array.from({ length: 50 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))} />
          </Field>
        </div>
      </>}
      {step === 2 && <>
        <h2>Что доступно агенту</h2>
        <div className="setup-block">
          {agent?.launcher === 'gigacode' && <HarnessSkillInstall key={id} id={id} />}
          <Field label="Инструменты MCP" hint={configured?.length ? configured.slice(0, 4).join(', ') + (configured.length > 4 ? '…' : '') : 'Проверьте серверы в профиле агента и папке проекта.'}>
            {link('Настроить MCP и навыки', 'MCP')}
          </Field>
          {agent?.launcher === 'gigacode' && <div className="setup-spec"><strong>OpenSpec и OPSX</strong><SpecAvailability id={id} /></div>}
          <Field label="Задачи и пулл-реквесты" hint="Нужны для импорта по ссылке и публикации изменений.">
            {link('Открыть интеграции', 'tasks-connection')}
          </Field>
        </div>
        <h2>Перед началом</h2>
        <div className="setup-checks">
          <p>{ready ? <Check /> : <TriangleAlert />}{ready ? 'Агент и рабочая папка выбраны.' : 'На первом шаге выберите доступного агента и рабочую папку.'}</p>
          {agent?.launcher === 'mock' ? <p><TriangleAlert />Демо-агент не выполняет реальные задачи.</p>
            : auth !== 'ok' && <p><TriangleAlert />Вход в GigaCode пока не подтверждён.</p>}
          {strategy === 'plan' && <p><TriangleAlert />Включено только планирование. Изменения в проект вноситься не будут.</p>}
          {mode !== 'auto' && <p><TriangleAlert />Режим «{modeShort(mode)}» может потребовать вашего участия.</p>}
          {!(resume ?? settings?.recovery?.autoResume) && <p><TriangleAlert />После сбоя продолжить работу нужно будет вручную.</p>}
        </div>
      </>}
    </div>
    <footer>
      <button className="link-btn" type="button" disabled={busy} onClick={() => void save('skip')}>{hasSettings && settings?.user?.setupDone ? 'Закрыть' : 'Пропустить'}</button>
      {step > 0 && <Button icon={<ArrowLeft />} onClick={() => changeStep(step - 1)}>Назад</Button>}
      {step < 2 ? <Button variant="primary" onClick={() => changeStep(step + 1)}>Далее <ArrowRight /></Button>
        : <Button variant="primary" disabled={!ready} busy={busy} onClick={() => void save('finish')}>Начать работу</Button>}
    </footer>
    {picking && <FolderPicker title="Общая папка с проектами" initial={root?.path ?? settings?.workspaces?.rootResolved}
      onClose={() => setPicking(false)} onPick={path => void chooseRoot(path)} />}
  </section>
}
