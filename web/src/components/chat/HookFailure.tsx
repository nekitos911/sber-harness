import { TriangleAlert } from 'lucide-react'
import type { HookDiagnostic } from '../../lib/hookDiagnostic'
import { ErrorDetails } from './ErrorDetails'

export function HookFailureHeading({ diagnostic }: { diagnostic: HookDiagnostic }) {
  return <div className="hook-heading">
    <TriangleAlert aria-hidden="true" />
    <div>
      <strong>Хук не ответил вовремя</strong>
      {diagnostic.source && <div className="hook-source">Источник: {diagnostic.source}</div>}
    </div>
  </div>
}

export function HookFailure({ diagnostic }: { diagnostic: HookDiagnostic }) {
  return <div className="chat-failure hook-card" data-hook-kind={diagnostic.retrying ? 'warning' : 'error'}>
    <div role={diagnostic.retrying ? 'note' : 'alert'}>
      <HookFailureHeading diagnostic={diagnostic} />
      {diagnostic.retrying && <p className="hook-note">Харнесс повторит ход.</p>}
    </div>
    <ErrorDetails text={diagnostic.details} />
  </div>
}
