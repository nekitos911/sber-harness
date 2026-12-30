import { memo, useCallback, useMemo, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useCompact, useRail } from '../lib/useMedia'
import { Archive, ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, ClipboardCopy, FileText, History, GitCompare, List, MessageSquare, PanelLeft, PanelRight, Pencil, Pin, PinOff, Search, Undo2, X } from 'lucide-react'
import { desktopPanel, togglePanel, activateTab, canNavigate, dirtyKey, getState, hasFeature, moveTab, navigate, reopenClosedTab, setState, tabDomId, tabKey, useStore, wtKey, type Tab } from '../store'
import { isClipboardDirectory } from '../lib/attachments'
import { builtInLabel, workerName, workerPlan } from '../lib/workerName'
import { duplicateChatLabels } from '../lib/workContext'
import { archiveSession, pinSession, renameSession, requestCloseTabs } from '../lib/sessionActions'
import { copy } from './WorktreeMenu'
import { basename } from '../lib/format'
import { attachmentName } from '../lib/attachments'
import { useGit } from '../lib/git'
import type { GitStatus, Session, SessionPlan } from '../types'
import { SessionTabIcon } from './ToolIcons'
import { isMenuKey, Menu, MenuButton, type MenuItem } from './ui/Menu'
import { QuickCommands } from './QuickCommands'
import { QuickNewTab } from './QuickNewTab'
import { shortcut } from '../lib/keys'
import { ErrorBoundary } from './ErrorBoundary'

export function BrandMark() {
  return (
    <svg className="brand-mark" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
      <path d="M4.5 2.5v11M4.5 8c0-2.4 7-2 7-5.5M11.5 13.5V9.5" />
      <circle cx="11.5" cy="8" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  )
}

export const TopBar = memo(function TopBar({ onCommand }: { onCommand: () => void }) {
  const sidebar = useStore((s) => s.sidebar)
  const panel = useStore(desktopPanel)
  const sbOverlay = useStore((s) => s.sbOverlay)
  const panelOverlay = useStore((s) => s.panelOverlay)
  // narrow window: the buttons open the sidebar / panel over the content instead of resizing the layout
  const rail = useRail()
  const compact = useCompact()
  const sbOn = rail ? sbOverlay : sidebar
  const panelOn = compact ? panelOverlay : panel
  const canBack = useStore((s) => canNavigate(s, 'back'))
  const canForward = useStore((s) => canNavigate(s, 'forward'))
  const cwd = useStore((s) => (s.view.kind === 'wt' ? s.view.cwd : null))
  const settings = useStore((s) => s.view.kind === 'screen' && s.view.screen === 'settings')
  if (settings) return <header className="topbar settings-titlebar"><BrandMark /><span className="grow" /><WindowControls /></header>
  return (
    <header className="topbar">
      <div className="topbar-left">
        <BrandMark /><span className="topbar-brand">Harness</span>
        <button type="button" className="icon-btn" aria-pressed={sbOn} aria-controls="workspace-sidebar" aria-label="Боковая панель" data-tip={sbOn ? 'Свернуть до значков' : 'Развернуть боковую панель'} onClick={() => setState(rail ? { sbOverlay: !sbOverlay, panelOverlay: false } : { sidebar: !sidebar })}>
          <PanelLeft />
        </button>
        <button type="button" className="icon-btn" disabled={!canBack} aria-label="Назад" aria-keyshortcuts="Alt+ArrowLeft" data-tip="Назад (Alt+←)" onClick={() => navigate('back')}>
          <ArrowLeft />
        </button>
        <button type="button" className="icon-btn" disabled={!canForward} aria-label="Вперёд" aria-keyshortcuts="Alt+ArrowRight" data-tip="Вперёд (Alt+→)" onClick={() => navigate('forward')}>
          <ArrowRight />
        </button>
      </div>
      {cwd ? <ErrorBoundary key={wtKey(cwd)} area="вкладки"><TabBar cwd={cwd} /></ErrorBoundary> : <div className="grow" />}
      <div className="topbar-right">
        {/* the ⌘ glyph means nothing on Windows: the real shortcut of this machine instead */}
        <button type="button" className="btn btn-ghost topbar-cmd" onClick={onCommand}
          data-tip={`Команды · ${shortcut('K')}`} data-tip-trunc aria-keyshortcuts={shortcut('K').replace('Ctrl', 'Control').replace('⌘', 'Meta+')}>
          <Search aria-hidden />
          <span className="topbar-command-label ellipsis">Команды</span>
          <kbd>{shortcut('K')}</kbd>
        </button>
        {cwd && !isClipboardDirectory(cwd) && (
          <button type="button" className="icon-btn" aria-pressed={panelOn} aria-controls={panelOn ? 'workspace-panel' : undefined} aria-label="Панель файлов и изменений" data-tip="Панель файлов и изменений" onClick={() => togglePanel(compact)}>
            <PanelRight />
          </button>
        )}
      </div>
      <WindowControls />
    </header>
  )
})

