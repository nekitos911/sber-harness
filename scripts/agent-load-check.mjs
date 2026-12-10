import { fork } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { CODE_ROOT, loadConfig } from '../server/config.js';
import { git } from '../server/git.js';
import { runMcpNames } from '../server/launchers.js';
import { killTree, sameProcess, spawnOptions } from '../server/runner.js';
import { runSmoke } from './agent-smoke-case.mjs';

const self = fileURLToPath(import.meta.url);
const OUTPUT = new Set(['assistant', 'thought', 'tool', 'question', 'permission']);
const NO_MORE_DELIVERY = new Set(['completed', 'unknown_delivery', 'cancelled']);

function percentiles(ms) {
  const values = ms.filter(Number.isFinite).sort((a, b) => a - b);
  const at = (p) => values.length ? Math.round(values[Math.ceil(values.length * p) - 1]) : null;
  return { samples: values.length, p50: at(0.5), p95: at(0.95) };
}

function peakOverlap(rows) {
  const points = rows.flatMap(({ first, last }) => Number.isFinite(first) && last > first ? [[first, 1], [last, -1]] : []);
  points.sort(([a, x], [b, y]) => a - b || x - y);
  let live = 0;
  let peak = rows.some(({ first }) => Number.isFinite(first)) ? 1 : 0;
  for (const [, delta] of points) peak = Math.max(peak, live += delta);
  return peak;
}

function observe(row, at = performance.now()) {
  row.first ??= at;
  row.last = at;
}

