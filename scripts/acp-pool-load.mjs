// Windows measurement: node scripts/acp-pool-load.mjs. Only the isolated harness and its own ACP children are sampled.
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { CODE_ROOT } from '../server/config.js';
import { startTestServer, waitFor } from '../test/helpers.js';

if (process.platform !== 'win32') throw new Error('Для измерения рабочего набора и CPU нужен Windows Get-Process.');
for (const key of ['CONSOLE_MCP_SETTINGS', 'CONSOLE_MCP_SECRETS', 'HARNESS_MCP_SECRETS']) delete process.env[key];

async function sample(pids) {
  assert.ok(pids.every(id => Number.isSafeInteger(id) && id > 0));
  const command = 'Get-Process -Id ' + pids.join(',') +
    ' -ErrorAction Stop | Select-Object Id,WorkingSet64,@{n="ms";e={$_.TotalProcessorTime.TotalMilliseconds}} | ConvertTo-Json -Compress';
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true });
  const rows = JSON.parse(stdout);
  assert.deepEqual(rows.map(p => p.Id).sort(), pids.toSorted());
  return { at: performance.now(), cpuMs: rows.reduce((v,p) => v + p.ms, 0), rssMiB: rows.reduce((v,p) => v + p.WorkingSet64, 0) / 2**20 };
}
async function measure(children) {
  const pids = [process.pid, ...children];
  const before = await sample(pids);
  await sleep(5000);
  const after = await sample(pids);
  const wallMs = Math.round(after.at - before.at);
  const cpuMs = after.cpuMs - before.cpuMs;
  return { connections: children.length, rssMiB: Math.round(after.rssMiB), wallMs, cpuMs, oneCorePercent: +(100 * cpuMs / wallMs).toFixed(2) };
}

for (const count of [10, 20, 50]) {
  const h = await startTestServer({ defaultAgent: 'pooled', agents: {
    pooled: { launcher: 'mock', transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts/mock-acp-agent.js')],
      modelsDiscovery: null, maxStarting: 2, spawnGapMs: 0, acpMaxLoaded: 50, acpMaxWarm: 50, acpIdleMin: 30 },
  } });
  try {
    const sessions = async () => (await h.api('GET', '/api/state')).body.sessions;
    for (let i = 0; i < count; i++) {
      const result = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'pooled', cwd: h.dataDir, prompt: 'Measure idle connection ' + i });
      assert.equal(result.status, 200);
    }
    const pids = await waitFor(async () => {
      const all = await sessions();
      return all.length === count && all.every(s => s.acpConnection?.pid && s.status === 'idle' && !s.turnClosing && s.turnCount > 0) && all.map(s => s.acpConnection.pid);
    }, { timeout: 90000, interval: 200, what: count + ' settled OS processes' });
    const before = await measure(pids);
    assert.equal((await h.api('PUT', '/api/settings', { agents: { pooled: { acpMaxLoaded: 8, acpMaxWarm: 2 } } })).status, 200);
    const kept = await waitFor(async () => {
      const all = await sessions();
      const warm = all.flatMap(s => s.acpConnection.pid ? [s.acpConnection.pid] : []);
      return warm.length === 2 && all.every(s => s.acpConnection.state !== 'retiring') && warm;
    });
    for (const pid of pids.filter(id => !kept.includes(id))) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    console.log(JSON.stringify({ chats: count, before, after: await measure(kept) }));
  } finally { await h.close(); }
}
