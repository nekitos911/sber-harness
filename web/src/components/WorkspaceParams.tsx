import { memo, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, SlidersHorizontal } from 'lucide-react'
import { useCompact } from '../lib/useMedia'
import { hiddenProjectIds, matchesProject, withProjectName } from '../lib/sidebarPrefs'
import './workspace-params.css'
import { loadDraft, saveDraft } from '../lib/draft'
import { useNow } from '../lib/useNow'
import { DEFAULT_PREFS, isDefault, loadPrefs, type ProjectOrder, type SbPrefs, type SortBy } from '../lib/sidebarPrefs'
import { openDialog, useStore } from '../store'
import type { Workspace } from '../types'
import { Button, Checkbox, Popover, Segmented, Switch } from './ui'

// Per browser (localStorage via draft.ts, try/catch inside), applied at once.
let prefs: SbPrefs = loadPrefs(loadDraft<Partial<SbPrefs>>('sb:prefs'))
const subs = new Set<() => void>()

export function setSbPrefs(patch: Partial<SbPrefs>) {
  prefs = { ...prefs, ...patch }
  saveDraft('sb:prefs', prefs)
  for (const f of subs) f()
}

// A folder can finish connecting after the user has renamed another project.
export function setProjectName(id: string, name: string, mode: 'initial' | 'rename' = 'rename') {
  if (mode === 'initial' && prefs.projectNames[id]) return
  setSbPrefs({ projectNames: withProjectName(prefs.projectNames, id, name) })
}

export const useSbPrefs = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f) } }, () => prefs)

export function useHistoryCutoff() {
  const { chatsMaxAgeDays } = useSbPrefs()
  const now = useNow()
  return chatsMaxAgeDays > 0 ? Math.floor(now / 60000) * 60000 - Math.round(chatsMaxAgeDays * 86400000) : 0
}

const SORT: [SortBy, string][] = [['activity', 'Активность агентов'], ['name', 'Имя'], ['new', 'Новые'], ['changes', 'Изменения']]
const ORDER: [ProjectOrder, string][] = [['manual', 'Вручную'], ['alpha', 'По алфавиту'], ['activity', 'По активности']]
const AGES: [number, string][] = [[0, 'Всё время'], [1 / 24, 'За час'], [3 / 24, 'За 3 часа'], [6 / 24, 'За 6 часов'], [12 / 24, 'За 12 часов'], [1, 'За сутки'], [3, 'За 3 дня'], [7, 'За 7 дней'], [14, 'За 14 дней'], [30, 'За 30 дней']]
const FILTERS = [
  ['hideSleeping', 'В режиме сна'],
  ['hideMain', 'Основные копии проектов'],
  ['hideAgentMade', 'Созданные агентами'],
  ['hideDetached', 'Без привязки к ветке'],
  ['hideEmpty', 'Без чатов, терминалов и изменений'],
] as const

interface SidebarProjects { projects: Workspace[]; labels: ReadonlyMap<string, string> }

