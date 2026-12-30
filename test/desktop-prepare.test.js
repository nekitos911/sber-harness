import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { rmrf, tmpDir } from './helpers.js';
import { desktopState } from '../scripts/ensure-bin.js';

test('desktop detects missing runtime dependencies and stale assets after an update', t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const put = (file, value) => {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify(value));
  };
  put('package.json', { version: '1.0.2', dependencies: { parser: '4.1.4' }, devDependencies: { '@ui/dom': '1.8.1' } });
  put('web/dist/index.html', 'old');
  put('web/dist/build.json', { version: '1.0.1' });
  assert.deepEqual(desktopState(root), { build: true, install: true });
  put('node_modules/parser/package.json', { version: '4.1.4' });
  assert.equal(desktopState(root).install, true);
  put('node_modules/@ui/dom/package.json', { version: '1.8.1' });
  assert.deepEqual(desktopState(root), { build: true, install: false });
  put('web/dist/build.json', { version: '1.0.2' });
  assert.deepEqual(desktopState(root), { build: false, install: false });
  put('node_modules/parser/package.json', { version: '3.1.1' });
  assert.equal(desktopState(root).install, true);
});

test('parallel desktop launches prepare the Electron binary and missing UI once for the checkout', async t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const put = (file, content) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  put('node_modules/electron/package.json', '{"main":"index.js"}');
  put('node_modules/electron/index.js', `
    const fs = require('node:fs');
    if (!fs.existsSync('electron.ready')) {
      fs.appendFileSync('starts', 'download\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      fs.writeFileSync('electron.ready', '');
    }
    module.exports = 'binary';
  `);
  put('node_modules/vite/bin/vite.js', `
    const fs = require('node:fs');
    require('node:assert/strict').deepEqual(process.argv.slice(2), ['build', '--mode', 'desktop']);
    fs.appendFileSync('starts', 'build\\n');
    fs.mkdirSync('web/dist', {recursive:true});
    fs.writeFileSync('web/dist/index.html', 'ready');
  `);
  const script = new URL('../scripts/desktop.js', import.meta.url);
  const launch = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e',
    `import {prepareDesktopFiles} from '${script}'; await prepareDesktopFiles(process.cwd())`],
  { cwd: root, windowsHide: true, timeout: 15000 });
  await Promise.all([launch(), launch(), launch()]);
  assert.equal(fs.readFileSync(path.join(root, 'starts'), 'utf8'), 'download\nbuild\n');
});
