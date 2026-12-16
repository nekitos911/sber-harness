import type { DiffLine } from './unified-diff.js'
import type { Message } from '../web/src/types.js'
type DiffReader = Pick<typeof import('./chat-diff.js'), 'chatDiff' | 'chatEditSummary'>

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

export function turnEditDiffReader(): Promise<DiffReader>
export function transcriptTurnEdits(list: readonly Message[], query: Record<string, unknown>, cwd: string, reader?: DiffReader | null, runningTurn?: number | null): TurnEditsPage | null
export function transcriptTurnEditPreview(message: Message, file: string, cwd?: string, reader?: DiffReader | null): DiffLine[] | null
