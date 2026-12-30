import { useEffect, useRef, useState } from 'react'
import { basicSetup } from 'codemirror'
import { EditorView, highlightWhitespace, keymap } from '@codemirror/view'
import { Compartment, EditorState, Prec, Transaction, type Text } from '@codemirror/state'
import { syntaxHighlighting } from '@codemirror/language'
import { gotoLine, openSearchPanel } from '@codemirror/search'
import { Check, ClipboardCopy, Ellipsis, FileWarning, FolderOpen, GitCompare, ListOrdered, MessageSquarePlus, Pilcrow, Save, Search, WrapText } from 'lucide-react'
import { api, ApiError, errorText, isSystemFailure, qs } from '../api'
import { dirtyKey, openDialog, openTab, setDirty, setState, tabKey, toast, useFeature, useStore, wtKey } from '../store'
import type { FsFile } from '../types'
import { Loading } from '../components/bits'
import { FileComment } from '../components/panel/FileComment'
import { shortcut } from '../lib/keys'
import { attachmentName, isClipboardDirectory } from '../lib/attachments'
import { codeHighlight, codeLanguage } from '../lib/codeSyntax'
import { Markdown } from '../components/Markdown'
import { IconButton, MenuButton, RefreshButton, Segmented } from '../components/ui'
import { copy, openFile, REVEAL } from '../components/WorktreeMenu'
import { MarkdownToolbar } from './MarkdownToolbar'
import { refreshGit, splitPath } from '../lib/git'
import './FileView.css'

const fileModes = [
  { value: 'source', label: 'Исходник' },
  { value: 'read', label: 'Просмотр' },
] as const

const wrapping = new Compartment()
const spaces = new Compartment()

const theme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'var(--canvas)', color: 'var(--ink)', fontSize: '13px' },
  '.cm-scroller': { fontFamily: 'var(--font-mono)', fontWeight: '350', lineHeight: '1.55', fontVariantLigatures: 'none' },
  '.cm-content': { caretColor: 'var(--ink)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--ink)' },
  '.cm-gutters': { backgroundColor: 'var(--canvas)', color: 'var(--ink-4)', border: 'none', borderRight: '1px solid var(--rule-soft)' },
  '.cm-activeLine': { backgroundColor: 'var(--deck)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--deck)', color: 'var(--ink-2)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'var(--term-sel) !important' },
  '.cm-selectionMatch': { backgroundColor: 'var(--signal-soft)' },
  '.cm-matchingBracket': { backgroundColor: 'var(--deck-3)', outline: '1px solid var(--rule-strong)' },
  '.cm-panels': { backgroundColor: 'var(--deck)', color: 'var(--ink)', borderColor: 'var(--rule)' },
  '.cm-tooltip': { backgroundColor: 'var(--deck-2)', border: '1px solid var(--rule)', color: 'var(--ink)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--deck-3)', color: 'var(--ink)' },
  '.cm-foldPlaceholder': { backgroundColor: 'var(--deck-2)', border: 'none', color: 'var(--ink-3)' },
  '.cm-searchMatch': { backgroundColor: 'var(--run-soft)', outline: '1px solid var(--lamp-run)' },
})

type Load = { state: 'loading' } | { state: 'error'; error: string } | { state: 'binary'; size: number } | { state: 'ready'; file: FsFile }
type Conflict = { file?: FsFile; message: string }
const separator = (content: string) => content.match(/\r\n|\n|\r/)?.[0] ?? '\n'

