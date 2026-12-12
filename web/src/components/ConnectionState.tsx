import { CircleCheck, CircleDashed, CircleSlash, TriangleAlert, Clock3 } from 'lucide-react'

const icons = { ready: CircleCheck, error: TriangleAlert, off: CircleSlash, unknown: CircleDashed, pending: Clock3 }

/** Do not turn a configured server or the absence of an observation into a successful connection. */
export function ConnectionState({ state, label }: { state: keyof typeof icons; label: string }) {
  const Icon = icons[state]
  return <span className="connection-state" data-connection={state}><Icon aria-hidden />{label}</span>
}
