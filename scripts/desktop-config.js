import { resolve } from 'node:path';
import { expandHome, loadConfig, readJsonFile } from '../server/config.js';

// Keep demo selection identical to startServer, including for background status/stop.
export function desktopConfig(root, argv, env, base = root) {
  function value(flag) {
    const at = argv.indexOf(flag);
    if (at < 0) return;
    const arg = argv[at + 1];
    if (!arg || arg.startsWith('--') || argv.lastIndexOf(flag) !== at) {
      throw new Error(flag + ': укажите одно значение');
    }
    return arg;
  }
  const dir = value('--data-dir');
  const port = value('--port');
  if (port !== undefined && (!/^\d+$/.test(port) || Number(port) > 65535)) {
    throw new Error('--port: нужен номер порта от 0 до 65535');
  }
  const demo = argv.includes('--demo');
  const own = demo && env.HARNESS_CONFIG ? readJsonFile(resolve(root, expandHome(env.HARNESS_CONFIG))) : {};
  const dataDir = dir ? resolve(base, expandHome(dir)) : demo && (own.dataDir || 'data-demo');
  return loadConfig({ root, configFile: env.HARNESS_CONFIG, dataDir,
    overrides: demo ? { port: Number.isInteger(own.port) ? own.port : 4778 } : {} });
}