export default function FileView({ cwd, path, active }: { cwd: string; path: string; active: boolean }) {
  const key = dirtyKey(cwd, tabKey({ kind: 'file', cwd, path }))
  const clipboardFile = path === 'Вставленный текст.txt' && isClipboardDirectory(cwd)
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const readOnly = clipboardFile || (load.state === 'ready' && !!load.file.readOnly)
  const extension = path.match(/\.([^./\\]+)$/)?.[1].toLowerCase() ?? ''
  const isMarkdown = extension === 'md' || extension === 'markdown'
  const canReveal = useFeature('open-file')
  const comparison = useStore(s => {
    const tabs = s.wt[wtKey(cwd)]?.tabs
    const previous = s.back.at(-1)
    const last = previous && 'cwd' in previous && wtKey(previous.cwd) === wtKey(cwd) ? previous.tab : null
    return tabs?.find(t => t.kind === 'diff' && t.path === path && tabKey(t) === last)
      ?? tabs?.find(t => t.kind === 'diff' && t.path === path)
  })
  const untitled = /(?:^|[\\/])untitled(?:-\d+)?\.md$/i.test(path)
  const [mode, setMode] = useState<'read' | 'source'>(untitled ? 'source' : 'read')
  const focusSource = useRef(untitled)
  const [wrap, setWrap] = useState(isMarkdown)
  const [whitespace, setWhitespace] = useState(false)
  const reading = isMarkdown && mode === 'read'
  const jump = useStore(s => active && s.fileJump?.view === s.view ? s.fileJump : undefined)
  const [draft, setDraft] = useState<string | null>(null)
  const [dirty, setLocalDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [checking, setChecking] = useState(false)
  const [warning, setWarning] = useState<{ action: 'read' | 'write' | 'open'; text: string }>()
  const readBlocked = useRef(false)
  const [conflict, setConflict] = useState<Conflict | null>(null)
  const [compare, setCompare] = useState(false)
  const [comparisonDraft, setComparisonDraft] = useState('')
  const [diskUpdated, setDiskUpdated] = useState(false)
  const [ask, setAsk] = useState<{ from: number; to: number; snippet: string } | null>(null) // «Агенту»: the selected lines
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const savedDoc = useRef<Text | null>(null)
  const version = useRef<string | undefined>(undefined)
  const lineBreak = useRef('\n')
  const savePending = useRef(false)
  const saveRef = useRef<() => void>(() => undefined)
  const [readRetry, setReadRetry] = useState(0)
  const readId = useRef(0)
  const checkRef = useRef<() => void>(() => undefined)
  const compareRef = useRef(false)
  compareRef.current = compare
  const endpoint = `/fs/file${qs({ cwd, path })}`

  useEffect(() => {
    let live = true
    const controller = new AbortController()
    queueMicrotask(() => {
      if (!live) return
      api<FsFile>('GET', endpoint, undefined, { signal: controller.signal }).then(
        (f) => {
          if (!live) return
          if (isMarkdown && !f.binary && !f.content) {
            focusSource.current = true
            setMode('source')
          }
          setLoad(f.binary ? { state: 'binary', size: f.size } : { state: 'ready', file: f })
        },
        (e) => { if (live) setLoad({ state: 'error', error: errorText(e) }) },
      )
    })
    return () => { live = false; controller.abort() }
  }, [endpoint, isMarkdown, readRetry])

  const mark = (v: boolean) => { setLocalDirty(v); setDirty(key, v) }

  const acceptDisk = (v: EditorView, file: FsFile) => {
    const doc = v.state.toText(file.content)
    const pos = v.state.selection.main.head
    const before = v.state.doc.lineAt(pos)
    const after = doc.line(Math.min(doc.lines, before.number))
    const scrollTop = v.scrollDOM.scrollTop
    savedDoc.current = doc
    version.current = file.version
    lineBreak.current = separator(file.content)
    v.dispatch({
      changes: { from: 0, to: v.state.doc.length, insert: doc },
      selection: { anchor: after.from + Math.min(after.length, pos - before.from) },
      annotations: Transaction.addToHistory.of(false),
    })
    v.scrollDOM.scrollTop = scrollTop
    if (isMarkdown) setDraft(file.content)
    setConflict(null)
    setCompare(false)
    setDiskUpdated(true)
    mark(false)
  }

  const checkDisk = async (discardDraft = false, reportError = false, afterConflict = false) => {
    if (readBlocked.current && !reportError && !afterConflict) return false
    const v = view.current
    if (!v || !version.current || (savePending.current && !afterConflict)) return false
    const id = ++readId.current
    const draftAtRead = v.state.doc
    setChecking(true)
    try {
      // Discard needs the full text even if the disk still matches the saved version.
      const url = discardDraft ? endpoint : endpoint + '&ifVersion=' + encodeURIComponent(version.current)
      const file = await api<FsFile | { unchanged: true; version: string }>('GET', url)
      if (id !== readId.current || view.current !== v) return false
      readBlocked.current = false
      setWarning(old => old?.action === 'read' ? undefined : old)
      if ('unchanged' in file) {
        setConflict(null)
        setCompare(false)
        return true
      }
      if (file.binary || !file.version) {
        setConflict({ message: 'На диске теперь двоичный или слишком большой файл.' })
        return false
      }
      if (discardDraft && v.state.doc !== draftAtRead) return false
      if (discardDraft || (file.version !== version.current && v.state.doc.eq(savedDoc.current!))) acceptDisk(v, file)
      else if (file.version !== version.current) setConflict({ file, message: 'На диске новая версия. Ваш черновик остался в редакторе.' })
      else {
        setConflict(null)
        setCompare(false)
      }
      return true
    } catch (e) {
      if (id !== readId.current || view.current !== v) return false
      if (isSystemFailure(e)) {
        readBlocked.current = true
        setWarning({ action: 'read', text: errorText(e) })
      } else if (e instanceof ApiError && e.status === 404) setConflict({ message: 'Файл больше не найден на диске.' })
      else if (afterConflict) setConflict({ message: `Не удалось прочитать новую версию. ${errorText(e)}` })
      else if (reportError) toast(errorText(e), 'error')
      return false
    } finally {
      if (id === readId.current && view.current === v) setChecking(false)
    }
  }
  checkRef.current = () => { void checkDisk() }

  const editorText = (doc: Text) => doc.sliceString(0, doc.length, lineBreak.current)
  const save = async (expected = version.current) => {
    const v = view.current
    if (!v || !expected || savePending.current || v.state.doc.eq(savedDoc.current ?? v.state.doc)) return false
    const doc = v.state.doc
    ++readId.current
    setChecking(false)
    savePending.current = true
    setSaving(true)
    try {
      const res = await api<{ version: string }>('PUT', '/fs/file', { cwd, path, content: editorText(doc), version: expected })
      void refreshGit(cwd)
      if (view.current !== v) return false
      savedDoc.current = doc
      version.current = res.version
      readBlocked.current = false
      setWarning(undefined)
      mark(!v.state.doc.eq(doc))
      setConflict(null)
      setCompare(false)
      setDiskUpdated(false)
      toast(`Сохранено: ${path}`, 'ok')
      return true
    } catch (e) {
      if (view.current !== v) return false
      if (e instanceof ApiError && e.status === 409 && (e.data as { fileConflict?: boolean } | null)?.fileConflict) {
        setConflict({ message: 'На диске новая версия. Ваш черновик остался в редакторе.' })
        await checkDisk(false, false, true)
      } else if (isSystemFailure(e)) {
        setWarning({ action: 'write', text: errorText(e) + ' Черновик остался в редакторе.' })
      } else toast(errorText(e), 'error')
      return false
    } finally {
      savePending.current = false
      setSaving(false)
    }
  }
  saveRef.current = () => { if (!readOnly && !conflict) void save() }

  const opened = useRef(false)
  useEffect(() => {
    if (load.state !== 'ready' || readOnly) return
    const reactivated = opened.current
    opened.current = true
    if (!active) return
    const check = () => checkRef.current()
    if (reactivated) check()
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [active, readOnly, load.state])

  useEffect(() => {
    if (load.state !== 'ready' || !host.current) return
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: load.file.content,
        extensions: [
          basicSetup,
          wrapping.of(wrap ? EditorView.lineWrapping : []),
          spaces.of(whitespace ? highlightWhitespace() : []),
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          EditorView.contentAttributes.of(readOnly
            ? { tabindex: '0', 'aria-readonly': 'true', 'aria-label': clipboardFile ? 'Исходный вставленный текст' : attachmentName(path) }
            : { 'aria-label': `Редактор ${path}` }),
          codeLanguage(extension) ?? [],
          syntaxHighlighting(codeHighlight),
          theme,
          Prec.highest(keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { saveRef.current(); return true } }])),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return
            mark(!u.state.doc.eq(savedDoc.current!))
            if (compareRef.current) setComparisonDraft(u.state.doc.toString())
          }),
        ],
      }),
    })
    savedDoc.current = v.state.doc
    version.current = load.file.version
    lineBreak.current = separator(load.file.content)
    view.current = v
    return () => { v.destroy(); view.current = null }
  }, [load, extension, isMarkdown, clipboardFile, readOnly, path])

  useEffect(() => {
    if (!active || reading || !view.current) return
    view.current.requestMeasure()
    if (focusSource.current) {
      focusSource.current = false
      view.current.focus()
    }
  }, [active, reading, load])

  useEffect(() => {
    const editor = view.current
    if (!jump || !editor) return
    if (reading) { setMode('source'); return }
    const doc = editor.state.doc
    const anchor = doc.line(Math.min(jump.line, doc.lines)).from
    editor.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) })
    editor.focus()
    setState({ fileJump: undefined })
  }, [jump, reading, load])

  if (load.state === 'loading') return <Loading label="Открываем файл…" />
  if (load.state === 'error') return <div className="empty"><h2>Не удалось открыть файл</h2><p className="mono">{load.error}</p>
    <button className="btn btn-sm" type="button" onClick={() => { setLoad({ state: 'loading' }); setReadRetry(n => n + 1) }}>Повторить</button></div>
  if (load.state === 'binary') {
    return (
      <div className="empty">
        <FileWarning className="empty-icon" aria-hidden />
        <h2>Двоичный файл</h2>
        <p>{path} ({Math.round(load.size / 1024)} КБ) нельзя показать как текст.</p>
      </div>
    )
  }

  const { dir, name } = splitPath(path)
  const sep = cwd.includes('\\') ? '\\' : '/'
  const relative = load.file.path
  const absolute = cwd.replace(/[\\/]+$/, '') + sep + relative.replaceAll('/', sep)
  const switchMode = (next: 'read' | 'source') => {
    if (next === 'read') setDraft(view.current?.state.doc.toString() ?? load.file.content)
    focusSource.current = next === 'source'
    setMode(next)
  }
  const disk = conflict?.file
  const downloadDraft = () => {
    const doc = view.current?.state.doc
    if (!doc) return
    const url = URL.createObjectURL(new Blob([editorText(doc)], { type: 'text/plain;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `${name}.draft.txt`
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <div className="file-view" onKeyDown={(e) => {
      if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        saveRef.current()
      }
    }}>
      <div className="file-bar">
        <span className="mono ellipsis" data-tip={readOnly ? path : `${cwd} / ${path}`} data-tip-trunc={readOnly || undefined}>
          {!readOnly && dir && <span className="muted">{dir} / </span>}<strong>{readOnly ? attachmentName(path) : name}</strong>
        </span>
        {readOnly && <span className="muted file-save-state">Только чтение</span>}
        {dirty ? <span className="muted file-save-state">Не сохранён</span> : diskUpdated && <span className="muted" role="status">Обновлён с диска</span>}
        <span className="grow" />
        {comparison && <IconButton size="sm" label="Вернуться к сравнению" icon={<GitCompare />} onClick={() => openTab(comparison)} />}
        {isMarkdown && <Segmented value={mode} options={[...fileModes]} onChange={switchMode} label="Режим Markdown" size="sm" />}
        {!reading && <>
          <IconButton size="sm" label="Поиск по файлу" icon={<Search />}
            onClick={() => { if (view.current) openSearchPanel(view.current) }} />
          <IconButton size="sm" label="Перейти к строке" icon={<ListOrdered />} onClick={() => { if (view.current) gotoLine(view.current) }} />
        </>}
        {readOnly && <IconButton size="sm" label="Копировать текст" icon={<ClipboardCopy />} onClick={() => copy(load.file.content, 'текст файла')} />}
        {!readOnly && <><button type="button" className="btn btn-sm" disabled={reading} aria-pressed={!!ask} onClick={() => {
          const v = view.current
          if (!v || ask) { setAsk(null); return }
          const { from, to } = v.state.selection.main // no selection: the line with the cursor
          const a = v.state.doc.lineAt(from)
          const b = v.state.doc.lineAt(to)
          setAsk({ from: a.number, to: b.number, snippet: v.state.sliceDoc(a.from, b.to) })
        }}>
          <MessageSquarePlus />
          Агенту
        </button>
        <RefreshButton busy={checking} tip="Проверить версию на диске" onClick={() => void checkDisk(false, true)} />
        <button type="button" className="btn btn-sm" data-tip={shortcut('S')} disabled={!dirty || saving || !!conflict} onClick={() => saveRef.current()}>
          <Save />
          {saving ? 'Сохраняем…' : 'Сохранить'}
        </button></>}
        {!readOnly && <MenuButton label="Действия с файлом" icon={<Ellipsis />} placement="bottom-end" className="icon-btn-sm" items={[
          ...(canReveal ? [{ label: REVEAL, icon: <FolderOpen />, onSelect: () => {
            setWarning(old => old?.action === 'open' ? undefined : old)
            void openFile(relative, 'reveal', cwd, message => setWarning({ action: 'open', text: message }))
          } }] : []),
          { label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => copy(absolute, 'путь') },
          { label: 'Копировать относительный путь', icon: <ClipboardCopy />, onSelect: () => copy(relative, 'относительный путь') },
          { label: 'Перенос строк', icon: wrap ? <Check /> : <WrapText />, divider: true, hint: wrap ? 'Вкл.' : 'Выкл.',
            onSelect: () => {
              view.current?.dispatch({ effects: wrapping.reconfigure(wrap ? [] : EditorView.lineWrapping) })
              setWrap(!wrap)
            } },
          { label: 'Показывать пробельные символы', icon: whitespace ? <Check /> : <Pilcrow />, hint: whitespace ? 'Вкл.' : 'Выкл.',
            onSelect: () => {
              view.current?.dispatch({ effects: spaces.reconfigure(whitespace ? [] : highlightWhitespace()) })
              setWhitespace(!whitespace)
            } },
        ]} />}
      </div>
      {warning && <section className="file-conflict" aria-label="Операция с файлом" data-feedback="warning">
        <div role="alert">
          <strong>{{ write: 'Файл не сохранён', read: 'Не удалось прочитать файл', open: 'Не удалось показать файл' }[warning.action]}</strong>
          <p>{warning.text}</p>
        </div>
        <div className="file-conflict-actions">
          {dirty && !conflict && <button type="button" className="btn btn-sm" onClick={downloadDraft}>Сохранить копию</button>}
          <button type="button" className="link-btn" onClick={() => setWarning(undefined)}>Скрыть</button>
        </div>
      </section>}
      {conflict && <section className="file-conflict" aria-label="Изменения на диске" data-feedback={dirty ? 'warning' : 'info'}>
        <div role="status"><strong>{dirty ? 'Конфликт сохранения' : 'Файл изменился на диске'}</strong><p>{conflict.message}</p></div>
        <div className="file-conflict-actions">
          {disk && <button type="button" className="btn btn-sm" aria-expanded={compare} onClick={() => {
            if (!compare) setComparisonDraft(view.current?.state.doc.toString() ?? '')
            setCompare(!compare)
          }}>
            {compare ? 'Скрыть сравнение' : 'Сравнить версии'}
          </button>}
          {dirty && <button type="button" className="btn btn-sm" onClick={downloadDraft}>Сохранить копию</button>}
          {disk && <button type="button" className="btn btn-sm" disabled={saving || checking} onClick={() => openDialog({
            kind: 'confirm', title: 'Загрузить версию с диска?', text: 'Текущие несохранённые изменения будут отброшены.',
            danger: true, ok: 'Загрузить с диска', wait: true, onConfirm: () => checkDisk(true, true),
          })}>Перезагрузить файл</button>}
          {disk?.version && dirty && <button type="button" className="btn btn-sm" disabled={saving || checking} onClick={() => openDialog({
            kind: 'confirm', title: 'Перезаписать версию на диске?', text: 'На диск будет записан ваш черновик. Если файл снова изменился, сохранение остановится.',
            danger: true, ok: 'Перезаписать', onConfirm: () => { void save(disk.version) },
          })}>Перезаписать…</button>}
        </div>
        {compare && disk && <div className="file-conflict-versions">
          <div><strong>Версия на диске</strong><pre tabIndex={0} aria-label="Версия на диске">{disk.content}</pre></div>
          <div><strong>Ваш черновик</strong><pre tabIndex={0} aria-label="Ваш черновик">{comparisonDraft}</pre></div>
        </div>}
      </section>}
      {ask && <FileComment key={key} cwd={cwd} path={path} {...ask} onDone={() => setAsk(null)} />}
      {isMarkdown && !reading && !readOnly && <MarkdownToolbar editor={view} />}
      <div className="file-editor" ref={host} hidden={reading} />
      {reading && <div className="file-reading" role="region" aria-label="Чтение Markdown" tabIndex={0}>
        <Markdown text={draft ?? load.file.content} />
      </div>}
    </div>
  )
}
