import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { HomeView, SetupScreen } from './views/HomeView'
import { useCompact, useRail } from './lib/useMedia'
import { RotateCw, WifiOff } from 'lucide-react'
import { desktopPanel, canNavigate, getState, navigate, setState, tabDomId, tabKey, useStore, wtKey, type Screen, type Tab } from './store'
import { requestCloseTabs } from './lib/sessionActions'
import { reconnectNow } from './ws'
import { TopBar } from './components/TopBar'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { MissingOrchestrationSkill } from './components/HarnessSkillInstall'
import { WorkspacePanel } from './components/WorkspacePanel'
import { DesktopCloseDialog } from './components/DesktopCloseDialog'
import { Dialogs } from './components/Dialogs'
import { Toasts } from './components/Toasts'
import { Loading } from './components/bits'
import { CommandPalette } from './components/CommandPalette'
import { TooltipLayer } from './components/ui'
import { ErrorBoundary } from './components/ErrorBoundary'
import { FindBar } from './components/chat/FindBar'
import { TabVisible } from './lib/live'
import { useGitWatch } from './lib/git'
import { isClipboardDirectory } from './lib/attachments'
import { useUnreadTitle } from './lib/notify'
import { modKey } from './lib/keys'

/** Buttons that change something on the server (blocked while there is no connection). */
const MUTATING = '.btn-primary, .composer-send, [data-mutates]'

// Load secondary screens only when opened. Shared modules stay in the application shell.
const WorktreeHome = lazy(() => import('./views/WorktreeHome').then(m => ({ default: m.WorktreeHome })))
const DiffView = lazy(() => import('./views/DiffView').then(m => ({ default: m.DiffView })))
const RecordedDiffView = lazy(() => import('./views/DiffView').then(m => ({ default: m.RecordedDiffView })))
const HistoryView = lazy(() => import('./views/HistoryView').then(m => ({ default: m.HistoryView })))
const AgentsView = lazy(() => import('./views/AgentsView').then(m => ({ default: m.AgentsView })))
const InboxView = lazy(() => import('./views/InboxView').then(m => ({ default: m.InboxView })))
const PrsView = lazy(() => import('./views/PrsView').then(m => ({ default: m.PrsView })))
const SettingsView = lazy(() => import('./views/SettingsView').then(m => ({ default: m.SettingsView })))
const ChatView = lazy(() => import('./views/ChatView').then(m => ({ default: m.ChatView })))
const TerminalView = lazy(() => import('./views/TerminalView'))
const BoardView = lazy(() => import('./views/BoardView').then((m) => ({ default: m.BoardView })))
const FileView = lazy(() => import('./views/FileView'))

