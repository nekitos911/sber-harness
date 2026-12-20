// Local, explicit installation only. No network, server shutdown or profile migration.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installRuntime } from './live-update.js';

const [destination, receipt, sha, option, ...extra] = process.argv.slice(2);
try {
  if (!destination || !receipt || !sha || (option && option !== '--offline') || extra.length)
    throw new Error('node scripts/install-runtime.js <новая папка> <release-receipt.json> <SHA256> [--offline]');
  const source = fileURLToPath(new URL('../', import.meta.url));
  const target = path.resolve(destination);
  const version = installRuntime(source, target, fs.readFileSync(receipt), sha.toLowerCase(), option === '--offline');
  console.log('Установлен Harness ' + version + ' в ' + target + '. Перед запуском остановите прежний экземпляр.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
