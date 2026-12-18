// Provider aliases from stored transcripts. The broader display classification
// must never authorize a tool, a retry receipt or a verification procedure.
export const gitShellName = name => /^(?:run_shell_command|shell|exec)$/i.test(name);
export const checkShellName = name => gitShellName(name) || /^(?:bash|exec_command)$/i.test(name);
export const commandName = name => checkShellName(name) || /^(?:execute|run_command)$/i.test(name);

export function commandTool(tool) {
  return !tool.mcpCall && !tool.mcpIdentityConflict && (tool.execution === true || commandName(tool.name));
}
