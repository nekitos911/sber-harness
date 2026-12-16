import type { DiffLine } from '../web/src/lib/diff.js'
import type { Message } from '../web/src/types.js'
type DiffReader = typeof import('../web/src/lib/chatDiff.js')

export interface TurnEditRow {
  id: string
  sessionId: string
  turn: number
  sourceTurn: number
  file: string
  added: number | null
  removed: number | null
}

export interface TurnEditsPage {
  items: TurnEditRow[]
  next: number | null
}

export function turnEditDiffReader(): Promise<DiffReader | null>
export function transcriptTurnEdits(list: readonly Message[], query: Record<string, unknown>, cwd: string, reader?: DiffReader | null, runningTurn?: number | null): TurnEditsPage | null
export function transcriptTurnEditPreview(message: Message, file: string, cwd?: string, reader?: DiffReader | null): DiffLine[] | null