async function runCase({ dir, live, transport, count, timeoutMs }, signal) {
  const { startServer } = await import('../server/index.js');
  const current = live ? loadConfig() : null;
  const configured = current?.agents.gigacode;
  if (live && (configured?.launcher !== 'gigacode' || configured.enabled === false ||
    !['headless', 'acp'].includes(configured.transport || 'headless') || !configured.approvalModes?.includes('plan'))) {
    return { mode: 'live', planned: count, error: 'gigacode_plan_unavailable' };
  }

  for (const key of ['CONSOLE_MCP_SETTINGS', 'CONSOLE_MCP_SECRETS', 'HARNESS_MCP_SECRETS']) delete process.env[key];
  const installed = path.join(CODE_ROOT, 'scripts', transport === 'acp' ? 'mock-acp-agent.js' : 'mock-agent.js');
  let agent;
  let approvalMode;
  if (live) {
    transport = configured.transport || 'headless';
    approvalMode = 'plan';
    agent = {
      ...configured, modelsDiscovery: null, modelRefsScan: [], acpClientFs: false,
      mcpExcludeKey: 'mcp.excluded',
      mcpExclude: [...new Set([...(configured.mcpExclude || []), ...runMcpNames({ userSettingsPath: configured.userSettingsPath }),
        ...Object.keys(configured.settings?.mcpServers || {}), ...Object.keys(current.agentMcpServers), ...Object.keys(current.mcpServers)])],
    };
  } else {
    process.env.HARNESS_TEST_NO_REAL_CLI = '1';
    process.env.HARNESS_USER_SETTINGS = path.join(dir, 'no-user-settings.json');
    process.env.MOCK_AGENT_STATE_DIR = path.join(dir, 'mock-state');
    for (const key of Object.keys(process.env)) if (/^GIGACODE_|^MOCK_(?!AGENT_STATE_DIR$)/i.test(key)) delete process.env[key];
    agent = { launcher: 'mock', command: [process.execPath, installed], transport, modelsDiscovery: null };
  }
  const projects = Array.from({ length: count }, (_, i) => path.join(dir, 'project-' + (i + 1)));
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete process.env[key];
  await Promise.all(projects.map(async (cwd) => {
    await fs.mkdir(cwd);
    await git(cwd, ['init', '-q', '--template=', '-b', 'main']);
  }));
  const configFile = path.join(dir, 'check.config.json');
  await fs.writeFile(configFile, '{}');
  const agentId = live ? 'gigacode' : 'mock';
  const harness = await startServer({
    root: CODE_ROOT, configFile, port: 0, dataDir: path.join(dir, 'data'),
    configOverrides: {
      host: '127.0.0.1', defaultAgent: agentId, agents: { [agentId]: agent },
      history: { adopt: false }, recovery: { autoResume: false },
      integrations: { tasks: { enabled: false }, pr: { enabled: false } },
      orchestration: { planCheck: false, workerMayCommit: false },
      // Preserve the installed server's slot and startup policy. Keep all data and integrations local.
      ...(live ? { session: current.session, chat: { waitNudgeMin: 0 } } : { chat: { waitNudgeMin: 0 } }),
      git: { via: 'harness', generateMessages: false },
    },
  });
  const api = async (method, route, body, requestSignal = signal) => {
    const response = await fetch(harness.url + route, {
      method, headers: { 'x-harness-token': harness.token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([requestSignal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) return null;
    return response.json();
  };

  const rows = new Map();
  const owned = new Set();
  const report = { mode: live ? 'live' : 'mock', transport, planned: count };
  const timeout = AbortSignal.timeout(timeoutMs);
  const runSignal = AbortSignal.any([signal, timeout]);
  const socketUrl = new URL(harness.url);
  socketUrl.protocol = 'ws:';
  socketUrl.pathname = '/ws';
  socketUrl.searchParams.set('token', harness.token);
  const socket = new WebSocket(socketUrl);
  let streamLost = false;
  let observing = true;
  socket.on('error', () => { if (observing) streamLost = true; });
  socket.on('close', () => { if (observing) streamLost = true; });
  function state(s) {
    const row = rows.get(s.id);
    if (!row) return;
    if (s.pid && Number.isFinite(s.pidStartedAt) && !owned.has(s.pid)) {
      owned.add(s.pid);
      process.send?.({ owned: { pid: s.pid, startedAt: s.pidStartedAt } });
    }
    if (row.sent === undefined) return;
    if (s.startWait > 0) row.startQueued = true;
    if (s.waitingFor || s.delegationBlocked || s.acpRecovery) row.blocked = true;
    for (const [kind, due] of [['start', s.startRetryAt], ['revive', s.revive?.due]]) {
      if (due) row.retries.add(kind + ':' + due);
    }
    if (s.lastEventKind === 'result' && s.lastEventAt && s.lastEventAt !== row.resultAt) {
      row.resultAt = s.lastEventAt;
      observe(row);
    }
    row.settled = !s.turnClosing && !s.stopping && ['idle', 'done', 'error', 'failed', 'stopped'].includes(s.status)
      && !s.queued && !s.startRetryAt && !s.revive?.due;
  }
  socket.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.t === 'session') state(frame.session);
    if (frame.t !== 'msg') return;
    const row = rows.get(frame.sessionId);
    if (!row || row.sent === undefined) return;
    if (OUTPUT.has(frame.msg.kind)) observe(row);
    if (frame.msg.clientMessageId === row.messageId && frame.msg.deliveryState) {
      row.accepted = true;
      row.delivery = frame.msg.deliveryState;
    }
  });
  let cleanup = 'stopped';
  let deadlineExceeded = 0;
  try {
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
      runSignal.addEventListener('abort', () => reject(new Error('deadline')), { once: true });
    });
    // Sessions are created empty before the clock: the batch starts only when messages are submitted.
    for (const [i, cwd] of projects.entries()) {
      if (!await api('POST', '/api/workspaces', { path: cwd, name: 'Project ' + (i + 1) }, runSignal)) continue;
      const session = await api('POST', '/api/sessions', { kind: 'chat', agent: agentId, cwd,
        title: 'Acceptance ' + (i + 1), ...(approvalMode ? { approvalMode } : {}) }, runSignal);
      if (session?.id) rows.set(session.id, { messageId: 'acceptance-message-' + (i + 1), retries: new Set() });
    }

    const prompt = live ? 'Ответь одним словом: готово. Не вызывай инструменты и не меняй файлы.' : '#slow';
    await Promise.allSettled([...rows].map(async ([id, row]) => {
      row.sent = performance.now();
      const result = await api('POST', '/api/sessions/' + id + '/messages', {
        text: prompt, clientMessageId: row.messageId, deliveryMode: 'queue', force: false,
      }, runSignal);
      row.accepted ||= !!result?.receipt;
      row.delivery ??= result?.receipt?.state;
    }));
    while (!runSignal.aborted && [...rows.values()].some((row) => row.accepted && !(row.settled && NO_MORE_DELIVERY.has(row.delivery)))) {
      const currentState = await api('GET', '/api/state', undefined, runSignal);
      for (const s of currentState?.sessions ?? []) state(s);
      // A missed WebSocket transition should not turn a settled receipt into a false timeout.
      await Promise.all([...rows].filter(([, row]) => row.sent !== undefined && row.settled && !NO_MORE_DELIVERY.has(row.delivery)).map(async ([id, row]) => {
        const receipt = await api('GET', '/api/sessions/' + id + '/delivery/' + row.messageId, undefined, runSignal);
        if (!receipt?.receipt) return;
        row.accepted = true;
        row.delivery = receipt.receipt.state;
      }));
      if ([...rows.values()].every((row) => !row.accepted || (row.settled && NO_MORE_DELIVERY.has(row.delivery)))) break;
      await delay(150, undefined, { signal: runSignal });
    }
  } catch {
    report.error = timeout.aborted ? 'deadline' : signal.aborted ? 'cancelled' : 'transport';
  } finally {
    observing = false;
    if (timeout.aborted) {
      deadlineExceeded = [...rows.values()].filter((row) => row.accepted && !(row.settled && NO_MORE_DELIVERY.has(row.delivery))).length;
    }
    const cleanupSignal = AbortSignal.timeout(8000);
    try {
      const snapshot = await api('GET', '/api/state', undefined, cleanupSignal);
      for (const s of snapshot?.sessions ?? []) state(s);
      await Promise.all([...rows].filter(([, row]) => row.sent !== undefined && !row.settled).map(([id]) =>
        api('POST', '/api/sessions/' + id + '/stop', undefined, cleanupSignal)));
      let live;
      do {
        const status = await api('GET', '/api/state', undefined, cleanupSignal);
        if (!status) throw new Error('cleanup');
        live = status.sessions.some((s) => rows.has(s.id) && (s.status === 'running' || s.stopping || s.turnClosing));
        if (live) await delay(100, undefined, { signal: cleanupSignal });
      } while (live);
    } catch { cleanup = 'unconfirmed'; }
    socket.terminate();
    await harness.close();
  }
  const samples = [...rows.values()];
  const accepted = samples.filter((row) => row.accepted);
  return {
    ...report, accepted: accepted.length, completed: accepted.filter((row) => row.delivery === 'completed').length,
    firstEventMs: percentiles(accepted.map((row) => row.first - row.sent)),
    lastEventMs: percentiles(accepted.map((row) => row.last - row.sent)),
    peakEventOverlap: peakOverlap(accepted),
    retriesScheduled: accepted.reduce((sum, row) => sum + row.retries.size, 0),
    queuedForStart: accepted.filter((row) => row.startQueued).length,
    blocked: accepted.filter((row) => row.blocked).length,
    unknownDelivery: accepted.filter((row) => row.delivery === 'unknown_delivery').length,
    deadlineExceeded,
    streamLost, cleanup,
  };
}

