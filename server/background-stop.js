import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mavenFileLog, mavenSetup, projectLogName } from './command-tools.js';

const exec = promisify(execFile);
const demoFile = fileURLToPath(new URL('../scripts/mock-background.js', import.meta.url));
const packageTest = 'node --test --test-concurrency=6 --test-force-exit --test-timeout=180000 "test/*.test.js"';

// A single local batch file. Only a literal directory change may precede it.
// The original command is compared to the OS command line, never executed.
function batchLaunch(command) {
  const body = command.trim().replace(/^cd\s+(?:\/d\s+)?(?:"[a-z]:[\\/][^"&|<>%!\r\n]*"|[a-z]:[\\/][^\s&|<>%!]+)\s*&&\s*/i, '');
  if (/[&|;<>\x60$%^!*?]|(?:^|[\s"])[\\/]{2}|(?:^|\s)--test(?:\s|$)/u.test(body)) return false;
  return /^(?:(?:cmd(?:\.exe)?\s+(?:\/d\s+)?(?:\/s\s+)?\/c|call)\s+)?(?:"[^"]+\.(?:cmd|bat)"|[^\s"]+\.(?:cmd|bat))(?:\s+(?:"[^"]*"|[^\s"]+))*$/iu.test(body);
}

export function mavenInvocation(command) {
  return !!mavenSetup(command);
}

