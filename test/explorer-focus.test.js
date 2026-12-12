import assert from 'node:assert/strict';
import test from 'node:test';
import { focusExplorer, windowsShellHelper } from '../server/explorer-focus.js';

test('the Windows picker and Explorer share a single lazy helper or a single fallback', async () => {
  const first = windowsShellHelper();
  assert.equal(first, windowsShellHelper());
  const file = await first;
  assert.equal(await windowsShellHelper(), file);
  if (process.platform !== 'win32') assert.equal(file, null);
});

test('folder and selection are separate literal arguments, including spaces, Cyrillic and metacharacters', async () => {
  const folder = 'C:\\Два слова & %TEMP%';
  const file = folder + '\\отчёт, 1.txt';
  const calls = [];
  const run = async (exe, args, opts) => {
    assert.equal(opts.shell, false);
    assert.equal(opts.windowsHide, true);
    assert.ok(opts.timeout > 0);
    calls.push([exe, ...args]);
  };
  for (const selection of [undefined, file]) {
    assert.equal(await focusExplorer(folder, selection, () => 'focus.exe', run), true);
  }
  assert.deepEqual(calls, [['focus.exe', folder, ''], ['focus.exe', folder, file]]);
});

test('blocked compiler or unavailable view preserves the original Explorer launch', async () => {
  assert.equal(await focusExplorer('folder', '', () => null, assert.fail), false);
  assert.equal(await focusExplorer('folder', '', () => 'focus.exe', async () => { throw Error('timeout'); }), false);
});
