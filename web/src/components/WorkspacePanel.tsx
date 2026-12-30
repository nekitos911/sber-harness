import { useCompact } from '../lib/useMedia'
import { useId, useState, type CSSProperties } from 'react'
import { loadWorktreesOf } from '../ws'
import { ownerWorkspace } from '../lib/actions'
import { loadHistory } from '../lib/history'
import { HistoryList } from './HistoryList'
import { Files, FolderOpen, GitCompareArrows, History, LayoutList, X } from 'lucide-react'
import { failCount, useSdd } from '../lib/sdd'
import { VerdictsTab } from './panel/VerdictsTab'
import { ErrorBoundary } from './ErrorBoundary'
import { openFolder } from './WorktreeMenu'
import { togglePanel, panelChatId, panelContext, panelOverviewDefault, panelPreference, selectPanelTab, setState, useActiveCwd, useFeature, useStore, wtKey } from '../store'
import { basename } from '../lib/format'
import { refreshGit, useGit } from '../lib/git'
import { projectLabels, worktreeHead } from '../lib/workContext'
import { useSbPrefs } from './WorkspaceParams'
import { Branch } from './bits'
import { BranchPicker } from './pickers/BranchPicker'
import { TeamTrees } from './panel/TeamTrees'
import { FilesTab } from './panel/FilesTab'
import { ChangesTab } from './panel/ChangesTab'
import { OverviewTab } from './panel/OverviewTab'
import { resolvePanelTab } from '../lib/panelTabs'
import { IconButton } from './ui'
import { RefreshButton } from './ui/RefreshButton'

const clampPanel = (w: number) => Math.round(Math.min(Math.max(window.innerWidth * 0.6, 280), Math.max(260, w)))

