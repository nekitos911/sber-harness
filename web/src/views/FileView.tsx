import { useEffect, useRef, useState } from 'react'
import { basicSetup } from 'codemirror'
import { EditorView, keymap } from '@codemirror/view'
import { EditorState, Prec, type Text } from '@codemirror/state'
import { syntaxHighlighting } from '@codemirror/language'
import { FileWarning, MessageSquarePlus, Save } from 'lucide-react'
import { api, errorText, qs, tryApi } from '../api'
import { dirtyKey, setDirty, tabKey, toast } from '../store'
import type { FsFile } from '../types'
import { Loading } from '../components/bits'
import { AgentComment } from '../components/AgentComment'
import { shortcut } from '../lib/keys'
import { codeHighlight, codeLanguage } from '../lib/codeSyntax'
import { Markdown } from '../components/Markdown'
import { Segmented } from '../components/ui'

const fileModes = [
  { value: 'read', label: 'Чтение' },
  { value: 'source', label: 'Исходник' },
] as const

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

type Load = { state: 'loading' } | { state: 'error'; error: string } | { state: 'binary'; size: number } | { state: 'ready'; content: string }

export default function FileView({ cwd, path }: { cwd: string; path: string }) {
  const key = dirtyKey(cwd, tabKey({ kind: 'file', cwd, path }))
  const clipboardFile = path === 'Вставленный текст.txt' && /[\\/]attachments[\\/]clipboard[\\/][a-f0-9-]{36}$/.test(cwd)
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const extension = path.match(/\.([^./\\]+)$/)?.[1].toLowerCase() ?? ''
  const isMarkdown = extension === 'md' || extension === 'markdown'
  const [mode, setMode] = useState<'read' | 'source'>('read')
  const reading = isMarkdown && mode === 'read'
  const [draft, setDraft] = useState<string | null>(null)
  const [dirty, setLocalDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [ask, setAsk] = useState<{ from: number; to: number; snippet: string } | null>(null) // «Агенту»: the selected lines
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const savedDoc = useRef<Text | null>(null)
  const savePending = useRef(false)
  const saveRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    let live = true
    api<FsFile>('GET', `/fs/file${qs({ cwd, path })}`).then(
      (f) => { if (live) setLoad(f.binary ? { state: 'binary', size: f.size } : { state: 'ready', content: f.content }) },
      (e) => { if (live) setLoad({ state: 'error', error: errorText(e) }) },
    )
    return () => { live = false }
  }, [cwd, path])

  const mark = (v: boolean) => { setLocalDirty(v); setDirty(key, v) }

  saveRef.current = async () => {
    const v = view.current
    if (!v || savePending.current || v.state.doc.eq(savedDoc.current ?? v.state.doc)) return
    const doc = v.state.doc
    savePending.current = true
    setSaving(true)
    const res = await tryApi('PUT', '/fs/file', { cwd, path, content: doc.toString() })
    savePending.current = false
    setSaving(false)
    if (res !== undefined) {
      savedDoc.current = doc
      mark(!v.state.doc.eq(doc))
      toast(`Сохранено: ${path}`, 'ok')
    }
  }

  useEffect(() => {
    if (load.state !== 'ready' || !host.current) return
    const v = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: load.content,
        extensions: [
          basicSetup,
          EditorState.readOnly.of(clipboardFile),
          EditorView.editable.of(!clipboardFile),
          ...(clipboardFile ? [EditorView.contentAttributes.of({ tabindex: '0', 'aria-readonly': 'true', 'aria-label': 'Исходный вставленный текст' })] : []),
          codeLanguage(extension) ?? [],
          syntaxHighlighting(codeHighlight),
          theme,
          Prec.highest(keymap.of([{ key: 'Mod-s', preventDefault: true, run: () => { saveRef.current(); return true } }])),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged) return
            mark(!u.state.doc.eq(savedDoc.current!))
            if (isMarkdown) setDraft(u.state.doc.toString())
          }),
        ],
      }),
    })
    savedDoc.current = v.state.doc
    view.current = v
    return () => { v.destroy(); view.current = null }
  }, [load, extension, isMarkdown, clipboardFile])

  useEffect(() => {
    if (!reading) view.current?.requestMeasure()
  }, [reading])

  if (load.state === 'loading') return <Loading label="Открываем файл…" />
  if (load.state === 'error') return <div className="empty"><h2>Не удалось открыть файл</h2><p className="mono">{load.error}</p></div>
  if (load.state === 'binary') {
    return (
      <div className="empty">
        <FileWarning className="empty-icon" aria-hidden />
        <h2>Двоичный файл</h2>
        <p>{path} ({Math.round(load.size / 1024)} КБ) нельзя показать как текст.</p>
      </div>
    )
  }

  return (
    <div className="file-view" onKeyDown={(e) => {
      if (reading && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        saveRef.current()
      }
    }}>
      <div className="file-bar">
        <span className="mono ellipsis" data-tip={clipboardFile ? 'Исходный текст · только чтение' : `${cwd} / ${path}`}>{path}</span>
        {dirty && <span className="muted">· изменён</span>}
        <span className="grow" />
        {isMarkdown && <Segmented value={mode} options={[...fileModes]} onChange={setMode} label="Режим Markdown" size="sm" />}
        {!clipboardFile && <><button type="button" className="btn btn-sm" disabled={reading} aria-pressed={!!ask} onClick={() => {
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
        <kbd>{shortcut('S')}</kbd>
        <button type="button" className="btn btn-sm" disabled={!dirty || saving} onClick={() => saveRef.current()}>
          <Save />
          {saving ? 'Сохраняем…' : 'Сохранить'}
        </button></>}
      </div>
      {ask && <AgentComment cwd={cwd} path={path} from={ask.from} to={ask.to} snippet={ask.snippet} onDone={() => setAsk(null)} />}
      <div className="file-editor" ref={host} hidden={reading} />
      {reading && <div className="file-reading" role="region" aria-label="Чтение Markdown" tabIndex={0}>
        <Markdown text={draft ?? load.content} />
      </div>}
    </div>
  )
}