function ProjectList({ projects, labels, p }: SidebarProjects & { p: SbPrefs }) {
  const [query, setQuery] = useState('')
  const [onlyHidden, setOnlyHidden] = useState(false)
  const hidden = hiddenProjectIds(projects, p)
  const found = projects.filter(w => (!onlyHidden || hidden.has(w.id)) &&
    (!query.trim() || matchesProject(w, query, labels.get(w.id))))
  return <>
    <input type="search" className="input" placeholder="Название или путь проекта" aria-label="Найти проект" value={query} onChange={e => setQuery(e.target.value)} />
    <div className="sbp-tools">
      <Checkbox checked={onlyHidden} onChange={setOnlyHidden}>Только скрытые</Checkbox>
      <Button size="sm" variant="ghost" disabled={!hidden.size} onClick={() => { setSbPrefs({ hiddenProjects: [], folders: true }); setOnlyHidden(false) }}>Показать все</Button>
    </div>
    <div className="sbp-list">
      {found.map(w => <div key={w.id} className="sbp-project">
        <Checkbox checked={!hidden.has(w.id)} onChange={show => {
          if (show) hidden.delete(w.id)
          else hidden.add(w.id)
          setSbPrefs({ hiddenProjects: [...hidden], folders: p.folders || (show && (!w.isGit || w.kind === 'folder')) })
        }}>
          <span>{labels.get(w.id) || w.name}</span>
          <small data-tip={w.path}>{w.path}</small>
        </Checkbox>
        <button type="button" className="btn btn-ghost btn-sm" aria-label={'Только ' + (labels.get(w.id) || w.name)}
          onClick={() => { setSbPrefs({ hiddenProjects: projects.filter(x => x.id !== w.id).map(x => x.id), folders: !w.isGit || w.kind === 'folder' }); setOnlyHidden(false) }}>Только этот</button>
      </div>)}
      {!found.length && <p className="sbp-hint">{query ? 'Совпадений нет. Измените поиск.' : onlyHidden ? 'Скрытых проектов нет.' : 'Нет подключённых проектов.'}</p>}
    </div>
  </>
}

