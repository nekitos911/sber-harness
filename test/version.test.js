// The status bar names the build: package.json version bumped by every `npm run build` + web/dist/build.json stamp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { appVersion } from '../server/config.js';
import { bump } from '../scripts/version.js';
import { tmpDir, rmrf } from './helpers.js';

test('bump: patch +1, a missing part counts as 0', () => {
  assert.equal(bump('0.1.0'), '0.1.1');
  assert.equal(bump('1.9.9'), '1.9.10');
  assert.equal(bump('2.4'), '2.4.1');
});

test('release manifest and both lockfile versions agree for live installation', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
});

test('appVersion: the build stamp wins over package.json; without one only the version is known', () => {
  const root = tmpDir('харнесс версия ');
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', version: '0.3.7' }));
    assert.deepEqual(appVersion(root), { version: '0.3.7', build: null, builtAt: null });
    fs.mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'web', 'dist', 'build.json'), JSON.stringify({ version: '0.3.8', builtAt: '2026-12-08T10:00:00.000Z' }));
    const v = appVersion(root);
    assert.equal(v.version, '0.3.8');
    assert.equal(v.builtAt, '2026-12-08T10:00:00.000Z');
    assert.ok(v.build, 'the build time is shown in words');
  } finally { rmrf(root); }
});
