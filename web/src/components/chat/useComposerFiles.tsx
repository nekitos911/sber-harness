import { useMemo, useRef, useState, type HTMLAttributes, type KeyboardEvent, type RefObject, type TextareaHTMLAttributes } from 'react'
import { Image, Plus, X } from 'lucide-react'
import { tryApi } from '../../api'
import { getDraftContents, toast } from '../../store'
import { loadDraft, saveDraft } from '../../lib/draft'
import { PROJECT_FILE, projectFileDrop } from '../../lib/mention'
import { ChatAttachment } from './ChatAttachment'
import { PastedTextChip } from './PastedTextChip'
import { detachPasteLabels, draftPastes, draftPasteSpans, encodePasteDraft, isLargePaste, MAX_PASTED_BYTES, pasteDeleteSpan, pasteTag, saveDraftPaste, uploadPaste, type PasteRef } from '../../lib/pastedText'
import { attRef, deleteRefs, detachedRefs, displayRefs, dropRefs, insertRef, isImagePath, numberImagesFirst, plainRefs, refSpans, snapCaret } from '../../lib/attachments'
import { IconButton } from '../ui'
import { MentionMirror } from './Suggest'
import { useComposerHistory } from './useComposerHistory'
import type { DraftFile as Att } from './composerHistory'

export async function uploadDraftText(owner: string, draft: string, clips = draftPastes(owner, draft)) {
  if (!clips.length) return draft
  const bySlot = new Map(clips.map((clip) => [clip.slot, new Blob([clip.text]).size]))
  const bytes = draftPasteSpans(draft).reduce((total, { slot }) => total + (bySlot.get(slot) ?? 0), 0)
  if (bytes > MAX_PASTED_BYTES) {
    toast('Вставленный текст превышает 10 МБ. Уберите часть текста перед отправкой', 'error')
    return
  }
  const uploaded = new Map<string, PasteRef>()
  for (const clip of clips) {
    const ref = await uploadPaste(owner, clip)
    if (!ref) return
    uploaded.set(clip.slot, ref)
  }
  return encodePasteDraft(draft, uploaded)
}

