import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { memoryBudgetBytes } from './execution-admission.js';
import { accessError } from './access-errors.js';
import { windowsShellHelper } from './explorer-focus.js';

const exec = promisify(execFile);
const interval = 4000;
const valid = n => Number.isFinite(n) && n >= 0;
const unavailable = () => ({ bytes: null, cpu: null });
const zero = () => ({ bytes: 0, cpu: 0 });
const add = (a, b) => a === null || b === null ? null : a + b;
const key = p => p.pid + ':' + p.startedAt;

function accumulate(total, usage) {
  total.bytes = add(total.bytes, usage.bytes);
  total.cpu = add(total.cpu, usage.cpu);
}

function sameRoot(a, b) {
  return a && a.handle === b.handle && a.startedAt === b.startedAt && a.sid === b.sid && a.kind === b.kind;
}

// Conflicting claims on a PID block the whole subtree, including attribution to the runtime.
function rootsByPid(processes) {
  const roots = new Map();
  for (const p of processes) {
    if (!Number.isInteger(p.pid) || p.pid <= 0) continue;
    if (!roots.has(p.pid)) roots.set(p.pid, p);
    else if (!sameRoot(roots.get(p.pid), p)) roots.set(p.pid, null);
  }
  return roots;
}

// Fallback for Windows systems without a usable local compiler.
const windowsScript = `$ErrorActionPreference='Stop'
try {
  $rows = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,UserModeTime,KernelModeTime,WorkingSetSize
} catch {
  if ($_.Exception.HResult -eq -2147024156) { exit 740 }
  if ($_.CategoryInfo.Category -eq 'PermissionDenied' -or $_.Exception.StatusCode -eq 'AccessDenied' -or
      $_.Exception -is [UnauthorizedAccessException] -or
      $_.Exception.HResult -in -2147024891,-2147217405) { exit 5 }
  exit 1
}
foreach ($p in $rows) {
  if ($p.ProcessId -eq $PID -or !$p.CreationDate) { continue }
  $ms = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()
  $ticks = if ($null -ne $p.UserModeTime -and $null -ne $p.KernelModeTime) { [uint64]$p.UserModeTime + [uint64]$p.KernelModeTime }
  [Console]::WriteLine("$($p.ProcessId),$($p.ParentProcessId),$ms,$ticks,$($p.WorkingSetSize)")
}`;

// Darwin ps reports CPU as total minutes:seconds.hundredths and RSS in KiB.
// Force UTC and the C locale so the start stamp survives DST and locale changes.
export function parseDarwinTable(stdout, collectorPid) {
  const rows = [];
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(\d+):(\d{2})\.(\d{2})\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, pid, parent, state, rss, minutes, seconds, hundredths, stamp] = match;
    const startedAt = Date.parse(stamp + ' UTC');
    if (!+pid || +pid === collectorPid || state.startsWith('Z') || !valid(startedAt)) continue;
    rows.push({ pid: +pid, parent: +parent, startedAt, bytes: +rss * 1024,
      cpuMs: +minutes * 60000 + +seconds * 1000 + +hundredths * 10 });
  }
  return rows;
}

// Only these two collectors reserve exit status 5 / 740 for system access errors.
async function windowsCounters(file, args) {
  try { return await exec(file, args, { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 ** 2 }); }
  catch (error) {
    if (error.code === 5 || error.code === 740) error.win32Code = error.code;
    throw error;
  }
}

