import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { discoverShells, shellProfiles } from '../server/shell-profiles.js';
import { createTerminals, loadPty } from '../server/session-terminals.js';
import { startTestServer, tmpDir, rmrf, waitFor, gitIn, makeRepo } from './helpers.js';

test('profile discovery: portable Git from PATH, no WSL bash, absolute POSIX paths only', () => {
  const bin = 'D:\\Мои программы\\Git portable\\cmd';
  const git = path.win32.join(bin, 'git.exe');
  const bash = path.win32.resolve(bin, '..', 'bin', 'bash.exe');
  const installed = new Set([git, bash, 'C:\\Windows\\System32\\bash.exe']);
  const win = discoverShells('win32', { Path: '"' + bin + '";C:\\Windows\\System32' }, p => installed.has(p));
  assert.deepEqual(win.map(p => [p.id, p.command]), [['git-bash', bash]]);
  const unix = discoverShells('darwin', { PATH: '.:scripts:/opt/bin' }, p => ['/bin/sh','/opt/bin/zsh','scripts/bash'].includes(p));
  assert.deepEqual(unix.map(p => p.id), ['sh','zsh']);
});

test('HTTP accepts only installed profile ids for plain terminals', async t => {
  const h = await startTestServer();
  t.after(() => h.close());
  const state = async () => (await h.api('GET', '/api/state')).body;
  const { shell } = await state();
  assert.ok(shell.command);
  assert.deepEqual(shell.profiles, shellProfiles());
  for (const profile of shell.profiles) assert.deepEqual(Object.keys(profile).sort(), ['id','label']);
  const valid = shell.profiles[0]?.id ?? 'bash';
  for (const opts of [{ shellProfile: process.execPath }, { shellProfile: '__proto__' }, { shellProfile: '' },
    { shellProfile: null }, { shellProfile: { command: process.execPath } }, { shellProfile: valid, kind: 'chat' },
    { shellProfile: valid, agent: 'mock' }]) {
    const res = await h.api('POST', '/api/sessions', { kind: 'terminal', agent: 'shell', ...opts });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /shellProfile/);
  }
  assert.equal((await state()).sessions.length, 0);
});

test('a missing saved profile never falls back to the default shell on automatic restart', async () => {
  const session = { id: 'terminal', kind: 'terminal', agent: 'shell', shellProfile: 'removed', status: 'idle' };
  let log = '';
  const terminals = createTerminals({
    config: { shell: { command: process.execPath, args: [] } }, emit() {}, openEnv: assert.fail,
    store: { appendTermLog: (_, data) => { log += data; } },
  });
  await terminals.respawnTerminal(session);
  assert.equal(session.status, 'exited');
  assert.equal(session.pid, null);
  assert.match(log, /shellProfile/);
});

