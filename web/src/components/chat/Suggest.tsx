import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { ChevronRight, File, FileCode, FileImage, FileJson, FileText, Package } from 'lucide-react'
import { api, qs } from '../../api'
import { useAgentMeta } from '../../lib/agents'
import { splitPath } from '../../lib/git'
import { Popover } from '../ui'
import { useFeature, useStore } from '../../store'
import { catalogEntries, quickCommands, mentionInsertion, tokenAt, type ComposerCatalog, type ComposerEntry } from '../../lib/mention'
import { safeToolText } from '../../lib/toolRun'
import { ATT_REF } from '../../lib/attachments'
import { isPasteTag } from '../../lib/pastedText'
import { useActiveRow, useListNav } from '../ui/listNav'
import './suggest.css'

export const REQUEST_PLACEHOLDER = 'Задайте вопрос. @ — файлы, / — команды, $ — навыки'

interface Item { kind: '@' | '/' | '$'; name: string; node: ReactNode }
const sourceLabel = { provider: 'Агент', project: 'Проект', profile: 'Профиль', user: 'Личные', plugin: 'Плагин' }
const icons: [RegExp, typeof File][] = [
  [/\.(?:png|jpe?g|gif|webp|svg|ico)$/i, FileImage],
  [/\.(?:tsx?|jsx?|mjs|cjs|java|kt|py|go|rs|cs|sql|sh|ps1|css|html|vue)$/i, FileCode],
  [/\.(?:jsonc?|ya?ml|toml|xml)$/i, FileJson],
  [/\.(?:md|txt|adoc|rst)$/i, FileText],
]

function fileItem(path: string): Item {
  const { dir, name } = splitPath(path)
  const Icon = icons.find(([pattern]) => pattern.test(name))?.[1] ?? File
  return { kind: '@', name: path, node: <>
    <Icon aria-hidden />
    <span className="suggest-file"><strong className="ellipsis">{name}</strong>
      {dir && <span className="ellipsis muted">{dir}/</span>}</span>
  </> }
}

function toolItem({ name, description, kind, source, more }: ComposerEntry & { kind: '/' | '$'; more?: boolean }, nested = false): Item {
  const hint = typeof description === 'string' && safeToolText(description).replace(/https?:\/\/\S+/gi, '[ссылка]').replace(/\s+/g, ' ').trim().slice(0, 240)
  return { kind, name, node: <>
    {kind === '$' && <Package aria-hidden />}
    <span className="option-main">
      <span className="option-label mono">{!nested && kind}{name}</span>
      {hint && <span className="option-hint">{hint}</span>}
    </span>
    {more && <ChevronRight role="img" aria-label="Есть продолжение" />}
    {!nested && Object.hasOwn(sourceLabel, source) && <span className="suggest-source">{sourceLabel[source]}</span>}
  </> }
}

type Results = { url: string; files?: { path: string }[]; catalog?: ComposerCatalog; error?: boolean }

