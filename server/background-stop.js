import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const demoFile = fileURLToPath(new URL('../scripts/mock-background.js', import.meta.url));

// Only a dedicated, direct child of the live CLI can be admitted. No process group,
// tree kill, name-based lookup or PID-only fallback. Re-check the executable and
// arguments on the pinned process at stop time, even if the status file says running.
const windows = String.raw`
$ErrorActionPreference = 'Stop'
$x = $env:HARNESS_BG_CHECK | ConvertFrom-Json
$p = [Diagnostics.Process]::GetProcessById($x.pid)
$null = $p.Handle
$stamp = $p.StartTime.ToUniversalTime().Ticks.ToString()
$born = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()
if ($born -lt $x.earliest -or $born -gt $x.latest -or ($x.stamp -and $stamp -cne $x.stamp)) { exit 1 }
if (!$x.stamp -and $p.StartTime -lt [Diagnostics.Process]::GetProcessById($x.parent).StartTime) { exit 1 }
$info = Get-CimInstance Win32_Process -Filter "ProcessId=$($x.pid)"
if (!$info -or $info.ParentProcessId -ne $x.parent -or $p.SessionId -ne (Get-Process -Id $PID).SessionId) { exit 1 }
$owner = Invoke-CimMethod -InputObject $info -MethodName GetOwnerSid
if ($owner.Sid -in 'S-1-5-18','S-1-5-19','S-1-5-20' -or $owner.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 1 }
$exe = $info.ExecutablePath
if (!$exe -or !$info.CommandLine) { exit 1 }
function quoted($arg) { if ($arg -match '\s') { return '"' + $arg + '"' }; return $arg }
if ($x.demo) {
  $expected = (quoted $x.node) + ' ' + (quoted $x.demoFile) + ' ' + $x.demo + ' ' + $x.seconds
  if ($exe -ne $x.node -or $info.CommandLine -cne $expected) { exit 1 }
} else {
  if ($exe -ne "$PSHOME\powershell.exe" -and $exe -ne "$env:SystemRoot\System32\cmd.exe") { exit 1 }
  $line = $info.CommandLine -replace '^("[^"]+"|\S+)\s+', ''
  if ($exe -like '*\cmd.exe') { $prefix = '^(?:/d\s+)?(?:/s\s+)?/c\s+' }
  else { $prefix = '^(?:(?:-NoProfile|-NonInteractive|-NoLogo)\s+)*-Command\s+' }
  if ($line -notmatch $prefix) { exit 1 }
  $cmd = $line -replace $prefix, ''
  if ($cmd -cne $x.command -and $cmd -cne ('"' + $x.command + '"')) { exit 1 }
}
foreach ($child in (Get-CimInstance Win32_Process -Filter "ParentProcessId=$($x.pid)")) {
  # Windows may attach its own console host. Never signal that host or walk its tree.
  if ($child.ExecutablePath -ne "$env:SystemRoot\System32\conhost.exe" -or
      $child.CommandLine -ne ("\??\" + $child.ExecutablePath + " 0x4")) { exit 1 }
}
if ($p.HasExited) { exit 1 }
if ($x.stamp) {
  $p.Kill()
  if (!$p.WaitForExit(3000) -or $p.ExitCode -ne -1) { exit 1 }
}
[Console]::WriteLine("$stamp,$born")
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

async function inspect(input) {
  try {
    let file, args;
    if (process.platform === 'win32') {
      file = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      args = ['-NoProfile', '-NonInteractive', '-Command', windows];
    } else if (process.platform === 'linux') {
      file = '/usr/bin/python3';
      args = ['-I', '-S', '-c', linux];
    } else return null;
    const { stdout } = await exec(file, args, { windowsHide: true, timeout: 10000, maxBuffer: 16384,
      env: { ...process.env, HARNESS_BG_CHECK: JSON.stringify(input) } });
    return /^\d+,\d+$/.test(stdout.trim()) ? stdout.trim() : null;
  } catch { return null; }
}

// The returned capability is kept only in the runtime. Never reconstruct it from saved chat data.
export async function proveShellChild({ parent, shell, at, mock }) {
  const { pid, startedAt, command, id } = shell;
  if (!Number.isSafeInteger(pid) || pid <= 4 || pid > 0x7fffffff || [process.pid, process.ppid, parent?.pid].includes(pid) ||
      !parent?.pid || parent.exitCode !== null || parent.signalCode !== null || !command || command.length > 4096 ||
      !Number.isSafeInteger(at) || !Number.isSafeInteger(startedAt) || at > startedAt) return null;
  // The headless stdout tail is polled every 200ms. Linux btime has second resolution.
  const input = { pid, parent: parent.pid, earliest: at - (process.platform === 'linux' ? 1400 : 400), latest: startedAt, command };
  if (mock && /^mock_[a-f0-9]{32}$/.test(id) && /^demo-test --seconds \d{1,3}$/.test(command)) {
    Object.assign(input, { demo: id, seconds: command.split(' ').at(-1), node: process.execPath, demoFile });
  }
  const identity = await inspect(input);
  if (!identity || parent.exitCode !== null || parent.signalCode !== null) return null;
  const [stamp, born] = identity.split(',');
  return { pid, pidStartedAt: Number(born), stop: async () => await inspect({ ...input, stamp }) === identity };
}