export const WorkspaceParams = memo(function WorkspaceParams({ projects, labels, historyRevealed }: SidebarProjects & { historyRevealed: boolean }) {
  const p = useSbPrefs()
  const [open, setOpen] = useState(false)
  const [sub, setSub] = useState<string | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const worktrees = useStore((s) => sub === 'cleanup' ? s.worktrees : null)
  const repos = projects.filter(w => w.isGit && w.kind !== 'folder')
  const excluded = hiddenProjectIds(projects, p)
  const hidden = projects.filter(w => excluded.has(w.id)).length
  const active = [
    p.runningOnly && 'В работе', hidden && `Скрыто проектов: ${hidden}`, !p.folders && 'Без папок',
    !p.showCli && 'Без внешних чатов и деревьев', historyRevealed ? 'Временно показаны скрытые чаты' : p.chatsMaxAgeDays !== DEFAULT_PREFS.chatsMaxAgeDays && 'Период истории изменён',
    ...(!p.teamView ? FILTERS.filter(([key]) => p[key]).map(([, label]) => 'Скрыты: ' + label.toLowerCase()) : []),
  ].filter(Boolean)
  const title = 'Фильтры чатов и проектов'
  const toggle = (k: keyof SbPrefs) => (v: boolean) => setSbPrefs({ [k]: v })
  const close = () => { setOpen(false); setSub(null) }
  return (
    <>
      <button ref={btn} type="button" className="icon-btn icon-btn-sm sb-params" aria-label={title} data-tip={[title, ...active].join('\n')}
        aria-description={active.length ? active.join(' · ') : undefined}
        aria-expanded={open} data-dot={active.length || undefined} onClick={() => (open ? close() : setOpen(true))}>
        <SlidersHorizontal />
        {active.length > 0 && <span className="sbp-count">{active.length}</span>}
      </button>
      {/* closed: nothing built (the sidebar re-renders on every agent event) */}
      {open && <Popover anchor={btn} open={open} onClose={close} placement="right-start" label="Фильтры чатов и проектов" className="sbp">
        {/* a press elsewhere in the panel closes an open submenu (the submenus are portaled, but React events bubble here) */}
        <div onPointerDown={(e) => { if (!(e.target as Element).closest('.sbp-sub, .sbp-row[aria-expanded="true"]')) setSub(null) }}>
          <div className="sbp-title">{title}
            <Button size="sm" variant="ghost" disabled={!historyRevealed && isDefault(p)} onClick={() => { setSub(null); setSbPrefs({ ...DEFAULT_PREFS, projectOrder: p.projectOrder, projectNames: p.projectNames }) }}>Сбросить</Button>
          </div>
          {active.length > 0 && <p className="sbp-active" role="status">{active.join(' · ')}</p>}
          <h3 className="sbp-sec">Чаты и история</h3>
          <SwitchRow label="Только работающие агенты" checked={p.runningOnly} onChange={toggle('runningOnly')} />
          <p className="sbp-hint">Запросы и непросмотренные результаты остаются в разделе «Ждут вас». Закреплённые всегда видны.</p>
          <SwitchRow label="Чаты из терминала и внешние деревья" hint="Чаты из истории GigaCode CLI и рабочие деревья, созданные вне приложения" checked={p.showCli} onChange={toggle('showCli')} />
          <Sub id="age" label="Показывать историю" value={historyRevealed ? 'Временно всю' : AGES.find(([v]) => v === p.chatsMaxAgeDays)?.[1] ?? `${p.chatsMaxAgeDays} дн.`} sub={sub} setSub={setSub}>
            <RadioList label="Период истории" options={AGES} value={historyRevealed ? undefined : p.chatsMaxAgeDays} onChange={v => setSbPrefs({ chatsMaxAgeDays: v })} />
            <p className="sbp-hint">Старые чаты, завершённые задачи и прочитанные уведомления сворачиваются. Данные сохраняются.</p>
          </Sub>
          <h3 className="sbp-sec">Проекты и папки</h3>
          <Sub id="projects" label="Видимые проекты" value={`${projects.length - hidden} из ${projects.length}`} sub={sub} setSub={setSub}>
            {sub === 'projects' && <ProjectList projects={projects} labels={labels} p={p} />}
          </Sub>
          <SwitchRow label="Общая папка и папки без Git" checked={p.folders} onChange={v => setSbPrefs({ folders: v, ...(v && { hiddenProjects: repos.filter(w => excluded.has(w.id)).map(w => w.id) }) })} />
          <h3 className="sbp-sec">Как показывать чаты</h3>
          <div className="sbp-seg"><Segmented size="sm" label="Представление чатов" value={p.teamView ? 'teams' : 'places'}
            options={[{ value: 'places', label: 'По папкам и веткам' }, { value: 'teams', label: 'По координаторам' }]}
            onChange={mode => setSbPrefs({ teamView: mode === 'teams' })} /></div>
          {p.teamView ? <p className="sbp-hint">Исполнители собраны под своим координатором, даже если работают в разных проектах.</p> : <>
          <h3 className="sbp-sec">Скрыть рабочие деревья Git</h3>
          {FILTERS.map(([k, label]) => <SwitchRow key={k} label={label} checked={p[k]} onChange={toggle(k)} />)}
          <h3 className="sbp-sec">Группировать рабочие деревья</h3>
          <div className="sbp-seg">
            <Segmented size="sm" label="Группировать рабочие деревья" value={p.group} onChange={group => setSbPrefs({ group })}
              options={[{ value: 'project', label: 'По проекту' }, { value: 'status', label: 'По статусу' }, { value: 'pr', label: 'По PR' }, { value: 'none', label: 'Без групп' }]} />
          </div>
          {p.group === 'project' && (
            <Sub id="order" label="Порядок проектов" value={ORDER.find(([v]) => v === p.order)?.[1]} sub={sub} setSub={setSub}>
              <RadioList label="Порядок проектов" options={ORDER} value={p.order} onChange={(v) => setSbPrefs({ order: v })} />
              {p.order === 'manual' && <p className="sbp-hint">Перетащите проект за ручку, откройте меню ручки или нажмите Alt+↑ / Alt+↓ на названии.</p>}
              {p.order === 'activity' && <p className="sbp-hint">Проект поднимается, когда в нём начинается ход агента; пока указатель над списком, порядок не меняется.</p>}
            </Sub>
          )}
          <Sub id="sort" label="Порядок деревьев" value={SORT.find(([v]) => v === p.sort)?.[1]} sub={sub} setSub={setSub}>
            <RadioList label="Порядок рабочих деревьев" options={SORT} value={p.sort} onChange={sort => setSbPrefs({ sort })} />
          </Sub>
          </>}
          <h3 className="sbp-sec">Вид списка</h3>
          <Sub id="cards" label="Карточки" value={p.cards === 'compact' ? 'Компактно' : 'Подробно'} sub={sub} setSub={setSub}>
            <RadioList label="Вид карточек" options={[["compact", "Компактно"], ["detailed", "Подробно"]]} value={p.cards} onChange={(cards) => setSbPrefs({ cards })} />
            <div className="sbp-div" />
            <SwitchRow label="Строка действия" checked={p.showAction} onChange={toggle('showAction')} />
            <SwitchRow label="Модель в подсказке" checked={p.showModel} onChange={toggle('showModel')} />
            <SwitchRow label="Время" checked={p.showTime} onChange={toggle('showTime')} />
          </Sub>
          {repos.length > 0 && <>
            <div className="sbp-div" />
            <Sub id="cleanup" label="Очистить рабочие деревья" sub={sub} setSub={setSub}>
              {worktrees && repos.map((w) => {
                const extra = worktrees[w.id]?.filter((x) => !x.main).length
                return (
                  <button key={w.id} type="button" className="sbp-row" onClick={() => { close(); openDialog({ kind: 'wt-cleanup', workspaceId: w.id }) }}>
                    <span className="grow">{labels.get(w.id) || w.name}</span>
                    {extra !== undefined && <span className="muted">{extra}</span>}
                  </button>
                )
              })}
              <p className="sbp-hint">Откроется список деревьев проекта. Деревья с незакоммиченными изменениями сервер пропустит.</p>
            </Sub>
          </>}
        </div>
      </Popover>}
    </>
  )
})

