import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createHistory } from '../server/history.js';
import { makeRepo, rmrf, startTestServer, tmpDir } from '../test/helpers.js';

for (const name of ['CONSOLE_MCP_SETTINGS', 'CONSOLE_MCP_SECRETS', 'HARNESS_MCP_SECRETS']) delete process.env[name];

export function p95(samples) {
  return Math.round(samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * .95) - 1] * 10) / 10;
}
export async function measure(n, run) {
  const lag = monitorEventLoopDelay({ resolution: 5 });
  const latency = [], rss = [process.memoryUsage.rss()];
  const cpu = process.cpuUsage(), begin = performance.now();
  lag.enable();
  const timer = setInterval(() => rss.push(process.memoryUsage.rss()), 20);
  try {
    for (let i = 0; i < n; i++) {
      const t = performance.now();
      await run(i);
      latency.push(performance.now() - t);
    }
    const used = process.cpuUsage(cpu);
    return { n, p95Ms: p95(latency), elapsedMs: Math.round(performance.now() - begin),
      cpuMs: Math.round((used.user + used.system) / 1000), peakRssMiB: Math.round(Math.max(...rss) / 1048576),
      lagP95Ms: Math.round(lag.percentile(95) / 1e5) / 10 };
  } finally { lag.disable(); clearInterval(timer); }
}
export const isolated = { user: { setupDone: true }, agents: { gigacode: { enabled: false, modelRefsScan: [], history: { dirs: [] } }, mock: { history: { dirs: [] } } } };
export function historyFixture(root, repos) {
  for (const [j, cwd] of repos.entries()) {
    const hash = createHash('sha256').update(cwd).digest('hex');
    const dir = path.join(root, 'history', hash, 'chats');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 250; i++) {
      const id = 'record-' + j + '-' + i;
      const messages = Array.from({ length: j === 0 && i === 0 ? 10000 : 2 }, (_, k) => ({
        id: id + '-' + k, timestamp: new Date(1700000000000 + k).toISOString(),
        type: k % 2 ? 'assistant' : 'user', content: 'Synthetic message ' + k,
      }));
      fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ sessionId: id, cwd, messages }));
    }
  }
  return { dirs: [path.join(root, 'history', '*', 'chats')] };
}
async function run() {
  const root = tmpDir('harness-perf-');
  let app;
  try {
    const repos = Array.from({ length: 20 }, (_, i) => makeRepo(path.join(root, 'projects', 'p' + i)));
    const history = historyFixture(root, repos);
    const config = { agents: { mock: { history } } };
    let reader;
    console.log(JSON.stringify({ node: process.version, os: os.release(), cpu: os.cpus()[0].model, logical: os.cpus().length }));
    const list = async () => assert.equal((await reader.list([repos[0]], () => null)).length, 250);
    console.log('listCold', await measure(10, async () => { reader = createHistory(config); await list(); }));
    console.log('listWarm', await measure(30, list));
    console.log('getWarm', await measure(30, async (i) => {
      const id = 'record-' + (i % 20) + '-0';
      assert.equal((await reader.get('mock', id)).id, id);
    }));
    app = await startTestServer({ ...isolated, workspaces: { root: path.dirname(repos[0]), repos } });
    const trace = path.join(root, 'trace');
    process.env.GIT_TRACE2_EVENT = trace;
    const timings = await measure(20, async i => {
      const cwd = repos[i];
      const replies = await Promise.all(Array.from({ length: 8 }, () => app.api('GET', '/api/git/status?cwd=' + encodeURIComponent(cwd))));
      for (const r of replies) { assert.equal(r.status, 200); assert.equal(r.body.branch, 'develop'); }
      fs.writeFileSync(path.join(cwd, 'changed'), 'changed\n');
      const fresh = await app.api('GET', '/api/git/status?cwd=' + encodeURIComponent(cwd));
      assert.ok(fresh.body.files.some(f => f.path === 'changed' && f.added === 1));
    });
    const starts = fs.readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse).filter(e => e.event === 'start');
    console.log('gitBurstAndFresh', { ...timings, children: starts.length });
  } finally { delete process.env.GIT_TRACE2_EVENT; if (app) await app.close(); rmrf(root); }
}
// Interleave revisions on identical files so the project hash order and the OS cache match.
async function compareHistory(revision) {
  const root = tmpDir('harness-history-pair-');
  const source = execFileSync('git', ['show', revision + ':server/history.js'], { encoding: 'utf8', windowsHide: true });
  const historyUrl = new URL('../server/history.js', import.meta.url);
  const absolute = source.replace(/from (['"])(\.\/[^'"]+)\1/g, (_, quote, spec) => 'from ' + JSON.stringify(new URL(spec, historyUrl).href));
  const baseline = await import('data:text/javascript;base64,' + Buffer.from(absolute).toString('base64'));
  try {
    const repos = Array.from({ length: 20 }, (_, i) => {
      const cwd = path.join(root, 'p' + i);
      fs.mkdirSync(cwd);
      return cwd;
    });
    const config = { agents: { mock: { history: historyFixture(root, repos) } } };
    const factories = [baseline.createHistory, createHistory];
    const readers = factories.map(create => create(config));
    for (const phase of ['coldList', 'warmList', 'warmGet', 'warmProjectGet']) {
      const times = [[], []];
      const stats = [0, 0], exists = [0, 0];
      for (let i = 0; i < (phase === 'coldList' ? 10 : 40); i++) {
        for (const version of i % 2 ? [1, 0] : [0, 1]) {
          const reader = phase === 'coldList' ? factories[version](config) : readers[version];
          if (phase === 'warmList' && i === 0) await reader.list([repos[0]], () => null);
          const stat = fs.promises.stat, existsSync = fs.existsSync;
          fs.existsSync = (...args) => { exists[version]++; return existsSync(...args); };
          fs.promises.stat = (...args) => { stats[version]++; return stat(...args); };
          try {
            const start = performance.now();
            if (phase === 'warmGet' || phase === 'warmProjectGet') {
              const id = 'record-' + i % 20 + '-0';
              const cwd = phase === 'warmProjectGet' ? repos[i % 20] : undefined;
              assert.equal((await reader.get('mock', id, cwd)).id, id);
            } else {
              assert.equal((await reader.list([repos[i % 20]], () => null)).length, 250);
            }
            times[version].push(performance.now() - start);
          } finally { fs.promises.stat = stat; fs.existsSync = existsSync; }
        }
      }
      console.log(phase, { samplesPerVersion: times[0].length, p95Ms: times.map(p95), statCalls: stats, existsSyncCalls: exists });
    }
  } finally { rmrf(root); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--compare-history') await compareHistory(process.argv[3]);
  else await run();
}
