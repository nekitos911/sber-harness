import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const interval = 4000;
const valid = n => Number.isFinite(n) && n >= 0;
const unavailable = () => ({ bytes: null, cpu: null });
const zero = () => ({ bytes: 0, cpu: 0 });
const add = (a, b) => a === null || b === null ? null : a + b;
const key = p => p.pid + ':' + p.startedAt;

// Only numeric columns leave the OS collector. Its own PowerShell process is not harness workload.
const windowsScript = `$ErrorActionPreference='Stop'
$rows = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,UserModeTime,KernelModeTime,WorkingSetSize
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

let linuxUnits;
export async function processTable() {
  if (process.platform === 'darwin') {
    const scan = exec('/bin/ps', ['-axo', 'pid=,ppid=,state=,rss=,time=,lstart='],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' }, timeout: 5000, maxBuffer: 8 * 1024 ** 2 });
    return parseDarwinTable((await scan).stdout, scan.child.pid);
  }
  if (process.platform === 'win32') {
    const { stdout } = await exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsScript],
      { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 ** 2 });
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
      catch (e) { if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(e.code)) return; throw e; }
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

export function createResourceMonitor(state, { table = processTable, now = () => performance.now(), cpuCount = () => os.cpus().length, runtimePid = process.pid } = {}) {
  let cached, previous;
  let collected = -Infinity;
  async function collect() {
    const before = state();
    let rows;
    try { rows = await table(); } catch { rows = []; }
    const { processes, ...capacity } = state();
    const start = new Map(before.processes.map(p => [p.pid, p]));
    const roots = processes.map(p => {
      const prior = start.get(p.pid);
      // A child handle must still belong to the same live process after the OS snapshot.
      return prior && prior.handle === p.handle && prior.startedAt === p.startedAt ? p : { ...p, handle: null, startedAt: null };
    });
    const present = new Set(roots.map(p => p.pid));
    // A turn that closed during the scan must not be reclassified as runtime overhead.
    for (const p of before.processes) if (!present.has(p.pid)) roots.push({ ...p, handle: null, startedAt: null });
    const assigned = attributeProcesses(rows, roots, runtimePid);
    const at = now(), cores = cpuCount();
    if (previous && at - previous.at > interval * 3) previous = undefined;
    const measured = new Map();
    const groups = new Map();
    const runtimeKnown = assigned.some(p => p.owner === 'runtime');
    const harness = runtimeKnown ? zero() : unavailable();
    const agents = zero();
    const knownRoots = new Set();
    function group(root) {
      const location = root.worktree && path.normalize(root.worktree);
      const id = JSON.stringify([root.project, process.platform === 'win32' ? location?.toLowerCase() : location]);
      if (!groups.has(id)) groups.set(id, { project: root.project, worktree: root.worktree, ...zero() });
      return groups.get(id);
    }
    for (const { row, owner } of assigned) {
      const uid = key(row);
      const last = previous?.times.get(uid) ?? (previous && row.startedAt >= previous.wall ? 0 : null);
      const cpu = valid(last) && valid(row.cpuMs) && row.cpuMs >= last && cores > 0 && at > previous.at
        ? Math.min(100, 100 * (row.cpuMs - last) / (at - previous.at) / cores) : null;
      const bytes = valid(row.bytes) ? row.bytes : null;
      measured.set(uid, row.cpuMs);
      for (const total of owner === 'runtime' ? [harness] : [agents, group(owner)]) {
        total.bytes = add(total.bytes, bytes);
        total.cpu = add(total.cpu, cpu);
      }
      if (owner !== 'runtime') knownRoots.add(owner.pid);
    }
    for (const p of processes) if (!knownRoots.has(p.pid)) {
      Object.assign(group(p), unavailable());
      Object.assign(agents, unavailable());
    }
    previous = { at, wall: Date.now(), times: measured };
    return { totalBytes: os.totalmem(), freeBytes: os.freemem(), harness, agents, groups: [...groups.values()],
      ...capacity, accounted: assigned.map(({ row: { pid, startedAt } }) => ({ pid, startedAt })) };
  }
  let pending;
  return () => {
    if (pending) return pending;
    if (cached && now() - collected < interval) return Promise.resolve(cached);
    pending = collect().then(result => { collected = now(); cached = result; return result; }).finally(() => { pending = undefined; });
    return pending;
  };
}