/** The desktop shell removes the native title bar and draws its own controls in the app's top bar. */
export function WindowControls() {
  const desktop = useStore((s) => s.desktop)
  if (!desktop) return null
  // GTK shells (Linux) draw round-ish controls a little larger than Windows' hairlines
  const other = desktop.platform !== 'win32'
  return (
    <div className="win-controls" data-look={other ? 'linux' : 'win'}>
      <button type="button" className="win-btn" aria-label="Свернуть" data-tip="Свернуть" onClick={() => desktop.minimize()}>
        <svg viewBox="0 0 12 12" aria-hidden><path d={other ? 'M2 6h8' : 'M2.5 6h7'} /></svg>
      </button>
      {desktop.maximizable && (
        <button type="button" className="win-btn" aria-label={desktop.maximized ? 'Восстановить' : 'На весь экран'} data-tip={desktop.maximized ? 'Восстановить' : 'На весь экран'} onClick={() => desktop.toggleMaximize()}>
          {desktop.maximized
            ? <svg viewBox="0 0 12 12" aria-hidden><rect x="2.5" y="4.5" width="5" height="5" rx={other ? '1.2' : '.6'} /><path d="M4.5 4.5v-2h5v5h-2" /></svg>
            : <svg viewBox="0 0 12 12" aria-hidden><rect x="2.5" y="2.5" width="7" height="7" rx={other ? '1.6' : '.8'} /></svg>}
        </button>
      )}
      {desktop.closable && (
        <button type="button" className="win-btn win-close" aria-label="Закрыть" data-tip="Закрыть" onClick={() => desktop.close()}>
          <svg viewBox="0 0 12 12" aria-hidden><path d={other ? 'M3.2 3.2l5.6 5.6M8.8 3.2l-5.6 5.6' : 'M3 3l6 6M9 3l-6 6'} /></svg>
        </button>
      )}
    </div>
  )
}

/** Browsers may keep Ctrl/⌘+W for themselves; Alt+W always reaches the app. */
const CLOSE_KEYS = `${shortcut('W')} · Alt+W`
const TAB_DRAG_TYPE = 'application/x-harness-tab'

