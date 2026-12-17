import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import * as launch from '../server/launchers.js';
import { rmrf, tmpDir } from './helpers.js';

const sample = fs.readFileSync(new URL('./fixtures/gigacode.acp-hook-events.txt', import.meta.url), 'utf8');

test('only allowlisted fields of the current ACP debug file reach the hook history, including incomplete starts', async t => {
  const home = tmpDir();
  t.after(() => rmrf(home));
  const profile = { launcher: 'gigacode', userSettingsPath: path.join(home, 'settings.json') };
  const session = { launcherId: 'gigacode', transport: 'acp', externalSessionId: randomUUID(), createdAt: Date.parse('2026-01-02T09:52:00Z') };
  const read = changes => launch.gigaHookActivity({ ...session, ...changes }, profile);
  fs.mkdirSync(path.join(home, 'debug'));
  const file = path.join(home, 'debug', session.externalSessionId + '.txt');
  const time = '2026-01-02T09:52:40.000Z [DEBUG] [TRUSTED_HOOKS] Hook ';
  fs.writeFileSync(file, sample + '\n' + [
    'User input: ' + time + 'untrusted started for event SessionStart (1/1)',
    time + 'extra ended for event SessionStart: success',
    time + 'secret=PRIVATE started for event SessionStart (1/1)',
    time + 'always-on ended for event SessionStart: success PRIVATE',
    time + 'always-on ended for event SessionStart: suc',
  ].join('\n'));
  const history = await read();
  assert.deepEqual(history.items.map(row => [row.name, row.event, row.status]), [
    ['superpowers-session-start', 'SessionStart', 'success'],
    ['ponytail-session-start', 'SessionStart', 'success'],
    ['always-on', 'SessionStart', 'started'],
  ]);
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE|untrusted|debug|TRUSTED_HOOKS/);
  assert.equal((await read({ createdAt: Date.parse('2026-01-02T10:52:00Z') })).items.length, 0);
  for (const change of [{ transport: 'headless' }, { externalSessionId: '../test' }, { externalSessionId: randomUUID() }, { origin: 'cli' }])
    assert.equal((await read(change)).items.length, 0);
  fs.linkSync(file, path.join(home, 'private'));
  assert.equal((await read()).items.length, 0);
});
