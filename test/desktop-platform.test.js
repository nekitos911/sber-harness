import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer, Server } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { CODE_ROOT } from '../server/config.js';
import { parseDarwinTable, processTable } from '../server/resource-monitor.js';
import { desktopConfig, prepareDesktopRuntime, electronArgs } from '../scripts/desktop.js';
import { inspectRuntime } from '../scripts/background.js';
import { tmpDir, rmrf, waitPidGone } from './helpers.js';

test('demo uses a separate directory and argv values are not deduplicated as switches', t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const file = path.join(root, 'настройки проекта.json');
  fs.writeFileSync(file, JSON.stringify({ dataDir: 'демо проект' }));
  fs.writeFileSync(file.replace('.json', '.local.json'), JSON.stringify({ dataDir: 'рабочие данные' }));
  const env = { HARNESS_CONFIG: file };
  assert.equal(desktopConfig(root, [], env).dataDir, path.join(root, 'рабочие данные'));
  assert.equal(desktopConfig(root, ['--demo'], env).dataDir, path.join(root, 'демо проект'));
  for (const args of [['--data-dir'], ['--data-dir', '--demo'], ['--port', '65536']]) {
    assert.throws(() => desktopConfig(root, args, env), /--data-dir|--port/);
  }
  const args = ['--port', '0', '--data-dir', '0'];
  assert.deepEqual(electronArgs(root, ['node', 'desktop.js', '--ui', ...args], undefined, 'electron', [])[1].slice(2), args);
});

test('CLI and desktop share one runtime in a Cyrillic path with spaces, then release the store', async t => {
  const dir = tmpDir();
  const name = 'каталог данных';
  const dataDir = path.join(dir, name);
  const file = path.join(dir, 'конфиг приложения.json');
  const config = JSON.parse(fs.readFileSync(path.join(CODE_ROOT, 'harness.config.json')));
  Object.assign(config, { dataDir: path.join(dir, 'unused'), port: 0, defaultAgent: 'mock',
    history: { adopt: false }, mcpServersFrom: null, agents: { mock: { launcher: 'mock', modelsDiscovery: null } } });
  fs.writeFileSync(file, JSON.stringify(config));
  fs.writeFileSync(file.replace('.json', '.local.json'), JSON.stringify({ dataDir }));
  const env = { ...process.env, HARNESS_CONFIG: file };
  const run = (script, ...args) => execFileSync(process.execPath, [path.join(CODE_ROOT, 'scripts', script), ...args],
    { cwd: dir, env, windowsHide: true, encoding: 'utf8', timeout: 40000 });
  const cli = command => run('background.js', command, '--data-dir', name);
  t.after(async () => {
    if (await inspectRuntime(dataDir)) cli('stop');
    rmrf(dir);
  });
  const printed = run('desktop.js', '--ui', '--print-config', '--data-dir', dataDir);
  assert.equal(JSON.parse(printed).dataDir.path, dataDir);
  assert.equal(fs.existsSync(dataDir), false);
  const started = cli('start');
  const runtime = await prepareDesktopRuntime(CODE_ROOT, ['--data-dir', dataDir], env);
  assert.ok(started.includes(runtime.url));
  assert.equal(cli('status'), started);
  assert.match(run('background.js', 'status', '--demo'), /Не запущен/);
  assert.equal(cli('start'), started);
  assert.match(cli('stop'), /Остановлен/);
  assert.equal(fs.existsSync(path.join(dataDir, '.store-writer')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'server.json')), false);
  await waitPidGone(runtime.pid);
  assert.throws(() => process.kill(runtime.pid, 0), { code: 'ESRCH' });
  assert.match(cli('status'), /Не запущен/);
  assert.equal(fs.existsSync(config.dataDir), false);
});

test('parallel desktop launches skip an occupied default port and reuse the chosen runtime', async t => {
  const dir = tmpDir();
  const dataDir = path.join(dir, 'data');
  const other = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => other.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = other.address().port;
  const env = { ...process.env, HARNESS_CONFIG: path.join(dir, 'demo.json') };
  fs.writeFileSync(env.HARNESS_CONFIG, JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(CODE_ROOT, 'harness.config.json'))), port, dataDir }));
  t.after(async () => {
    other.close();
    if (await inspectRuntime(dataDir)) execFileSync(process.execPath, ['scripts/background.js', 'stop', '--demo'],
      { cwd: CODE_ROOT, env, windowsHide: true, timeout: 30000 });
    rmrf(dir);
  });
  const launch = () => prepareDesktopRuntime(CODE_ROOT, ['--demo'], env);
  // A probe that closes before the child starts leaves the selected port unreserved.
  // Only the child should listen, even when both launchers see the same busy port.
  const probe = t.mock.method(Server.prototype, 'listen');
  const [a, b] = await Promise.all([launch(), launch()]);
  assert.equal(probe.mock.callCount(), 0);
  assert.notEqual(Number(new URL(a.url).port), port);
  assert.equal(other.listening, true);
  assert.equal(b.instanceId, a.instanceId);
  assert.equal((await launch()).pid, a.pid);
});

test('Darwin ps parses elapsed CPU and UTC birth, excluding zombies and the collector', () => {
  const rows = parseDarwinTable(`
  231  1 S+  2048  125:03.42 Tue Jan  2 03:04:05 2024
  232  1 Z      0    0:00.00 Tue Jan  2 03:04:05 2024
  233  1 R    123    0:00.01 Tue Jan  2 03:04:05 2024
  234  1 S    150    0:00.00 -
`, 233);
  assert.deepEqual(rows, [{ pid: 231, parent: 1, bytes: 2097152, cpuMs: 7503420, startedAt: Date.UTC(2024, 0, 2, 3, 4, 5) }]);
});

test('native process collector accounts for this process', { skip: !['darwin', 'win32'].includes(process.platform) }, async () => {
  const own = (await processTable()).find(p => p.pid === process.pid);
  assert.ok(own.bytes > 0 && own.cpuMs >= 0 && own.parent === process.ppid);
  assert.ok(Math.abs(Date.now() - process.uptime() * 1000 - own.startedAt) < 5000);
});