const fingerprint = text => createHash('sha256').update(text).digest('hex');
const mavenSwitches = new Set(['-am', '-amd', '-B', '-q', '-ntp', '-e']);
function mavenLaunch(setup, cwd, temp, sentDir) {
  if (!setup || setup.cwd && setup.cwd !== cwd) return null;
  const { command, JAVA_HOME: javaHome, MAVEN_OPTS: options } = setup;
  const local = /^[a-z]:\\(?:[\p{L}\d_.() -]+\\)*[\p{L}\d_.() -]+$/iu;
  const localPath = value => typeof value === 'string' && local.test(value) &&
    value.slice(3).split(path.win32.sep).every(part => !/[. ]$|^ |^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part));
  if (javaHome && !localPath(javaHome)) return null;
  const jvm = options?.split(' ') ?? [];
  if (jvm.some(arg => !/^-D(?:javax\.net\.ssl\.trustStore(?:Type|Password)?|file\.encoding|sun\.jnu\.encoding)=[\p{L}\d_.:/\\=+@#-]+$/u.test(arg))) return null;
  const match = /^(?<launch>[^&|<>%]+?)(?:[ \t]+>[ \t]*(?<log>"[^"]+"|[^\s"]+)[ \t]+2>&1(?:[ \t]+&[ \t]+findstr(?:\.exe)?[ \t]+\/i[ \t]+"BUILD ERROR FAIL"(?:[ \t]+(?<source>"[^"]+"|[^\s|"]+))?(?:[ \t]+\|[ \t]+findstr(?:\.exe)?[ \t]+(?:\/v(?:[ \t]+\/i)?|\/i[ \t]+\/v)[ \t]+"jacoco instrument")?)?)?$/iu.exec(command);
  if (!match || !localPath(cwd)) return null;
  const { launch, log, source } = match.groups;
  const words = launch.replace(/([ \t])(-D[\w.-]+=)"([^"]+)"/gu, '$1"$2$3"');
  if (!/^(?:"[^"]+"|[^\s"]+)(?:[ \t]+(?:"[^"]+"|[^\s"]+))+$/u.test(words)) return null;
  const literal = arg => arg.replace(/^"(.*)"$/u, '$1');
  const [program, ...tokens] = words.match(/"[^"]+"|[^\s"]+/gu);
  const executable = literal(program);
  const file = /^mvn(?:\.cmd)?$/i.test(executable) ? null : executable.replace(/mvn(?:\.cmd)?$/iu, 'mvn.cmd');
  const option = mavenFileLog(command);
  const logToken = option ? tokens[option.index + 1] : log;
  const rawLog = option?.file ?? (log && literal(log));
  const tempLog = /^%TEMP%\\([\p{L}\d_-][\p{L}\d_. -]{0,120}\.(?:log|txt))$/iu.exec(rawLog);
  const projectLog = projectLogName(rawLog);
  const logFile = projectLog ? path.win32.join(cwd, projectLog)
    : tempLog && localPath(temp) ? path.win32.join(temp, tempLog[1]) : rawLog;
  const chatLog = sentDir && rawLog && path.win32.dirname(rawLog) === sentDir && projectLogName(path.win32.basename(rawLog));
  const directTemp = option && localPath(temp) && path.win32.dirname(rawLog) === temp;
  if (option && !projectLog && !chatLog && !directTemp) return null;
  if (file && (!localPath(file) || (/[()]/u.test(file) && !program.startsWith('"'))) ||
      (logToken && (!localPath(logFile) || !/\.(?:log|txt)$/i.test(logFile) || (!projectLog && /[\s()]/u.test(logFile) && !logToken.startsWith('"')))) ||
      (source && (literal(source) !== rawLog || (/[()]/u.test(rawLog) && !source.startsWith('"'))))) return null;
  const argv = tokens.map(literal);
  if (option && (!['-l', '--log-file'].includes(argv[option.index]) || argv[option.index + 1] !== option.file)) return null;
  if (option) tokens.splice(option.index, 2);
  const args = option ? tokens.map(literal) : argv.slice();
  while (mavenSwitches.has(args.at(-1))) args.pop();
  const offline = args[0] === '-o';
  const goal = args.at(-1);
  if (!['test', 'verify', 'install'].includes(goal)) return null;
  if (!offline && !(goal === 'verify' && (chatLog || args.at(-2) === 'clean' && (javaHome || option)))) return null;
  let pom;
  for (let i = offline ? 1 : 0; i < args.length - 1; i++) {
    const arg = args[i];
    if (arg === 'clean' && i === args.length - 2 || mavenSwitches.has(arg)) continue;
    if (arg === '-f' || arg === '--file') {
      if (pom || ++i >= args.length - 1 || !localPath(args[i]) || !/\\pom\.xml$/iu.test(args[i]) ||
          /[()]/u.test(args[i]) && !tokens[i].startsWith('"')) return null;
      pom = args[i];
    } else if (['-pl', '--projects', '-P'].includes(arg)) {
      if (++i >= args.length - 1 || !/^[\p{L}\d_.:,-]+$/u.test(args[i])) return null;
    } else if (!/^-D[\p{L}\d_.-]+(?:=[\p{L}\d_.,:+/\\=@#* -]+)?$/u.test(arg) || /[\\/]{2}/u.test(arg)) return null;
  }
  return { launch, file, args: argv, home: file && path.win32.dirname(path.win32.dirname(file)),
    javaHome, ...(options && { optionCount: jvm.length, optionDigest: fingerprint(options) }),
    cwd: pom ? path.win32.dirname(pom) : cwd, pom, log: logFile };
}

// A stop capability names the reported child and, for a Windows test shell, its exact runner.
// Never pass a PID to a tree killer or interpret the command as shell code.
function nodeTest(command, cwd) {
  // A single literal argv. No expansion, redirects, command chaining, preload or eval.
  if (!/^(?:"[^"]+"|'[^']+'|[^\s"']+)(?:[ \t]+(?:"[^"]+"|'[^']+'|[^\s"']+))*$/u.test(command) ||
      /[\r\n\x00&|;<>\x60$%^()]/u.test(command)) return null;
  const [exe, ...args] = command.match(/"[^"]+"|'[^']+'|[^\s"']+/gu).map(s => s.replace(/^(['"])(.*)\1$/u, '$2'));
  if (args[0] !== '--test' || (!/^node(?:\.exe)?$/i.test(exe) && exe.toLowerCase() !== process.execPath.toLowerCase())) return null;
  // Node receives the literal pattern. Only its workers receive individual paths.
  if (command === packageTest && /^[a-z]:[\\/]/i.test(cwd)) return { args, packageTest: true, cwd, isolated: true };
  const files = [];
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (/^--test-(?:only|force-exit|coverage|isolation=(?:none|process))$/.test(arg)) continue;
    const option = /^--test-(concurrency|timeout|reporter|name-pattern|skip-pattern|shard)(?:=(.+))?$/u.exec(arg);
    if (option) {
      const value = option[2] ?? args[++i];
      if (!value || value.startsWith('-') || !/^[\p{L}\d _./:+*-]+$/u.test(value)) return null;
      continue;
    }
    if (!/^(?![-\\/])(?:[\p{L}\d _.-]+[\\/])*[\p{L}\d _.-]+\.[cm]?[jt]s$/iu.test(arg) || arg.split(/[\\/]/).includes('..')) return null;
    // The runner retains the original argv but hands normalized Windows paths to its workers.
    files.push(path.win32.normalize(arg));
  }
  return { args, files, cwd, isolated: !args.includes('--test-isolation=none') };
}

const windows = String.raw`
$ErrorActionPreference = 'Stop'
$x = $env:HARNESS_BG_CHECK | ConvertFrom-Json
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function deny($code) { [Console]::WriteLine($code); exit 0 }
function pin($info, $parent) {
  if (!$info -or !$info.ExecutablePath -or !$info.CommandLine -or $info.ProcessId -le 4) { deny 'identity' }
  $p = [Diagnostics.Process]::GetProcessById($info.ProcessId)
  $null = $p.Handle
  $born = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()
  if ($p.SessionId -ne $session -or $born -ne ([DateTimeOffset]$info.CreationDate).ToUnixTimeMilliseconds() -or
      ($parent -and ($info.ParentProcessId -ne $parent.Id -or $p.StartTime -lt $parent.StartTime))) { deny 'identity' }
  $owner = Invoke-CimMethod -InputObject $info -MethodName GetOwnerSid
  if ($owner.ReturnValue -ne 0 -or !$owner.Sid -or $owner.Sid -in 'S-1-5-18','S-1-5-19','S-1-5-20' -or
      $owner.Sid -ne $sid -or $p.HasExited) { deny 'identity' }
  return $p
}
function children($p) {
  foreach ($child in (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id)")) {
    if ($child.ExecutablePath -eq "$env:SystemRoot\System32\conhost.exe" -and
        $child.CommandLine -eq ("\??\" + $child.ExecutablePath + " 0x4")) { continue }
    $child
  }
}
function quoted($arg) { if ($arg -match '\s') { return '"' + $arg + '"' }; return $arg }
function fingerprint($text) {
  $hash = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-', '') }
  finally { $hash.Dispose() }
}
function checkShell($info) {
  $line = $info.CommandLine -replace '^("[^"]+"|\S+)\s+', ''
  if ($info.ExecutablePath -eq "$env:SystemRoot\System32\cmd.exe") {
    $prefix = '^(?:/d\s+)?(?:/s\s+)?/c\s+'
  } elseif ($info.ExecutablePath -eq "$PSHOME\powershell.exe") {
    $prefix = '^(?:(?:-NoProfile|-NonInteractive|-NoLogo)\s+)*-Command\s+'
  } else { deny 'command' }
  if ($line -notmatch $prefix) { deny 'command' }
  $cmd = $line -replace $prefix, ''
  if ($x.commandDigest) {
    if ($info.ExecutablePath -ne "$env:SystemRoot\System32\cmd.exe") { deny 'command' }
    if ((fingerprint $cmd) -eq $x.commandDigest) { return }
    if ($cmd.Length -gt 2 -and $cmd.StartsWith('"') -and $cmd.EndsWith('"') -and
        (fingerprint $cmd.Substring(1,$cmd.Length-2)) -eq $x.commandDigest) { return }
    deny 'command'
  }
  if ($cmd -ceq $x.command -or $cmd -ceq ('"' + $x.command + '"')) { return }
  if (($x.test -or $x.native) -and $info.ExecutablePath -eq "$PSHOME\powershell.exe" -and
      $cmd -ceq ('"' + $x.command.Replace('"','\"') + '"')) { return }
  deny 'command'
}
function nodeArgs($info) {
  if ($info.ExecutablePath -ne $x.node -or $info.CommandLine -notmatch '^("[^"]+"|\S+)\s+(.+)$') { deny 'command' }
  $name = $Matches[1].Trim('"')
  $line = $Matches[2]
  if (($name -ne $x.node -and $name -notin 'node','node.exe') -or
      $line -notmatch '^(?:"[^"]+"|[^\s"]+)(?:[ \t]+(?:"[^"]+"|[^\s"]+))*$') { deny 'command' }
  foreach ($arg in [regex]::Matches($line, '"[^"]+"|[^\s"]+')) { $arg.Value.Trim('"') }
}
function checkWorker($info) {
  $argv = @(nodeArgs $info)
  $file = $argv[-1]
  if ($file -notmatch '\.[cm]?[jt]s$' -or $file.StartsWith('-') -or $file -match '^[\\/]{2}|(^|[\\/])\.\.([\\/]|$)') { deny 'children' }
  if ($x.test.packageTest) {
    if ($file -cnotmatch '^test[\\/][\p{L}\d _.-]+\.test\.js$') { deny 'children' }
    $dir = [IO.Path]::Combine($x.test.cwd, 'test')
    $source = [IO.Path]::Combine($x.test.cwd, $file)
    foreach ($path in @($x.test.cwd, $dir, $source)) {
      if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { deny 'children' }
    }
    if (![IO.File]::Exists($source)) { deny 'children' }
  } elseif ($x.test.files.Count) {
    if ($file.Replace('/','\') -cnotin $x.test.files) { deny 'children' }
  } elseif (!$x.test.cwd -or [IO.Path]::IsPathRooted($file) -or
      $file -notmatch '(^|[\\/])test[\\/]|(^|[\\/])(test|test-.+|.+[._-]test)\.[cm]?[jt]s$') { deny 'children' }
  # Node 24 emits explicit runtime defaults. Older runners may pass just the test file.
  for ($i=0; $i -lt $argv.Count-1; $i++) {
    $a = $argv[$i]
    if ($a -cin $x.test.args -and $a -clike '--test-*') { continue }
    if ($a -cnotmatch '^--(node-snapshot|experimental-addon-modules|test-only|test-force-exit|(?:use-largepages|trace-event-file-pattern|v8-pool-size|cpu-prof-interval|report-signal|tls-cipher-list|secure-heap|secure-heap-min|stack-trace-limit|test-isolation|network-family-autoselection-attempt-timeout|heapsnapshot-near-heap-limit|heap-prof-interval|max-http-header-size|test-concurrency|test-timeout|test-coverage-branches|test-coverage-functions|test-coverage-lines|watch-kill-signal|inspect-port|inspect-publish-uid)=\S+)$') { deny 'children' }
  }
}

function localMavenPath($path, $kind) {
  if ($path -notmatch '^[a-z]:\\(?:[\p{L}\d_.() -]+\\)*[\p{L}\d_.() -]+$' -or
      $path.Substring(3) -match '(?:^|\\)(?: |(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|\\|$))|[. ](?:\\|$)' -or
      [IO.Path]::GetFullPath($path) -ne $path) { deny 'mavenPath' }
  $root = [IO.Path]::GetPathRoot($path)
  if ([IO.DriveInfo]::new($root).DriveType -ne [IO.DriveType]::Fixed) { deny 'mavenPath' }
  if (($kind -eq 'file' -and ![IO.File]::Exists($path)) -or
      ($kind -eq 'directory' -and ![IO.Directory]::Exists($path))) { deny 'mavenPath' }
  while ($path -and $path -ne $root) {
    if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { deny 'mavenPath' }
    $path = [IO.Path]::GetDirectoryName($path)
  }
}
function bridgeArgs($info, $file, $flags) {
  if ($info.ExecutablePath -ne $x.bridge.node) { deny 'identity' }
  $node = [regex]::Escape($x.bridge.node)
  $scriptPath = [regex]::Escape($file)
  $pattern = '^(?:"' + $node + '"|' + $node + ')\s+' + $flags + '(?:"' + $scriptPath + '"|' + $scriptPath + ')\s+(--(?:experimental-)?acp(?:\s+.*)?)$'
  if ($info.CommandLine -notmatch $pattern) { deny 'identity' }
  return $Matches[1].TrimEnd()
}
function mavenArgv($line) {
  $line = $line -creplace '([ \t])(-D[\w.-]+=)"([^"]+)"', '$1"$2$3"'
  if ($line -notmatch '^(?:"[^"]+"|[^\s"]+)(?:[ \t]+(?:"[^"]+"|[^\s"]+))*$') { deny 'mavenChild' }
  foreach ($arg in [regex]::Matches($line, '"[^"]+"|[^\s"]+')) { $arg.Value.Trim('"') }
}
function checkMavenJava($info, $argv) {
  if ($info.ExecutablePath -notmatch '\\bin\\java\.exe$' -or $argv[0] -ne $info.ExecutablePath) { deny 'mavenChild' }
  localMavenPath $info.ExecutablePath file
}
function checkedJvmMain($argv, $main, $surefire) {
  $index = 1
  $pending = !$surefire -and $x.maven.optionCount
  for (; $index -lt $argv.Count -and $argv[$index] -cne $main; $index++) {
    $arg = $argv[$index]
    if ($pending -and $arg.StartsWith('-D')) {
      $end = $index + $x.maven.optionCount - 1
      if ($end -lt $argv.Count -and (fingerprint ($argv[$index..$end] -join ' ')) -eq $x.maven.optionDigest) {
        $pending = $false
        $index = $end
        continue
      }
    }
    if ($arg -cmatch '^-(?:X(?:ms|mx|ss)\d+[kKmMgG]?|ea|esa)$|^--enable-native-access=ALL-UNNAMED$|^-XX:[+-]Use(?:G1|Parallel|Serial|Z)GC$') { continue }
    if ($arg -cmatch '^-D(?:maven\.wagon\.[\w.-]+|maven\.resolver\.transport|file\.encoding|sun\.jnu\.encoding|java\.awt\.headless|user\.(?:language|country|timezone)|jansi\.(?:mode|force|strip|passthrough))=[\w.+-]+$') { continue }
    if ($surefire -and $arg -cmatch '^-javaagent:(?<jar>[a-zA-Z]:\\.+\\org\\jacoco\\org\.jacoco\.agent\\(?<version>[\d.]+)\\org\.jacoco\.agent-\k<version>-runtime\.jar)=destfile=(?<dest>[^,]+)(?:,append=(?:true|false))?$') {
      $jar = $Matches.jar
      $dest = $Matches.dest
      if ($dest -notmatch ('^' + [regex]::Escape("$($x.maven.cwd)\") + '(?:[\p{L}\d_.() -]+\\)*target\\[\p{L}\d_.()-]+\.exec$')) { deny 'mavenChild' }
      localMavenPath $jar file
      localMavenPath ([IO.Path]::GetDirectoryName($dest)) directory
      if ([IO.File]::Exists($dest)) { localMavenPath $dest file }
      continue
    }
    deny 'mavenChild'
  }
  if ($pending) { deny 'mavenOptions' }
  if ($index -ge $argv.Count) { deny 'mavenChild' }
  return $index
}
function checkMavenLauncher($info) {
  $argv = @(mavenArgv $info.CommandLine)
  checkMavenJava $info $argv
  if ($x.maven.javaHome -and $info.ExecutablePath -ne "$($x.maven.javaHome)\bin\java.exe") { deny 'javaHome' }
  $i = checkedJvmMain $argv '-classpath' $false
  $mavenHome = $x.maven.home
  if (!$mavenHome) {
    # A PATH launch has no executable path in the shell text. Prove it from
    # the pinned launcher and all of its matching installation paths.
    if ($argv[$i+3] -cnotmatch '^-Dmaven\.home=(.+)$') { deny 'mavenPath' }
    $mavenHome = $Matches[1]
  }
  localMavenPath "$mavenHome\bin\mvn.cmd" file
  localMavenPath "$mavenHome\lib" directory
  $core = @([IO.Directory]::GetFiles("$mavenHome\lib", 'maven-core-3.9.*.jar'))
  if ($core.Count -ne 1 -or [IO.Path]::GetFileName($core[0]) -notmatch '^maven-core-3\.9\.\d+\.jar$') { deny 'mavenPath' }
  localMavenPath $core[0] file
  if ($argv.Count -ne $i + 7 + $x.maven.args.Count -or
      $argv[$i+1] -notmatch ('^' + [regex]::Escape("$mavenHome\boot\") + 'plexus-classworlds-[\d.]+\.jar$') -or
      $argv[$i+2] -ne "-Dclassworlds.conf=$mavenHome\bin\m2.conf" -or $argv[$i+3] -ne "-Dmaven.home=$mavenHome" -or
      $argv[$i+4] -ne "-Dlibrary.jansi.path=$mavenHome\lib\jansi-native" -or
      $argv[$i+5] -ne "-Dmaven.multiModuleProjectDirectory=$($x.maven.cwd)" -or
      $argv[$i+6] -cne 'org.codehaus.plexus.classworlds.launcher.Launcher') { deny 'mavenChild' }
  localMavenPath $argv[$i+1] file
  localMavenPath "$mavenHome\bin\m2.conf" file
  for ($j=0; $j -lt $x.maven.args.Count; $j++) {
    if ($argv[$i+7+$j] -cne $x.maven.args[$j]) { deny 'mavenChild' }
  }
}
function checkSurefire($info, $java) {
  $argv = @(mavenArgv $info.CommandLine)
  checkMavenJava $info $argv
  $i = checkedJvmMain $argv '-jar' $true
  $jar = $argv[$i+1]
  if ($info.ExecutablePath -ne $java -or $argv.Count -ne $i + 7 -or
      $jar -notmatch ('^' + [regex]::Escape("$($x.maven.cwd)\") + '(?:[\p{L}\d_.() -]+\\)*target\\surefire\\surefirebooter-[\w-]+\.jar$') -or
      $argv[$i+2] -ne [IO.Path]::GetDirectoryName($jar) -or $argv[$i+3] -cnotmatch '^[\dT_.-]+$' -or
      $argv[$i+4] -cnotmatch '^jvmRun\d+$' -or $argv[$i+5] -cnotmatch '^surefire-[\w-]+\.tmp$' -or
      $argv[$i+6] -cnotmatch '^surefire_\d+-[\w-]+\.tmp$') { deny 'mavenChild' }
  localMavenPath $jar file
  return $argv
}
function cmdPayload($info, $prefix) {
  if ($info.ExecutablePath -ne "$env:SystemRoot\System32\cmd.exe" -or
      $info.CommandLine -notmatch ('^(?:"[^"]+"|\S+)\s+' + $prefix + '(.+)$')) { deny 'mavenChild' }
  return $Matches[1]
}
function mavenChain($rootInfo, $root) {
  $m = $x.maven
  if ($m.pom) { localMavenPath $m.pom file }
  localMavenPath $m.cwd directory
  if ($m.log) { localMavenPath $m.log file }
  $cmd = "$env:SystemRoot\System32\cmd.exe"
  $chain = @($root)
  $next = @(children $root)
  if ($next.Count -ne 1) { deny 'mavenChild' }
  if ($next[0].ExecutablePath -eq $cmd) {
    $body = cmdPayload $next[0] '(?:/d\s+)?(?:/s\s+)?/c\s+'
    if ($body -cne $m.launch -and $body -cne ('"' + $m.launch + '"')) { deny 'mavenChild' }
    $chain += pin $next[0] $root
    $next = @(children $chain[-1])
  } elseif ($rootInfo.ExecutablePath -ne $cmd) { deny 'mavenChild' }
  if ($next.Count -ne 1) { deny 'mavenChild' }
  $launcher = $next[0]
  $chain += pin $launcher $chain[-1]
  checkMavenLauncher $launcher
  $next = @(children $chain[-1])
  $wrapper = $null
  if ($next.Count -eq 1 -and $next[0].ExecutablePath -eq $cmd) {
    $wrapper = cmdPayload $next[0] '(?:/d\s+)?/x\s+(?:/s\s+)?/c\s+'
    $chain += pin $next[0] $chain[-1]
    $next = @(children $chain[-1])
    if ($next.Count -ne 1) { deny 'mavenChild' }
  }
  if ($next.Count -gt 1) { deny 'mavenChild' }
  if ($next.Count) {
    $chain += pin $next[0] $chain[-1]
    $argv = @(checkSurefire $next[0] $launcher.ExecutablePath)
    if ($wrapper) {
      if (!$wrapper.StartsWith('"') -or !$wrapper.EndsWith('"')) { deny 'mavenChild' }
      $body = $wrapper.Substring(1, $wrapper.Length - 2)
      if ($body -match '^cd /d ("[^"]+"|[^\s"]+) && (.+)$') {
        $cd = $Matches[1].Trim('"')
        $body = $Matches[2]
        if ($cd -ne $m.cwd -and !$cd.StartsWith($m.cwd + '\', [StringComparison]::OrdinalIgnoreCase)) { deny 'mavenChild' }
        localMavenPath $cd directory
      }
      $wrapped = @(mavenArgv $body)
      if ($wrapped.Count -ne $argv.Count) { deny 'mavenChild' }
      for ($i=0; $i -lt $argv.Count; $i++) { if ($wrapped[$i] -cne $argv[$i]) { deny 'mavenChild' } }
    }
    if (children $chain[-1]) { deny 'mavenChild' }
  }
  return $chain
}

$info = Get-CimInstance Win32_Process -Filter "ProcessId=$($x.pid)"
$p = pin $info $null
$stamp = $p.StartTime.ToUniversalTime().Ticks.ToString()
$born = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()
if ($born -lt $x.earliest -or $born -gt $x.latest -or ($x.stamp -and $stamp -cne $x.stamp)) { deny 'identity' }
$bridgeStamp = ''
if ($info.ParentProcessId -ne $x.parent) {
  if (!$x.bridge -or !($x.maven -or $x.native -or $x.test)) { deny 'identity' }
  # Pin both ancestors, but never include either agent in the termination chain.
  $entryInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$($x.parent)"
  $entry = pin $entryInfo $null
  $cliInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$($info.ParentProcessId)"
  $cli = pin $cliInfo $entry
  if ($p.StartTime -lt $cli.StartTime) { deny 'identity' }
  foreach ($file in @($x.bridge.node, $x.bridge.entry, $x.bridge.cli)) { localMavenPath $file file }
  $entryArgs = bridgeArgs $entryInfo $x.bridge.entry '(?:--max-old-space-size=\d+\s+)?'
  $cliArgs = bridgeArgs $cliInfo $x.bridge.cli '(?:(?:--max-old-space-size=\d+|--experimental-ffi|--expose-gc)\s+){0,3}'
  if ($entryArgs -cne $cliArgs -or $entry.HasExited -or $cli.HasExited) { deny 'identity' }
  $bridgeStamp = ",$($entry.Id),$($entry.StartTime.ToUniversalTime().Ticks),$($cli.Id),$($cli.StartTime.ToUniversalTime().Ticks)"
}
if ((!$x.stamp -or $x.maven -or $bridgeStamp) -and $p.StartTime -lt [Diagnostics.Process]::GetProcessById($x.parent).StartTime) { deny 'identity' }
$runner = $p
$workers = @()
if ($x.demo) {
  $expected = (quoted $x.node) + ' ' + (quoted $x.demoFile) + ' ' + $x.demo + ' ' + $x.seconds
  if ($info.ExecutablePath -ne $x.node -or $info.CommandLine -cne $expected) { deny 'command' }
} elseif ($x.test) {
  if ($info.ExecutablePath -ne $x.node) {
    checkShell $info
    $apps = @(children $p)
    if ($apps.Count -ne 1) { deny 'children' }
    $info = $apps[0]
    $runner = pin $info $p
  }
  $argv = @(nodeArgs $info)
  if ($argv.Count -ne $x.test.args.Count) { deny 'command' }
  for ($i=0; $i -lt $argv.Count; $i++) { if ($argv[$i] -cne $x.test.args[$i]) { deny 'command' } }
} else { checkShell $info }

if ($x.batch -or $x.maven -or $x.native) {
  # Only an unbranched local command with the exact same pinned descendants
  # at admission and stop. No service, GUI or persistent JVM daemon.
  $chain = @(if ($x.maven) { mavenChain $info $p } else { $p })
  $identity = "$stamp,$born$bridgeStamp"
  if ($x.native) {
    # Native ACP receipt plus the exact shell command, owner and parent are
    # required before considering any local console descendant. No process
    # name on its own grants authority. Hold OS handles until revalidation.
    for ($i=0; $i -lt $chain.Count; $i++) {
      $current = $chain[$i]
      foreach ($child in (children $current | Sort-Object ProcessId)) {
        if ($chain.Count -ge 32 -or $child.ProcessId -in $chain.Id -or
            $child.ExecutablePath -notmatch '^[a-z]:\\' -or
            $child.Name -match '^(?:services|svchost|explorer|conhost|ssh|wsl|winrs|msiexec|javaw)\.exe$' -or
            $child.CommandLine -match '(?:GradleDaemon|KotlinCompileDaemon|[\\.]mvnd[\\.]|(?:^|\s)--daemon(?:\s|$))') { deny 'children' }
        $chain += pin $child $current
      }
    }
  } elseif (!$x.maven) {
    while ($true) {
      $current = $chain[-1]
      if ($current.HasExited -or $current.MainWindowHandle -ne 0) { deny 'identity' }
      $next = @(children $current)
      if (!$next.Count) { break }
      if ($next.Count -ne 1 -or $chain.Count -ge 6) { deny 'children' }
      $child = $next[0]
      if ($child.ExecutablePath -ne "$env:SystemRoot\System32\cmd.exe" -and
          $child.ExecutablePath -ne $x.node -and
          !($child.Name -ieq 'java.exe' -and $child.CommandLine -match '\b(?:classworlds\.launcher\.Launcher|MavenWrapperMain|GradleWrapperMain|GradleMain)\b')) { deny 'children' }
      $chain += pin $child $current
    }
  }
  foreach ($current in $chain) {
    if ($current.HasExited -or $current.MainWindowHandle -ne 0) { deny 'identity' }
    $identity += ",$($current.Id),$($current.StartTime.ToUniversalTime().Ticks)"
  }
  if ($x.identity -and $identity -cne $x.identity) {
    if ($x.maven) { deny 'mavenChanged' }
    deny 'identity'
  }
  if ($x.stamp) {
    for ($i=0; $i -lt $chain.Count; $i++) {
      $current = $chain[$i]
      $next = @(children $current)
      if ($x.native) {
        if ($current.HasExited -or @($next | Where-Object { $_.ProcessId -notin $chain.Id }).Count) { deny 'children' }
      } elseif ($current.HasExited -or $next.Count -ne [int]($i+1 -lt $chain.Count) -or
          ($next.Count -and $next[0].ProcessId -ne $chain[$i+1].Id)) { deny 'children' }
    }
    # Stop the wrapper first so it cannot schedule the next batch command.
    foreach ($current in $chain) {
      if ($current.HasExited) { if ($current.Id -eq $p.Id) { deny 'identity' }; continue }
      if (@(children $current | Where-Object { $_.ProcessId -notin $chain.Id }).Count) { deny 'children' }
      $current.Kill()
      if (!$current.WaitForExit(3000)) { deny 'identity' }
    }
    foreach ($current in $chain) { if (children $current) { deny 'children' } }
  }
  [Console]::WriteLine($identity)
  exit 0
}

# Keep worker PID pairs separate from the fixed-width ACP identity.
if ($x.test -and $x.bridge -and !$bridgeStamp) { $bridgeStamp = ',0,0,0,0' }
$identity = "$stamp,$born,$($runner.Id),$($runner.StartTime.ToUniversalTime().Ticks)$bridgeStamp"
if ($x.identity -and $x.identity -cne $identity) { deny 'identity' }
$seen = ''
foreach ($child in (children $runner)) {
  if (!$x.test.isolated -or $workers.Count -ge 32 -or ($x.test.packageTest -and $workers.Count -ge 6)) { deny 'children' }
  checkWorker $child
  $worker = pin $child $runner
  # Files may rotate while the runner lives, but a reused worker PID invalidates the operation.
  $key = $worker.Id.ToString()
  $created = $worker.StartTime.ToUniversalTime().Ticks.ToString()
  if ($x.workers.$key -and $x.workers.$key -cne $created) { deny 'identity' }
  if (!$x.stamp) { $seen += ",$key,$created" }
  if (children $worker) { deny 'children' }
  $workers += $worker
}
if ($p.HasExited -or $runner.HasExited) { deny 'identity' }
if ($x.stamp) {
  # Only the checked runner and its individually pinned test workers. The shell exits on its own.
  if ($runner.Id -ne $p.Id -and @(children $p).Count -ne 1) { deny 'children' }
  foreach ($item in (children $runner)) { if ($item.ProcessId -notin $workers.Id) { deny 'children' } }
  if ($runner.HasExited -or $p.HasExited) { deny 'identity' }
  $runner.Kill()
  if (!$runner.WaitForExit(3000) -or $runner.ExitCode -ne -1) { deny 'identity' }
  foreach ($worker in $workers) {
    if ($worker.HasExited) { continue }
    if (children $worker) { deny 'children' }
    $worker.Kill()
    if (!$worker.WaitForExit(3000)) { deny 'identity' }
  }
  if (!$p.WaitForExit(3000) -or (children $runner) -or (children $p)) { deny 'children' }
}
[Console]::WriteLine($identity + $seen)
`;

const linux = String.raw`
import os, json, signal, select
x = json.loads(os.environ['HARNESS_BG_CHECK'])
pid = x['pid']
fd = os.pidfd_open(pid)
if not hasattr(signal, 'pidfd_send_signal'): raise SystemExit(1)
poll = select.poll()
poll.register(fd, select.POLLIN)
base = '/proc/%d/' % pid
def check(ok):
    if not ok: raise SystemExit(1)
def read(name):
    with open(base + name, 'rb') as f: return f.read()
stat = read('stat').rsplit(b') ', 1)[1].split()
stamp = stat[19].decode()
check(os.stat(base).st_uid == os.geteuid() and stat[0] != b'Z')
check(int(stat[1]) == x['parent'] or (x.get('stamp') and int(stat[1]) == 1))
with open('/proc/stat') as f:
    boot = next(int(line.split()[1]) for line in f if line.startswith('btime '))
born = boot * 1000 + int(stamp) * 1000 / os.sysconf('SC_CLK_TCK')
check(x['earliest'] <= born <= x['latest'] and (not x.get('stamp') or x['stamp'] == stamp))
exe = os.readlink(base + 'exe')
args = [os.fsdecode(a) for a in read('cmdline').split(b'\0')[:-1]]
if x.get('demo'):
    check(exe == x['node'] and args == [exe, x['demoFile'], x['demo'], x['seconds']])
else:
    check(exe in ('/bin/bash','/bin/dash','/usr/bin/bash','/usr/bin/dash'))
    check(len(args) == 3 and args[1] in ('-c', '-lc') and args[2] == x['command'])
for tid in os.listdir(base + 'task'):
    check(not read('task/' + tid + '/children').strip())
check(not poll.poll(0))
if x.get('stamp'):
    signal.pidfd_send_signal(fd, signal.SIGTERM)
    check(poll.poll(3000))
print(stamp, int(born), sep=',')
`;

const reasons = {
  approval: 'Нет подтверждения запуска этой пакетной команды в текущем чате.',
  identity: 'Не подтверждены владелец, время запуска или связь процесса с этим чатом.',
  children: 'У команды есть дочерние процессы, которые нельзя безопасно остановить.',
  command: 'Не удалось точно сопоставить программу и её аргументы с командой чата.',
  mavenCommand: 'Не подтверждена разрешённая форма локальной команды Maven.',
  javaHome: 'Запущенная JVM не совпадает с JAVA_HOME этой команды.',
  mavenOptions: 'Аргументы JVM не совпадают с MAVEN_OPTS этой команды.',
  mavenPath: 'Не подтверждены локальные пути Maven 3.9, рабочего каталога, журнала или JVM.',
  mavenChild: 'Не подтверждена цепочка запуска Maven 3.9 и Surefire с ожидаемыми аргументами.',
  mavenChanged: 'Состав процессов Maven изменился после проверки запуска.',
};

async function inspect(input, rejected) {
  try {
    let file, args;
    if (process.platform === 'win32') {
      file = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      args = ['-NoProfile', '-NonInteractive', '-Command', windows];
    } else if (process.platform === 'linux') {
      file = '/usr/bin/python3';
      args = ['-I', '-S', '-c', linux];
    } else return null;
    const { stdout } = await exec(file, args, { windowsHide: true, timeout: 15000, maxBuffer: 16384,
      env: { ...process.env, HARNESS_BG_CHECK: JSON.stringify(input) } });
    const value = stdout.trim();
    if (/^\d+,\d+(?:,\d+,\d+)*$/.test(value)) return value;
    rejected?.(reasons[value] ?? reasons.identity, { unavailable: false });
  } catch { rejected?.('Операционная система не подтвердила принадлежность процесса.', { unavailable: true }); }
  return null;
}

// The returned capability is kept only in the runtime. Never reconstruct it from saved chat data.
export async function proveShellChild({ parent, shell, at, mock, cwd, temp, sentDir, bridge, approvedBatch = false, nativeMaven = false, nativeLaunch = false, rejected }) {
  const { pid, startedAt, command, id } = shell;
  if (!Number.isSafeInteger(pid) || pid <= 4 || pid > 0x7fffffff || [process.pid, process.ppid, parent?.pid].includes(pid) ||
      !Number.isSafeInteger(parent?.pid) || parent.pid <= 4 || parent.exitCode !== null || parent.signalCode !== null ||
      typeof command !== 'string' || !command || command.length > 4096 || /[\0\r\n]/u.test(command) ||
      !Number.isSafeInteger(at) || !Number.isSafeInteger(startedAt) || at > startedAt) return null;
  // The headless stdout tail is polled every 200ms. Linux btime has second resolution.
  const input = { pid, parent: parent.pid, earliest: at - (process.platform === 'linux' ? 1400 : 400), latest: startedAt, command };
  if (mock && /^mock_[a-f0-9]{32}$/.test(id) && /^demo-test --seconds \d{1,3}$/.test(command)) {
    Object.assign(input, { demo: id, seconds: command.split(' ').at(-1), node: process.execPath, demoFile });
  } else if (process.platform === 'win32') {
    const test = nodeTest(command, cwd);
    const setup = nativeMaven === true && mavenSetup(command);
    const maven = setup && mavenLaunch(setup, cwd, temp, nativeLaunch === true && sentDir);
    if (test) Object.assign(input, { test, node: process.execPath });
    else if (maven) {
      input.maven = maven;
      if (maven.optionDigest) {
        input.commandDigest = fingerprint(command);
        delete input.command;
      }
    }
    else if (nativeMaven === true && mavenInvocation(command)) {
      rejected?.(reasons.mavenCommand);
      return null;
    }
    else if (nativeLaunch === true && !/(?:^|\s)--test(?:\s|$)|(?:^|\s)(?:ssh|wsl|winrs|Invoke-Command|Enter-PSSession)(?:\.exe)?(?:\s|$)/i.test(command)) {
      input.native = true;
    } else if (batchLaunch(command)) {
      // An empty batch tree still requires the same approval as a populated one.
      if (approvedBatch !== true) {
        rejected?.(reasons.approval);
        return null;
      }
      Object.assign(input, { batch: true, node: process.execPath });
    } else if (/(?:^|\s)--test(?:\s|$)|[&|;<>]|(?:^|\s)(?:ssh|wsl|winrs|Invoke-Command|Enter-PSSession)(?:\.exe)?(?:\s|$)/i.test(command)) {
      rejected?.(reasons.command);
      return null;
    }
    if (nativeLaunch === true && bridge && (input.test || input.maven || input.native)) input.bridge = bridge;
  }
  const receipt = await inspect(input, rejected);
  if (!receipt || parent.exitCode !== null || parent.signalCode !== null) return null;
  const fields = receipt.split(',');
  const [stamp, born] = fields;
  const identityLength = input.test && input.bridge ? 8 : 4;
  const identity = input.batch || input.maven || input.native ? receipt : fields.slice(0, identityLength).join(',');
  const workers = {};
  if (input.test) for (let i = identityLength; i < fields.length; i += 2) workers[fields[i]] = fields[i + 1];
  return { pid, pidStartedAt: Number(born),
    ...(input.maven && { buildCommand: mavenSetup(command).command }),
    stop: async stopRejected => await inspect({ ...input, stamp, identity, workers }, stopRejected) === identity };
}