/** The active trigger owns the request. Command and skill searches filter the same scoped response locally. */
export function useComposerSuggest({ input, text, caret, cwd, agentId, sessionId, onInsert }: {
  input: RefObject<HTMLTextAreaElement | null>
  text: string
  caret: number
  cwd: string
  agentId: string
  sessionId?: string
  onInsert: (start: number, end: number, value: string) => void
}) {
  const tok = useMemo(() => tokenAt(text, caret), [text, caret])
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [response, setResponse] = useState<Results>()
  const searchOn = useFeature('fs-search')
  const catalogOn = useFeature('composer-catalog')
  const legacy = !catalogOn && tok?.kind === '/' && !tok.parent
  const meta = useAgentMeta(legacy ? agentId : null)
  const presets = useStore(s => legacy ? s.settings?.agents[agentId]?.taskPromptPresets : undefined)
  const files = tok?.kind === '@'
  const sig = tok ? JSON.stringify([tok.kind, tok.start, tok.parent, agentId, sessionId, cwd]) : null
  const active = !!tok && dismissed !== sig
  // Keep the loaded catalogue between words, including the keydown before selection catches up.
  const url = !tok || (!active && !response?.catalog) ? '' : files
    ? searchOn && cwd ? '/fs/search' + qs({ cwd, q: tok.query, limit: 50 }) : ''
    : catalogOn && agentId ? '/agents/' + encodeURIComponent(agentId) + '/workflow-tools' +
        qs({ composer: 1, sessionId, cwd: sessionId ? undefined : cwd || undefined }) : ''
  useEffect(() => { setDismissed(null) }, [sig])
  useEffect(() => {
    setResponse(undefined)
    if (!url) return
    const controller = new AbortController()
    const { signal } = controller
    const timer = window.setTimeout(async () => {
      try {
        const data = await api<ComposerCatalog | { path: string }[]>('GET', url, undefined, { signal })
        if (!signal.aborted) setResponse(Array.isArray(data) ? { url, files: data } : { url, catalog: data })
      } catch {
        if (!signal.aborted) setResponse({ url, error: true })
      }
    }, files ? 80 : 0)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [url, files])

  const result = response?.url === url ? response : undefined
  const quick = active && catalogOn && tok?.kind === '/' && !result
  const profile = useStore(st => quick ? st.agents.find(a => a.id === agentId) : undefined)
  const announced = useStore(st => quick && sessionId
    ? st.sessions.find(s => s.id === sessionId && s.agent === agentId)?.providerCommands?.names : undefined)
  const items = useMemo<Item[]>(() => {
    if (!tok || !active) return []
    if (tok.kind === '@') {
      return (result?.files ?? []).filter(f => typeof f?.path === 'string' && !!f.path && !/[\r\n\0]/.test(f.path)).map(f => fileItem(f.path))
    }
    if (legacy) {
      const names = (presets ?? []).map(p => p.split(/\s/)[0]).filter(p => p.startsWith('/'))
      const commands = [...names, ...(meta?.seen?.slashCommands ?? [])].filter(name => !/\s/.test(name))
        .map(name => ({ name: name.replace(/^\//, ''), source: 'provider' as const }))
      return catalogEntries({ commands, skills: [] }, '/', tok.query).map(entry => toolItem(entry))
    }
    const catalog = result?.catalog ?? (quick ? quickCommands(profile, announced) : null)
    return catalog ? catalogEntries(catalog, tok.kind, tok.query, tok.parent).map(entry => toolItem(entry, !!tok.parent)) : []
  }, [tok, active, result, legacy, meta, presets, quick, profile, announced])

  const id = useId()
  const pending = !!url && !result
  const open = active && (items.length > 0 || pending || (!!url && !tok.parent))
  const pick = (index: number) => {
    const item = items[index]
    const el = input.current
    if (!item || !tok || el?.value !== text || el.selectionStart !== caret || el.selectionEnd !== caret) return
    const { start, end, value } = mentionInsertion(text, caret, { ...tok, kind: item.kind }, item.name)
    // Close just this word. A space can immediately open the next level.
    setDismissed(sig)
    // Choosing an unchanged word still advances the caret, even without a text update.
    if (text.slice(start, end) === value) el.setSelectionRange(end, end)
    onInsert(start, end, value)
  }
  const nav = useListNav(items.map(item => item.name), () => false, pick)
  useLayoutEffect(() => { nav.setActive(0) }, [sig, tok?.query, nav.setActive])
  useActiveRow(id, open ? nav.revealIndex : -1)
  useLayoutEffect(() => {
    const el = input.current
    if (!el || !open) return
    el.setAttribute('aria-controls', id)
    if (nav.active >= 0) el.setAttribute('aria-activedescendant', id + '-' + nav.active)
    return () => { el.removeAttribute('aria-controls'); el.removeAttribute('aria-activedescendant') }
  }, [input, id, open, nav.active])

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return false
    if (tok?.kind === '/' && e.repeat && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); return true }
    if (!open) return false
    if (e.key === 'Escape') { e.preventDefault(); setDismissed(sig); return true }
    if (!items.length) {
      if (pending && !e.shiftKey && (e.key === 'Enter' || (e.key === 'Tab' && tok?.kind === '/'))) { e.preventDefault(); return true }
      return false
    }
    if (!e.shiftKey && (e.key === 'Tab' || e.key === 'Enter')) { e.preventDefault(); pick(nav.active); return true }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { nav.onKeyDown(e, { typeahead: false }); return true }
    return false
  }

  // Align with the entire composer. Long command and skill names can use the space beside it.
  const anchor = useMemo(() => ({
    get current() { return input.current?.closest<HTMLElement>('.composer') ?? input.current },
  }), [input])
  const popover = (
    <Popover anchor={anchor} open={open} onClose={() => setDismissed(sig)} placement="top-start" preferAbove matchWidth={files ? 'exact' : true}
      role="presentation" initialFocus={input} className={files ? 'suggest' : 'suggest suggest-tools'}>
      <div id={id} className="listbox" role="listbox" data-tip-off aria-busy={pending}
        aria-label={files ? 'Файлы' : tok?.parent ? `Продолжение /${tok.parent}` : tok?.kind === '$' ? 'Навыки' : 'Команды и навыки'}>
        {!items.length && <div className="option-empty" role="status">{pending ? 'Поиск…' : result?.error
          ? 'Не удалось загрузить список' : tok?.query ? 'Ничего не найдено'
          : files ? 'В папке нет доступных файлов' : tok?.kind === '$' ? 'Нет доступных навыков' : 'Нет доступных команд и навыков'}</div>}
        {tok?.parent && items.length > 0 && <div className="suggest-path" role="presentation">
          <span className="mono">/{tok.parent}</span>
        </div>}
        {items.map((it, i) => <Fragment key={it.kind + it.name}>
          {tok?.kind === '/' && !tok.parent && items[i - 1]?.kind !== it.kind &&
            <div className="suggest-section" role="presentation">{it.kind === '/' ? 'Команды' : 'Навыки'}</div>}
          <div id={id + '-' + i} role="option" aria-selected={i === nav.active} className="option" data-active={i === nav.active || undefined}
            onPointerMove={() => nav.hover(i)} onPointerDown={(e) => e.preventDefault()} onClick={() => pick(i)}>
            {it.node}
          </div>
        </Fragment>)}
      </div>
    </Popover>
  )
  return { popover, onKeyDown, open }
}
/** Behind the textarea: the same text with @path tokens drawn as chips (the sent message stays plain text). */
export function MentionMirror({ text, scrollTop, attachment }: {
  text: string; scrollTop: number; attachment?: (index: number, image: boolean) => ReactNode
}) {
  const parts = text.split(/((?<!\S)@(?:"(?:[^"\\\n]|\\.)*"|[^\s@"]+)|\[(?:Изображение|Файл|Вставленный текст)[ \u00a0]№\d+\u00a0*\])/g)
  return (
    <div className="composer-mirror" style={{ transform: `translateY(${-scrollTop}px)` }}>
      {parts.map((p, i) => {
        if (!(i % 2)) return <span aria-hidden key={i}>{p}</span>
        const ref = ATT_REF.exec(p)
        const chip = ref && attachment?.(Number(ref[2]) - 1, ref[1] === 'Изображение')
        if (chip) return <span className="composer-ref" key={i}><span aria-hidden>{p}</span>{chip}</span>
        if (ref) return <span aria-hidden key={i}>{p}</span>
        return <mark aria-hidden key={i} className={isPasteTag(p) ? 'att-ref' : undefined}>{p}</mark>
      })}
      {'​'}
    </div>
  )
}