let linuxUnits;
export async function processTable(onDenied) {
  if (process.platform === 'darwin') {
    const scan = exec('/bin/ps', ['-axo', 'pid=,ppid=,state=,rss=,time=,lstart='],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }, timeout: 5000, maxBuffer: 8 * 1024 ** 2 });
    return parseDarwinTable((await scan).stdout, scan.child.pid);
  }
  if (process.platform === 'win32') {
    const exe = await windowsShellHelper();
    const legacy = () => windowsCounters('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsScript]);
    const { stdout } = await (exe ? windowsCounters(exe, ['resources']).catch(err => {
      if (err.killed || accessError(err)) throw err;
      return legacy();
    }) : legacy());
    return stdout.trim().split(/\r?\n/).flatMap(line => {
      const [pid, parent, birth, ticks, bytes] = line.split(',');
      if (!Number(pid) || !Number(birth)) return [];
      return [{ pid: Number(pid), parent: Number(parent), startedAt: Number(birth), cpuMs: ticks ? Number(ticks) / 10000 : null, bytes: bytes ? Number(bytes) : null }];
    });
  }
  if (process.platform !== 'linux') throw new Error('Unsupported process table');
  if (!linuxUnits) {
    const [clock, page] = await Promise.all(['CLK_TCK', 'PAGESIZE'].map(k => exec('getconf', [k], { timeout: 2000 })));
    const boot = Number((await fs.readFile('/proc/stat', 'utf8')).match(/^btime (\d+)/m)?.[1]);
    if (!(boot > 0 && +clock.stdout > 0 && +page.stdout > 0)) throw new Error('Missing process accounting units');
    linuxUnits = { boot: boot * 1000, tick: 1000 / +clock.stdout, page: +page.stdout };
  }
  const ids = (await fs.readdir('/proc')).filter(id => /^\d+$/.test(id));
  const rows = [];
  for (let i = 0; i < ids.length; i += 32) {
    await Promise.all(ids.slice(i, i + 32).map(async id => {
      let stat;
      try { stat = await fs.readFile('/proc/' + id + '/stat', 'utf8'); }
      catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ESRCH') return;
        if (accessError(e)) { onDenied?.(+id, e); return; }
        throw e;
      }
      const cols = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (cols[0] === 'Z') return;
      rows.push({ pid: +id, parent: +cols[1], startedAt: linuxUnits.boot + Number(cols[19]) * linuxUnits.tick,
        cpuMs: (+cols[11] + +cols[12]) * linuxUnits.tick, bytes: Number(cols[21]) * linuxUnits.page });
    }));
  }
  return rows;
}

// The root with the shortest ancestry owns the row. A child born before its apparent parent is a reused PPID.
export function attributeProcesses(rows, roots, runtimePid) {
  const byPid = new Map(rows.map(p => [p.pid, p]));
  const owners = new Map([[runtimePid, 'runtime']]);
  for (const root of roots) {
    const row = byPid.get(root.pid);
    if (!row || root.pid === runtimePid) continue;
    // A reattached headless turn records a spawn stamp immediately AFTER spawn. A later birth cannot be its process.
    const reattached = Number.isFinite(root.startedAt) && row.startedAt <= root.startedAt && root.startedAt - row.startedAt <= 2000;
    owners.set(root.pid, root.handle || reattached ? root : null);
  }
  const assigned = [];
  for (const row of rows) {
    if (owners.has(row.pid)) {
      const owner = owners.get(row.pid);
      if (owner) assigned.push({ row, owner });
      continue;
    }
    let p = row;
    const visited = new Set();
    while (p && !owners.has(p.pid)) {
      if (visited.has(p.pid)) { p = null; break; }
      visited.add(p.pid);
      const parent = byPid.get(p.parent);
      p = parent && parent.startedAt <= p.startedAt ? parent : null;
    }
    const owner = p ? owners.get(p.pid) : null;
    for (const id of visited) owners.set(id, owner);
    if (owner) assigned.push({ row, owner });
  }
  return assigned;
}

