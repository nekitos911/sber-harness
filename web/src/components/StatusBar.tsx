import { useEffect, useRef, useState } from 'react'
import { Check, CircleHelp, RefreshCw, Settings2, TriangleAlert, X } from 'lucide-react'
import { api, errorText } from '../api'
import { activeTabOfView, openScreen, setState, useActiveCwd, useFeature, useStore, toast } from '../store'
import { loadAgentMeta, useAgentMeta, useOrchestrationSkillAgent } from '../lib/agents'
import { runAction } from '../lib/jobs'
import { InstallFile } from '../views/SettingsView'
import { Button, Popover } from './ui'
import { WorkflowTools } from './WorkflowTools'

interface McpServer { name: string; enabled: boolean; ok: boolean | null; checked?: boolean; error?: string; problem?: string; roles?: ('tasks' | 'pr')[]; tools?: { name: string }[] }

/** What the usual services are for, in words; the id stays next to it. */
const PURPOSE = { tasks: 'Трекер задач', pr: 'Пулл-реквесты' }

function SkillStatus({ id }: { id: string | null }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const cwd = useActiveCwd()
  const session = useStore((s) => {
    const tab = activeTabOfView(s)
    return tab?.startsWith('s:') ? s.sessions.find((item) => item.id === tab.slice(2)) : undefined
  })
  const hasTools = useFeature('workflow-tools')
  const query = session ? `?sessionId=${encodeURIComponent(session.id)}` : cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
  const missing = session?.nativeWorkflow?.missingResource
  const fallbackAgent = useStore((s) => s.agents.find((a) => a.launcher === 'gigacode')?.id
    ?? s.defaultAgent ?? s.agents[0]?.id ?? null)
  const loaded = useStore((s) => s.loaded)
  const toolAgent = session?.kind === 'chat' ? session.agent : id || fallbackAgent
  const lookup = id || (open ? toolAgent : null)
  const meta = useAgentMeta(lookup)
  const state = id ? meta?.skills?.['harness-orchestration'] : undefined
  const action = state === 'missing' ? 'Установить' : state === 'different' ? 'Обновить' : ''
  const label = state === 'installed' ? 'Навык установлен' : state === 'different' ? 'Другая версия навыка'
    : state === 'missing' ? 'Навык не установлен' : meta === undefined ? 'Проверяем навык…' : 'Статус навыка недоступен'
  return <>
    <button ref={anchor} type="button" className="sb-mcp skill-status" aria-haspopup="dialog" aria-expanded={open}
      data-attention={action || missing ? true : undefined} data-tip={id ? label : 'Навыки и команды'} onClick={() => setOpen(!open)}>
      {(action || missing) && <TriangleAlert aria-hidden />}<span>Навыки<span className="skill-status-long"> и команды</span></span>
      {missing ? <span className="skill-status-action">OpenSpec<span className="skill-status-long"> недоступен</span></span>
        : action && <span className="skill-status-action">{action}<span className="skill-status-long"> навык</span></span>}
      {state === 'installed' && !missing && <span className="skill-installed-mark" aria-label="Навык оркестрации установлен"><Check aria-hidden /></span>}
    </button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} placement="top-start" label="Навыки и команды" role="dialog" className="sb-mcp-pop sb-skill">
      <div className="sb-mcp-head"><strong>Навыки и команды</strong><button type="button" className="icon-btn icon-btn-sm" aria-label="Закрыть" onClick={() => { setOpen(false); anchor.current?.focus() }}><X /></button></div>
      {id && state ? <InstallFile key={id} id={id} kind="skills" name="harness-orchestration" target="~/.gigacode/skills/harness-orchestration/SKILL.md" title="Навык оркестрации" action="Установить навык" />
        : <><span className="muted" role="status">{!loaded ? 'Загрузка профилей…' : id ? label : 'Для навыка оркестрации нужен включённый профиль GigaCode.'}</span>
          {id && meta !== undefined && <Button size="sm" onClick={() => loadAgentMeta(id, true)}>Проверить снова</Button>}</>}
      {open && hasTools && toolAgent && <WorkflowTools key={toolAgent + query} agent={toolAgent} query={query} missing={missing} />}
      {open && loaded && (!hasTools || !toolAgent) && <section className="sb-workflow-tools" aria-label="Инструменты OpenSpec">
        <strong>OpenSpec</strong>
        <p className="muted">{hasTools ? 'Сервер не сообщил профиль для проверки.' : 'Запущенный сервер не поддерживает проверку инструментов проекта.'}</p>
        {meta?.userCommands?.some((name) => /^(?:opsx|openspec)[-:]/i.test(name)) && <>
          <small className="muted">Обнаружено в профиле агента</small>
          <ul className="workflow-catalog">{meta.userCommands.filter((name) => /^(?:opsx|openspec)[-:]/i.test(name)).map((name) => <li key={name}><code>{name}</code></li>)}</ul>
        </>}
      </section>}
    </Popover>
  </>
}

