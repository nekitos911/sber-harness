// Provider aliases from stored transcripts. The broader display classification
// must never authorize a tool, a retry receipt or a verification procedure.
export const gitShellName = name => /^(?:run_shell_command|shell|exec)$/i.test(name);
export const checkShellName = name => gitShellName(name) || /^(?:bash|exec_command)$/i.test(name);
export const commandName = name => checkShellName(name) || /^(?:execute|run_command)$/i.test(name);

// Only a single literal log name in the launch directory. This does not grant file access.
export function projectLogName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/^\.[\\/]/, '');
  if (!/^\.?[\p{L}\d_-][\p{L}\d_ .-]{0,120}\.log$/iu.test(name) ||
      /^(?:con|prn|aux|nul|com\d|lpt\d)(?:[ .]|$)/iu.test(name)) return null;
  return name;
}

// Server IDs are case sensitive. A display alias is never a grant or an execution receipt.
export function harnessDisplayMethod(name) {
  if (typeof name !== 'string') return '';
  return name.startsWith('mcp__harness__') ? name.slice('mcp__harness__'.length)
    : name.startsWith('harness.') ? name.slice('harness.'.length) : '';
}

export function commandTool(tool) {
  return !tool.mcpCall && !tool.mcpIdentityConflict && (tool.execution === true || commandName(tool.name));
}