/** The tab strip of one worktree: its chats, terminals, files and diffs. */
const TabBar = memo(function TabBar({ cwd }: { cwd: string }) {
  const k = wtKey(cwd)
  const entry = useStore((s) => s.wt[k])
  const sessions = useStore((s) => s.sessions)
  const dirty = useStore((s) => s.dirty)
  const git = useGit(cwd)
  const strip = useRef<HTMLDivElement>(null)
  const tabWindow = useRef<HTMLDivElement>(null)
  const tabBar = useRef<HTMLDivElement>(null)
  const dragging = useRef<string | null>(null)
  const recent = useStore((s) => s.closedTabs[k])
  const tabs = entry?.tabs ?? []
  const byId = useMemo(() => new Map(sessions.map(session => [session.id, session])), [sessions])
  const duplicates = useMemo(() => duplicateChatLabels(sessions), [sessions])
  const tabLabel = useCallback((s?: Session) => {
    if (!s) return
    const parent = s.virtual && s.parentId && byId.get(s.parentId)
    if (parent) return [duplicates.get(s.id) || s.title, duplicates.get(parent.id) || parent.title].filter(Boolean).join(' · ')
    return duplicates.get(s.id)
  }, [byId, duplicates])
  const describe = useCallback((tab: Tab) => {
    const session = tab.kind === 'session' ? byId.get(tab.id) : undefined
    return describeTab(tab, session, workerPlan(session, sessions), git?.status ?? null, tabLabel(session))
  }, [byId, sessions, git?.status, tabLabel])
  const descriptions = useMemo(() => tabs.map(describe), [tabs, describe])
  const view = useStore((s) => s.view)
  const active = view.kind === 'wt' && !view.overview ? entry?.active ?? null : null
  const tabbable = active ?? entry?.active ?? (tabs[0] && tabKey(tabs[0]))
  const [overflow, setOverflow] = useState(false)
  const [canScrollLeft, setCanScrollLeft] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const movedFocus = useRef<HTMLElement | null>(null)

  // Only tabs opened while this strip is on screen animate in; switching worktrees must not replay every tab.
  const seen = useRef<Set<string> | null>(null)
  if (!seen.current) seen.current = new Set(tabs.map((t) => `${k}|${tabKey(t)}`))
  useLayoutEffect(() => { for (const t of tabs) seen.current!.add(`${k}|${tabKey(t)}`) })

  const tabButton = useCallback((key: string) => document.getElementById('tab-' + tabDomId(cwd, key)), [cwd])
  const move = useCallback((source: string, target: string) => {
    const state = getState()
    if (state.view.kind !== 'wt' || wtKey(state.view.cwd) !== k || source === target) return
    const current = state.wt[k]?.tabs
    const button = tabButton(source)
    if (!button || !current?.some(t => tabKey(t) === source)) return
    const to = current.findIndex(t => tabKey(t) === target)
    if (to < 0) return
    // Reordering a keyed DOM node can drop its focus. Never select an inactive tab to restore it.
    movedFocus.current = document.activeElement === button ? button : null
    moveTab(cwd, source, target)
    setAnnouncement(`${button.getAttribute('aria-label')}. Позиция ${to + 1} из ${current.length}.`)
  }, [cwd, k, tabButton])
  const updateScroll = useCallback((reveal = false, moved?: HTMLElement | null) => {
    const bar = tabBar.current
    const frame = tabWindow.current
    if (!bar || !frame) return
    if (reveal) {
      const current = moved?.closest('.tab') ?? bar.querySelector('.tab[data-active]')
      if (current) {
        const viewport = bar.getBoundingClientRect()
        const tab = current.getBoundingClientRect()
        if (tab.left < viewport.left) bar.scrollLeft += Math.floor(tab.left - viewport.left)
        else if (tab.right > viewport.right) bar.scrollLeft += Math.ceil(tab.right - viewport.right)
      }
    }
    // Both the frame and the trailing spacer share the strip. Arrow insertion only redistributes that space.
    const spare = strip.current?.querySelector<HTMLElement>(':scope > .grow')?.clientWidth ?? 0
    setOverflow(bar.scrollWidth > frame.clientWidth + spare + 1)
    setCanScrollLeft(bar.scrollLeft > 1)
    setCanScrollRight(bar.scrollLeft < bar.scrollWidth - bar.clientWidth - 1)
  }, [])
  useLayoutEffect(() => {
    const moved = movedFocus.current
    movedFocus.current = null
    moved?.focus({ preventScroll: true })
    updateScroll(true, moved)
  }, [view, entry, renaming, overflow, updateScroll])
  useLayoutEffect(() => {
    const frame = tabWindow.current
    const bar = tabBar.current
    if (!frame || !bar) return
    const onWheel = (event: WheelEvent) => {
      if (!event.cancelable || event.ctrlKey || event.metaKey || event.altKey) return
      const mode = event.deltaMode
      const delta = Math.abs(event.deltaX) >= Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      const limit = bar.scrollWidth - bar.clientWidth
      if (limit <= 1 || !delta || (delta < 0 ? bar.scrollLeft <= 0 : bar.scrollLeft >= limit - 1)) return
      const unit = mode === WheelEvent.DOM_DELTA_PAGE ? bar.clientWidth
        : mode === WheelEvent.DOM_DELTA_LINE ? parseFloat(getComputedStyle(bar).lineHeight) || 16 : 1
      event.preventDefault()
      bar.scrollLeft += delta * unit
    }
    frame.addEventListener('wheel', onWheel, { passive: false })
    const resize = new ResizeObserver(() => updateScroll(true))
    resize.observe(frame)
    resize.observe(bar)
    return () => {
      frame.removeEventListener('wheel', onWheel)
      resize.disconnect()
    }
  }, [updateScroll])
  const scrollTabs = (direction: -1 | 1) => {
    const bar = tabBar.current
    if (bar) bar.scrollLeft += direction * Math.ceil(bar.clientWidth * 0.65)
  }
  const closeMany = useCallback((keys: string[]) => {
    const restoreFocus = strip.current?.contains(document.activeElement) || document.activeElement?.closest('[role="menu"]')
    requestCloseTabs(cwd, keys, () => {
      if (!restoreFocus) return
      window.requestAnimationFrame(() => {
        if (!strip.current || document.querySelector('dialog[open]')) return
        const state = getState()
        if (state.view.kind !== 'wt' || wtKey(state.view.cwd) !== k) return
        const selected = state.wt[k]?.active
        const panel = selected ? document.getElementById('panel-' + tabDomId(cwd, selected)) : null
        const focused = document.activeElement
        if (focused !== document.body && !strip.current.contains(focused) && !panel?.contains(focused)) return
        const next = selected ? tabButton(selected) : strip.current.querySelector<HTMLButtonElement>('.tabstrip > button')
        next?.focus()
      })
    })
  }, [cwd, k, tabButton])
  const close = useCallback((key: string) => closeMany([key]), [closeMany])
  const [menu, setMenu] = useState<{ key: string; el: HTMLElement } | null>(null)
  const menuAnchor = useRef<HTMLElement | null>(null)
  menuAnchor.current = menu?.el ?? null
  const moveItems = (key: string, inList = false): MenuItem[] => {
    const i = tabs.findIndex(t => tabKey(t) === key)
    const action = inList ? 'Сдвинуть активную' : 'Сдвинуть'
    return [
      { label: `${action} влево`, icon: <ArrowLeft />, divider: true, disabled: i <= 0,
        hint: inList ? undefined : 'Ctrl+Shift+←', onSelect: () => move(key, tabKey(tabs[i - 1])) },
      { label: `${action} вправо`, icon: <ArrowRight />, disabled: i < 0 || i === tabs.length - 1,
        hint: inList ? undefined : 'Ctrl+Shift+→', onSelect: () => move(key, tabKey(tabs[i + 1])) },
    ]
  }
  const menuItems = (key: string): MenuItem[] => {
    const i = tabs.findIndex((t) => tabKey(t) === key)
    const t = tabs[i]
    const keys = tabs.map(tabKey)
    const path = t && (t.kind === 'file' || t.kind === 'diff') ? t.path : null
    const s = t?.kind === 'session' ? sessions.find((x) => x.id === t.id) : undefined
    const id = t?.kind === 'session' || t?.kind === 'history' ? t.id : null
    return [
      { label: 'Закрыть', icon: <X />, hint: CLOSE_KEYS, onSelect: () => close(key) },
      { label: 'Закрыть другие', disabled: keys.length < 2, onSelect: () => closeMany(keys.filter((x) => x !== key)) },
      { label: 'Закрыть справа', disabled: i === keys.length - 1, onSelect: () => closeMany(keys.slice(i + 1)) },
      { label: 'Закрыть все', onSelect: () => closeMany(keys) },
      ...(t?.kind === 'session' && sessions.find((x) => x.id === t.id)?.kind === 'chat' ? [{
        label: 'Закрыть и в архив', icon: <Archive />, onSelect: () => { const ss = sessions.find((x) => x.id === t.id); if (ss) void archiveSession(ss) },
      }] : []),
      ...(s && !s.virtual ? [{ label: 'Переименовать', icon: <Pencil />, divider: true, onSelect: () => setRenaming(key) }] : []),
      ...(s && s.kind === 'chat' && !s.virtual && !s.archived && hasFeature('pin')
        ? [s.pinnedAt ? { label: 'Открепить чат', icon: <PinOff />, onSelect: () => void pinSession(s, false) } : { label: 'Закрепить чат в боковой панели', icon: <Pin />, onSelect: () => void pinSession(s, true) }]
        : []),
      ...(id ? [{ label: 'Копировать ID', icon: <ClipboardCopy />, divider: !s || !!s.virtual, onSelect: () => copy(id, 'ID') }] : []),
      ...(path ? [{ label: 'Копировать путь', icon: <ClipboardCopy />, divider: true, onSelect: () => copy(path, path) }] : []),
      ...moveItems(key),
    ]
  }

  return (
    <div className="tabstrip" ref={strip}>
      <div className="tab-window" ref={tabWindow}>
        {overflow && <button type="button" className="tab-scroll" aria-label="Прокрутить вкладки влево" disabled={!canScrollLeft}
          onMouseDown={(e) => { if (e.button === 0) e.preventDefault() }} onClick={() => scrollTabs(-1)}><ChevronLeft aria-hidden /></button>}
        <div className="tabbar" ref={tabBar} role="tablist" aria-label="Вкладки рабочего дерева" onScroll={() => updateScroll()}>
        {tabs.map(t => {
          const key = tabKey(t)
          const session = t.kind === 'session' ? byId.get(t.id) : undefined
          return <TabButton key={key} tab={t} cwd={cwd} active={key === active} tabbable={key === tabbable}
            enter={!seen.current!.has(`${k}|${key}`)} dirty={!!dirty[dirtyKey(cwd, key)]} session={session}
            label={tabLabel(session)} plan={workerPlan(session, sessions)} status={t.kind === 'file' ? git?.status ?? null : null}
            dragging={dragging} renaming={renaming === key} setRenaming={setRenaming}
            close={close} move={move} tabButton={tabButton} setMenu={setMenu} />
        })}
        </div>
        {overflow && <button type="button" className="tab-scroll" aria-label="Прокрутить вкладки вправо" disabled={!canScrollRight}
          onMouseDown={(e) => { if (e.button === 0) e.preventDefault() }} onClick={() => scrollTabs(1)}><ChevronRight aria-hidden /></button>}
      </div>
      {menu && <Menu anchor={menuAnchor} open onClose={() => setMenu(null)} items={menuItems(menu.key)} label="Вкладка" placement="bottom-start" />}
      {(tabs.length > 1 || recent) && <MenuButton label="Открытые вкладки" icon={<List />} items={[
        ...tabs.map((tab, i) => {
          const key = tabKey(tab)
          const { title, icon } = descriptions[i]
          return { label: title, icon, hint: key === active ? 'Активная' : undefined, onSelect: () => activateTab(cwd, key) }
        }),
        ...(recent ? [{ label: 'Восстановить закрытую вкладку', icon: <Undo2 />, divider: tabs.length > 0, onSelect: () => reopenClosedTab(cwd) }] : []),
        ...(active && tabs.length > 1 ? moveItems(active, true) : []),
      ]} />}
      <span className="sr-only" role="status">{announcement}</span>
      <QuickNewTab cwd={cwd} tabs={tabs} describe={describe} />
      <QuickCommands cwd={cwd} />
      <div className="grow" />
    </div>
  )
})

