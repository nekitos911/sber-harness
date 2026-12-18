import type { ToolCall } from '../web/src/types.js'
import type { DiffLine } from './unified-diff.js'

export interface ChatEdit {
  file: string
  created: boolean
  added: number
  removed: number
  lines: DiffLine[]
  replacesOutput: boolean
}
export type ChatEditSummary = Omit<ChatEdit, 'lines' | 'replacesOutput'>

export const EDIT_TOOL: RegExp
export function confirmedEditor(tool?: ToolCall | null): boolean
export function obj(value: unknown): Record<string, unknown>
export function pathOf(input: unknown): string | null
export function safeToolText(text: string): string
export function chatEditSummary(tool: ToolCall): ChatEditSummary | null
export function chatDiff(tool: ToolCall): ChatEdit | null
