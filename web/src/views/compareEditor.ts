// Loaded by FileComparison only. Use the editor API and syntax grammars,
// without language servers, completion providers or a remote loader.
import 'monaco-editor/nls/lang/ru.js'
import { editor, languages, Uri } from 'monaco-editor/editor/editor.api.js'
import Worker from 'monaco-editor/editor/editor.worker.js?worker'
import 'monaco-editor/editor/browser/coreCommands.js'
import 'monaco-editor/features/codicon/register.js'
import 'monaco-editor/features/diffEditor/register.js'
import 'monaco-editor/features/diffEditorBreadcrumbs/register.js'
import 'monaco-editor/features/tokenization/register.js'
import 'monaco-editor/features/clipboard/register.js'
import 'monaco-editor/features/contextmenu/register.js'
import 'monaco-editor/features/find/register.js'
import 'monaco-editor/features/folding/register.js'
import 'monaco-editor/features/stickyScroll/register.js'
import 'monaco-editor/features/bracketMatching/register.js'
import 'monaco-editor/features/wordOperations/register.js'
import 'monaco-editor/languages/definitions/javascript/register.js'
import 'monaco-editor/languages/definitions/typescript/register.js'
import 'monaco-editor/languages/definitions/java/register.js'
import 'monaco-editor/languages/definitions/kotlin/register.js'
import 'monaco-editor/languages/definitions/markdown/register.js'
import 'monaco-editor/languages/definitions/yaml/register.js'
import 'monaco-editor/languages/definitions/xml/register.js'
import 'monaco-editor/languages/definitions/sql/register.js'
import 'monaco-editor/languages/definitions/ini/register.js'
import 'monaco-editor/languages/definitions/python/register.js'
import 'monaco-editor/languages/definitions/shell/register.js'
import 'monaco-editor/languages/definitions/powershell/register.js'
import 'monaco-editor/languages/definitions/html/register.js'
import 'monaco-editor/languages/definitions/css/register.js'
import 'monaco-editor/languages/definitions/scss/register.js'
import 'monaco-editor/languages/definitions/dockerfile/register.js'
import 'monaco-editor/languages/definitions/go/register.js'
import 'monaco-editor/languages/definitions/rust/register.js'
import { comparisonText, type CompareSide } from '../lib/comparison'
import type { DiffLine } from '../lib/diff'

globalThis.MonacoEnvironment = { getWorker: () => new Worker() }

export type CompareOptions = {
  split: boolean
  wrap: boolean
  folded: boolean
  whitespace: boolean
  dark: boolean
}

function options(settings: CompareOptions): editor.IDiffEditorOptions {
  return {
    renderSideBySide: settings.split,
    diffWordWrap: settings.wrap ? 'on' : 'off',
    renderWhitespace: settings.whitespace ? 'all' : 'none',
    hideUnchangedRegions: { enabled: settings.folded, contextLineCount: 3, minimumLineCount: 6, revealLineCount: 12 },
  }
}

function languageFor(file: string) {
  const name = file.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
  const suffix = name.slice(name.lastIndexOf('.'))
  if (suffix === '.json' || suffix === '.jsonc') return 'javascript'
  if (suffix === '.properties') return 'ini'
  return languages.getLanguages().find(l => l.extensions?.includes(suffix) ||
    l.filenames?.some(f => f.toLowerCase() === name))?.id ?? 'plaintext'
}

let count = 0

