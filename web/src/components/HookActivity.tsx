import { useEffect, useState } from 'react'
import { CircleCheck, CircleDashed, CircleX } from 'lucide-react'
import { api } from '../api'
import { useStore } from '../store'
import type { Session } from '../types'
import { Select } from './ui'

type Activity = { items: { name: string; event: string; status: 'started' | 'success' | 'failed'; at: number; count: number }[]; partial?: boolean }

export function HookActivity({ session, generation = 0 }: { session: Session; generation?: number }) {
  const [report, setReport] = useState<{ id: string; data?: Activity }>()
  const supported = session.launcherId === 'gigacode' && session.transport === 'acp' && !!session.externalSessionId && !session.origin && !session.virtual
  const key = session.id + '/' + session.externalSessionId
  useEffect(() => {
    if (!supported) return
    const request = new AbortController()
    const load = async () => {
      try {
        const data = await api<Activity>('GET', '/sessions/' + encodeURIComponent(session.id) + '/hook-activity', undefined, { signal: request.signal })
        if (!request.signal.aborted) setReport({ id: key, data })
      } catch {
        if (!request.signal.aborted) setReport({ id: key })
      }
    }
    void load()
    const timer = session.status === 'running' ? setInterval(() => { if (!document.hidden) void load() }, 10000) : undefined
    return () => { request.abort(); clearInterval(timer) }
  }, [supported, key, session.id, session.turnCount, session.status, generation])
  if (!supported) return null
  const data = report?.id === key ? report.data : undefined
  if (!data?.items.length) return <small className="muted">{report?.id === key
    ? 'В журнале сеанса нет подтверждённых записей о хуках.' : 'Проверяем журнал хуков…'}</small>
  return <details className="hook-history" open>
    <summary>Хуки в журнале сеанса · {data.items.length}</summary>
    <ul>{data.items.map(item => {
      const Icon = item.status === 'success' ? CircleCheck : item.status === 'failed' ? CircleX : CircleDashed
      return <li key={item.name + '/' + item.event} data-result={item.status}>
        <Icon size={14} aria-hidden />
        <span><strong>{item.name}</strong>{item.count > 1 && ' ×' + item.count}
          <small>{item.event} · {new Date(item.at).toLocaleTimeString('ru-RU')}</small>
        </span>
        <span>{item.status === 'success' ? 'Выполнен' : item.status === 'failed' ? 'Ошибка' : 'Запуск без итога'}</span>
      </li>
    })}</ul>
    <small className="muted">{data.partial && 'Показана часть журнала. '}Для каждого обработчика показан последний запуск. Вызовы навыков учитываются отдельно.</small>
  </details>
}

export function HookSessionPicker({ agentId, workspaceId, sessionId, generation }: {
  agentId: string; workspaceId?: string; sessionId?: string; generation: number
}) {
  const all = useStore(st => st.sessions)
  const [choice, setChoice] = useState('')
  const sessions = all.filter(s => s.kind === 'chat' && !s.archived && !s.virtual && !s.origin && s.agent === agentId &&
    s.launcherId === 'gigacode' && s.transport === 'acp' && s.externalSessionId &&
    (!workspaceId || s.workspaceId === workspaceId) && (!sessionId || s.id === sessionId))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  const session = sessions.find(s => s.id === choice) ?? sessions[0]
  if (!session) return <small className="muted">Для проверки запусков откройте чат GigaCode через ACP.</small>
  return <section className="hook-session">
    <Select label="Журнал хуков чата" value={session.id} onChange={setChoice}
      options={sessions.map(s => ({ value: s.id, label: s.title || s.id, hint: new Date(s.createdAt).toLocaleString('ru-RU') }))} />
    <HookActivity session={session} generation={generation} />
  </section>
}
