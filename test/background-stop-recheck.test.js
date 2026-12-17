import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('a live launch can recover from one early check and a late status file', {
  skip: typeof test.mock.module !== 'function' && 'requires --experimental-test-module-mocks',
  timeout: 30000,
}, async t => {
  let probes = 0;
  let stopCalls = 0;
  let statusFile;
  let birth;
  let measuredBirth;
  let pid;
  const runner = await import('../server/runner.js');
  t.mock.module('../server/runner.js', { namedExports: {
    ...runner,
    isAlive: candidate => candidate === pid || runner.isAlive(candidate),
    processStartTime: (candidate, options) => candidate === pid ? measuredBirth : runner.processStartTime(candidate, options),
  } });
  const background = await import('../server/background-stop.js');
  t.mock.module('../server/background-stop.js', { namedExports: {
    ...background,
    proveShellChild: async ({ shell }) => {
      assert.match(shell.id, /^mock_[a-f0-9]{32}$/);
      assert.equal(shell.command, 'demo-test --seconds 20');
      if (++probes === 1) {
        pid = shell.pid;
        statusFile = shell.statusFile;
        fs.unlinkSync(statusFile);
        birth = measuredBirth = shell.startedAt - 1;
        return null;
      }
      assert.equal(shell.pid, pid);
      return { pid, pidStartedAt: birth, stop: async () => { stopCalls++; return false; } };
    },
  } });
  const { startTestServer, tmpDir, rmrf, waitFor } = await import('./helpers.js');
  const cwd = tmpDir();
  const h = await startTestServer();
  t.after(async () => { await h.close(); rmrf(cwd); });
  const { body: { id } } = await h.api('POST', '/api/sessions', { kind: 'chat', agent: 'mock', cwd, prompt: '#bgcmd 20' });
  const base = '/api/sessions/' + id;
  const card = async () => (await h.api('GET', base + '/messages')).body.find(m => m.tool?.bgShell);
  const stop = m => h.api('POST', base + '/background/' + m.id + '/stop', {});
  await waitFor(() => probes > 0, { what: 'the initial ownership check' });
  const pending = await waitFor(async () => {
    const m = await card();
    return m?.tool.bgShell.pidStartedAt && m;
  }, { timeout: 4000, what: 'the second ownership check' });
  assert.equal(pending.tool.bgShell.canStop, false);
  assert.equal(pending.tool.bgShell.checkingStop, true);
  assert.match(pending.tool.bgShell.stopReason, /^Проверяем/);
  assert.equal((await stop(pending)).status, 409);
  measuredBirth = null;
  fs.writeFileSync(statusFile, 'status: running\n');
  const measuring = await waitFor(async () => {
    const sh = (await card()).tool.bgShell;
    return sh.stopReason !== pending.tool.bgShell.stopReason && sh;
  }, { timeout: 8000, what: 'a temporarily missing process start time' });
  assert.equal(measuring.canStop, false);
  assert.equal(measuring.checkingStop, true);
  assert.match(measuring.stopReason, /^Проверяем/);
  measuredBirth = birth;
  await waitFor(async () => (await card()).tool.bgShell.canStop, { timeout: 8000, what: 'late running status and confirmed start time' });
  measuredBirth = birth + 1;
  const denied = await waitFor(async () => {
    const sh = (await card()).tool.bgShell;
    return !sh.canStop && sh;
  }, { timeout: 8000, what: 'changed process identity' });
  assert.doesNotMatch(denied.stopReason, /^Проверяем/);
  assert.equal(denied.checkingStop, false);
  assert.equal((await stop(pending)).status, 409);
  assert.equal(probes, 2);
  assert.equal(stopCalls, 0);
  await waitFor(() => fs.readFileSync(statusFile, 'utf8').includes('completed'), { timeout: 8000, what: 'the synthetic child exits naturally' });
});