export function App() {
  const sidebar = useStore((s) => s.sidebar)
  const width = useStore((s) => s.sidebarWidth)
  const panel = useStore(desktopPanel)
  const sbOverlay = useStore((s) => s.sbOverlay)
  const panelOverlay = useStore((s) => s.panelOverlay)
  const compact = useCompact()
  const rail = useRail()
  const view = useStore((s) => s.view)
  const settingsOpen = view.kind === 'screen' && view.screen === 'settings'
  const workspace = view.kind === 'wt' && !isClipboardDirectory(view.cwd) ? view.cwd : null
  const drawer = rail && sbOverlay ? 'workspace-sidebar' : compact && panelOverlay && workspace ? 'workspace-panel' : null
  const wt = useStore((s) => s.wt)
  const conn = useStore((s) => s.conn)
  const hasDirtyFiles = useStore((s) => Object.values(s.dirty).some(Boolean))
  const [palette, setPalette] = useState(false)
  const openPalette = useCallback(() => setPalette(true), [])
  const [pageFind, setPageFind] = useState(0) // Ctrl/⌘+F outside a chat and the settings: each press refocuses
  const mainRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!hasDirtyFiles) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [hasDirtyFiles])

  // No connection: actions that change something do nothing but say why (navigation and reading still work).
  useEffect(() => {
    if (conn === 'open') return
    const block = (e: MouseEvent) => {
      if (!(e.target as Element).closest?.(MUTATING)) return
      e.preventDefault()
      e.stopPropagation()
    }
    document.addEventListener('click', block, true)
    return () => document.removeEventListener('click', block, true)
  }, [conn])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // e.code: Ctrl+K on the Russian layout is e.key «л»
      if (modKey(e) && e.code === 'KeyK' && !document.querySelector('dialog[open]')) { e.preventDefault(); setPalette(true) }
      // Ctrl/⌘+F that the chat or settings did not take: find on the visible screen (the desktop window has no find of its own)
      if (modKey(e) && e.code === 'KeyF' && !e.shiftKey && !e.altKey && !e.defaultPrevented && !document.querySelector('dialog[open]')) {
        e.preventDefault()
        setPageFind((n) => n + 1)
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') &&
          !e.defaultPrevented && !document.querySelector('dialog[open], [role="menu"]') &&
          !(e.target instanceof Element && e.target.closest('input, textarea, [contenteditable], .xterm'))) {
        const direction = e.key === 'ArrowLeft' ? 'back' : 'forward'
        e.preventDefault()
        if (canNavigate(getState(), direction)) navigate(direction)
      }
      // Close the active tab: Ctrl/⌘+W where the browser lets it through, Alt+W always (e.code: any keyboard layout).
      if (e.code === 'KeyW' && !e.shiftKey && ((modKey(e) && !e.altKey) || (e.altKey && !e.ctrlKey && !e.metaKey))) {
        const st = getState()
        if (st.view.kind !== 'wt' || st.view.overview || e.defaultPrevented || document.querySelector('dialog[open]')) return
        const active = st.wt[wtKey(st.view.cwd)]?.active
        if (!active) return
        e.preventDefault()
        requestCloseTabs(st.view.cwd, [active])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Overlays (narrow window) close on navigation (the panel stays with its worktree) and on Esc.
  useEffect(() => {
    const { sbOverlay, panelOverlay } = getState()
    if (sbOverlay || (view.kind !== 'wt' && panelOverlay)) {
      setState(view.kind === 'wt' ? { sbOverlay: false } : { sbOverlay: false, panelOverlay: false })
    }
  }, [view])
  useEffect(() => {
    if (!drawer) return
    const pane = document.getElementById(drawer)
    if (!pane?.contains(document.activeElement)) {
      pane?.querySelector<HTMLElement>('.sb-search input, .wpanel-tab[aria-selected="true"]')?.focus({ preventScroll: true })
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open], .popover')) return
      e.preventDefault()
      setState({ sbOverlay: false, panelOverlay: false })
      document.querySelector<HTMLElement>(`.topbar [aria-controls="${drawer}"]`)?.focus({ preventScroll: true })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawer])

  // the page-wide find belongs to the screen it was opened on
  useEffect(() => setPageFind(0), [view])
  useUnreadTitle()
  // The worktree on screen keeps its git state fresh (tab badges, panel, sidebar counts).
  useGitWatch(workspace)

  const here = view.kind === 'wt' ? wtKey(view.cwd) : null
  const hereTabs = here ? wt[here] : undefined
  const showsTab = view.kind === 'wt' && !view.overview && !!hereTabs?.tabs.some((t) => tabKey(t) === hereTabs.active)
  const desktop = useStore((s) => s.desktop)

  // The desktop window has no title bar of its own: the app's top bar is the place to drag, double-click and resize the window.
  useEffect(() => {
    if (!desktop) return
    const el = document.documentElement
    el.dataset.desktop = desktop.platform
    const off = desktop.onMaximized((value) => setState({ desktop: { ...desktop, maximized: value } }))
    return () => { delete el.dataset.desktop; off?.() }
  }, [desktop?.maximizable]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="app" data-settings={settingsOpen || undefined} data-sidebar={rail || sidebar} data-conn={conn} data-compact={compact || undefined} data-rail={(rail ? !sbOverlay : !sidebar) || undefined} data-sb-overlay={(rail && sbOverlay) || undefined}
      data-desktop={desktop ? 'on' : undefined}
      data-platform={desktop?.platform}
      style={{ '--sb-w': rail || !sidebar ? '48px' : `${width}px` } as CSSProperties}>
      <ErrorBoundary area="верхнюю панель"><TopBar onCommand={openPalette} /></ErrorBoundary>
      <div id="workspace-sidebar" className="workspace-sidebar-slot" hidden={settingsOpen} inert={drawer === 'workspace-panel'}><ErrorBoundary area="боковую панель"><Sidebar /></ErrorBoundary></div>
      <main className="main" ref={mainRef} inert={!!drawer}>
        {pageFind > 0 && <FindBar root={mainRef} focusKey={pageFind} label="Найти на странице" mark="page-find" className="page-find-anchor" onClose={() => setPageFind(0)} />}
        <ConnectionBanner />
          <MissingOrchestrationSkill />
        <div className="panels">
          {view.kind === 'screen' && (
            <section className="tabpanel" key={view.screen}>
              <ErrorBoundary area={SCREEN_AREA[view.screen]}><ScreenContent screen={view.screen} /></ErrorBoundary>
            </section>
          )}
          {/* Previously visited tabs stay mounted (terminals, scroll, drafts); only the active one of the shown worktree is visible. */}
          {Object.entries(wt).flatMap(([k, e]) => e.tabs.map((t) => {
            const key = tabKey(t)
            const shown = showsTab && k === here && e.active === key
            const id = tabDomId(e.cwd, key)
            return <TabPanel key={id} id={id} tab={t} active={shown} owner={e.cwd} />
          }))}
          {view.kind === 'wt' && !showsTab && (
            <section className="tabpanel" key={`home:${here}`}>
              <ErrorBoundary area="рабочее дерево"><Suspense fallback={<Loading />}><WorktreeHome cwd={view.cwd} /></Suspense></ErrorBoundary>
            </section>
          )}
        </div>
      </main>
      {workspace && (compact ? panelOverlay : panel) && <ErrorBoundary area="панель файлов и изменений"><WorkspacePanel /></ErrorBoundary>}
      {drawer && (
        <div className="overlay-scrim" aria-hidden onClick={() => setState({ sbOverlay: false, panelOverlay: false })} />
      )}
      <AppServices />
      {palette && <ErrorBoundary area="палитру команд"><CommandPalette onClose={() => setPalette(false)} /></ErrorBoundary>}
    </div>
  )
}

