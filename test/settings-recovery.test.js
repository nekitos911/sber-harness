import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { writeAtomic } from '../server/store.js';
import { makeRepo, rmrf, startTestServer, tmpDir, waitFor } from './helpers.js';

test('atomic write retains the old file and the original rename error', t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, 'previous');
  const occupied = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(occupied, 'another writer');
  const error = Object.assign(new Error('sharing violation'), { code: 'EPERM', syscall: 'rename' });
  const seen = new Set();
  const rename = t.mock.method(fs, 'renameSync', function (from) { seen.add(from); throw error; });
  const cleanup = t.mock.method(fs, 'rmSync', () => { throw new Error('cleanup failed'); });
  try {
    for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => writeAtomic(file, 'new'), e => e === error);
    assert.equal(seen.size, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), 'previous');
    assert.equal(fs.readFileSync(occupied, 'utf8'), 'another writer');
  } finally { rename.mock.restore(); cleanup.mock.restore(); }
});

test('pre-prompt settings retry preserves the receipt, stops on cancellation and leaves denied writes queued', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const shim = path.join(root, 'giga.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const records = path.join(root, 'launches.ndjson');
  const h = await startTestServer({
    defaultAgent: 'fixture', workspaces: { repos: [repo] },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js'),
      transport: 'acp', approvalMode: 'default', approvalModes: ['default'], modelsDiscovery: null, env: { MOCK_AGENT_ARGV_FILE: records } } },
  });
  t.after(async () => { await h.close(); rmrf(root); });
  const open = async () => (await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: repo })).body;
  const state = async (id) => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === id);
  const launchCount = (id) => fs.existsSync(records) ? fs.readFileSync(records, 'utf8').trim().split('\n').filter(Boolean)
    .map(JSON.parse).filter(row => row.env.HARNESS_SESSION_ID === id).length : 0;
  const submit = (chat, id) => h.api('POST', '/api/sessions/' + chat.id + '/messages', { text: 'Привет', clientMessageId: id });
  const receipt = async (chat, id) => (await h.api('GET', '/api/sessions/' + chat.id + '/delivery/' + id)).body.receipt;
  const [recover, cancel, denied] = [await open(), await open(), await open()];
  for (const chat of [recover, cancel, denied]) {
    fs.mkdirSync(path.dirname(chat.settingsPath), { recursive: true });
    fs.writeFileSync(chat.settingsPath, '{"old":true}');
  }
  const failures = new Map([[recover.settingsPath, 'EPERM'], [cancel.settingsPath, 'EBUSY'], [denied.settingsPath, 'EACCES']]);
  const rename = fs.renameSync;
  const injected = t.mock.method(fs, 'renameSync', function (from, to) {
    const code = failures.get(to);
    if (!code) return rename(from, to);
    failures.delete(to);
    throw Object.assign(new Error(code), { code, syscall: 'rename', path: from, dest: to });
  });
  try {
    for (const chat of [recover, cancel, denied]) assert.equal((await submit(chat, chat.id)).status, 200);
    for (const chat of [recover, cancel]) await waitFor(async () => (await state(chat.id)).startRetryReason === 'settings_busy');
    await waitFor(async () => (await state(denied.id)).startBlocked === 'manual');
    for (const chat of [recover, cancel, denied]) {
      assert.equal(fs.readFileSync(chat.settingsPath, 'utf8'), '{"old":true}');
      assert.equal((await receipt(chat, chat.id)).state, 'queued');
      assert.equal(launchCount(chat.id), 0);
    }
    const stopped = await h.api('POST', '/api/sessions/' + cancel.id + '/cancel-retry');
    assert.equal(stopped.body.retryCancellation, 'cancelled');
    assert.equal((await h.api('POST', '/api/sessions/' + cancel.id + '/cancel-retry')).body.retryCancellation, 'not_scheduled');
    assert.equal((await state(cancel.id)).startBlocked, 'cancelled');
    await waitFor(async () => (await receipt(recover, recover.id)).state === 'completed');
    assert.equal(launchCount(recover.id), 1);
    assert.equal(launchCount(cancel.id), 0);
    assert.equal(launchCount(denied.id), 0);
    const before = fs.statSync(recover.settingsPath).mtimeMs;
    const next = await submit(recover, 'settings-next-turn');
    assert.equal(next.status, 200, JSON.stringify(next.body));
    await waitFor(async () => (await receipt(recover, 'settings-next-turn')).state === 'completed');
    assert.equal(fs.statSync(recover.settingsPath).mtimeMs, before);
    assert.equal(launchCount(recover.id), 1);
  } finally { injected.mock.restore(); }
});

