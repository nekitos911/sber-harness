// The repository itself must pass the cross-platform check (scripts/check-platform.mjs), and the check must still
// catch the assumptions it exists for — a lint nobody tests rots silently into "no findings".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-platform.mjs');
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { windowsHide: true, cwd: ROOT, encoding: 'utf8' });

const trees = [];
after(() => {
  for (const dir of trees) rmSync(dir, { recursive: true, force: true });
});

/** A tree with the two launchers (so the ship check stays quiet) and the given files. */
function fixture(files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'cp-check-'));
  trees.push(dir);
  for (const name of ['start-harness.sh', 'run-harness.cmd']) {
    writeFileSync(path.join(dir, name), '#!/bin/sh\nnode scripts/desktop.js\n');
  }
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('the Windows launcher preserves the current PowerShell policy and propagates launch failure', () => {
  const helper = readFileSync(path.join(ROOT, 'scripts', 'start-hidden.cmd'), 'utf8');
  assert.doesNotMatch(helper, /-ExecutionPolicy\b/i);
  assert.match(helper, /exit \/b %errorlevel%/i);
  const launcher = readFileSync(path.join(ROOT, 'run-harness.cmd'), 'utf8');
  assert.match(launcher, /call "scripts\\start-hidden.cmd"\s+exit \/b %errorlevel%/i);
  assert.match(launcher, /node scripts\\ensure-bin\.js[\s\S]*:install[\s\S]*:build[\s\S]*node scripts\\desktop\.js --ui %\*/);
  assert.match(helper, /-Launcher "%~dp0\.\.\\run-harness\.cmd"/i);
});

test('Windows shortcut selects Node 22.12+ for preparation and desktop', { skip: process.platform !== 'win32' }, async t => {
  const dir = fixture({
    'Harness Test/run-harness.cmd': readFileSync(path.join(ROOT, 'run-harness.cmd')),
    'Harness Test/node_modules/.bin/vite.cmd': '',
    'Harness Test/node_modules/electron/index.js': '',
    'Harness Test/web/dist/index.html': '',
    'Harness Test/scripts/ensure-bin.js': 'console.log(process.execPath)',
    'Harness Test/scripts/desktop.js': 'console.log(JSON.stringify([process.execPath, process.env.PATH, ...process.argv.slice(2)]))',
    // Override only the reported version in the child processes, keeping the real cmd and Node executables.
    'Harness Test/version.cjs': [
      'const bundled = process.execPath === process.env.BUNDLED;',
      'const major = bundled ? process.env.BUNDLED_MAJOR : process.env.PATH_MAJOR;',
      'if (major) Object.defineProperty(process.versions, "node", { value: major.includes(".") ? major : major + ".0.0" });',
    ].join('\n'),
  });
  const cwd = path.join(dir, 'Harness Test');
  const programFiles = path.join(dir, 'Program Files');
  const bin = path.join(programFiles, '.gigacode', 'runtime', 'node');
  const bundled = path.join(bin, 'node.exe');
  mkdirSync(bin, { recursive: true });
  copyFileSync(process.execPath, bundled);
  const localAppData = path.join(dir, 'Local AppData');
  const localLauncher = path.join(localAppData, 'Programs', 'gigacode-cli');
  const perUser = path.join(localLauncher, '26.11.141', 'runtime', 'node', 'node.exe');
  mkdirSync(path.dirname(perUser), { recursive: true });
  copyFileSync(process.execPath, perUser);

  const system32 = path.join(process.env.SystemRoot, 'System32');
  for (const [name, onPath, inBundle, expected, hidden, version] of [
    ['keeps supported PATH unchanged', '22.12.0', 26, process.execPath],
    ['replaces Node 22.11 on PATH with a supported runtime', '22.11.0', '22.16.0', bundled],
    ['hidden launch uses system GigaCode with spaces and no Node on PATH', null, '22.16.0', bundled, true],
    ['replaces outdated Node on PATH', 21, 26, bundled],
    ['rejects outdated GigaCode Node', null, 21, null],
    ['reports missing Node', null, null, null],
    ['per-user launcher is available without a new PATH', null, null, perUser, true, '26.11.141'],
    ['system installation has precedence over the per-user one', 20, 26, bundled, false, '26.11.141'],
    ['rejects invalid version pointers', null, null, null, false, '26.11.141\\..\\26.11.141'],
    ['rejects multiple version pointers', null, null, null, false, '26.11.141\r\n26.11.141'],
  ]) await t.test(name, () => {
    if (version) writeFileSync(path.join(localLauncher, 'current-version.txt'), version);
    const PATH = onPath ? path.dirname(process.execPath) + ';' + system32 : system32;
    const env = {
      SystemRoot: process.env.SystemRoot, PATH, TEMP: dir, TMP: dir, ProgramFiles: inBundle ? programFiles : dir,
      NODE_OPTIONS: '--require=./version.cjs', BUNDLED: bundled, BUNDLED_MAJOR: inBundle || '', PATH_MAJOR: onPath || '',
      ...(version && { LOCALAPPDATA: localAppData }),
    };
    const args = hidden ? ['--run'] : ['--console', 'two words'];
    const result = spawnSync(process.env.ComSpec, ['/d', '/c', 'run-harness.cmd', ...args], {
      cwd, env, encoding: 'utf8', windowsHide: true, input: '\r\n', timeout: 15000,
    });
    assert.ifError(result.error);
    const output = hidden ? readFileSync(path.join(dir, 'sber-harness-desktop.log'), 'utf8') : result.stdout;
    assert.equal(result.status, expected ? 0 : 1, output + result.stderr);
    if (!expected) return assert.match(output, /Не найден Node\.js 22/);
    const [prepare, desktop] = output.trim().split(/\r?\n/);
    assert.equal(prepare, expected);
    const expectedPath = expected === process.execPath ? PATH : path.dirname(expected) + ';' + PATH;
    assert.deepEqual(JSON.parse(desktop), [expected, expectedPath, '--ui', ...(hidden ? [] : args)]);
  });
});

