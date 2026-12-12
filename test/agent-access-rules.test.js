import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startTestServer, tmpDir, rmrf } from './helpers.js';

test('правила профиля читаются отдельно, без аргументов команд и посторонних полей', async t => {
  const dir = tmpDir();
  const file = path.join(dir, 'settings.json');
  const h = await startTestServer({ agents: { gigacode: {
    enabled: false, userSettingsPath: file, modelRefsScan: [], history: { dirs: [] },
  } } });
  t.after(async () => { await h.close(); rmrf(dir); });
  const url = '/api/agents/gigacode/access-rules';
  const read = async () => (await h.api('GET', url)).body;
  assert.equal((await h.api('GET', '/api/agents/unknown/access-rules')).status, 404);
  assert.deepEqual(await read(), { state: 'missing' });
  fs.writeFileSync(file, '{broken');
  assert.deepEqual(await read(), { state: 'unreadable' });
  fs.writeFileSync(file, '{"permissions":{"allow":[],"ask":"not a list"}}');
  assert.deepEqual(await read(), { state: 'ok', allow: { entries: [], hidden: 0 }, ask: null, deny: null, exclude: null });
  const original = '\uFEFF' + JSON.stringify({
    permissions: {
      allow: ['run_shell_command(git)', 'run_shell_command(git)', 'run_shell_command(npm --token=PRIVATE_VALUE)'],
      ask: ['write_file', 'run_shell_command(PRIVATE_PROGRAM)', 'PRIVATE_RULE', { key: 'PRIVATE' }],
      deny: ['agent', 'run_shell_command(git:PRIVATE_URL)'],
    },
    tools: { exclude: ['fork'], other: ['PRIVATE'] },
    mcpServers: { private: { env: { KEY: 'PRIVATE' } } }, hooks: { example: ['PRIVATE'] },
  });
  fs.writeFileSync(file, original);
  assert.deepEqual(await read(), {
    state: 'ok', allow: { entries: ['run_shell_command(git)', 'run_shell_command(npm …)'], hidden: 0 },
    ask: { entries: ['write_file'], hidden: 3 }, deny: { entries: ['agent', 'run_shell_command(git …)'], hidden: 0 },
    exclude: { entries: ['fork'], hidden: 0 },
  });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});