const SCREEN_AREA: Record<Screen, string> = { home: 'главную', board: 'доску задач', agents: 'агентов', prs: 'пулл-реквесты', inbox: 'входящие', settings: 'настройки', setup: 'первый запуск' }

function ScreenContent({ screen }: { screen: Screen }) {
  switch (screen) {
    case 'home': return <HomeView />
    case 'board': return <Suspense fallback={<Loading />}><BoardView /></Suspense>
    case 'agents': return <Suspense fallback={<Loading />}><AgentsView /></Suspense>
    case 'prs': return <Suspense fallback={<Loading />}><PrsView /></Suspense>
    case 'inbox': return <Suspense fallback={<Loading />}><InboxView /></Suspense>
    case 'settings': return <Suspense fallback={<Loading label="Настройки…" />}><SettingsView /></Suspense>
    case 'setup': return <SetupScreen />
  }
}

// These components have their own subscriptions. A tab change alone doesn't invalidate them.
const AppServices = memo(function AppServices() {
  return <>
    <StatusBar />
    <DesktopCloseDialog />
    <ErrorBoundary area="диалог"><Dialogs /></ErrorBoundary>
    <ErrorBoundary area="уведомления"><Toasts /></ErrorBoundary>
    <AuthExpired />
    <TooltipLayer />
  </>
})