export function StatusBar() {
  const conn = useStore((s) => s.conn)
  const version = useStore((s) => s.version)
  const [mcp, setMcp] = useState<McpServer[] | null>(null)
  const [open, setOpen] = useState(false)
  const mcpBtn = useRef<HTMLButtonElement>(null)

  const canReconnect = useFeature('mcp-connections')
  const canInstall = useFeature('skills-install')
  const skillAgent = useOrchestrationSkillAgent()
  const jobs = useStore((s) => s.jobs)
  useEffect(() => {
    if (conn !== 'open') return
    let version = 0
    const refresh = () => {
      const ticket = ++version
      api<McpServer[]>('GET', '/mcp/servers?passive=1').then((rows) => { if (ticket === version) setMcp(rows) }, () => { if (ticket === version) setMcp(null) })
    }
    refresh()
    window.addEventListener('mcp-changed', refresh)
    window.addEventListener('mcp-status-changed', refresh)
    return () => { ++version; window.removeEventListener('mcp-changed', refresh); window.removeEventListener('mcp-status-changed', refresh) }
  }, [conn, open])

  const reconnect = (name: string) => runAction(`mcp-reconnect:${name}`, `Переподключаем ${name}`, async () => {
    try {
      const row = await api<McpServer>('POST', '/mcp/servers/' + encodeURIComponent(name) + '/reconnect')
      window.dispatchEvent(new Event('mcp-status-changed'))
      setMcp((rows) => rows?.map((old) => old.name === name ? row : old) ?? null)
      const label = row.roles?.map((role) => PURPOSE[role]).filter(Boolean).join(' · ') || name
      if (row.ok && !row.problem) toast(`${label}: подключено, инструментов ${row.tools?.length ?? 0}`, 'ok')
      else toast(`${label}: ${row.problem ?? row.error ?? 'не отвечает'}`, 'error')
    } catch (e) {
      setMcp((rows) => rows?.map((old) => old.name === name ? { ...old, ok: false, problem: undefined, error: errorText(e) } : old) ?? null)
      toast(`${name}: ${errorText(e)}`, 'error')
    }
  })
  const enabled = mcp?.filter((m) => m.enabled) ?? []
  const services = enabled.filter((m) => m.roles?.length)
  const checked = services.filter((m) => m.checked)
  const broken = checked.filter((m) => !m.ok || m.problem)

  const connection = conn === 'open' ? 'Подключено' : conn === 'connecting' ? 'Подключение…' : 'Нет связи'
  const needsCheck = conn === 'open' && broken.length > 0
  const heading = 'Сервисы'
  const label = needsCheck ? 'Проверить сервисы' : 'Сервисы'
  return (
    <footer className="statusbar">
      {version && <span className="mono muted" title={version.builtAt ? `Сборка от ${new Date(version.builtAt).toLocaleString('ru-RU')}` : 'Версия харнеса'}>v{version.version}</span>}
      <SkillStatus id={canInstall ? skillAgent : null} />
      <button ref={mcpBtn} type="button" className="sb-mcp end" data-bad={needsCheck || undefined}
        aria-expanded={open} aria-haspopup="dialog" aria-label={label} data-tip="Подключения для задач и PR" onClick={() => setOpen(!open)}>
        {needsCheck && <TriangleAlert className="sb-service-warning" aria-hidden />}<span className="sb-service-text">{label}</span>
        {services.length ? <span className="num">{services.length}</span> : null}
      </button>
      <span className="conn" data-state={conn} title={connection}><span>{connection}</span></span>
      <Popover anchor={mcpBtn} open={open} onClose={() => setOpen(false)} placement="top-end" label={heading} role="dialog" className="sb-mcp-pop">
        <div className="sb-mcp-head">
          <strong>{heading}</strong>
          <button type="button" className="icon-btn icon-btn-sm" aria-label="Закрыть" onClick={() => { setOpen(false); mcpBtn.current?.focus() }}><X /></button>
        </div>
        {mcp && conn === 'open' ? <>
            {services.length === 0 && <p className="muted">Сервисы задач и PR пока не подключены.</p>}
            {services.map((m) => {
              const purpose = m.roles?.map((role) => PURPOSE[role]).join(' · ')
              const error = m.problem || m.error
              const known = m.checked
              const ok = known && m.ok && !error
              return <div key={m.name} className="sb-mcp-row" data-bad={(known && !ok) || undefined}>
                {known ? (ok ? <Check aria-hidden /> : <X aria-hidden />) : <CircleHelp className="muted" aria-hidden />}
                <div className="sb-mcp-name"><strong>{purpose || m.name}</strong>
                  <small>{m.name}</small>
                </div>
                {!known && m.roles?.length ? <Button size="sm" variant="ghost" busy={jobs.some(j => j.actionKey === 'probe:' + m.name)}
                  onClick={() => void runAction('probe:' + m.name, 'Проверяем подключение', async () => {
                    const role = m.roles![0]
                    const result = await api<Record<string, { ok?: boolean; missing?: string[]; error?: string }>>('GET', '/integrations/check?kind=' + role)
                    window.dispatchEvent(new Event('mcp-status-changed'))
                    const check = result[role]
                    if (!check?.ok || check.missing?.length) throw new Error(check?.error || (check?.missing?.length ? 'Недоступны инструменты: ' + check.missing.join(', ') : 'Подключение не подтверждено'))
                  })}>Проверить</Button> : canReconnect && known && !ok
                  ? <Button size="sm" variant="ghost" aria-label={'Переподключить ' + m.name} busy={jobs.some((j) => j.actionKey === `mcp-reconnect:${m.name}`)}
                    icon={<RefreshCw />} onClick={() => void reconnect(m.name)}>Переподключить</Button>
                  : <span className="muted">{known ? (ok ? 'Подключено' : 'Ошибка') : 'Не проверено'}</span>}
                {error && <div className="sb-mcp-err" role="status">
                  {/UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|CERT_UNTRUSTED/i.test(error)
                    && <p>Не удалось проверить цепочку сертификатов. Если корень есть в хранилище Windows, проверьте, что Node не ниже 22.9 (иначе хранилище ему не видно). Если корня нет ни в хранилище, ни у Node, укажите его файлом: <code>mcpCaFile</code> в <code>harness.config.local.json</code> ведёт на PEM, после чего Harness перезапускается; добавленный корень дополняет хранилище, а не заменяет его.</p>}
                  {error}
                </div>}
              </div>
            })}
          </> : <p className="muted">{conn === 'open' ? 'Состояние сервисов пока недоступно.' : 'Сервисы проверяются после подключения.'}</p>}
          <div className="sb-status-actions">
            <Button size="sm" variant="ghost" icon={<Settings2 />} onClick={() => {
              setOpen(false); setState({ settingsCategory: 'tasks-connection' }); openScreen('settings')
            }}>Настроить подключения</Button>
            {enabled.length > services.length && <Button size="sm" variant="ghost" onClick={() => {
              setOpen(false); setState({ settingsCategory: 'MCP' }); openScreen('settings')
            }}>MCP агентов · {enabled.length - services.length}</Button>}
          </div>
      </Popover>
    </footer>
  )
}
