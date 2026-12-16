export type LineKind = 'ctx' | 'add' | 'del' | 'hunk' | 'note'
export interface DiffLine { kind: LineKind; text: string; old: number | null; new: number | null }
export interface DiffFile {
  path: string
  oldPath: string | null
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'binary'
  lines: DiffLine[]
  added: number
  removed: number
}

export function parseDiff(text: string): DiffFile[]