test('Windows PowerShell and pwsh use the existing UTF-8 start arguments', () => {
  const shells = discoverShells('win32', { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Programs' },
    file => /\\(powershell|pwsh)\.exe$/i.test(file));
  assert.deepEqual(shells.map(p => p.id), ['powershell', 'pwsh']);
  assert.deepEqual(shells[1].args, shells[0].args);
  assert.match(shells[1].args.join(' '), /InputEncoding=.*OutputEncoding=.*UTF8/);
});

test('terminal defaults are patched per workspace and apply only to new plain terminals', async t => {
  const root = tmpDir();
  const repo = makeRepo(path.join(root, 'repo'));
  const linked = path.join(root, 'linked');
  gitIn(repo, 'worktree', 'add', '-qb', 'linked-test', linked);
  const nested = path.join(linked, 'nested');
  const folder = path.join(root, 'notes');
  fs.mkdirSync(nested);
  fs.mkdirSync(folder);
  const h = await startTestServer({ workspaces: { root, repos: [repo] }, shell: { command: process.execPath, args: ['--version'] } });
  t.after(async () => { await h.close(); rmrf(root); });
  const launched = [];
  t.mock.method(await loadPty(), 'spawn', (file, args) => {
    launched.push({ file, args });
    const exits = [];
    return { onData() {}, onExit(fn) { exits.push(fn); }, kill() { for (const fn of exits) fn({ exitCode: 0 }); }, write() {} };
  });
  const state = async () => (await h.api('GET', '/api/state')).body;
  const settings = async () => (await h.api('GET', '/api/settings')).body.terminal;
  const save = terminal => h.api('PUT', '/api/settings', { terminal });
  const create = (cwd, options) => h.api('POST', '/api/sessions', { kind: 'terminal', cwd, ...options });
  const { workspaces } = await state();
  const project = workspaces.find(w => w.path === repo);
  const shared = workspaces.find(w => w.kind === 'root');
  const plain = (await h.api('POST', '/api/workspaces', { path: folder })).body;
  const [global, local] = discoverShells();
  assert.ok(global && local);
  assert.deepEqual(await settings(), { defaultProfile: null, byWorkspace: {} });
  const legacy = (await create(repo)).body;
  assert.deepEqual(launched.at(-1), { file: process.execPath, args: ['--version'] });
  assert.equal((await save({ defaultProfile: global.id })).status, 200);
  assert.equal((await save({ byWorkspace: { [project.id]: local.id } })).status, 200);
  assert.equal((await save({ byWorkspace: { [plain.id]: local.id } })).status, 200);
  const expected = { defaultProfile: global.id, byWorkspace: { [project.id]: local.id, [plain.id]: local.id } };
  assert.deepEqual(await settings(), expected);
  for (const patch of [null, [], { command: 'custom' }, { defaultProfile: process.execPath },
    { defaultProfile: '__proto__' }, { byWorkspace: null }, { byWorkspace: { unknown: null } },
    { byWorkspace: { [shared.id]: local.id } }, { byWorkspace: { [project.id]: {} } },
    { defaultProfile: null, byWorkspace: { [plain.id]: 'missing' } }]) {
    assert.equal((await save(patch)).status, 400, JSON.stringify(patch));
  }
  assert.deepEqual(await settings(), expected);
  assert.equal((await create(root)).body.shellProfile, global.id);
  assert.equal((await create(folder)).body.shellProfile, local.id);
  const pinned = (await create(nested, { workspaceId: shared.id })).body;
  assert.deepEqual([pinned.workspaceId, pinned.worktreePath, pinned.shellProfile], [project.id, linked, local.id]);
  assert.deepEqual(launched.at(-1), { file: local.command, args: local.args });
  assert.equal((await create(repo, { shellProfile: global.id })).body.shellProfile, global.id);
  const agent = (await create(repo, { agent: 'mock' })).body;
  assert.equal(agent.shellProfile, undefined);
  assert.equal(launched.at(-1).file, process.execPath);
  assert.equal((await save({ byWorkspace: { [project.id]: null } })).status, 200);
  assert.deepEqual(await settings(), { defaultProfile: global.id, byWorkspace: { [plain.id]: local.id } });
  assert.equal((await create(linked)).body.shellProfile, global.id);
  assert.equal((await h.api('POST', '/api/sessions/' + pinned.id + '/restart', {})).status, 200);
  assert.equal(launched.at(-1).file, local.command);
  assert.equal((await h.api('POST', '/api/sessions/' + legacy.id + '/restart', {})).status, 200);
  assert.equal(launched.at(-1).file, process.execPath);
  const count = launched.length;
  const access = fs.accessSync;
  const unavailable = t.mock.method(fs, 'accessSync', (file, ...args) => {
    if (path.basename(file).toLowerCase() === path.basename(global.command).toLowerCase()) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return access(file, ...args);
  });
  try {
    const denied = await create(repo);
    assert.equal(denied.status, 400);
    assert.match(denied.body.error, /сбросьте/);
    assert.equal(launched.length, count);
    assert.equal((await settings()).defaultProfile, global.id);
    assert.equal((await save({ defaultProfile: null })).status, 200);
  } finally { unavailable.mock.restore(); }
  assert.equal((await create(repo)).body.shellProfile, undefined);
  assert.equal(launched.at(-1).file, process.execPath);
  h.srv.flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.dataDir, 'db.json'), 'utf8')).prefs.terminal,
    { defaultProfile: null, byWorkspace: { [plain.id]: local.id } });
  assert.equal(fs.existsSync(h.srv.config.localConfigFile), false);
});

for (const { id, label } of shellProfiles()) {
  test('real PTY ' + id + ': interactive input, exit, reopen and stop', { timeout: 45000 }, async t => {
    const cwd = tmpDir();
    const h = await startTestServer();
    t.after(async () => { await h.close(); rmrf(cwd); });
    const create = await h.api('POST', '/api/sessions', { kind: 'terminal', agent: 'shell', cwd, shellProfile: id });
    assert.equal(create.status, 200, JSON.stringify(create.body));
    assert.equal(create.body.title, label);
    assert.equal(create.body.shellProfile, id);
    const sid = create.body.id, base = '/api/sessions/' + sid;
    const session = async () => (await h.api('GET', '/api/state')).body.sessions.find(s => s.id === sid);
    const post = async (action, body = {}) => {
      const result = await h.api('POST', base + '/' + action, body);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body;
    };
    const read = async n => {
      const marker = 'тест-' + n;
      fs.writeFileSync(path.join(cwd, 'probe.txt'), marker + '\n');
      const text = id === 'cmd' ? 'type probe.txt' : ['powershell','pwsh'].includes(id) ? 'Get-Content -Encoding UTF8 probe.txt' : 'cat probe.txt';
      await post('messages', { text });
      const log = async () => (await h.api('GET', base + '/log')).body.text;
      await waitFor(async () => (await log()).includes(marker), { timeout: 12000, what: id + ' UTF-8 output' })
        .catch(async e => { throw Error(e.message + ' ' + JSON.stringify((await log()).slice(-400))); });
    };
    await read(1);
    await post('messages', { text: 'exit' });
    await waitFor(async () => (await session()).status === 'exited', { what: id + ' exit' });
    assert.equal((await post('restart')).shellProfile, id);
    await read(2);
    await post('stop');
    await waitFor(async () => (await session()).status === 'exited', { what: id + ' stop' });
    assert.equal((await session()).pid, null);
  });
}
