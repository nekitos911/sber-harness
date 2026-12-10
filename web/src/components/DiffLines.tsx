import { useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, Plus } from 'lucide-react'
import { emphasis, splitDiffRows, type DiffLine } from '../lib/diff'
import { AgentComment } from './AgentComment'
import { IconButton } from './ui'
import './DiffLines.css'

function text(l: DiffLine, range: [number, number] | undefined): ReactNode {
  if (!l.text) return ' '
  if (!range) return l.text
  return <>{l.text.slice(0, range[0])}<mark>{l.text.slice(range[0], range[1])}</mark>{l.text.slice(range[1])}</>
}

const SIGN = { add: '+', del: '−', ctx: ' ', hunk: '', note: '' } as const
const ASCII = { add: '+', del: '-', ctx: ' ', hunk: '', note: '' } as const // what the agent reads

/**
 * Unified diff body: old/new line numbers, sign, add/remove backgrounds, hunk headers. With `comment` (a file of a
 * worktree) a line's «+» selects it, Shift+click a range, and a «Комментарий агенту» form opens under the selection.
 */
export function DiffLines({ lines, limit = 1500, numbers = true, label, comment, review = false, split = false }: {
  lines: DiffLine[]; limit?: number; numbers?: boolean; label: string; comment?: { cwd: string; path: string }; review?: boolean; split?: boolean
}) {
  const [all, setAll] = useState(false)
  const [jump, setJump] = useState<{ index: number } | null>(null)
  const [fold, setFold] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const [sel, setSel] = useState<[number, number] | null>(null)
  const visible = all ? lines.length : Math.min(lines.length, Math.max(limit, (jump?.index ?? 0) + 1))
  const marks = useMemo(() => emphasis(lines, visible), [lines, visible])
  const hunks = useMemo(() => review ? lines.flatMap((l, i) => l.kind === 'hunk' ? [i] : []) : [], [lines, review])
  const current = jump ? hunks.indexOf(jump.index) : -1
  const shown = visible === lines.length ? lines : lines.slice(0, visible)
  const [lo, hi] = sel ? [Math.min(...sel), Math.max(...sel)] : [-1, -1]
  const pick = (i: number) => (e: MouseEvent) => setSel(e.shiftKey && sel ? [sel[0], i] : [i, i])
  const picked = sel ? lines.slice(lo, hi + 1).filter((l) => l.kind !== 'hunk' && l.kind !== 'note') : []
  const num = (l: DiffLine | undefined) => (l ? l.new ?? l.old : null)
  useLayoutEffect(() => {
    if (jump) root.current?.querySelector(`[data-hunk="${jump.index}"]`)?.scrollIntoView({ block: 'center' })
  }, [jump])

  const hunk = (l: DiffLine, index: number) => (
    <div key={index} className="dr" data-k="hunk" data-hunk={index} data-current={jump?.index === index || undefined} role="row">
      <span className="dc" role="cell">{l.text.replace(/^(@@[^@]*@@)\s*/, '$1  ')}</span>
    </div>
  )
  const selected = (i: number) => i >= lo && i <= hi
  const commentButton = (l: DiffLine, i: number) => comment && num(l) !== null && (
    <button type="button" className="dr-comment" aria-label={`Комментарий агенту к строке ${num(l)}`} onClick={pick(i)}>
      <Plus aria-hidden />
    </button>
  )
  const commentForm = (i: number) => comment && i === hi && (
    <AgentComment cwd={comment.cwd} path={comment.path} from={num(picked[0])} to={num(picked.at(-1))}
      snippet={picked.map((x) => `${ASCII[x.kind]}${x.text}`).join('\n')} onDone={() => setSel(null)} />
  )
  const cell = (i: number | null, side: 'old' | 'new') => {
    if (i === null) return <div className="diff-split-cell" role="cell" />
    const l = lines[i]
    return <div className="dr diff-split-cell" data-k={l.kind} data-sel={selected(i) || undefined} role="cell">
      <span className="dn">{l[side] ?? ''}</span>
      <span className="dl-sign" aria-hidden>{SIGN[l.kind]}</span>
      <span className="dc">{text(l, marks.get(i))}</span>
      {(side === 'new' || l.kind === 'del') && commentButton(l, i)}
    </div>
  }

  return (
    <div ref={root} className="diff-lines">
      {review && shown.length > 0 && <div className="diff-hunk-tools" role="group" aria-label="Навигация по изменениям">
        <IconButton size="sm" label="Предыдущее изменение" icon={<ChevronUp />} disabled={current <= 0}
          onClick={() => setJump({ index: hunks[current - 1] })} />
        <IconButton size="sm" label="Следующее изменение" icon={<ChevronDown />} disabled={current >= hunks.length - 1}
          onClick={() => setJump({ index: hunks[current + 1] })} />
        <span className="muted num" aria-live="polite">{current < 0 ? `Участков: ${hunks.length}` : `${current + 1} из ${hunks.length}`}</span>
        <span className="grow" />
        <button type="button" className="btn btn-ghost btn-sm" aria-pressed={fold} onClick={() => setFold(!fold)}>
          {fold ? 'Показать контекст' : 'Свернуть контекст'}
        </button>
      </div>}
      <div className="diff-table" data-numbers={numbers} data-comment={!!comment || undefined} role="table" aria-label={label}>
      {split && <div className="diff-split-head" role="row"><span role="columnheader">До</span><span role="columnheader">После</span></div>}
      {split ? splitDiffRows(shown).map(({ old, next }) => {
        const i = old ?? next!
        const l = lines[i]
        if (l.kind === 'hunk') return hunk(l, i)
        if (l.kind === 'note') return <div key={i} className="diff-split-note muted" role="row"><span role="cell">{l.text}</span></div>
        if (fold && l.kind === 'ctx' && !selected(i)) return null
        return <div key={i} role="presentation">
          <div className="diff-split-row" role="row">{cell(old, 'old')}{cell(next, 'new')}</div>
          {old === hi || next === hi ? commentForm(hi) : null}
        </div>
      }) : shown.map((l, i) => (
        l.kind === 'hunk' ? (
          hunk(l, i)
        ) : fold && l.kind === 'ctx' && !selected(i) ? null : (
          <div key={i} role="presentation">
            <div className="dr" data-k={l.kind} data-sel={(i >= lo && i <= hi) || undefined} role="row">
              {numbers && <span className="dn" role="cell">{l.old ?? ''}</span>}
              {numbers && <span className="dn" role="cell">{l.new ?? ''}</span>}
              <span className="dl-sign" aria-hidden>{SIGN[l.kind]}</span>
              <span className="dc" role="cell">{text(l, marks.get(i))}</span>
              {commentButton(l, i)}
            </div>
            {commentForm(i)}
          </div>
        )
      ))}
      {shown.length < lines.length && (
        <button type="button" className="btn btn-ghost btn-sm diff-more" onClick={() => setAll(true)}>
          Показать остальные {lines.length - shown.length} строк
        </button>
      )}
      </div>
    </div>
  )
}
