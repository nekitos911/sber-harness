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

// Recognize literal setup only. The caller must still check cwd, Java and
// the original command against the process actually launched.
export function mavenSetup(command) {
  if (!command || command.length > 4096 || /[\0\r\n]/.test(command)) return null;
  const setup = {};
  while (!mavenInvocation(command)) {
    const cd = /^cd[ \t]+\/d[ \t]+(?:"([a-z]:[\\/][^"&|<>%!\x60^$;]+)"|([a-z]:[\\/][^"\s&|<>%!\x60^$;()]+))[ \t]+&&[ \t]+/iu.exec(command);
    const set = !cd && /^set[ \t]+"(JAVA_HOME|MAVEN_OPTS)=([^"&|<>%!\x60^$;]+)"[ \t]+&&[ \t]+/i.exec(command);
    if (!cd && !set) return null;
    const key = cd ? 'cwd' : set[1].toUpperCase();
    if (Object.hasOwn(setup, key)) return null;
    setup[key] = cd ? (cd[1] ?? cd[2]).replaceAll('/', '\\') : set[2];
    command = command.slice((cd || set)[0].length);
  }
  return { ...setup, command };
}

// Separate one literal log option for progress parsing only. The OS check
// still compares the original command and the full Java argument list.
export function mavenFileLog(command) {
  if (!command || command.length > 4096 || !mavenInvocation(command) || /[<>&|\r\n]/.test(command)) return null;
  const words = command.match(/"[^"]+"|[^\s"]+/gu);
  if (!words || words.join(' ') !== command.replace(/"[^"]+"|[ \t]+/g, part => part[0] === '"' ? part : ' ')) return null;
  const flag = word => word === '-l' || word === '--log-file';
  const i = words.findIndex(flag);
  if (i < 1 || !words[i + 1] || words.findLastIndex(flag) !== i) return null;
  const file = words[i + 1].replace(/^"(.*)"$/u, '$1');
  const name = projectLogName(file) ?? (/^(?:[a-z]:\\|\/(?!\/))/i.test(file) && projectLogName(file.split(/[\\/]/).at(-1)));
  if (!name || /(?:^|[\\/])\.\.(?:[\\/]|$)|[%!*?^]/.test(file)) return null;
  words.splice(i, 2);
  return { invocation: words.join(' '), name, file, index: i - 1 };
}

// Display only. A successful && chain requires each step to succeed. A pipe
// or an unconditional next command can hide an earlier failure.
function canMaskExit(command) {
  const text = command.trim();
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (quote === '"' && (c === '\\' || c === '`') && text[i + 1] === quote) i++;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '&') {
      if (text[i + 1] === '&') { i++; continue; }
      if (!i || text[i - 1] === '>' || text[i - 1] === '<' || text[i + 1] === '>') continue;
      return true;
    }
    if (c === '|' || c === ';' || c === '\n' || c === '\r') return true;
  }
  return false;
}

export function shellResultNotice(shell) {
  if (!['completed', 'exited'].includes(shell.state) || shell.exitCode != null && shell.exitCode !== 0) return null;
  const progress = shell.buildProgress;
  if (!progress?.partial && progress?.lines?.includes('BUILD FAILURE')) {
    return { status: 'error', text: 'В журнале Maven есть BUILD FAILURE. Проверьте отчёт сборки.' };
  }
  if (typeof shell.command === 'string' && canMaskExit(shell.command)) {
    return { status: 'unknown', text: 'Код оболочки не подтверждает успех всех команд. Проверьте вывод или журнал нужного шага.' };
  }
  return null;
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
