import type { ToolCall } from '../web/src/types.js'

export function commandName(name: string): boolean
export function projectLogName(raw: unknown): string | null
export function harnessDisplayMethod(name: string): string
export function commandTool(tool: Pick<ToolCall, 'name' | 'execution' | 'mcpCall' | 'mcpIdentityConflict'>): boolean