export function WorkspacePanel() {
  const cwd = useActiveCwd()
  const [refreshing, setRefreshing] = useState(false)
  const [refreshId, setRefreshId] = useState(0)
  const [openError, setOpenError] = useState<{ cwd: string; message: string }>()
  const compact = useCompact()
  const tab = useStore(panelPreference)
  const panelId = useId()
  const panelWidth = useStore((s) => s.panelWidth)
  const workspaces = useStore((s) => s.workspaces)
  const aliases = useSbPrefs().projectNames
  const wtOwner = useStore((s) => (cwd ? Object.entries(s.worktrees).find(([, list]) => list.some((w) => wtKey(w.path) === wtKey(cwd)))?.[0] : undefined))
  const tree = useStore(s => cwd && wtOwner ? s.worktrees[wtOwner]?.find(w => wtKey(w.path) === wtKey(cwd)) : undefined)
  const project = cwd ? workspaces.find((w) => w.id === wtOwner) ?? ownerWorkspace(workspaces, cwd) : undefined
  const git = useGit(cwd)
  const changed = git?.status?.files.filter((f) => !f.service).length ?? 0
  // «Вердикты» of the chat on screen (its task, the files it changed); «Показать все планы папки» drops the filter
  const activeSession = useStore(panelChatId)
  const context = cwd ? panelContext(cwd, activeSession) : ''
  const [allPlansContext, setAllPlansContext] = useState<string | null>(null)
  const allPlans = allPlansContext === context
  const plans = useSdd(cwd, allPlans ? null : activeSession)
  const openOn = useFeature('open')
  const historyOn = useFeature('cli-history')
  const shared = project?.kind === 'root' && wtKey(project.path) === wtKey(cwd ?? '')
  const overviewByDefault = useStore(panelOverviewDefault)
  const issues = useStore((s) => s.sessions.find((session) => session.id === activeSession)?.nativeWorkflow?.openIssues ?? 0)

  if (!cwd) return null
  const showTree = project && wtKey(project.path) !== wtKey(cwd) && !/^plan-[a-f0-9]{6}-/i.test(basename(cwd))
  const projectName = project && projectLabels(workspaces, aliases).get(project.id)
  const name = shared ? 'Общая папка' : showTree ? `${projectName} / ${basename(cwd)}` : projectName ?? basename(cwd)

  const tabs = [
    { key: 'overview' as const, label: 'Работа', Icon: LayoutList, count: issues, countLabel: 'открытых замечаний', countClass: 'count-fail' },
    { key: 'files' as const, label: 'Файлы', Icon: Files },
    { key: 'changes' as const, label: 'Git', Icon: GitCompareArrows, count: changed, countLabel: 'локальных изменений', countClass: 'count-run' },
    ...(historyOn ? [{ key: 'history' as const, label: 'История', Icon: History }] : []),
  ]
  const active = resolvePanelTab(tab, tabs.map((item) => item.key), overviewByDefault)
  const refreshLabel = { verdicts: 'Обновить планы', files: 'Обновить список файлов', history: 'Обновить историю GigaCode', overview: 'Обновить рабочие деревья', changes: 'Обновить статус Git' }[active] ?? 'Обновить'

  return (
    <aside id="workspace-panel" className="wpanel" aria-label="Файлы и изменения" style={{ '--panel-w': `${panelWidth}px` } as CSSProperties}>
      <button type="button" className="wpanel-resize" aria-label="Ширина правой панели" data-tip="Потяните, чтобы изменить ширину"
        onPointerDown={(e) => {
          const startX = e.clientX
          const el = e.currentTarget
          el.setPointerCapture(e.pointerId)
          const move = (ev: PointerEvent) => setState({ panelWidth: clampPanel(panelWidth - (ev.clientX - startX)) })
          const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('lostpointercapture', up) }
          el.addEventListener('pointermove', move)
          el.addEventListener('lostpointercapture', up)
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          setState({ panelWidth: clampPanel(panelWidth + (e.key === 'ArrowLeft' ? 16 : -16)) })
        }} />
      <div className="wpanel-where">
        <div className="wpanel-location">
          <strong className="ellipsis" data-tip={cwd}>{name}</strong>
          {git?.status && tree?.available !== false && (
            <BranchPicker cwd={cwd} branch={git.status.branch} placement="bottom-start">
              <Branch name={git.status.branch || (tree && !tree.branch && worktreeHead(tree)) || 'HEAD'} />
            </BranchPicker>
          )}
        </div>
        <div className="wpanel-actions" role="group" aria-label="Действия с рабочей папкой">
          {openOn && <IconButton label="Открыть папку в файловом менеджере" icon={<FolderOpen />} onClick={() => {
            setOpenError(undefined)
            void openFolder(cwd, message => setOpenError({ cwd, message }))
          }} />}
          <RefreshButton compact busy={refreshing} tip={refreshLabel} onClick={async () => {
            setRefreshing(true)
            try {
              if (active === 'history') await loadHistory(cwd, true)
              else if (shared) {
                await loadWorktreesOf(workspaces.filter((p) => p.isGit).map((p) => p.id))
                setRefreshId(n => n + 1)
              } else if (active === 'files') setRefreshId(n => n + 1)
              else {
                if (active === 'overview' && project?.isGit) await loadWorktreesOf([project.id])
                await refreshGit(cwd, true)
              }
            } finally { setRefreshing(false) }
          }} />
          <IconButton label="Скрыть панель" icon={<X />} onClick={() => togglePanel(compact, false)} />
        </div>
      </div>
      {openError?.cwd === cwd && <div className="wpanel-note" role="status">Не удалось открыть папку. {openError.message}{' '}
        <button type="button" className="link-btn" onClick={() => setOpenError(undefined)}>Скрыть</button></div>}
      <div className="wpanel-head" role="tablist" aria-label="Раздел панели" onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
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
            onClick={() => selectPanelTab(key)} data-tip={count ? `${label}: ${countLabel} ${count}` : label}>
            <Icon aria-hidden />
            <span className="wtab-text ellipsis">{label}</span>
            {!!count && <span className={`count num ${countClass}`} aria-label={`${countLabel}: ${count}`}>{count}</span>}
          </button>
        ))}
      </div>
      <div className="wpanel-body" id={panelId} role="tabpanel" aria-labelledby={`${panelId}-${active}`} tabIndex={0} key={`${active === 'overview' || shared ? context : cwd}|${active}|${refreshId}`}>
        <ErrorBoundary key={active} area={active === 'overview' ? 'обзор' : active === 'files' ? 'файлы' : active === 'history' ? 'историю' : 'изменения'}>
          {active === 'overview' ? <>
            {tab !== 'verdicts' && activeSession && <OverviewTab sessionId={activeSession} />}
            {!activeSession && (shared ? <TeamTrees cwd={cwd} section="changes" /> : <div className="wpanel-empty"><strong>Работа в этой папке</strong><p>Откройте чат, чтобы увидеть его план и исполнителей.</p></div>)}
            {plans && (plans.length > 0 || tab === 'verdicts' || allPlans) && <details className="work-verdicts" key={tab} open={tab === 'verdicts' || undefined}>
              <summary>Вердикты и планы папки{failCount(plans) > 0 && ` · провалено: ${failCount(plans)}`}</summary>
              <VerdictsTab cwd={cwd} plans={plans} scope={activeSession ? { all: allPlans, set: (all) => setAllPlansContext(all ? context : null) } : undefined} />
            </details>}
            {tab === 'verdicts' && activeSession && <OverviewTab sessionId={activeSession} />}
          </> : active === 'history' && historyOn ? <div className="wpanel-section panel-history"><h3>История GigaCode</h3><HistoryList cwd={cwd} /></div>
            : active === 'files' && shared ? <TeamTrees cwd={cwd} section="files" />
            : active === 'files' ? <FilesTab cwd={cwd} status={git?.status ?? null} plans={plans ?? []} />
            : shared ? <TeamTrees cwd={cwd} section="changes" /> : <ChangesTab cwd={cwd} />}
        </ErrorBoundary>
      </div>
    </aside>
  )
}
