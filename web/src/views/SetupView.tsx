import { useEffect, useState, type ReactNode } from 'react'
import { Bot, Check, ChevronRight, FolderOpen, FolderPlus, ArrowLeft, ArrowRight, RefreshCw, TriangleAlert } from 'lucide-react'
import { api, errorText } from '../api'
import { getState, openDialog, openScreen, setState, toast, useFeature, useStore } from '../store'
import { loadAgentMeta, modeShort, modeHint, useAgentMeta, useSettings } from '../lib/agents'
import type { Settings } from '../types'
import { FolderPicker } from '../components/FolderPicker'
import { Button, Select, Switch } from '../components/ui'
import { HarnessSkillInstall } from '../components/HarnessSkillInstall'
import { opsxStages as stages } from '../lib/opsx'
import { fetchHint, fetchModes, type FetchMode } from '../lib/branchFreshness'
import { workerCounts } from '../components/settings/ResourcePreferences'
import { MemoryBudgetPicker } from '../components/MemoryBudgetPicker'
import { SmartFeatureOptions } from '../components/settings/SmartFeatures'
import { WorkAreaEditor, workAreaHelp } from '../components/settings/WorkAreaEditor'
import { SettingHelp } from '../components/settings/Row'
import { agentModeTone, approvalOption, questionModes, questionOptions } from '../components/AgentModes'
import { AgentStatus } from '../components/AgentConnection'

import { ModelPicker } from '../components/pickers/ModelPicker'
import { pickerModels, teamModelHint } from '../lib/models'
import { basename } from '../lib/format'
import './setup.css'

/** The agent the setup is about: the default one if enabled, else the first enabled. */
function useSetupAgent() {
  const agents = useStore((s) => s.agents)
  const defaultAgent = useStore((s) => s.defaultAgent)
  return agents.find((a) => a.id === defaultAgent && a.enabled) ?? agents.find((a) => a.enabled)
}

const steps = ['Агент и папка', 'Порядок работы', 'Проверка и навыки']
const strategies = [{ value: 'adaptive', label: 'По сложности задачи' }, { value: 'solo', label: 'Один агент' }, { value: 'team', label: 'Команда' }, { value: 'plan', label: 'Только план' }] as const

type Options = NonNullable<Settings['orchestration']>
type Profile = Pick<Partial<Settings['agents'][string]>, 'approvalMode' | 'model' | 'transport' | 'contextFallbackTokens' | 'userHooks'>

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return <div className="setup-field"><div><strong>{label}</strong>{hint && <p>{hint}</p>}</div>{children}</div>
}

