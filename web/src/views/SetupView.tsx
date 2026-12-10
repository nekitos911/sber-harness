import { useEffect, useRef, useState } from 'react'
import { Check, CircleAlert, FolderOpen } from 'lucide-react'
import { api, errorText } from '../api'
import { getState, openDialog, openScreen, setState, toast, useStore } from '../store'
import { loadAgentMeta, useAgentMeta, useSettings } from '../lib/agents'
import type { Settings } from '../types'
import { FolderPicker } from '../components/FolderPicker'
import { Button, Select, Switch } from '../components/ui'
import { CliPathFix } from '../components/AgentConnection'

const SKILL = 'harness-orchestration'

/** The agent the setup is about: the default one if enabled, else the first enabled. */
function useSetupAgent() {
  const agents = useStore((s) => s.agents)
  const defaultAgent = useStore((s) => s.defaultAgent)
  return agents.find((a) => a.id === defaultAgent && a.enabled) ?? agents.find((a) => a.enabled)
}

/** true while the first-run setup should stand in for «Главная»: not done or skipped, and the agent or the projects are missing. */
export function useSetupNeeded(): boolean | null {
  const settings = useSettings()
  const agent = useSetupAgent()
  const meta = useAgentMeta(settings?.user?.setupDone ? null : agent?.id)
  const projects = useStore((s) => s.workspaces.some((w) => w.kind === 'root' || !w.kind))
  const missing = !!settings && !!agent && meta !== undefined && (!meta?.resolved?.ok || !projects)
  const [started, setStarted] = useState(false)
  useEffect(() => { if (missing) setStarted(true) }, [missing])
  if (settings?.user?.setupDone) return false
  if (!settings || !agent || meta === undefined) return null
  return started || missing
}

/**
 * The first-run setup: only what a task cannot go to an agent without — the agent, where the projects are, how the
 * agent gets a task. Nothing here assumes one person's machine: no projects folder, no own command and no skills are
 * all fine. Shown on «Главная» until done or skipped; «Настройки» bring it back.
 */
