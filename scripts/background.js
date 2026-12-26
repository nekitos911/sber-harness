#!/usr/bin/env node
// Фоновый процесс принадлежит каталогу данных. Окна присоединяются и закрываются независимо.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { CODE_ROOT } from '../server/config.js';
import { desktopConfig } from './desktop-config.js';
import { withLaunchLock } from './launch-lock.js';
import { readRuntimeHealth, readRuntimeRecord, runtimeProof } from '../server/runtime-control.js';
import { samePath } from '../server/workspace-paths.js';

export async function inspectRuntime(dataDir, { timeoutMs } = {}) {
  const record = readRuntimeRecord(dataDir);
  if (!record) return null;
  const challenge = randomBytes(16).toString('hex');
  const health = await readRuntimeHealth(dataDir, record, { challenge, timeoutMs });
  if (typeof health?.dataDir !== 'string') return null;
  const token = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
  if (record.url !== health.url || typeof health.instanceId !== 'string' || health.proof !== runtimeProof(token, challenge, health)) {
    if (!samePath(health.dataDir, dataDir)) return null;
    throw new Error('Сервер не подтвердил идентичность каталога. Обновите или закройте прежний экземпляр.');
  }
  if (!samePath(fs.realpathSync.native(health.dataDir), fs.realpathSync.native(dataDir))) return null;
  return { pid: health.pid, url: record.url, instanceId: health.instanceId, dataDir: health.dataDir, ready: health.ready };
}

export async function ensureRuntime(options) {
  fs.mkdirSync(options.dataDir, { recursive: true });
  return withLaunchLock(options.dataDir, () => startRuntime(options));
}

async function startRuntime({ dataDir, root = CODE_ROOT, node = process.execPath, argv = [], env = process.env }) {
  const existing = await inspectRuntime(dataDir);
  if (existing?.ready) return existing;
  let child;
  let spawnError;
  if (!existing) {
    const output = fs.openSync(path.join(dataDir, 'harness.log'), 'a');
    try {
      const args = argv.slice();
      const at = args.indexOf('--data-dir');
      if (at >= 0) args.splice(at, 2);
      // The Runtime must survive the launcher's exit. On Windows unref() alone did not keep it alive.
      child = spawn(node, [path.join(root, 'server', 'index.js'), '--data-dir', dataDir, ...args], {
        cwd: root, detached: true, windowsHide: true, stdio: ['ignore', output, output], env,
      });
      child.once('error', error => { spawnError = error; });
      child.unref();
    } finally { fs.closeSync(output); }
  }
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    const runtime = await inspectRuntime(dataDir).catch(error => {
      if (error.name !== 'TimeoutError' || Date.now() >= deadline) throw error;
      return null;
    });
    if (runtime?.ready) return runtime;
    if ((child?.exitCode != null || child?.signalCode) && !runtime && !fs.existsSync(path.join(dataDir, '.store-writer'))) break;
    await sleep(200);
  }
  throw new Error('Не удалось запустить Harness. Журнал: ' + path.join(dataDir, 'harness.log'));
}

async function main([command = 'status', ...argv]) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir' || argv[i] === '--port') i++;
    else if (!['--demo', '--dev'].includes(argv[i])) throw new Error('Неизвестный аргумент: ' + argv[i]);
  }
  const { dataDir } = desktopConfig(CODE_ROOT, argv, process.env, process.cwd());
  if (command === 'start') {
    const runtime = await ensureRuntime({ dataDir, argv });
    console.log(`Работает: ${runtime.url} (pid ${runtime.pid})`);
    return;
  }
  if (command !== 'status' && command !== 'stop') throw new Error('Допустимые команды: start, status, stop');
  const runtime = await inspectRuntime(dataDir);
  if (!runtime) { console.log('Не запущен.'); return; }
  if (command === 'status') { console.log(`Работает: ${runtime.url} (pid ${runtime.pid})`); return; }
  const token = fs.readFileSync(path.join(dataDir, 'token'), 'utf8').trim();
  const response = await fetch(runtime.url + '/api/runtime/shutdown', { method: 'POST', redirect: 'error',
    headers: { 'x-harness-token': token, 'content-type': 'application/json' },
    body: JSON.stringify({ instanceId: runtime.instanceId }), signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error((await response.json()).error || 'Остановка отклонена');
  for (let i = 0; i < 80; i++) {
    await sleep(250);
    // The listener closes before the store. Wait for the owner's final cleanup, not a health timeout.
    const current = readRuntimeRecord(dataDir);
    if (!current || current.pid !== runtime.pid || current.url !== runtime.url) { console.log('Остановлен.'); return; }
  }
  throw new Error('Остановка ещё не завершена.');
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && samePath(fs.realpathSync(process.argv[1]), fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
