import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { ClipboardCopy, Copy, ExternalLink, FileText, FolderOpen, Image, Maximize, Scan, X } from 'lucide-react'
import { apiBlobUrl, qs, tryApi } from '../../api'
import { openTab, toast, useFeature } from '../../store'
import type { FsFile } from '../../types'
import { attachmentName, isImagePath } from '../../lib/attachments'
import { isAbsolutePath } from '../../lib/format'
import { safeToolText } from '../../lib/toolRun'
import { copy, openFile, REVEAL } from '../WorktreeMenu'
import { IconButton, isMenuKey, PointMenu, type MenuItem } from '../ui'

export async function copyFile(cwd: string, path: string) {
  const ok = await tryApi<{ ok: boolean }>('POST', '/open', { target: 'copy-file', cwd, path })
  if (ok?.ok) toast('Файл скопирован', 'ok')
}

async function copyImage(image: HTMLImageElement) {
  try {
    await image.decode()
    if (image.naturalWidth * image.naturalHeight > 32_000_000) {
      toast('Изображение слишком велико для буфера. Скопируйте сам файл.', 'info')
      return
    }
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) throw Error()
    ctx.drawImage(image, 0, 0)
    const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
    if (!png) throw Error()
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    toast('Изображение скопировано', 'ok')
  } catch {
    toast('Не удалось скопировать изображение. Попробуйте скопировать файл или путь.', 'error')
  }
}

interface Props {
  cwd: string
  path: string
  number?: number
  inline?: boolean
  previewOnly?: boolean
  draft?: { name: string; image: boolean }
  message?: string
}