async function supervise(spec, signal) {
  const child = fork(self, [], spawnOptions({ stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }, { group: true }));
  const owned = new Map();
  let result;
  child.on('message', (msg) => {
    if (msg.owned) owned.set(msg.owned.pid, msg.owned.startedAt);
    else if (msg.result) result = msg.result;
  });
  const exited = new Promise((resolve) => {
    child.once('close', (code) => resolve(code === 0));
    child.once('error', () => resolve(false));
  });
  child.send(spec);
  const cancel = () => { if (child.connected) child.send({ cancel: true }, () => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const start = setTimeout(cancel, spec.timeoutMs + 8000);
  let hard;
  let graceful;
  try {
    graceful = await Promise.race([exited, new Promise((resolve) => {
      hard = setTimeout(() => resolve(false), spec.timeoutMs + 18000);
    })]);
  } finally {
    clearTimeout(start);
    clearTimeout(hard);
    signal.removeEventListener('abort', cancel);
  }
  const stillRunning = child.exitCode === null && child.signalCode === null;
  if (stillRunning) killTree(child.pid);
  // A detached headless run can outlive the isolated server. Reap only recorded process identities.
  const lingering = await Promise.all([...owned].map(async ([pid, started]) => {
    if (!(await sameProcess(pid, started))) return false;
    killTree(pid);
    return true;
  }));
  if (stillRunning) {
    await Promise.race([exited, delay(5500)]);
    return { mode: spec.live ? 'live' : 'mock', transport: spec.transport, planned: spec.count, error: 'watchdog', cleanup: 'forced' };
  }
  if (graceful && result) return lingering.some(Boolean) ? { ...result, cleanup: 'forced' } : result;
  return { mode: spec.live ? 'live' : 'mock', transport: spec.transport, planned: spec.count, error: 'isolated_worker', cleanup: 'unconfirmed' };
}

async function main() {
  if (process.send) {
    const cancelled = new AbortController();
    process.on('disconnect', () => cancelled.abort());
    process.on('message', async (msg) => {
      if (msg.cancel) { cancelled.abort(); return; }
      try {
        const result = await (msg.smoke ? runSmoke(msg, cancelled.signal) : runCase(msg, cancelled.signal));
        if (process.connected) process.send({ result });
      } catch {
        if (process.connected) process.send({ result: { mode: msg.live ? 'live' : 'mock', planned: msg.count, error: 'setup', cleanup: 'unconfirmed' } });
      } finally { if (process.connected) process.disconnect(); }
    });
  } else {
    const args = process.argv.slice(2);
    const smoke = args.length === 1 && args[0] === '--smoke' || args.length === 2 && args[0] === '--smoke-live';
    if (!smoke && args.length && (args.length !== 1 || args[0] !== '--live')) {
      console.error('Usage: node scripts/agent-load-check.mjs [--live | --smoke | --smoke-live <authorized-temp-profile>]');
      process.exitCode = 2;
    } else {
      const live = args[0] === '--live' || args[0] === '--smoke-live';
      const cases = smoke ? [{ smoke, live, profile: args[1], count: 4, transport: 'acp', timeoutMs: live ? 150000 : 35000 }] :
        live ? [{ live, count: 5, timeoutMs: 120000 }] :
        ['headless', 'acp'].flatMap((transport) => [1, 5, 10].map((count) => ({ live, transport, count, timeoutMs: 35000 })));
      const temp = await fs.realpath(os.tmpdir());
      const prefix = 'harness-agent-load-';
      const scratch = await fs.mkdtemp(path.join(temp, prefix));
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once('SIGINT', cancel);
      process.once('SIGTERM', cancel);
      const results = [];
      let retained = false;
      try {
        for (const [index, spec] of cases.entries()) {
          if (controller.signal.aborted) break;
          const dir = path.join(scratch, String(index));
          await fs.mkdir(dir);
          results.push(await supervise({ ...spec, dir }, controller.signal));
        }
      } finally {
        process.off('SIGINT', cancel);
        process.off('SIGTERM', cancel);
        // Only remove this invocation's private directory, after validating the resolved target.
        try {
          const actual = await fs.realpath(scratch);
          if (path.dirname(actual) === temp && path.basename(actual).startsWith(prefix)) {
            await fs.rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          } else retained = true;
        } catch { retained = true; }
      }
      console.log(JSON.stringify({ cases: results, tempRetained: retained }, null, 2));
      if (retained || results.length !== cases.length || results.some((row) => row.error || row.cleanup !== 'stopped' || row.completed !== row.planned)) {
        process.exitCode = 1;
      }
    }
  }
}

main().catch(() => {
  console.error('Agent load check could not complete its isolated run.');
  process.exitCode = 1;
});