/** The first prompt and later turns share the picker, inline mentions, previews and editor history. */
export function useComposerFiles({ ref, session, draftText, readText, writeText, discardFollowup = () => {}, disabled = false, uploadUrl }: {
  ref: RefObject<HTMLTextAreaElement | null>
  session: { id: string; cwd: string }
  draftText: string
  readText: () => string
  writeText: (value: string, files: Att[]) => void
  discardFollowup?: () => void
  disabled?: boolean
  uploadUrl?: string
}) {
  const [caret, setCaret] = useState(0)
  const [scroll, setScroll] = useState(0)
  const fileInput = useRef<HTMLInputElement>(null) // «+»: the system's file dialog
  const attDraftKey = `chat-attachments:${session.id}`
  const [atts, setAtts] = useState(() => uploadUrl ? loadDraft<Att[]>(attDraftKey) ?? [] : getDraftContents(session.id).files)
  const text = useMemo(() => displayRefs(draftText, atts), [draftText, atts])
  const previews = atts.length ? atts.map((file, i) => ({ file, number: i + 1 }))
    .filter(({ file, number }) => file.image || !draftText.includes(attRef(number, false))) : []
  const attachments = useRef(atts)
  const setAttachments = (next: Att[]) => {
    attachments.current = next
    setAtts(next)
    if (uploadUrl) saveDraft(attDraftKey, next.length ? next : null)
  }
  const pastes = draftPastes(session.id, text)
  const composing = useRef(false)
  const [ime, setIme] = useState(false)
  const [uploads, setUploads] = useState(0)
  const history = useComposerHistory(ref, session.id, text, (value, files) => {
    if (files !== attachments.current) setAttachments(files)
    writeText(files.length ? plainRefs(value) : value, files)
  }, setCaret, atts)

  /**
   * «+» (the system's own file dialog), Ctrl+V with an image, a file dropped on the input: the browser gives the bytes,
   * never the path, so a copy is saved in the chat's folder. Only images need a separate preview.
   */
  const attach = async (files: File[]) => {
    if (disabled || !files.length) return
    discardFollowup()
    setUploads((count) => count + 1)
    try { await uploadAttachments(files) }
    finally { setUploads((count) => count - 1) }
  }

  const uploadAttachments = async (files: File[]) => {
    const uploaded: Att[] = []
    for (const f of files) {
      const r = await tryApi<{ path: string }>('POST', `${uploadUrl ?? `/sessions/${session.id}/attachments`}?name=${encodeURIComponent(f.name || 'file')}`, f)
      if (!r) break
      uploaded.push({ path: r.path, name: f.name || 'файл', image: isImagePath(r.path) })
    }
    if (!uploaded.length) return
    // Another Home tab may have saved a different draft while this file was uploading.
    let filesNow = attachments.current
    let cur = detachedRefs(uploadUrl ? history.currentText() : displayRefs(readText(), filesNow), filesNow)
    let at = ref.current?.selectionStart ?? cur.length
    for (const file of uploaded) {
      // «[Изображение №1]» where the caret was (as in Orca): the agent sees which part of the question the file is about
      const next = insertRef(cur, Math.min(at, cur.length), attRef(filesNow.length + 1, file.image))
      const ordered = numberImagesFirst(next.text, [...filesNow, file])
      filesNow = ordered.files
      cur = displayRefs(ordered.text, filesNow)
      const index = filesNow.indexOf(file) + 1
      const span = refSpans(cur, filesNow).find(r => r.n === index)
      at = span ? span.end + Number(next.text[next.caret - 1] === ' ') : next.caret
    }
    history.edit(cur, at, filesNow)
  }
  const unattach = (a: Att) => {
    const i = attachments.current.indexOf(a)
    if (i < 0) return
    const remaining = attachments.current.filter((x) => x !== a)
    const next = displayRefs(dropRefs(text, [i + 1], attachments.current), remaining)
    const at = refSpans(text, attachments.current).find(span => span.n === i + 1)?.start ?? next.length
    history.edit(next, Math.min(at, next.length), remaining)
  }
  // Home has no chat folder until Send. Preview exactly the staged copy.
  const previewCwd = (file: Att) => uploadUrl ? file.path.replace(/[\\/][^\\/]+$/, '') : session.cwd
  const inlineAttachment = (index: number, image: boolean) => {
    const file = atts[index]
    if (!file || file.image !== image) return null
    return <span className="draft-file">
      {file.image ? <span className="draft-image" aria-hidden><Image />Изображение №{index + 1}</span> : <>
        <ChatAttachment cwd={previewCwd(file)} path={file.path} draft={file} />
        <button type="button" className="icon-btn" disabled={disabled} aria-label={`Убрать ${file.name}`} onClick={() => unattach(file)}><X /></button>
      </>}
    </span>
  }
  /** Backspace / Delete at a mention takes it whole, and its file with it (the later ones renumber). */
  const deleteKey = (e: KeyboardEvent<HTMLTextAreaElement>, range?: { start: number; end: number }) => {
    const el = e.currentTarget
    const r = deleteRefs(text, range?.start ?? el.selectionStart, range?.end ?? el.selectionEnd, e.key === 'Backspace', attachments.current)
    if (!r) return false
    e.preventDefault()
    history.edit(r.text, r.caret, attachments.current.filter((_, i) => !r.refs.includes(i + 1)))
    return true
  }
  const replaceSelection = (start: number, end: number, inserted: string) => {
    history.edit(text.slice(0, start) + inserted + text.slice(end), start + inserted.length)
  }

  const dragProps: HTMLAttributes<HTMLDivElement> = {
    onDragOver: e => {
      if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes(PROJECT_FILE)) {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        e.currentTarget.dataset.dropOver = 'true'
      }
    },
    onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) delete e.currentTarget.dataset.dropOver },
    onDrop: e => {
      delete e.currentTarget.dataset.dropOver
      if (disabled) { e.preventDefault(); return }
      if (e.dataTransfer.types.includes(PROJECT_FILE)) {
        e.preventDefault()
        const value = projectFileDrop(e.dataTransfer, session.cwd)
        if (!value) return toast('Файл из другой рабочей папки', 'info')
        const pos = ref.current?.selectionStart ?? text.length
        replaceSelection(pos, pos, (pos && !/\s/.test(text[pos - 1]) ? ' ' : '') + value)
      } else if (e.dataTransfer.files.length) {
        e.preventDefault()
        void attach([...e.dataTransfer.files])
      }
    },
  }
  const inputProps: TextareaHTMLAttributes<HTMLTextAreaElement> = {
    onSelect: e => {
      // a mention is one token: the caret does not stop inside it (it jumps over in the direction it moved)
      const el = e.currentTarget
      const p = el.selectionStart
      const dir = Math.sign(p - caret)
      const insidePaste = el.selectionEnd === p && draftPasteSpans(el.value).find((span) => span.start < p && p < span.end)
      const at = insidePaste ? (dir < 0 ? insidePaste.start : insidePaste.end) : el.selectionEnd === p ? snapCaret(el.value, p, dir, attachments.current) : p
      if (at !== p) el.setSelectionRange(at, at)
      setCaret(at)
    },
    onScroll: e => setScroll(e.currentTarget.scrollTop),
    onPaste: e => {
      if (e.clipboardData.files.length) { e.preventDefault(); void attach([...e.clipboardData.files]); return }
      const pasted = e.clipboardData.getData('text/plain')
      if (composing.current || !pasted.trim()) return
      let value: string
      if (isLargePaste(pasted)) {
        try { value = pasteTag(saveDraftPaste(session.id, pasted)) }
        catch { toast('Не удалось сохранить отдельное вложение. Текст вставлен в поле', 'info'); return }
      } else {
        value = detachPasteLabels(detachedRefs(pasted), text)
        if (value === pasted) return
        value = value.replace(/\r\n?/g, '\n')
      }
      e.preventDefault()
      discardFollowup()
      const { selectionStart, selectionEnd } = e.currentTarget
      const range = selectionStart === selectionEnd ? null : pasteDeleteSpan(e.currentTarget.value, selectionStart, selectionEnd, false)
      replaceSelection(range?.start ?? selectionStart, range?.end ?? selectionEnd, value)
    },
    onCompositionStart: () => { history.startComposition(); composing.current = true; setIme(true) },
    onCompositionEnd: () => { history.endComposition(); composing.current = false; setIme(false) },
  }
  function handleDelete(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Backspace' && e.key !== 'Delete') return false
    const { selectionStart, selectionEnd } = e.currentTarget
    const paste = pasteDeleteSpan(text, selectionStart, selectionEnd, e.key === 'Backspace')
    if (paste) {
      if (deleteKey(e, paste)) return true
      e.preventDefault()
      replaceSelection(paste.start, paste.end, '')
      return true
    }
    return deleteKey(e)
  }
  const preview = (previews.length > 0 || pastes.length > 0) && (
    <div className="composer-atts" role="list" aria-label="Вложения">
      {pastes.map((clip) => (
        <div key={clip.id} className="att pasted-text-att" role="listitem">
          <PastedTextChip clip={{ ...clip, owner: session.id }} uploadUrl={uploadUrl} number={pastes.length > 1 ? clip.slot : undefined} />
          <button type="button" className="att-x" disabled={disabled} aria-label={`Убрать вставленный текст №${clip.slot}`} onClick={() => {
            const tag = pasteTag(clip.slot)
            history.edit(text.replaceAll(tag, ''), text.indexOf(tag))
          }}><X /></button>
        </div>
      ))}
      {previews.map(({ file: a, number }) => (
        <div key={a.path} className="att" role="listitem" data-img={a.image || undefined}>
          <ChatAttachment cwd={previewCwd(a)} path={a.path} number={number} draft={a} />
          <button type="button" className="att-x" disabled={disabled} aria-label={`Убрать ${a.name}`} onClick={() => unattach(a)}><X /></button>
        </div>
      ))}
    </div>
  )
  const mirror = <MentionMirror text={text} scrollTop={scroll} attachment={inlineAttachment} />
  const picker = <>
    <IconButton disabled={disabled} label="Приложить файл" icon={<Plus />} onClick={() => { discardFollowup(); fileInput.current?.click() }} />
    <input ref={fileInput} type="file" multiple hidden disabled={disabled} onChange={(e) => { void attach([...(e.target.files ?? [])]); e.target.value = '' }} />
  </>
  return { text, atts, attachments, setAttachments, history, caret, pastes, ime, composing, uploads, dragProps, inputProps, handleDelete, preview, mirror, picker }
}
