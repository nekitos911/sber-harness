import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { rmrf, tmpDir } from './helpers.js';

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
