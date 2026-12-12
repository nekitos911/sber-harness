import { useRef, useState } from 'react'
import { MessageSquarePlus, MessagesSquare } from 'lucide-react'
import type { PrItem } from '../lib/prsMine'
import type { PrDetail } from '../lib/prStateModel'
import type { Session } from '../types'
import { newChat, sessionActionKey } from '../lib/actions'
import { useActionJob } from '../lib/jobs'
import { safeToolText } from '../lib/toolRun'
import { getState, openSession, setDraft, toast, useStore } from '../store'
import { ScrollList } from './ScrollList'
import { Button, Popover } from './ui'

type Props = { pr: PrItem; comment: NonNullable<PrDetail['comments']['items']>[number] }

export function PrCommentAction(props: Props) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  return <>
    <button ref={anchor} type="button" className="btn btn-ghost btn-sm pr-comment-send" aria-haspopup="dialog"
      aria-expanded={open} onClick={() => setOpen(!open)}><MessagesSquare aria-hidden />Передать агенту</button>
    <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} label="Разбор комментария" className="pr-comment-target">
      {open && <Targets {...props} close={() => setOpen(false)} />}
    </Popover>
  </>
}

function Targets({ pr, comment, close }: Props & { close: () => void }) {
  const workspace = useStore(s => s.workspaces.find(w => w.id === pr.workspaceId))
  const tree = useStore(s => pr.workspaceId && pr.head
    ? s.worktrees[pr.workspaceId]?.find(w => w.branch === pr.head && !w.orphan && w.available !== false) : undefined)
  const cwd = tree?.path ?? workspace?.path
  const job = useActionJob(sessionActionKey('chat', { cwd }))
  const busy = useRef(false)
  const eligible = (s: Session) => s.kind === 'chat' && !s.archived && !s.virtual && !s.system && !s.continuedTo &&
    (s.id === pr.sessionId || !!pr.workspaceId && s.workspaceId === pr.workspaceId && (!s.branch || s.branch === pr.head))
  const chats = useStore(s => s.sessions).filter(eligible)
    .sort((a, b) => Number(b.id === pr.sessionId) - Number(a.id === pr.sessionId) || b.lastActivityAt - a.lastActivityAt)
  function prepare(id: string) {
    const previous = getState().drafts[id] || ''
    const where = comment.path && comment.path + (comment.line ? ':' + comment.line : '')
    const text = safeToolText([
      `Разбери замечание к PR #${pr.index} в ${pr.repo} (${pr.head} → ${pr.base}).`,
      pr.title, pr.url, where, 'Предложи решение без изменения файлов, публикации ответов и слияния.',
      comment.author ? 'Автор замечания — ' + comment.author : 'Замечание к коду',
      ...comment.text.split(/\r?\n/).map(line => '> ' + line),
    ].filter(Boolean).join('\n'))
    if (!previous.endsWith(text)) setDraft(id, previous ? previous + '\n\n' + text : text)
    close()
  }
  const create = async () => {
    if (!cwd || job || busy.current) return
    const { defaultAgent, agents } = getState()
    const agent = agents.find(a => a.id === defaultAgent && a.enabled) ?? agents.find(a => a.enabled)
    if (!agent) { toast('Сначала включите агента в настройках', 'error'); return }
    busy.current = true
    try {
      await newChat({ cwd, workspaceId: pr.workspaceId }, undefined, { agent: agent.id, onCreated: s => prepare(s.id) })
    } finally { busy.current = false }
  }
  return <>
    <strong>Разобрать комментарий</strong>
    <p className="muted">Добавим цитату в черновик чата. Отправка и публикация в PR остаются за вами.</p>
    {cwd && <Button size="sm" icon={<MessageSquarePlus />} busy={!!job && !job.error} disabled={!!job} tip={cwd} onClick={() => void create()}>
      <span className="ellipsis">Новый чат · {tree?.branch || workspace?.name}</span>
    </Button>}
    {chats.length ? <ScrollList items={chats} size={6} search={chats.length > 6 ? { label: 'Найти чат', text: s => s.title } : undefined}
      render={s => <button key={s.id} type="button" className="btn btn-ghost btn-sm" disabled={busy.current} data-tip={s.cwd} onClick={() => {
        if (!getState().sessions.some(item => item.id === s.id && eligible(item))) return
        prepare(s.id)
        openSession(s.id)
      }}><span className="ellipsis">{s.title}</span>{s.id === pr.sessionId && <small>Чат PR</small>}</button>} /> : null}
    {!cwd && !chats.length && <p role="status">Откройте проект этого PR, чтобы выбрать чат.</p>}
  </>
}