function SpecAvailability({ id }: { id: string }) {
  const folders = useStore(s => s.workspaces)
  const supported = useFeature('workflow-tools')
  const [scope, setScope] = useState('')
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<Record<string, unknown> | null>()
  const workspaceId = folders.some(w => w.id === scope) ? scope : ''
  useEffect(() => {
    if (!supported) return
    const controller = new AbortController()
    setResult(undefined)
    const query = workspaceId ? '?workspaceId=' + encodeURIComponent(workspaceId) : ''
    api<{resources: Record<string, unknown>}>('GET', '/agents/' + encodeURIComponent(id) + '/workflow-tools' + query, undefined, { signal: controller.signal })
      .then(({ resources }) => { if (!controller.signal.aborted) setResult(resources) },
        () => { if (!controller.signal.aborted) setResult(null) })
    return () => controller.abort()
  }, [id, supported, workspaceId, revision])
  const found = stages.filter(([key]) => result?.[key]).length
  return <div className="setup-spec">
    <div className="skill-heading"><strong>OpenSpec и OPSX</strong>
      <span className="skill-state" role="status">{!supported ? 'Проверка недоступна' : result === undefined ? 'Проверяем…'
        : !result ? 'Не удалось проверить' : found ? `Этапы · ${found} из ${stages.length}` : 'Навыки не найдены'}</span>
    </div>
    <p>Для задач по спецификации. В обычном чате можно работать без OPSX.</p>
    {supported && <div className="setup-scope">
      <Select label="Где проверить OPSX" value={workspaceId} onChange={setScope}
        options={[{ value: '', label: 'Профиль GigaCode' }, ...folders.map(w => ({ value: w.id, label: w.kind === 'root' ? 'Общая папка' : w.name }))]} />
      <Button size="sm" icon={<RefreshCw />} disabled={result === undefined} onClick={() => setRevision(n => n + 1)}>Проверить снова</Button>
    </div>}
    {result && <details>
      <summary>{found === stages.length ? 'Доступные этапы' : 'Как подключить и чего не хватает'}</summary>
      {found < stages.length && <p>Выберите проект выше. Если навыков нет, добавьте навыки OpenSpec в папку <code>.gigacode/skills</code> или команды OPSX в <code>.gigacode/commands</code> проекта. Затем нажмите «Проверить снова».</p>}
      {stages.map(([key, title]) => <div className="setup-stage" key={key}><span>{title}</span>
        <span>{result[key] ? 'Найдено' : 'Нет в этой области'}</span></div>)}
    </details>}
  </div>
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
  const [demoDraft, setDemoDraft] = useState<{ id: string; profile: Profile }>()
  const [options, setOptions] = useState<Options>({})
  const [resume, setResume] = useState<boolean>()
  const [fetchMode, setFetchMode] = useState<FetchMode>()
  const autoFetch = fetchMode ?? settings?.git.autoFetch
  const a = settings?.agents[id]
  const fallback = profile.contextFallbackTokens === undefined ? a?.contextFallbackTokens : profile.contextFallbackTokens
  const sizes = [131072, 262144, 524288, 1048576]
  if (fallback && !sizes.includes(fallback)) sizes.push(fallback)
  const transport = profile.transport ?? a?.transport ?? 'headless'
  const auth = meta?.connection?.transports?.[transport]?.auth ?? meta?.auth
  const mode = profile.approvalMode ?? a?.approvalMode ?? agent?.approvalMode ?? ''
  const autonomy = options.defaultAutonomy ?? settings?.orchestration?.defaultAutonomy ?? 'independent'
  const strategy = options.strategy ?? settings?.orchestration?.strategy ?? 'adaptive'
  const root = workspaces.find(w => w.kind === 'root')
  const folders = workspaces.filter(w => w.kind !== 'root')
  const ready = !!(agent && meta?.resolved?.ok && meta?.connection?.probe?.state !== 'failed' && (root || folders.length) && settings)
  const configured = meta?.mcpServers?.filter(m => !m.excluded).map(m => m.name)
  const demo = agent?.launcher === 'mock'
  const giga = agents.find(profile => profile.launcher === 'gigacode' && profile.enabled)
  const useGiga = () => {
    if (demo) setDemoDraft({ id, profile })
    if (giga && giga.id !== id) { setChoice(giga.id); setProfile({}) }
    changeStep(0)
  }
  const returnToDemo = () => {
    if (!demoDraft) return
    setChoice(demoDraft.id)
    setProfile(demoDraft.profile)
    setDemoDraft(undefined)
    changeStep(2)
  }
  const folder = root ?? folders[0]
  const autoResume = resume ?? !!settings?.recovery?.autoResume
  const selectedModel = profile.model === undefined ? a?.model : profile.model
  const model = selectedModel || meta?.defaultModel || agent?.defaultModel
  const modelLabel = meta?.models?.find(m => m.id === model)?.label || model || 'Автовыбор модели'
  const team = (options.subagents ?? settings?.orchestration?.subagents) !== 'builtin'
  const teamHint = team && a && teamModelHint(a, pickerModels(agent?.models, a.models))
  const recoveryField = <Field label="Продолжать после сбоя" hint={autoResume
    ? 'При сомнении в результате записи агент дождётся подтверждения.'
    : 'После перезапуска вы решаете, когда продолжить работу.'}>
    <Switch label="Продолжать после сбоя" checked={autoResume} onChange={setResume} />
  </Field>
  const save = async (action: 'finish' | 'skip' | 'settings', category?: 'MCP' | 'tasks-connection' | 'Агенты' | 'Субагенты' | 'Задачи и Git') => {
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
          ...(fetchMode && { git: { autoFetch: fetchMode } }),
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
  const access = mode === 'auto' ? 'Правки и разрешённые команды выполняются без запроса. Ограничения исполнителя сохраняются.'
    : mode === 'auto-edit' ? 'Для некоторых команд агент попросит разрешение.' : modeHint(mode, a?.approvalModeLabels)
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
          {agent && agent.launcher !== 'mock' && <AgentStatus key={id} id={id} transport={transport} />}
          {agent && meta === undefined && <Button size="sm" onClick={() => loadAgentMeta(id, true)}>Проверить ещё раз</Button>}
        </div>
      </>}
      {step === 1 && <>
        {settings?.orchestration?.workAreaDefault !== undefined && <>
          <h2 className="work-area-heading">Моя зона работы во всех проектах <SettingHelp label="Моя зона работы">{workAreaHelp}</SettingHelp></h2>
          <div className="setup-block">
            <WorkAreaEditor value={options.workAreaDefault ?? settings.orchestration.workAreaDefault}
              onChange={workAreaDefault => setOptions({ ...options, workAreaDefault })} />
          </div>
        </>}
        <h2>По умолчанию для новых чатов</h2>
        <div className="setup-block">
          {!!agent?.approvalModes.length && <Field label="Режим подтверждений" hint={access}>
            <Select compactHints label="Режим подтверждений" value={mode} onChange={approvalMode => setProfile({ ...profile, approvalMode })}
              options={agent.approvalModes.map(m => approvalOption(m, a?.approvalModeLabels))} />
          </Field>}
          <Field label="Когда задавать вопросы" hint={autonomy === 'independent' ? 'Агент спросит, только если без ответа нельзя продолжить.' : questionModes[autonomy].hint}>
            <Select compactHints label="Когда задавать вопросы" value={autonomy} options={questionOptions}
              onChange={defaultAutonomy => setOptions({ ...options, defaultAutonomy })} />
          </Field>
        </div>
        <h2>Распределение работы и восстановление</h2>
        <div className="setup-block">
          {settings?.orchestration?.smartFeatures && <SmartFeatureOptions compact
            value={{ ...settings.orchestration.smartFeatures, ...options.smartFeatures }}
            onChange={patch => setOptions(previous => ({ ...previous, smartFeatures: { ...previous.smartFeatures, ...patch } }))} />}
          <Field label="Как распределять задачи" hint={strategy === 'adaptive' ? 'Команда подключится, если задачу можно разделить.' :
            strategy === 'plan' ? 'Работа остановится после составления плана.' : strategy === 'team' ? 'Для независимых частей агент соберёт команду.' : 'Один исполнитель, кроме обязательных проверок.'}>
            <Select label="Стратегия выполнения" value={strategy} onChange={strategy => setOptions({ ...options, strategy })}
              options={[...strategies]} />
          </Field>
          <Field label="Отдельный чат для каждого исполнителя" hint="В чате можно следить за работой и давать уточнения.">
            <Switch label="Делегировать через Harness" checked={(options.subagents ?? settings?.orchestration?.subagents) !== 'builtin'} onChange={v => setOptions({ ...options, subagents: v ? 'harness' : 'builtin' })} />
          </Field>
          {recoveryField}
          {autoFetch && <Field label="Автофетч Git" hint={fetchHint}>
            <Select label="Автофетч Git" value={autoFetch} options={[...fetchModes]} onChange={setFetchMode} />
          </Field>}
          {agent?.launcher === 'gigacode' && a && <Field label="Резервный размер окна" hint="Для всех моделей профиля без известного лимита. Используется только для оценки заполнения контекста.">
            <Select label="Общий резерв окна" value={String(fallback ?? 'auto')}
              options={[{ value: 'auto', label: 'Авто' }, ...sizes.map(n => ({ value: String(n), label: n % 1024 ? String(n) : n / 1024 + 'k' }))]}
              onChange={v => setProfile({ ...profile, contextFallbackTokens: v === 'auto' ? null : Number(v) })} />
          </Field>}
        </div>
        <h2>Нагрузка на компьютер</h2>
        <div className="setup-block">
          {settings?.orchestration?.memoryBudgetMiB != null && <Field label="Бюджет памяти Harness" hint="При превышении лимита новые запуски ждут. Текущие процессы могут использовать больше памяти.">
            <MemoryBudgetPicker value={options.memoryBudgetMiB ?? settings.orchestration.memoryBudgetMiB}
              onChange={memoryBudgetMiB => setOptions({ ...options, memoryBudgetMiB })} />
          </Field>}
          <Field label="Агентов одновременно" hint="Остальные дождутся свободного места.">
            <Select label="Лимит исполнителей" value={String(options.maxActiveWorkers ?? settings?.orchestration?.maxActiveWorkers ?? 4)}
              onChange={v => setOptions({ ...options, maxActiveWorkers: Number(v) })}
              options={workerCounts} />
          </Field>
        </div>
      </>}
      {step === 2 && <>
        <h2>Перед началом</h2>
        <div className="setup-block">
          <div className="setup-readiness" role="status" data-state={!ready ? 'missing' : demo ? 'demo' : auth === 'ok' ? 'ready' : 'verify'}>
            {!ready ? <TriangleAlert /> : demo ? <Bot /> : auth === 'ok' ? <Check /> : <TriangleAlert />}
            <div>
              <strong>{!agent ? 'Выберите агента' : !folder ? 'Выберите рабочую папку' :
                !ready ? 'Проверьте запуск агента' : demo ? 'Можно начать в деморежиме' : auth === 'ok' ? 'Агент подключён' :
                  auth === 'required' ? 'Войдите в аккаунт агента' : 'Подключение ещё не проверено'}</strong>
              <p>{!agent || !folder ? 'Укажите недостающие данные на первом шаге.' :
                demo ? 'Демо имитирует ответы. Для работы с файлами выберите установленный GigaCode.' :
                !ready ? 'На первом шаге проверьте путь к программе и подключение.' :
                auth === 'ok' ? 'Новые чаты будут использовать эти параметры.' :
                'На первом шаге проверьте подключение и при необходимости войдите через терминал.'}</p>
            </div>
            {agent && !folder ? <Button size="sm" onClick={() => changeStep(0)}>Выбрать папку</Button>
              : demo && giga ? <Button size="sm" onClick={useGiga}>Выбрать GigaCode</Button>
              : !agent || demo ? link('Настроить агента', 'Агенты')
              : <Button size="sm" onClick={() => changeStep(0)}>{ready && auth === 'ok' ? 'Изменить' : 'К настройке'}</Button>}
          </div>
          <Field label="Новые чаты" hint={[demo ? 'Демо-агент' : agent?.label, modelLabel, folder ? basename(folder.path) || folder.path : 'Папка не выбрана'].filter(Boolean).join(' · ')}>
            <Button size="sm" onClick={() => changeStep(0)} tip={folder?.path}>Агент и папка<ChevronRight /></Button>
          </Field>
          <Field label="Как будет работать агент" hint={<>
            {mode && <><span data-tone={agentModeTone(mode)}>{modeShort(mode)}</span> · </>}
            <span data-tone={agentModeTone(autonomy)}>{questionModes[autonomy].label}</span>
            {' · '}{strategies.find(item => item.value === strategy)?.label} · {team ? 'Чаты исполнителей в Harness' : 'Встроенные исполнители'}
          </>}>
            <Button size="sm" onClick={() => changeStep(1)}>Изменить<ChevronRight /></Button>
          </Field>
          {teamHint && <Field label="Для работы в команде" hint={teamHint}>
            {link('Настроить модели', 'Субагенты')}
          </Field>}
          {autoFetch && <Field label="Автофетч Git" hint={fetchModes.find(item => item.value === autoFetch)?.label}>
            {link('Настроить Git', 'Задачи и Git')}
          </Field>}
        </div>
        <h2>Навыки GigaCode</h2>
        <div className="setup-block">
          {agent?.launcher === 'gigacode' ? <>
            <HarnessSkillInstall key={id} id={id} />
            {a && <Field label="Хуки GigaCode" hint="Наследовать обработчики профиля и проектов. Список настроенных хуков и расширений доступен в настройках инструментов.">
              <Select label="Хуки GigaCode" value={(profile.userHooks ?? a.userHooks) === false ? 'off' : 'inherit'}
                options={[{ value: 'inherit', label: 'Наследовать' }, { value: 'off', label: 'Выключить' }]}
                onChange={v => setProfile({ ...profile, userHooks: v === 'inherit' })} />
            </Field>}
            <Field label="Общие правила для агентов" hint={[a?.startupInstructions?.trim() ? 'Правила заданы' : 'Правила не заданы',
              a?.startupSkills?.length ? 'При старте — ' + a.startupSkills.join(', ') : 'Нет обязательных стартовых навыков'].join(' · ')}>
              {link('Настроить правила', 'Агенты')}
            </Field>
            <SpecAvailability key={'spec-' + id} id={id} />
          </> : <>
            <Field label="Оркестрация Harness" hint="Навык объясняет, как разделить работу между исполнителями и собрать их результаты.">
              <small className="muted">Нужен GigaCode</small>
            </Field>
            <Field label="OpenSpec и OPSX" hint="Помогают описать требования и проверить реализацию. Для проверки навыков и команд выберите профиль GigaCode.">
              <small className="muted">Нужен GigaCode</small>
            </Field>
          </>}
        </div>
        <h2>Дополнительные подключения</h2>
        <div className="setup-block">
          <Field label="Инструменты агента (MCP)" hint={configured?.length ? 'В профиле настроены ' + configured.slice(0, 4).join(', ') + (configured.length > 4 ? '…' : '') : 'Для доступа агента к внешним сервисам добавьте их серверы.'}>
            {link('Настроить MCP', 'MCP')}
          </Field>
          <Field label="Задачи и пулл-реквесты" hint="Нужны для импорта по ссылке и публикации изменений.">
            {link('Открыть интеграции', 'tasks-connection')}
          </Field>
        </div>
      </>}
    </div>
    <footer>
      {demoDraft && !demo && <Button variant="ghost" disabled={busy} icon={<ArrowLeft />} onClick={returnToDemo}>Вернуться в демо</Button>}
      <button className="link-btn" type="button" disabled={busy} onClick={() => void save('skip')}>{hasSettings && settings?.user?.setupDone ? 'Закрыть' : 'Пропустить'}</button>
      {step > 0 && <Button icon={<ArrowLeft />} onClick={() => changeStep(step - 1)}>Назад</Button>}
      {step < 2 ? <Button variant="primary" onClick={() => changeStep(step + 1)}>Далее <ArrowRight /></Button>
        : <Button variant="primary" disabled={!ready} busy={busy} onClick={() => void save('finish')}>Начать работу</Button>}
    </footer>
    {picking && <FolderPicker title="Общая папка с проектами" initial={root?.path ?? settings?.workspaces?.rootResolved}
      onClose={() => setPicking(false)} onPick={path => void chooseRoot(path)} />}
  </section>
}
