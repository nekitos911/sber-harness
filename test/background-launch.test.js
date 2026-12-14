import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { ensureRuntime } from '../scripts/background.js';
import { CODE_ROOT } from '../server/config.js';
import { tmpDir, rmrf } from './helpers.js';

test('background Runtime requests a hidden window and stays independent of the launcher', async t => {
  const root = tmpDir();
  const dataDir = path.join(root, 'data');
  const stop = new Error('test: intercepted before spawn');
  const spy = t.mock.method(childProcess, 'spawn', () => { throw stop; });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ensureRuntime({ root, dataDir }), error => error === stop);
    assert.equal(spy.mock.callCount(), 1);
    const [node, args, opts] = spy.mock.calls[0].arguments;
    assert.equal(node, process.execPath);
    assert.equal(args[0], path.join(root, 'server', 'index.js'));
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.detached, true);
    assert.equal(opts.stdio[0], 'ignore');
    assert.equal(typeof opts.stdio[1], 'number');
    assert.equal(opts.stdio[1], opts.stdio[2]);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
    rmrf(root);
  }
});

test('the mock PR reader and history comparison hide their Git subprocesses', t => {
  const dir = tmpDir();
  t.after(() => rmrf(dir));
  fs.writeFileSync(path.join(dir, 'sourcecontrol.git_list_pull_requests.json'), JSON.stringify({
    pulls: [{ index: 1, html_url: 'https://example.invalid/a/b/pulls/1', head: { name: 'feature' }, base: { name: 'base' } }],
  }));
  // Intercept the first Git call in each entry point. Do not start a benchmark or touch a repository.
  const capture = `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { pathToFileURL } from 'node:url';
    child.execFileSync = (file, args, opts) => {
      process.exit(file === 'git' && opts?.windowsHide === true ? 0 : 1);
    };
    syncBuiltinESMExports();
    process.exitCode = 2;
    await import(pathToFileURL(process.argv[1]));
  `;
  const run = (script, args, input) => childProcess.execFileSync(process.execPath,
    ['--input-type=module', '-e', capture, path.join(CODE_ROOT, 'scripts', script), ...args],
    { input, cwd: dir, windowsHide: true, timeout: 10000, env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir, MOCK_MCP_LOG: '' } });
  run('perf-server.mjs', ['--compare-history', 'HEAD']);
  run('mock-mcp.js', ['--fixtures', dir, '--server', 'sourcecontrol', '--git-dir', dir],
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'git_get_pull_request', arguments: { project: 'a', repository: 'b', index: 1 } } }) + '\n');
});