test('the repository ships without platform assumptions', () => {
  const run0 = run();
  assert.equal(run0.status, 0, run0.stdout + run0.stderr);
});

test('an unguarded Windows-only command is reported, a guarded one is not', () => {
  const dir = fixture({
    'server/call.js': "export function spawnBad() {\n  return spawn('taskkill', ['/PID', '1', '/T', '/F']);\n}\n",
    'server/guarded.js': "export function spawnGood() {\n  if (process.platform !== 'win32') return;\n  return spawn('taskkill', ['/PID', '1', '/T', '/F']);\n}\n",
    'server/paths.js': "export const parts = (p) => p.split('\\\\');\n",
  });
  // --all drops the "a platform branch made it acceptable" exception, so both forms show up and are compared as text
  const result = run('--root', dir, '--all');
  assert.match(result.stdout, /server[\\/]call\.js:2 — Windows-only command/);
  assert.match(result.stdout, /server[\\/]paths\.js:1 — split on a literal backslash/);
  const flagged = result.stdout.split('\n').filter((line) => line.includes(' — '));
  assert.equal(flagged.filter((line) => /^server[\\/]guarded\.js/.test(line)).length, 1, result.stdout);
});

test('a function whose caller picks the platform counts as guarded', () => {
  const dir = fixture({
    'scripts/shortcut.js': [
      "import { spawnSync } from 'node:child_process';",
      'export function makeShortcuts({ platform = process.platform } = {}) {',
      "  return platform === 'win32' ? windowsShortcuts() : [];",
      '}',
      'function windowsShortcuts() {',
      "  return spawnSync('powershell', ['-NoProfile', '-Command', 'x'], { stdio: 'ignore' });",
      '}',
      'function helpers() {',
      "  return spawnSync('powershell', ['-NoProfile', '-Command', 'y'], { stdio: 'ignore' });",
      '}',
      '',
    ].join('\n'),
  });
  const result = run('--root', dir);
  assert.equal(result.status, 1, result.stdout);
  assert.doesNotMatch(result.stdout, /shortcut\.js:6/);
  assert.match(result.stdout, /shortcut\.js:9 — PowerShell invocation/);
});

test('a launcher of one platform may not disappear', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cp-check-'));
  trees.push(dir);
  mkdirSync(path.join(dir, 'server'));
  writeFileSync(path.join(dir, 'run-harness.cmd'), 'node scripts/desktop.js\r\n');
  const result = run('--root', dir);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /start-harness\.sh отсутствует/);
});
