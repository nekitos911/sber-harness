import { useLayoutEffect, useMemo, type ChangeEvent, type KeyboardEvent, type RefObject } from 'react'
import { displayRefs, dropRefs, refSpans } from '../../lib/attachments'
import { detachPasteLabels, pasteDeleteSpan } from '../../lib/pastedText'
import { ComposerHistory, historyShortcut, type DraftFile, type DraftSnapshot } from './composerHistory'

const noFiles: DraftFile[] = []
const caret = (start: number) => ({ start, end: start, direction: 'none' as const })
const selection = (el: HTMLTextAreaElement) => ({
  start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection,
})
const historyAction = (event: InputEvent) => event.inputType === 'historyUndo' ? 'undo'
  : event.inputType === 'historyRedo' ? 'redo' : undefined

/** Positions use the rendered text, including the spaces reserved for inline file chips. */
export function useComposerHistory(
  input: RefObject<HTMLTextAreaElement | null>, id: string, text: string,
  write: (value: string, files: DraftFile[]) => void, setCaret: (at: number) => void, files = noFiles,
) {
  const editor = useMemo(() => ({
    history: new ComposerHistory(),
    current: { text, files, ...caret(text.length) } as DraftSnapshot,
    before: null as DraftSnapshot | null,
    composition: null as DraftSnapshot | null,
    restore: false,
  }), [id])

  function selected() {
    const el = input.current
    return el && el.value === editor.current.text ? { ...editor.current, ...selection(el) } : editor.current
  }

  function apply(next: DraftSnapshot, restore: boolean) {
    editor.current = next
    editor.restore = restore
    editor.before = null
    write(next.text, next.files)
    setCaret(next.start)
  }

  function move(action: 'undo' | 'redo') {
    const next = editor.history[action]()
    if (next) apply(next, true)
  }

  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    // Starters and the command palette can also change the draft directly in the store.
    if (editor.current.text !== text || editor.current.files !== files) {
      const next = { text, files, ...selection(el) }
      if (text || files.length) editor.history.record(editor.current, next)
      else editor.history.clear()
      editor.current = next
      editor.restore = false
      editor.before = null
    }
    if (editor.restore) {
      editor.restore = false
      const { start, end, direction } = editor.current
      // Uploads can finish after the person has moved to another field.
      if (!el.closest('[hidden]') && (document.activeElement === document.body || el.closest('.composer')?.contains(document.activeElement))) {
        el.focus({ preventScroll: true })
      }
      el.setSelectionRange(start, end, direction)
    }
  }, [editor, text, files, input])

  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    // Native beforeinput sees the original range even for cut, paste and replacement by a single keystroke.
    const beforeInput = (e: InputEvent) => {
      if (e.defaultPrevented || e.isComposing || editor.composition) return
      const action = historyAction(e)
      if (action) {
        if (!e.cancelable) return
        e.preventDefault()
        move(action)
      } else {
        editor.before = selected()
        const { text, start, end } = editor.before
        if (start !== end) {
          const span = pasteDeleteSpan(text, start, end, false)
          if (span) el.setSelectionRange(span.start, span.end)
        }
      }
    }
    const rememberSelection = () => { editor.current = selected() }
    el.addEventListener('beforeinput', beforeInput)
    el.addEventListener('selectionchange', rememberSelection)
    el.addEventListener('blur', rememberSelection)
    return () => {
      el.removeEventListener('beforeinput', beforeInput)
      el.removeEventListener('selectionchange', rememberSelection)
      el.removeEventListener('blur', rememberSelection)
    }
  }, [editor, input])

  function change(value: string, range: ReturnType<typeof selection>, nextFiles?: DraftFile[], native?: InputEvent) {
    const before = native ? editor.before ?? editor.current : selected()
    const previous = editor.current
    // Native cut and typing over a selection can remove several references at once.
    if (!nextFiles && previous.files.length) {
      const kept = new Set(refSpans(value, previous.files).map(r => r.n))
      const lost = new Set(refSpans(previous.text, previous.files).map(r => r.n).filter(n => !kept.has(n)))
      if (lost.size) {
        nextFiles = previous.files.filter((_, i) => !lost.has(i + 1))
        value = dropRefs(value, [...lost], previous.files)
      }
    }
    const files = nextFiles ?? previous.files
    const text = displayRefs(native ? detachPasteLabels(value, previous.text) : value, files)
    const next = { text, files, ...range }
    if (!editor.composition) editor.history.record(before, next, native?.inputType)
    apply(next, !native || text !== input.current?.value)
  }

  function onChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const native = e.nativeEvent as InputEvent
    // Some native editing commands emit input without a cancellable beforeinput. Never import
    // their text from the browser's separate history, which can still contain a submitted draft.
    const action = historyAction(native)
    if (action && !native.isComposing && !editor.composition) return move(action)
    change(e.currentTarget.value, selection(e.currentTarget), undefined, native)
  }

  function edit(value: string, position = value.length, files?: DraftFile[]) {
    change(value, caret(position), files)
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (editor.composition || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return true
    const action = historyShortcut(e.nativeEvent)
    if (!action) return false
    // Even at the boundary, do not let Chromium replay edits belonging to an already submitted message.
    e.preventDefault()
    e.stopPropagation()
    move(action)
    return true
  }

  function startComposition() {
    editor.composition = selected()
  }
  function endComposition() {
    if (editor.composition) editor.history.record(editor.composition, selected())
    editor.composition = null
  }
  function reset() {
    editor.history.clear()
    editor.composition = null
    apply({ text: '', files: noFiles, ...caret(0) }, false)
  }
  return { onChange, onKeyDown, edit, reset, startComposition, endComposition, currentText: () => editor.current.text }
}
