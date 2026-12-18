import type { ToolCall } from '../web/src/types.js'

export function commandName(name: string): boolean
export function commandTool(tool: Pick<ToolCall, 'name' | 'execution' | 'mcpCall' | 'mcpIdentityConflict'>): boolean
