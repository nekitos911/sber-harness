import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { tmpDir, rmrf } from './helpers.js';
import { loadConfig } from '../server/config.js';
import { installRuntime } from '../scripts/live-update.js';

test('a separate installation uses only verified release files and points to the original profile', t => {
  const root = tmpDir();
  t.after(() => rmrf(root));
  const source = path.join(root, 'checkout');
  const dest = path.join(root, 'app');
  const hash = data => createHash('sha256').update(data).digest('hex');
  const write = (name, value) => {
    const file = path.join(source, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    return hash(value);
  };
  write('.git/HEAD', 'ref: refs/heads/main');
  write('harness.config.json', '{}');
  write('harness.config.local.json', '{"port":4777,"dataDir":"profile"}');
  write('profile/db.json', 'keep');
  write('notes.txt', 'private');
  const version = '0.1.92';
  const receipt = JSON.stringify({ format: 1, version, lockVersion: version, lockRootVersion: version, buildVersion: version,
    product: { '.gitignore': write('.gitignore', 'data/'), '.gitattributes': write('.gitattributes', '* text=auto'),
      'package.json': write('package.json', JSON.stringify({version})),
      'package-lock.json': write('package-lock.json', JSON.stringify({version, packages: {'': {version}}})),
      'server/index.js': write('server/index.js', 'test'), 'scripts/desktop.js': write('scripts/desktop.js', 'test') },
    dist: { 'web/dist/build.json': write('web/dist/build.json', JSON.stringify({version})),
      'web/dist/index.html': write('web/dist/index.html', 'ok') } });
  const install = () => installRuntime(source, dest, receipt, hash(receipt));
  assert.throws(() => installRuntime(source, dest, receipt, '0'.repeat(64)));
  assert.throws(() => installRuntime(source, path.join(source, 'app'), receipt, hash(receipt)));
  write('server/index.js', 'drift');
  assert.throws(install);
  assert.ok(!fs.existsSync(dest));
  write('server/index.js', 'test');
  install();
  assert.throws(install);
  const profile = loadConfig({ root: dest });
  assert.equal(profile.dataDir, path.join(source, 'profile'));
  assert.equal(profile.localConfigFile, path.join(source, 'harness.config.local.json'));
  assert.equal(profile.root, dest);
  for (const file of ['notes.txt', '.git', 'profile', 'harness.config.local.json']) assert.ok(!fs.existsSync(path.join(dest, file)));
  assert.equal(fs.readFileSync(path.join(dest, 'web/dist/index.html'), 'utf8'), 'ok');
  assert.equal(fs.readFileSync(path.join(source, 'profile/db.json'), 'utf8'), 'keep');
});