// Updating the selected tab or another agent must not redraw the rest of the strip.
const TabButton = memo(function TabButton({ tab, cwd, active, tabbable, enter, dirty, session, label, plan, status,
  dragging, renaming, setRenaming, close, move, tabButton, setMenu }: {
  tab: Tab; cwd: string; active: boolean; tabbable: boolean; enter: boolean; dirty: boolean
  session?: Session; label?: string; plan?: SessionPlan; status: GitStatus | null
  dragging: RefObject<string | null>; renaming: boolean; setRenaming: (key: string | null) => void
  close: (key: string) => void; tabButton: (key: string) => HTMLElement | null
  move: (source: string, target: string) => void
  setMenu: (menu: { key: string; el: HTMLElement }) => void
}) {
  const key = tabKey(tab)
  const id = tabDomId(cwd, key)
  const renamed = renaming ? session : undefined
  const { icon, title, hint, badge, file } = describeTab(tab, session, plan, status, label)
  return (
    <div role="presentation" className="tab" data-active={active || undefined}
      data-enter={enter || undefined} data-file={file || undefined}
      onDragOver={(e) => {
        if (!dragging.current) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
      }}
      onDrop={(e) => {
        if (!dragging.current) return
        e.preventDefault()
        const source = dragging.current
        dragging.current = null
        if (e.dataTransfer.getData(TAB_DRAG_TYPE) === source) move(source, key)
      }}>
      <button
        type="button" className="tab-select" role="tab" id={`tab-${id}`}
        draggable={!renamed}
        onDragStart={(e) => {
          dragging.current = key
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData(TAB_DRAG_TYPE, key)
        }}
        onDragEnd={() => { dragging.current = null }}
        tabIndex={tabbable && !renamed ? 0 : -1}
        aria-selected={active} aria-controls={`panel-${id}`} aria-haspopup="menu"
        aria-keyshortcuts="Delete Shift+F10 Control+Shift+ArrowLeft Control+Shift+ArrowRight"
        aria-label={dirty ? `${title}, не сохранено` : title}
        aria-description={[hint, 'Delete закрывает вкладку. Shift+F10 открывает меню. Ctrl+Shift со стрелкой влево или вправо перемещает вкладку.'].filter(Boolean).join(' ')}
        data-tip={tab.kind === 'session' ? title : hint || title} data-tip-trunc={tab.kind === 'session' || undefined}
        onClick={(event) => {
          if ((event.target as Element).closest('.tab-close')) close(key)
          else activateTab(cwd, key)
        }}
        onMouseDown={(e) => { if (e.button === 1) e.preventDefault() }}
        onAuxClick={(e) => { if (e.button === 1) close(key) }}
        onContextMenu={(e) => { e.preventDefault(); setMenu({ key, el: e.currentTarget }) }}
        onKeyDown={(e) => {
          if (isMenuKey(e)) { e.preventDefault(); setMenu({ key, el: e.currentTarget }); return }
          if (e.key === 'Delete') { e.preventDefault(); close(key); return }
          const reorder = e.ctrlKey && e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
          if (e.altKey || e.metaKey || (!reorder && (e.ctrlKey || e.shiftKey))) return
          // Read the order only on demand so moving a tab does not invalidate every memoized button.
          const tabs = getState().wt[wtKey(cwd)]?.tabs
          if (!tabs) return
          const index = tabs.findIndex((tab) => tabKey(tab) === key)
          if (index < 0) return
          if (reorder) {
            e.preventDefault()
            const target = tabs[index + (e.key === 'ArrowLeft' ? -1 : 1)]
            if (target) move(key, tabKey(target))
            return
          }
          const targets: Record<string, number> = {
            ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
            Home: 0, End: tabs.length - 1,
          }
          const next = targets[e.key]
          if (next === undefined) return
          e.preventDefault()
          const target = tabKey(tabs[next])
          activateTab(cwd, target)
          tabButton(target)?.focus({ preventScroll: true })
        }}
      >
        {icon}
        <span className="tab-title">{title}</span>
        {badge && <span className="gs" data-s={badge}>{badge}</span>}
        {dirty && <span className="tab-dirty" aria-hidden />}
        <span aria-hidden className="icon-btn icon-btn-sm tab-close" data-tip={`Закрыть (${CLOSE_KEYS})`}><X /></span>
      </button>
      {renamed && <input className="input tab-rename" autoFocus defaultValue={renamed.title} aria-label="Название вкладки"
        onBlur={(e) => { setRenaming(null); void renameSession(renamed, e.currentTarget.value) }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Enter' || e.key === 'Escape') {
            e.preventDefault()
            if (e.key === 'Escape') e.currentTarget.value = renamed.title
            tabButton(key)?.focus()
          }
        }} />}
    </div>
  )
})