/** One interaction for draft files, sent attachments and images from the agent's work. */
export function ChatAttachment({ cwd, path, number, draft, message, inline, previewOnly }: Props) {
  const name = draft?.name || attachmentName(path)
  const suffix = /\.[\p{L}\p{N}]{1,7}$/u.exec(name)?.[0] ?? ''
  const image = (draft?.image || isImagePath(path)) && !!cwd
  const canOpen = useFeature('open-file')
  const canCopyFile = useFeature('copy-file')
  const [url, setUrl] = useState<string>()
  const [failed, setFailed] = useState(false)
  const [large, setLarge] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const thumb = useRef<HTMLImageElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const box = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (!image) return
    let live = true
    let src: string | undefined
    setFailed(false)
    setUrl(undefined)
    void apiBlobUrl('/fs/raw' + qs({ cwd, path })).then(value => {
      if (live) { src = value; setUrl(value) }
      else URL.revokeObjectURL(value)
    }, () => { if (live) setFailed(true) })
    return () => { live = false; if (src) URL.revokeObjectURL(src) }
  }, [cwd, path, image])
  useEffect(() => {
    if (!large) return
    const el = box.current!
    el.showModal()
    return () => el.close()
  }, [large])
  if (previewOnly && (!image || failed || !url)) return null
  const browse = () => {
    if (!image) openTab({ kind: 'file', cwd, path })
    else if (url && !failed) { setZoom(false); setLarge(true) }
    else toast(failed ? 'Изображение недоступно' : 'Изображение загружается', 'info')
  }
  const copyText = async () => {
    const file = await tryApi<FsFile>('GET', '/fs/file' + qs({ cwd, path }))
    if (file?.binary) toast('Это двоичный файл или его размер превышает 2 МБ. Скопируйте сам файл или путь.', 'info')
    else if (file) await copy(file.content, 'текст файла')
  }
  const absolute = isAbsolutePath(path) ? path : cwd.replace(/[\\/]+$/, '') + (cwd.includes('\\') ? '\\' : '/') + path
  const clipboard = () => { if (thumb.current) void copyImage(thumb.current) }
  const context = (e: MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY })
  }
  const items: MenuItem[] = menu ? [
    ...(!large ? [{ label: image ? 'Открыть изображение' : 'Открыть в Harness', icon: image ? <Image /> : <FileText />,
      disabled: image && (!url || failed), onSelect: browse }] : []),
    image ? { label: 'Копировать изображение', icon: <Copy />, disabled: !url || failed, onSelect: clipboard }
      : { label: 'Копировать текст файла', icon: <Copy />, onSelect: () => void copyText() },
    ...(canCopyFile ? [{ label: 'Копировать файл', icon: <ClipboardCopy />, onSelect: () => void copyFile(cwd, path) }] : []),
    { label: 'Копировать путь', icon: <ClipboardCopy />, onSelect: () => void copy(absolute, 'путь') },
    ...(message?.trim() ? [{ label: 'Копировать сообщение', icon: <Copy />, onSelect: () => void copy(safeToolText(message), 'сообщение') }] : []),
    ...(canOpen ? [
      { label: REVEAL, divider: true, icon: <FolderOpen />, onSelect: () => void openFile(path, 'reveal', cwd) },
      { label: 'Открыть в другом приложении', icon: <ExternalLink />, onSelect: () => void openFile(path, 'file', cwd) },
    ] : []),
  ] : []
  const popup = menu && <PointMenu at={menu} dialog={large ? box.current : null} onClose={() => {
    setMenu(null)
    if (!large) trigger.current?.focus({ preventScroll: true })
  }} label={'Вложение ' + name} items={items} />
  const button = <button type="button" ref={trigger} className={draft ? 'att-open' : image ? 'thumb' : 'file-chip-open'}
    aria-label={'Открыть ' + name} data-tip={!image ? name : undefined} data-tip-trunc aria-haspopup={image ? 'dialog' : undefined} aria-keyshortcuts="Shift+F10"
    onContextMenu={context} onKeyDown={e => {
      if (!isMenuKey(e)) return
      e.preventDefault()
      e.stopPropagation()
      const rect = e.currentTarget.getBoundingClientRect()
      setMenu({ x: rect.left, y: rect.bottom })
    }} onClick={browse}>
    {image ? <>
      {failed ? <span className="thumb-error">Нет превью</span> : url ? <img ref={thumb} src={url} alt={name} onError={() => setFailed(true)} /> : <span className="thumb-wait" aria-hidden />}
      {number && <span className="att-num">#{number}</span>}
    </> : <><FileText aria-hidden />{number && <span className="att-n num">#{number}</span>}
      <span className="att-name"><span className="ellipsis">{name.slice(0, name.length - suffix.length)}</span>{suffix}</span></>}
  </button>
  return <>
    {draft || image ? button : <span className="chip file-chip" data-inline={inline || undefined} onContextMenu={context}>
      {button}
      {!inline && canOpen && <button type="button" className="file-chip-dir" aria-label={'Показать ' + name + ' в папке'} data-tip={REVEAL}
        onClick={() => void openFile(path, 'reveal', cwd)}><FolderOpen aria-hidden /></button>}
    </span>}
    {large ? createPortal(
      <dialog ref={box} className="lightbox" aria-label={name} onClose={e => {
        if (!e.currentTarget.open) { setLarge(false); setMenu(null) }
      }} onClick={e => { if (e.target === e.currentTarget) box.current?.close() }}>
        <div className="lightbox-view" data-zoom={zoom || undefined} onContextMenu={context}>
          <img src={url} alt={name} onClick={() => setZoom(v => !v)} />
        </div>
        <div className="lightbox-actions">
          <span className="ellipsis" data-tip={name} data-tip-trunc>{name}</span>
          <IconButton label={zoom ? 'Вписать' : 'Исходный размер'} icon={zoom ? <Maximize /> : <Scan />} onClick={() => setZoom(!zoom)} />
          <IconButton label="Копировать изображение" icon={<Copy />} onClick={clipboard} />
          {canOpen && <IconButton label={REVEAL} icon={<FolderOpen />} onClick={() => void openFile(path, 'reveal', cwd)} />}
          <IconButton label="Закрыть" icon={<X />} onClick={() => box.current?.close()} />
        </div>
        {popup}
      </dialog>, document.body) : popup}
  </>
}
