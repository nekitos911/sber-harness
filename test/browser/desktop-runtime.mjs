// Run explicitly with node test/browser/desktop-runtime.mjs after a verification build.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { CODE_ROOT } from '../../server/config.js';
import { electronBinary, prepareDesktopRuntime, sandboxSwitches } from '../../scripts/desktop.js';
import { makeRepo, rmrf, tmpDir, waitFor } from '../helpers.js';

const dir = tmpDir('desktop-lifecycle-');
const dataDir = path.join(dir, 'data');
const repo = makeRepo(path.join(dir, 'work'));
const config = JSON.parse(fs.readFileSync(path.join(CODE_ROOT, 'harness.config.json')));
const mock = { launcher: 'mock', approvalMode: 'auto', modelsDiscovery: null };
Object.assign(config, { dataDir, port: 0, defaultAgent: 'mock', history: { adopt: false }, mcpServersFrom: null, worktreeRoot: null,
  agents: { mock, acptest: { ...mock, transport: 'acp', command: [process.execPath, path.join(CODE_ROOT, 'scripts/mock-acp-agent.js')] } } });
const configFile = path.join(dir, 'harness.config.json');
fs.writeFileSync(configFile, JSON.stringify(config));
const env = { ...process.env, HARNESS_CONFIG: configFile, HARNESS_ELECTRON_PROFILE: path.join(dir, 'profile'),
  MOCK_AGENT_STATE_DIR: dir, npm_node_execpath: process.execPath, HARNESS_TEST_NO_REAL_CLI: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const record = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json')));
let identity;
async function api(route, body, sessionId) {
  const { url } = record();
  const response = await fetch(url + '/api/' + route, { headers: { 'x-harness-token': fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim(),
    'content-type': 'application/json', ...(sessionId && { 'x-harness-session': sessionId }) },
    method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const result = await response.text();
  assert.ok(response.ok, route + ' ' + response.status + ' ' + result);
  return JSON.parse(result);
}
const shell = async (phase) => {
  await prepareDesktopRuntime(CODE_ROOT, [], env);
  const exe = electronBinary();
  const entry = fileURLToPath(new URL('./desktop-window-test.cjs', import.meta.url));
  const child = spawn(exe, [entry, ...sandboxSwitches(exe)], { cwd: CODE_ROOT, env: { ...env, DESKTOP_TEST_PHASE: phase }, windowsHide: true, stdio: 'inherit' });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error('Electron exited ' + code)));
  });
};
try {
  const first = shell('first');
  first.catch(() => {});
  await waitFor(() => fs.existsSync(path.join(dir, 'ready')), { timeout: 60000, what: 'two loaded Electron windows' });
  identity = await api('runtime/status');
  assert.equal((await fetch(identity.url + '/api/state')).status, 401);
  const workspaceId = (await api('workspaces', { path: repo })).id;
  const chat = body => api('sessions', { kind: 'chat', agent: 'mock', cwd: repo, ...body });
  const owner = await chat({});
  const command = process.platform === 'win32'
    ? 'while (!(Test-Path terminal-go)) { Start-Sleep -Milliseconds 100 }; Write-Output ("survived-" + (6*7001))'
    : 'while [ ! -f terminal-go ]; do sleep 0.1; done; echo survived-$((6*7001))';
  const terminal = await api('sessions', { kind: 'terminal', cwd: dir, command });
  assert.equal(terminal.status, 'idle');
  const a = await chat({ agent: 'acptest', prompt: '#slow' });
  const b = await chat({ prompt: '#slow' });
  await api('sessions/' + b.id + '/messages', { text: 'queued-without-window', deliveryMode: 'queue' });
  const node = (id, goal, dependencies = []) => ({ id, goal, dependencies, workspaceId, access: 'read', acceptance: ['verified'] });
  await api('agent/submit_plan', { nodes: [node('first', '#slow #done prerequisite'), node('next', '#done dependent', ['first'])] }, owner.id);
  fs.writeFileSync(path.join(dir, 'close-now'), '');
  await first;
  fs.writeFileSync(path.join(dir, 'terminal-go'), '');
  assert.equal((await api('runtime/status')).instanceId, identity.instanceId);
  const plan = () => api('agent/plan_status', {}, owner.id);
  assert.notEqual((await plan()).nodes[1].state, 'accepted', 'dependent only completes after shell exits');
  await waitFor(async () => (await plan()).nodes.every(n => n.state === 'accepted'), { timeout: 60000, what: 'plan without Electron or WS' });
  await waitFor(async () => {
    const { sessions } = await api('state');
    return [a, b].every(s => sessions.find(x => x.id === s.id)?.status === 'idle') && !sessions.find(x => x.id === b.id)?.queued;
  }, { timeout: 30000, what: 'both mock transports idle' });
  await waitFor(async () => (await api('sessions/' + terminal.id + '/log')).text.includes('survived-42006'), { what: 'live terminal after window closed' });
  assert.equal((await api('sessions/' + b.id + '/messages')).filter(m => m.kind === 'user' && m.text === 'queued-without-window').length, 1);
  assert.ok((await api('sessions/' + a.id + '/messages')).some(m => m.kind === 'assistant' && m.text.includes('slow')));
  await shell('reopen');
  const after = await api('runtime/status');
  assert.equal(after.instanceId, identity.instanceId);
  assert.equal(after.pid, identity.pid);
  console.log('Same runtime and terminal, mock ACP and headless turns, one queued delivery and accepted dependency with zero windows.');
  await shell('fallback');
  assert.equal((await api('runtime/status')).instanceId, identity.instanceId);
  const notify = shell('notify');
  notify.catch(() => {});
  await waitFor(() => fs.existsSync(path.join(dir, 'notify-ready')), { timeout: 30000, what: 'native notification monitor ready' });
  await chat({ prompt: '#ask Desktop fixture question? | OK | Cancel' });
  await notify;
  console.log('Native notification emitted once; simulated click opened question chat. Blocked drain cancelled via tray.');
  await shell('stop');
  await waitFor(() => !fs.existsSync(path.join(dataDir, 'server.json')), { what: 'confirmed shutdown' });
  await shell('restart');
  const restarted = await api('runtime/status');
  assert.notEqual(restarted.instanceId, identity.instanceId);
  identity = restarted;
  assert.equal((await api('sessions/' + b.id + '/messages')).filter(m => m.kind === 'user' && m.text === 'queued-without-window').length, 1);
  console.log('Fresh runtime retained the transcript after orderly shutdown.');
  const waiting = (await api('state')).sessions.find(s => s.waitingFor === 'answer');
  if (waiting) {
    const q = (await api('sessions/' + waiting.id + '/messages')).find(m => m.kind === 'question');
    await api('sessions/' + waiting.id + '/answer', { questionId: q.id, expectedTurn: q.turn, answer: 'OK' });
  }
  await chat({ prompt: '#slow' });
  await shell('drain');
  await waitFor(() => !fs.existsSync(path.join(dataDir, 'server.json')), { what: 'drain finished after work' });
  // An in-place update replaces Node and reloads the renderer, leaving Electron's main process alive.
  const updating = shell('replace');
  updating.catch(() => {});
  await waitFor(() => fs.existsSync(path.join(dir, 'replace-ready')), { timeout: 60000, what: 'open desktop before update' });
  const before = await api('runtime/status');
  assert.equal(before.active, 0);
  await api('runtime/shutdown', { instanceId: before.instanceId });
  await waitFor(() => !fs.existsSync(path.join(dataDir, 'server.json')), { what: 'pre-update shutdown' });
  const next = await prepareDesktopRuntime(CODE_ROOT, ['--port', new URL(before.url).port], env);
  assert.equal(next.url, before.url);
  assert.notEqual(next.instanceId, before.instanceId);
  fs.writeFileSync(path.join(dir, 'replace-complete'), '');
  await updating;
  await waitFor(() => !fs.existsSync(path.join(dataDir, 'server.json')), { what: 'shutdown from the original Electron window' });
  console.log('The original Electron process closed the verified replacement on the same origin after a page reload.');
} finally {
  if (fs.existsSync(path.join(dataDir, 'server.json'))) {
    const current = await api('runtime/status');
    assert.equal(fs.realpathSync(current.dataDir), fs.realpathSync(dataDir));
    await api('runtime/shutdown', { instanceId: current.instanceId, confirmed: true, stopActive: true });
    await waitFor(() => !fs.existsSync(path.join(dataDir, 'server.json')), { what: 'isolated runtime shutdown' });
  }
  await sleep(250);
  rmrf(dir);
}
