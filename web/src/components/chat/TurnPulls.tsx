import { useEffect, useId, useState } from 'react'
import { ChevronRight, GitPullRequest } from 'lucide-react'
import { api, ApiError } from '../../api'
import { openScreen } from '../../store'
import type { Session } from '../../types'
import { Button } from '../ui'

const states = { open: 'Открыт', merged: 'Влит', declined: 'Отклонён', unknown: 'Требует сверки' }

interface Pull {
  attempt: number
  project: string | null
  repository: string | null
  head: string | null
  base: string | null
  index: number | null
  title: string | null
  url: string | null
  state: keyof typeof states
}

interface TurnPullPage { sessionId: string; turn: number; items: Pull[] }

export function needsPullReview(session: Session) {
  return session.interrupted?.reason === 'unknown_result' && !session.pushReviewRevision &&
    /^(?:mcp__[\w.-]+__)?git_create_pull_request(?:\s|$)/i.test(session.interrupted.lastActivity ?? '')
}

export function TurnPulls({ session, active = true }: { session: Session; active?: boolean }) {
  const { id, turnCount, status, turnClosing, interrupted } = session
  const unknown = needsPullReview(session)
  const revision = JSON.stringify([id, turnCount, status, turnClosing, interrupted?.at])
  const [result, setResult] = useState<{ revision: string; items?: Pull[]; unavailable?: boolean }>()
  const [opened, setOpened] = useState<string>()
  const detailsId = useId()
  useEffect(() => {
    if (!active || !turnCount || status === 'running' || turnClosing) return
    const request = new AbortController()
    void api<TurnPullPage>('GET', `/sessions/${encodeURIComponent(id)}/turn-prs?turn=${turnCount}`, undefined,
      { signal: request.signal, timeoutMs: 5000 }).then(page => {
      if (request.signal.aborted) return
      if (page?.sessionId === id && page.turn === turnCount && Array.isArray(page.items)) {
        setResult({ revision, items: page.items })
      } else setResult({ revision, unavailable: true })
    }).catch(error => {
      if (!request.signal.aborted) setResult({ revision, unavailable: error instanceof ApiError && error.status === 404 })
    })
    return () => request.abort()
  }, [active, id, revision, status, turnClosing, turnCount])

  const current = result?.revision === revision ? result : undefined
  const items = current?.items
  if (!active || status === 'running' || turnClosing || !unknown && !items?.length) return null
  const expanded = opened === revision
  return <section className="chat-review-strip turn-pulls" aria-label="PR за ход">
    <button type="button" className="chat-review-toggle" aria-expanded={expanded} aria-controls={detailsId}
      onClick={() => setOpened(expanded ? undefined : revision)}>
      <GitPullRequest aria-hidden /><span>Список PR{items?.length ? ` · ${items.length}` : ''}</span><ChevronRight aria-hidden />
    </button>
    <div id={detailsId} className="chat-review-details" hidden={!expanded}>
      {items?.length ? <ul>
        {items.map(item => <li key={item.attempt}>
          <div className="turn-pull-heading">
            <strong>{item.index ? `#${item.index}` : `Попытка ${item.attempt}`}{item.title && <> · <bdi>{item.title}</bdi></>}</strong>
            <span>{states[item.state]}</span>
          </div>
          {item.project && item.repository && <div>{item.project}/{item.repository}</div>}
          {(item.head || item.base) && <div className="turn-pull-branches">
            <bdi>{item.head ?? 'Неизвестная ветка'}</bdi> <span aria-label="в">→</span> <bdi>{item.base ?? 'Неизвестная ветка'}</bdi>
          </div>}
          {item.url && /^https?:\/\//i.test(item.url) && <a href={item.url} target="_blank" rel="noopener noreferrer"
            aria-label={`Открыть PR #${item.index} в новой вкладке`}>Открыть PR #{item.index}</a>}
        </li>)}
      </ul> : <p role="status">{!turnCount ? 'Данные о PR этого хода отсутствуют.' : !current ? 'Загружаем данные хода…'
        : current.unavailable ? 'Список за ход недоступен в этой версии сервера.'
          : items ? 'Данные о PR этого хода отсутствуют.' : 'Не удалось прочитать данные хода.'}</p>}
      <div className="row"><Button size="sm" onClick={() => openScreen('prs')}>Открыть все PR</Button></div>
    </div>
  </section>
}
