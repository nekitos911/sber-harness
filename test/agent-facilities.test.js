import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { gigacodeFacilities } from '../server/launchers.js';
import { rmrf, tmpDir } from './helpers.js';

test('optional hook declarations stay scoped, read-only and separate from session observations', t => {
  const cwd = tmpDir('facilities');
  t.after(() => rmrf(cwd));
  const userSettingsPath = path.join(cwd, 'user.json');
  const projectSettings = path.join(cwd, '.gigacode', 'settings.json');
  const settings = { hooks: { SessionStart: [{ command: 'private-test-command' }] } };
  fs.mkdirSync(path.dirname(projectSettings));
  fs.writeFileSync(userSettingsPath, JSON.stringify(settings));
  fs.writeFileSync(projectSettings, JSON.stringify({ hooks: { UserPromptSubmit: [{}] } }));
  const agentCfg = { userSettingsPath };
  const session = { cwd, mcpStatus: [{ name: 'optional-docs', status: 'configured' }], providerCommands: { turn: 1, names: ['describe'] } };
  const result = gigacodeFacilities({ agentCfg, session });
  assert.deepEqual(result.hooks, [
    { source: 'user', event: 'SessionStart', identity: 'unknown', state: 'configured' },
    { source: 'project', event: 'UserPromptSubmit', identity: 'unknown', state: 'configured' },
  ]);
  assert.deepEqual(result.commands, session.providerCommands);
  assert.equal(result.mcp[0].status, 'configured');
  assert.doesNotMatch(JSON.stringify(result), /private-test-command/);
  assert.ok(gigacodeFacilities({ agentCfg: { ...agentCfg, userHooks: false }, session }).hooks.every(h => h.state === 'disabled'));
  assert.deepEqual(JSON.parse(fs.readFileSync(userSettingsPath)), settings);
  fs.writeFileSync(userSettingsPath, 'null');
  fs.writeFileSync(projectSettings, 'unfinished');
  const unavailable = gigacodeFacilities({ agentCfg, cwd });
  assert.equal(unavailable.commands, null);
  assert.deepEqual(unavailable.hooks, []);
  assert.deepEqual(unavailable.mcp, []);
});
