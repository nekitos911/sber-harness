import type { BackgroundShell, ToolCall } from '../web/src/types.js'

export function commandName(name: string): boolean
export function projectLogName(raw: unknown): string | null
export function mavenInvocation(command: string): boolean
export function shellResultNotice(shell: Pick<BackgroundShell, 'state' | 'command' | 'exitCode' | 'buildProgress'>): { status: 'error' | 'unknown'; text: string } | null
export function mavenSetup(command: string | null | undefined): { command: string; cwd?: string; JAVA_HOME?: string; MAVEN_OPTS?: string } | null
export function mavenFileLog(command: string | null | undefined): { invocation: string; name: string; file: string; index: number } | null
export function harnessDisplayMethod(name: string): string
export function commandTool(tool: Pick<ToolCall, 'name' | 'execution' | 'mcpCall' | 'mcpIdentityConflict'>): boolean