export function SetupView() {
  const agents = useStore((s) => s.agents)
  const workspaces = useStore((s) => s.workspaces)
  const first = useSetupAgent()
  const [agentId, setAgentId] = useState<string | null>(null)
  const id = agentId ?? first?.id ?? ''
  const agent = agents.find((a) => a.id === id)
  const meta = useAgentMeta(id || null)
  const root = workspaces.find((w) => w.kind === 'root')
  const projects = workspaces.filter((w) => !w.kind)
  const skill = meta?.skills?.[SKILL]
  const [installSkill, setInstallSkill] = useState(false)
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  // a failed check leaves no meta — and no meta is «still checking», so the screen asks again instead of standing there
  const [retrying, setRetrying] = useState(false)
  const retried = useRef(false)
  useEffect(() => {
    if (meta !== undefined || retried.current || !id) return
    const t = window.setTimeout(() => { retried.current = true; setRetrying(true); loadAgentMeta(id, true) }, 5000)
    return () => window.clearTimeout(t)
  }, [meta, id])
  const agentOk = !!meta?.resolved?.ok
  const placesOk = !!root || projects.length > 0
  const ready = agentOk && placesOk

  const setRoot = async (path: string) => {
    setPicking(false)
    try {
      const saved = await api<Settings>('PUT', '/settings', { workspaces: { root: path } })
      if (saved) setState({ settings: saved })
    } catch (e) { toast(`Не удалось сохранить папку: ${errorText(e)}`, 'error') }
  }
  const finish = async (skip: boolean) => {
    setBusy(true)
    try {
      if (!skip && installSkill && skill !== 'installed') await api('POST', `/agents/${encodeURIComponent(id)}/skills/install`, { name: SKILL, force: skill === 'different' || undefined })
      const saved = await api<Settings>('PUT', '/settings', { user: { setupDone: true }, ...(!skip && id ? { defaultAgent: id } : {}) })
      setState({ settings: saved, ...(!skip ? { defaultAgent: id } : {}) })
      if (!skip) loadAgentMeta(id, true)
      const view = getState().view
      if (view.kind === 'screen' && view.screen === 'setup') openScreen('home')
    } catch (e) {
      toast(errorText(e), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="setup firstrun" aria-label="Первый запуск">
      <header className="setup-head">
        <h2>Ваше рабочее место</h2>
        <span className="muted">Выберите агента и откройте проект, чтобы начать первый чат.</span>
      </header>
      <ol className="setup-steps firstrun-steps">
        <li className="firstrun-step" data-done={agentOk || undefined}>
          {agentOk ? <Check className="setup-mark" aria-label="готово" /> : <CircleAlert className="setup-mark" aria-label="нужно сделать" />}
          <div className="firstrun-body">
            <strong>Агент</strong>
            {agents.filter((a) => a.enabled).length > 1 && (
              <Select size="sm" label="Агент" value={id} onChange={(v) => { setAgentId(v); setInstallSkill(false) }} options={agents.filter((a) => a.enabled).map((a) => ({ value: a.id, label: a.label }))} />
            )}
            {meta === undefined ? <>
              <span className="muted">{(retrying || retried.current) ? 'Не получили ответ от агента.' : 'Проверяем…'}</span>
              {retrying && id && <Button size="sm" onClick={() => loadAgentMeta(id, true)}>Проверить ещё раз</Button>}
            </>
              : agentOk ? <span className="muted">{agent?.label} найден{meta?.resolved?.command ? <>: <span className="mono">{meta.resolved.command}</span></> : null}</span>
                : <CliPathFix id={id} error={meta?.resolved?.error || 'Укажите путь к агенту'} onChecked={() => loadAgentMeta(id, true)} />}
            {meta?.auth === 'required' && <span className="field-warn">Агент просит войти: войдите в него в терминале или по ссылке из первого чата.</span>}
          </div>
        </li>

        <li className="firstrun-step" data-done={placesOk || undefined}>
          {placesOk ? <Check className="setup-mark" aria-label="готово" /> : <CircleAlert className="setup-mark" aria-label="нужно сделать" />}
          <div className="firstrun-body">
            <strong>Где ваши проекты</strong>
            <span className="muted">
              {root ? <>Папка со всеми проектами: <span className="mono">{root.path}</span>. Агент сам выберет нужный проект.</>
                : projects.length ? <>Открыто: {projects.map((w) => w.name).join(', ')}. Если все проекты лежат в одной папке, укажите её, и агент будет выбирать проект сам.</>
                  : 'Откройте репозиторий или выберите общую папку для нескольких проектов.'}
            </span>
            <div className="firstrun-actions">
              <Button size="sm" icon={<FolderOpen />} onClick={() => openDialog({ kind: 'workspace', stay: true })}>Открыть проект…</Button>
              <Button size="sm" onClick={() => setPicking(true)}>{root ? 'Другая папка с проектами…' : 'Папка со всеми проектами…'}</Button>
            </div>
          </div>
        </li>

        {agent?.launcher === 'gigacode' && skill && skill !== 'installed' && (
          <li className="firstrun-step" data-optional>
            <Switch checked={installSkill} onChange={setInstallSkill} label="Показывать субагентов отдельными чатами" />
            <div className="firstrun-body">
              <strong>Показывать субагентов отдельными чатами <span className="muted">· необязательно</span></strong>
              <span className="muted">Субагента запускает агент. У каждого субагента появится свой чат: в нём видно ход работы, ему можно ответить или остановить его.</span>
              <span className="muted">Для этого в папку агента запишется файл с инструкцией (навык).</span>
            </div>
          </li>
        )}
      </ol>
      <footer className="firstrun-foot">
        <button type="button" className="link-btn" disabled={busy} onClick={() => void finish(true)}>Пропустить</button>
        <span className="grow" />
        <Button variant="primary" disabled={!ready || busy} busy={busy} onClick={() => void finish(false)}>Начать работу</Button>
      </footer>
      {picking && <FolderPicker title="Папка со всеми проектами" onClose={() => setPicking(false)} onPick={(p) => void setRoot(p)} />}
    </section>
  )
}