export function createResourceMonitor(state, { table = processTable, now = () => performance.now(), cpuCount = () => os.cpus().length,
  runtimePid = process.pid, budgetMiB = () => 0, timeoutMs = 10000 } = {}) {
  let cached, previous, sampledRoots;
  let collected = -Infinity;
  async function collect() {
    const before = state();
    let rows, timer, denied;
    const onDenied = (pid, error) => {
      if (pid === runtimePid || before.processes.some(p => p.pid === pid)) denied = accessError(error);
    };
    try {
      rows = await Promise.race([table(onDenied), new Promise(resolve => {
        timer = setTimeout(() => resolve([]), timeoutMs);
        timer.unref();
      })]);
    } catch (error) { rows = []; denied = accessError(error); }
    finally { clearTimeout(timer); }
    if (!Array.isArray(rows)) rows = [];
    const { processes, ...capacity } = state();
    sampledRoots = processes.map(p => p.pid);
    const start = rootsByPid(before.processes);
    const end = rootsByPid(processes);
    const roots = [];
    for (const pid of new Set([...start.keys(), ...end.keys()])) {
      const current = end.get(pid);
      // A changed or closed root must not turn its descendants into runtime overhead.
      roots.push(current && sameRoot(start.get(pid), current) ? current : { pid });
    }
    const assigned = attributeProcesses(rows, roots, runtimePid);
    const metric = read => {
      try { return read(); }
      catch (error) { denied ??= accessError(error); return null; }
    };
    const at = now(), cores = metric(cpuCount);
    if (previous && at - previous.at > interval * 3) previous = undefined;
    const measured = new Map();
    const byOwner = new Map();
    for (const { row, owner } of assigned) {
      const uid = key(row);
      const last = previous?.times.get(uid) ?? (previous && row.startedAt >= previous.wall ? 0 : null);
      const cpu = valid(last) && valid(row.cpuMs) && row.cpuMs >= last && cores > 0 && at > previous.at
        ? Math.min(100, 100 * (row.cpuMs - last) / (at - previous.at) / cores) : null;
      const bytes = valid(row.bytes) ? row.bytes : null;
      measured.set(uid, row.cpuMs);
      if (!byOwner.has(owner)) byOwner.set(owner, zero());
      accumulate(byOwner.get(owner), { bytes, cpu });
    }
    const harness = byOwner.get('runtime') ?? unavailable();
    const agents = rows.length ? zero() : unavailable(), terminals = rows.length ? zero() : unavailable(), groups = new Map();
    for (const p of new Set(processes)) {
      // Duplicate references to the same confirmed root count only once.
      if (end.get(p.pid) && end.get(p.pid) !== p) continue;
      const usage = byOwner.get(p) ?? unavailable();
      const kind = p.kind ?? 'chat';
      accumulate(kind === 'terminal' ? terminals : agents, usage);
      const location = p.worktree && path.normalize(p.worktree);
      const id = JSON.stringify([p.project, process.platform === 'win32' ? location?.toLowerCase() : location]);
      if (!groups.has(id)) groups.set(id, { project: p.project, worktree: p.worktree, ...zero(), sessions: new Map() });
      const group = groups.get(id);
      accumulate(group, usage);
      if (!p.sid) continue;
      if (!group.sessions.has(p.sid)) group.sessions.set(p.sid, { id: p.sid, kind, ...zero(),
        ...(kind === 'terminal' && p.stopToken && { stopToken: p.stopToken }) });
      accumulate(group.sessions.get(p.sid), usage);
    }
    previous = { at, wall: Date.now(), times: measured };
    const memoryUsedBytes = add(harness.bytes, add(agents.bytes, terminals.bytes));
    return { totalBytes: metric(os.totalmem), freeBytes: metric(os.freemem), harness, agents, terminals, memoryUsedBytes,
      ...(denied && { accessError: denied }),
      groups: [...groups.values()].map(group => ({ ...group, sessions: [...group.sessions.values()] })),
      ...capacity, accounted: assigned.map(({ row: { pid, startedAt } }) => ({ pid, startedAt })) };
  }
  let pending, invalidated = false, admissionOnly = false, configured;
  function current() {
    if (!cached || now() - collected >= interval) return null;
    const value = budgetMiB();
    if (configured !== value || cached.memoryBudgetBytes == null) {
      configured = value;
      const limit = memoryBudgetBytes(value);
      cached = { ...cached, memoryBudgetBytes: limit,
        memoryBudgetExceeded: cached.memoryUsedBytes != null && cached.memoryUsedBytes >= limit };
    }
    return cached;
  }
  function read(forAdmission = false) {
    if (pending) {
      if (!forAdmission) admissionOnly = false;
      return invalidated ? pending.then(() => read(forAdmission)) : pending;
    }
    const fresh = current();
    if (fresh && !forAdmission && admissionOnly) {
      // The first window must include processes launched after the pre-start sample.
      admissionOnly = false;
      const { processes } = state();
      if (processes.length === sampledRoots.length && processes.every((p, i) => p.pid === sampledRoots[i])) return Promise.resolve(fresh);
      previous = undefined;
    } else if (fresh) return Promise.resolve(fresh);
    admissionOnly = forAdmission;
    invalidated = false;
    pending = collect().then(result => {
      collected = now();
      cached = result;
      const sample = current();
      if (invalidated) { cached = null; previous = undefined; }
      return sample;
    }).finally(() => { pending = undefined; });
    return pending;
  }
  read.current = current;
  read.invalidate = () => { cached = null; previous = undefined; invalidated = true; };
  return read;
}
