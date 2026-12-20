import type { ToolCall } from '../web/src/types.js'

export function commandName(name: string): boolean
export function projectLogName(raw: unknown): string | null
export function mavenInvocation(command: string): boolean
export function mavenFileLog(command: string | null | undefined): { invocation: string; name: string; file: string; index: number } | null
export function harnessDisplayMethod(name: string): string
export function commandTool(tool: Pick<ToolCall, 'name' | 'execution' | 'mcpCall' | 'mcpIdentityConflict'>): boolean