export function compareEditor(host: HTMLElement, file: string, lines: DiffLine[], fragments: boolean,
  settings: CompareOptions, pick: ((index: number, extend: boolean) => void) | undefined, ready: (count: number) => void) {
  const { before, after } = comparisonText(lines, fragments)
  const id = ++count
  const language = languageFor(file)
  const diff = editor.createDiffEditor(host, {
    ...options(settings), theme: settings.dark ? 'vs-dark' : 'vs',
    readOnly: true, originalEditable: false, domReadOnly: true, automaticLayout: true,
    originalAriaLabel: 'До · ' + file, modifiedAriaLabel: 'После · ' + file,
    diffAlgorithm: 'advanced', ignoreTrimWhitespace: false,
    renderSideBySideInlineBreakpoint: 550, useInlineViewWhenSpaceIsLimited: true,
    renderIndicators: true, renderOverviewRuler: true, renderMarginRevertIcon: false, renderGutterMenu: false,
    minimap: { enabled: false }, stickyScroll: { enabled: !fragments, maxLineCount: 3 },
    links: false, occurrencesHighlight: 'off', colorDecorators: false,
    scrollBeyondLastLine: false, smoothScrolling: false, renderLineHighlight: 'none',
    fontSize: 13, lineHeight: 19, fontFamily: getComputedStyle(host).getPropertyValue('--font-mono').trim() || 'monospace',
    lineNumbersMinChars: Math.max(4, String(Math.max(lines[before.indices.at(-1) ?? -1]?.old ?? 0,
      lines[after.indices.at(-1) ?? -1]?.new ?? 0)).length + 1),
    glyphMargin: false, padding: { top: 4, bottom: 4 },
    scrollbar: { alwaysConsumeMouseWheel: false },
    unicodeHighlight: { ambiguousCharacters: false, nonBasicASCII: false },
  })
  const original = editor.createModel(before.text, language, Uri.parse('inmemory://compare/' + id + '/before'))
  const modified = editor.createModel(after.text, language, Uri.parse('inmemory://compare/' + id + '/after'))
  const left = diff.getOriginalEditor(), right = diff.getModifiedEditor()
  const listeners: { dispose(): void }[] = []
  let disposed = false
  let initial = true
  let requested: number | null = null
  let selectionSide: editor.ICodeEditor = right

  function pane(view: editor.ICodeEditor, data: CompareSide, key: 'old' | 'new') {
    if (fragments) view.updateOptions({ lineNumbers: n => String(lines[data.indices[n - 1]]?.[key] ?? '') })
    if (!pick) return
    listeners.push(view.onDidFocusEditorText(() => { selectionSide = view }))
    listeners.push(view.onMouseDown(({ target, event }) => {
      if (target.type !== editor.MouseTargetType.GUTTER_LINE_NUMBERS || !target.position || !event.leftButton) return
      const index = data.indices[target.position.lineNumber - 1]
      if (index != null && lines[index][key] != null) pick(index, event.shiftKey)
    }))
  }
  function reveal(line: number) {
    requested = line
    if (initial) return
    const next = after.indices.findIndex(i => lines[i].new === line)
    const old = before.indices.findIndex(i => lines[i].old === line)
    if (next === -1 && old === -1) return
    const side = next !== -1 ? right : left
    const row = (next !== -1 ? next : old) + 1
    side.setPosition({ lineNumber: row, column: 1 })
    side.revealLineInCenter(row, editor.ScrollType.Immediate)
  }
  listeners.push(diff.onDidUpdateDiff(() => {
    if (disposed) return
    const edits = diff.getLineChanges()
    if (!edits) return
    ready(edits.length)
    if (!initial) return
    initial = false
    if (requested != null) reveal(requested)
    else if (edits.length) diff.revealFirstDiff()
  }))
  diff.setModel({ original, modified })
  pane(left, before, 'old')
  pane(right, after, 'new')
  return {
    update(next: CompareOptions) {
      if (next.dark !== settings.dark) editor.setTheme(next.dark ? 'vs-dark' : 'vs')
      settings = next
      diff.updateOptions(options(settings))
    },
    go(direction: 'next' | 'previous') { diff.goToDiff(direction) },
    reveal,
    comment() {
      if (!pick) return
      const side = selectionSide
      const selection = side.getSelection()
      if (!selection) return
      const data = side === left ? before : after
      const end = selection.endLineNumber - Number(selection.endColumn === 1 && selection.startLineNumber < selection.endLineNumber)
      const from = data.indices[selection.startLineNumber - 1], to = data.indices[end - 1]
      if (from == null || lines[from].kind === 'hunk') return
      pick(from, false)
      if (to != null && to !== from && lines[to].kind !== 'hunk') pick(to, true)
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const listener of listeners) listener.dispose()
      try {
        diff.setModel(null)
        diff.dispose()
      } finally {
        original.dispose()
        modified.dispose()
      }
    },
  }
}