function describeTab(t: Tab, s: Session | undefined, plan: SessionPlan | undefined, status: GitStatus | null, label?: string) {
  switch (t.kind) {
    case 'session': {
      if (!s) return { icon: <MessageSquare />, title: 'Сессия', hint: t.id }
      const name = workerName(s, plan)
      return {
        icon: <SessionTabIcon session={s} />,
        title: label || name.primary || s.id,
        hint: [s.virtual && builtInLabel(s), name.description, s.cwd].filter(Boolean).join('\n'),
      }
    }
    case 'file': {
      const p = t.path.replace(/\\/g, '/')
      const badge = status?.files.find((f) => f.path.replace(/\\/g, '/') === p)?.status
      return { icon: <FileText />, title: attachmentName(t.path), hint: t.path, badge, file: true }
    }
    case 'diff': return t.scope === 'base'
      ? { icon: <GitCompare />, title: 'Дифф с базой', hint: 'Коммиты текущей ветки от общей истории с базой' }
      : t.rev
      ? { icon: <GitCompare />, title: `${t.rev.slice(0, 7)} ${t.path ? basename(t.path) : 'коммит'}`, hint: `Коммит ${t.rev.slice(0, 7)}: ${t.path ?? 'все файлы'}` }
        : { icon: <GitCompare />, title: t.path ? `${basename(t.path)} (сравнение)` : 'Все изменения', hint: `Изменения: ${t.path ?? 'все файлы'}` }
    case 'recorded-diff': return { icon: <History />, title: `Правка: ${basename(t.path)}`, hint: `Дифф на момент правки\n${t.path}` }
    case 'history': return { icon: <History />, title: `История: ${t.title || t.id}`, hint: `Сессия из CLI (только чтение)\n${t.title}` }
  }
}