type TabProps = { tab: Tab; active: boolean; owner: string }

const TabPanel = memo(function TabPanel({ id, tab, active, owner }: TabProps & { id: string }) {
  return <section id={`panel-${id}`} className="tabpanel" role="tabpanel"
    aria-labelledby={`tab-${id}`} tabIndex={active ? 0 : undefined} hidden={!active}>
    <ErrorBoundary area={tab.kind === 'session' ? 'эту сессию' : tab.kind === 'file' ? 'файл' : 'изменения'}>
      <TabVisible.Provider value={active}><TabContent tab={tab} active={active} owner={owner} /></TabVisible.Provider>
    </ErrorBoundary>
  </section>
})

function TabContent({ tab, active, owner }: TabProps) {
  const [visited, setVisited] = useState(active)
  if (active && !visited) setVisited(true)
  if (!active && !visited) return null
  switch (tab.kind) {
    case 'session': return <SessionTab id={tab.id} active={active} />
    case 'file': return <Suspense fallback={<Loading />}><FileView cwd={tab.cwd} path={tab.path} active={active} /></Suspense>
    case 'diff': return <Suspense fallback={<Loading />}><DiffView cwd={tab.cwd} path={tab.path} rev={tab.rev} scope={tab.scope} /></Suspense>
    case 'recorded-diff': return <Suspense fallback={<Loading />}><RecordedDiffView tab={tab} active={active} /></Suspense>
    case 'history': return <Suspense fallback={<Loading />}><HistoryView tab={tab} owner={owner} /></Suspense>
  }
}

function SessionTab({ id, active }: { id: string; active: boolean }) {
  const kind = useStore((s) => s.sessions.find((x) => x.id === id)?.kind)
  if (!kind) return <Loading />
  if (kind === 'terminal') return <Suspense fallback={<Loading />}><TerminalView id={id} active={active} /></Suspense>
  return <Suspense fallback={<Loading />}><ChatView id={id} active={active} /></Suspense>
}

function ConnectionBanner() {
  const conn = useStore((s) => s.conn)
  const attempt = useStore(s => s.connectionAttempt ?? 0)
  const loaded = useStore((s) => s.loaded)
  const expired = useStore((s) => s.authExpired)
  if (conn === 'open' || expired || attempt < 5) return null
  return (
    <div className="banner" role="alert">
      <WifiOff aria-hidden />
      {loaded ? 'Пока нет связи с Harness. Повторяем подключение автоматически.' : 'Harness недоступен. Проверьте, запущен ли он на этом компьютере.'}
      <button type="button" className="btn btn-sm" disabled={conn === 'connecting'} onClick={reconnectNow}>Повторить сейчас</button>
    </div>
  )
}

/** The server restarted with a new token: nothing works until the page reloads, so block and say so. */
function AuthExpired() {
  const expired = useStore((s) => s.authExpired)
  const dirty = useStore((s) => Object.values(s.dirty).some(Boolean))
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (!expired) return
    const el = dialog.current
    el?.showModal()
    return () => el?.close()
  }, [expired])
  if (!expired) return null
  return (
    <dialog ref={dialog} className="auth-card" closedby="none" role="alertdialog" aria-labelledby="auth-title" aria-describedby="auth-text"
      onCancel={e => e.preventDefault()}>
      <h2 id="auth-title">Сервер перезапущен</h2>
      <p id="auth-text">
        Обновите страницу для подключения. Вкладки и черновики сообщений сохранятся.
        {dirty && <strong> Несохранённые правки в открытых файлах будут потеряны.</strong>}
      </p>
      <button type="button" className="btn" onClick={() => window.location.reload()}>
        <RotateCw aria-hidden />
        Обновить
      </button>
    </dialog>
  )
}
