import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { discoverShells, shellProfiles } from '../server/shell-profiles.js';
import { createTerminals } from '../server/session-terminals.js';
import { startTestServer, tmpDir, rmrf, waitFor } from './helpers.js';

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
