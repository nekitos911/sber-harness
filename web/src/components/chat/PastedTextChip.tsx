import { useRef, useState } from 'react'
import { ClipboardCopy, ExternalLink, FileText, FolderOpen } from 'lucide-react'
import { openTab, toast, useFeature } from '../../store'
import { basename } from '../../lib/format'
import { pasteFile, uploadPaste, type DraftPaste, type PasteRef } from '../../lib/pastedText'
import { openFile, REVEAL } from '../WorktreeMenu'
import { isMenuKey, Menu, type MenuItem } from '../ui'

type Clip = PasteRef | (DraftPaste & { owner: string })

export function PastedTextChip({ clip, number, uploadUrl }: { clip: Clip; number?: number | string; uploadUrl?: string }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [menu, setMenu] = useState(false)
  const canOpen = useFeature('open-file')
  const file = async () => {
    if ('sha' in clip) return pasteFile(clip)
    const ref = await uploadPaste(clip.owner, clip, uploadUrl)
    if (!ref) return
    if (!uploadUrl) return pasteFile(ref)
    if (ref.path) return { path: ref.path, text: clip.text }
    toast('Для просмотра вставки на главной обновите сервер', 'info')
  }
  const browse = async () => {
    const result = await file()
    if (!result) return
    const name = basename(result.path)
    openTab({ kind: 'file', cwd: result.path.slice(0, -(name.length + 1)), path: name })
  }
  const copy = async () => {
    const text = 'text' in clip ? clip.text : (await file())?.text
    if (text === undefined) return
    try { await navigator.clipboard.writeText(text); toast('Текст скопирован', 'ok') }
    catch { toast('Не удалось скопировать текст', 'error') }
  }
  const external = async (how: 'file' | 'reveal') => { const result = await file(); if (result) openFile(result.path, how) }
  const items: MenuItem[] = [
    { label: 'Открыть во вкладке', icon: <FileText />, onSelect: () => void browse() },
    { label: 'Скопировать текст', icon: <ClipboardCopy />, onSelect: () => void copy() },
    ...(canOpen ? [
      { label: 'Открыть файл', icon: <ExternalLink />, onSelect: () => void external('file') },
      { label: REVEAL, icon: <FolderOpen />, onSelect: () => void external('reveal') },
    ] : []),
  ]
  return <>
    <button ref={anchor} type="button" className="chip pasted-text-chip" aria-haspopup="menu" aria-expanded={menu}
      data-tip={menu ? undefined : 'Действия с вставленным текстом'} onClick={() => setMenu(!menu)}
      onContextMenu={(e) => { e.preventDefault(); setMenu(true) }} onKeyDown={(e) => {
        if (isMenuKey(e) || e.key === 'ArrowDown') { e.preventDefault(); setMenu(true) }
      }}>
      <FileText aria-hidden />Вставленный текст{number != null ? ` №${number}` : ''}
    </button>
    <Menu anchor={anchor} open={menu} onClose={() => setMenu(false)} items={items} label="Вставленный текст" />
  </>
}
