import type { Message, PermissionOption, SkillDelivery, ToolCall } from '../web/src/types.js'

export const TRANSCRIPT_SEARCH_LIMIT: number
export function transcriptSearch(list: readonly Message[], query: string, offset: number): { ids: string[]; total: number; offset: number }

export type SkillCallState = ToolCall['status'] | 'denied'
export type SkillActivityRow = { position: number; turn: number; name: string } & (
  { kind: 'delivery'; source: SkillDelivery['source']; state: SkillDelivery['state'] } |
  { kind: 'skill' | 'workflow_skill'; state: SkillCallState }
)
export interface SkillActivityPage { items: SkillActivityRow[]; total: number; workflowReceiptTurns?: number[] }

interface SkillActivityMessage {
  kind: Message['kind']
  sessionId?: string
  turn: number
  imported?: boolean
  runInfo?: { skillEvents?: readonly SkillDelivery[]; workflowReceiptTurns?: readonly number[] }
  tool?: (Pick<ToolCall, 'id' | 'name' | 'input' | 'status' | 'autoApproved'> & { mcpCall?: string | null }) | null
  permission?: {
    toolId?: string | null
    fromSubSessionId?: string | null
    transport?: 'headless' | 'acp'
    choice?: string | null
    resolved?: string | null
    options?: readonly PermissionOption[]
  } | null
}

export const SKILL_ACTIVITY_LIMIT: number
export function workflowSkillActivity(result: unknown, requestedName?: unknown): SkillDelivery | null
export function promptSkillActivity(context: unknown): SkillDelivery[]
export function skillRefusals(list: readonly SkillActivityMessage[]): Set<string>
export function workflowReceiptTurns(list: readonly SkillActivityMessage[]): Set<number>
export function messageSkillActivity(msg: SkillActivityMessage, position: number, refusals: ReadonlySet<string>): SkillActivityRow[]
export function transcriptSkillActivity(list: readonly SkillActivityMessage[], limit?: string | number): SkillActivityPage
