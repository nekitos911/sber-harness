import { useEffect, useRef, useState, type RefObject } from 'react'
import { Plus, X } from 'lucide-react'
import { api, qs } from '../api'
import { useFeature } from '../store'
import { useSettings } from '../lib/agents'
import { Popover } from './ui'
import { plural } from '../lib/format'

interface Resolved { base: string; targets: string[] | null; publishTargets?: string[]; releaseWarning?: string; repository?: string }

/** Automatic plans stay in the preview. Only a manual edit is sent as explicit targets. */
export function useReleaseTargets(text: string, workspaceId?: string | null, taskId?: string) {
  const on = useFeature('release-resolve')
  const settings = useSettings()
  const projectBase = workspaceId ? settings?.git.baseByWorkspace?.[workspaceId] : undefined
  const query = qs({ text, workspaceId: workspaceId ?? undefined, taskId, preview: '1', directive: taskId ? '1' : undefined })
  const [resolved, setResolved] = useState<{ query: string; value: Resolved } | null>(null)
  const [edit, setEdit] = useState<{ query: string; targets: string[] } | null>(null)
  const res = on && resolved?.query === query ? resolved.value : null
  useEffect(() => {
    if (!on || !text.trim() && !workspaceId) return
    let live = true
    const t = window.setTimeout(() => {
      api<Resolved>('GET', `/releases/resolve${query}`)
        .then((r) => { if (live && r) setResolved({ query, value: r }) }, () => { if (live) setResolved(null) })
    }, 400)
    return () => { live = false; window.clearTimeout(t) }
  }, [on, query, text, workspaceId])
  const targets = edit?.query === query ? edit.targets : undefined
  const chips = targets ?? res?.targets ?? []
  return {
    base: res?.base ?? projectBase ?? settings?.git.defaultBase ?? 'develop', chips, targets,
    publishTargets: res?.publishTargets ?? [], warning: res?.releaseWarning, repository: res?.repository,
    remove: (b: string) => setEdit({ query, targets: chips.filter((x) => x !== b) }),
  }
}

export type ReleaseTargets = ReturnType<typeof useReleaseTargets>

export function ReleaseChips({ rel }: { rel: ReleaseTargets }) {
  if (!rel.chips.length && !rel.warning) return null
  return (
    <div className="rel-chips">
      {rel.chips.map((b, i) => (
        <TargetChip key={b} branch={b} primary={i === 0} publish={rel.publishTargets.includes(b)}
          onRemove={rel.chips.length > 1 ? () => rel.remove(b) : undefined} />
      ))}
      {rel.warning && <span className="rel-missing">{rel.warning}</span>}
    </div>
  )
}

function TargetChip({ branch, primary, publish, onRemove }: { branch: string; primary: boolean; publish?: boolean; onRemove?: () => void }) {
  return (
    <span className="chip chip-mono rel-chip">
      {primary ? 'Основная' : 'Перенос'} · {branch}{publish && ' · PR'}
      {onRemove && <button type="button" className="rel-chip-x" aria-label={`Убрать ${branch}`} onClick={onRemove}><X /></button>}
    </span>
  )
}

export function TargetsLine({ targets, onChange, workspaceId, taskId, initialTargets, detectText, compact }: {
  targets: string[]; onChange: (t: string[]) => void; workspaceId?: string | null; taskId?: string; initialTargets?: string[]; detectText?: string; compact?: boolean
}) {
  const rel = useReleaseTargets(detectText ?? '', workspaceId, taskId)
  const warning = targets.length ? undefined : rel.warning
  const list = targets.length ? targets : rel.chips.length ? rel.chips : warning ? [] : initialTargets ?? [rel.base]
  const [adding, setAdding] = useState(false)
  const addRef = useRef<HTMLButtonElement>(null)
  if (compact && !warning && list.length === 1 && list[0] === rel.base) return null
  return (
    <div className="targets-line">
      <span className="targets-label">{!workspaceId && !targets.length && rel.repository ? `Цели в ${rel.repository}` : 'Цели'}</span>
      {list.map((b, i) => <TargetChip key={b} branch={b} primary={i === 0} publish={rel.publishTargets.includes(b)}
        onRemove={list.length > 1 ? () => onChange(list.filter((branch) => branch !== b)) : undefined} />)}
      <button ref={addRef} type="button" className="btn btn-ghost btn-xs targets-add" aria-expanded={adding} aria-haspopup="dialog" onClick={() => setAdding(!adding)}><Plus aria-hidden />релиз</button>
      {adding && (
        <AddRelease anchor={addRef} workspaceId={workspaceId} have={list} onClose={() => setAdding(false)}
          onAdd={(b) => { onChange([...new Set([...list, b])]); setAdding(false) }} />
      )}
      {warning && <span className="rel-missing">{warning}</span>}
    </div>
  )
}

/** «＋ релиз»: recent release branches, newest first, or a version to resolve. */
function AddRelease({ anchor, workspaceId, have, onClose, onAdd }: {
  anchor: RefObject<HTMLElement | null>; workspaceId?: string | null; have: string[]; onClose: () => void; onAdd: (b: string) => void
}) {
  const [list, setList] = useState<{ branch: string; repos: string[] }[] | null>(null)
  const [v, setV] = useState('')
  const [miss, setMiss] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    api<{ branch: string; repos: string[] }[]>('GET', `/releases${qs({ workspaceId: workspaceId ?? undefined })}`)
      .then((r) => setList(Array.isArray(r) ? r : []), () => setList([]))
  }, [workspaceId])
  const resolve = async () => {
    const t = v.trim()
    if (!t || busy) return
    setBusy(true)
    const r = await api<{ refs: { branch: string | null; candidates: string[] }[] }>('GET', `/releases/resolve${qs({ text: /^\d+(\.\d+)*$/.test(t) ? `релиз ${t}` : t, workspaceId: workspaceId ?? undefined })}`).catch(() => null)
    setBusy(false)
    const b = r?.refs?.find((x) => x.branch)?.branch
    if (b) onAdd(b)
    else {
      const candidates = r?.refs.flatMap((ref) => ref.candidates) ?? []
      setMiss(candidates.length ? `Укажите точную ветку из списка: ${candidates.join(', ')}.` : `Ветка релиза ${t} не найдена.`)
    }
  }
  const shown = list?.filter((r) => !have.includes(r.branch)) ?? []
  return (
    <Popover anchor={anchor} open onClose={onClose} placement="bottom-start" label="Добавить релиз" className="add-release">
      {list === null ? <p className="muted add-release-note">Загрузка…</p> : shown.length === 0 ? <p className="muted add-release-note">Других релизных веток нет.</p> : (
        <div className="add-release-list" data-tip-quiet>
          {shown.map((r) => (
            <button key={r.branch} type="button" className="add-release-row" onClick={() => onAdd(r.branch)}>
              <span className="mono ellipsis">{r.branch}</span>
              <span className="muted">{r.repos.length} {plural(r.repos.length, 'репозиторий', 'репозитория', 'репозиториев')}</span>
            </button>
          ))}
        </div>
      )}
      <label className="field">
        <span>или версия</span>
        <input className="input" placeholder="54 или 1.54, Enter" value={v} disabled={busy} onChange={(e) => { setV(e.target.value); setMiss(null) }}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void resolve() } }} />
      </label>
      {miss && <p className="rel-missing">{miss}</p>}
    </Popover>
  )
}