/** A row «label · value ›» opening its own panel beside the popover. */
function Sub({ id, label, value, sub, setSub, children }: { id: string; label: string; value?: string; sub: string | null; setSub: (v: string | null) => void; children: ReactNode }) {
  const row = useRef<HTMLButtonElement>(null)
  const first = useRef<HTMLElement | null>(null)
  const compact = useCompact()
  const open = sub === id
  return (
    <>
      <button ref={row} type="button" className="sbp-row" aria-haspopup="dialog" aria-expanded={open} onClick={() => setSub(open ? null : id)}>
        <span className="grow">{label}</span>
        {value && <span className="muted">{value}</span>}
        <ChevronRight aria-hidden />
      </button>
      <Popover anchor={row} open={open} onClose={() => setSub(null)} placement="right-start" label={label} className="sbp sbp-sub" initialFocus={first}>
        {compact && <button type="button" className="sbp-row sbp-back" aria-label="Назад к фильтрам"
          onClick={() => { setSub(null); row.current?.focus() }}><ChevronLeft aria-hidden />{label}</button>}
        <div role="group" aria-label={label} ref={el => {
          first.current = el?.querySelector<HTMLInputElement>('input[type=radio]:checked') ??
            el?.querySelector<HTMLElement>('input:enabled, button:enabled') ?? null
        }}>{children}</div>
      </Popover>
    </>
  )
}

function RadioList<T extends string | number>({ label, options, value, onChange }: { label: string; options: [T, string][]; value: T | undefined; onChange: (value: T) => void }) {
  const name = useId()
  return <fieldset className="sbp-radio-list">
    <legend className="sr-only">{label}</legend>
    {options.map(([choice, text]) => <label key={choice} className="sbp-row">
      <input type="radio" name={name} checked={value === choice} onChange={() => onChange(choice)} />
      <span className="grow">{text}</span>
    </label>)}
  </fieldset>
}

function SwitchRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="sbp-row sbp-switch" data-tip={hint}>
      <span className="grow">{label}</span>
      <Switch label={label} checked={checked} onChange={onChange} />
    </label>
  )
}
