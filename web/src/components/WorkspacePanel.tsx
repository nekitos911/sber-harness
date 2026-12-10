import { useEffect, useId, useState, type CSSProperties } from 'react'
import { ownerWorkspace } from '../lib/actions'
import { HistoryList } from './HistoryList'
import { Files, FolderOpen, GitCompareArrows, History, LayoutList, ShieldCheck, X } from 'lucide-react'
import { failCount, useSdd } from '../lib/sdd'
import { VerdictsTab } from './panel/VerdictsTab'
import { ErrorBoundary } from './ErrorBoundary'
import { openFolder } from './WorktreeMenu'
import { activeTabOfView, setState, useActiveCwd, useFeature, useStore, wtKey } from '../store'
import { basename } from '../lib/format'
import { refreshGit, useGit } from '../lib/git'
import { Branch } from './bits'
import { BranchPicker } from './pickers/BranchPicker'
import { FilesTab } from './panel/FilesTab'
import { ChangesTab } from './panel/ChangesTab'
import { OverviewTab } from './panel/OverviewTab'
import { descendants } from '../lib/overview'
import { IconButton } from './ui'
import { RefreshButton } from './ui/RefreshButton'

const clampPanel = (w: number) => Math.round(Math.min(Math.max(window.innerWidth * 0.6, 280), Math.max(260, w)))

