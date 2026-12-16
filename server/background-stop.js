import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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
function checkShell($info) {
  $line = $info.CommandLine -replace '^("[^"]+"|\S+)\s+', ''
  if ($info.ExecutablePath -eq "$env:SystemRoot\System32\cmd.exe") {
    $prefix = '^(?:/d\s+)?(?:/s\s+)?/c\s+'
  } elseif ($info.ExecutablePath -eq "$PSHOME\powershell.exe") {
    $prefix = '^(?:(?:-NoProfile|-NonInteractive|-NoLogo)\s+)*-Command\s+'
  } else { deny 'command' }
  if ($line -notmatch $prefix) { deny 'command' }
  $cmd = $line -replace $prefix, ''
  if ($cmd -ceq $x.command -or $cmd -ceq ('"' + $x.command + '"')) { return }
  if ($x.test -and $info.ExecutablePath -eq "$PSHOME\powershell.exe" -and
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

$info = Get-CimInstance Win32_Process -Filter "ProcessId=$($x.pid)"
$p = pin $info $null
$stamp = $p.StartTime.ToUniversalTime().Ticks.ToString()
$born = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()
if ($born -lt $x.earliest -or $born -gt $x.latest -or ($x.stamp -and $stamp -cne $x.stamp)) { deny 'identity' }
if ($info.ParentProcessId -ne $x.parent) { deny 'identity' }
if (!$x.stamp -and $p.StartTime -lt [Diagnostics.Process]::GetProcessById($x.parent).StartTime) { deny 'identity' }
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

if ($x.batch) {
  # Only an unbranched local command with the exact same pinned descendants
  # at admission and stop. No service, GUI or persistent JVM daemon.
  $chain = @($p)
  $identity = "$stamp,$born"
  while ($true) {
    $current = $chain[-1]
    if ($current.HasExited -or $current.MainWindowHandle -ne 0) { deny 'identity' }
    $identity += ",$($current.Id),$($current.StartTime.ToUniversalTime().Ticks)"
    $next = @(children $current)
    if (!$next.Count) { break }
    if ($next.Count -ne 1 -or $chain.Count -ge 6) { deny 'children' }
    $child = $next[0]
    if ($child.ExecutablePath -ne "$env:SystemRoot\System32\cmd.exe" -and
        $child.ExecutablePath -ne $x.node -and
        !($child.Name -ieq 'java.exe' -and $child.CommandLine -match '\b(?:classworlds\.launcher\.Launcher|MavenWrapperMain|GradleWrapperMain|GradleMain)\b')) { deny 'children' }
    $chain += pin $child $current
  }
  if ($x.identity -and $identity -cne $x.identity) { deny 'identity' }
  if ($x.stamp) {
    for ($i=0; $i -lt $chain.Count; $i++) {
      $current = $chain[$i]
      $next = @(children $current)
      if ($current.HasExited -or $next.Count -ne [int]($i+1 -lt $chain.Count) -or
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

$identity = "$stamp,$born,$($runner.Id),$($runner.StartTime.ToUniversalTime().Ticks)"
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
export async function proveShellChild({ parent, shell, at, mock, cwd, approvedBatch = false, rejected }) {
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
    if (test) Object.assign(input, { test, node: process.execPath });
    else if (batchLaunch(command)) {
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
  }
  const receipt = await inspect(input, rejected);
  if (!receipt || parent.exitCode !== null || parent.signalCode !== null) return null;
  const fields = receipt.split(',');
  const [stamp, born] = fields;
  const identity = input.batch ? receipt : fields.slice(0, 4).join(',');
  const workers = {};
  for (let i = 4; i < fields.length; i += 2) workers[fields[i]] = fields[i + 1];
  return { pid, pidStartedAt: Number(born), stop: async () => await inspect({ ...input, stamp, identity, workers }) === identity };
}
