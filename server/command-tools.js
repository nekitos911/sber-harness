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

export const mavenInvocation = command => /^(?:mvn(?:\.cmd)?|(?:"[^"]+\\bin\\mvn(?:\.cmd)?"|[^\s"]+\\bin\\mvn(?:\.cmd)?))(?:[ \t]|$)/iu.test(command);

// Separate a trailing log option for progress parsing only. The OS check
// still compares the original command and the full Java argument list.
export function mavenFileLog(command) {
  if (!command || command.length > 4096 || !mavenInvocation(command)) return null;
  const m = /^([^<>&|\r\n]+?)[ \t]+(?:-l|--log-file)[ \t]+(?:"([^"]+)"|([^\s"]+))$/u.exec(command);
  const name = m && projectLogName(m[2] ?? m[3]);
  return name ? { invocation: m[1], name } : null;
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
