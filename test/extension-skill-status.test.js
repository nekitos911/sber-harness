import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { startServer } from '../server/index.js';
import { rmrf, tmpDir } from './helpers.js';

test('settings skill metadata explains invocation restrictions without exposing declarations', async t => {
  const root = tmpDir('extension-skill-status-');
  const skillsDir = path.join(root, 'skills');
  const userSettingsPath = path.join(root, 'settings.json');
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  t.mock.method(os, 'homedir', () => home);
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { rmrf(root); }
  });
  const cases = [
    ['available', '', true, true, false, null],
    ['manual', 'disable-model-invocation: true', true, false, false, 'manual'],
    ['agent', 'user-invocable: false', false, true, false, 'hidden'],
    ['by-path', 'paths:\n- "private-fixture/**/*.txt"', true, false, true, 'paths'],
    ['by-role', 'role: reviewer\ndisable-model-invocation: true', false, false, false, 'scoped'],
    ['by-stage', 'stage: requirements', false, false, false, 'scoped'],
    ['disabled', 'disabled: true', false, false, false, 'disabled'],
  ];
  for (const [name, settings] of cases) {
    const dir = path.join(skillsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name +
      '\ndescription: Описание инструкции\n' + settings + '\n---\nPRIVATE-SKILL-BODY\n');
  }
  fs.writeFileSync(userSettingsPath, '{}');
  // This read-only fixture never starts sessions. Close the server directly
  // so teardown does not issue the shared helper's extra state request.
  app = await startServer({
    port: 0,
    dataDir: path.join(root, 'data'),
    configFile: userSettingsPath,
    configOverrides: {
      host: '127.0.0.1',
      workspaces: { root: null, repos: [] },
      history: { adopt: false },
      integrations: { tasks: { enabled: false }, pr: { enabled: false } },
      mcpServersFrom: null,
      agents: { gigacode: { launcher: 'gigacode', enabled: false, command: path.join(root, 'unavailable.cmd'), modelsDiscovery: null, skillsDir, userSettingsPath } },
    },
  });
  const response = await fetch(app.url + '/api/agents/gigacode/workflow-tools?catalog=1&extensions=1', {
    headers: { 'x-harness-token': app.token, connection: 'close' },
    signal: AbortSignal.timeout(90000),
  });
  const result = { status: response.status, body: await response.json() };
  assert.equal(result.status, 200);
  assert.doesNotMatch(JSON.stringify(result.body), /PRIVATE-SKILL-BODY|private-fixture/);
  const skills = result.body.extensions.skills;
  for (const [name, , user, model, paths, reason] of cases) {
    const row = skills.find(item => item.name === name);
    assert.ok(row, name);
    assert.deepEqual([row.userInvocable, row.modelInvocable, row.pathGated, row.invocationReason], [user, model, paths, reason], name);
    assert.equal(row.enabled, reason !== 'disabled');
  }
});