test('three admitted nodes finish while the same coordinator waits for its settings retry', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const gate = path.join(root, 'reports-sent');
  const shim = path.join(root, 'giga.cmd');
  fs.writeFileSync(shim, '@echo off\nset "GIGACODE_PACKAGE_IDENTITY=' + 'ab'.repeat(32) + '"\n');
  const h = await startTestServer({ defaultAgent: 'fixture', workspaces: { repos: [repo] },
    agents: { fixture: { launcher: 'gigacode', command: shim, node: process.execPath, cliEntry: path.join(CODE_ROOT, 'scripts', 'mock-acp-agent.js'),
      env: { MOCK_ACP_SLOW_GATE: gate },
      transport: 'acp', approvalMode: 'default', approvalModes: ['default'], modelsDiscovery: null,
      settings: { agents: { allowedGrades: ['default'], modelGrades: { default: 'Qwen-Demo-4' } } } } },
  });
  t.after(async () => { await h.close(); rmrf(root); });
  const opened = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'fixture', cwd: repo, prompt: 'Привет' });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const leader = opened.body;
  const state = async () => (await h.api('GET', '/api/state')).body;
  const owner = async () => (await state()).sessions.find(s => s.id === leader.id);
  const tool = (id, name, args) => h.api('POST', '/api/agent/' + name, args, { 'x-harness-session': id });
  await waitFor(async () => {
    const s = await owner();
    return s.turnCount === 1 && s.status === 'idle' && !s.turnClosing && !s.executionQueued;
  });
  const workspaceId = (await state()).workspaces.find(ws => ws.isGit).id;
  const declarations = ['one', 'two', 'three'].map(id => ({
    id, goal: '#slow', workspaceId, access: 'read', acceptance: ['inspected'],
  }));
  const plan = await tool(leader.id, 'submit_plan', { nodes: declarations });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const workers = await waitFor(async () => {
    const active = (await state()).sessions.filter(s => s.parentId === leader.id && s.status === 'running' && s.externalSessionId && s.plan);
    return active.length === 3 && active;
  }, { what: 'all three plan nodes have a provider process' })
    .catch(async (error) => assert.fail(error.message + ': ' + JSON.stringify((await tool(leader.id, 'plan_status', {})).body)));
  fs.writeFileSync(leader.settingsPath, '{"old":true}');
  const original = fs.renameSync;
  let fault = true;
  const injected = t.mock.method(fs, 'renameSync', function (from, to) {
    if (fault && to === leader.settingsPath) {
      fault = false;
      throw Object.assign(new Error('sharing violation'), { code: 'EPERM', syscall: 'rename', path: from, dest: to });
    }
    return original(from, to);
  });
  try {
    const route = '/api/sessions/' + leader.id;
    await h.api('POST', route + '/messages', { text: 'Продолжай', clientMessageId: 'coordinator-settings-retry' });
    await waitFor(async () => (await owner()).startRetryReason === 'settings_busy');
    for (const worker of workers) {
      const report = await tool(worker.id, 'worker_done', { status: 'done', summary: 'Inspected ' + worker.plan.nodeId,
        criteria: ['inspected'], attemptId: worker.plan.attemptId });
      assert.equal(report.body.state, 'accepted', JSON.stringify(report.body));
    }
    fs.writeFileSync(gate, '');
    const result = await tool(leader.id, 'plan_status', {});
    assert.deepEqual(result.body.nodes.map(node => node.state), ['accepted', 'accepted', 'accepted']);
    await waitFor(async () => (await h.api('GET', route + '/delivery/coordinator-settings-retry')).body.receipt.state === 'completed');
    const log = (await h.api('GET', route + '/messages')).body;
    assert.equal(log.filter(m => m.clientMessageId === 'coordinator-settings-retry').length, 1);
    assert.equal(log.filter(m => m.text?.startsWith('План: принято 3 из 3.')).length, 1);
    assert.ok(!log.some(m => m.text?.includes('В твоём плане не закрыты пункты')));
    assert.deepEqual((await state()).sessions.filter(s => s.parentId === leader.id && s.plan).map(s => s.id).sort(), workers.map(s => s.id).sort());
  } finally { injected.mock.restore(); }
});