export function WorkspacePanel() {
  const cwd = useActiveCwd()
  const [refreshing, setRefreshing] = useState(false)
  const tab = useStore((s) => s.panelTab)
  const panelId = useId()
  const panelWidth = useStore((s) => s.panelWidth)
  const workspaces = useStore((s) => s.workspaces)
  const wtOwner = useStore((s) => (cwd ? Object.entries(s.worktrees).find(([, list]) => list.some((w) => wtKey(w.path) === wtKey(cwd)))?.[0] : undefined))
  const project = cwd ? workspaces.find((w) => w.id === wtOwner) ?? ownerWorkspace(workspaces, cwd) : undefined
  const git = useGit(cwd)
  const changed = git?.status?.files.filter((f) => !f.service).length ?? 0
  // «Вердикты» of the chat on screen (its task, the files it changed); «Показать все планы папки» drops the filter
  const activeSession = useStore((s) => { const a = activeTabOfView(s); return a?.startsWith('s:') ? a.slice(2) : null })
  const [allPlans, setAllPlans] = useState(false)
  const plans = useSdd(cwd, allPlans ? null : activeSession)
  const openOn = useFeature('open')
  const historyOn = useFeature('cli-history')
  const fails = failCount(plans)
  const hasChanges = changed > 0
  // «Обзор» of the chat on screen; a chat with helpers opens on it (who did what where), the rest as before
  const chat = useStore((s) => !!activeSession && s.sessions.find((x) => x.id === activeSession)?.kind === 'chat')
  const hasKids = useStore((s) => !!activeSession && descendants(s.sessions, activeSession).length > 0)

  // A worktree with uncommitted changes opens on «Изменения»: that is what the user came to check.
  useEffect(() => {
    if (hasChanges && !hasKids) setState({ panelTab: 'changes' })
  }, [cwd, hasChanges, hasKids])
  useEffect(() => {
    if (hasKids) setState({ panelTab: 'overview' })
  }, [activeSession, hasKids])

  if (!cwd) return null
  const name = project && wtKey(project.path) !== wtKey(cwd) ? `${project.name} / ${basename(cwd)}` : project?.name ?? basename(cwd)

  const tabs = [
    ...(chat ? [{ key: 'overview' as const, label: 'Обзор', Icon: LayoutList }] : []),
    { key: 'files' as const, label: 'Файлы', Icon: Files },
    { key: 'changes' as const, label: 'Изменения', Icon: GitCompareArrows, count: changed, countLabel: 'изменённых файлов', countClass: 'count-run' },
    ...(plans?.length || allPlans ? [{ key: 'verdicts' as const, label: 'Вердикты', Icon: ShieldCheck, count: fails, countLabel: 'провалено шагов', countClass: 'count-fail' }] : []),
    ...(historyOn ? [{ key: 'history' as const, label: 'История CLI', Icon: History }] : []),
  ]
  const active = tabs.some((item) => item.key === tab) ? tab : 'changes'

  return (
    <aside className="wpanel" aria-label="Файлы и изменения" style={{ '--panel-w': `${panelWidth}px` } as CSSProperties}>
      <button type="button" className="wpanel-resize" aria-label="Ширина правой панели" data-tip="Потяните, чтобы изменить ширину"
        onPointerDown={(e) => {
          const startX = e.clientX
          const el = e.currentTarget
          el.setPointerCapture(e.pointerId)
          const move = (ev: PointerEvent) => setState({ panelWidth: clampPanel(panelWidth - (ev.clientX - startX)) })
          const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up) }
          el.addEventListener('pointermove', move)
          el.addEventListener('pointerup', up)
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          setState({ panelWidth: clampPanel(panelWidth + (e.key === 'ArrowLeft' ? 16 : -16)) })
        }} />
      <div className="wpanel-where">
        <div className="wpanel-location">
          <strong className="ellipsis" data-tip={cwd}>{name}</strong>
          {git?.status?.branch && (
            <BranchPicker cwd={cwd} branch={git.status.branch} placement="bottom-start">
              <Branch name={git.status.branch} />
            </BranchPicker>
          )}
        </div>
        <div className="wpanel-actions" role="group" aria-label="Действия с рабочей папкой">
          {openOn && <IconButton label="Открыть папку в файловом менеджере" icon={<FolderOpen />} onClick={() => openFolder(cwd)} />}
          <RefreshButton compact busy={refreshing} tip="Обновить git-статус" onClick={async () => {
            setRefreshing(true)
            try { await refreshGit(cwd) } finally { setRefreshing(false) }
          }} />
          <IconButton label="Скрыть панель" icon={<X />} onClick={() => setState({ panel: false, panelOverlay: false })} />
        </div>
      </div>
      <div className="wpanel-head" role="tablist" aria-label="Раздел панели" onKeyDown={(e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
        const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        const index = buttons.findIndex((button) => button === e.target)
        if (index < 0) return
        e.preventDefault()
        const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1
          : (index + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
        buttons[next].click()
        buttons[next].focus()
      }}>
        {tabs.map(({ key, label, Icon, count, countLabel, countClass }) => (
          <button key={key} type="button" className="wpanel-tab" role="tab" id={`${panelId}-${key}`}
            aria-controls={panelId} aria-selected={active === key} aria-label={label} tabIndex={active === key ? 0 : -1}
            onClick={() => setState({ panelTab: key })} data-tip={count ? `${label}: ${countLabel} ${count}` : label}>
            <Icon aria-hidden />
            <span className="wtab-text ellipsis">{label}</span>
            {!!count && <span className={`count num ${countClass}`} aria-label={`${countLabel}: ${count}`}>{count}</span>}
          </button>
        ))}
      </div>
      <div className="wpanel-body" id={panelId} role="tabpanel" aria-labelledby={`${panelId}-${active}`} tabIndex={0} key={`${cwd}|${active}`}>
        <ErrorBoundary key={active} area={active === 'overview' ? 'обзор' : active === 'files' ? 'файлы' : active === 'verdicts' ? 'вердикты' : active === 'history' ? 'историю' : 'изменения'}>
          {active === 'overview' && chat && activeSession ? <OverviewTab key={activeSession} sessionId={activeSession} />
            : active === 'history' && historyOn ? <div className="wpanel-section"><HistoryList cwd={cwd} /></div>
            : active === 'files' ? <FilesTab key={cwd} cwd={cwd} status={git?.status ?? null} />
            : active === 'verdicts' && (plans?.length || allPlans) ? <VerdictsTab cwd={cwd} plans={plans ?? []} scope={activeSession ? { all: allPlans, set: setAllPlans } : undefined} />
              : <ChangesTab key={cwd} cwd={cwd} />}
        </ErrorBoundary>
      </div>
    </aside>
  )
}
